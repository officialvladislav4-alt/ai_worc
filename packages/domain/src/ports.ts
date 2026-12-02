// Port interfaces (spec §9, §13, §16). Adapters implement these; domain never imports vendors.
import type { CrmResult, Extraction, Lead, PolicyConfig } from "../../contracts/src/index.js";

export type Turn = { role: "caller" | "assistant"; text: string };

/** Conversation brain. Real provider (realtime voice or STT+LLM+TTS) is chosen by ADR-02. */
export interface AiPort {
  nextTurn(input: { policy: PolicyConfig; history: Turn[] }): Promise<Extraction>;
}

export interface TelephonyPort {
  /** Validate provider signature over the raw body. Invalid -> no side effects. */
  verifySignature(rawBody: string, signature: string | undefined): boolean;
  transfer(callRef: string, number: string): Promise<{ ok: boolean }>;
}

export interface CrmPort {
  readonly kind: string;
  createRequest(lead: Lead, idempotencyKey: string): Promise<CrmResult>;
  findByCorrelation(idempotencyKey: string): Promise<CrmResult>;
}
