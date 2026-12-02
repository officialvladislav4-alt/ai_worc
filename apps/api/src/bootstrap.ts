// Composition root: the only place where adapters are chosen (injection edge, spec §9).
import { MockAi } from "../../../packages/ai-adapter/src/mock.js";
import { MockCrm } from "../../../packages/crm-adapter/src/index.js";
import type { AiPort, CrmPort } from "../../../packages/domain/src/ports.js";
import { MockTelephony } from "../../../packages/telephony-adapter/src/mock.js";
import { policyFor, TENANT_A, TENANT_B } from "../../../packages/test-fixtures/src/index.js";
import { OutboxWorker } from "../../worker/src/worker.js";
import { buildApp } from "./app.js";
import { IntakeService } from "./intake.js";
import { Store } from "./store.js";

export const DEMO_LINE_A = "+13125550100";
export const DEMO_LINE_B = "+16465550100";

export function bootstrap(opts: { ai?: AiPort; crm?: CrmPort; secret?: string } = {}) {
  const env = process.env.ENV ?? "LOCAL";
  if (env !== "LOCAL") throw new Error(`ENV=${env}: real adapters are not configured yet (gate G2). Refusing to start.`);
  const store = new Store();
  const telephony = new MockTelephony(opts.secret ?? process.env.TELEPHONY_SECRET_REF ?? "local-dev-secret");
  const ai = opts.ai ?? new MockAi();
  const crm = opts.crm ?? new MockCrm();
  const intake = new IntakeService(store, ai, telephony);
  const worker = new OutboxWorker(store, crm);

  for (const [id, name, line] of [[TENANT_A, "Synthetic Heating & Air", DEMO_LINE_A], [TENANT_B, "Other Plumbing Co", DEMO_LINE_B]] as const) {
    store.addTenant({ id, name, status: "ACTIVE", aiDisabled: false, budgetLimitCents: 10_000, maxConcurrent: 1 });
    store.publishPolicy(id, policyFor(line), "seed");
  }
  store.tokens.set("demo-owner-token", { tenant_id: TENANT_A, role: "OWNER", user: "owner@a" });
  store.tokens.set("demo-operator-token", { tenant_id: TENANT_A, role: "OPERATOR", user: "operator@a" });
  store.tokens.set("demo-viewer-token", { tenant_id: TENANT_A, role: "VIEWER", user: "viewer@a" });
  store.tokens.set("tenant-b-owner-token", { tenant_id: TENANT_B, role: "OWNER", user: "owner@b" });

  const app = buildApp({ store, intake, telephony });
  return { app, store, intake, worker, telephony, crm };
}
