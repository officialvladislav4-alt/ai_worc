# ADR-01: Backend stack and local harness

Status: PROPOSED (needs CTO approval, spec §38)

## Decision
- TypeScript (strict) + Fastify + Zod; Vitest; one modular monolith repo laid out per spec §9.
- The earlier Python prototype was removed: the spec allows Python only via ADR, and there was no reason to keep two stacks.
- Postgres schema lives in `infra/migrations`. The same SQL repository runs on PGlite (embedded) and on
  self-hosted PostgreSQL via `pg`.

## Consequences
- DEV-07 done: admin API reads use `SET LOCAL ROLE bigcat_tenant` + `app.tenant_id` (RLS, read-only). Webhooks and the worker run in system context as the owner and filter by tenant explicitly.
- The DB owner needs `CREATEROLE` once so migration 002 can create `bigcat_tenant`. Verified on PostgreSQL 16 as a non-superuser.
- Real adapters (Twilio, voice AI, Jobber/ServiceTitan) are blocked until gate G2. `bootstrap()` refuses
  to start when `ENV != LOCAL`.

## Open decisions (owners per spec §38)
- ADR-02 telephony + voice provider: POSTPONED. No voice models in development, see ADR-02-no-voice-models.md.
- Independence decision: see ADR-03-independence.md (no subscriptions, self-hosted, every vendor behind a port).
- Spec ADR-03 (CRM): build the permission and sandbox capability matrix; the manual queue is the default.
- ADR-04..06: hours/ZIP/disclosure wording, legal/DPA, funding gate.
