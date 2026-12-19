import { errMsg, log } from "./log.ts";
import { parseSse } from "./sse.ts";

export class SignalRpcError extends Error {
  constructor(public code: number, message: string, public data?: unknown) {
    super(message);
    this.name = "SignalRpcError";
  }
}

export type SendResult = {
  recipientAddress?: { uuid?: string | null; number?: string | null };
  type: string;
};

export type SendParams = {
  recipient?: string;
  groupId?: string;
  noteToSelf?: boolean;
  message?: string;
  attachments?: string[];
  voiceNote?: boolean;
  quoteTimestamp?: number;
  quoteAuthor?: string;
  quoteMessage?: string;
};

export type SignalContact = {
  number: string | null;
  uuid: string | null;
  username: string | null;
  name: string | null;
  givenName: string | null;
  familyName: string | null;
  nickName: string | null;
  isBlocked: boolean;
  isHidden: boolean;
  profile: { givenName: string | null; familyName: string | null } | null;
};

export type SignalGroup = {
  id: string;
  name: string | null;
  isMember: boolean;
  isBlocked: boolean;
  members: unknown[];
};

export type ReceiveEvent = {
  account?: string;
  envelope?: any;
  exception?: { message?: string; type?: string };
};

type ConnState = { connected: boolean; since: number; lastEventAt: number | null };

/** Client for `signal-cli daemon --http` (JSON-RPC at /api/v1/rpc, SSE at /api/v1/events). */
export class SignalCli {
  account: string | null = null;
  state: ConnState = { connected: false, since: Date.now(), lastEventAt: null };
  lastEventId: string | null = null;
  private stopped = false;
  private abort: AbortController | null = null;
  private loop: Promise<void> | null = null;
  private idCounter = 0;

  constructor(
    private baseUrl: string,
    private opts: { idleTimeoutMs?: number; onStateChange?: (s: ConnState) => void; onEventId?: (id: string) => void } = {},
  ) {}

  async rpc<T = any>(method: string, params?: Record<string, unknown>, timeoutMs = 30000): Promise<T> {
    const body: Record<string, unknown> = { jsonrpc: "2.0", method, id: `${Date.now()}-${++this.idCounter}` };
    const p: Record<string, unknown> = { ...(params ?? {}) };
    if (this.account && !("account" in p) && !["listAccounts", "startLink", "finishLink", "version"].includes(method)) p.account = this.account;
    if (Object.keys(p).length) body.params = p;
    const res = await fetch(`${this.baseUrl}/api/v1/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 201) return undefined as T;
    if (!res.ok) throw new SignalRpcError(-1, `signal-cli HTTP ${res.status}`);
    const json = (await res.json()) as { result?: T; error?: { code: number; message: string; data?: unknown } };
    if (json.error) throw new SignalRpcError(json.error.code, json.error.message, json.error.data);
    return json.result as T;
  }

  async check(): Promise<boolean> {
    try {
      const res = await fetch(`${this.baseUrl}/api/v1/check`, { signal: AbortSignal.timeout(3000) });
      return res.ok;
    } catch {
      return false;
    }
  }

  async version(): Promise<string | null> {
    try {
      const r = await this.rpc<{ version: string }>("version");
      return r?.version ?? null;
    } catch {
      return null;
    }
  }

  listAccounts() {
    return this.rpc<{ number: string | null; aci: string | null }[]>("listAccounts");
  }

  send(params: SendParams) {
    return this.rpc<{ timestamp: number; results: SendResult[] }>("send", params as Record<string, unknown>, 120000);
  }

  /**
   * signal-cli 0.14 `sendReaction`. Param names are the CLI flags in camelCase
   * (`--target-author` → `targetAuthor`), same rule as `send` / `sendReceipt`.
   * `remove` is explicit: sending the same emoji again does not remove it.
   */
  sendReaction(params: {
    recipient?: string;
    groupId?: string;
    noteToSelf?: boolean;
    emoji: string;
    targetAuthor: string;
    targetTimestamp: number;
    remove?: boolean;
  }) {
    const body: Record<string, unknown> = {
      emoji: params.emoji,
      targetAuthor: params.targetAuthor,
      targetTimestamp: params.targetTimestamp,
    };
    if (params.recipient) body.recipient = params.recipient;
    if (params.groupId) body.groupId = params.groupId;
    if (params.noteToSelf) body.noteToSelf = true;
    if (params.remove) body.remove = true;
    return this.rpc<{ timestamp: number; results: SendResult[] }>("sendReaction", body, 120000);
  }

  sendReadReceipt(recipient: string, timestamps: number[]) {
    return this.rpc("sendReceipt", { recipient, targetTimestamp: timestamps, type: "read" });
  }

  listContacts() {
    return this.rpc<SignalContact[]>("listContacts", {}, 60000);
  }

  listGroups() {
    return this.rpc<SignalGroup[]>("listGroups", {}, 60000);
  }

  async getAttachment(id: string, ctx: { recipient?: string; groupId?: string }): Promise<Uint8Array> {
    const r = await this.rpc<{ data: string }>("getAttachment", { id, ...ctx }, 120000);
    return Uint8Array.from(Buffer.from(r.data, "base64"));
  }

  async lookupUuid(number: string): Promise<string | null> {
    try {
      const r = await this.rpc<{ recipient: string; number?: string; uuid: string | null; isRegistered: boolean }[]>("getUserStatus", { recipient: [number] });
      const hit = r?.find((x) => x.isRegistered && x.uuid);
      return hit?.uuid ?? null;
    } catch (e) {
      log.warn("getUserStatus failed", { err: errMsg(e) });
      return null;
    }
  }

  startLink() {
    return this.rpc<{ deviceLinkUri: string }>("startLink", undefined, 30000);
  }

  finishLink(deviceLinkUri: string, deviceName: string) {
    return this.rpc<{ number: string | null; aci: string | null }>("finishLink", { deviceLinkUri, deviceName }, 10 * 60 * 1000);
  }

  // ---------- event stream ----------

  startEvents(handler: (ev: ReceiveEvent) => Promise<void> | void) {
    this.stopped = false;
    this.loop = this.runEvents(handler);
  }

  async stopEvents() {
    this.stopped = true;
    this.abort?.abort();
    await this.loop?.catch(() => {});
  }

  /** Force the stream to reconnect (e.g. after linking a new account). */
  reconnect() {
    this.abort?.abort();
  }

  private setConnected(connected: boolean) {
    if (this.state.connected === connected) return;
    this.state = { ...this.state, connected, since: Date.now() };
    this.opts.onStateChange?.(this.state);
  }

  private async runEvents(handler: (ev: ReceiveEvent) => Promise<void> | void) {
    let backoff = 1000;
    const idleTimeout = this.opts.idleTimeoutMs ?? 45000;
    while (!this.stopped) {
      if (!this.account) {
        this.setConnected(false);
        await Bun.sleep(2000);
        continue;
      }
      const ctrl = new AbortController();
      this.abort = ctrl;
      let idleTimer: ReturnType<typeof setTimeout> | null = null;
      const bump = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => ctrl.abort(new Error("idle timeout")), idleTimeout);
      };
      try {
        const headers: Record<string, string> = { Accept: "text/event-stream" };
        if (this.lastEventId) headers["Last-Event-ID"] = this.lastEventId;
        bump();
        const res = await fetch(`${this.baseUrl}/api/v1/events?account=${encodeURIComponent(this.account)}`, {
          headers,
          signal: ctrl.signal,
          // Bun-specific: disable the default fetch timeout for this long-lived stream.
          timeout: false,
        } as RequestInit);
        if (!res.ok || !res.body) throw new Error(`events HTTP ${res.status}`);
        this.setConnected(true);
        log.info("signal event stream connected", { account: mask(this.account), resumeFrom: this.lastEventId ? "last-event-id" : "live" });
        backoff = 1000;
        for await (const ev of parseSse(res.body, bump)) {
          if (ev.id) {
            this.lastEventId = ev.id;
            this.opts.onEventId?.(ev.id);
          }
          if (ev.event !== "receive") continue;
          this.state.lastEventAt = Date.now();
          let parsed: ReceiveEvent;
          try {
            parsed = JSON.parse(ev.data);
          } catch {
            log.warn("unparseable signal event");
            continue;
          }
          try {
            await handler(parsed);
          } catch (e) {
            log.error("event handler failed", { err: errMsg(e) });
          }
        }
        throw new Error("event stream ended");
      } catch (e) {
        if (idleTimer) clearTimeout(idleTimer);
        this.setConnected(false);
        if (this.stopped) break;
        log.warn("signal event stream down", { err: errMsg(e), retryInMs: backoff });
        await Bun.sleep(backoff);
        backoff = Math.min(backoff * 2, 30000);
      } finally {
        if (idleTimer) clearTimeout(idleTimer);
      }
    }
    this.setConnected(false);
  }
}

export function mask(s: string | null | undefined): string {
  if (!s) return "";
  return s.length <= 4 ? "****" : `${"*".repeat(Math.max(0, s.length - 4))}${s.slice(-4)}`;
}
