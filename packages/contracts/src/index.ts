// Shared contracts (spec §14, §15, §16, §20). Zod is the source of truth for runtime validation.
import { z } from "zod";

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const Day = z.enum(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]);

export const PolicyConfig = z.object({
  version: z.number().int().positive(),
  mode: z.enum(["AFTER_HOURS", "OVERFLOW", "ALWAYS"]),
  timezone: z.string().refine((tz) => {
    try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return true; } catch { return false; }
  }, "invalid IANA timezone"),
  hours: z.partialRecord(Day, z.array(z.tuple([hhmm, hhmm]))),
  holidays: z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).default([]),
  service_zips: z.array(z.string().regex(/^\d{5}$/)),
  services: z.array(z.object({ id: z.string().min(1), enabled: z.boolean() })),
  fallback_route_ref: z.string().min(1),
  inbound_number: z.string().regex(/^\+[1-9]\d{6,14}$/),
  fallback_number: z.string().regex(/^\+[1-9]\d{6,14}$/),
  recording: z.enum(["OFF", "ON"]),
  max_call_seconds: z.number().int().positive().max(3600),
  booking_mode: z.enum(["REQUEST_ONLY", "CONFIRM_BOOKING"]),
  disclosure: z.string().min(1),
  emergency_message: z.string().min(1),
}).refine((p) => p.fallback_number !== p.inbound_number, {
  message: "fallback route cannot equal AI inbound line (loop prevention)",
  path: ["fallback_number"],
});
export type PolicyConfig = z.infer<typeof PolicyConfig>;

export const CallState = z.enum([
  "NEW", "ROUTING", "AI_ACTIVE", "QUALIFYING", "LEAD_READY", "REQUEST_PENDING", "HANDOFF",
  "CALLBACK_PENDING", "COMPLETED", "ABANDONED", "FAILED", "BYPASSED",
]);
export type CallState = z.infer<typeof CallState>;

export const FieldStatus = z.enum(["CONFIRMED", "UNVERIFIED", "MISSING"]);
export type FieldStatus = z.infer<typeof FieldStatus>;

export const LeadState = z.enum([
  "QUALIFIED", "REVIEW_REQUIRED", "REQUEST_PENDING", "REQUEST_CREATED", "BOOKED",
  "RECONCILE", "CALLBACK_PENDING", "SYNC_FAILED", "RESOLVED",
]);
export type LeadState = z.infer<typeof LeadState>;

export const Lead = z.object({
  lead_id: z.string().uuid(),
  tenant_id: z.string().uuid(),
  call_id: z.string().uuid(),
  policy_version: z.number().int(),
  contact: z.object({
    name: z.string().nullable(),
    phone_e164: z.string().regex(/^\+[1-9]\d{6,14}$/).nullable(),
    phone_status: FieldStatus,
  }),
  service: z.object({
    type_id: z.string().nullable(),
    zip: z.string().regex(/^\d{5}$/).nullable(),
    address_status: FieldStatus,
  }),
  urgency: z.enum(["NORMAL", "URGENT"]),
  status: LeadState,
  review_reason: z.string().nullable(),
  booking: z.object({
    mode: z.enum(["REQUEST_ONLY", "CONFIRM_BOOKING"]),
    status: z.enum(["NOT_REQUESTED", "PENDING", "CREATED", "BOOKED", "UNKNOWN", "REJECTED"]),
    external_id: z.string().nullable(),
  }),
  consent: z.object({ callback: z.boolean(), recording: z.boolean() }),
  version: z.number().int(),
  created_at: z.string(),
});
export type Lead = z.infer<typeof Lead>;

/** What the AI proposes per turn (spec §12). Proposals only — the policy layer decides. */
export const Extraction = z.object({
  reply: z.string(),
  fields: z.object({
    name: z.object({ value: z.string().nullable(), status: FieldStatus }),
    phone: z.object({ value: z.string().nullable(), status: FieldStatus }),
    zip: z.object({ value: z.string().nullable(), status: FieldStatus }),
    service: z.object({ value: z.string().nullable(), status: FieldStatus }),
    urgency: z.enum(["NORMAL", "URGENT"]),
    callback_consent: z.boolean().nullable(),
  }),
  intent: z.enum(["CONTINUE", "REQUEST_HUMAN", "SAFETY_RISK", "COMPLETE", "UNCLEAR"]),
});
export type Extraction = z.infer<typeof Extraction>;

export type CrmResult = {
  status: "CREATED" | "BOOKED" | "UNKNOWN" | "REJECTED" | "RETRYABLE";
  externalId?: string;
  reason?: string;
};

export type DomainEvent = {
  event_id: string;
  type: string;
  tenant_id: string;
  aggregate_id: string;
  sequence: number;
  correlation_id: string;
  occurred_at: string;
  payload: Record<string, unknown>;
};

export type Role = "VIEWER" | "OPERATOR" | "ADMIN" | "OWNER";
