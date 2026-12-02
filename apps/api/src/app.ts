// Fastify app: provider webhooks (§19) + admin/ops API v1 (§18) + RBAC (§23) + console (§22).
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { z } from "zod";
import { LeadState, PolicyConfig, type Role } from "../../../packages/contracts/src/index.js";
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

  app.get("/v1/config", { preHandler: auth("ADMIN") }, async (req) => store.policy(who(req).tenant_id));

  app.post("/v1/config/publish", { preHandler: auth("OWNER", { stepUp: true }) }, async (req, reply) => {
    const p = PolicyConfig.safeParse(req.body);
    if (!p.success) return err(reply, 400, "VALIDATION", p.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
    await store.publishPolicy(who(req).tenant_id, p.data, who(req).user);
    return { ok: true, version: p.data.version };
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
