// Synthetic tenant, policy and conversations. No real people or numbers (555-01xx range).
import type { PolicyConfig } from "../../contracts/src/index.js";

export const TENANT_A = "11111111-1111-4111-8111-111111111111";
export const TENANT_B = "22222222-2222-4222-8222-222222222222";

export const policyFor = (inbound: string, overrides: Partial<PolicyConfig> = {}): PolicyConfig => ({
  version: 1, mode: "AFTER_HOURS", timezone: "America/Chicago",
  hours: { mon: [["08:00", "17:00"]], tue: [["08:00", "17:00"]], wed: [["08:00", "17:00"]],
    thu: [["08:00", "17:00"]], fri: [["08:00", "17:00"]] },
  holidays: ["2027-01-01"],
  service_zips: ["60601", "60602"],
  services: [{ id: "hvac_repair", enabled: true }, { id: "plumbing_repair", enabled: true }],
  fallback_route_ref: "route_primary", inbound_number: inbound, fallback_number: "+13125550199",
  recording: "OFF", max_call_seconds: 480, booking_mode: "REQUEST_ONLY",
  disclosure: "Hi, you've reached Synthetic Heating & Air. I'm a virtual assistant, not a person; you can ask for a team member at any time.",
  emergency_message: "If you smell gas or see smoke or fire, leave the building now and call 911 or your gas utility from a safe place. I'm connecting you with our on-call team.",
  ...overrides,
});

/** Monday 2027-01-04 20:00 America/Chicago (after hours) and 10:00 (open). */
export const AFTER_HOURS = Date.parse("2027-01-05T02:00:00Z");
export const BUSINESS_HOURS = Date.parse("2027-01-04T16:00:00Z");

export const HAPPY_PATH = [
  "My furnace stopped working, there's no heat",
  "The ZIP is 60601",
  "Call me at 312-555-0123",
  "Yes, that's right, please call me back",
];
