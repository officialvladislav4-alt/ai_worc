// npm run backup            -> writes an encrypted backup to BACKUP_DIR (default ./var/backups)
// npm run backup -- drill <file>  -> restores into a throwaway embedded DB and compares row counts
import { createBackup, readBackup, restoreBackup, tableCounts } from "./backup.js";
import { openDb } from "./bootstrap.js";
import { Vault } from "./vault.js";

const key = process.env.ENCRYPTION_KEY;
if (!key) { console.error("ENCRYPTION_KEY must be set"); process.exit(1); }
const vault = new Vault(key);
const [cmd, file] = process.argv.slice(2);
const db = await openDb();
try {
  if (cmd === "drill") {
    const { kind } = readBackup(file!, vault);
    if (kind !== "pglite") throw new Error("drill restores pgdump backups with pg_restore into a scratch DB; see docs/runbook.md");
    const restored = (await restoreBackup(file!, vault))!;
    const counts = await tableCounts(restored);
    console.log(JSON.stringify({ ok: true, restored_tables: Object.keys(counts).length, counts }));
    await restored.close();
  } else {
    console.log(JSON.stringify(await createBackup(db, vault, process.env.BACKUP_DIR ?? "var/backups")));
  }
} finally { await db.close(); }
