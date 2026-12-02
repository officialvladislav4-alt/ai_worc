// Outbox worker (spec §17, §20): lease, at-least-once, dedup by idempotency key,
// backoff 15s/1m/5m/15m (+jitter), max 5 attempts -> DLQ. Unknown write => RECONCILE, never blind retry.
import type { CrmPort } from "../../../packages/domain/src/ports.js";
import type { Operation, Store } from "../../api/src/store.js";

const BACKOFF_MS = [15_000, 60_000, 300_000, 900_000];
const MAX_ATTEMPTS = 5;
const LEASE_MS = 30_000;

export class OutboxWorker {
  constructor(private store: Store, private crm: CrmPort, private jitter = () => Math.random() * 1000) {}

  async tick(): Promise<number> {
    const due = await this.store.claimDue(LEASE_MS);
    for (const op of due) await this.process(op);
    return due.length;
  }

  private async process(op: Operation) {
    const lead = (await this.store.lead(op.tenant_id, op.aggregate_id))!;
    const reconciling = op.state === "RECONCILE";
    const res = reconciling ? await this.crm.findByCorrelation(op.idem_key) : await this.crm.createRequest(lead, op.idem_key);
    op.attempts++;

    if (res.status === "CREATED" || res.status === "BOOKED") {
      // BOOKED is honoured only with CONFIRM_BOOKING and an authoritative CRM result.
      const booked = res.status === "BOOKED" && lead.booking.mode === "CONFIRM_BOOKING";
      await this.store.moveLead(lead, booked ? "BOOKED" : "REQUEST_CREATED", "worker", `crm:${res.externalId}`, lead.version,
        { status: booked ? "BOOKED" : "CREATED", external_id: res.externalId ?? null });
      op.state = "DONE";
      return this.store.saveOp(op);
    }
    if (res.status === "UNKNOWN") {
      if (lead.status !== "RECONCILE") await this.store.moveLead(lead, "RECONCILE", "worker", res.reason ?? "UNKNOWN", lead.version, { status: "UNKNOWN" });
      op.state = "RECONCILE";
      return this.schedule(op);
    }
    if (reconciling && res.reason === "NOT_FOUND") {
      op.state = "PENDING"; // authoritative lookup proved no remote write: a create is now safe
      return this.schedule(op);
    }
    if (res.status === "RETRYABLE") return this.schedule(op);
    return this.dead(op, res.reason ?? "REJECTED");
  }

  private async schedule(op: Operation) {
    if (op.attempts >= MAX_ATTEMPTS) return this.dead(op, "MAX_ATTEMPTS");
    op.next_at = this.store.now() + BACKOFF_MS[Math.min(op.attempts - 1, BACKOFF_MS.length - 1)]! + this.jitter();
    await this.store.saveOp(op);
  }

  private async dead(op: Operation, reason: string) {
    const lead = (await this.store.lead(op.tenant_id, op.aggregate_id))!;
    op.state = "DEAD";
    await this.store.saveOp(op);
    if (lead.status !== "SYNC_FAILED") await this.store.moveLead(lead, "SYNC_FAILED", "worker", reason);
    await this.store.audit("worker", op.tenant_id, "ops.alert.dlq", op.id, reason);
  }
}
