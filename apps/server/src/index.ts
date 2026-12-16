import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  createLogger,
  loadOrCreateMasterKey,
  loadSavedConfig,
  runtime,
  startWorker,
} from "@cloud-mail-mcp/core";
import { createDb, runMigrations } from "@cloud-mail-mcp/db";
import { buildApp } from "./app";
import { config } from "./config";
import { setUpDemo } from "./demo";
import { runInstaller } from "./installer";
import { resetPasswordFromFile } from "./reset-password";

const log = createLogger("server");

// 1. Database: environment → saved installer config → web installer (first run).
if (!loadSavedConfig()) {
  await runInstaller({ host: config.host, port: config.port });
  log.info("database connected via installer");
}

// 2. Schema is always brought up to date on start (idempotent).
if (process.env.CLOUD_MAIL_MCP_AUTO_MIGRATE !== "false") {
  await runMigrations(config.databaseUrl, runtime.migrationsDir);
}

const { key, ...masterKeyInfo } = await loadOrCreateMasterKey(config.dataDir);
const { db, close } = createDb(config.databaseUrl);
const { app, deps } = await buildApp({ db, config, masterKey: key, masterKeyInfo });

// 3. Single-process hosting (bundle, or Docker's default) runs the sync worker in this process.
const embedded =
  process.env.CLOUD_MAIL_MCP_EMBEDDED_WORKER === "true" || runtime.install === "bundle";
const stopWorker = embedded ? await startWorker(deps, { embedded: true }) : null;

await resetPasswordFromFile(db, config.dataDir);
if (config.demo) await setUpDemo(deps);

await app.listen({ host: config.host, port: config.port });

let shuttingDown = false;
const shutdown = async (code = 0) => {
  if (shuttingDown) return;
  shuttingDown = true;
  await stopWorker?.().catch(() => {});
  await app.close();
  await close();
  process.exit(code);
};
process.on("SIGINT", () => shutdown());
process.on("SIGTERM", () => shutdown());

// 4. Git-deployed bundles (e.g. Enhance "GitHub deploy"): when a new deploy replaces the
//    `deploys/current` link, exit so the panel's process manager starts the new version.
if (runtime.install === "bundle") {
  const link = process.env.CLOUD_MAIL_MCP_DEPLOY_LINK ?? join(homedir(), "deploys", "current");
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return null;
    }
  };
  const self = real(runtime.home);
  if (existsSync(link) && real(link) === self) {
    log.info("watching for new deploys", { link });
    setInterval(() => {
      const now = real(link);
      if (now && now !== self) {
        log.info("new version deployed; restarting onto it", { from: self, to: now });
        void shutdown(0);
      }
    }, 30_000).unref();
  }
}
