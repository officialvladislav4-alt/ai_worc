// Repository over PostgreSQL (spec §20, §21). Every multi-row change runs in one DB transaction:
// state change + event (+ outbox + audit) commit together or not at all.
import { randomUUID } from "node:crypto";
import type { CallState, DomainEvent, Lead, PolicyConfig } from "../../../packages/contracts/src/index.js";
import type { Turn } from "../../../packages/domain/src/ports.js";
import { assertCallTransition, assertLeadTransition, TERMINAL_CALL } from "../../../packages/domain/src/stateMachine.js";
import type { Db, Row, Tx } from "./db.js";
import type { Vault } from "./vault.js";

export type Tenant = { id: string; name: string; status: "ACTIVE" | "DISABLED"; aiDisabled: boolean;
  budgetLimitCents: number; usedCents: number; maxConcurrent: number; retentionDays: number };
export type Call = { id: string; tenant_id: string; provider_call_id: string; policy_version: number | null;
  state: CallState; reason: string | null; started_at: string; ended_at: string | null;
  history: Turn[]; unclear: number; caller_phone: string | null };
export type Operation = { id: string; tenant_id: string; aggregate_id: string; action: string;
  idem_key: string; state: "PENDING" | "RECONCILE" | "DONE" | "DEAD"; attempts: number; next_at: number };

export class ConflictError extends Error { code = 409; }

const iso = (ms: number) => new Date(ms).toISOString();
const isUnique = (e: unknown) => (e as { code?: string }).code === "23505";

export class Store {
  now = () => Date.now();
  constructor(readonly db: Db, private vault: Vault) {}

  // ---------- tenants, tokens, policy ----------
  async addTenant(t: { id?: string; name: string; status?: Tenant["status"]; budgetLimitCents: number; maxConcurrent?: number }) {
    const id = t.id ?? randomUUID();
    await this.db.query(`INSERT INTO tenants(id,name,status,budget_limit_cents,max_concurrent) VALUES ($1,$2,$3,$4,$5)`,
      [id, t.name, t.status ?? "ACTIVE", t.budgetLimitCents, t.maxConcurrent ?? 1]);
    return id;
  }

  async tenant(id: string): Promise<Tenant | null> {
    const r = (await this.db.query(`SELECT * FROM tenants WHERE id=$1`, [id])).rows[0];
    return r ? { id: r.id, name: r.name, status: r.status, aiDisabled: r.ai_disabled, budgetLimitCents: Number(r.budget_limit_cents),
      usedCents: Number(r.used_cents), maxConcurrent: r.max_concurrent, retentionDays: r.retention_days } : null;
  }

  async updateTenant(id: string, patch: Partial<{ status: string; ai_disabled: boolean; budget_limit_cents: number; used_cents: number }>) {
    const keys = Object.keys(patch);
    await this.db.query(`UPDATE tenants SET ${keys.map((k, i) => `${k}=$${i + 2}`).join(",")} WHERE id=$1`,
      [id, ...keys.map((k) => (patch as Row)[k])]);
  }

  async tenantByNumber(e164: string) {
    return (await this.db.query(`SELECT tenant_id FROM phone_routes WHERE e164=$1`, [e164])).rows[0]?.tenant_id as string | undefined;
  }

  /** Atomic reservation: concurrent calls can never push usage over the cap (spec §27). */
  async reserveBudget(tenantId: string, cents: number) {
    const r = await this.db.query(`UPDATE tenants SET used_cents = used_cents + $2
      WHERE id=$1 AND used_cents + $2 <= budget_limit_cents RETURNING used_cents, budget_limit_cents`, [tenantId, cents]);
    const row = r.rows[0];
    return row ? { ok: true as const, used: Number(row.used_cents), limit: Number(row.budget_limit_cents) } : { ok: false as const };
  }

  /**
   * Runs fn as the least-privilege role with RLS bound to one tenant (spec §21, §25). Even a query
   * that forgets a tenant filter cannot see another tenant's rows.
   */
  async scoped<T>(tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.db.transaction(async (tx) => {
      await tx.query("SET LOCAL ROLE bigcat_tenant");
      await tx.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      return fn(tx);
    });
  }

  async publishPolicy(tenantId: string, p: PolicyConfig, actor: string) {
    try {
      await this.db.transaction(async (tx) => {
        const cur = (await tx.query(`SELECT COALESCE(MAX(version),0) v FROM policy_versions WHERE tenant_id=$1`, [tenantId])).rows[0]!.v;
        if (p.version <= Number(cur)) throw new ConflictError("VERSION_CONFLICT");
        await tx.query(`UPDATE policy_versions SET state='RETIRED' WHERE tenant_id=$1 AND state='ACTIVE'`, [tenantId]);
        await tx.query(`INSERT INTO policy_versions(tenant_id,version,payload,state,approved_by,created_at) VALUES ($1,$2,$3,'ACTIVE',$4,$5)`,
          [tenantId, p.version, JSON.stringify(p), actor, iso(this.now())]);
        await tx.query(`DELETE FROM phone_routes WHERE tenant_id=$1`, [tenantId]);
        await tx.query(`INSERT INTO phone_routes(e164,tenant_id) VALUES ($1,$2)`, [p.inbound_number, tenantId]);
        await this.auditTx(tx, actor, tenantId, "policy.publish", `v${p.version}`, "OK");
      });
    } catch (e) {
      if (isUnique(e)) throw new ConflictError("NUMBER_IN_USE");
      throw e;
    }
  }

  /** DRAFT/VALIDATED: the server assigns the version; the base must still be the active one. */
  async createDraft(tenantId: string, p: PolicyConfig, baseVersion: number, actor: string) {
    return this.db.transaction(async (tx) => {
      const active = (await tx.query(`SELECT version FROM policy_versions WHERE tenant_id=$1 AND state='ACTIVE'`, [tenantId])).rows[0]?.version;
      if (active !== baseVersion) throw new ConflictError("VERSION_CONFLICT");
      const next = Number((await tx.query(`SELECT COALESCE(MAX(version),0)+1 v FROM policy_versions WHERE tenant_id=$1`, [tenantId])).rows[0]!.v);
      const payload = { ...p, version: next };
      await tx.query(`INSERT INTO policy_versions(tenant_id,version,payload,state,base_version,created_by,created_at) VALUES ($1,$2,$3,'VALIDATED',$4,$5,$6)`,
        [tenantId, next, JSON.stringify(payload), baseVersion, actor, iso(this.now())]);
      await this.auditTx(tx, actor, tenantId, "policy.draft", `v${next}`, `base v${baseVersion}`);
      return next;
    });
  }

  /** VALIDATED -> ACTIVE atomically; refuses if another version went live since the draft was made. */
  async publishDraft(tenantId: string, version: number, actor: string) {
    try {
      await this.db.transaction(async (tx) => {
        const d = (await tx.query(`SELECT * FROM policy_versions WHERE tenant_id=$1 AND version=$2 FOR UPDATE`, [tenantId, version])).rows[0];
        if (!d || d.state !== "VALIDATED") throw new ConflictError("NOT_PUBLISHABLE");
        const active = (await tx.query(`SELECT version FROM policy_versions WHERE tenant_id=$1 AND state='ACTIVE'`, [tenantId])).rows[0]?.version;
        if (active !== d.base_version) throw new ConflictError("VERSION_CONFLICT");
        const p: PolicyConfig = typeof d.payload === "string" ? JSON.parse(d.payload) : d.payload;
        await tx.query(`UPDATE policy_versions SET state='RETIRED' WHERE tenant_id=$1 AND state='ACTIVE'`, [tenantId]);
        await tx.query(`UPDATE policy_versions SET state='ACTIVE', approved_by=$3 WHERE tenant_id=$1 AND version=$2`, [tenantId, version, actor]);
        await tx.query(`DELETE FROM phone_routes WHERE tenant_id=$1`, [tenantId]);
        await tx.query(`INSERT INTO phone_routes(e164,tenant_id) VALUES ($1,$2)`, [p.inbound_number, tenantId]);
        await this.auditTx(tx, actor, tenantId, "policy.publish", `v${version}`, `approved; was v${active}`);
      });
    } catch (e) {
      if (isUnique(e)) throw new ConflictError("NUMBER_IN_USE");
      throw e;
    }
  }

  async policyVersions(tenantId: string) {
    return (await this.db.query(`SELECT version, state, base_version, created_by, approved_by, created_at FROM policy_versions
      WHERE tenant_id=$1 ORDER BY version DESC`, [tenantId])).rows;
  }

  // ---------- exports ----------
  async createExport(tenantId: string, actor: string, fields: string[], csv: string, rows: number, ttlMs: number) {
    const id = randomUUID();
    await this.db.query(`INSERT INTO exports(id,tenant_id,user_ref,fields,row_count,payload_enc,created_at,expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [id, tenantId, actor, fields.join(","), rows, this.vault.seal({ csv }), iso(this.now()), iso(this.now() + ttlMs)]);
    await this.audit(actor, tenantId, "export.create", id, `${rows} rows; fields=${fields.join(",")}`);
    return { id, expires_at: iso(this.now() + ttlMs) };
  }

  /** Single use: the payload is wiped on first download or after expiry. */
  async takeExport(tenantId: string, id: string, actor: string): Promise<string | null> {
    return this.db.transaction(async (tx) => {
      const r = (await tx.query(`SELECT payload_enc p FROM exports WHERE tenant_id=$1 AND id=$2
        AND payload_enc IS NOT NULL AND expires_at > $3 FOR UPDATE`, [tenantId, id, iso(this.now())])).rows[0];
      if (r) await tx.query(`UPDATE exports SET payload_enc=NULL, downloaded_at=$2 WHERE id=$1`, [id, iso(this.now())]);
      if (!r?.p) return null;
      await this.auditTx(tx, actor, tenantId, "export.download", id, "OK");
      return this.vault.open<{ csv: string }>(r.p).csv;
    });
  }

  async policy(tenantId: string, version?: number | null): Promise<PolicyConfig | null> {
    const r = version == null
      ? await this.db.query(`SELECT payload FROM policy_versions WHERE tenant_id=$1 AND state='ACTIVE'`, [tenantId])
      : await this.db.query(`SELECT payload FROM policy_versions WHERE tenant_id=$1 AND version=$2`, [tenantId, version]);
    const p = r.rows[0]?.payload;
    return p ? (typeof p === "string" ? JSON.parse(p) : p) : null;
  }

  // ---------- events & audit ----------
  private async emit(tx: Tx, tenant_id: string, aggregate_id: string, correlation_id: string, type: string, payload: Row = {}) {
    await tx.query(`INSERT INTO domain_events(event_id,tenant_id,type,aggregate_id,sequence,correlation_id,occurred_at,payload)
      VALUES ($1,$2,$3,$4,(SELECT COALESCE(MAX(sequence),0)+1 FROM domain_events WHERE aggregate_id=$4),$5,$6,$7)`,
      [randomUUID(), tenant_id, type, aggregate_id, correlation_id, iso(this.now()), JSON.stringify(payload)]);
  }

  private auditTx(tx: Tx, actor: string, tenant_id: string, action: string, object: string, result: string) {
    return tx.query(`INSERT INTO audit_log(actor,tenant_id,action,object,result,ts) VALUES ($1,$2,$3,$4,$5,$6)`,
      [actor, tenant_id, action, object, result, iso(this.now())]);
  }
  audit(actor: string, tenant_id: string, action: string, object: string, result: string) {
    return this.auditTx(this.db, actor, tenant_id, action, object, result);
  }
  async audits(tenantId: string) {
    return (await this.db.query(`SELECT actor,action,object,result FROM audit_log WHERE tenant_id=$1 ORDER BY id`, [tenantId])).rows;
  }

  async events(tenantId: string, correlationId?: string): Promise<DomainEvent[]> {
    const r = await this.scoped(tenantId, (tx) => correlationId
      ? tx.query(`SELECT * FROM domain_events WHERE tenant_id=$1 AND correlation_id=$2 ORDER BY occurred_at, sequence`, [tenantId, correlationId])
      : tx.query(`SELECT * FROM domain_events WHERE tenant_id=$1 ORDER BY occurred_at, sequence`, [tenantId]));
    return r.rows.map((e) => ({ ...e, occurred_at: new Date(e.occurred_at).toISOString() })) as DomainEvent[];
  }

  // ---------- PII vault ----------
  private async sealContact(tx: Tx, tenantId: string, data: object, retentionDays: number) {
    const id = randomUUID();
    await tx.query(`INSERT INTO contact_vault(id,tenant_id,ciphertext,expires_at) VALUES ($1,$2,$3,$4)`,
      [id, tenantId, this.vault.seal(data), iso(this.now() + retentionDays * 86_400_000)]);
    return id;
  }
  private async openContact<T>(tenantId: string, ref: string | null, q: Tx = this.db): Promise<T | null> {
    if (!ref) return null;
    const r = (await q.query(`SELECT ciphertext FROM contact_vault WHERE tenant_id=$1 AND id=$2`, [tenantId, ref])).rows[0];
    return r ? this.vault.open<T>(r.ciphertext) : null;
  }

  // ---------- calls ----------
  private async toCall(r: Row, q: Tx = this.db): Promise<Call> {
    const caller = await this.openContact<{ phone: string }>(r.tenant_id, r.caller_ref, q);
    return { id: r.id, tenant_id: r.tenant_id, provider_call_id: r.provider_call_id, policy_version: r.policy_version,
      state: r.state, reason: r.reason, started_at: new Date(r.started_at).toISOString(),
      ended_at: r.ended_at ? new Date(r.ended_at).toISOString() : null,
      history: typeof r.dialogue === "string" ? JSON.parse(r.dialogue) : r.dialogue, unclear: r.unclear,
      caller_phone: caller?.phone ?? null };
  }

  /** Idempotent on (tenant, provider_call_id): a duplicate webhook returns the existing session. */
  async createCall(tenantId: string, providerCallId: string, callerPhone: string): Promise<{ call: Call; created: boolean }> {
    const existing = (await this.db.query(`SELECT * FROM call_sessions WHERE tenant_id=$1 AND provider_call_id=$2`, [tenantId, providerCallId])).rows[0];
    if (existing) return { call: await this.toCall(existing), created: false };
    const t = (await this.tenant(tenantId))!;
    try {
      const row = await this.db.transaction(async (tx) => {
        const ref = await this.sealContact(tx, tenantId, { phone: callerPhone }, t.retentionDays);
        const id = randomUUID();
        const r = (await tx.query(`INSERT INTO call_sessions(id,tenant_id,provider_call_id,state,started_at,caller_ref)
          VALUES ($1,$2,$3,'NEW',$4,$5) RETURNING *`, [id, tenantId, providerCallId, iso(this.now()), ref])).rows[0]!;
        await this.emit(tx, tenantId, id, id, "call.created.v1");
        return r;
      });
      return { call: await this.toCall(row), created: true };
    } catch (e) {
      if (!isUnique(e)) throw e; // lost a race with the same webhook: return the winner
      const r = (await this.db.query(`SELECT * FROM call_sessions WHERE tenant_id=$1 AND provider_call_id=$2`, [tenantId, providerCallId])).rows[0]!;
      return { call: await this.toCall(r), created: false };
    }
  }

  /** tenantId given => RLS-scoped read (admin API). null => system context (webhooks, worker). */
  async call(tenantId: string | null, id: string): Promise<Call | null> {
    if (tenantId) return this.scoped(tenantId, async (tx) => {
      const r = (await tx.query(`SELECT * FROM call_sessions WHERE id=$1`, [id])).rows[0];
      return r ? this.toCall(r, tx) : null;
    });
    const r = (await this.db.query(`SELECT * FROM call_sessions WHERE id=$1`, [id])).rows[0];
    return r ? this.toCall(r) : null;
  }

  async listCalls(tenantId: string, limit: number, offset: number) {
    return this.scoped(tenantId, async (tx) => {
      const r = await tx.query(`SELECT * FROM call_sessions WHERE tenant_id=$1 ORDER BY started_at DESC, id LIMIT $2 OFFSET $3`,
        [tenantId, limit + 1, offset]);
      const rows = [];
      for (const x of r.rows.slice(0, limit)) rows.push(await this.toCall(x, tx));
      return { rows, more: r.rows.length > limit };
    });
  }

  /** Guarded transition: fails if another process moved the call first. */
  async moveCall(call: Call, to: CallState, reason?: string, patch: { policy_version?: number } = {}) {
    assertCallTransition(call.state, to);
    const terminal = TERMINAL_CALL.includes(to);
    await this.db.transaction(async (tx) => {
      const r = await tx.query(`UPDATE call_sessions SET state=$3, reason=COALESCE($4,reason),
          policy_version=COALESCE($5,policy_version), ended_at=CASE WHEN $6 THEN $7::timestamptz ELSE ended_at END,
          dialogue=CASE WHEN $6 THEN '[]'::jsonb ELSE dialogue END
        WHERE id=$1 AND state=$2`,
        [call.id, call.state, to, reason ?? null, patch.policy_version ?? null, terminal, iso(this.now())]);
      if ((r as { affectedRows?: number; rowCount?: number }).affectedRows === 0 || (r as { rowCount?: number }).rowCount === 0)
        throw new ConflictError("CALL_STATE_CONFLICT");
      await this.emit(tx, call.tenant_id, call.id, call.id, "call.state.v1", { from: call.state, to, reason });
    });
    call.state = to;
    if (reason) call.reason = reason;
    if (patch.policy_version) call.policy_version = patch.policy_version;
    if (terminal) { call.history = []; call.ended_at = iso(this.now()); }
  }

  async saveDialogue(call: Call) {
    await this.db.query(`UPDATE call_sessions SET dialogue=$2, unclear=$3 WHERE id=$1`, [call.id, JSON.stringify(call.history), call.unclear]);
  }

  async activeCalls(tenantId: string) {
    const r = await this.db.query(`SELECT COUNT(*)::int n FROM call_sessions WHERE tenant_id=$1 AND state IN ('NEW','ROUTING','AI_ACTIVE','QUALIFYING')`, [tenantId]);
    return r.rows[0]!.n as number;
  }

  // ---------- leads & outbox ----------
  private async toLead(r: Row, q: Tx = this.db): Promise<Lead> {
    const c = await this.openContact<{ name: string | null; phone: string | null }>(r.tenant_id, r.contact_ref, q);
    return {
      lead_id: r.id, tenant_id: r.tenant_id, call_id: r.call_id, policy_version: r.policy_version,
      contact: { name: c?.name ?? null, phone_e164: c?.phone ?? null, phone_status: r.phone_status },
      service: { type_id: r.service_type, zip: r.zip, address_status: r.address_status },
      urgency: r.urgency, status: r.state, review_reason: r.review_reason,
      booking: { mode: r.booking_mode, status: r.booking_status, external_id: r.external_id },
      consent: { callback: r.consent_callback, recording: r.consent_recording },
      version: r.version, created_at: new Date(r.created_at).toISOString(),
    };
  }

  /** Lead + event + outbox in one transaction; UNIQUE(tenant_id, call_id). */
  async createLead(lead: Lead, enqueue: boolean): Promise<Lead> {
    if (enqueue) { lead.status = "REQUEST_PENDING"; lead.booking.status = "PENDING"; }
    const t = (await this.tenant(lead.tenant_id))!;
    try {
      await this.db.transaction(async (tx) => {
        const ref = lead.contact.name || lead.contact.phone_e164
          ? await this.sealContact(tx, lead.tenant_id, { name: lead.contact.name, phone: lead.contact.phone_e164 }, t.retentionDays) : null;
        await tx.query(`INSERT INTO leads(id,tenant_id,call_id,policy_version,contact_ref,phone_status,address_status,service_type,zip,
            urgency,state,review_reason,booking_mode,booking_status,external_id,consent_callback,consent_recording,version,created_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
          [lead.lead_id, lead.tenant_id, lead.call_id, lead.policy_version, ref, lead.contact.phone_status, lead.service.address_status,
            lead.service.type_id, lead.service.zip, lead.urgency, lead.status, lead.review_reason, lead.booking.mode,
            lead.booking.status, lead.booking.external_id, lead.consent.callback, lead.consent.recording, lead.version, lead.created_at]);
        if (enqueue)
          await tx.query(`INSERT INTO outbox(id,tenant_id,aggregate_id,action,idem_key,state,next_at) VALUES ($1,$2,$3,'crm.createRequest',$4,'PENDING',$5)`,
            [randomUUID(), lead.tenant_id, lead.lead_id, `bigcat:${lead.tenant_id}:${lead.call_id}`, iso(this.now())]);
        await this.emit(tx, lead.tenant_id, lead.lead_id, lead.call_id, enqueue ? "lead.requested.v1" : "lead.review_required.v1",
          { policy_version: lead.policy_version, reason: lead.review_reason });
      });
    } catch (e) {
      if (isUnique(e)) throw new ConflictError("DUPLICATE_LEAD");
      throw e;
    }
    return lead;
  }

  async lead(tenantId: string | null, id: string): Promise<Lead | null> {
    if (tenantId) return this.scoped(tenantId, async (tx) => {
      const r = (await tx.query(`SELECT * FROM leads WHERE id=$1`, [id])).rows[0];
      return r ? this.toLead(r, tx) : null;
    });
    const r = (await this.db.query(`SELECT * FROM leads WHERE id=$1`, [id])).rows[0];
    return r ? this.toLead(r) : null;
  }

  async listLeads(tenantId: string, opts: { state?: string; limit?: number; offset?: number } = {}) {
    const limit = opts.limit ?? 100;
    return this.scoped(tenantId, async (tx) => {
      const r = await tx.query(`SELECT * FROM leads WHERE tenant_id=$1 AND ($2::text IS NULL OR state=$2)
        ORDER BY created_at DESC, id LIMIT $3 OFFSET $4`, [tenantId, opts.state ?? null, limit + 1, opts.offset ?? 0]);
      const rows = [];
      for (const x of r.rows.slice(0, limit)) rows.push(await this.toLead(x, tx));
      return { rows, more: r.rows.length > limit };
    });
  }

  /** Optimistic version check + event + audit, atomically. */
  async moveLead(lead: Lead, to: Lead["status"], actor: string, reason: string, expectedVersion = lead.version,
    booking?: Partial<Lead["booking"]>) {
    assertLeadTransition(lead.status, to);
    await this.db.transaction(async (tx) => {
      const r = await tx.query(`UPDATE leads SET state=$3, version=version+1,
          booking_status=COALESCE($4,booking_status), external_id=COALESCE($5,external_id)
        WHERE id=$1 AND version=$2 RETURNING version`,
        [lead.lead_id, expectedVersion, to, booking?.status ?? null, booking?.external_id ?? null]);
      if (!r.rows.length) throw new ConflictError("VERSION_CONFLICT");
      await this.emit(tx, lead.tenant_id, lead.lead_id, lead.call_id, "lead.state.v1", { from: lead.status, to, reason });
      await this.auditTx(tx, actor, lead.tenant_id, "lead.transition", lead.lead_id, `${lead.status}->${to}: ${reason}`);
    });
    lead.status = to;
    lead.version++;
    if (booking) Object.assign(lead.booking, Object.fromEntries(Object.entries(booking).filter(([, v]) => v != null)));
  }

  async setBookingStatus(lead: Lead, status: Lead["booking"]["status"]) {
    await this.db.query(`UPDATE leads SET booking_status=$2 WHERE id=$1`, [lead.lead_id, status]);
    lead.booking.status = status;
  }

  /** Lease due operations; SKIP LOCKED lets several workers run safely. */
  async claimDue(leaseMs: number): Promise<Operation[]> {
    const now = this.now();
    const r = await this.db.query(`UPDATE outbox SET lease_until=$2 WHERE id IN (
        SELECT id FROM outbox WHERE state IN ('PENDING','RECONCILE') AND next_at <= $1
          AND (lease_until IS NULL OR lease_until <= $1) ORDER BY next_at LIMIT 50 FOR UPDATE SKIP LOCKED)
      RETURNING *`, [iso(now), iso(now + leaseMs)]);
    return r.rows.map(toOp);
  }

  async saveOp(op: Operation) {
    await this.db.query(`UPDATE outbox SET state=$2, attempts=$3, next_at=$4, lease_until=NULL WHERE id=$1`,
      [op.id, op.state, op.attempts, iso(op.next_at)]);
  }

  async opForLead(leadId: string) {
    const r = (await this.db.query(`SELECT * FROM outbox WHERE aggregate_id=$1`, [leadId])).rows[0];
    return r ? toOp(r) : null;
  }

  async ops() { return (await this.db.query(`SELECT * FROM outbox`)).rows.map(toOp); }

  /** Retention job (spec §26): delete expired PII; leads keep non-PII facts. */
  async purgeExpiredContacts() {
    return this.db.transaction(async (tx) => {
      const now = iso(this.now());
      await tx.query(`UPDATE leads SET contact_ref=NULL WHERE contact_ref IN (SELECT id FROM contact_vault WHERE expires_at <= $1)`, [now]);
      await tx.query(`UPDATE call_sessions SET caller_ref=NULL WHERE caller_ref IN (SELECT id FROM contact_vault WHERE expires_at <= $1)`, [now]);
      await tx.query(`UPDATE exports SET payload_enc=NULL WHERE expires_at <= $1`, [now]);
      const r = await tx.query(`DELETE FROM contact_vault WHERE expires_at <= $1 RETURNING id`, [now]);
      return r.rows.length;
    });
  }
}

const toOp = (r: Row): Operation => ({ id: r.id, tenant_id: r.tenant_id, aggregate_id: r.aggregate_id, action: r.action,
  idem_key: r.idem_key, state: r.state, attempts: r.attempts, next_at: new Date(r.next_at).getTime() });
