// Composition root: the only place where adapters and the database are chosen (spec §9).
// Zero-cost defaults: embedded Postgres (PGlite), rule-based dialogue, manual CRM queue.
import { RuleBasedAi } from "../../../packages/ai-adapter/src/rules.js";
import { MockCrm } from "../../../packages/crm-adapter/src/index.js";
import type { AiPort, CrmPort } from "../../../packages/domain/src/ports.js";
import { MockTelephony } from "../../../packages/telephony-adapter/src/mock.js";
import { policyFor, TENANT_A, TENANT_B } from "../../../packages/test-fixtures/src/index.js";
import { OutboxWorker } from "../../worker/src/worker.js";
import { buildApp } from "./app.js";
import { AuthService } from "./auth.js";
import { type Db, openPglite, openPostgres } from "./db.js";
import { IntakeService } from "./intake.js";
import { Store } from "./store.js";
import { Vault } from "./vault.js";

export const DEMO_LINE_A = "+13125550100";
export const DEMO_LINE_B = "+16465550100";
/** LOCAL demo credentials only. A public test secret, never used outside ENV=LOCAL. */
export const DEMO_PASSWORD = "demo-password-123";
export const DEMO_TOTP_SECRET = "JBSWY3DPEHPK3PXP";
export const DEMO_USERS = {
  owner: "owner@a.demo", admin: "admin@a.demo", operator: "operator@a.demo", viewer: "viewer@a.demo", ownerB: "owner@b.demo",
} as const;

export async function openDb(): Promise<Db> {
  if (process.env.DATABASE_URL) return openPostgres(process.env.DATABASE_URL);
  return openPglite(process.env.PGLITE_DIR); // unset => in-memory
}

export async function bootstrap(opts: { ai?: AiPort; crm?: CrmPort; secret?: string; db?: Db; seed?: boolean } = {}) {
  const env = process.env.ENV ?? "LOCAL";
  if (env !== "LOCAL") throw new Error(`ENV=${env}: real telephony is not configured yet (gate G2). Refusing to start.`);
  const db = opts.db ?? (await openDb());
  const vault = new Vault(process.env.ENCRYPTION_KEY ?? "local-dev-only-key");
  const store = new Store(db, vault);
  const auth = new AuthService(store, vault);
  const telephony = new MockTelephony(opts.secret ?? process.env.TELEPHONY_SECRET_REF ?? "local-dev-secret");
  const ai = opts.ai ?? new RuleBasedAi();
  const crm = opts.crm ?? new MockCrm();
  const intake = new IntakeService(store, ai, telephony);
  const worker = new OutboxWorker(store, crm);
  if (opts.seed !== false && !(await store.tenant(TENANT_A))) await seedDemo(store, auth);
  const app = buildApp({ store, intake, telephony, auth });
  return { app, store, intake, worker, telephony, crm, db, auth };
}

/** Synthetic demo tenants and users. LOCAL only. */
async function seedDemo(store: Store, auth: AuthService) {
  for (const [id, name, line] of [[TENANT_A, "Synthetic Heating & Air", DEMO_LINE_A], [TENANT_B, "Other Plumbing Co", DEMO_LINE_B]] as const) {
    await store.addTenant({ id, name, budgetLimitCents: 10_000, maxConcurrent: 1 });
    await store.publishPolicy(id, policyFor(line), "seed");
  }
  const users: [string, string, "OWNER" | "ADMIN" | "OPERATOR" | "VIEWER"][] = [
    [DEMO_USERS.owner, TENANT_A, "OWNER"], [DEMO_USERS.admin, TENANT_A, "ADMIN"], [DEMO_USERS.operator, TENANT_A, "OPERATOR"],
    [DEMO_USERS.viewer, TENANT_A, "VIEWER"], [DEMO_USERS.ownerB, TENANT_B, "OWNER"],
  ];
  for (const [email, tenant_id, role] of users) {
    const id = await auth.createUser(email, DEMO_PASSWORD, [{ tenant_id, role }]);
    if (role === "OWNER" || role === "ADMIN") await auth.setTotpSecret(id, DEMO_TOTP_SECRET, true);
  }
}
