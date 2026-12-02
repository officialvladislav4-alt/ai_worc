// Call orchestrator (spec §5, §6, §11). The dialogue engine only proposes; this layer decides.
import { randomUUID } from "node:crypto";
import type { Extraction, Lead } from "../../../packages/contracts/src/index.js";
import { decideRouting } from "../../../packages/domain/src/policy.js";
import type { AiPort, TelephonyPort } from "../../../packages/domain/src/ports.js";
import { keep, qualify } from "../../../packages/domain/src/qualification.js";
import type { Call, Store } from "./store.js";

/** Pessimistic per-call reservation for the budget guard (spec §27). */
export const CALL_RESERVATION_CENTS = 50;
const MAX_CLARIFICATIONS = 2;
const E164 = /^\+[1-9]\d{6,14}$/;

type Fields = Extraction["fields"];
export type InboundEvent = { provider_call_id: string; to: string; from: string; line_busy?: boolean };
export type Voice = { say: string; action: "CONTINUE" | "TRANSFER" | "HANGUP" | "BYPASS"; transfer_to?: string; call_id?: string };

const strip = (s: string) => s.replace(/^\[ask:\w+\]\s*/, "");

export class IntakeService {
  constructor(private store: Store, private ai: AiPort, private telephony: TelephonyPort) {}

  async inbound(ev: InboundEvent): Promise<Voice> {
    const tenantId = await this.store.tenantByNumber(ev.to);
    const tenant = tenantId ? await this.store.tenant(tenantId) : null;
    if (!tenant) return { say: "", action: "BYPASS" }; // unknown number: nothing recorded for any tenant

    const { call, created } = await this.store.createCall(tenant.id, ev.provider_call_id, ev.from);
    if (!created) return this.replay(call);

    const policy = await this.store.policy(tenant.id);
    await this.store.moveCall(call, "ROUTING");
    const decision = decideRouting({
      tenantKnown: true, tenantActive: tenant.status === "ACTIVE", aiDisabled: tenant.aiDisabled,
      budgetExceeded: tenant.usedCents + CALL_RESERVATION_CENTS > tenant.budgetLimitCents,
      concurrencyExceeded: (await this.store.activeCalls(tenant.id)) > tenant.maxConcurrent,
      lineBusy: !!ev.line_busy, policy, at: new Date(this.store.now()),
    });
    let reason = decision.reason;
    if (decision.action === "AI" && policy) {
      const res = await this.store.reserveBudget(tenant.id, CALL_RESERVATION_CENTS); // atomic
      if (res.ok) {
        if (res.used >= res.limit * 0.8) await this.store.audit("system", tenant.id, "budget.alert", "80%", `${res.used}/${res.limit}`);
        await this.store.moveCall(call, "AI_ACTIVE", reason, { policy_version: policy.version }); // pinned for the session
        const greeting = `${policy.disclosure} What do you need help with today?`;
        call.history.push({ role: "assistant", text: greeting });
        await this.store.saveDialogue(call);
        return { say: greeting, action: "CONTINUE", call_id: call.id };
      }
      reason = "BUDGET_CAP";
    }
    await this.store.moveCall(call, "BYPASSED", reason);
    return { say: "", action: "BYPASS", transfer_to: policy?.fallback_number, call_id: call.id };
  }

  private replay(call: Call): Voice {
    const last = [...call.history].reverse().find((t) => t.role === "assistant");
    return { say: last ? strip(last.text) : "", action: call.state === "BYPASSED" ? "BYPASS" : "CONTINUE", call_id: call.id };
  }

  async turn(callId: string, text: string): Promise<Voice> {
    const call = await this.store.call(null, callId);
    if (!call || !["AI_ACTIVE", "QUALIFYING"].includes(call.state)) return { say: "", action: "HANGUP" };
    const policy = (await this.store.policy(call.tenant_id, call.policy_version))!;

    if ((this.store.now() - Date.parse(call.started_at)) / 1000 > policy.max_call_seconds) return this.handoff(call, "MAX_DURATION");
    if (call.state === "AI_ACTIVE") await this.store.moveCall(call, "QUALIFYING");
    call.history.push({ role: "caller", text });

    let out: Extraction;
    try { out = await this.ai.nextTurn({ policy, history: call.history }); }
    catch { return this.handoff(call, "AI_UNAVAILABLE"); }

    switch (out.intent) {
      case "SAFETY_RISK": return this.handoff(call, "SAFETY", policy.emergency_message);
      case "REQUEST_HUMAN": return this.handoff(call, "CALLER_REQUEST");
      case "COMPLETE": return this.complete(call, out.fields);
      case "UNCLEAR":
        if (++call.unclear > MAX_CLARIFICATIONS) return this.toManualQueue(call, out.fields, "NO_RESPONSE_AFTER_CLARIFICATIONS");
        break;
      default: call.unclear = 0;
    }
    call.history.push({ role: "assistant", text: out.reply });
    await this.store.saveDialogue(call);
    return { say: strip(out.reply), action: "CONTINUE", call_id: call.id };
  }

  private async buildLead(call: Call, f: Fields, status: Lead["status"], reason: string | null): Promise<Lead> {
    const policy = (await this.store.policy(call.tenant_id, call.policy_version))!;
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

  private async complete(call: Call, f: Fields): Promise<Voice> {
    const policy = (await this.store.policy(call.tenant_id, call.policy_version))!;
    const q = qualify(policy, f, false);
    if (!q.qualified) {
      const v = await this.toManualQueue(call, f, q.reason);
      if (q.reason === "OUTSIDE_SERVICE_AREA" || q.reason === "SERVICE_NOT_OFFERED")
        v.say = "That request is outside the service area or services we cover, so I can't schedule it. " +
          "I've noted your details for the team to review.";
      return v;
    }
    await this.store.moveCall(call, "LEAD_READY");
    await this.store.createLead(await this.buildLead(call, f, "QUALIFIED", null), true); // durable before we acknowledge
    await this.store.moveCall(call, "REQUEST_PENDING");
    await this.store.moveCall(call, "COMPLETED", "LEAD_CAPTURED");
    // REQUEST_ONLY wording: never claim a booking here (spec §17).
    return { say: "I have saved your request for our team to confirm. Goodbye.", action: "HANGUP", call_id: call.id };
  }

  /** Caller ID is provider metadata, not a confirmed callback number: stored as UNVERIFIED. */
  private withCallerId(call: Call, f: Fields): Fields {
    return f.phone.status === "MISSING" && call.caller_phone && E164.test(call.caller_phone)
      ? { ...f, phone: { value: call.caller_phone, status: "UNVERIFIED" } } : f;
  }

  private async toManualQueue(call: Call, f: Fields, reason: string): Promise<Voice> {
    await this.store.createLead(await this.buildLead(call, this.withCallerId(call, f), "REVIEW_REQUIRED", reason), false);
    await this.store.moveCall(call, "CALLBACK_PENDING", reason);
    await this.store.moveCall(call, "COMPLETED", reason);
    return { say: "A team member will call you back. Goodbye.", action: "HANGUP", call_id: call.id };
  }

  private async handoff(call: Call, reason: string, message?: string): Promise<Voice> {
    const policy = (await this.store.policy(call.tenant_id, call.policy_version))!;
    await this.store.moveCall(call, "HANDOFF", reason);
    const res = await this.telephony.transfer(call.provider_call_id, policy.fallback_number).catch(() => ({ ok: false }));
    if (!res.ok) {
      await this.store.moveCall(call, "CALLBACK_PENDING", `TRANSFER_FAILED:${reason}`);
      await this.store.createLead(await this.buildLead(call, this.withCallerId(call, EMPTY), "REVIEW_REQUIRED", `TRANSFER_FAILED:${reason}`), false);
      await this.store.moveCall(call, "COMPLETED");
      return { say: `${message ?? ""} A team member will call you back.`.trim(), action: "HANGUP", call_id: call.id };
    }
    await this.store.moveCall(call, "COMPLETED", reason);
    return { say: message ?? "Connecting you with a team member now.", action: "TRANSFER", transfer_to: policy.fallback_number, call_id: call.id };
  }

  /** Provider says the caller hung up. Never invent contact data; terminal calls are append-only. */
  async hangup(callId: string) {
    const call = await this.store.call(null, callId);
    if (!call || !["AI_ACTIVE", "QUALIFYING"].includes(call.state)) return;
    await this.store.moveCall(call, "ABANDONED", "CALLER_HANGUP");
  }
}

const EMPTY: Fields = {
  name: { value: null, status: "MISSING" }, phone: { value: null, status: "MISSING" },
  zip: { value: null, status: "MISSING" }, service: { value: null, status: "MISSING" },
  urgency: "NORMAL", callback_consent: null,
};
