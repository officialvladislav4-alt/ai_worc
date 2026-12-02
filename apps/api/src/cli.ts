// Admin CLI, $0 and offline. Usage:
//   npm run cli -- create-tenant "<name>" <budget_cents>
//   npm run cli -- create-user <email> <tenant_id> <ROLE>    (prompts for password; MFA for ADMIN/OWNER)
//   npm run cli -- revoke-sessions <email>
import { createInterface } from "node:readline/promises";
import { AuthService } from "./auth.js";
import { openDb } from "./bootstrap.js";
import { Store } from "./store.js";
import { Vault } from "./vault.js";

const [cmd, ...args] = process.argv.slice(2);
const key = process.env.ENCRYPTION_KEY;
if (!key) { console.error("ENCRYPTION_KEY must be set"); process.exit(1); }
const db = await openDb();
const vault = new Vault(key);
const store = new Store(db, vault);
const auth = new AuthService(store, vault);
const rl = createInterface({ input: process.stdin, output: process.stdout });

try {
  if (cmd === "create-tenant") {
    console.log(await store.addTenant({ name: args[0]!, budgetLimitCents: Number(args[1] ?? 0) }));
  } else if (cmd === "create-user") {
    const [email, tenant_id, role] = args as [string, string, "VIEWER" | "OPERATOR" | "ADMIN" | "OWNER"];
    const password = await rl.question("Password (min 12 chars): ");
    const id = await auth.createUser(email, password, [{ tenant_id, role }]);
    if (role === "ADMIN" || role === "OWNER") {
      const { secret, otpauth } = await auth.enrollMfa(id);
      console.log(`Add to your authenticator app:\n  ${otpauth}\n  (secret: ${secret})`);
      const code = await rl.question("Enter the 6-digit code to confirm: ");
      await auth.confirmMfa(id, code.trim());
    }
    console.log(`created ${email} (${role})`);
  } else if (cmd === "revoke-sessions") {
    const u = (await db.query("SELECT id FROM users WHERE email=$1", [args[0]!.toLowerCase()])).rows[0];
    if (!u) throw new Error("no such user");
    await auth.revokeAllFor(u.id);
    console.log("revoked");
  } else {
    console.log("commands: create-tenant | create-user | revoke-sessions");
  }
} finally { rl.close(); await db.close(); }
