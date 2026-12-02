// Qualified-lead rule (spec §15): contact confirmed, service/ZIP supported, callback consent,
// no unresolved safety flag. Anything else stays REVIEW_REQUIRED. Never store guessed values.
import type { Extraction, PolicyConfig } from "../../contracts/src/index.js";
import { serviceAllowed } from "./policy.js";

export type QualificationResult = { qualified: true } | { qualified: false; reason: string };

export function qualify(policy: PolicyConfig, f: Extraction["fields"], safetyFlag: boolean): QualificationResult {
  if (safetyFlag) return { qualified: false, reason: "SAFETY_FLAG" };
  if (f.phone.status !== "CONFIRMED" || !f.phone.value) return { qualified: false, reason: "PHONE_NOT_CONFIRMED" };
  if (f.zip.status !== "CONFIRMED") return { qualified: false, reason: "ZIP_NOT_CONFIRMED" };
  if (f.service.status !== "CONFIRMED") return { qualified: false, reason: "SERVICE_NOT_CONFIRMED" };
  const svc = serviceAllowed(policy, f.service.value, f.zip.value);
  if (!svc.ok) return { qualified: false, reason: svc.reason };
  if (f.callback_consent !== true) return { qualified: false, reason: "NO_CALLBACK_CONSENT" };
  return { qualified: true };
}

/** Keep only values the model marked CONFIRMED or UNVERIFIED; MISSING -> null. */
export const keep = (x: { value: string | null; status: string }) => (x.status === "MISSING" ? null : x.value);
