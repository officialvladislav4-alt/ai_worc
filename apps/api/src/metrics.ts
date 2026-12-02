// Product metrics (spec §24). Always expose numerator and denominator; requests are never "booked".
import type { Store } from "./store.js";

export function metrics(store: Store, tenantId: string) {
  const calls = [...store.calls.values()].filter((c) => c.tenant_id === tenantId);
  const leads = [...store.leads.values()].filter((l) => l.tenant_id === tenantId);
  const eligible = calls.filter((c) => c.policy_version !== null); // entered the AI route
  const qualified = leads.filter((l) => l.review_reason === null);
  const handoffs = store.events.filter((e) => e.tenant_id === tenantId && e.type === "call.state.v1" && e.payload.to === "HANDOFF");
  const handled = new Set(leads.map((l) => l.call_id));
  for (const e of handoffs) handled.add(e.aggregate_id);
  const lost = eligible.filter((c) => !handled.has(c.id) && c.state !== "COMPLETED");
  const t = store.tenants.get(tenantId)!;
  return {
    eligible_inbound: eligible.length,
    bypassed: calls.filter((c) => c.state === "BYPASSED").length,
    captured_lead_rate: { numerator: qualified.length, denominator: eligible.length },
    requests_created: leads.filter((l) => l.status === "REQUEST_CREATED").length,
    booked: leads.filter((l) => l.status === "BOOKED").length,
    review_required: leads.filter((l) => l.status === "REVIEW_REQUIRED").length,
    needs_attention: leads.filter((l) => ["RECONCILE", "SYNC_FAILED"].includes(l.status)).length,
    handoff_attempts: handoffs.length,
    lost_calls: lost.length,
    usage: { used_cents_estimated: t.usedCents, cap_cents: t.budgetLimitCents },
    data_freshness: new Date(store.now()).toISOString(),
  };
}
