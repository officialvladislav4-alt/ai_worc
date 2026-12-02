-- DEV-06 auth (spec §23): self-hosted users, MFA (TOTP), revocable sessions. No external IdP required.
CREATE TABLE users (
  id uuid PRIMARY KEY, email text NOT NULL UNIQUE, password_hash text NOT NULL,
  totp_secret_enc bytea, mfa_enabled boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL
);
CREATE TABLE memberships (
  tenant_id uuid NOT NULL REFERENCES tenants(id), user_id uuid NOT NULL REFERENCES users(id),
  role text NOT NULL CHECK (role IN ('VIEWER','OPERATOR','ADMIN','OWNER')), PRIMARY KEY (tenant_id, user_id)
);
-- Session token is stored only as SHA-256. mfa_at = last successful TOTP (step-up for risky actions).
CREATE TABLE sessions (
  token_hash text PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id), tenant_id uuid NOT NULL REFERENCES tenants(id),
  created_at timestamptz NOT NULL, expires_at timestamptz NOT NULL, mfa_at timestamptz, revoked_at timestamptz
);
CREATE INDEX sessions_user ON sessions (user_id);
CREATE TABLE login_attempts (
  id bigserial PRIMARY KEY, email text NOT NULL, ok boolean NOT NULL, at timestamptz NOT NULL
);
CREATE INDEX login_attempts_email ON login_attempts (email, at DESC);
-- Used TOTP codes (replay protection within the validity window).
CREATE TABLE totp_used (user_id uuid NOT NULL, step bigint NOT NULL, PRIMARY KEY (user_id, step));
DROP TABLE api_tokens;

-- DEV-07: least-privilege runtime role for tenant-scoped reads. The app switches to it with
-- SET LOCAL ROLE inside a transaction and sets app.tenant_id; RLS then filters every row.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bigcat_tenant') THEN CREATE ROLE bigcat_tenant NOLOGIN; END IF;
END $$;
GRANT SELECT ON call_sessions, leads, domain_events, contact_vault, outbox, policy_versions TO bigcat_tenant;
ALTER TABLE contact_vault ENABLE ROW LEVEL SECURITY;
ALTER TABLE outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_versions ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON contact_vault USING (tenant_id = current_setting('app.tenant_id', true)::uuid);
CREATE POLICY tenant_isolation ON outbox USING (tenant_id = current_setting('app.tenant_id', true)::uuid);
CREATE POLICY tenant_isolation ON policy_versions USING (tenant_id = current_setting('app.tenant_id', true)::uuid);
GRANT bigcat_tenant TO CURRENT_USER;
