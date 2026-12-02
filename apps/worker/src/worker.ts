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
    const now = this.store.now();
    const due = [...this.store.outbox.values()].filter(
      (o) => (o.state === "PENDING" || o.state === "RECONCILE") && o.next_at <= now && o.lease_until <= now);
    for (const op of due) {
      op.lease_until = now + LEASE_MS;
      await this.process(op);
      op.lease_until = 0;
    }
    return due.length;
  }

  private async process(op: Operation) {
    const lead = this.store.leads.get(op.aggregate_id)!;
    const reconciling = op.state === "RECONCILE";
    const res = reconciling
      ? await this.crm.findByCorrelation(op.idem_key)
      : await this.crm.createRequest(lead, op.idem_key);
    op.attempts++;

    if (res.status === "CREATED" || res.status === "BOOKED") {
      // BOOKED is only honoured when the tenant enabled CONFIRM_BOOKING and CRM is authoritative.
      const booked = res.status === "BOOKED" && lead.booking.mode === "CONFIRM_BOOKING";
      this.store.moveLead(lead, booked ? "BOOKED" : "REQUEST_CREATED", "worker", `crm:${res.externalId}`);
      lead.booking.status = booked ? "BOOKED" : "CREATED";
      lead.booking.external_id = res.externalId ?? null;
      op.state = "DONE";
      return;
    }
    if (res.status === "UNKNOWN") {
      if (lead.status !== "RECONCILE") this.store.moveLead(lead, "RECONCILE", "worker", res.reason ?? "UNKNOWN");
      lead.booking.status = "UNKNOWN";
      op.state = "RECONCILE";
      return this.schedule(op);
    }
    if (reconciling && res.reason === "NOT_FOUND") {
      // Authoritative lookup proved no remote write happened: a create is now safe (not blind).
      op.state = "PENDING";
      return this.schedule(op);
    }
    if (res.status === "RETRYABLE") return this.schedule(op);
    this.dead(op, res.reason ?? "REJECTED");
  }

  private schedule(op: Operation) {
    if (op.attempts >= MAX_ATTEMPTS) return this.dead(op, "MAX_ATTEMPTS");
    op.next_at = this.store.now() + BACKOFF_MS[Math.min(op.attempts - 1, BACKOFF_MS.length - 1)]! + this.jitter();
  }

  private dead(op: Operation, reason: string) {
    const lead = this.store.leads.get(op.aggregate_id)!;
    op.state = "DEAD";
    if (lead.status !== "SYNC_FAILED") this.store.moveLead(lead, "SYNC_FAILED", "worker", reason);
    this.store.logAudit("worker", op.tenant_id, "ops.alert.dlq", op.id, reason);
  }
}
