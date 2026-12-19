/**
 * A stand-in for `signal-cli daemon --http` that speaks the same wire protocol:
 * JSON-RPC 2.0 at POST /api/v1/rpc, SSE at GET /api/v1/events (with Last-Event-ID replay), GET /api/v1/check.
 */
import type { Server } from "bun";

export type RpcCall = { method: string; params: Record<string, any> };

export class MockSignalCli {
  server!: Server<undefined>;
  calls: RpcCall[] = [];
  accounts: { number: string | null; aci: string | null }[] = [];
  contacts: any[] = [];
  groups: any[] = [];
  attachments = new Map<string, Uint8Array>();
  registered = new Map<string, string>(); // number -> uuid
  nextTimestamp = 1_790_000_000_000;
  failSend: { code: number; message: string } | null = null;
  /** When set, sendReaction returns this results array instead of throwing. */
  reactionResults: { type: string }[] | null = null;
  linkResolver: ((v: { number: string; aci: string }) => void) | null = null;
  lastEventIdHeaders: (string | null)[] = [];
  private events: { id: string; data: string }[] = [];
  private clients = new Set<ReadableStreamDefaultController<Uint8Array>>();
  private seq = 0;
  private prefix = `${Date.now()}-`;
  private enc = new TextEncoder();

  get url() {
    return `http://127.0.0.1:${this.server.port}`;
  }

  start() {
    this.server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      idleTimeout: 0,
      fetch: (req) => this.handle(req),
    });
    return this;
  }

  stop() {
    for (const c of this.clients) {
      try {
        c.close();
      } catch {}
    }
    this.server?.stop(true);
  }

  /** Drop every SSE connection (simulates a network blip or relay-side idle timeout). */
  dropStreams() {
    for (const c of this.clients) {
      try {
        c.close();
      } catch {}
    }
    this.clients.clear();
  }

  get streamCount() {
    return this.clients.size;
  }

  emit(envelope: any, account = this.accounts[0]?.number ?? "+15550000000") {
    const id = this.prefix + ++this.seq;
    const data = JSON.stringify({ account, envelope });
    this.events.push({ id, data });
    const chunk = this.enc.encode(`id:${id}\nevent:receive\ndata:${data}\n\n`);
    for (const c of this.clients) {
      try {
        c.enqueue(chunk);
      } catch {}
    }
  }

  callsOf(method: string) {
    return this.calls.filter((c) => c.method === method);
  }

  private async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/api/v1/check") return new Response(null, { status: 200 });
    if (url.pathname === "/api/v1/events") {
      const account = url.searchParams.get("account");
      if (account && !this.accounts.some((a) => a.number === account || a.aci === account)) return new Response(null, { status: 400 });
      const lastId = req.headers.get("last-event-id");
      this.lastEventIdHeaders.push(lastId);
      let ctrl!: ReadableStreamDefaultController<Uint8Array>;
      const stream = new ReadableStream<Uint8Array>({
        start: (c) => {
          ctrl = c;
          this.clients.add(c);
          c.enqueue(this.enc.encode(":\n"));
          if (lastId) {
            const n = lastId.startsWith(this.prefix) ? Number(lastId.slice(this.prefix.length)) : 0;
            for (const e of this.events) {
              if (Number(e.id.slice(this.prefix.length)) > n) c.enqueue(this.enc.encode(`id:${e.id}\nevent:receive\ndata:${e.data}\n\n`));
            }
          }
        },
        cancel: () => {
          this.clients.delete(ctrl);
        },
      });
      return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
    }
    if (url.pathname === "/api/v1/rpc" && req.method === "POST") {
      if (!(req.headers.get("content-type") ?? "").startsWith("application/json")) return new Response(null, { status: 415 });
      const body = (await req.json()) as { id: string; method: string; params?: Record<string, any> };
      const params = body.params ?? {};
      this.calls.push({ method: body.method, params });
      try {
        const result = await this.rpc(body.method, params);
        if (result === undefined) return new Response(null, { status: 201 });
        return Response.json({ jsonrpc: "2.0", result, id: body.id });
      } catch (e: any) {
        return Response.json({ jsonrpc: "2.0", error: { code: e.code ?? -1, message: e.message, data: null }, id: body.id });
      }
    }
    return new Response(null, { status: 404 });
  }

  private needAccount(params: Record<string, any>) {
    if (!params.account) throw Object.assign(new Error("Method requires account parameter"), { code: -32602 });
    if (!this.accounts.some((a) => a.number === params.account || a.aci === params.account)) throw Object.assign(new Error("Specified account does not exist"), { code: -32602 });
  }

  private async rpc(method: string, params: Record<string, any>): Promise<any> {
    switch (method) {
      case "listAccounts":
        return this.accounts;
      case "version":
        return { version: "0.14.9" };
      case "send": {
        this.needAccount(params);
        if (this.failSend) throw Object.assign(new Error(this.failSend.message), { code: this.failSend.code });
        const ts = ++this.nextTimestamp;
        return { timestamp: ts, results: [{ recipientAddress: { uuid: params.recipient?.[0] ?? params.recipient ?? null, number: null }, type: "SUCCESS" }] };
      }
      case "sendReceipt":
        this.needAccount(params);
        return { timestamp: ++this.nextTimestamp, results: [] };
      case "sendReaction": {
        this.needAccount(params);
        if (this.failSend) throw Object.assign(new Error(this.failSend.message), { code: this.failSend.code });
        if (!params.emoji || params.targetTimestamp == null || !params.targetAuthor) {
          throw Object.assign(new Error("emoji, targetAuthor and targetTimestamp are required"), { code: -32602 });
        }
        if (!params.recipient && !params.groupId && !params.noteToSelf) {
          throw Object.assign(new Error("recipient, groupId, or noteToSelf required"), { code: -32602 });
        }
        return { timestamp: ++this.nextTimestamp, results: this.reactionResults ?? [] };
      }
      case "listContacts":
        this.needAccount(params);
        return this.contacts;
      case "listGroups":
        this.needAccount(params);
        return this.groups;
      case "getAttachment": {
        this.needAccount(params);
        if (!params.recipient && !params.groupId) throw Object.assign(new Error("recipient or groupId required"), { code: -1 });
        const bytes = this.attachments.get(params.id);
        if (!bytes) throw Object.assign(new Error("Could not find attachment with ID: " + params.id), { code: -1 });
        return { data: Buffer.from(bytes).toString("base64") };
      }
      case "getUserStatus": {
        this.needAccount(params);
        const list: string[] = Array.isArray(params.recipient) ? params.recipient : [params.recipient];
        return list.map((n) => ({ recipient: n, number: n, uuid: this.registered.get(n) ?? null, isRegistered: this.registered.has(n) }));
      }
      case "startLink":
        return { deviceLinkUri: "sgnl://linkdevice?uuid=test-uuid&pub_key=test-key" };
      case "finishLink":
        return await new Promise((resolve) => {
          this.linkResolver = (v) => {
            this.accounts.push({ number: v.number, aci: v.aci });
            resolve(v);
          };
        });
      default:
        throw Object.assign(new Error(`Method not implemented: ${method}`), { code: -32601 });
    }
  }
}
