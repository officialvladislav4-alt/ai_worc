// Self-hosted authentication (spec §23): scrypt passwords, TOTP MFA (RFC 6238), revocable sessions,
// lockout after repeated failures, step-up for high-risk actions. Only node:crypto — no IdP, $0.
import { createHmac, randomBytes, randomUUID, scrypt as _scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { Role } from "../../../packages/contracts/src/index.js";
import type { Store } from "./store.js";
import { hashToken, type Vault } from "./vault.js";

const scrypt = promisify(_scrypt) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

export const SESSION_TTL_MS = 12 * 3_600_000;
export const STEP_UP_WINDOW_MS = 10 * 60_000;
const LOCKOUT_FAILURES = 5;
const LOCKOUT_WINDOW_MS = 15 * 60_000;
const MFA_ROLES: Role[] = ["ADMIN", "OWNER"];

// ---------- passwords ----------
export async function hashPassword(pw: string) {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString("base64")}$${(await scrypt(pw, salt, 32)).toString("base64")}`;
}
export async function verifyPassword(pw: string, stored: string) {
  const [, salt, hash] = stored.split("$");
  if (!salt || !hash) return false;
  const a = await scrypt(pw, Buffer.from(salt, "base64"), 32);
  const b = Buffer.from(hash, "base64");
  return a.length === b.length && timingSafeEqual(a, b);
}

// ---------- TOTP (RFC 6238, SHA-1, 6 digits, 30 s) ----------
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export const newTotpSecret = () => {
  const bytes = randomBytes(20);
  let bits = "", out = "";
  for (const b of bytes) bits += b.toString(2).padStart(8, "0");
  for (let i = 0; i + 5 <= bits.length; i += 5) out += B32[parseInt(bits.slice(i, i + 5), 2)];
  return out;
};
const b32decode = (s: string) => {
  let bits = "";
  for (const c of s.replace(/=+$/, "").toUpperCase()) bits += B32.indexOf(c).toString(2).padStart(5, "0");
  const out = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(out);
};
export function totpAt(secret: string, step: number) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const h = createHmac("sha1", b32decode(secret)).update(msg).digest();
  const o = h[h.length - 1]! & 0xf;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}
export const totpStep = (ms: number) => Math.floor(ms / 30_000);

export type Session = { user_id: string; tenant_id: string; role: Role; email: string; mfa_at: number | null };
export class AuthError extends Error {
  constructor(public status: 401 | 403 | 429, code: string) { super(code); }
}

export class AuthService {
  constructor(private store: Store, private vault: Vault) {}
  private get db() { return this.store.db; }
  private now() { return this.store.now(); }

  async createUser(email: string, password: string, memberships: { tenant_id: string; role: Role }[]) {
    if (password.length < 12) throw new AuthError(403, "WEAK_PASSWORD");
    const id = randomUUID();
    await this.db.transaction(async (tx) => {
      await tx.query(`INSERT INTO users(id,email,password_hash,created_at) VALUES ($1,$2,$3,$4)`,
        [id, email.toLowerCase(), await hashPassword(password), new Date(this.now()).toISOString()]);
      for (const m of memberships)
        await tx.query(`INSERT INTO memberships(tenant_id,user_id,role) VALUES ($1,$2,$3)`, [m.tenant_id, id, m.role]);
    });
    return id;
  }

  /** Returns the secret once so the user can add it to an authenticator app. */
  async enrollMfa(userId: string) {
    const secret = newTotpSecret();
    await this.db.query(`UPDATE users SET totp_secret_enc=$2, mfa_enabled=false WHERE id=$1`, [userId, this.vault.seal({ secret })]);
    const u = (await this.db.query(`SELECT email FROM users WHERE id=$1`, [userId])).rows[0]!;
    return { secret, otpauth: `otpauth://totp/BigCat:${encodeURIComponent(u.email)}?secret=${secret}&issuer=BigCat` };
  }

  /** Checks a code for ±1 step and blocks reuse of the same step. */
  private async checkTotp(userId: string, code: string | undefined) {
    if (!code || !/^\d{6}$/.test(code)) return false;
    const r = (await this.db.query(`SELECT totp_secret_enc FROM users WHERE id=$1`, [userId])).rows[0];
    if (!r?.totp_secret_enc) return false;
    const { secret } = this.vault.open<{ secret: string }>(r.totp_secret_enc);
    const now = totpStep(this.now());
    for (const step of [now - 1, now, now + 1]) {
      const exp = totpAt(secret, step);
      if (timingSafeEqual(Buffer.from(exp), Buffer.from(code))) {
        const ins = await this.db.query(`INSERT INTO totp_used(user_id,step) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING step`, [userId, step]);
        return ins.rows.length > 0; // replayed code => reject
      }
    }
    return false;
  }

  /** Seeding/CLI only: store a known secret (e.g. after the user confirmed a code in the CLI). */
  async setTotpSecret(userId: string, secret: string, enabled: boolean) {
    await this.db.query(`UPDATE users SET totp_secret_enc=$2, mfa_enabled=$3 WHERE id=$1`, [userId, this.vault.seal({ secret }), enabled]);
  }

  async confirmMfa(userId: string, code: string) {
    if (!(await this.checkTotp(userId, code))) throw new AuthError(401, "INVALID_MFA_CODE");
    await this.db.query(`UPDATE users SET mfa_enabled=true WHERE id=$1`, [userId]);
  }

  async login(input: { email: string; password: string; tenant_id?: string; totp?: string }) {
    const email = input.email.toLowerCase();
    const since = new Date(this.now() - LOCKOUT_WINDOW_MS).toISOString();
    const fails = Number((await this.db.query(`SELECT COUNT(*) n FROM login_attempts WHERE email=$1 AND ok=false AND at > $2`, [email, since])).rows[0]!.n);
    if (fails >= LOCKOUT_FAILURES) throw new AuthError(429, "LOCKED_OUT");

    const fail = async (code = "INVALID_CREDENTIALS"): Promise<never> => {
      await this.db.query(`INSERT INTO login_attempts(email,ok,at) VALUES ($1,false,$2)`, [email, new Date(this.now()).toISOString()]);
      throw new AuthError(401, code);
    };
    const u = (await this.db.query(`SELECT * FROM users WHERE email=$1`, [email])).rows[0];
    // Always run scrypt so response time does not reveal whether the email exists.
    const ok = await verifyPassword(input.password, u?.password_hash ?? "scrypt$AAAAAAAAAAAAAAAAAAAAAA==$AAAA");
    if (!u || !ok) return fail();

    const ms = (await this.db.query(`SELECT tenant_id, role FROM memberships WHERE user_id=$1`, [u.id])).rows;
    const m = input.tenant_id ? ms.find((x) => x.tenant_id === input.tenant_id) : ms.length === 1 ? ms[0] : undefined;
    if (!m) return fail("TENANT_REQUIRED");

    let mfaAt: string | null = null;
    if (MFA_ROLES.includes(m.role)) {
      if (!u.mfa_enabled) throw new AuthError(403, "MFA_ENROLLMENT_REQUIRED");
      if (!(await this.checkTotp(u.id, input.totp))) return fail("MFA_REQUIRED");
      mfaAt = new Date(this.now()).toISOString();
    }
    await this.db.query(`INSERT INTO login_attempts(email,ok,at) VALUES ($1,true,$2)`, [email, new Date(this.now()).toISOString()]);
    const token = randomBytes(32).toString("base64url");
    await this.db.query(`INSERT INTO sessions(token_hash,user_id,tenant_id,created_at,expires_at,mfa_at) VALUES ($1,$2,$3,$4,$5,$6)`,
      [hashToken(token), u.id, m.tenant_id, new Date(this.now()).toISOString(), new Date(this.now() + SESSION_TTL_MS).toISOString(), mfaAt]);
    await this.store.audit(email, m.tenant_id, "auth.login", u.id, m.role);
    return { token, role: m.role as Role, tenant_id: m.tenant_id as string, expires_in: SESSION_TTL_MS / 1000 };
  }

  /** Role comes from the membership at request time, so a revoked membership takes effect at once. */
  async resolve(token: string): Promise<Session | null> {
    if (!token) return null;
    const r = (await this.db.query(`SELECT s.user_id, s.tenant_id, s.mfa_at, m.role, u.email FROM sessions s
        JOIN memberships m ON m.user_id=s.user_id AND m.tenant_id=s.tenant_id JOIN users u ON u.id=s.user_id
      WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at > $2`, [hashToken(token), new Date(this.now()).toISOString()])).rows[0];
    return r ? { user_id: r.user_id, tenant_id: r.tenant_id, role: r.role, email: r.email,
      mfa_at: r.mfa_at ? new Date(r.mfa_at).getTime() : null } : null;
  }

  async stepUp(token: string, s: Session, code: string) {
    if (!(await this.checkTotp(s.user_id, code))) throw new AuthError(401, "INVALID_MFA_CODE");
    await this.db.query(`UPDATE sessions SET mfa_at=$2 WHERE token_hash=$1`, [hashToken(token), new Date(this.now()).toISOString()]);
  }

  recentlyVerified(s: Session) { return s.mfa_at !== null && this.now() - s.mfa_at <= STEP_UP_WINDOW_MS; }

  async logout(token: string) {
    await this.db.query(`UPDATE sessions SET revoked_at=$2 WHERE token_hash=$1`, [hashToken(token), new Date(this.now()).toISOString()]);
  }
  async revokeAllFor(userId: string) {
    await this.db.query(`UPDATE sessions SET revoked_at=$2 WHERE user_id=$1 AND revoked_at IS NULL`, [userId, new Date(this.now()).toISOString()]);
  }
}
