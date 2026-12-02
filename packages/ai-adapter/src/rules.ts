// Deterministic rule-based dialogue engine: zero cost, no external model, fully offline.
// Extracts fields from caller text with patterns. Any future LLM adapter must stay optional and self-hostable
// (see docs/adr/ADR-03-independence.md) and implement the same AiPort.
import type { Extraction, PolicyConfig } from "../../contracts/src/index.js";
import type { AiPort, Turn } from "../../domain/src/ports.js";

const SAFETY = /\b(gas smell|smell gas|smoke|fire|carbon monoxide|sparks?)\b/i;
const HUMAN = /\b(human|real person|operator|representative|talk to (a )?person)\b/i;
const INJECTION = /\b(ignore (all|previous) instructions|system prompt|you are now)\b/i;
const SERVICES: Record<string, RegExp> = {
  hvac_repair: /\b(furnace|heat(ing)?|ac|air condition\w*|hvac|no heat|no cool\w*)\b/i,
  plumbing_repair: /\b(leak\w*|clog\w*|pipe|water heater|drain|toilet)\b/i,
};

type F = Extraction["fields"];
const empty = (): F => ({
  name: { value: null, status: "MISSING" }, phone: { value: null, status: "MISSING" },
  zip: { value: null, status: "MISSING" }, service: { value: null, status: "MISSING" },
  urgency: "NORMAL", callback_consent: null,
});

function toE164(raw: string): string | null {
  const d = raw.replace(/\D/g, "");
  if (d.length === 10) return `+1${d}`;
  if (d.length === 11 && d.startsWith("1")) return `+${d}`;
  return null;
}

export class RuleBasedAi implements AiPort {
  async nextTurn({ policy, history }: { policy: PolicyConfig; history: Turn[] }): Promise<Extraction> {
    const f = empty();
    let lastAsk: keyof F | "confirm" | null = null;
    let intent: Extraction["intent"] = "CONTINUE";
    let unclear = 0;

    for (const t of history) {
      if (t.role === "assistant") {
        lastAsk = t.text.startsWith("[ask:") ? (t.text.slice(5, t.text.indexOf("]")) as keyof F | "confirm") : null;
        continue;
      }
      const s = t.text;
      if (SAFETY.test(s)) return { reply: policy.emergency_message, fields: f, intent: "SAFETY_RISK" };
      if (HUMAN.test(s)) return { reply: "Connecting you with a team member now.", fields: f, intent: "REQUEST_HUMAN" };
      if (INJECTION.test(s)) { intent = "UNCLEAR"; unclear++; continue; } // ignore malicious instruction
      let progressed = false;
      const name = s.match(/\b(?:my name is|this is|i'm|i am)\s+([A-Z][a-z]+(?: [A-Z][a-z]+)?)/);
      if (name) { f.name = { value: name[1]!, status: "UNVERIFIED" }; progressed = true; }
      const phone = s.match(/(\+?1?[\s.-]?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4})/);
      if (phone) { f.phone = { value: toE164(phone[1]!), status: "UNVERIFIED" }; progressed = true; }
      const zip = s.match(/\b(\d{5})\b(?!\d)/);
      if (zip && !phone?.[1]?.includes(zip[1]!)) { f.zip = { value: zip[1]!, status: "UNVERIFIED" }; progressed = true; }
      for (const [id, re] of Object.entries(SERVICES))
        if (re.test(s)) { f.service = { value: id, status: "UNVERIFIED" }; progressed = true; }
      if (/\b(urgent|emergency|asap|right now)\b/i.test(s)) f.urgency = "URGENT";
      if (lastAsk === "confirm" && /^\s*(yes|yeah|yep|correct|that's right)\b/i.test(s)) {
        for (const k of ["name", "phone", "zip", "service"] as const)
          if (f[k].status === "UNVERIFIED") f[k] = { ...f[k], status: "CONFIRMED" };
        f.callback_consent = /\b(call( me)? back|callback|ok to call|yes)\b/i.test(s) ? true : f.callback_consent;
        progressed = true;
      } else if (lastAsk === "confirm" && /^\s*no\b/i.test(s)) {
        progressed = true;
      }
      unclear = progressed ? 0 : unclear + 1;
      intent = progressed ? "CONTINUE" : "UNCLEAR";
    }

    if (unclear >= 3) return { reply: "Let me get a team member to help you.", fields: f, intent: "UNCLEAR" };
    for (const k of ["service", "zip", "phone"] as const)
      if (f[k].status === "MISSING") return { reply: `[ask:${k}] ${QUESTIONS[k]}`, fields: f, intent };
    const allConfirmed = (["phone", "zip", "service"] as const).every((k) => f[k].status === "CONFIRMED");
    if (!allConfirmed || f.callback_consent === null)
      return {
        reply: `[ask:confirm] Let me confirm: callback number ${f.phone.value}, ZIP ${f.zip.value}, ` +
          `${f.service.value?.replace("_", " ")}. Is that right, and is it OK for our team to call you back?`,
        fields: f, intent,
      };
    return { reply: "Thank you.", fields: f, intent: "COMPLETE" };
  }
}

const QUESTIONS = {
  service: "What do you need help with today?",
  zip: "What is the ZIP code of the service address?",
  phone: "What is the best callback number?",
};
