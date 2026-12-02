# ADR-03: No recurring costs, vendor independence

Status: ACCEPTED (Founder/PO decision, 2026-12-02)

## Rules
1. **No subscriptions or SaaS dependencies.** Only open-source components that we host ourselves.
2. **Every external service sits behind a port (interface)** with a free local implementation, so a vendor can be swapped or removed without touching the domain.
3. **Any usage-based cost (telephony minutes, SMS) goes through the client's own account (BYO).** Big Cat carries no fixed costs. Budget caps (spec §27) stay enforced in code.
4. **Data stays with us.** One PostgreSQL that we own; PII is encrypted with our own key and exportable at any time.

## How it is applied
| Component | Choice | Cost | Lock-in |
|---|---|---|---|
| Database | PostgreSQL (self-hosted) / PGlite embedded for local and small installs | $0 | none: standard SQL |
| Dialogue | `RuleBasedAi`: deterministic and offline | $0 | none |
| LLM (optional, later) | only a self-hosted open model behind `AiPort`; never required | $0 fixed | swappable |
| Voice models | not used (ADR-02) | $0 | n/a |
| CRM | manual queue in our own console; Jobber/ServiceTitan only via the client's own account | $0 | adapter |
| Telephony | client's own carrier account (Twilio or any SIP provider) behind `TelephonyPort` | billed to client | adapter |
| Hosting | any Linux box or existing studio server: `docker compose up` or plain `node` | existing infra | none |
| CI | GitHub Actions free tier for this repo; it runs the same commands as locally | $0 | trivial to move |

## Consequences
- The embedded PGlite mode can run a single pilot on an existing machine with no database server.
- When an LLM becomes worth it, add `OllamaAi` (or similar) as a second `AiPort`. The rule engine stays as the fallback.
