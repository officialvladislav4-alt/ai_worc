// Minimal DB port. Same SQL runs on PGlite (embedded, LOCAL/tests) and self-hosted PostgreSQL (pg).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export type Row = Record<string, any>;
export interface Tx { query<T extends Row = Row>(sql: string, params?: unknown[]): Promise<{ rows: T[] }> }
export interface Db extends Tx {
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  close(): Promise<void>;
  /** Embedded DB only: gzipped data directory for backups. */
  dump?(): Promise<Uint8Array>;
}

const MIGRATIONS = ["001_init.sql", "002_auth_rls.sql", "003_exports.sql"].map((f) => fileURLToPath(new URL(`../../../infra/migrations/${f}`, import.meta.url)));

export async function migrate(db: Db) {
  await db.query("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY)");
  for (const path of MIGRATIONS) {
    const name = path.split("/").pop()!;
    const done = await db.query("SELECT 1 FROM schema_migrations WHERE name = $1", [name]);
    if (done.rows.length) continue;
    await db.transaction(async (tx) => {
      for (const stmt of splitSql(readFileSync(path, "utf8"))) await tx.query(stmt);
      await tx.query("INSERT INTO schema_migrations(name) VALUES ($1)", [name]);
    });
  }
}

/** Split on top-level semicolons; keeps $$-quoted bodies (DO blocks, functions) intact. */
export function splitSql(sql: string): string[] {
  const out: string[] = [];
  let cur = "", dollar = false;
  for (const line of sql.split("\n")) {
    if (!dollar && line.trim().startsWith("--")) continue;
    cur += line + "\n";
    if ((line.match(/\$\$/g) ?? []).length % 2 === 1) dollar = !dollar;
    if (!dollar && line.trimEnd().endsWith(";")) { out.push(cur.trim().replace(/;$/, "")); cur = ""; }
  }
  if (cur.trim()) out.push(cur.trim());
  return out.filter(Boolean);
}

/** Embedded Postgres (WASM): no server, no cost. Pass a directory to persist, omit for in-memory. */
export async function openPglite(dataDir?: string, loadFrom?: Uint8Array): Promise<Db> {
  const { PGlite } = await import("@electric-sql/pglite");
  // Note: PGlite ignores options passed after an undefined dataDir, so always use the options form.
  const pg = new PGlite({ dataDir, ...(loadFrom ? { loadDataDir: new Blob([new Uint8Array(loadFrom)]) } : {}) });
  const db: Db = {
    query: (sql, params) => pg.query(sql, params as any[]) as any,
    transaction: (fn) => pg.transaction((tx) => fn({ query: (s, p) => tx.query(s, p as any[]) as any })),
    close: () => pg.close(),
    dump: async () => {
      await pg.query("CHECKPOINT"); // flush buffers so the copied files are complete
      return new Uint8Array(await (await pg.dumpDataDir("gzip")).arrayBuffer());
    },
  };
  await migrate(db);
  return db;
}

/** Self-hosted PostgreSQL via DATABASE_URL. */
export async function openPostgres(url: string): Promise<Db> {
  const { default: pg } = await import("pg");
  const pool = new pg.Pool({ connectionString: url, max: 10 });
  const db: Db = {
    query: (sql, params) => pool.query(sql, params as any[]) as any,
    async transaction(fn) {
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        const r = await fn({ query: (s, p) => c.query(s, p as any[]) as any });
        await c.query("COMMIT");
        return r;
      } catch (e) { await c.query("ROLLBACK"); throw e; } finally { c.release(); }
    },
    close: () => pool.end(),
  };
  await migrate(db);
  return db;
}
