// Product metrics (spec §24), computed in SQL. Numerator and denominator are always exposed;
// requests are never counted as bookings.
import type { Store } from "./store.js";

export async function metrics(store: Store, tenantId: string) {
  const q = async (sql: string) => Number((await store.db.query(sql, [tenantId])).rows[0]!.n);
  const eligible = await q(`SELECT COUNT(*) n FROM call_sessions WHERE tenant_id=$1 AND policy_version IS NOT NULL`);
  const t = (await store.tenant(tenantId))!;
  return {
    eligible_inbound: eligible,
    bypassed: await q(`SELECT COUNT(*) n FROM call_sessions WHERE tenant_id=$1 AND state='BYPASSED'`),
    captured_lead_rate: {
      numerator: await q(`SELECT COUNT(*) n FROM leads WHERE tenant_id=$1 AND review_reason IS NULL`),
      denominator: eligible,
    },
    requests_created: await q(`SELECT COUNT(*) n FROM leads WHERE tenant_id=$1 AND state='REQUEST_CREATED'`),
    booked: await q(`SELECT COUNT(*) n FROM leads WHERE tenant_id=$1 AND state='BOOKED'`),
    review_required: await q(`SELECT COUNT(*) n FROM leads WHERE tenant_id=$1 AND state='REVIEW_REQUIRED'`),
    needs_attention: await q(`SELECT COUNT(*) n FROM leads WHERE tenant_id=$1 AND state IN ('RECONCILE','SYNC_FAILED')`),
    handoff_attempts: await q(`SELECT COUNT(*) n FROM domain_events WHERE tenant_id=$1 AND type='call.state.v1' AND payload->>'to'='HANDOFF'`),
    lost_calls: await q(`SELECT COUNT(*) n FROM call_sessions c WHERE c.tenant_id=$1 AND c.policy_version IS NOT NULL
      AND c.state IN ('ABANDONED','FAILED') AND NOT EXISTS (SELECT 1 FROM leads l WHERE l.call_id=c.id)`),
    usage: { used_cents_estimated: t.usedCents, cap_cents: t.budgetLimitCents },
    data_freshness: new Date(store.now()).toISOString(),
  };
}
