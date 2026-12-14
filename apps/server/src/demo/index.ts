/**
 * Demo mode (`--demo`, or CLOUD_MAIL_MCP_DEMO=true): a public Cloud Mail MCP with made-up mail, for
 * app store reviewers and visitors. See docs/install/demo.md.
 *
 * - Only demo mailboxes exist; no real mailbox can be connected, and nothing is ever sent out.
 * - The demo login is a "member": it reads, writes and sends mail, and changes nothing else. Its
 *   password is made once and kept in demo-login.txt in the data folder.
 * - The original mail comes back every night, and whenever the server restarts.
 */
import { randomInt, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createLogger } from "@cloud-mail-mcp/core";
import { accounts, eq, memberships, ne, orgs, users } from "@cloud-mail-mcp/db";
import type { AppDeps } from "../app";
import { hashPassword } from "../auth";
import { demoBoxes } from "./mail";
import { fillDemoMailboxes } from "./mailbox";

export { demoModule } from "./mailbox";

export const DEMO_EMAIL = "demo@example.com";
const RESET_HOUR_UTC = 8;
const log = createLogger("demo");

/** The demo login's password: easy to type on a phone, made once per server. */
function demoPassword(dataDir: string): string {
  const file = join(dataDir, "demo-login.txt");
  if (existsSync(file)) {
    const saved = /^Password: (\S+)$/m.exec(readFileSync(file, "utf8"))?.[1];
    if (saved) return saved;
  }
  const letters = "abcdefghjkmnpqrstuvwxyz23456789"; // no look-alikes
  const part = () => Array.from({ length: 4 }, () => letters[randomInt(letters.length)]).join("");
  const password = `${part()}-${part()}-${part()}`;
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(file, `Login for the demo\n\nEmail: ${DEMO_EMAIL}\nPassword: ${password}\n`, {
    mode: 0o600,
  });
  return password;
}

/** Fill the demo and set up its login. Refuses to touch a server with real mailboxes. */
export async function setUpDemo(deps: AppDeps): Promise<void> {
  const { db, settings, accounts: mailboxes, jobs, config } = deps;
  const [real] = await db
    .select({ address: accounts.address })
    .from(accounts)
    .where(ne(accounts.moduleId, "demo"))
    .limit(1);
  if (real)
    throw new Error(
      "Demo mode is for a separate, empty server: this one has a real mailbox connected. Remove --demo from the startup command, or use an empty database.",
    );
  await fillDemoMailboxes();

  // The wizard may already have made an organization and its owner; otherwise make them here, with
  // a password nobody knows.
  let [org] = await db.select().from(orgs).limit(1);
  if (!org) {
    [org] = await db.insert(orgs).values({ name: "Cloud Mail MCP demo" }).returning();
    const [owner] = await db
      .insert(users)
      .values({
        email: "owner@example.com",
        name: "Demo owner",
        passwordHash: await hashPassword(randomUUID() + randomUUID()),
      })
      .returning();
    if (!org || !owner) throw new Error("Couldn't set up the demo.");
    await db.insert(memberships).values({ orgId: org.id, userId: owner.id, role: "owner" });
  }
  const [owner] = await db.select().from(memberships).where(eq(memberships.role, "owner")).limit(1);
  if (!owner) throw new Error("This server has no owner.");

  const passwordHash = await hashPassword(demoPassword(config.dataDir));
  const [known] = await db.select().from(users).where(eq(users.email, DEMO_EMAIL));
  if (known) await db.update(users).set({ passwordHash }).where(eq(users.id, known.id));
  else {
    const [person] = await db
      .insert(users)
      .values({ email: DEMO_EMAIL, name: "Dana Lee", passwordHash })
      .returning();
    if (person)
      await db.insert(memberships).values({ orgId: org.id, userId: person.id, role: "member" });
  }

  const connected = new Set((await mailboxes.list(org.id)).map((a) => a.address));
  for (const [address, box] of Object.entries(demoBoxes)) {
    if (connected.has(address)) continue;
    await mailboxes.create(org.id, owner.userId, {
      moduleId: "demo",
      address,
      displayName: box.name,
      label: box.label,
      config: {},
    });
  }
  const { completedAt } = await settings.get("setup");
  if (!completedAt)
    await settings.put(
      "setup",
      { completedAt: new Date().toISOString() },
      { orgId: org.id, userId: owner.userId },
    );

  const syncAll = async () => {
    for (const a of await mailboxes.list(org.id))
      await jobs.enqueueSync({ accountId: a.id, reason: "demo" }).catch(() => {});
  };
  await syncAll();

  const scheduleReset = () => {
    const next = new Date();
    next.setUTCHours(RESET_HOUR_UTC, 0, 0, 0);
    if (next.getTime() <= Date.now()) next.setUTCDate(next.getUTCDate() + 1);
    setTimeout(() => {
      void fillDemoMailboxes()
        .then(syncAll)
        .catch((err: Error) => log.error("couldn't reset the demo", { err: err.message }))
        .finally(scheduleReset);
    }, next.getTime() - Date.now()).unref();
  };
  scheduleReset();
  log.info("demo is ready", {
    email: DEMO_EMAIL,
    password: join(config.dataDir, "demo-login.txt"),
  });
}
