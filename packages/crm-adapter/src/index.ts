// CRM adapters (spec §16). Manual queue is the default; MockCrm simulates provider faults for QA.
import type { CrmResult, Lead } from "../../contracts/src/index.js";
import type { CrmPort } from "../../domain/src/ports.js";

/** No external CRM: the request lives in Big Cat's persistent manual queue. */
export class ManualQueueCrm implements CrmPort {
  readonly kind = "manual";
  async createRequest(_lead: Lead, key: string): Promise<CrmResult> {
    return { status: "CREATED", externalId: `manual:${key}` };
  }
  async findByCorrelation(key: string): Promise<CrmResult> {
    return { status: "CREATED", externalId: `manual:${key}` };
  }
}

export type MockMode = "ok" | "timeout_after_write" | "timeout_before_write" | "reject" | "rate_limited";

/** Simulated remote CRM with idempotent lookup by correlation key. */
export class MockCrm implements CrmPort {
  readonly kind = "mock";
  mode: MockMode = "ok";
  readonly records = new Map<string, string>(); // key -> external id
  calls = 0;

  async createRequest(_lead: Lead, key: string): Promise<CrmResult> {
    this.calls++;
    switch (this.mode) {
      case "reject": return { status: "REJECTED", reason: "VALIDATION" };
      case "rate_limited": return { status: "RETRYABLE", reason: "429" };
      case "timeout_before_write": return { status: "UNKNOWN", reason: "TIMEOUT" };
      case "timeout_after_write":
        this.records.set(key, this.records.get(key) ?? `crm_${this.records.size + 1}`);
        return { status: "UNKNOWN", reason: "TIMEOUT" };
      case "ok": {
        const id = this.records.get(key) ?? `crm_${this.records.size + 1}`;
        this.records.set(key, id);
        return { status: "CREATED", externalId: id };
      }
    }
  }

  async findByCorrelation(key: string): Promise<CrmResult> {
    const id = this.records.get(key);
    return id ? { status: "CREATED", externalId: id } : { status: "REJECTED", reason: "NOT_FOUND" };
  }
}
