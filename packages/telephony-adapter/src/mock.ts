// Mock telephony (LOCAL). Signature = hex HMAC-SHA256 of the raw body. The Twilio adapter must
// use Twilio's official validator instead (spec §13); never hand-roll it for production.
import { createHmac, timingSafeEqual } from "node:crypto";
import type { TelephonyPort } from "../../domain/src/ports.js";

export class MockTelephony implements TelephonyPort {
  transfers: { callRef: string; number: string }[] = [];
  failTransfers = false;
  constructor(private secret: string) {}

  sign(rawBody: string) { return createHmac("sha256", this.secret).update(rawBody).digest("hex"); }

  verifySignature(rawBody: string, signature: string | undefined): boolean {
    if (!signature) return false;
    const a = Buffer.from(this.sign(rawBody)); const b = Buffer.from(signature);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  async transfer(callRef: string, number: string) {
    if (this.failTransfers) return { ok: false };
    this.transfers.push({ callRef, number });
    return { ok: true };
  }
}
