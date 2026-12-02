# ADR-01: Backend stack and local harness

Status: PROPOSED (needs CTO approval, spec §38)

## Decision
- TypeScript (strict) + Fastify + Zod; Vitest; one modular monolith repo laid out per spec §9.
- The earlier Python prototype was removed: the spec allows Python only via ADR, and there was no reason to keep two stacks.
- Postgres schema lives in `infra/migrations`. The same SQL repository runs on PGlite (embedded) and on
  self-hosted PostgreSQL via `pg`.

## Consequences
- Next step (DEV-07): a separate runtime DB role with `SET app.tenant_id` per request; today the app connects as the table owner, so RLS is bypassed and isolation is enforced in queries.
- Real adapters (Twilio, voice AI, Jobber/ServiceTitan) are blocked until gate G2. `bootstrap()` refuses
  to start when `ENV != LOCAL`.

## Open decisions (owners per spec §38)
- ADR-02 telephony + voice provider: POSTPONED. No voice models in development, see ADR-02-no-voice-models.md.
- Independence decision: see ADR-03-independence.md (no subscriptions, self-hosted, every vendor behind a port).
- Spec ADR-03 (CRM): build the permission and sandbox capability matrix; the manual queue is the default.
- ADR-04..06: hours/ZIP/disclosure wording, legal/DPA, funding gate.
