import type { Notifier } from "./apns.ts";
import { log } from "./log.ts";
import type { Media } from "./media.ts";
import type { ReceiveEvent } from "./signal.ts";
import { type AttachmentInput, type ConvRow, isUuid, normalizeUuid, previewForAttachments, type Store } from "./store.ts";

type Hooks = {
  /** A sender or group we have no contact/group info for: refresh contacts soon. */
  onUnknownPeer?: () => void;
  /** Contacts/groups sync arrived from the primary device. */
  onDirectorySync?: () => void;
};

const OBJ = "￼";

/** Turns signal-cli receive envelopes into store rows and push notifications. */
export class Ingestor {
  constructor(
    private store: Store,
    private notifier: Notifier,
    private media: Media | null,
    private opts: { pushPreview: boolean },
    private hooks: Hooks = {},
  ) {}

  async handle(ev: ReceiveEvent): Promise<void> {
    if (ev.exception) log.warn("signal receive exception", { type: ev.exception.type ?? "unknown" });
    const env = ev.envelope;
    if (!env) return;
    const uuid = normalizeUuid(env.sourceUuid);
    const number: string | null = env.sourceNumber ?? null;
    const name: string | null = env.sourceName || null;
    const kinds = ["dataMessage", "editMessage", "syncMessage", "receiptMessage", "typingMessage", "callMessage", "storyMessage"].filter((k) => env[k]);
    log.debug("envelope", { kinds, ts: env.timestamp });

    if (env.dataMessage) this.onData(env.dataMessage, uuid, number, name);
    if (env.editMessage) this.onEdit(env.editMessage, uuid, number);
    if (env.syncMessage) this.onSync(env.syncMessage);
    if (env.receiptMessage) this.onReceipt(env.receiptMessage);
  }

  // ---------- incoming data messages ----------

  private onData(dm: any, uuid: string | null, number: string | null, name: string | null) {
    if (this.store.isSelf(uuid, number)) return; // own devices arrive as sync messages
    const author = this.store.authorKey(uuid, number);
    const gi = dm.groupInfo;

    if (dm.reaction) return this.onReaction(dm.reaction, author, dm.timestamp, gi, uuid, number, name, false);
    if (dm.remoteDelete) {
      const files = this.store.remoteDelete(this.store.messageId(author, dm.remoteDelete.targetTimestamp ?? dm.remoteDelete.timestamp));
      this.media?.removeFiles(files);
      return;
    }

    const atts = this.attachments(dm);
    const body = this.renderBody(dm, atts.length);
    if (!body && !atts.length) {
      if (gi?.groupId && gi.type === "UPDATE") {
        const existing = this.store.getConv(this.groupConvId(gi.groupId));
        if (existing && gi.groupName && gi.groupName !== existing.title) this.store.updateConv(existing.id, { title: gi.groupName });
        this.hooks.onDirectorySync?.();
      }
      return;
    }

    const conv = gi?.groupId ? this.store.ensureGroupConv(gi.groupId, gi.groupName ?? null) : this.store.ensureDirectConv(uuid, number, name);
    if (gi?.groupId ? !this.store.hasGroup(gi.groupId) : !this.store.hasContact(uuid, number)) this.hooks.onUnknownPeer?.();

    const id = this.store.messageId(author, dm.timestamp);
    const inserted = this.store.insertMessage({
      id,
      convId: conv.id,
      ts: dm.timestamp,
      author,
      authorName: name,
      outgoing: false,
      body,
      quote: this.quote(dm.quote),
      status: "received",
      expiresIn: dm.expiresInSeconds ?? null,
      expiresAt: null,
      clientId: null,
      attachments: atts,
    });
    if (!inserted) return; // replayed event

    this.prefetch(id);
    // Same rule as Signal: a muted chat stays silent, except a muted group still alerts when someone @-mentions you.
    if (conv.muted && !(conv.type === "group" && this.mentionsSelf(dm))) return;
    const senderName = this.store.authorDisplayName(author, name);
    const preview = body || previewForAttachments(atts);
    void this.notifier
      .notify(
        {
          title: conv.type === "group" ? conv.title : senderName,
          body: this.opts.pushPreview ? (conv.type === "group" ? `${senderName}: ${preview}` : preview) : "New message",
          threadId: conv.id,
          category: "MESSAGE",
          msgTs: dm.timestamp,
          data: { convId: conv.id, msgId: id },
        },
        { collapseId: id },
      )
      .catch((e) => log.warn("push failed", { err: String(e) }));
  }

  private onReaction(r: any, author: string, ts: number, gi: any, uuid: string | null, number: string | null, name: string | null, fromSelf: boolean) {
    const targetId = this.reactionTargetId(r);
    if (!targetId) {
      log.warn("reaction target message not found", { targetSentTimestamp: r.targetSentTimestamp ?? null });
      return;
    }
    const ok = this.store.setReaction(targetId, author, r.emoji ?? "", ts, !!r.isRemove);
    if (!ok || r.isRemove || fromSelf) return;
    const target = this.store.getMessage(targetId);
    if (!target?.outgoing) return; // only notify for reactions to your own messages
    const conv = this.store.getConv(target.conv_id);
    if (!conv || conv.muted) return;
    const senderName = this.store.authorDisplayName(author, name);
    const snippet = target.body ? `“${target.body.slice(0, 60)}”` : "your message";
    void this.notifier
      .notify(
        {
          title: conv.type === "group" ? conv.title : senderName,
          body: this.opts.pushPreview ? `${conv.type === "group" ? senderName + " " : ""}reacted ${r.emoji} to ${snippet}` : "New reaction",
          threadId: conv.id,
          category: "MESSAGE",
          // The reaction's own timestamp, not the target message, so an older read-clear cannot eat it.
          msgTs: ts,
          data: { convId: conv.id, msgId: targetId },
        },
        { collapseId: `${targetId}:r:${author}` },
      )
      .catch(() => {});
    void gi;
    void uuid;
    void number;
  }

  private onEdit(em: any, uuid: string | null, number: string | null) {
    const author = this.store.authorKey(uuid, number);
    const dm = em.dataMessage ?? {};
    const body = this.renderBody(dm, (dm.attachments ?? []).length);
    this.store.editMessage(this.store.messageId(author, em.targetSentTimestamp), body);
  }

  // ---------- sync messages from your other devices ----------

  private onSync(sm: any) {
    if (sm.sentMessage) this.onSent(sm.sentMessage);
    if (Array.isArray(sm.readMessages)) {
      // One silent clear per conversation. Several read receipts in a single sync
      // share the newest timestamp so we do not wake the watch once per message.
      const readThrough = new Map<string, number>();
      for (const r of sm.readMessages) {
        const author = this.store.authorKey(r.senderUuid, r.senderNumber ?? r.sender);
        const applied = this.store.applyReadSync(author, r.timestamp);
        if (!applied || applied.unreadAfter >= applied.unreadBefore) continue;
        const prev = readThrough.get(applied.convId);
        if (prev == null || applied.readThroughTs > prev) readThrough.set(applied.convId, applied.readThroughTs);
      }
      for (const [convId, readThroughTs] of readThrough) this.pushClear(convId, readThroughTs);
    }
    if (sm.type === "CONTACTS_SYNC" || sm.type === "GROUPS_SYNC" || sm.blockedNumbers || sm.blockedGroupIds) this.hooks.onDirectorySync?.();
  }

  private onSent(s: any) {
    if (s.editMessage) {
      const dm = s.editMessage.dataMessage ?? {};
      this.store.editMessage(this.store.messageId("self", s.editMessage.targetSentTimestamp), this.renderBody(dm, (dm.attachments ?? []).length));
      return;
    }
    const gi = s.groupInfo;
    if (s.reaction) return this.onReaction(s.reaction, "self", s.timestamp, gi, null, null, null, true);
    if (s.remoteDelete) {
      const files = this.store.remoteDelete(this.store.messageId("self", s.remoteDelete.targetTimestamp ?? s.remoteDelete.timestamp));
      this.media?.removeFiles(files);
      return;
    }
    let conv: ConvRow;
    if (gi?.groupId) conv = this.store.ensureGroupConv(gi.groupId, gi.groupName ?? null);
    else if (s.destinationUuid || s.destinationNumber || s.destination) conv = this.store.ensureDirectConv(s.destinationUuid, s.destinationNumber ?? s.destination, null);
    else return;

    const atts = this.attachments(s);
    const body = this.renderBody(s, atts.length);
    if (!body && !atts.length) return;
    const id = this.store.messageId("self", s.timestamp);
    const expiresIn = s.expiresInSeconds ?? null;
    const inserted = this.store.insertMessage({
      id,
      convId: conv.id,
      ts: s.timestamp,
      author: "self",
      authorName: null,
      outgoing: true,
      body,
      quote: this.quote(s.quote),
      status: "sent",
      expiresIn,
      expiresAt: expiresIn ? s.timestamp + expiresIn * 1000 : null,
      clientId: null,
      attachments: atts,
    });
    if (inserted) this.prefetch(id);
  }

  private onReceipt(r: any) {
    // Receipts update outgoing status (the other party read us). They do not clear
    // notifications for incoming messages; that comes from read syncs above.
    const type = r.isRead ? "read" : r.isViewed ? "viewed" : "delivered";
    if (Array.isArray(r.timestamps)) this.store.applyReceipt(r.timestamps, type);
  }

  /** Silent push so the watch can drop this conversation's delivered notifications. */
  private pushClear(convId: string, readThroughTs: number) {
    const conv = this.store.getConv(convId);
    // A muted 1:1 chat never got an alert, so there is nothing to clear.
    // A muted group may have alerted for an @-mention, so it still gets the clear.
    if (!conv || (conv.muted && conv.type !== "group")) return;
    void this.notifier.clearNotifications({ convId, readThroughTs }).catch((e) => log.warn("clear push failed", { err: String(e) }));
  }

  // ---------- helpers ----------

  /**
   * The message we stored may be keyed by ACI or by phone number. signal-cli's reaction
   * envelope can carry either, so try both plus the contact book before giving up.
   */
  private reactionTargetId(r: any): string | null {
    const ts = r.targetSentTimestamp;
    if (typeof ts !== "number") return null;
    const raw = typeof r.targetAuthor === "string" ? r.targetAuthor : null;
    const uuid = normalizeUuid(r.targetAuthorUuid) ?? (raw && isUuid(raw) ? normalizeUuid(raw) : null);
    const number = r.targetAuthorNumber ?? (raw && raw.startsWith("+") ? raw : null);
    const keys = new Set<string>();
    const add = (u: string | null, n: string | null) => keys.add(this.store.authorKey(u, n));
    add(uuid, number);
    if (uuid) {
      add(uuid, null);
      const booked = this.store.contactNumberForUuid(uuid);
      if (booked) add(null, booked);
    }
    if (number) {
      add(null, number);
      const booked = this.store.contactUuidForNumber(number);
      if (booked) add(booked, null);
    }
    for (const key of keys) {
      const id = this.store.messageId(key, ts);
      if (this.store.getMessage(id)) return id;
    }
    return null;
  }

  private groupConvId(groupId: string) {
    return "g_" + groupId.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  private attachments(dm: any): AttachmentInput[] {
    if (dm.viewOnce) return [];
    const list: any[] = Array.isArray(dm.attachments) ? dm.attachments : [];
    return list
      .filter((a) => a && a.id)
      .map((a) => {
        const mime: string | null = a.contentType ?? null;
        const isVoice = typeof a.isVoiceNote === "boolean" ? a.isVoiceNote : !!(mime?.startsWith("audio/") && !a.filename);
        return {
          id: String(a.id),
          mime,
          filename: a.filename ?? null,
          size: a.size ?? null,
          width: a.width ?? null,
          height: a.height ?? null,
          isVoice,
          durationMs: null,
        };
      });
  }

  private quote(q: any): { ts: number; author: string; text: string } | null {
    if (!q || q.id == null) return null;
    const author = this.store.authorKey(q.authorUuid, q.authorNumber ?? q.author);
    let text: string = q.text ?? "";
    if (!text && Array.isArray(q.attachments) && q.attachments.length) {
      text = previewForAttachments(q.attachments.map((a: any) => ({ mime: a.contentType ?? null, isVoice: false })));
    }
    return { ts: q.id, author, text: this.applyMentions(text, q.mentions) };
  }

  private mentionsSelf(dm: any): boolean {
    return Array.isArray(dm?.mentions) && dm.mentions.some((m: any) => this.store.isSelf(m?.uuid, m?.number));
  }

  private applyMentions(text: string, mentions: any[] | undefined): string {
    if (!text || !Array.isArray(mentions) || !mentions.length) return text;
    const sorted = [...mentions].sort((a, b) => (b.start ?? 0) - (a.start ?? 0));
    let out = text;
    for (const m of sorted) {
      const start = m.start ?? 0;
      const len = m.length ?? 1;
      const who = this.store.contactName(m.uuid, m.number) || m.name || "someone";
      if (start < 0 || start > out.length) continue;
      out = out.slice(0, start) + "@" + who + out.slice(start + len);
    }
    return out.replaceAll(OBJ, "@someone");
  }

  renderBody(dm: any, attachmentCount: number): string {
    if (dm.viewOnce) return "👁 View-once media — open it on your phone";
    let text: string = dm.message ?? "";
    text = this.applyMentions(text, dm.mentions);
    if (text) return text;
    if (dm.sticker) return "🙂 Sticker";
    if (dm.pollCreate) return `📊 Poll: ${dm.pollCreate.question ?? ""}`.trim();
    if (dm.pollVote) return "";
    if (Array.isArray(dm.contacts) && dm.contacts.length) return "👤 Shared contact";
    if (dm.payment) return "💸 Payment";
    if (dm.groupCallUpdate) return "📞 Group call started";
    if (attachmentCount === 0 && Array.isArray(dm.attachments) && dm.attachments.length) return "📎 Attachment (open on phone)";
    return "";
  }

  private prefetch(msgId: string) {
    if (!this.media) return;
    const rows = this.store.db.query("SELECT * FROM attachments WHERE msg_id = ?").all(msgId) as any[];
    for (const a of rows) void this.media.prefetch(a).catch(() => {});
  }
}
