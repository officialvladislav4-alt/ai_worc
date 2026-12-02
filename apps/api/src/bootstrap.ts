// Composition root: the only place where adapters and the database are chosen (spec §9).
// Zero-cost defaults: embedded Postgres (PGlite), rule-based dialogue, manual CRM queue.
import { RuleBasedAi } from "../../../packages/ai-adapter/src/rules.js";
import { MockCrm } from "../../../packages/crm-adapter/src/index.js";
import type { AiPort, CrmPort } from "../../../packages/domain/src/ports.js";
import { MockTelephony } from "../../../packages/telephony-adapter/src/mock.js";
import { policyFor, TENANT_A, TENANT_B } from "../../../packages/test-fixtures/src/index.js";
import { OutboxWorker } from "../../worker/src/worker.js";
import { buildApp } from "./app.js";
import { type Db, openPglite, openPostgres } from "./db.js";
import { IntakeService } from "./intake.js";
import { Store } from "./store.js";
import { Vault } from "./vault.js";

export const DEMO_LINE_A = "+13125550100";
export const DEMO_LINE_B = "+16465550100";

export async function openDb(): Promise<Db> {
  if (process.env.DATABASE_URL) return openPostgres(process.env.DATABASE_URL);
  return openPglite(process.env.PGLITE_DIR); // unset => in-memory
}

export async function bootstrap(opts: { ai?: AiPort; crm?: CrmPort; secret?: string; db?: Db; seed?: boolean } = {}) {
  const env = process.env.ENV ?? "LOCAL";
  if (env !== "LOCAL") throw new Error(`ENV=${env}: real telephony is not configured yet (gate G2). Refusing to start.`);
  const db = opts.db ?? (await openDb());
  const store = new Store(db, new Vault(process.env.ENCRYPTION_KEY ?? "local-dev-only-key"));
  const telephony = new MockTelephony(opts.secret ?? process.env.TELEPHONY_SECRET_REF ?? "local-dev-secret");
  const ai = opts.ai ?? new RuleBasedAi();
  const crm = opts.crm ?? new MockCrm();
  const intake = new IntakeService(store, ai, telephony);
  const worker = new OutboxWorker(store, crm);
  if (opts.seed !== false && !(await store.tenant(TENANT_A))) await seedDemo(store);
  const app = buildApp({ store, intake, telephony });
  return { app, store, intake, worker, telephony, crm, db };
}

/** Synthetic demo tenants and tokens. LOCAL only. */
async function seedDemo(store: Store) {
  for (const [id, name, line] of [[TENANT_A, "Synthetic Heating & Air", DEMO_LINE_A], [TENANT_B, "Other Plumbing Co", DEMO_LINE_B]] as const) {
    await store.addTenant({ id, name, budgetLimitCents: 10_000, maxConcurrent: 1 });
    await store.publishPolicy(id, policyFor(line), "seed");
  }
  await store.addToken("demo-owner-token", { tenant_id: TENANT_A, role: "OWNER", user: "owner@a" });
  await store.addToken("demo-operator-token", { tenant_id: TENANT_A, role: "OPERATOR", user: "operator@a" });
  await store.addToken("demo-viewer-token", { tenant_id: TENANT_A, role: "VIEWER", user: "viewer@a" });
  await store.addToken("tenant-b-owner-token", { tenant_id: TENANT_B, role: "OWNER", user: "owner@b" });
}
