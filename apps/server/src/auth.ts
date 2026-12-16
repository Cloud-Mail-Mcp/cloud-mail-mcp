import { createHash, randomBytes, randomInt, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { userForAccessToken } from "@cloud-mail-mcp/core";
import {
  and,
  type Db,
  eq,
  gt,
  isNull,
  memberships,
  ne,
  sessions,
  users,
  userTokens,
} from "@cloud-mail-mcp/db";
import type { FastifyReply, FastifyRequest } from "fastify";

const scryptAsync = promisify(scrypt) as (
  pw: string,
  salt: Buffer,
  len: number,
  opts: { N: number; r: number; p: number; maxmem: number },
) => Promise<Buffer>;

const N = 2 ** 15;
const R = 8;
const P = 1;
const MAXMEM = 64 * 1024 * 1024;

/** scrypt (memory-hard, built into Node). Stored as "scrypt|N|r|p|salt|hash". */
export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scryptAsync(pw, salt, 32, { N, r: R, p: P, maxmem: MAXMEM });
  return ["scrypt", N, R, P, salt.toString("base64"), hash.toString("base64")].join("|");
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const [alg, n, r, p, salt, hash] = stored.split("|");
  if (alg !== "scrypt" || !salt || !hash) return false;
  const expected = Buffer.from(hash, "base64");
  const actual = await scryptAsync(pw, Buffer.from(salt, "base64"), expected.length, {
    N: Number(n),
    r: Number(r),
    p: Number(p),
    maxmem: MAXMEM,
  });
  return timingSafeEqual(actual, expected);
}

export const SESSION_COOKIE = "cloud_mail_mcp_session";
/** The cookie's name before the rename; still accepted so nobody is signed out by the update. */
export const OLD_SESSION_COOKIE = "mailmcp_session";
export const sessionToken = (cookies: Record<string, string | undefined>) =>
  cookies[SESSION_COOKIE] ?? cookies[OLD_SESSION_COOKIE];
const SESSION_DAYS = 14;
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export async function createSession(db: Db, userId: string, req: FastifyRequest) {
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 86_400_000);
  await db.insert(sessions).values({
    tokenHash: sha256(token),
    userId,
    expiresAt,
    ip: req.ip,
    userAgent: req.headers["user-agent"]?.slice(0, 300),
  });
  return { token, expiresAt };
}

export async function destroySession(db: Db, token: string) {
  await db.delete(sessions).where(eq(sessions.tokenHash, sha256(token)));
}

/** A password that's easy to type on a phone: three groups of four, no look-alike letters. */
export function readablePassword(): string {
  const letters = "abcdefghjkmnpqrstuvwxyz23456789";
  const part = () => Array.from({ length: 4 }, () => letters[randomInt(letters.length)]).join("");
  return `${part()}-${part()}-${part()}`;
}

/**
 * Sign a person out everywhere: browser sessions and signed-in apps. `keep` spares the session
 * (cookie token) or app (token family) the change was made from.
 */
export async function endSignIns(
  db: Db,
  userId: string,
  keep: { session?: string; device?: string } = {},
) {
  await db
    .delete(sessions)
    .where(
      keep.session
        ? and(eq(sessions.userId, userId), ne(sessions.tokenHash, sha256(keep.session)))
        : eq(sessions.userId, userId),
    );
  const live = and(eq(userTokens.userId, userId), isNull(userTokens.revokedAt));
  await db
    .update(userTokens)
    .set({ revokedAt: new Date() })
    .where(keep.device ? and(live, ne(userTokens.family, keep.device)) : live);
}

export interface SessionUser {
  id: string;
  email: string;
  name: string | null;
  orgId: string;
  role: "owner" | "admin" | "member" | "viewer";
}

const userSelect = {
  id: users.id,
  email: users.email,
  name: users.name,
  orgId: memberships.orgId,
  role: memberships.role,
};

/** A person signed in to an app as themselves (the desktop app): `Authorization: Bearer cmcp_ut_…`. */
export async function userFromBearer(
  db: Db,
  authorization: string | undefined,
): Promise<(SessionUser & { device: string }) | null> {
  const m = /^Bearer\s+(\S+)$/i.exec(authorization ?? "");
  if (!m?.[1]) return null;
  const t = await userForAccessToken(db, m[1]);
  if (!t) return null;
  const [row] = await db
    .select(userSelect)
    .from(users)
    .innerJoin(memberships, eq(memberships.userId, users.id))
    .where(eq(users.id, t.userId))
    .limit(1);
  return row ? { ...row, device: t.family } : null;
}

export async function userFromSession(
  db: Db,
  token: string | undefined,
): Promise<SessionUser | null> {
  if (!token) return null;
  const [row] = await db
    .select(userSelect)
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .innerJoin(memberships, eq(memberships.userId, users.id))
    .where(and(eq(sessions.tokenHash, sha256(token)), gt(sessions.expiresAt, new Date())))
    .limit(1);
  return row ?? null;
}

declare module "fastify" {
  interface FastifyRequest {
    user: SessionUser;
    /** Set when signed in with an app token instead of the browser cookie: its device id. */
    device?: string;
  }
}

/**
 * The signed-in person: the admin panel's session cookie, or an app's bearer token (scope
 * "account"). Agents' tokens and API keys are never accepted here; they only work on /mcp.
 */
export function requireUser(db: Db) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    if (req.headers.authorization) {
      const u = await userFromBearer(db, req.headers.authorization);
      if (!u)
        return reply
          .code(401)
          .header("www-authenticate", 'Bearer error="invalid_token"')
          .send({ error: "Your sign-in expired. Sign in again.", code: "invalid_token" });
      const { device, ...user } = u;
      req.user = user;
      req.device = device;
      return;
    }
    const user = await userFromSession(db, sessionToken(req.cookies));
    if (!user) return reply.code(401).send({ error: "Not signed in" });
    req.user = user;
  };
}

export function requireRole(...roles: SessionUser["role"][]) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    if (!roles.includes(req.user.role))
      return reply.code(403).send({ error: "Not allowed for your role" });
  };
}

/** Simple in-memory limiter for login attempts: N failures per window per key. */
export class AttemptLimiter {
  private hits = new Map<string, { count: number; resetAt: number }>();
  constructor(
    private max = 10,
    private windowMs = 15 * 60_000,
  ) {}
  blocked(key: string): boolean {
    const h = this.hits.get(key);
    return !!h && h.resetAt > Date.now() && h.count >= this.max;
  }
  fail(key: string) {
    const now = Date.now();
    const h = this.hits.get(key);
    if (!h || h.resetAt < now) this.hits.set(key, { count: 1, resetAt: now + this.windowMs });
    else h.count++;
  }
  reset(key: string) {
    this.hits.delete(key);
  }
}
