// Call orchestrator (spec §5, §6, §11). The LLM only proposes; this layer decides.
import { randomUUID } from "node:crypto";
import type { Lead } from "../../../packages/contracts/src/index.js";
import { decideRouting } from "../../../packages/domain/src/policy.js";
import type { AiPort, TelephonyPort } from "../../../packages/domain/src/ports.js";
import { keep, qualify } from "../../../packages/domain/src/qualification.js";
import type { Call, Store } from "./store.js";

/** Estimated per-call reservation for the budget guard (spec §27). Real costs come from the ledger. */
export const CALL_RESERVATION_CENTS = 50;
const MAX_CLARIFICATIONS = 2;

export type InboundEvent = { provider_call_id: string; to: string; from: string; line_busy?: boolean };
export type Voice = { say: string; action: "CONTINUE" | "TRANSFER" | "HANGUP" | "BYPASS"; transfer_to?: string; call_id?: string };

export class IntakeService {
  constructor(private store: Store, private ai: AiPort, private telephony: TelephonyPort) {}

  inbound(ev: InboundEvent): Voice {
    const tenantId = this.store.numbers.get(ev.to);
    const tenant = tenantId ? this.store.tenants.get(tenantId) : undefined;
    // Unknown number: no record for any tenant; provider-level forwarding stays in place.
    if (!tenant) return { say: "", action: "BYPASS" };

    const { call, created } = this.store.createCall(tenant.id, ev.provider_call_id, ev.from);
    if (!created) return this.replay(call);

    const policy = this.store.policy(tenant.id);
    this.store.moveCall(call, "ROUTING");
    const decision = decideRouting({
      tenantKnown: true, tenantActive: tenant.status === "ACTIVE", aiDisabled: tenant.aiDisabled,
      budgetExceeded: tenant.usedCents + CALL_RESERVATION_CENTS > tenant.budgetLimitCents,
      concurrencyExceeded: this.store.activeCalls(tenant.id) > tenant.maxConcurrent,
      lineBusy: !!ev.line_busy, policy, at: new Date(this.store.now()),
    });
    if (decision.action === "BYPASS" || !policy) {
      this.store.moveCall(call, "BYPASSED", decision.reason);
      return { say: "", action: "BYPASS", transfer_to: policy?.fallback_number, call_id: call.id };
    }
    tenant.usedCents += CALL_RESERVATION_CENTS; // atomic reservation (single-threaded step)
    if (tenant.usedCents >= tenant.budgetLimitCents * 0.8)
      this.store.logAudit("system", tenant.id, "budget.alert", "80%", `${tenant.usedCents}/${tenant.budgetLimitCents}`);
    call.policy_version = policy.version; // pinned for the whole session
    this.store.moveCall(call, "AI_ACTIVE", decision.reason);
    const greeting = `${policy.disclosure} What do you need help with today?`;
    call.history.push({ role: "assistant", text: greeting });
    return { say: greeting, action: "CONTINUE", call_id: call.id };
  }

  private replay(call: Call): Voice {
    const last = [...call.history].reverse().find((t) => t.role === "assistant");
    return { say: last?.text.replace(/^\[ask:\w+\]\s*/, "") ?? "", action: call.state === "BYPASSED" ? "BYPASS" : "CONTINUE", call_id: call.id };
  }

  async turn(callId: string, text: string): Promise<Voice> {
    const call = this.store.calls.get(callId);
    if (!call || !["AI_ACTIVE", "QUALIFYING"].includes(call.state)) return { say: "", action: "HANGUP" };
    const policy = this.store.policy(call.tenant_id, call.policy_version)!;

    const elapsed = (this.store.now() - Date.parse(call.started_at)) / 1000;
    if (elapsed > policy.max_call_seconds) return this.handoff(call, "MAX_DURATION");

    if (call.state === "AI_ACTIVE") this.store.moveCall(call, "QUALIFYING");
    call.history.push({ role: "caller", text });

    let out;
    try { out = await this.ai.nextTurn({ policy, history: call.history }); }
    catch { return this.handoff(call, "AI_UNAVAILABLE"); }

    switch (out.intent) {
      case "SAFETY_RISK": return this.handoff(call, "SAFETY", policy.emergency_message);
      case "REQUEST_HUMAN": return this.handoff(call, "CALLER_REQUEST");
      case "UNCLEAR":
        if (++call.unclear > MAX_CLARIFICATIONS) return this.toManualQueue(call, out.fields, "NO_RESPONSE_AFTER_CLARIFICATIONS");
        break;
      case "COMPLETE": return this.complete(call, out.fields);
      default: call.unclear = 0;
    }
    call.history.push({ role: "assistant", text: out.reply });
    return { say: out.reply.replace(/^\[ask:\w+\]\s*/, ""), action: "CONTINUE", call_id: call.id };
  }

  private buildLead(call: Call, f: Parameters<typeof qualify>[1], status: Lead["status"], reason: string | null): Lead {
    const policy = this.store.policy(call.tenant_id, call.policy_version)!;
    return {
      lead_id: randomUUID(), tenant_id: call.tenant_id, call_id: call.id, policy_version: policy.version,
      contact: { name: keep(f.name), phone_e164: keep(f.phone), phone_status: f.phone.status },
      service: { type_id: keep(f.service), zip: keep(f.zip), address_status: f.zip.status },
      urgency: f.urgency, status, review_reason: reason,
      booking: { mode: policy.booking_mode, status: "NOT_REQUESTED", external_id: null },
      consent: { callback: f.callback_consent === true, recording: false },
      version: 1, created_at: new Date(this.store.now()).toISOString(),
    };
  }

  private complete(call: Call, f: Parameters<typeof qualify>[1]): Voice {
    const policy = this.store.policy(call.tenant_id, call.policy_version)!;
    const q = qualify(policy, f, false);
    if (!q.qualified) {
      const v = this.toManualQueue(call, f, q.reason);
      if (q.reason === "OUTSIDE_SERVICE_AREA" || q.reason === "SERVICE_NOT_OFFERED")
        v.say = "That request is outside the service area or services we cover, so I can't schedule it. " +
          "I've noted your details for the team to review.";
      return v;
    }
    this.store.moveCall(call, "LEAD_READY");
    this.store.createLead(this.buildLead(call, f, "QUALIFIED", null), true); // durable before we acknowledge
    this.store.moveCall(call, "REQUEST_PENDING");
    this.store.moveCall(call, "COMPLETED", "LEAD_CAPTURED");
    // REQUEST_ONLY wording: never claim a booking here (spec §17).
    return { say: "I have saved your request for our team to confirm. Goodbye.", action: "HANGUP", call_id: call.id };
  }

  private toManualQueue(call: Call, f: Parameters<typeof qualify>[1], reason: string): Voice {
    const hasAny = [f.name, f.phone, f.zip, f.service].some((x) => x.status !== "MISSING");
    if (hasAny || call.caller_phone) {
      // Caller ID is provider metadata, not a confirmed callback number: stored as UNVERIFIED.
      if (f.phone.status === "MISSING" && /^\+[1-9]\d{6,14}$/.test(call.caller_phone))
        f = { ...f, phone: { value: call.caller_phone, status: "UNVERIFIED" } };
      this.store.createLead(this.buildLead(call, f, "REVIEW_REQUIRED", reason), false);
    }
    this.store.moveCall(call, "CALLBACK_PENDING", reason);
    this.store.moveCall(call, "COMPLETED", reason);
    return { say: "A team member will call you back. Goodbye.", action: "HANGUP", call_id: call.id };
  }

  private async handoff(call: Call, reason: string, message?: string): Promise<Voice> {
    const policy = this.store.policy(call.tenant_id, call.policy_version)!;
    this.store.moveCall(call, "HANDOFF", reason);
    const res = await this.telephony.transfer(call.provider_call_id, policy.fallback_number);
    if (!res.ok) {
      this.store.moveCall(call, "CALLBACK_PENDING", `TRANSFER_FAILED:${reason}`);
      const phone = /^\+[1-9]\d{6,14}$/.test(call.caller_phone) ? call.caller_phone : null;
      this.store.createLead({ ...this.buildLead(call, EMPTY, "REVIEW_REQUIRED", `TRANSFER_FAILED:${reason}`),
        contact: { name: null, phone_e164: phone, phone_status: phone ? "UNVERIFIED" : "MISSING" } }, false);
      this.store.moveCall(call, "COMPLETED");
      return { say: `${message ?? ""} A team member will call you back.`.trim(), action: "HANGUP", call_id: call.id };
    }
    this.store.moveCall(call, "COMPLETED", reason);
    return { say: message ?? "Connecting you with a team member now.", action: "TRANSFER",
      transfer_to: policy.fallback_number, call_id: call.id };
  }

  /** Provider says the caller hung up. Never invent contact data. */
  hangup(callId: string) {
    const call = this.store.calls.get(callId);
    if (!call || !["AI_ACTIVE", "QUALIFYING"].includes(call.state)) return; // terminal: append-only, ignore
    this.store.moveCall(call, "ABANDONED", "CALLER_HANGUP");
  }
}

const EMPTY = {
  name: { value: null, status: "MISSING" as const }, phone: { value: null, status: "MISSING" as const },
  zip: { value: null, status: "MISSING" as const }, service: { value: null, status: "MISSING" as const },
  urgency: "NORMAL" as const, callback_consent: null,
};
