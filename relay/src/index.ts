import { createAdmin } from "./admin.ts";
import { createApi } from "./api.ts";
import { loadConfig } from "./config.ts";
import { Context } from "./context.ts";
import { Jobs } from "./jobs.ts";
import { errMsg, log, setLogLevel } from "./log.ts";
import { mask } from "./signal.ts";

const cfg = loadConfig();
setLogLevel(cfg.logLevel);

const ctx = new Context(cfg);
const api = createApi(ctx);
const admin = createAdmin(ctx);

const apiServer = Bun.serve({
  hostname: cfg.host,
  port: cfg.port,
  fetch: api.fetch,
  maxRequestBodySize: 16 * 1024 * 1024,
  idleTimeout: 120,
});

const adminServer = Bun.serve({
  hostname: "127.0.0.1",
  port: cfg.adminPort,
  fetch: admin.fetch,
  idleTimeout: 255,
});

log.info("relay listening", {
  api: `http://${cfg.host}:${apiServer.port}`,
  admin: `http://127.0.0.1:${adminServer.port}`,
  signalCli: cfg.signalUrl,
  push: ctx.apns.enabled,
  pushPreview: cfg.pushPreview,
});

ctx.signal.startEvents((ev) => ctx.ingestor.handle(ev));
const jobs = new Jobs(ctx);
jobs.start();

// Find the linked account; keep trying until signal-cli is up.
(async () => {
  for (let attempt = 0; ; attempt++) {
    const account = await ctx.resolveAccount();
    if (account) {
      log.info("using signal account", { account: mask(account) });
      return;
    }
    if (attempt === 0) log.info(`no linked Signal account yet — open http://127.0.0.1:${cfg.adminPort}/link`);
    await Bun.sleep(attempt < 10 ? 3000 : 30000);
    if (ctx.signal.account) return; // linked through the admin page meanwhile
  }
})().catch((e) => log.error("account resolution failed", { err: errMsg(e) }));

let shuttingDown = false;
async function shutdown(sig: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info("shutting down", { sig });
  jobs.stop();
  apiServer.stop();
  adminServer.stop();
  await ctx.close();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
