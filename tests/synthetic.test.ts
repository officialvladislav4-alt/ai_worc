import { expect, it } from "vitest";
import { openPglite } from "../apps/api/src/db.js";
import { MockCrm } from "../packages/crm-adapter/src/index.js";
import { gatePassed, runHarness } from "./synthetic/harness.js";

it("DEV-08: 100+ synthetic calls, 30+ critical, all invariants hold", async () => {
  const db = await openPglite();
  const r = await runHarness(db, new MockCrm());
  await db.close();
  expect(r.results.filter((x) => !x.pass)).toEqual([]);
  expect(gatePassed(r)).toBe(true);
}, 120_000);
