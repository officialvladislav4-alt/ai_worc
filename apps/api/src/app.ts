// Fastify app: provider webhooks (§19) + admin/ops API v1 (§18) + RBAC (§23) + console (§22).
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { z } from "zod";
import { type Lead, LeadState, PolicyConfig, type Role } from "../../../packages/contracts/src/index.js";
import type { TelephonyPort } from "../../../packages/domain/src/ports.js";
import { canLeadTransition } from "../../../packages/domain/src/stateMachine.js";
import { consoleHtml } from "../../console/src/page.js";
import type { IntakeService } from "./intake.js";
import { metrics } from "./metrics.js";
import { AuthError, type AuthService, type Session } from "./auth.js";
import { ConflictError, type Store } from "./store.js";

const RANK: Record<Role, number> = { VIEWER: 0, OPERATOR: 1, ADMIN: 2, OWNER: 3 };
type Req = FastifyRequest & { rawBody?: string; who?: Session; token?: string };

export function buildApp(deps: { store: Store; intake: IntakeService; telephony: TelephonyPort; auth: AuthService }) {
  const { store, intake, telephony, auth: authSvc } = deps;
  const app = Fastify({ logger: false });

  // Keep the raw body: signatures are verified over the exact bytes (spec §19).
  app.addContentTypeParser("application/json", { parseAs: "string" }, (req, body, done) => {
    (req as Req).rawBody = body as string;
    try { done(null, body ? JSON.parse(body as string) : {}); } catch (e) { done(e as Error); }
  });

  const err = (reply: FastifyReply, status: number, code: string, message: string) =>
    reply.code(status).send({ error: { code, message, request_id: reply.request.id } });

  app.setErrorHandler((e, _req, reply) => {
    if (e instanceof ConflictError) return err(reply, 409, e.message, "Refresh and retry");
    if (e instanceof AuthError) return err(reply, e.status, e.message, "Authentication failed");
    if ((e as { statusCode?: number }).statusCode === 400) return err(reply, 400, "VALIDATION", "Malformed request");
    // No PII or stack in responses/logs.
    console.error(JSON.stringify({ level: "error", msg: "unhandled", name: (e as Error).name, code: (e as { code?: string }).code }));
    return err(reply, 503, "UNAVAILABLE", "Temporarily unavailable");
  });

  const signed = (req: Req, reply: FastifyReply) => {
    if (!telephony.verifySignature(req.rawBody ?? "", req.headers["x-signature"] as string | undefined)) {
      void err(reply, 401, "INVALID_SIGNATURE", "Signature check failed"); // no side effects
      return false;
    }
    return true;
  };

  /** Tenant and role always come from the session + membership, never from input. */
  const auth = (min: Role, opts: { stepUp?: boolean } = {}) => async (req: Req, reply: FastifyReply) => {
    const token = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    const s = await authSvc.resolve(token);
    if (!s) { await err(reply, 401, "UNAUTHENTICATED", "Invalid or expired session"); return; }
    if (RANK[s.role] < RANK[min]) { await err(reply, 403, "FORBIDDEN", "Insufficient role"); return; }
    if (opts.stepUp && !authSvc.recentlyVerified(s)) { await err(reply, 401, "STEP_UP_REQUIRED", "Confirm with your MFA code"); return; }
    req.who = s;
    req.token = token;
  };
  const who = (req: FastifyRequest) => {
    const s = (req as Req).who!;
    return { tenant_id: s.tenant_id, role: s.role, user: s.email, user_id: s.user_id };
  };

  // ---- auth ----
  app.post("/v1/auth/login", async (req, reply) => {
    const b = z.object({ email: z.string().email(), password: z.string().min(1).max(200), tenant_id: z.string().uuid().optional(),
      totp: z.string().optional() }).safeParse(req.body);
    if (!b.success) return err(reply, 400, "VALIDATION", "email and password are required");
    return authSvc.login(b.data);
  });
  app.post("/v1/auth/logout", { preHandler: auth("VIEWER") }, async (req) => {
    await authSvc.logout((req as Req).token!);
    return { ok: true };
  });
  app.post("/v1/auth/step-up", { preHandler: auth("VIEWER") }, async (req, reply) => {
    const b = z.object({ totp: z.string() }).safeParse(req.body);
    if (!b.success) return err(reply, 400, "VALIDATION", "totp is required");
    await authSvc.stepUp((req as Req).token!, (req as Req).who!, b.data.totp);
    return { ok: true };
  });
  app.get("/v1/auth/me", { preHandler: auth("VIEWER") }, async (req) => who(req));

  // ---- provider webhooks ----
  app.post("/hooks/telephony/inbound", async (req, reply) => {
    if (!signed(req, reply)) return;
    const b = z.object({ provider_call_id: z.string().min(1).max(128), to: z.string(), from: z.string(), line_busy: z.boolean().optional() })
      .safeParse(req.body);
    if (!b.success) return err(reply, 400, "VALIDATION", "Bad inbound event");
    return intake.inbound(b.data);
  });
  app.post("/hooks/telephony/turn", async (req, reply) => {
    if (!signed(req, reply)) return;
    const b = z.object({ call_id: z.string().uuid(), text: z.string().max(2000) }).safeParse(req.body);
    if (!b.success) return err(reply, 400, "VALIDATION", "Bad turn event");
    return intake.turn(b.data.call_id, b.data.text);
  });
  app.post("/hooks/telephony/status", async (req, reply) => {
    if (!signed(req, reply)) return;
    const b = z.object({ call_id: z.string().uuid(), status: z.enum(["completed", "no-answer", "failed"]) }).safeParse(req.body);
    if (!b.success) return err(reply, 400, "VALIDATION", "Bad status event");
    await intake.hangup(b.data.call_id);
    return { ok: true };
  });

  // ---- admin / ops API v1 ----
  const paging = (q: Record<string, string>) => {
    const limit = Math.min(Math.max(Number(q.limit ?? 50) || 50, 1), 100);
    const offset = q.cursor ? Number(Buffer.from(q.cursor, "base64url").toString()) || 0 : 0;
    return { limit, offset, next: (more: boolean) => (more ? Buffer.from(String(offset + limit)).toString("base64url") : null) };
  };

  app.get("/v1/calls", { preHandler: auth("OPERATOR") }, async (req) => {
    const p = paging(req.query as Record<string, string>);
    const r = await store.listCalls(who(req).tenant_id, p.limit, p.offset);
    return { data: r.rows.map(({ history: _h, caller_phone, ...c }) => ({ ...c, caller_phone: redact(caller_phone) })), next_cursor: p.next(r.more) };
  });

  app.get("/v1/calls/:id", { preHandler: auth("OPERATOR") }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const c = z.string().uuid().safeParse(id).success ? await store.call(who(req).tenant_id, id) : null;
    if (!c) return err(reply, 404, "NOT_FOUND", "Call not found");
    const { history: _h, caller_phone, ...rest } = c;
    return { ...rest, caller_phone: redact(caller_phone), events: await store.events(c.tenant_id, c.id) };
  });

  app.get("/v1/leads", { preHandler: auth("OPERATOR") }, async (req) => {
    const q = req.query as Record<string, string>;
    const p = paging(q);
    const state = LeadState.safeParse(q.state).success ? q.state : undefined;
    const r = await store.listLeads(who(req).tenant_id, { state, limit: p.limit, offset: p.offset });
    return { data: r.rows, next_cursor: p.next(r.more) };
  });

  const leadFor = async (req: FastifyRequest) => {
    const id = (req.params as { id: string }).id;
    return z.string().uuid().safeParse(id).success ? store.lead(who(req).tenant_id, id) : null;
  };

  app.patch("/v1/leads/:id", { preHandler: auth("OPERATOR") }, async (req, reply) => {
    const b = z.object({ status: LeadState, reason: z.string().min(3).max(500), version: z.number().int() }).safeParse(req.body);
    if (!b.success) return err(reply, 400, "VALIDATION", "status, reason and version are required");
    const lead = await leadFor(req);
    if (!lead) return err(reply, 404, "NOT_FOUND", "Lead not found");
    if (b.data.version !== lead.version) return err(reply, 409, "VERSION_CONFLICT", "Refresh and retry");
    if (!canLeadTransition(lead.status, b.data.status)) return err(reply, 409, "INVALID_TRANSITION", `${lead.status} -> ${b.data.status}`);
    await store.moveLead(lead, b.data.status, who(req).user, b.data.reason, b.data.version);
    return lead;
  });

  app.post("/v1/leads/:id/retry", { preHandler: auth("OPERATOR") }, async (req, reply) => {
    const lead = await leadFor(req);
    if (!lead) return err(reply, 404, "NOT_FOUND", "Lead not found");
    const op = await store.opForLead(lead.lead_id);
    if (!op || op.state !== "DEAD") return err(reply, 409, "NOT_RETRYABLE", "No failed operation");
    // Replay as RECONCILE first: we may not know whether the remote write happened.
    await store.moveLead(lead, "REQUEST_PENDING", who(req).user, "manual retry");
    await store.moveLead(lead, "RECONCILE", who(req).user, "manual retry: reconcile first");
    await store.saveOp({ ...op, state: "RECONCILE", attempts: 0, next_at: store.now() });
    return { ok: true };
  });

  // ---- config lifecycle (spec §14): DRAFT/VALIDATED by Admin -> ACTIVE by Owner with step-up MFA ----
  app.get("/v1/config", { preHandler: auth("ADMIN") }, async (req) => ({
    active: await store.policy(who(req).tenant_id), versions: await store.policyVersions(who(req).tenant_id),
  }));

  app.post("/v1/config/drafts", { preHandler: auth("ADMIN") }, async (req, reply) => {
    const b = z.object({ base_version: z.number().int().positive(), config: z.unknown() }).safeParse(req.body);
    if (!b.success) return err(reply, 400, "VALIDATION", "base_version and config are required");
    // Validate with a placeholder version: the server assigns the real one.
    const p = PolicyConfig.safeParse({ ...(b.data.config as object), version: 1 });
    if (!p.success) return err(reply, 400, "VALIDATION", p.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
    const version = await store.createDraft(who(req).tenant_id, p.data, b.data.base_version, who(req).user);
    return { ok: true, version, state: "VALIDATED" };
  });

  app.post("/v1/config/:version/publish", { preHandler: auth("OWNER", { stepUp: true }) }, async (req, reply) => {
    const v = Number((req.params as { version: string }).version);
    if (!Number.isInteger(v) || v < 1) return err(reply, 400, "VALIDATION", "Bad version");
    await store.publishDraft(who(req).tenant_id, v, who(req).user);
    return { ok: true, version: v, state: "ACTIVE" };
  });

  /** Rollback = a new version carrying a previously approved payload (versions stay immutable). */
  app.post("/v1/config/rollback", { preHandler: auth("OWNER", { stepUp: true }) }, async (req, reply) => {
    const b = z.object({ to_version: z.number().int().positive() }).safeParse(req.body);
    if (!b.success) return err(reply, 400, "VALIDATION", "to_version is required");
    const t = who(req).tenant_id;
    const old = await store.policy(t, b.data.to_version);
    const active = await store.policy(t);
    if (!old || !active) return err(reply, 404, "NOT_FOUND", "Version not found");
    const v = await store.createDraft(t, old, active.version, who(req).user);
    await store.publishDraft(t, v, who(req).user);
    return { ok: true, version: v, restored_from: b.data.to_version };
  });

  // ---- exports (spec §18, §23): Owner, step-up MFA, approved fields, TTL, single download ----
  const EXPORT_FIELDS = ["lead_id", "created_at", "status", "service", "zip", "urgency", "callback_phone", "name", "crm_ref"] as const;
  app.post("/v1/exports", { preHandler: auth("OWNER", { stepUp: true }) }, async (req, reply) => {
    const b = z.object({ fields: z.array(z.enum(EXPORT_FIELDS)).min(1), ttl_minutes: z.number().int().min(1).max(60).default(15),
      state: LeadState.optional() }).safeParse(req.body);
    if (!b.success) return err(reply, 400, "VALIDATION", `fields must be a subset of: ${EXPORT_FIELDS.join(", ")}`);
    const t = who(req).tenant_id;
    const rows: Lead[] = [];
    for (let offset = 0; ; offset += 100) {
      const page = await store.listLeads(t, { state: b.data.state, limit: 100, offset });
      rows.push(...page.rows);
      if (!page.more) break;
    }
    const pick: Record<(typeof EXPORT_FIELDS)[number], (l: Lead) => unknown> = {
      lead_id: (l) => l.lead_id, created_at: (l) => l.created_at, status: (l) => l.status, service: (l) => l.service.type_id,
      zip: (l) => l.service.zip, urgency: (l) => l.urgency, callback_phone: (l) => l.contact.phone_e164, name: (l) => l.contact.name,
      crm_ref: (l) => l.booking.external_id,
    };
    const csv = [b.data.fields.join(","), ...rows.map((l) => b.data.fields.map((f) => csvCell(pick[f](l))).join(","))].join("\n") + "\n";
    const out = await store.createExport(t, who(req).user, b.data.fields, csv, rows.length, b.data.ttl_minutes * 60_000);
    return { export_id: out.id, expires_at: out.expires_at, rows: rows.length };
  });

  app.get("/v1/exports/:id", { preHandler: auth("OWNER") }, async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const csv = z.string().uuid().safeParse(id).success ? await store.takeExport(who(req).tenant_id, id, who(req).user) : null;
    if (csv === null) return err(reply, 404, "NOT_FOUND", "Export not found, expired or already downloaded");
    return reply.type("text/csv").header("cache-control", "no-store").send(csv);
  });

  app.post("/v1/runtime/disable", { preHandler: auth("ADMIN") }, async (req, reply) => {
    const b = z.object({ disabled: z.boolean(), reason: z.string().min(3) }).safeParse(req.body);
    if (!b.success) return err(reply, 400, "VALIDATION", "disabled and reason are required");
    const t = who(req).tenant_id;
    await store.updateTenant(t, { ai_disabled: b.data.disabled });
    await store.audit(who(req).user, t, b.data.disabled ? "runtime.disable" : "runtime.enable", t, b.data.reason);
    return { ok: true, ai_disabled: b.data.disabled };
  });

  app.get("/v1/metrics", { preHandler: auth("VIEWER") }, async (req) => metrics(store, who(req).tenant_id));

  app.get("/healthz", async () => {
    await store.db.query("SELECT 1");
    return { ok: true };
  });
  app.get("/", async (_req, reply) => reply.type("text/html").send(consoleHtml));
  return app;
}

/** Show only the last 4 digits of a phone number. */
export const redact = (p: string | null) => (p ? `***${p.slice(-4)}` : null);

/** CSV cell with quoting and formula-injection guard (=, +, -, @ at the start). */
export const csvCell = (v: unknown) => {
  let s = v == null ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s) && !/^\+\d+$/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
