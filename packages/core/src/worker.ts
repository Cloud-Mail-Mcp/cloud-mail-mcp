import { createHash } from "node:crypto";
import { accounts, and, eq, folders, ne, sql } from "@cloud-mail-mcp/db";
import type { RemoteFolder } from "@cloud-mail-mcp/module-sdk";
import { accountEventLogger, errorEvent, recordAccountEvent } from "./account-events";
import { QUEUES, type SyncJob } from "./jobs";
import { createLogger } from "./logger";
import { MailService, trimMailChanges } from "./mail";
import { PolicyService } from "./policy";
import type { Services } from "./services";
import { SorterService } from "./sorter";

/**
 * The background worker, usable as its own process (Docker, development) or embedded in the
 * web server (single-process hosting such as Enhance, cPanel or Plesk):
 *  - processes `sync-account` jobs (one at a time per account, N accounts in parallel)
 *  - schedules a sync for every account every few minutes, plus a daily full reconcile
 *  - keeps an IMAP IDLE connection on each INBOX for near-instant new-mail sync
 *
 * Returns a function that stops it cleanly.
 */
export async function startWorker(svc: Services, opts: { embedded?: boolean } = {}) {
  const log = createLogger(opts.embedded ? "worker(embedded)" : "worker");
  const SYNC_EVERY_MS = Number(process.env.SYNC_INTERVAL_SECONDS ?? 300) * 1000;
  const FULL_EVERY_MS = 24 * 60 * 60_000;
  const AUTH_RETRY_MS = 60 * 60_000;
  const MIGRATE_EVERY_MS = Number(process.env.MIGRATION_INTERVAL_SECONDS ?? 120) * 1000;
  const { db, jobs, sync, migrations } = svc;
  await jobs.start();

  // Before taking any job: work interrupted by a restart or crash is unblocked so it
  // starts again on the next tick.
  const orphaned = await jobs.failOrphaned().catch(() => 0);
  if (orphaned) log.info("cleared jobs interrupted by a restart", { count: orphaned });
  await migrations.releaseAll().catch(() => {});

  const syncCfg = await svc.settings.get("sync");
  await jobs.boss.work<SyncJob>(
    QUEUES.sync,
    { localConcurrency: syncCfg.concurrency, batchSize: 1 },
    async ([job]) => {
      if (!job) return;
      const { accountId, full } = job.data;
      try {
        const r = await sync.syncAccount(accountId, { fullReconcile: full, bodyBudgetMs: 120_000 });
        if (full) {
          // Remember when the last full reconcile ran.
          await db.execute(
            sql`UPDATE accounts SET settings = jsonb_set(settings, '{lastFullAt}', to_jsonb(now()::text)) WHERE id = ${accountId}`,
          );
        }
        // New mail: sort it (blocked senders, AI tags).
        if (r.upserts > 0) await jobs.enqueueSort(accountId).catch(() => {});
        // Keep downloading bodies in short slices so new mail is never stuck behind a backfill.
        if (r.moreBodies)
          await jobs.enqueueSync({ accountId, reason: "bodies" }, { delaySeconds: 2 });
      } catch (err) {
        // Account deleted mid-job: nothing to retry.
        if (/not found/i.test((err as Error).message)) return;
        throw err;
      }
    },
  );

  // Sorting new mail: one run at a time per account; big backlogs continue in further runs.
  const sorter = new SorterService({
    db,
    settings: svc.settings,
    accounts: svc.accounts,
    sync,
    mail: new MailService(svc, new PolicyService(db)),
    log,
  });
  await jobs.boss.work<{ accountId: string }>(
    QUEUES.sort,
    { localConcurrency: 2, batchSize: 1 },
    async ([job]) => {
      if (!job) return;
      try {
        const r = await sorter.runAccount(job.data.accountId);
        if (r.blocked || r.remembered || r.sorted || r.error)
          log.info("sorted new mail", { accountId: job.data.accountId, ...r });
        if (r.more) await jobs.enqueueSort(job.data.accountId).catch(() => {});
      } catch (err) {
        if (/not found/i.test((err as Error).message)) return;
        log.warn("sorting failed", { accountId: job.data.accountId, err: (err as Error).message });
      }
    },
  );

  // One migration pass at a time per migration; long copies continue in 4-minute slices.
  await jobs.boss.work<{ migrationId: string }>(
    QUEUES.migrate,
    { localConcurrency: 2, batchSize: 1 },
    async ([job]) => {
      if (!job) return;
      const { migrationId } = job.data;
      const r = await migrations.runPass(migrationId);
      if (r.more) await jobs.enqueueMigration(migrationId, { delaySeconds: 1 });
    },
  );

  // ─────────── Scheduler ───────────
  async function scheduleDue() {
    const rows = await db
      .select({
        id: accounts.id,
        status: accounts.status,
        lastSyncAt: accounts.lastSyncAt,
        settings: accounts.settings,
      })
      .from(accounts)
      .where(ne(accounts.status, "disabled"));
    for (const a of rows) {
      // A rejected login is retried hourly (the password may have been fixed on the server),
      // not every few minutes: repeated failed logins can get this server blocked.
      if (a.status === "auth_error") {
        const failedAt = Date.parse((a.settings as { failedAt?: string })?.failedAt ?? "") || 0;
        if (Date.now() - failedAt < AUTH_RETRY_MS) continue;
      }
      const lastFull = Date.parse((a.settings as { lastFullAt?: string })?.lastFullAt ?? "") || 0;
      const due = !a.lastSyncAt || Date.now() - a.lastSyncAt.getTime() > SYNC_EVERY_MS;
      const fullDue = a.lastSyncAt && Date.now() - lastFull > FULL_EVERY_MS;
      if (due || fullDue)
        await jobs.enqueueSync({ accountId: a.id, full: Boolean(fullDue), reason: "schedule" });
    }
  }

  // ─────────── IDLE watchers on INBOX ───────────
  const watchers = new Map<string, { stop: () => Promise<void>; settings: string }>();
  /** Changes when the account's login or server settings change. */
  const fingerprint = (a: { credentialsEnc: Buffer }) =>
    createHash("sha256").update(a.credentialsEnc).digest("hex");
  async function refreshWatchers() {
    const rows = await db
      .select({ account: accounts, inbox: folders })
      .from(accounts)
      .innerJoin(folders, and(eq(folders.accountId, accounts.id), eq(folders.role, "inbox")))
      .where(ne(accounts.status, "disabled"));
    // Not for mailboxes whose login was rejected: retrying would only add failed logins.
    const wanted = new Map(
      rows
        .filter((r) => r.account.status !== "auth_error")
        .map((r) => [r.account.id, fingerprint(r.account)]),
    );
    for (const [id, w] of watchers) {
      // Gone, or its password/server changed: stop watching with the old settings.
      if (wanted.get(id) !== w.settings) {
        watchers.delete(id);
        await w.stop().catch(() => {});
      }
    }
    for (const { account, inbox } of rows) {
      if (watchers.has(account.id) || account.status === "auth_error") continue;
      try {
        const connector = await svc.accounts.connectorFor(
          account,
          undefined,
          accountEventLogger(
            db,
            account.id,
            log.child({ accountId: account.id, idle: true }),
            "idle",
          ),
        );
        if (!connector.watch) continue;
        const remote: RemoteFolder = {
          remoteId: inbox.remoteId,
          path: inbox.path,
          kind: "folder",
          selectable: true,
        };
        const stop = await connector.watch(remote, () => {
          log.info("new mail signal", { accountId: account.id });
          jobs.enqueueSync({ accountId: account.id, reason: "idle" }).catch(() => {});
        });
        watchers.set(account.id, {
          settings: fingerprint(account),
          stop: async () => {
            await stop();
            await connector.close();
          },
        });
      } catch (err) {
        log.warn("could not start IDLE watcher", {
          accountId: account.id,
          err: (err as Error).message,
        });
        await recordAccountEvent(
          db,
          account.id,
          errorEvent("idle", "Couldn't start the new-mail connection", err),
        );
      }
    }
  }

  let refreshing = false;
  let trimmedAt = 0;
  const tick = async () => {
    // Hourly: drop mail change-log rows older than 30 days.
    if (Date.now() - trimmedAt > 3_600_000) {
      trimmedAt = Date.now();
      await trimMailChanges(db).catch((e) =>
        log.error("change log trim failed", { err: (e as Error).message }),
      );
    }
    await scheduleDue().catch((e) => log.error("schedule failed", { err: (e as Error).message }));
    await migrations
      .due(MIGRATE_EVERY_MS)
      .then((ids) => Promise.all(ids.map((id) => jobs.enqueueMigration(id))))
      .catch((e) => log.error("migration schedule failed", { err: (e as Error).message }));
    // One refresh at a time: a slow one must not overlap the next tick's.
    if (!refreshing) {
      refreshing = true;
      await refreshWatchers()
        .catch((e) => log.error("watchers failed", { err: (e as Error).message }))
        .finally(() => {
          refreshing = false;
        });
    }
  };
  await tick();
  const timer = setInterval(tick, 60_000);
  timer.unref?.();
  log.info("worker started", {
    concurrency: syncCfg.concurrency,
    syncEverySeconds: SYNC_EVERY_MS / 1000,
  });

  return async function stopWorker() {
    log.info("worker stopping");
    clearInterval(timer);
    for (const w of watchers.values()) await w.stop().catch(() => {});
    watchers.clear();
    await jobs.stop();
  };
}
