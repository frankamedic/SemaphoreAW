import type { Database } from "bun:sqlite";
import { currentSeq, getMeta, nextSeq, setMeta } from "./db.ts";

// ---------- Row types ----------

export type ConvRow = {
  id: string;
  type: "direct" | "group";
  peer_uuid: string | null;
  peer_number: string | null;
  group_id: string | null;
  title: string;
  last_ts: number;
  last_preview: string;
  unread_count: number;
  muted: number;
  seq: number;
};

export type MsgRow = {
  id: string;
  conv_id: string;
  ts: number;
  author: string;
  author_name: string | null;
  outgoing: number;
  body: string;
  quote_ts: number | null;
  quote_author: string | null;
  quote_text: string | null;
  status: MessageStatus;
  deleted: number;
  edited: number;
  expires_in: number | null;
  expires_at: number | null;
  client_id: string | null;
  seq: number;
  created_at: number;
};

export type AttRow = {
  id: string;
  msg_id: string;
  idx: number;
  mime: string | null;
  filename: string | null;
  size: number | null;
  width: number | null;
  height: number | null;
  is_voice: number;
  duration_ms: number | null;
  local_path: string | null;
  fetched_at: number | null;
};

export type MessageStatus = "received" | "read" | "sending" | "sent" | "delivered" | "viewed" | "failed";

const OUT_RANK: Record<string, number> = { failed: 0, sending: 1, sent: 2, delivered: 3, read: 4, viewed: 5 };

// ---------- DTO types (the watch API contract) ----------

export type ConversationDTO = {
  id: string;
  type: "direct" | "group";
  title: string;
  lastTs: number;
  lastPreview: string;
  unreadCount: number;
  muted: boolean;
  seq: number;
};

export type AttachmentDTO = {
  id: string;
  kind: "image" | "audio" | "video" | "file";
  mime: string | null;
  filename: string | null;
  size: number | null;
  width: number | null;
  height: number | null;
  isVoice: boolean;
  durationMs: number | null;
};

export type ReactionDTO = { emoji: string; authorName: string; mine: boolean };

export type QuoteDTO = { ts: number; authorName: string; text: string };

export type MessageDTO = {
  id: string;
  convId: string;
  ts: number;
  authorName: string | null;
  outgoing: boolean;
  body: string;
  quote: QuoteDTO | null;
  status: MessageStatus;
  deleted: boolean;
  edited: boolean;
  attachments: AttachmentDTO[];
  reactions: ReactionDTO[];
  clientId: string | null;
  seq: number;
};

export type SyncResult = {
  cursor: number;
  reset: boolean;
  more: boolean;
  conversations: ConversationDTO[];
  messages: MessageDTO[];
  removedConversationIds: string[];
  removedMessageIds: string[];
};

export type AttachmentInput = {
  id: string;
  mime: string | null;
  filename: string | null;
  size: number | null;
  width: number | null;
  height: number | null;
  isVoice: boolean;
  durationMs: number | null;
  localPath?: string | null;
};

export type MessageInput = {
  id: string;
  convId: string;
  ts: number;
  author: string;
  authorName: string | null;
  outgoing: boolean;
  body: string;
  quote: { ts: number; author: string; text: string } | null;
  status: MessageStatus;
  /** Disappearing-message timer in seconds (0/null = none). */
  expiresIn: number | null;
  /** Absolute expiry; set for outgoing at send time, for incoming when read. */
  expiresAt: number | null;
  clientId: string | null;
  attachments: AttachmentInput[];
};

// ---------- helpers ----------

export function base64ToUrl(b64: string): string {
  return b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function urlToBase64(u: string): string {
  let s = u.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  return s;
}

export function normalizeUuid(u: string | null | undefined): string | null {
  if (!u) return null;
  const s = u.trim().toLowerCase();
  return s.length ? s : null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isUuid(s: string): boolean {
  return UUID_RE.test(s);
}

export function attachmentKind(mime: string | null | undefined): AttachmentDTO["kind"] {
  const m = (mime ?? "").toLowerCase();
  if (m.startsWith("image/")) return "image";
  if (m.startsWith("audio/")) return "audio";
  if (m.startsWith("video/")) return "video";
  return "file";
}

export function previewForAttachments(atts: { mime: string | null; isVoice: boolean }[]): string {
  if (!atts.length) return "";
  const a = atts[0];
  const kind = attachmentKind(a.mime);
  if (kind === "audio") return a.isVoice ? "🎤 Voice message" : "🎵 Audio";
  if (kind === "image") return atts.length > 1 ? `📷 ${atts.length} photos` : "📷 Photo";
  if (kind === "video") return "🎥 Video";
  return "📎 File";
}

function truncate(s: string, n: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
}

const INITIAL_MESSAGES_PER_CONV = 30;

// ---------- Store ----------

export class Store {
  constructor(public readonly db: Database) {}

  // ----- self identity -----

  get selfNumber(): string | null {
    return getMeta(this.db, "self_number");
  }
  get selfUuid(): string | null {
    return getMeta(this.db, "self_uuid");
  }
  setSelf(number: string | null, uuid: string | null) {
    if (number) setMeta(this.db, "self_number", number);
    if (uuid) setMeta(this.db, "self_uuid", normalizeUuid(uuid));
  }
  isSelf(uuid: string | null | undefined, number: string | null | undefined): boolean {
    const u = normalizeUuid(uuid);
    if (u && this.selfUuid && u === this.selfUuid) return true;
    if (number && this.selfNumber && number === this.selfNumber) return true;
    return false;
  }

  /** Stable author key used in message ids: lowercase ACI when known, else E.164 number. */
  authorKey(uuid: string | null | undefined, number: string | null | undefined): string {
    if (this.isSelf(uuid, number)) return "self";
    return normalizeUuid(uuid) ?? number ?? "unknown";
  }

  messageId(authorKey: string, ts: number): string {
    return `${authorKey}:${ts}`;
  }

  // ----- contacts & groups -----

  contactName(uuid: string | null | undefined, number: string | null | undefined): string | null {
    const u = normalizeUuid(uuid);
    if (!u && !number) return null;
    const row = this.db
      .query("SELECT name FROM contacts WHERE (uuid IS NOT NULL AND uuid = ?) OR (number IS NOT NULL AND number = ?) ORDER BY is_contact DESC, length(name) DESC LIMIT 1")
      .get(u, number ?? null) as { name: string | null } | null;
    return row?.name || null;
  }

  contactNumberForUuid(uuid: string): string | null {
    const row = this.db.query("SELECT number FROM contacts WHERE uuid = ? AND number IS NOT NULL LIMIT 1").get(normalizeUuid(uuid)) as { number: string } | null;
    return row?.number ?? null;
  }

  contactUuidForNumber(number: string): string | null {
    const row = this.db.query("SELECT uuid FROM contacts WHERE number = ? AND uuid IS NOT NULL LIMIT 1").get(number) as { uuid: string } | null;
    return row?.uuid ?? null;
  }

  upsertContacts(list: { uuid: string | null; number: string | null; name: string | null; username: string | null; isContact: boolean; blocked: boolean }[]) {
    const now = Date.now();
    const stmt = this.db.query(
      `INSERT INTO contacts(key, uuid, number, name, username, is_contact, blocked, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET uuid = COALESCE(excluded.uuid, contacts.uuid), number = COALESCE(excluded.number, contacts.number),
         name = COALESCE(NULLIF(excluded.name, ''), contacts.name), username = COALESCE(excluded.username, contacts.username),
         is_contact = MAX(excluded.is_contact, contacts.is_contact), blocked = excluded.blocked, updated_at = excluded.updated_at`,
    );
    this.db.transaction(() => {
      for (const c of list) {
        const uuid = normalizeUuid(c.uuid);
        const key = uuid ?? c.number;
        if (!key) continue;
        stmt.run(key, uuid, c.number, c.name, c.username, c.isContact ? 1 : 0, c.blocked ? 1 : 0, now);
      }
    })();
    this.refreshDirectTitles();
  }

  upsertGroups(list: { id: string; name: string; memberCount: number; isMember: boolean; blocked: boolean }[]) {
    const now = Date.now();
    const stmt = this.db.query(
      `INSERT INTO groups(id, name, member_count, is_member, blocked, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, member_count = excluded.member_count, is_member = excluded.is_member,
         blocked = excluded.blocked, updated_at = excluded.updated_at`,
    );
    this.db.transaction(() => {
      for (const g of list) stmt.run(g.id, g.name ?? "", g.memberCount, g.isMember ? 1 : 0, g.blocked ? 1 : 0, now);
    })();
    // refresh group conversation titles
    const convs = this.db.query("SELECT * FROM conversations WHERE type = 'group'").all() as ConvRow[];
    for (const c of convs) {
      const g = this.db.query("SELECT name FROM groups WHERE id = ?").get(c.group_id) as { name: string } | null;
      if (g?.name && g.name !== c.title) this.updateConv(c.id, { title: g.name });
    }
  }

  groupName(groupId: string): string | null {
    const g = this.db.query("SELECT name FROM groups WHERE id = ?").get(groupId) as { name: string } | null;
    return g?.name || null;
  }

  hasContact(uuid: string | null, number: string | null): boolean {
    const u = normalizeUuid(uuid);
    const row = this.db.query("SELECT 1 FROM contacts WHERE (uuid IS NOT NULL AND uuid = ?) OR (number IS NOT NULL AND number = ?) LIMIT 1").get(u, number);
    return !!row;
  }

  hasGroup(groupId: string): boolean {
    return !!this.db.query("SELECT 1 FROM groups WHERE id = ?").get(groupId);
  }

  private refreshDirectTitles() {
    const convs = this.db.query("SELECT * FROM conversations WHERE type = 'direct'").all() as ConvRow[];
    for (const c of convs) {
      const t = this.directTitle(c.peer_uuid, c.peer_number, null);
      if (t && t !== c.title && (c.title === "" || c.title === c.peer_number || c.title === "Unknown" || this.contactName(c.peer_uuid, c.peer_number))) {
        this.updateConv(c.id, { title: t });
      }
    }
  }

  private directTitle(uuid: string | null, number: string | null, hint: string | null): string {
    if (this.isSelf(uuid, number)) return "Note to Self";
    return this.contactName(uuid, number) || hint || number || "Unknown";
  }

  // ----- conversations -----

  getConv(id: string): ConvRow | null {
    return (this.db.query("SELECT * FROM conversations WHERE id = ?").get(id) as ConvRow | null) ?? null;
  }

  updateConv(id: string, fields: Partial<Pick<ConvRow, "title" | "last_ts" | "last_preview" | "unread_count" | "muted" | "peer_uuid" | "peer_number">>) {
    const keys = Object.keys(fields) as (keyof typeof fields)[];
    if (!keys.length) return;
    const sets = keys.map((k) => `${k} = ?`).join(", ");
    const vals = keys.map((k) => fields[k] as string | number | null);
    this.db.query(`UPDATE conversations SET ${sets}, seq = ? WHERE id = ?`).run(...vals, nextSeq(this.db), id);
  }

  ensureGroupConv(groupId: string, nameHint: string | null): ConvRow {
    const id = "g_" + base64ToUrl(groupId);
    const existing = this.getConv(id);
    const title = this.groupName(groupId) || nameHint || "Group";
    if (existing) {
      if ((existing.title === "" || existing.title === "Group") && title !== existing.title) this.updateConv(id, { title });
      return this.getConv(id)!;
    }
    this.db
      .query("INSERT INTO conversations(id, type, group_id, title, seq) VALUES (?, 'group', ?, ?, ?)")
      .run(id, groupId, title, nextSeq(this.db));
    return this.getConv(id)!;
  }

  /**
   * Find or create the 1:1 conversation for a peer. Prefers ACI-keyed ids; if a number-keyed
   * conversation exists and we now learn the ACI, it is migrated so the thread doesn't split.
   */
  ensureDirectConv(uuidIn: string | null | undefined, number: string | null | undefined, nameHint: string | null): ConvRow {
    const uuid = normalizeUuid(uuidIn) ?? (number ? normalizeUuid(this.contactUuidForNumber(number)) : null);
    const num = number ?? (uuid ? this.contactNumberForUuid(uuid) : null);
    const isSelfConv = this.isSelf(uuid, num);
    const selfUuid = this.selfUuid;

    if (uuid || (isSelfConv && selfUuid)) {
      const key = uuid ?? selfUuid!;
      const id = "u_" + key;
      const existing = this.getConv(id);
      if (existing) {
        const patch: Parameters<Store["updateConv"]>[1] = {};
        if (!existing.peer_number && num) patch.peer_number = num;
        const t = this.directTitle(key, num ?? existing.peer_number, nameHint);
        if (t !== existing.title && (existing.title === "" || existing.title === "Unknown" || existing.title === existing.peer_number || (nameHint && existing.title === num))) patch.title = t;
        if (Object.keys(patch).length) this.updateConv(id, patch);
        return this.getConv(id)!;
      }
      // migrate a number-keyed conversation if one exists
      if (num) {
        const old = this.db.query("SELECT * FROM conversations WHERE type = 'direct' AND peer_number = ? AND id != ?").get(num, id) as ConvRow | null;
        if (old) {
          this.migrateConversation(old.id, id, key);
          const t = this.directTitle(key, num, nameHint);
          this.updateConv(id, { title: t });
          return this.getConv(id)!;
        }
      }
      this.db
        .query("INSERT INTO conversations(id, type, peer_uuid, peer_number, title, seq) VALUES (?, 'direct', ?, ?, ?, ?)")
        .run(id, key, num ?? null, this.directTitle(key, num ?? null, nameHint), nextSeq(this.db));
      return this.getConv(id)!;
    }

    if (!num) throw new Error("ensureDirectConv needs a uuid or a number");
    const byNumber = this.db.query("SELECT * FROM conversations WHERE type = 'direct' AND peer_number = ? LIMIT 1").get(num) as ConvRow | null;
    if (byNumber) return byNumber;
    const id = "p_" + num.replace(/[^0-9]/g, "");
    this.db
      .query("INSERT INTO conversations(id, type, peer_number, title, seq) VALUES (?, 'direct', ?, ?, ?)")
      .run(id, num, this.directTitle(null, num, nameHint), nextSeq(this.db));
    return this.getConv(id)!;
  }

  private migrateConversation(oldId: string, newId: string, uuid: string) {
    this.db.transaction(() => {
      const old = this.getConv(oldId)!;
      this.db
        .query(
          `INSERT INTO conversations(id, type, peer_uuid, peer_number, title, last_ts, last_preview, unread_count, muted, seq)
           VALUES (?, 'direct', ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(newId, uuid, old.peer_number, old.title, old.last_ts, old.last_preview, old.unread_count, old.muted, nextSeq(this.db));
      const msgs = this.db.query("SELECT id FROM messages WHERE conv_id = ?").all(oldId) as { id: string }[];
      for (const m of msgs) this.db.query("UPDATE messages SET conv_id = ?, seq = ? WHERE id = ?").run(newId, nextSeq(this.db), m.id);
      this.db.query("DELETE FROM conversations WHERE id = ?").run(oldId);
      this.addTombstone("conversation", oldId);
    })();
  }

  addTombstone(kind: "conversation" | "message", id: string) {
    this.db
      .query("INSERT INTO tombstones(kind, id, seq) VALUES (?, ?, ?) ON CONFLICT(kind, id) DO UPDATE SET seq = excluded.seq")
      .run(kind, id, nextSeq(this.db));
  }

  setMuted(convId: string, muted: boolean) {
    this.updateConv(convId, { muted: muted ? 1 : 0 });
  }

  // ----- messages -----

  getMessage(id: string): MsgRow | null {
    return (this.db.query("SELECT * FROM messages WHERE id = ?").get(id) as MsgRow | null) ?? null;
  }

  getMessageByClientId(clientId: string): MsgRow | null {
    return (this.db.query("SELECT * FROM messages WHERE client_id = ?").get(clientId) as MsgRow | null) ?? null;
  }

  /** Returns true when the message was new. Duplicate ids are ignored. */
  insertMessage(m: MessageInput): boolean {
    let inserted = false;
    this.db.transaction(() => {
      const res = this.db
        .query(
          `INSERT OR IGNORE INTO messages(id, conv_id, ts, author, author_name, outgoing, body, quote_ts, quote_author, quote_text, status, expires_in, expires_at, client_id, seq, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          m.id, m.convId, m.ts, m.author, m.authorName, m.outgoing ? 1 : 0, m.body,
          m.quote?.ts ?? null, m.quote?.author ?? null, m.quote?.text ?? null,
          m.status, m.expiresIn && m.expiresIn > 0 ? m.expiresIn : null, m.expiresAt, m.clientId, nextSeq(this.db), Date.now(),
        );
      inserted = res.changes > 0;
      if (!inserted) return;
      const attStmt = this.db.query(
        `INSERT OR IGNORE INTO attachments(id, msg_id, idx, mime, filename, size, width, height, is_voice, duration_ms, local_path, fetched_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      m.attachments.forEach((a, i) =>
        attStmt.run(a.id, m.id, i, a.mime, a.filename, a.size, a.width, a.height, a.isVoice ? 1 : 0, a.durationMs, a.localPath ?? null, a.localPath ? Date.now() : null),
      );
      this.bumpConversationForMessage(m);
    })();
    return inserted;
  }

  private bumpConversationForMessage(m: MessageInput) {
    const conv = this.getConv(m.convId);
    if (!conv) return;
    const base = m.body ? truncate(m.body, 140) : previewForAttachments(m.attachments);
    let preview = base;
    if (conv.type === "group" && !m.outgoing && m.authorName) preview = `${m.authorName.split(" ")[0]}: ${base}`;
    if (m.outgoing) preview = `You: ${base}`;
    const patch: Parameters<Store["updateConv"]>[1] = {};
    if (m.ts >= conv.last_ts) {
      patch.last_ts = m.ts;
      patch.last_preview = preview;
    }
    if (!m.outgoing && m.status === "received") patch.unread_count = conv.unread_count + 1;
    this.updateConv(conv.id, patch);
  }

  touchMessage(id: string) {
    this.db.query("UPDATE messages SET seq = ? WHERE id = ?").run(nextSeq(this.db), id);
  }

  setOutgoingStatus(id: string, status: MessageStatus, force = false) {
    const m = this.getMessage(id);
    if (!m || !m.outgoing) return;
    if (!force && (OUT_RANK[status] ?? 0) <= (OUT_RANK[m.status] ?? 0)) return;
    this.db.query("UPDATE messages SET status = ?, seq = ? WHERE id = ?").run(status, nextSeq(this.db), id);
  }

  applyReceipt(timestamps: number[], type: "delivered" | "read" | "viewed") {
    for (const ts of timestamps) this.setOutgoingStatus(this.messageId("self", ts), type);
  }

  /**
   * Mark incoming messages read (a sync from another linked device).
   * Signal read-syncs mean "everything up to this message in this conversation is read".
   * Returns null when the message is unknown. `readThroughTs` is that message's timestamp.
   */
  applyReadSync(authorKey: string, ts: number): { convId: string; readThroughTs: number; unreadBefore: number; unreadAfter: number } | null {
    const m = this.getMessage(this.messageId(authorKey, ts));
    if (!m || m.outgoing) return null;
    const unreadBefore = this.getConv(m.conv_id)?.unread_count ?? 0;
    const rows = this.db
      .query("SELECT id FROM messages WHERE conv_id = ? AND outgoing = 0 AND status = 'received' AND ts <= ?")
      .all(m.conv_id, m.ts) as { id: string }[];
    for (const r of rows) this.markReadRow(r.id);
    this.recomputeUnread(m.conv_id);
    const unreadAfter = this.getConv(m.conv_id)?.unread_count ?? 0;
    return { convId: m.conv_id, readThroughTs: m.ts, unreadBefore, unreadAfter };
  }

  /** Marks one incoming row read and starts its disappearing timer (Signal starts it on read). */
  private markReadRow(id: string) {
    const now = Date.now();
    this.db
      .query("UPDATE messages SET status = 'read', expires_at = CASE WHEN expires_in IS NOT NULL AND expires_at IS NULL THEN ? + expires_in * 1000 ELSE expires_at END, seq = ? WHERE id = ?")
      .run(now, nextSeq(this.db), id);
  }

  recomputeUnread(convId: string) {
    const row = this.db.query("SELECT COUNT(*) AS n FROM messages WHERE conv_id = ? AND outgoing = 0 AND status = 'received' AND deleted = 0").get(convId) as { n: number };
    const conv = this.getConv(convId);
    if (conv && conv.unread_count !== row.n) this.updateConv(convId, { unread_count: row.n });
  }

  /** Marks all unread incoming messages in a conversation read; returns what needs receipts. */
  markConversationRead(convId: string): { author: string; ts: number }[] {
    const rows = this.db
      .query("SELECT id, author, ts FROM messages WHERE conv_id = ? AND outgoing = 0 AND status = 'received'")
      .all(convId) as { id: string; author: string; ts: number }[];
    this.db.transaction(() => {
      for (const r of rows) this.markReadRow(r.id);
      const conv = this.getConv(convId);
      if (conv && conv.unread_count !== 0) this.updateConv(convId, { unread_count: 0 });
    })();
    return rows.map((r) => ({ author: r.author, ts: r.ts }));
  }

  editMessage(id: string, body: string) {
    const m = this.getMessage(id);
    if (!m || m.deleted) return;
    this.db.query("UPDATE messages SET body = ?, edited = 1, seq = ? WHERE id = ?").run(body, nextSeq(this.db), id);
    const conv = this.getConv(m.conv_id);
    if (conv && conv.last_ts === m.ts) {
      const prefix = conv.last_preview.includes(": ") && conv.last_preview.indexOf(": ") < 30 ? conv.last_preview.slice(0, conv.last_preview.indexOf(": ") + 2) : "";
      this.updateConv(conv.id, { last_preview: prefix + truncate(body, 140) });
    }
  }

  /** Remote delete: keep a placeholder row so the thread shows "deleted". Returns cached file paths to remove. */
  remoteDelete(id: string): string[] {
    const m = this.getMessage(id);
    if (!m) return [];
    const files = this.attachmentFiles([id]);
    this.db.transaction(() => {
      this.db.query("UPDATE messages SET body = '', deleted = 1, quote_text = NULL, seq = ? WHERE id = ?").run(nextSeq(this.db), id);
      this.db.query("UPDATE attachments SET local_path = NULL WHERE msg_id = ?").run(id);
      this.db.query("DELETE FROM reactions WHERE msg_id = ?").run(id);
      const conv = this.getConv(m.conv_id);
      if (conv && conv.last_ts === m.ts) this.updateConv(conv.id, { last_preview: "This message was deleted" });
    })();
    if (!m.outgoing && m.status === "received") this.recomputeUnread(m.conv_id);
    return files;
  }

  getReaction(msgId: string, author: string): { emoji: string; ts: number } | null {
    return (this.db.query("SELECT emoji, ts FROM reactions WHERE msg_id = ? AND author = ?").get(msgId, author) as { emoji: string; ts: number } | null) ?? null;
  }

  setReaction(msgId: string, author: string, emoji: string, ts: number, remove: boolean) {
    if (!this.getMessage(msgId)) return false;
    if (remove) this.db.query("DELETE FROM reactions WHERE msg_id = ? AND author = ?").run(msgId, author);
    else
      this.db
        .query("INSERT INTO reactions(msg_id, author, emoji, ts) VALUES (?, ?, ?, ?) ON CONFLICT(msg_id, author) DO UPDATE SET emoji = excluded.emoji, ts = excluded.ts")
        .run(msgId, author, emoji, ts);
    this.touchMessage(msgId);
    return true;
  }

  // ----- attachments -----

  getAttachment(id: string): AttRow | null {
    return (this.db.query("SELECT * FROM attachments WHERE id = ?").get(id) as AttRow | null) ?? null;
  }

  setAttachmentLocalPath(id: string, path: string | null) {
    this.db.query("UPDATE attachments SET local_path = ?, fetched_at = ? WHERE id = ?").run(path, path ? Date.now() : null, id);
  }

  private attachmentFiles(msgIds: string[]): string[] {
    if (!msgIds.length) return [];
    const out: string[] = [];
    for (const id of msgIds) {
      const rows = this.db.query("SELECT local_path FROM attachments WHERE msg_id = ? AND local_path IS NOT NULL").all(id) as { local_path: string }[];
      out.push(...rows.map((r) => r.local_path));
    }
    return out;
  }

  // ----- retention -----

  /** Deletes messages (and their attachments/reactions) entirely, leaving tombstones for the watch. Returns files to unlink. */
  deleteMessages(ids: string[]): string[] {
    if (!ids.length) return [];
    const files = this.attachmentFiles(ids);
    const touchedConvs = new Set<string>();
    this.db.transaction(() => {
      for (const id of ids) {
        const m = this.getMessage(id);
        if (!m) continue;
        touchedConvs.add(m.conv_id);
        this.db.query("DELETE FROM messages WHERE id = ?").run(id);
        this.db.query("DELETE FROM attachments WHERE msg_id = ?").run(id);
        this.db.query("DELETE FROM reactions WHERE msg_id = ?").run(id);
        this.addTombstone("message", id);
      }
    })();
    for (const c of touchedConvs) this.refreshConversationSummary(c);
    return files;
  }

  private refreshConversationSummary(convId: string) {
    const conv = this.getConv(convId);
    if (!conv) return;
    const last = this.db.query("SELECT * FROM messages WHERE conv_id = ? ORDER BY ts DESC LIMIT 1").get(convId) as MsgRow | null;
    if (!last) {
      this.updateConv(convId, { last_preview: "", unread_count: 0 });
      return;
    }
    if (last.ts !== conv.last_ts) {
      const atts = this.db.query("SELECT mime, is_voice FROM attachments WHERE msg_id = ? ORDER BY idx").all(last.id) as { mime: string | null; is_voice: number }[];
      const base = last.deleted ? "This message was deleted" : last.body ? truncate(last.body, 140) : previewForAttachments(atts.map((a) => ({ mime: a.mime, isVoice: !!a.is_voice })));
      this.updateConv(convId, { last_ts: last.ts, last_preview: last.outgoing ? `You: ${base}` : base });
    }
    this.recomputeUnread(convId);
  }

  expiredMessageIds(now: number): string[] {
    return (this.db.query("SELECT id FROM messages WHERE expires_at IS NOT NULL AND expires_at <= ?").all(now) as { id: string }[]).map((r) => r.id);
  }

  oldMessageIds(cutoffTs: number, limit = 1000): string[] {
    return (this.db.query("SELECT id FROM messages WHERE ts < ? LIMIT ?").all(cutoffTs, limit) as { id: string }[]).map((r) => r.id);
  }

  staleAttachmentFiles(cutoff: number): { id: string; local_path: string }[] {
    return this.db.query("SELECT id, local_path FROM attachments WHERE local_path IS NOT NULL AND fetched_at < ?").all(cutoff) as { id: string; local_path: string }[];
  }

  /** Keep the tombstone table bounded; clients older than the floor get a full reset. */
  trimTombstones(maxRows = 20000) {
    const count = (this.db.query("SELECT COUNT(*) AS n FROM tombstones").get() as { n: number }).n;
    if (count <= maxRows) return;
    const cut = this.db.query("SELECT seq FROM tombstones ORDER BY seq ASC LIMIT 1 OFFSET ?").get(count - maxRows) as { seq: number };
    this.db.query("DELETE FROM tombstones WHERE seq < ?").run(cut.seq);
    setMeta(this.db, "tombstone_floor", String(cut.seq));
  }

  // ----- devices -----

  upsertDevice(token: string, env: "sandbox" | "production") {
    const now = Date.now();
    this.db
      .query("INSERT INTO devices(token, env, created_at, last_seen) VALUES (?, ?, ?, ?) ON CONFLICT(token) DO UPDATE SET env = excluded.env, last_seen = excluded.last_seen")
      .run(token, env, now, now);
  }
  removeDevice(token: string) {
    this.db.query("DELETE FROM devices WHERE token = ?").run(token);
  }
  devices(): { token: string; env: "sandbox" | "production" }[] {
    return this.db.query("SELECT token, env FROM devices").all() as { token: string; env: "sandbox" | "production" }[];
  }

  // ----- DTOs -----

  conversationDTO(c: ConvRow): ConversationDTO {
    return {
      id: c.id,
      type: c.type,
      title: c.title || (c.type === "group" ? "Group" : c.peer_number ?? "Unknown"),
      lastTs: c.last_ts,
      lastPreview: c.last_preview,
      unreadCount: c.unread_count,
      muted: !!c.muted,
      seq: c.seq,
    };
  }

  authorDisplayName(author: string, fallback: string | null): string {
    if (author === "self") return "You";
    const name = isUuid(author) ? this.contactName(author, null) : this.contactName(null, author);
    return name || fallback || (author.startsWith("+") ? author : "Unknown");
  }

  messageDTOs(rows: MsgRow[]): MessageDTO[] {
    if (!rows.length) return [];
    const attStmt = this.db.query("SELECT * FROM attachments WHERE msg_id = ? ORDER BY idx");
    const reactStmt = this.db.query("SELECT author, emoji FROM reactions WHERE msg_id = ? ORDER BY ts");
    const nameCache = new Map<string, string>();
    const name = (author: string, fallback: string | null) => {
      const k = author + "|" + (fallback ?? "");
      let n = nameCache.get(k);
      if (!n) {
        n = this.authorDisplayName(author, fallback);
        nameCache.set(k, n);
      }
      return n;
    };
    return rows.map((m) => {
      const atts = m.deleted ? [] : (attStmt.all(m.id) as AttRow[]);
      const reacts = m.deleted ? [] : (reactStmt.all(m.id) as { author: string; emoji: string }[]);
      return {
        id: m.id,
        convId: m.conv_id,
        ts: m.ts,
        authorName: m.outgoing ? null : name(m.author, m.author_name),
        outgoing: !!m.outgoing,
        body: m.deleted ? "" : m.body,
        quote:
          m.quote_ts != null && !m.deleted
            ? { ts: m.quote_ts, authorName: m.quote_author ? name(m.quote_author, null) : "Unknown", text: m.quote_text ?? "" }
            : null,
        status: m.status,
        deleted: !!m.deleted,
        edited: !!m.edited,
        attachments: atts.map((a) => ({
          id: a.id,
          kind: attachmentKind(a.mime),
          mime: a.mime,
          filename: a.filename,
          size: a.size,
          width: a.width,
          height: a.height,
          isVoice: !!a.is_voice,
          durationMs: a.duration_ms,
        })),
        reactions: reacts.map((r) => ({ emoji: r.emoji, authorName: name(r.author, null), mine: r.author === "self" })),
        clientId: m.client_id,
        seq: m.seq,
      };
    });
  }

  // ----- queries for the API -----

  listConversations(): ConversationDTO[] {
    const rows = this.db.query("SELECT * FROM conversations ORDER BY last_ts DESC, id").all() as ConvRow[];
    return rows.map((r) => this.conversationDTO(r));
  }

  messagesPage(convId: string, beforeTs: number | null, limit: number): { messages: MessageDTO[]; hasMore: boolean } {
    const lim = Math.max(1, Math.min(limit, 200));
    const rows = (
      beforeTs != null
        ? this.db.query("SELECT * FROM messages WHERE conv_id = ? AND ts < ? ORDER BY ts DESC LIMIT ?").all(convId, beforeTs, lim + 1)
        : this.db.query("SELECT * FROM messages WHERE conv_id = ? ORDER BY ts DESC LIMIT ?").all(convId, lim + 1)
    ) as MsgRow[];
    const hasMore = rows.length > lim;
    const page = rows.slice(0, lim).reverse();
    return { messages: this.messageDTOs(page), hasMore };
  }

  sync(cursor: number, limit = 300): SyncResult {
    const seqNow = currentSeq(this.db);
    const floor = Number(getMeta(this.db, "tombstone_floor") ?? 0);
    if (cursor <= 0 || cursor < floor || cursor > seqNow) {
      const convs = this.db.query("SELECT * FROM conversations ORDER BY last_ts DESC").all() as ConvRow[];
      const msgs: MsgRow[] = [];
      const stmt = this.db.query("SELECT * FROM messages WHERE conv_id = ? ORDER BY ts DESC LIMIT ?");
      for (const c of convs) msgs.push(...(stmt.all(c.id, INITIAL_MESSAGES_PER_CONV) as MsgRow[]).reverse());
      return {
        cursor: seqNow,
        reset: true,
        more: false,
        conversations: convs.map((c) => this.conversationDTO(c)),
        messages: this.messageDTOs(msgs),
        removedConversationIds: [],
        removedMessageIds: [],
      };
    }
    const lim = Math.max(1, Math.min(limit, 1000));
    let msgs = this.db.query("SELECT * FROM messages WHERE seq > ? ORDER BY seq ASC LIMIT ?").all(cursor, lim + 1) as MsgRow[];
    const more = msgs.length > lim;
    if (more) msgs = msgs.slice(0, lim);
    const newCursor = more ? msgs[msgs.length - 1].seq : seqNow;
    const convs = this.db.query("SELECT * FROM conversations WHERE seq > ? AND seq <= ? ORDER BY last_ts DESC").all(cursor, newCursor) as ConvRow[];
    const tombs = this.db.query("SELECT kind, id FROM tombstones WHERE seq > ? AND seq <= ?").all(cursor, newCursor) as { kind: string; id: string }[];
    return {
      cursor: newCursor,
      reset: false,
      more,
      conversations: convs.map((c) => this.conversationDTO(c)),
      messages: this.messageDTOs(msgs),
      removedConversationIds: tombs.filter((t) => t.kind === "conversation").map((t) => t.id),
      removedMessageIds: tombs.filter((t) => t.kind === "message").map((t) => t.id),
    };
  }

  searchContacts(q: string): {
    contacts: { recipient: string; name: string; number: string | null }[];
    groups: { groupId: string; name: string; memberCount: number }[];
  } {
    const like = `%${q.replace(/[%_]/g, "")}%`;
    const selfNum = this.selfNumber;
    const selfUuid = this.selfUuid;
    const contactRows = (
      q
        ? this.db
            .query(
              "SELECT * FROM contacts WHERE blocked = 0 AND (name LIKE ? OR number LIKE ? OR username LIKE ?) ORDER BY is_contact DESC, name COLLATE NOCASE LIMIT 40",
            )
            .all(like, like, like)
        : this.db.query("SELECT * FROM contacts WHERE blocked = 0 AND is_contact = 1 AND name IS NOT NULL AND name != '' ORDER BY name COLLATE NOCASE LIMIT 200").all()
    ) as { uuid: string | null; number: string | null; name: string | null; username: string | null }[];
    const contacts = contactRows
      .filter((c) => !(c.uuid && c.uuid === selfUuid) && !(c.number && c.number === selfNum))
      .map((c) => ({ recipient: (c.uuid ?? c.number)!, name: c.name || c.username || c.number || "Unknown", number: c.number }));
    const groupRows = (
      q
        ? this.db.query("SELECT * FROM groups WHERE blocked = 0 AND is_member = 1 AND name LIKE ? ORDER BY name COLLATE NOCASE LIMIT 30").all(like)
        : this.db.query("SELECT * FROM groups WHERE blocked = 0 AND is_member = 1 ORDER BY name COLLATE NOCASE LIMIT 100").all()
    ) as { id: string; name: string; member_count: number }[];
    return {
      contacts,
      groups: groupRows.map((g) => ({ groupId: g.id, name: g.name || "Group", memberCount: g.member_count })),
    };
  }
}
