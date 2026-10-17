import type { Database } from "bun:sqlite";
import { Apns } from "./apns.ts";
import type { Config } from "./config.ts";
import { getMeta, openDb, setMeta } from "./db.ts";
import { Directory } from "./directory.ts";
import { Ingestor } from "./ingest.ts";
import { errMsg, log } from "./log.ts";
import { Media } from "./media.ts";
import { Outbox } from "./outbox.ts";
import { mask, SignalCli } from "./signal.ts";
import { Store } from "./store.ts";

export type LinkState = { state: "idle" | "waiting" | "linked" | "error"; uri: string | null; startedAt: number | null; error: string | null; account: string | null };

export class Linker {
  status: LinkState = { state: "idle", uri: null, startedAt: null, error: null, account: null };

  constructor(private ctx: Context) {}

  /** Starts (or reuses a fresh) device-link session; the QR stays valid for about two minutes. */
  async start(): Promise<LinkState> {
    const fresh = this.status.state === "waiting" && this.status.startedAt && Date.now() - this.status.startedAt < 90_000;
    if (fresh) return this.status;
    const { deviceLinkUri } = await this.ctx.signal.startLink();
    this.status = { state: "waiting", uri: deviceLinkUri, startedAt: Date.now(), error: null, account: null };
    const uri = deviceLinkUri;
    this.ctx.signal
      .finishLink(uri, this.ctx.cfg.linkDeviceName)
      .then(async (r) => {
        if (this.status.uri !== uri) return;
        const account = r.number ?? r.aci;
        if (!account) {
          this.status = { ...this.status, state: "error", error: "signal-cli linked but returned no account id" };
          return;
        }
        this.status = { ...this.status, state: "linked", account, error: null };
        log.info("device linked", { account: mask(account) });
        await this.ctx.setAccount(account, r.number, r.aci);
      })
      .catch((e) => {
        if (this.status.uri !== uri) return;
        this.status = { ...this.status, state: "error", error: errMsg(e) };
        log.warn("linking failed", { err: errMsg(e) });
      });
    return this.status;
  }
}

/** Wires every component together. Tests build one with an in-memory DB and a mock signal-cli. */
export class Context {
  readonly db: Database;
  readonly store: Store;
  readonly signal: SignalCli;
  readonly apns: Apns;
  readonly media: Media;
  readonly outbox: Outbox;
  readonly directory: Directory;
  readonly ingestor: Ingestor;
  readonly linker: Linker;

  constructor(public readonly cfg: Config, opts: { dbFile?: string } = {}) {
    this.db = openDb(cfg.dataDir, opts.dbFile);
    this.store = new Store(this.db);
    this.signal = new SignalCli(cfg.signalUrl, {
      onStateChange: (s) => log.info("signal connection", { connected: s.connected }),
      onEventId: (id) => setMeta(this.db, "last_event_id", id),
    });
    this.signal.lastEventId = getMeta(this.db, "last_event_id");
    this.apns = new Apns(
      cfg.apns,
      () => this.store.devices(),
      (t) => this.store.removeDevice(t),
      (t, env) => this.store.upsertDevice(t, env),
    );
    this.media = new Media(cfg, this.store, this.signal);
    this.outbox = new Outbox(cfg, this.store, this.signal);
    this.directory = new Directory(this.store, this.signal);
    this.ingestor = new Ingestor(this.store, this.apns, this.media, { pushPreview: cfg.pushPreview }, {
      onUnknownPeer: () => this.directory.soon(),
      onDirectorySync: () => this.directory.soon(5000),
    });
    this.linker = new Linker(this);
  }

  /** Picks the Signal account: SIGNAL_ACCOUNT, then the one remembered in the DB, then the only one signal-cli knows. */
  async resolveAccount(): Promise<string | null> {
    let accounts: { number: string | null; aci: string | null }[] = [];
    try {
      accounts = (await this.signal.listAccounts()) ?? [];
    } catch (e) {
      log.warn("signal-cli not reachable yet", { err: errMsg(e) });
      return null;
    }
    const wanted = this.cfg.signalAccount ?? getMeta(this.db, "account");
    const hit = (wanted && accounts.find((a) => a.number === wanted || a.aci === wanted)) || (accounts.length === 1 ? accounts[0] : null);
    if (!hit) {
      if (accounts.length > 1) log.warn("several signal-cli accounts; set SIGNAL_ACCOUNT", { count: accounts.length });
      return null;
    }
    const account = hit.number ?? hit.aci!;
    await this.setAccount(account, hit.number, hit.aci, false);
    return account;
  }

  async setAccount(account: string, number: string | null, aci: string | null, isNewLink = true) {
    const previous = getMeta(this.db, "account");
    this.signal.account = account;
    this.store.setSelf(number, aci);
    setMeta(this.db, "account", account);
    if (previous !== account) setMeta(this.db, "last_event_id", null);
    if (isNewLink) {
      this.signal.lastEventId = null;
      this.signal.reconnect();
      // The primary device pushes contacts/groups over the next minute or so.
      setTimeout(() => void this.directory.refresh(), 15_000);
      setTimeout(() => void this.directory.refresh(), 90_000);
    }
  }

  async close() {
    await this.signal.stopEvents();
    this.directory.stop();
    this.apns.close();
    this.db.close();
  }
}
