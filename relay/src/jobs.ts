import type { Context } from "./context.ts";
import { getMeta, setMeta } from "./db.ts";
import { errMsg, log } from "./log.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** Background maintenance: disappearing messages, retention, directory refresh, alerts. */
export class Jobs {
  private timers: ReturnType<typeof setInterval>[] = [];
  private disconnectAlerted = false;

  constructor(private ctx: Context) {}

  start() {
    this.every(MIN, () => this.expireDisappearing());
    this.every(HOUR, () => this.retention());
    this.every(6 * HOUR, () => this.ctx.directory.refresh());
    this.every(MIN, () => this.connectionAlerts());
    this.every(5 * MIN, () => this.deadManPing());
    this.every(DAY, () => this.cliAgeCheck());
    // first run shortly after boot
    setTimeout(() => {
      void this.retention();
      void this.ctx.directory.refresh();
      void this.deadManPing();
      void this.cliAgeCheck();
    }, 5000);
  }

  stop() {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  private every(ms: number, fn: () => unknown) {
    this.timers.push(
      setInterval(async () => {
        try {
          await fn();
        } catch (e) {
          log.warn("job failed", { err: errMsg(e) });
        }
      }, ms),
    );
  }

  expireDisappearing() {
    const ids = this.ctx.store.expiredMessageIds(Date.now());
    if (!ids.length) return;
    const files = this.ctx.store.deleteMessages(ids);
    this.ctx.media.removeFiles(files);
    log.info("expired disappearing messages", { count: ids.length });
  }

  retention() {
    const { store, media, cfg } = this.ctx;
    const cutoff = Date.now() - cfg.retentionDays * DAY;
    let total = 0;
    for (;;) {
      const ids = store.oldMessageIds(cutoff, 500);
      if (!ids.length) break;
      media.removeFiles(store.deleteMessages(ids));
      total += ids.length;
    }
    const attCutoff = Date.now() - cfg.attachmentRetentionDays * DAY;
    const stale = store.staleAttachmentFiles(attCutoff);
    for (const a of stale) {
      // Outgoing voice notes only exist here; keep them as long as their message exists.
      if (a.id.startsWith("out-")) continue;
      media.removeFiles([a.local_path]);
      media.removeDerived(a.id);
      store.setAttachmentLocalPath(a.id, null);
    }
    store.trimTombstones();
    if (total || stale.length) log.info("retention pass", { messages: total, cachedFiles: stale.length });
  }

  async connectionAlerts() {
    const { signal, apns, cfg } = this.ctx;
    if (!signal.account) return;
    const down = !signal.state.connected;
    const forMs = Date.now() - signal.state.since;
    if (down && !this.disconnectAlerted && forMs > cfg.disconnectAlertMinutes * MIN) {
      this.disconnectAlerted = true;
      log.warn("signal disconnected too long; alerting", { minutes: Math.round(forMs / MIN) });
      await apns.notify({ title: "Semaphore", body: `Signal disconnected for ${Math.round(forMs / MIN)} min. Check the Mac.`, category: "SYSTEM", data: { kind: "system" } }, { collapseId: "semaphore-disconnected" });
    } else if (!down && this.disconnectAlerted) {
      this.disconnectAlerted = false;
      await apns.notify({ title: "Semaphore", body: "Signal reconnected.", sound: false, category: "SYSTEM", data: { kind: "system" } }, { collapseId: "semaphore-disconnected" });
    }
  }

  async deadManPing() {
    const { cfg, signal } = this.ctx;
    if (!cfg.healthcheckUrl) return;
    const healthy = !!signal.account && (signal.state.connected || Date.now() - signal.state.since < cfg.disconnectAlertMinutes * MIN);
    const url = healthy ? cfg.healthcheckUrl : `${cfg.healthcheckUrl.replace(/\/$/, "")}/fail`;
    try {
      await fetch(url, { method: "GET", signal: AbortSignal.timeout(10_000) });
    } catch (e) {
      log.warn("dead-man ping failed", { err: errMsg(e) });
    }
  }

  async cliAgeCheck() {
    const { db, signal, apns } = this.ctx;
    const v = await signal.version();
    if (!v) return;
    const known = getMeta(db, "cli_version");
    if (known !== v) {
      setMeta(db, "cli_version", v);
      setMeta(db, "cli_version_since", String(Date.now()));
      if (known) log.info("signal-cli updated", { from: known, to: v });
      return;
    }
    const since = Number(getMeta(db, "cli_version_since") ?? Date.now());
    const lastAlert = Number(getMeta(db, "cli_age_alert_at") ?? 0);
    if (Date.now() - since > 60 * DAY && Date.now() - lastAlert > 7 * DAY) {
      setMeta(db, "cli_age_alert_at", String(Date.now()));
      log.warn("signal-cli has not updated in 60 days", { version: v });
      await apns.notify({ title: "Semaphore", body: `signal-cli ${v} hasn't updated in 60+ days. Run scripts/update.sh before Signal breaks it.`, category: "SYSTEM", data: { kind: "system" } }, { collapseId: "semaphore-cli-age" });
    }
  }
}
