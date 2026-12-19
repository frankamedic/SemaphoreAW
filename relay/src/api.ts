import { timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import type { Context } from "./context.ts";
import { errMsg, log } from "./log.ts";
import { fileResponse } from "./media.ts";
import { HttpError } from "./outbox.ts";

const MAX_FAILS = 10;
const LOCKOUT_MS = 15 * 60 * 1000;

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) {
    timingSafeEqual(bb, bb); // keep timing roughly constant
    return false;
  }
  return timingSafeEqual(ab, bb);
}

class RateWindow {
  private hits: number[] = [];
  constructor(private max: number, private windowMs: number) {}
  allow(): boolean {
    const now = Date.now();
    this.hits = this.hits.filter((t) => now - t < this.windowMs);
    if (this.hits.length >= this.max) return false;
    this.hits.push(now);
    return true;
  }
}

/** The watch-facing REST API. Mounted on 127.0.0.1:RELAY_PORT, reached through the tunnel. */
export function createApi(ctx: Context) {
  const { cfg, store, outbox, media, signal, apns } = ctx;
  const app = new Hono();
  const failures = new Map<string, { count: number; lockedUntil: number }>();
  const sendLimiter = new RateWindow(60, 60_000);

  app.onError((err, c) => {
    if (err instanceof HttpError) return c.json({ error: err.message }, err.status as 400);
    log.error("api error", { path: c.req.path, err: errMsg(err) });
    return c.json({ error: "Internal error" }, 500);
  });

  app.notFound((c) => c.json({ error: "Not found" }, 404));

  app.use("*", async (c, next) => {
    const started = Date.now();
    await next();
    log.debug("http", { method: c.req.method, path: c.req.routePath, status: c.res.status, ms: Date.now() - started });
  });

  // Auth: bearer token + per-IP lockout. The tunnel sets CF-Connecting-IP; locally everything is loopback.
  app.use("/v1/*", async (c, next) => {
    const ip = c.req.header("cf-connecting-ip") ?? c.req.header("x-forwarded-for")?.split(",")[0].trim() ?? "local";
    const now = Date.now();
    const f = failures.get(ip);
    if (f && f.lockedUntil > now) return c.json({ error: "Too many bad tokens. Locked for 15 minutes." }, 429);
    const auth = c.req.header("authorization") ?? "";
    const token = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
    if (!token || !safeEqual(token, cfg.bearerToken)) {
      const next = { count: (f?.count ?? 0) + 1, lockedUntil: 0 };
      if (next.count >= MAX_FAILS) {
        next.lockedUntil = now + LOCKOUT_MS;
        next.count = 0;
        log.warn("auth lockout", { ip: ip === "local" ? ip : "remote" });
      }
      failures.set(ip, next);
      return c.json({ error: "Unauthorized" }, 401);
    }
    failures.delete(ip);
    await next();
  });

  app.get("/v1/health", (c) =>
    c.json({
      ok: true,
      version: cfg.version,
      signal: {
        connected: signal.state.connected,
        linked: !!signal.account,
        lastEventAt: signal.state.lastEventAt,
        since: signal.state.since,
      },
      push: { configured: apns.enabled, devices: store.devices().length },
    }),
  );

  app.get("/v1/sync", (c) => {
    const cursor = Number(c.req.query("cursor") ?? 0) || 0;
    const limit = Number(c.req.query("limit") ?? 300) || 300;
    return c.json(store.sync(cursor, limit));
  });

  app.get("/v1/conversations", (c) => c.json({ conversations: store.listConversations() }));

  app.post("/v1/conversations", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const conv = await outbox.createConversation({ recipient: body.recipient ?? null, groupId: body.groupId ?? null });
    return c.json({ conversation: store.conversationDTO(store.getConv(conv.id)!) }, 201);
  });

  app.get("/v1/conversations/:id/messages", (c) => {
    const id = c.req.param("id");
    if (!store.getConv(id)) throw new HttpError(404, "Conversation not found");
    const before = c.req.query("before");
    const limit = Number(c.req.query("limit") ?? 50) || 50;
    return c.json(store.messagesPage(id, before ? Number(before) : null, limit));
  });

  app.post("/v1/conversations/:id/messages", async (c) => {
    if (!sendLimiter.allow()) throw new HttpError(429, "Slow down — too many sends this minute");
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body.text !== "string") throw new HttpError(400, "Body must be {text, quoteId?, clientId?}");
    const msg = await outbox.sendText(c.req.param("id"), body.text, body.quoteId ?? null, body.clientId ?? null);
    return c.json({ message: msg }, 201);
  });

  app.post("/v1/conversations/:id/messages/:msgId/reaction", async (c) => {
    if (!sendLimiter.allow()) throw new HttpError(429, "Slow down — too many sends this minute");
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body.emoji !== "string") throw new HttpError(400, "Body must be {emoji, remove?}");
    const msg = await outbox.sendReaction(c.req.param("id"), c.req.param("msgId"), body.emoji, body.remove === true);
    return c.json({ message: msg });
  });

  app.post("/v1/conversations/:id/voice", async (c) => {
    if (!sendLimiter.allow()) throw new HttpError(429, "Slow down — too many sends this minute");
    const len = Number(c.req.header("content-length") ?? 0);
    if (len > 10 * 1024 * 1024) throw new HttpError(413, "Voice message too large");
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    const duration = Number(c.req.header("x-duration-ms") ?? "") || null;
    const msg = await outbox.sendVoice(c.req.param("id"), bytes, c.req.header("content-type") ?? "audio/mp4", duration, c.req.header("x-client-id") ?? null);
    return c.json({ message: msg }, 201);
  });

  app.post("/v1/conversations/:id/read", (c) => {
    const { marked, readThroughTs } = outbox.markRead(c.req.param("id"));
    return c.json({ ok: true, marked, readThroughTs });
  });

  app.post("/v1/conversations/:id/mute", async (c) => {
    const id = c.req.param("id");
    if (!store.getConv(id)) throw new HttpError(404, "Conversation not found");
    const body = await c.req.json().catch(() => ({}));
    store.setMuted(id, !!body.muted);
    return c.json({ conversation: store.conversationDTO(store.getConv(id)!) });
  });

  app.get("/v1/contacts", (c) => c.json(store.searchContacts((c.req.query("q") ?? "").trim())));

  app.get("/v1/attachments/:id", async (c) => {
    const att = store.getAttachment(c.req.param("id"));
    if (!att) throw new HttpError(404, "Attachment not found");
    const msg = store.getMessage(att.msg_id);
    if (!msg || msg.deleted) throw new HttpError(404, "Attachment not found");
    const thumb = Number(c.req.query("thumb") ?? 0);
    const mime = (att.mime ?? "").toLowerCase();
    let file: { path: string; mime: string } | null;
    if (thumb > 0 && mime.startsWith("image/")) file = await media.thumbnail(att, thumb);
    else if (mime.startsWith("audio/")) file = await media.playableAudio(att);
    else {
      const p = await media.ensureLocal(att);
      file = p ? { path: p, mime: att.mime ?? "application/octet-stream" } : null;
    }
    if (!file) throw new HttpError(502, "Couldn't fetch the attachment from signal-cli");
    return fileResponse(file.path, file.mime, c.req.header("range"));
  });

  app.post("/v1/devices", async (c) => {
    const body = await c.req.json().catch(() => null);
    const token = typeof body?.token === "string" ? body.token.trim() : "";
    const env = body?.env === "production" ? "production" : "sandbox";
    if (!/^[0-9a-fA-F]{32,200}$/.test(token)) throw new HttpError(400, "token must be the hex APNs device token");
    store.upsertDevice(token.toLowerCase(), env);
    log.info("device registered", { env });
    return c.json({ ok: true, pushConfigured: apns.enabled });
  });

  app.delete("/v1/devices/:token", (c) => {
    store.removeDevice(c.req.param("token").toLowerCase());
    return c.json({ ok: true });
  });

  return app;
}
