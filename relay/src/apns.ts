import http2 from "node:http2";
import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import type { ApnsConfig } from "./config.ts";
import { errMsg, log } from "./log.ts";

export type PushPayload = {
  title: string;
  body: string;
  threadId?: string;
  category?: string;
  sound?: boolean;
  /** Signal timestamp of the event this alert is about. The watch uses it to avoid clearing a newer notification. */
  msgTs?: number;
  data?: Record<string, string>;
};

export type ClearNotifications = {
  convId: string;
  /** Messages at or before this Signal timestamp were read. Newer alerts must stay. */
  readThroughTs: number;
};

export type PushResult = { ok: boolean; status: number; reason?: string };

export interface Notifier {
  readonly enabled: boolean;
  notify(p: PushPayload, opts?: { collapseId?: string }): Promise<void>;
  /**
   * Ask the watch to remove delivered notifications for one conversation.
   * Background pushes are best-effort on watchOS (throttled, skipped in Low Power
   * Mode, off-wrist, or after a force-quit). The watch also reconciles on sync.
   */
  clearNotifications(p: ClearNotifications): Promise<void>;
}

const HOSTS = {
  production: "https://api.push.apple.com",
  sandbox: "https://api.sandbox.push.apple.com",
} as const;

type Device = { token: string; env: "sandbox" | "production" };

/** APNs provider using token (.p8) auth over HTTP/2. */
export class Apns implements Notifier {
  private key: crypto.KeyObject | null = null;
  private lastKeyAttempt = 0;
  private keyErrorLogged = false;
  private jwt: { token: string; at: number } | null = null;
  private sessions = new Map<string, http2.ClientHttp2Session>();

  constructor(
    private cfg: ApnsConfig | null,
    private devices: () => Device[],
    private removeDevice: (token: string) => void,
    private setDeviceEnv: (token: string, env: Device["env"]) => void = () => {},
    private hostOverride: string | null = process.env.APNS_HOST_OVERRIDE ?? null,
  ) {
    this.loadKey(true);
  }

  /** Loads the .p8 lazily so dropping the key into secrets/ later works without a restart. */
  private loadKey(force = false): boolean {
    if (this.key) return true;
    if (!this.cfg) return false;
    if (!force && Date.now() - this.lastKeyAttempt < 30_000) return false;
    this.lastKeyAttempt = Date.now();
    try {
      this.key = crypto.createPrivateKey(readFileSync(this.cfg.keyPath));
      log.info("APNs key loaded", { keyId: this.cfg.keyId });
      return true;
    } catch (e) {
      if (!this.keyErrorLogged) {
        log.error("APNs key not loaded yet; push disabled until it is", { path: this.cfg.keyPath, err: errMsg(e) });
        this.keyErrorLogged = true;
      }
      return false;
    }
  }

  get enabled(): boolean {
    return this.loadKey();
  }

  private token(): string {
    const now = Math.floor(Date.now() / 1000);
    // Apple rejects tokens refreshed more than once per 20 minutes and older than 60 minutes.
    if (this.jwt && now - this.jwt.at < 50 * 60) return this.jwt.token;
    const header = Buffer.from(JSON.stringify({ alg: "ES256", kid: this.cfg!.keyId })).toString("base64url");
    const claims = Buffer.from(JSON.stringify({ iss: this.cfg!.teamId, iat: now })).toString("base64url");
    const sig = crypto.sign("sha256", Buffer.from(`${header}.${claims}`), { key: this.key!, dsaEncoding: "ieee-p1363" }).toString("base64url");
    this.jwt = { token: `${header}.${claims}.${sig}`, at: now };
    return this.jwt.token;
  }

  private session(env: Device["env"]): http2.ClientHttp2Session {
    const origin = this.hostOverride ?? HOSTS[env];
    const existing = this.sessions.get(origin);
    if (existing && !existing.closed && !existing.destroyed) return existing;
    const s = http2.connect(origin, this.hostOverride ? { rejectUnauthorized: false } : {});
    s.on("error", (e) => {
      log.warn("APNs session error", { err: errMsg(e) });
      this.sessions.delete(origin);
    });
    s.on("goaway", () => this.sessions.delete(origin));
    s.on("close", () => this.sessions.delete(origin));
    this.sessions.set(origin, s);
    return s;
  }

  buildPayload(p: PushPayload): Record<string, unknown> {
    const aps: Record<string, unknown> = {
      alert: { title: p.title, body: p.body },
    };
    if (p.sound !== false) aps.sound = "default";
    if (p.threadId) aps["thread-id"] = p.threadId;
    if (p.category) aps.category = p.category;
    const body: Record<string, unknown> = { aps, ...(p.data ?? {}) };
    if (p.msgTs != null) body.msgTs = p.msgTs;
    return body;
  }

  /**
   * Silent push. `apns-push-type: background` requires priority 5 (10 is rejected).
   * No alert, sound, or badge, so Notification Center does not gain a new banner.
   * `readThroughTs` is the race guard: a clear that arrives late must not remove
   * a message that landed after this read.
   */
  buildClearPayload(p: ClearNotifications): Record<string, unknown> {
    return {
      aps: {
        "content-available": 1,
        "thread-id": p.convId,
      },
      convId: p.convId,
      intent: "clear-notifications",
      readThroughTs: p.readThroughTs,
    };
  }

  sendTo(
    device: Device,
    payload: Record<string, unknown>,
    opts: { collapseId?: string; pushType?: "alert" | "background"; priority?: "5" | "10" } = {},
  ): Promise<PushResult> {
    return new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const done = (r: PushResult) => {
        if (timer) clearTimeout(timer);
        if (!settled) {
          settled = true;
          resolve(r);
        }
      };
      try {
        const session = this.session(device.env);
        const headers: http2.OutgoingHttpHeaders = {
          ":method": "POST",
          ":path": `/3/device/${device.token}`,
          authorization: `bearer ${this.token()}`,
          "apns-topic": this.cfg!.topic,
          "apns-push-type": opts.pushType ?? "alert",
          // Background pushes must be priority 5. Alert pushes stay at 10.
          "apns-priority": opts.priority ?? (opts.pushType === "background" ? "5" : "10"),
          "apns-expiration": String(Math.floor(Date.now() / 1000) + 24 * 3600),
          "content-type": "application/json",
        };
        if (opts.collapseId) headers["apns-collapse-id"] = crypto.createHash("sha1").update(opts.collapseId).digest("hex");
        const req = session.request(headers);
        let status = 0;
        let body = "";
        // A plain timer instead of req.setTimeout(): Bun attaches those listeners to the shared session and never removes them.
        timer = setTimeout(() => {
          try {
            req.close(http2.constants.NGHTTP2_CANCEL);
          } catch {}
          done({ ok: false, status: 0, reason: "timeout" });
        }, 15000);
        req.on("response", (h) => {
          status = Number(h[":status"] ?? 0);
        });
        req.setEncoding("utf8");
        req.on("data", (d: string) => (body += d));
        req.on("end", () => {
          let reason: string | undefined;
          if (body) {
            try {
              reason = JSON.parse(body).reason;
            } catch {
              reason = body.slice(0, 100);
            }
          }
          done({ ok: status === 200, status, reason });
        });
        req.on("error", (e) => done({ ok: false, status: 0, reason: errMsg(e) }));
        req.end(JSON.stringify(payload));
      } catch (e) {
        done({ ok: false, status: 0, reason: errMsg(e) });
      }
    });
  }

  async notify(p: PushPayload, opts: { collapseId?: string } = {}): Promise<void> {
    await this.fanout(this.buildPayload(p), { collapseId: opts.collapseId, pushType: "alert", priority: "10" });
  }

  async clearNotifications(p: ClearNotifications): Promise<void> {
    if (!p.convId || !Number.isFinite(p.readThroughTs)) return;
    // One collapse id per conversation so a burst of read syncs wakes the watch once.
    // The watch drops a clear only for notifications at or before readThroughTs, so a
    // stale clear cannot remove an alert for a message that arrived later.
    await this.fanout(this.buildClearPayload(p), {
      collapseId: `clear:${p.convId}`,
      pushType: "background",
      priority: "5",
    });
  }

  private async fanout(
    payload: Record<string, unknown>,
    opts: { collapseId?: string; pushType?: "alert" | "background"; priority?: "5" | "10" },
  ): Promise<void> {
    if (!this.enabled) return;
    for (const d of this.devices()) {
      const r = await this.sendTo(d, payload, opts);
      if (r.ok) continue;
      if (r.status === 400 && r.reason === "BadDeviceToken") {
        // Debug (Xcode) builds use the sandbox gateway, TestFlight/App Store builds use production.
        // If the watch guessed wrong, try the other gateway once and remember the answer.
        const other: Device["env"] = d.env === "sandbox" ? "production" : "sandbox";
        const retry = await this.sendTo({ token: d.token, env: other }, payload, opts);
        if (retry.ok) {
          log.info("device token belongs to the other APNs environment; updated", { from: d.env, to: other });
          this.setDeviceEnv(d.token, other);
          continue;
        }
      }
      log.warn("APNs push failed", { status: r.status, reason: r.reason, env: d.env });
      if (r.status === 410 || (r.status === 400 && (r.reason === "BadDeviceToken" || r.reason === "DeviceTokenNotForTopic"))) {
        log.info("removing invalid device token", { env: d.env });
        this.removeDevice(d.token);
      }
    }
  }

  close() {
    for (const s of this.sessions.values()) s.close();
    this.sessions.clear();
  }
}
