# ADR-01: Backend stack and local harness

Status: PROPOSED (needs CTO approval, spec §38)

## Decision
- TypeScript (strict) + Fastify + Zod; Vitest; one modular monolith repo laid out per spec §9.
- The earlier Python prototype was removed: the spec allows Python only via ADR, and there was no reason to keep two stacks.
- Postgres schema lives in `infra/migrations`; the G1 demo runs on an in-memory `Store` with the same
  uniqueness invariants, so no Docker or paid services are needed to run it.

## Consequences
- Next step (DEV-05/07): a `PgStore` behind the same methods, running the outbox in a DB transaction
  (`SELECT … FOR UPDATE SKIP LOCKED` for leases), plus RLS `SET app.tenant_id` per request.
- Real adapters (Twilio, voice AI, Jobber/ServiceTitan) are blocked until gate G2. `bootstrap()` refuses
  to start when `ENV != LOCAL`.

## Open decisions (owners per spec §38)
- ADR-02 telephony + voice provider: POSTPONED. No voice models in development, see ADR-02-no-voice-models.md.
- ADR-03 CRM: build the permission and sandbox capability matrix; the manual queue is the default.
- ADR-04..06: hours/ZIP/disclosure wording, legal/DPA, funding gate.
