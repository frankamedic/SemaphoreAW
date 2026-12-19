import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { Config } from "./config.ts";
import { errMsg, log } from "./log.ts";
import { type SendParams, type SignalCli, SignalRpcError } from "./signal.ts";
import { type ConvRow, isUuid, type MessageDTO, type Store } from "./store.ts";

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export function normalizePhone(input: string, defaultCountry = "1"): string | null {
  const trimmed = input.trim();
  const digits = trimmed.replace(/[^0-9]/g, "");
  if (!digits) return null;
  if (trimmed.startsWith("+")) return digits.length >= 7 ? `+${digits}` : null;
  if (trimmed.startsWith("00")) return `+${digits.slice(2)}`;
  if (defaultCountry === "1" && digits.length === 10) return `+1${digits}`;
  if (defaultCountry === "1" && digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return digits.length >= 7 ? `+${digits}` : null;
}

function friendlySignalError(e: unknown): string {
  if (e instanceof SignalRpcError) {
    if (/untrusted/i.test(e.message)) return "Safety number changed for this contact. Verify it on your phone, then retry.";
    if (/rate/i.test(e.message)) return "Signal rate-limited this send. Try again in a minute.";
    if (/not a member|GroupNotFound/i.test(e.message)) return "You're not a member of this group anymore.";
    if (/unregistered/i.test(e.message)) return "This person isn't on Signal anymore.";
    return e.message;
  }
  if (e instanceof Error && e.name === "TimeoutError") return "Signal took too long to answer. The message may still go out; check your phone.";
  return "Couldn't reach signal-cli on the Mac.";
}

function reactionRejected(results: { type?: string }[]): string {
  const types = results.map((r) => r.type ?? "");
  if (types.includes("IDENTITY_FAILURE")) return "Failed to send message due to untrusted identities";
  if (types.includes("RATE_LIMIT_FAILURE")) return "Failed to send message due to rate limiting";
  if (types.includes("UNREGISTERED_FAILURE")) return "This person isn't on Signal anymore.";
  if (types.includes("NETWORK_FAILURE")) return "Network failure sending the reaction";
  return "Signal didn't accept the reaction.";
}

/** One grapheme cluster. Signal reactions are a single emoji; `❤️` counts as one. */
function singleEmoji(input: string): string {
  const emoji = input.trim();
  if (!emoji) throw new HttpError(400, "emoji is required");
  const graphemes =
    typeof Intl !== "undefined" && "Segmenter" in Intl
      ? [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(emoji)]
      : [...emoji];
  if (graphemes.length !== 1) throw new HttpError(400, "emoji must be a single emoji");
  return emoji;
}

/** Everything the watch can make happen on Signal: send text/voice, reactions, read receipts, new chats. */
export class Outbox {
  private inflight = new Map<string, Promise<MessageDTO>>();

  constructor(private cfg: Config, private store: Store, private signal: SignalCli) {}

  private target(conv: ConvRow): Pick<SendParams, "recipient" | "groupId" | "noteToSelf"> {
    if (conv.type === "group") return { groupId: conv.group_id! };
    if (this.store.isSelf(conv.peer_uuid, conv.peer_number)) return { noteToSelf: true };
    const r = conv.peer_uuid ?? conv.peer_number;
    if (!r) throw new HttpError(500, "Conversation has no recipient");
    return { recipient: r };
  }

  private quoteParams(quoteId: string | null | undefined): Pick<SendParams, "quoteTimestamp" | "quoteAuthor" | "quoteMessage"> {
    if (!quoteId) return {};
    const q = this.store.getMessage(quoteId);
    if (!q) return {};
    const author = q.author === "self" ? (this.store.selfUuid ?? this.store.selfNumber) : q.author;
    if (!author) return {};
    return { quoteTimestamp: q.ts, quoteAuthor: author, quoteMessage: q.body || undefined };
  }

  private once(clientId: string | null | undefined, fn: () => Promise<MessageDTO>): Promise<MessageDTO> {
    if (!clientId) return fn();
    const existing = this.store.getMessageByClientId(clientId);
    if (existing) return Promise.resolve(this.store.messageDTOs([existing])[0]);
    const pending = this.inflight.get(clientId);
    if (pending) return pending;
    const p = fn().finally(() => this.inflight.delete(clientId));
    this.inflight.set(clientId, p);
    return p;
  }

  private conv(convId: string): ConvRow {
    const conv = this.store.getConv(convId);
    if (!conv) throw new HttpError(404, "Conversation not found");
    return conv;
  }

  sendText(convId: string, text: string, quoteId: string | null, clientId: string | null): Promise<MessageDTO> {
    const body = text.trim();
    if (!body) return Promise.reject(new HttpError(400, "Message is empty"));
    if (body.length > 4000) return Promise.reject(new HttpError(400, "Message is too long"));
    const conv = this.conv(convId);
    return this.once(clientId, async () => {
      let res: { timestamp: number };
      try {
        res = await this.signal.send({ ...this.target(conv), message: body, ...this.quoteParams(quoteId) });
      } catch (e) {
        log.warn("send failed", { conv: conv.id, err: errMsg(e) });
        throw new HttpError(502, friendlySignalError(e));
      }
      const q = quoteId ? this.store.getMessage(quoteId) : null;
      const id = this.store.messageId("self", res.timestamp);
      this.store.insertMessage({
        id,
        convId: conv.id,
        ts: res.timestamp,
        author: "self",
        authorName: null,
        outgoing: true,
        body,
        quote: q ? { ts: q.ts, author: q.author, text: q.body } : null,
        status: "sent",
        expiresIn: null,
        expiresAt: null,
        clientId,
        attachments: [],
      });
      return this.store.messageDTOs([this.store.getMessage(id)!])[0];
    });
  }

  sendVoice(convId: string, bytes: Uint8Array, mime: string, durationMs: number | null, clientId: string | null): Promise<MessageDTO> {
    if (!bytes.length) return Promise.reject(new HttpError(400, "Empty audio"));
    if (bytes.length > 10 * 1024 * 1024) return Promise.reject(new HttpError(413, "Voice message too large"));
    const m = (mime || "audio/mp4").split(";")[0].trim().toLowerCase();
    if (!m.startsWith("audio/")) return Promise.reject(new HttpError(415, "Expected audio/* body"));
    const conv = this.conv(convId);
    return this.once(clientId, async () => {
      const attId = `out-${randomUUID()}.m4a`;
      const path = resolve(this.cfg.dataDir, "outgoing", attId);
      await Bun.write(path, bytes);
      const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+$/, "").replace("T", "-");
      // Signal-iOS sends voice notes as AAC in an MPEG-4 container (UTType.mpeg4Audio → audio/mp4).
      const dataUri = `data:${m === "audio/x-m4a" ? "audio/mp4" : m};filename=signal-${stamp}.m4a;base64,${Buffer.from(bytes).toString("base64")}`;
      let res: { timestamp: number };
      try {
        res = await this.signal.send({ ...this.target(conv), message: "", attachments: [dataUri], voiceNote: true });
      } catch (e) {
        log.warn("voice send failed", { conv: conv.id, err: errMsg(e) });
        throw new HttpError(502, friendlySignalError(e));
      }
      const id = this.store.messageId("self", res.timestamp);
      this.store.insertMessage({
        id,
        convId: conv.id,
        ts: res.timestamp,
        author: "self",
        authorName: null,
        outgoing: true,
        body: "",
        quote: null,
        status: "sent",
        expiresIn: null,
        expiresAt: null,
        clientId,
        attachments: [
          { id: attId, mime: "audio/mp4", filename: `signal-${stamp}.m4a`, size: bytes.length, width: null, height: null, isVoice: true, durationMs, localPath: path },
        ],
      });
      return this.store.messageDTOs([this.store.getMessage(id)!])[0];
    });
  }

  /**
   * Send or remove our reaction. signal-cli does not toggle: `remove` must be set to take one off.
   * The RPC runs first; the row is written only after it succeeds, so a failure leaves no reaction.
   */
  async sendReaction(convId: string, msgId: string, emoji: string, remove: boolean): Promise<MessageDTO> {
    const conv = this.conv(convId);
    const msg = this.store.getMessage(msgId);
    if (!msg || msg.conv_id !== conv.id) throw new HttpError(404, "Message not found");
    if (msg.deleted) throw new HttpError(400, "That message was deleted");
    const glyph = singleEmoji(emoji);
    const targetAuthor = msg.author === "self" ? (this.store.selfUuid ?? this.store.selfNumber) : msg.author;
    if (!targetAuthor || targetAuthor === "unknown") throw new HttpError(400, "Can't react to this message");
    let res: { timestamp: number; results?: { type?: string }[] };
    try {
      res = await this.signal.sendReaction({
        ...this.target(conv),
        emoji: glyph,
        targetAuthor,
        targetTimestamp: msg.ts,
        remove,
      });
      // signal-cli 0.14 throws when nothing was delivered. A 200 that still lists only
      // failures must not be stored as if the other person received the reaction.
      const results = res.results ?? [];
      if (results.length && !results.some((r) => r.type === "SUCCESS")) {
        throw new SignalRpcError(-1, reactionRejected(results));
      }
    } catch (e) {
      log.warn("reaction failed", { conv: conv.id, err: errMsg(e) });
      throw new HttpError(502, friendlySignalError(e));
    }
    this.store.setReaction(msg.id, "self", glyph, res.timestamp, remove);
    return this.store.messageDTOs([this.store.getMessage(msg.id)!])[0];
  }

  /**
   * Marks a conversation read locally, then sends read receipts (which also sync to the phone).
   * Does not send a clear push: the watch that called this removes its own notifications.
   * `readThroughTs` is the newest incoming message that was marked, so a notification
   * for anything later is left alone.
   */
  markRead(convId: string): { marked: number; readThroughTs: number | null; done: Promise<void> } {
    this.conv(convId);
    const rows = this.store.markConversationRead(convId);
    const byAuthor = new Map<string, number[]>();
    for (const r of rows) {
      if (r.author === "self" || r.author === "unknown") continue;
      const list = byAuthor.get(r.author) ?? [];
      list.push(r.ts);
      byAuthor.set(r.author, list);
    }
    const done = (async () => {
      for (const [author, ts] of byAuthor) {
        try {
          await this.signal.sendReadReceipt(author, ts);
        } catch (e) {
          log.warn("read receipt failed", { err: errMsg(e) });
        }
      }
    })();
    const readThroughTs = rows.reduce((max, r) => (r.ts > max ? r.ts : max), 0);
    return { marked: rows.length, readThroughTs: rows.length ? readThroughTs : null, done };
  }

  async createConversation(input: { recipient?: string | null; groupId?: string | null }): Promise<ConvRow> {
    if (input.groupId) {
      const gid = input.groupId;
      if (!this.store.hasGroup(gid)) throw new HttpError(404, "Unknown group");
      return this.store.ensureGroupConv(gid, this.store.groupName(gid));
    }
    const r = (input.recipient ?? "").trim();
    if (!r) throw new HttpError(400, "recipient or groupId required");
    if (isUuid(r)) return this.store.ensureDirectConv(r, this.store.contactNumberForUuid(r), null);
    const num = normalizePhone(r);
    if (!num) throw new HttpError(400, "That doesn't look like a phone number");
    const uuid = this.store.contactUuidForNumber(num) ?? (await this.signal.lookupUuid(num));
    if (!uuid) throw new HttpError(404, "That number isn't on Signal");
    return this.store.ensureDirectConv(uuid, num, null);
  }
}
