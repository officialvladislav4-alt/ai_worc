-- Spec §21. Tenant-scoped composite keys, uniqueness invariants, RLS as defense in depth.
-- Runtime role must differ from the migration owner. No raw audio table in P0.
CREATE TABLE tenants (
  id uuid PRIMARY KEY, name text NOT NULL, status text NOT NULL CHECK (status IN ('ACTIVE','DISABLED')),
  ai_disabled boolean NOT NULL DEFAULT false, region text NOT NULL DEFAULT 'us',
  retention_days int NOT NULL DEFAULT 90 CHECK (retention_days BETWEEN 1 AND 365),
  budget_limit_cents bigint NOT NULL, max_concurrent int NOT NULL DEFAULT 1
);
CREATE TABLE memberships (
  tenant_id uuid NOT NULL REFERENCES tenants(id), user_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('VIEWER','OPERATOR','ADMIN','OWNER')), PRIMARY KEY (tenant_id, user_id)
);
CREATE TABLE policy_versions (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id), version int NOT NULL,
  payload jsonb NOT NULL, state text NOT NULL CHECK (state IN ('DRAFT','VALIDATED','APPROVED','ACTIVE','RETIRED')),
  approved_by uuid, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, version), UNIQUE (tenant_id, id)
);
CREATE UNIQUE INDEX one_active_policy ON policy_versions (tenant_id) WHERE state = 'ACTIVE';
CREATE TABLE phone_routes (
  e164 text PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id)
);
CREATE TABLE call_sessions (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id), provider_call_id text NOT NULL,
  policy_id uuid, state text NOT NULL, reason text, started_at timestamptz NOT NULL, ended_at timestamptz,
  correlation_id uuid NOT NULL,
  UNIQUE (tenant_id, provider_call_id), UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, policy_id) REFERENCES policy_versions (tenant_id, id)
);
CREATE TABLE call_events (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL, call_id uuid NOT NULL, seq int NOT NULL, type text NOT NULL,
  metadata jsonb NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (call_id, seq), FOREIGN KEY (tenant_id, call_id) REFERENCES call_sessions (tenant_id, id)
);
CREATE TABLE contact_vault (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id), ciphertext bytea NOT NULL,
  expires_at timestamptz NOT NULL, UNIQUE (tenant_id, id)
);
CREATE TABLE leads (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL, call_id uuid NOT NULL, contact_ref uuid,
  state text NOT NULL, service_type text, zip text CHECK (zip ~ '^\d{5}$'), urgency text NOT NULL,
  review_reason text, booking_mode text NOT NULL, booking_status text NOT NULL, external_id text,
  version int NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, call_id), UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, call_id) REFERENCES call_sessions (tenant_id, id),
  FOREIGN KEY (tenant_id, contact_ref) REFERENCES contact_vault (tenant_id, id)
);
CREATE TABLE outbox (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL, aggregate_id uuid NOT NULL, action text NOT NULL,
  idem_key text NOT NULL, state text NOT NULL CHECK (state IN ('PENDING','RECONCILE','DONE','DEAD')),
  attempts int NOT NULL DEFAULT 0, next_at timestamptz NOT NULL DEFAULT now(), lease_until timestamptz,
  UNIQUE (tenant_id, idem_key), FOREIGN KEY (tenant_id, aggregate_id) REFERENCES leads (tenant_id, id)
);
CREATE INDEX outbox_due ON outbox (state, next_at) WHERE state IN ('PENDING','RECONCILE');
CREATE TABLE usage_ledger (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id), call_id uuid,
  kind text NOT NULL, quantity numeric NOT NULL, amount_cents bigint NOT NULL, estimated boolean NOT NULL,
  provider_ref text, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE audit_log (
  id bigserial PRIMARY KEY, actor text NOT NULL, tenant_id uuid NOT NULL, action text NOT NULL,
  object text NOT NULL, result text NOT NULL, ts timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX calls_tenant_time ON call_sessions (tenant_id, started_at DESC);
CREATE INDEX leads_tenant_state ON leads (tenant_id, state, created_at DESC);

-- Append-only audit for the runtime role; RLS keyed on app.tenant_id set per request.
ALTER TABLE call_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE leads ENABLE ROW LEVEL SECURITY;
ALTER TABLE call_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON call_sessions USING (tenant_id = current_setting('app.tenant_id')::uuid);
CREATE POLICY tenant_isolation ON leads USING (tenant_id = current_setting('app.tenant_id')::uuid);
CREATE POLICY tenant_isolation ON call_events USING (tenant_id = current_setting('app.tenant_id')::uuid);
