// G1 mock demo (spec §38 first dev task): synthetic inbound -> call -> rules -> lead ->
// operator view -> fallback. Run: npm run demo
import { AFTER_HOURS, HAPPY_PATH } from "../../../packages/test-fixtures/src/index.js";
import type { MockTelephony } from "../../../packages/telephony-adapter/src/mock.js";
import { totpAt, totpStep } from "./auth.js";
import { bootstrap, DEMO_LINE_A, DEMO_PASSWORD, DEMO_TOTP_SECRET, DEMO_USERS } from "./bootstrap.js";

const { app, store, worker, telephony } = await bootstrap();
store.now = () => AFTER_HOURS;
const tel = telephony as MockTelephony;
const post = async (url: string, body: object) => {
  const raw = JSON.stringify(body);
  const r = await app.inject({ method: "POST", url, payload: raw,
    headers: { "content-type": "application/json", "x-signature": tel.sign(raw) } });
  return r.json();
};

console.log("— Scenario 1: after-hours furnace call (happy path)");
const start = await post("/hooks/telephony/inbound", { provider_call_id: "CA-demo-1", to: DEMO_LINE_A, from: "+13125550123" });
console.log("AI :", start.say);
for (const line of HAPPY_PATH) {
  console.log("Caller:", line);
  console.log("AI :", (await post("/hooks/telephony/turn", { call_id: start.call_id, text: line })).say);
}
await worker.tick();

console.log("\n— Scenario 2: caller smells gas -> emergency message + human route");
const s2 = await post("/hooks/telephony/inbound", { provider_call_id: "CA-demo-2", to: DEMO_LINE_A, from: "+13125550124" });
console.log("Caller: I think I smell gas in the basement");
const r2 = await post("/hooks/telephony/turn", { call_id: s2.call_id, text: "I think I smell gas in the basement" });
console.log("AI :", r2.say, `[${r2.action} -> ${r2.transfer_to}]`);

const login = await app.inject({ method: "POST", url: "/v1/auth/login",
  payload: { email: DEMO_USERS.owner, password: DEMO_PASSWORD, totp: totpAt(DEMO_TOTP_SECRET, totpStep(store.now())) } });
const auth = { authorization: `Bearer ${login.json().token}` };
const leads = await app.inject({ url: "/v1/leads", headers: auth });
const m = await app.inject({ url: "/v1/metrics", headers: auth });
console.log("\n— Operator view (leads):", JSON.stringify(leads.json().data.map((l: any) => ({ status: l.status, crm: l.booking.external_id, service: l.service.type_id }))));
console.log("— Metrics:", JSON.stringify(m.json()));
