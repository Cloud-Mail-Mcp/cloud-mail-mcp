import { audit } from "@cloud-mail-mcp/core";
import { count, eq, memberships, orgs, sql, users } from "@cloud-mail-mcp/db";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppDeps } from "../app";
import {
  AttemptLimiter,
  createSession,
  destroySession,
  endSignIns,
  hashPassword,
  OLD_SESSION_COOKIE,
  requireRole,
  requireUser,
  SESSION_COOKIE,
  sessionToken,
  userFromSession,
  verifyPassword,
} from "../auth";

const SetupBody = z.object({
  orgName: z.string().trim().min(1).max(100).default("My Cloud Mail MCP"),
  name: z.string().trim().max(100).optional(),
  email: z.email(),
  password: z.string().min(10, "Use at least 10 characters"),
});

const PasswordBody = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(10, "Use at least 10 characters").max(1000),
});

const LoginBody = z.object({ email: z.string().trim().min(1), password: z.string().min(1) });

export async function authRoutes(app: FastifyInstance, { db, config, settings, oauth }: AppDeps) {
  const limiter = new AttemptLimiter();
  // Secure when configured, or whenever this request arrived over HTTPS (also via a trusted proxy).
  const cookieOpts = (req: { protocol: string }) => ({
    path: "/",
    httpOnly: true,
    sameSite: "strict" as const,
    secure: config.secureCookies || req.protocol === "https",
  });

  const needsSetup = async () => {
    const [row] = await db.select({ n: count() }).from(users);
    return (row?.n ?? 0) === 0;
  };

  /**
   * The setup wizard shows until it's finished: step 1 (create the owner) needs no login,
   * the remaining steps (server, storage, sync) run signed in.
   */
  app.get("/api/v1/setup/status", async () => {
    const hasUsers = !(await needsSetup());
    const { completedAt } = await settings.get("setup");
    return { needsSetup: !completedAt, hasUsers, completedAt };
  });

  app.post(
    "/api/v1/setup/complete",
    { preHandler: [requireUser(db), requireRole("owner", "admin")] },
    async (req) => {
      const cur = await settings.get("setup");
      if (cur.completedAt) return { completedAt: cur.completedAt };
      const r = await settings.put(
        "setup",
        { completedAt: new Date().toISOString() },
        { orgId: req.user.orgId, userId: req.user.id },
      );
      return { completedAt: (r.value as { completedAt: string }).completedAt };
    },
  );

  /** First-run: create the organization and owner account. Only works while no users exist. */
  app.post("/api/v1/setup", async (req, reply) => {
    const body = SetupBody.parse(req.body);
    // Serialize concurrent setup attempts; only the first can succeed.
    const created = await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(4242001)`);
      const [row] = await tx.select({ n: count() }).from(users);
      if ((row?.n ?? 0) > 0) return null;
      const [org] = await tx.insert(orgs).values({ name: body.orgName }).returning();
      const [user] = await tx
        .insert(users)
        .values({
          email: body.email.toLowerCase(),
          name: body.name || null,
          passwordHash: await hashPassword(body.password),
        })
        .returning();
      await tx.insert(memberships).values({ orgId: org!.id, userId: user!.id, role: "owner" });
      return { org: org!, user: user! };
    });
    if (!created) return reply.code(409).send({ error: "Setup has already been completed." });
    await audit(db, {
      orgId: created.org.id,
      actorType: "user",
      actorId: created.user.id,
      action: "setup.complete",
      ip: req.ip,
    });
    const s = await createSession(db, created.user.id, req);
    reply.setCookie(SESSION_COOKIE, s.token, { ...cookieOpts(req), expires: s.expiresAt });
    return { ok: true };
  });

  app.post("/api/v1/auth/login", async (req, reply) => {
    const body = LoginBody.parse(req.body);
    const key = `${req.ip}|${body.email.toLowerCase()}`;
    if (limiter.blocked(key)) {
      return reply.code(429).send({ error: "Too many attempts. Try again in 15 minutes." });
    }
    const [user] = await db
      .select()
      .from(users)
      .where(sql`lower(${users.email}) = ${body.email.toLowerCase()}`);
    const ok = user ? await verifyPassword(body.password, user.passwordHash) : false;
    if (!user || !ok) {
      limiter.fail(key);
      return reply.code(401).send({ error: "Wrong email or password." });
    }
    limiter.reset(key);
    const s = await createSession(db, user.id, req);
    reply.setCookie(SESSION_COOKIE, s.token, { ...cookieOpts(req), expires: s.expiresAt });
    const me = await userFromSession(db, s.token);
    if (me) {
      await audit(db, {
        orgId: me.orgId,
        actorType: "user",
        actorId: me.id,
        action: "auth.login",
        ip: req.ip,
      });
    }
    return { ok: true };
  });

  app.post("/api/v1/auth/logout", async (req, reply) => {
    // An app signed in as the person (desktop): signing out ends that device's tokens.
    const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
    if (bearer) {
      await oauth.revoke(bearer);
      return { ok: true };
    }
    const token = sessionToken(req.cookies);
    if (token) await destroySession(db, token);
    reply.clearCookie(SESSION_COOKIE, { path: "/" });
    reply.clearCookie(OLD_SESSION_COOKIE, { path: "/" });
    return { ok: true };
  });

  app.get("/api/v1/auth/me", { preHandler: requireUser(db) }, async (req) => ({
    user: req.user,
    ...(req.device ? { device: req.device } : {}),
  }));

  /** Change your own password. Signs you out everywhere else; this browser or app stays in. */
  app.post("/api/v1/auth/password", { preHandler: requireUser(db) }, async (req, reply) => {
    const body = PasswordBody.parse(req.body);
    if (config.demo && req.user.role !== "owner")
      return reply.code(403).send({ error: "The demo login's password can't be changed." });
    const key = `${req.ip}|password|${req.user.id}`;
    if (limiter.blocked(key)) {
      return reply.code(429).send({ error: "Too many attempts. Try again in 15 minutes." });
    }
    const [user] = await db.select().from(users).where(eq(users.id, req.user.id));
    if (!user || !(await verifyPassword(body.currentPassword, user.passwordHash))) {
      limiter.fail(key);
      return reply.code(400).send({ error: "Your current password isn't right." });
    }
    limiter.reset(key);
    await db
      .update(users)
      .set({ passwordHash: await hashPassword(body.newPassword) })
      .where(eq(users.id, user.id));
    await endSignIns(db, user.id, {
      session: req.device ? undefined : sessionToken(req.cookies),
      device: req.device,
    });
    await audit(db, {
      orgId: req.user.orgId,
      actorType: "user",
      actorId: req.user.id,
      action: "auth.password_change",
      ip: req.ip,
    });
    return { ok: true };
  });

  // ─────────── apps signed in as you (desktop app) ───────────

  app.get("/api/v1/auth/devices", { preHandler: requireUser(db) }, async (req) => ({
    devices: (await oauth.devices(req.user.id)).map((d) => ({
      ...d,
      current: d.id === req.device,
    })),
  }));

  app.delete("/api/v1/auth/devices/:id", { preHandler: requireUser(db) }, async (req, reply) => {
    const { id } = z.object({ id: z.uuid() }).parse(req.params);
    if (!(await oauth.revokeDevice(req.user.id, id)))
      return reply.code(404).send({ error: "That app isn't signed in." });
    await audit(db, {
      orgId: req.user.orgId,
      actorType: "user",
      actorId: req.user.id,
      action: "oauth.sign_out",
      target: id,
    });
    return { ok: true };
  });
}
