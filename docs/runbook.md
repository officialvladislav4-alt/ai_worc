# Operations runbook (spec §29). Self-hosted, no paid services.

## Daily encrypted backup (RPO ≤ 24 h)
```bash
# crontab -e   (02:15 every night; keep ENCRYPTION_KEY in the server's secret store, not in crontab)
15 2 * * * cd /srv/bigcat && ENCRYPTION_KEY=... BACKUP_DIR=/srv/bigcat-backups npm run -s backup >> /var/log/bigcat-backup.log 2>&1
```
- Embedded mode (PGlite): dumps the data directory. Self-hosted PostgreSQL (`DATABASE_URL`): `pg_dump -Fc`.
- Files are AES-256-GCM encrypted (`*.enc`, mode 600). The wrong key or a modified file fails to open.
- Copy the files off the machine (a second disk or a second machine you own). Keep 14 daily copies.

## Restore drill (monthly, and before every go-live gate)
```bash
ENCRYPTION_KEY=... npm run backup -- drill /srv/bigcat-backups/<file>.pglite.enc   # prints row counts of the restored copy
```
For PostgreSQL backups, restore into a scratch database and compare counts:
`DATABASE_URL=postgres://.../scratch` and call `restoreBackup()` (see `tests/qa.test.ts`, QA-20).
Verified 2026-12-02 on PGlite and on PostgreSQL 16: row counts matched exactly.

## Incidents
| Severity | First action | Then |
|---|---|---|
| P0 safety / data leak / systemic loss | `POST /v1/runtime/disable` (Admin) → all calls go to the client's own line | Notify CTO and client; keep evidence; re-enable only with sign-off |
| P1 CRM / queue | Leads stay in the manual queue (nothing is lost); watch `needs_attention` | `POST /v1/leads/:id/retry` replays with reconcile-first |
| P2 UI / report | Ticket | Never edit source rows to "fix" metrics |

## Config rollback
`POST /v1/config/rollback {"to_version": N}` (Owner + MFA step-up) publishes a new version with the old payload.
Calls already running keep the version they started with.

## Revoke access
`npm run cli -- revoke-sessions <email>`. To remove a role, delete the membership row: it takes effect on the next request.
