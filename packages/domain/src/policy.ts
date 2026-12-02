// Policy engine (spec §14). Pure logic: no vendor SDKs, no DB.
import type { PolicyConfig } from "../../contracts/src/index.js";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;

/** Local wall-clock parts in the tenant timezone (DST-correct via Intl). */
export function localParts(at: Date, timezone: string) {
  const f = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone, hourCycle: "h23", weekday: "short",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  });
  const p = Object.fromEntries(f.formatToParts(at).map((x) => [x.type, x.value]));
  const day = DAYS[["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(p.weekday!)]!;
  return { day, date: `${p.year}-${p.month}-${p.day}`, hhmm: `${p.hour}:${p.minute}` };
}

export function isBusinessOpen(policy: PolicyConfig, at: Date): boolean {
  const { day, date, hhmm } = localParts(at, policy.timezone);
  if (policy.holidays.includes(date)) return false;
  return (policy.hours[day] ?? []).some(([from, to]) => hhmm >= from && hhmm < to);
}

export type RoutingInput = {
  tenantKnown: boolean;
  tenantActive: boolean;
  aiDisabled: boolean;
  budgetExceeded: boolean;
  concurrencyExceeded: boolean;
  lineBusy: boolean; // overflow signal from the client's line
  policy: PolicyConfig | null;
  at: Date;
};

export type RoutingDecision =
  | { action: "AI"; reason: string }
  | { action: "BYPASS"; reason: string };

/** Rule priority: disabled/cap/unknown tenant -> BYPASS; then schedule / mode. */
export function decideRouting(i: RoutingInput): RoutingDecision {
  if (!i.tenantKnown) return { action: "BYPASS", reason: "UNKNOWN_TENANT" };
  if (!i.tenantActive) return { action: "BYPASS", reason: "TENANT_DISABLED" };
  if (i.aiDisabled) return { action: "BYPASS", reason: "AI_DISABLED" };
  if (!i.policy) return { action: "BYPASS", reason: "NO_ACTIVE_POLICY" };
  if (i.budgetExceeded) return { action: "BYPASS", reason: "BUDGET_CAP" };
  if (i.concurrencyExceeded) return { action: "BYPASS", reason: "CONCURRENCY_CAP" };
  const open = isBusinessOpen(i.policy, i.at);
  switch (i.policy.mode) {
    case "ALWAYS": return { action: "AI", reason: "MODE_ALWAYS" };
    case "AFTER_HOURS":
      return open ? { action: "BYPASS", reason: "BUSINESS_OPEN" } : { action: "AI", reason: "AFTER_HOURS" };
    case "OVERFLOW":
      if (!open) return { action: "AI", reason: "AFTER_HOURS" };
      return i.lineBusy ? { action: "AI", reason: "OVERFLOW" } : { action: "BYPASS", reason: "LINE_AVAILABLE" };
  }
}

export function serviceAllowed(policy: PolicyConfig, serviceId: string | null, zip: string | null) {
  if (!serviceId || !zip) return { ok: false as const, reason: "MISSING_SERVICE_OR_ZIP" };
  if (!policy.services.some((s) => s.id === serviceId && s.enabled))
    return { ok: false as const, reason: "SERVICE_NOT_OFFERED" };
  if (!policy.service_zips.includes(zip)) return { ok: false as const, reason: "OUTSIDE_SERVICE_AREA" };
  return { ok: true as const };
}
