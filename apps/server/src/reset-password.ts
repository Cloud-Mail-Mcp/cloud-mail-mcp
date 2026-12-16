/**
 * Forgot your password: put a file named reset-password.txt with your email address in the data
 * folder and restart the server. It gives that person a new password and writes it into the file.
 * This needs access to the server's files, so only whoever runs the server can do it.
 * See docs/install/forgot-password.md.
 */
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { audit, createLogger } from "@cloud-mail-mcp/core";
import { type Db, memberships, sql, users } from "@cloud-mail-mcp/db";
import { endSignIns, hashPassword, readablePassword } from "./auth";

export const RESET_FILE = "reset-password.txt";
const log = createLogger("server");

/** Run once at startup. Does nothing unless the file is there and asks for a reset. */
export async function resetPasswordFromFile(db: Db, dataDir: string): Promise<void> {
  const file = join(dataDir, RESET_FILE);
  if (!existsSync(file)) return;
  const text = readFileSync(file, "utf8");
  if (/^Password:/m.test(text)) return; // already done; the file holds the new password
  const email = /[^\s<>"]+@[^\s<>"]+/.exec(text.replace(/^Email:/im, ""))?.[0]?.toLowerCase();
  const write = (body: string) => {
    writeFileSync(file, body);
    chmodSync(file, 0o600); // the person made the file; only the server should read it now
  };
  if (!email) {
    write(
      "No email address found in this file.\n\nPut the email address you sign in with on the first line, save the file and restart the server.\n",
    );
    log.warn("reset-password.txt has no email address in it", { file });
    return;
  }
  const [user] = await db.select().from(users).where(sql`lower(${users.email}) = ${email}`);
  if (!user) {
    write(
      `Nobody on this server signs in as ${email}. Nothing was changed.\n\nPut the email address you sign in with on the first line, save the file and restart the server.\n`,
    );
    log.warn("reset-password.txt names nobody on this server; nothing changed", { file });
    return;
  }
  const password = readablePassword();
  await db
    .update(users)
    .set({ passwordHash: await hashPassword(password) })
    .where(sql`${users.id} = ${user.id}`);
  await endSignIns(db, user.id);
  write(
    `New password for Cloud Mail MCP\n\nEmail: ${user.email}\nPassword: ${password}\n\nSign in with it, choose your own under Settings → Your password, then delete this file.\n`,
  );
  const [m] = await db
    .select({ orgId: memberships.orgId })
    .from(memberships)
    .where(sql`${memberships.userId} = ${user.id}`)
    .limit(1);
  if (m)
    await audit(db, {
      orgId: m.orgId,
      actorType: "system",
      actorId: user.id,
      action: "auth.password_reset",
    }).catch(() => {});
  log.info("password reset; the new one is in the file", { file });
}
