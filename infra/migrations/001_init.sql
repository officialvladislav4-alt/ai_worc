-- Spec §21. Tenant-scoped composite keys, uniqueness invariants, RLS as defense in depth.
-- Runs on any PostgreSQL >= 14 and on PGlite (local/tests). No vendor extensions.
CREATE TABLE tenants (
  id uuid PRIMARY KEY, name text NOT NULL, status text NOT NULL CHECK (status IN ('ACTIVE','DISABLED')),
  ai_disabled boolean NOT NULL DEFAULT false, region text NOT NULL DEFAULT 'us',
  retention_days int NOT NULL DEFAULT 90 CHECK (retention_days BETWEEN 1 AND 365),
  budget_limit_cents bigint NOT NULL, used_cents bigint NOT NULL DEFAULT 0 CHECK (used_cents >= 0),
  max_concurrent int NOT NULL DEFAULT 1
);
-- Only a SHA-256 hash of an access token is stored.
CREATE TABLE api_tokens (
  token_hash text PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id), user_ref text NOT NULL,
  role text NOT NULL CHECK (role IN ('VIEWER','OPERATOR','ADMIN','OWNER')), revoked_at timestamptz
);
CREATE TABLE policy_versions (
  tenant_id uuid NOT NULL REFERENCES tenants(id), version int NOT NULL, payload jsonb NOT NULL,
  state text NOT NULL CHECK (state IN ('DRAFT','VALIDATED','APPROVED','ACTIVE','RETIRED')),
  approved_by text, created_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, version)
);
CREATE UNIQUE INDEX one_active_policy ON policy_versions (tenant_id) WHERE state = 'ACTIVE';
CREATE TABLE phone_routes (e164 text PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id));
-- PII is split from events and encrypted by the app (AES-256-GCM).
CREATE TABLE contact_vault (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id), ciphertext bytea NOT NULL,
  expires_at timestamptz NOT NULL, UNIQUE (tenant_id, id)
);
CREATE TABLE call_sessions (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id), provider_call_id text NOT NULL,
  policy_version int, state text NOT NULL, reason text, started_at timestamptz NOT NULL, ended_at timestamptz,
  caller_ref uuid, unclear int NOT NULL DEFAULT 0,
  -- Working dialogue for the live session only; wiped when the call reaches a terminal state.
  dialogue jsonb NOT NULL DEFAULT '[]',
  UNIQUE (tenant_id, provider_call_id), UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, policy_version) REFERENCES policy_versions (tenant_id, version),
  FOREIGN KEY (tenant_id, caller_ref) REFERENCES contact_vault (tenant_id, id)
);
CREATE TABLE domain_events (
  event_id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id), type text NOT NULL,
  aggregate_id uuid NOT NULL, sequence int NOT NULL, correlation_id uuid NOT NULL,
  occurred_at timestamptz NOT NULL, payload jsonb NOT NULL DEFAULT '{}',
  UNIQUE (aggregate_id, sequence)
);
CREATE TABLE leads (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL, call_id uuid NOT NULL, policy_version int NOT NULL,
  contact_ref uuid, phone_status text NOT NULL, address_status text NOT NULL,
  service_type text, zip text CHECK (zip ~ '^\d{5}$'), urgency text NOT NULL, state text NOT NULL,
  review_reason text, booking_mode text NOT NULL, booking_status text NOT NULL, external_id text,
  consent_callback boolean NOT NULL, consent_recording boolean NOT NULL,
  version int NOT NULL DEFAULT 1, created_at timestamptz NOT NULL,
  UNIQUE (tenant_id, call_id), UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, call_id) REFERENCES call_sessions (tenant_id, id),
  FOREIGN KEY (tenant_id, contact_ref) REFERENCES contact_vault (tenant_id, id)
);
CREATE TABLE outbox (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL, aggregate_id uuid NOT NULL, action text NOT NULL,
  idem_key text NOT NULL, state text NOT NULL CHECK (state IN ('PENDING','RECONCILE','DONE','DEAD')),
  attempts int NOT NULL DEFAULT 0, next_at timestamptz NOT NULL, lease_until timestamptz,
  UNIQUE (tenant_id, idem_key), FOREIGN KEY (tenant_id, aggregate_id) REFERENCES leads (tenant_id, id)
);
CREATE INDEX outbox_due ON outbox (state, next_at) WHERE state IN ('PENDING','RECONCILE');
CREATE TABLE usage_ledger (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id), call_id uuid,
  kind text NOT NULL, quantity numeric NOT NULL, amount_cents bigint NOT NULL, estimated boolean NOT NULL,
  provider_ref text, created_at timestamptz NOT NULL
);
CREATE TABLE audit_log (
  id bigserial PRIMARY KEY, actor text NOT NULL, tenant_id uuid NOT NULL, action text NOT NULL,
  object text NOT NULL, result text NOT NULL, ts timestamptz NOT NULL
);
CREATE INDEX calls_tenant_time ON call_sessions (tenant_id, started_at DESC);
CREATE INDEX leads_tenant_state ON leads (tenant_id, state, created_at DESC);
CREATE INDEX events_correlation ON domain_events (tenant_id, correlation_id);

-- Defense in depth: the runtime role (not the owner) sees only rows of app.tenant_id.
ALTER TABLE call_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE leads ENABLE ROW LEVEL SECURITY;
ALTER TABLE domain_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON call_sessions USING (tenant_id = current_setting('app.tenant_id', true)::uuid);
CREATE POLICY tenant_isolation ON leads USING (tenant_id = current_setting('app.tenant_id', true)::uuid);
CREATE POLICY tenant_isolation ON domain_events USING (tenant_id = current_setting('app.tenant_id', true)::uuid);
