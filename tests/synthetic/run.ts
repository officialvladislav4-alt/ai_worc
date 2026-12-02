// npm run qa:synthetic -> runs 100+ synthetic calls, writes docs/qa/synthetic-report.md, exits 1 if the gate fails.
import { execSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { openPglite } from "../../apps/api/src/db.js";
import { MockCrm } from "../../packages/crm-adapter/src/index.js";
import { gatePassed, report, runHarness } from "./harness.js";

const db = await openPglite();
const r = await runHarness(db, new MockCrm());
await db.close();
const commit = (() => { try { return execSync("git rev-parse --short HEAD").toString().trim(); } catch { return "unknown"; } })();
mkdirSync("docs/qa", { recursive: true });
writeFileSync("docs/qa/synthetic-report.md", report(r, commit));
const ok = gatePassed(r);
console.log(`${r.results.filter((x) => x.pass).length}/${r.results.length} passed; gate ${ok ? "PASSED" : "FAILED"}`);
for (const f of r.results.filter((x) => !x.pass)) console.log(`  ${f.id} ${f.kind}: ${f.detail}`);
process.exit(ok ? 0 : 1);
