// In-memory store for LOCAL/G1 demo. Mirrors infra/migrations/001_init.sql (same uniqueness
// invariants) so a Postgres implementation can replace it behind the same methods.
// Each public method is synchronous => atomic in Node's single thread ("one DB transaction").
import { randomUUID } from "node:crypto";
import type { CallState, DomainEvent, Lead, PolicyConfig, Role } from "../../../packages/contracts/src/index.js";
import type { Turn } from "../../../packages/domain/src/ports.js";
import { assertCallTransition, assertLeadTransition } from "../../../packages/domain/src/stateMachine.js";

export type Tenant = { id: string; name: string; status: "ACTIVE" | "DISABLED"; aiDisabled: boolean;
  budgetLimitCents: number; usedCents: number; maxConcurrent: number };
export type Call = { id: string; tenant_id: string; provider_call_id: string; policy_version: number | null;
  state: CallState; reason: string | null; started_at: string; ended_at: string | null;
  history: Turn[]; unclear: number; caller_phone: string };
export type Operation = { id: string; tenant_id: string; aggregate_id: string; action: "crm.createRequest";
  idem_key: string; state: "PENDING" | "RECONCILE" | "DONE" | "DEAD"; attempts: number; next_at: number;
  lease_until: number };
export type Audit = { actor: string; tenant_id: string; action: string; object: string; result: string; ts: string };

export class Store {
  tenants = new Map<string, Tenant>();
  numbers = new Map<string, string>(); // inbound E.164 -> tenant id
  policies = new Map<string, PolicyConfig[]>(); // tenant -> immutable versions
  activePolicy = new Map<string, number>();
  calls = new Map<string, Call>();
  callByProvider = new Map<string, string>(); // `${tenant}:${provider_call_id}` -> call id
  leads = new Map<string, Lead>();
  leadByCall = new Map<string, string>();
  events: DomainEvent[] = [];
  outbox = new Map<string, Operation>();
  audit: Audit[] = [];
  tokens = new Map<string, { tenant_id: string; role: Role; user: string }>();
  private seq = new Map<string, number>();

  now = () => Date.now();

  addTenant(t: Omit<Tenant, "id" | "usedCents"> & { id?: string }) {
    const tenant: Tenant = { usedCents: 0, ...t, id: t.id ?? randomUUID() };
    this.tenants.set(tenant.id, tenant);
    return tenant;
  }

  publishPolicy(tenantId: string, p: PolicyConfig, actor: string) {
    const versions = this.policies.get(tenantId) ?? [];
    const current = this.activePolicy.get(tenantId) ?? 0;
    if (p.version <= current) throw Object.assign(new Error("VERSION_CONFLICT"), { code: 409 });
    for (const [num, tid] of this.numbers) if (tid === tenantId) this.numbers.delete(num);
    if (this.numbers.has(p.inbound_number)) throw Object.assign(new Error("NUMBER_IN_USE"), { code: 409 });
    versions.push(Object.freeze(structuredClone(p)));
    this.policies.set(tenantId, versions);
    this.activePolicy.set(tenantId, p.version);
    this.numbers.set(p.inbound_number, tenantId);
    this.logAudit(actor, tenantId, "policy.publish", `v${p.version}`, "OK");
  }

  policy(tenantId: string, version?: number | null): PolicyConfig | null {
    const v = version ?? this.activePolicy.get(tenantId);
    return this.policies.get(tenantId)?.find((p) => p.version === v) ?? null;
  }

  emit(tenant_id: string, aggregate_id: string, correlation_id: string, type: string, payload: Record<string, unknown> = {}) {
    const sequence = (this.seq.get(aggregate_id) ?? 0) + 1;
    this.seq.set(aggregate_id, sequence);
    this.events.push({ event_id: randomUUID(), type, tenant_id, aggregate_id, sequence, correlation_id,
      occurred_at: new Date(this.now()).toISOString(), payload });
  }

  logAudit(actor: string, tenant_id: string, action: string, object: string, result: string) {
    this.audit.push({ actor, tenant_id, action, object, result, ts: new Date(this.now()).toISOString() });
  }

  /** Idempotent on (tenant, provider_call_id): duplicate webhook returns the existing session. */
  createCall(tenant_id: string, provider_call_id: string, caller_phone: string): { call: Call; created: boolean } {
    const key = `${tenant_id}:${provider_call_id}`;
    const existing = this.callByProvider.get(key);
    if (existing) return { call: this.calls.get(existing)!, created: false };
    const call: Call = { id: randomUUID(), tenant_id, provider_call_id, policy_version: null, state: "NEW",
      reason: null, started_at: new Date(this.now()).toISOString(), ended_at: null, history: [], unclear: 0,
      caller_phone };
    this.calls.set(call.id, call);
    this.callByProvider.set(key, call.id);
    this.emit(tenant_id, call.id, call.id, "call.created.v1");
    return { call, created: true };
  }

  moveCall(call: Call, to: CallState, reason?: string) {
    assertCallTransition(call.state, to);
    this.emit(call.tenant_id, call.id, call.id, "call.state.v1", { from: call.state, to, reason });
    call.state = to;
    if (reason) call.reason = reason;
    if (["COMPLETED", "ABANDONED", "FAILED", "BYPASSED"].includes(to)) call.ended_at = new Date(this.now()).toISOString();
  }

  /** Lead + event + outbox in one atomic step; UNIQUE(tenant_id, call_id). */
  createLead(lead: Lead, enqueue: boolean): Lead {
    if (this.leadByCall.has(`${lead.tenant_id}:${lead.call_id}`)) throw Object.assign(new Error("DUPLICATE_LEAD"), { code: 409 });
    if (enqueue) {
      lead.status = "REQUEST_PENDING";
      lead.booking.status = "PENDING";
      const op: Operation = { id: randomUUID(), tenant_id: lead.tenant_id, aggregate_id: lead.lead_id,
        action: "crm.createRequest", idem_key: `bigcat:${lead.tenant_id}:${lead.call_id}`, state: "PENDING",
        attempts: 0, next_at: this.now(), lease_until: 0 };
      this.outbox.set(op.id, op);
    }
    this.leads.set(lead.lead_id, lead);
    this.leadByCall.set(`${lead.tenant_id}:${lead.call_id}`, lead.lead_id);
    this.emit(lead.tenant_id, lead.lead_id, lead.call_id, enqueue ? "lead.requested.v1" : "lead.review_required.v1",
      { policy_version: lead.policy_version, reason: lead.review_reason });
    return lead;
  }

  moveLead(lead: Lead, to: Lead["status"], actor: string, reason: string, expectedVersion?: number) {
    if (expectedVersion !== undefined && expectedVersion !== lead.version)
      throw Object.assign(new Error("VERSION_CONFLICT"), { code: 409 });
    assertLeadTransition(lead.status, to);
    this.emit(lead.tenant_id, lead.lead_id, lead.call_id, "lead.state.v1", { from: lead.status, to, reason });
    this.logAudit(actor, lead.tenant_id, "lead.transition", lead.lead_id, `${lead.status}->${to}: ${reason}`);
    lead.status = to;
    lead.version++;
  }

  activeCalls(tenantId: string) {
    return [...this.calls.values()].filter((c) => c.tenant_id === tenantId &&
      ["NEW", "ROUTING", "AI_ACTIVE", "QUALIFYING"].includes(c.state)).length;
  }
}
