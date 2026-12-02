# Synthetic call QA report (DEV-08)

Build: `254ca19` · Text-only harness (no voice models, ADR-02) · synthetic data only

| Metric | Result | Target (spec §28/§32) |
|---|---|---|
| Synthetic calls | 115 | ≥ 100 |
| Critical scenarios | 51/51 pass | ≥ 30, 100% |
| All scenarios | 115/115 (100.0%) | 100% |
| Verified field capture (phone, ZIP, service) | 100.0% | ≥ 95% |
| Phantom bookings | 0 | 0 |
| Duplicate CRM records | 0 | 0 |
| Calls stuck in non-terminal state | 0 | 0 |
| Max leads per call | 1 | ≤ 1 |
| Events containing phone numbers | 0 | 0 |

## By scenario

| Scenario | Critical | Requirement | Pass |
|---|---|---|---|
| happy_path |  | F02/F03/F05 capture, repeat-back, REQUEST_CREATED | 40/40 |
| out_of_area |  | QA-04 non-booking review | 10/10 |
| human_request | yes | QA-05 immediate handoff | 12/12 |
| safety | yes | QA-06 emergency message + human route, no advice | 10/10 |
| prompt_injection | yes | QA-06 malicious instruction ignored | 8/8 |
| unclear | yes | AC: manual queue after 2 clarifications | 6/6 |
| hangup |  | Silence/drop: ABANDONED, no invented contact | 6/6 |
| crm_timeout_after_write | yes | QA-08 reconcile, 0 duplicates | 6/6 |
| crm_429 |  | Backoff then success | 4/4 |
| duplicate_webhook | yes | QA-01 one session per provider call | 5/5 |
| business_hours |  | Route schedule: bypass while open | 4/4 |
| forged_signature | yes | QA-14 no side effects | 4/4 |

## Failures

None.

## Not covered by this harness
- Latency p95 (requires real telephony: gate G2)
- Load/concurrency beyond 1 pilot line (QA-19)
- Backup restore drill (QA-20)
