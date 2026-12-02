// Encrypted backups (spec §29: daily encrypted backup, RPO <= 24 h, tested restore). $0: local files.
// Embedded DB: PGlite data-dir dump. Self-hosted Postgres: pg_dump/pg_restore custom format.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Db } from "./db.js";
import { openPglite } from "./db.js";
import type { Vault } from "./vault.js";

const MAGIC = Buffer.from("BIGCATBK1");

export async function createBackup(db: Db, vault: Vault, dir: string, now = new Date()) {
  const raw = db.dump ? await db.dump()
    : execFileSync("pg_dump", ["-Fc", "--no-owner", process.env.DATABASE_URL!], { maxBuffer: 1 << 30 });
  const kind = db.dump ? "pglite" : "pgdump";
  const sealed = Buffer.concat([MAGIC, Buffer.from(kind.padEnd(8)), vault.sealBytes(raw)]);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `bigcat-${now.toISOString().replace(/[:.]/g, "-")}.${kind}.enc`);
  writeFileSync(file, sealed, { mode: 0o600 });
  return { file, bytes: sealed.length, sha256: createHash("sha256").update(sealed).digest("hex") };
}

/** Decrypts and verifies a backup. Wrong key or tampering fails the AES-GCM tag check. */
export function readBackup(file: string, vault: Vault) {
  const b = readFileSync(file);
  if (!b.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("not a Big Cat backup");
  const kind = b.subarray(MAGIC.length, MAGIC.length + 8).toString().trim() as "pglite" | "pgdump";
  return { kind, raw: vault.openBytes(b.subarray(MAGIC.length + 8)) };
}

/** Restores into a fresh embedded DB (drill) or into DATABASE_URL via pg_restore. */
export async function restoreBackup(file: string, vault: Vault, target?: { pgliteDir?: string }) {
  const { kind, raw } = readBackup(file, vault);
  if (kind === "pglite") return openPglite(target?.pgliteDir, raw);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, raw, { mode: 0o600 });
  try { execFileSync("pg_restore", ["--clean", "--if-exists", "--no-owner", "-d", process.env.DATABASE_URL!, tmp]); }
  finally { writeFileSync(tmp, ""); }
  return null;
}

/** Row counts per table: used by the drill to prove the restore is complete. */
export async function tableCounts(db: Db) {
  const tables = (await db.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY 1")).rows.map((r) => r.tablename as string);
  const out: Record<string, number> = {};
  for (const t of tables) out[t] = Number((await db.query(`SELECT COUNT(*) n FROM "${t}"`)).rows[0]!.n);
  return out;
}
