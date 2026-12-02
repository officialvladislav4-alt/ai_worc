// Fastify app: provider webhooks (§19) + admin/ops API v1 (§18) + RBAC (§23) + console (§22).
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { z } from "zod";
import { LeadState, PolicyConfig, type Role } from "../../../packages/contracts/src/index.js";
import { canLeadTransition } from "../../../packages/domain/src/stateMachine.js";
import type { TelephonyPort } from "../../../packages/domain/src/ports.js";
import { consoleHtml } from "../../console/src/page.js";
import type { IntakeService } from "./intake.js";
import { metrics } from "./metrics.js";
import type { Store } from "./store.js";

const RANK: Record<Role, number> = { VIEWER: 0, OPERATOR: 1, ADMIN: 2, OWNER: 3 };

export function buildApp(deps: { store: Store; intake: IntakeService; telephony: TelephonyPort }) {
  const { store, intake, telephony } = deps;
  const app = Fastify({ logger: false });

  // Keep the raw body: signatures are verified over the exact bytes (spec §19).
  app.addContentTypeParser("application/json", { parseAs: "string" }, (req, body, done) => {
    (req as FastifyRequest & { rawBody?: string }).rawBody = body as string;
    try { done(null, body ? JSON.parse(body as string) : {}); } catch (e) { done(e as Error); }
  });

  const err = (reply: FastifyReply, status: number, code: string, message: string) =>
    reply.code(status).send({ error: { code, message, request_id: reply.request.id } });

  const signed = (req: FastifyRequest, reply: FastifyReply) => {
    const raw = (req as FastifyRequest & { rawBody?: string }).rawBody ?? "";
    if (!telephony.verifySignature(raw, req.headers["x-signature"] as string | undefined)) {
      err(reply, 401, "INVALID_SIGNATURE", "Signature check failed"); // no side effects
      return false;
    }
    return true;
  };

  /** Tenant is always derived from the credential, never from input. */
  const auth = (min: Role) => async (req: FastifyRequest, reply: FastifyReply) => {
    const token = (req.headers.authorization ?? "").replace(/^Bearer /, "");
    const who = store.tokens.get(token);
    if (!who) { await err(reply, 401, "UNAUTHENTICATED", "Invalid token"); return; }
    if (RANK[who.role] < RANK[min]) { await err(reply, 403, "FORBIDDEN", "Insufficient role"); return; }
    (req as FastifyRequest & { who?: typeof who }).who = who;
  };
  const who = (req: FastifyRequest) => (req as FastifyRequest & { who: { tenant_id: string; role: Role; user: string } }).who;

  // ---- provider webhooks ----
  app.post("/hooks/telephony/inbound", async (req, reply) => {
    if (!signed(req, reply)) return;
    const b = z.object({ provider_call_id: z.string(), to: z.string(), from: z.string(), line_busy: z.boolean().optional() })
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
    intake.hangup(b.data.call_id);
    return { ok: true };
  });

  // ---- admin / ops API v1 ----
  const page = <T extends { created_at?: string; started_at?: string }>(rows: T[], q: { limit?: string; cursor?: string }) => {
    const limit = Math.min(Number(q.limit ?? 50) || 50, 100);
    const start = q.cursor ? Number(Buffer.from(q.cursor, "base64url").toString()) : 0;
    const data = rows.slice(start, start + limit);
    const next = start + limit < rows.length ? Buffer.from(String(start + limit)).toString("base64url") : null;
    return { data, next_cursor: next };
  };

  app.get("/v1/calls", { preHandler: auth("OPERATOR") }, async (req) => {
    const t = who(req).tenant_id;
    const rows = [...store.calls.values()].filter((c) => c.tenant_id === t)
      .map(({ history: _h, caller_phone, ...c }) => ({ ...c, caller_phone: redact(caller_phone) })).reverse();
    return page(rows, req.query as Record<string, string>);
  });

  app.get("/v1/calls/:id", { preHandler: auth("OPERATOR") }, async (req, reply) => {
    const c = store.calls.get((req.params as { id: string }).id);
    if (!c || c.tenant_id !== who(req).tenant_id) return err(reply, 404, "NOT_FOUND", "Call not found");
    const { history: _h, caller_phone, ...rest } = c;
    return { ...rest, caller_phone: redact(caller_phone),
      events: store.events.filter((e) => e.correlation_id === c.id && e.tenant_id === c.tenant_id) };
  });

  app.get("/v1/leads", { preHandler: auth("OPERATOR") }, async (req) => {
    const q = req.query as Record<string, string>;
    const rows = [...store.leads.values()].filter((l) => l.tenant_id === who(req).tenant_id && (!q.state || l.status === q.state)).reverse();
    return page(rows, q);
  });

  app.patch("/v1/leads/:id", { preHandler: auth("OPERATOR") }, async (req, reply) => {
    const b = z.object({ status: LeadState, reason: z.string().min(3), version: z.number().int() }).safeParse(req.body);
    if (!b.success) return err(reply, 400, "VALIDATION", "status, reason and version are required");
    const lead = store.leads.get((req.params as { id: string }).id);
    if (!lead || lead.tenant_id !== who(req).tenant_id) return err(reply, 404, "NOT_FOUND", "Lead not found");
    if (b.data.version !== lead.version) return err(reply, 409, "VERSION_CONFLICT", "Refresh and retry");
    if (!canLeadTransition(lead.status, b.data.status)) return err(reply, 409, "INVALID_TRANSITION", `${lead.status} -> ${b.data.status}`);
    store.moveLead(lead, b.data.status, who(req).user, b.data.reason, b.data.version);
    return lead;
  });

  app.post("/v1/leads/:id/retry", { preHandler: auth("OPERATOR") }, async (req, reply) => {
    const lead = store.leads.get((req.params as { id: string }).id);
    if (!lead || lead.tenant_id !== who(req).tenant_id) return err(reply, 404, "NOT_FOUND", "Lead not found");
    const op = [...store.outbox.values()].find((o) => o.aggregate_id === lead.lead_id);
    if (!op || op.state !== "DEAD") return err(reply, 409, "NOT_RETRYABLE", "No failed operation");
    // Replay as RECONCILE first: we may not know whether the remote write happened.
    op.state = "RECONCILE"; op.attempts = 0; op.next_at = store.now();
    store.moveLead(lead, "REQUEST_PENDING", who(req).user, "manual retry");
    store.moveLead(lead, "RECONCILE", who(req).user, "manual retry: reconcile first");
    return { ok: true };
  });

  app.get("/v1/config", { preHandler: auth("ADMIN") }, async (req) => store.policy(who(req).tenant_id));

  app.post("/v1/config/publish", { preHandler: auth("OWNER") }, async (req, reply) => {
    const p = PolicyConfig.safeParse(req.body);
    if (!p.success) return err(reply, 400, "VALIDATION", p.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
    try { store.publishPolicy(who(req).tenant_id, p.data, who(req).user); }
    catch (e) { return err(reply, 409, (e as Error).message, "Refresh configuration and retry"); }
    return { ok: true, version: p.data.version };
  });

  app.post("/v1/runtime/disable", { preHandler: auth("ADMIN") }, async (req, reply) => {
    const b = z.object({ disabled: z.boolean(), reason: z.string().min(3) }).safeParse(req.body);
    if (!b.success) return err(reply, 400, "VALIDATION", "disabled and reason are required");
    const t = store.tenants.get(who(req).tenant_id)!;
    t.aiDisabled = b.data.disabled;
    store.logAudit(who(req).user, t.id, b.data.disabled ? "runtime.disable" : "runtime.enable", t.id, b.data.reason);
    return { ok: true, ai_disabled: t.aiDisabled };
  });

  app.get("/v1/metrics", { preHandler: auth("VIEWER") }, async (req) => metrics(store, who(req).tenant_id));

  app.get("/", async (_req, reply) => reply.type("text/html").send(consoleHtml));
  return app;
}

/** Show only the last 4 digits of a phone number. */
export const redact = (p: string | null) => (p ? `***${p.slice(-4)}` : null);
