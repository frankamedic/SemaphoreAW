// Envelopes shaped exactly like signal-cli 0.14.x JSON output (JsonMessageEnvelope and friends).
// Field names come from signal-cli's src/main/java/org/asamk/signal/json/*.java.

export const SELF = { number: "+16185550100", aci: "00000000-0000-4000-8000-000000000001" };
export const ALICE = { number: "+16185550111", uuid: "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa", name: "Alice Smith" };
export const BOB = { number: "+16185550122", uuid: "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb", name: "Bob Jones" };
export const GROUP = { id: "R3JvdXBJZEZvclRlc3RpbmcrLz0=", name: "Climbing Crew" };

function base(from: { number: string; uuid: string; name: string }, ts: number) {
  return {
    source: from.number,
    sourceNumber: from.number,
    sourceUuid: from.uuid,
    sourceName: from.name,
    sourceDevice: 1,
    timestamp: ts,
    serverReceivedTimestamp: ts + 50,
    serverDeliveredTimestamp: ts + 60,
  };
}

export function text(from: typeof ALICE, ts: number, message: string, extra: Record<string, unknown> = {}) {
  return {
    ...base(from, ts),
    dataMessage: { timestamp: ts, message, expiresInSeconds: 0, viewOnce: false, ...extra },
  };
}

export function groupText(from: typeof ALICE, ts: number, message: string, extra: Record<string, unknown> = {}) {
  return text(from, ts, message, { groupInfo: { groupId: GROUP.id, groupName: GROUP.name, revision: 3, type: "DELIVER" }, ...extra });
}

export function voice(from: typeof ALICE, ts: number, attId: string) {
  return {
    ...base(from, ts),
    dataMessage: {
      timestamp: ts,
      message: null,
      expiresInSeconds: 0,
      viewOnce: false,
      attachments: [{ contentType: "audio/aac", filename: null, id: attId, size: 4096, width: null, height: null, caption: null, uploadTimestamp: ts, isVoiceNote: true }],
    },
  };
}

export function image(from: typeof ALICE, ts: number, attId: string) {
  return {
    ...base(from, ts),
    dataMessage: {
      timestamp: ts,
      message: "look at this",
      expiresInSeconds: 0,
      viewOnce: false,
      attachments: [{ contentType: "image/jpeg", filename: "IMG_0001.jpg", id: attId, size: 2048, width: 640, height: 480, caption: null, uploadTimestamp: ts, isVoiceNote: false }],
    },
  };
}

export function sentSync(ts: number, to: typeof ALICE, message: string) {
  return {
    source: SELF.number,
    sourceNumber: SELF.number,
    sourceUuid: SELF.aci,
    sourceName: "You",
    sourceDevice: 1,
    timestamp: ts,
    serverReceivedTimestamp: ts + 10,
    serverDeliveredTimestamp: ts + 20,
    syncMessage: {
      sentMessage: {
        destination: to.number,
        destinationNumber: to.number,
        destinationUuid: to.uuid,
        timestamp: ts,
        message,
        expiresInSeconds: 0,
        viewOnce: false,
      },
    },
  };
}

export function readSync(ts: number, sender: typeof ALICE, messageTs: number) {
  return {
    source: SELF.number,
    sourceNumber: SELF.number,
    sourceUuid: SELF.aci,
    sourceName: "You",
    sourceDevice: 1,
    timestamp: ts,
    serverReceivedTimestamp: ts,
    serverDeliveredTimestamp: ts,
    syncMessage: { readMessages: [{ sender: sender.number, senderNumber: sender.number, senderUuid: sender.uuid, timestamp: messageTs }] },
  };
}

export function receipt(from: typeof ALICE, ts: number, kind: "delivery" | "read", timestamps: number[]) {
  return {
    ...base(from, ts),
    receiptMessage: { when: ts, isDelivery: kind === "delivery", isRead: kind === "read", isViewed: false, timestamps },
  };
}

export function reaction(from: typeof ALICE, ts: number, emoji: string, target: { uuid: string; number: string }, targetTs: number, isRemove = false) {
  return {
    ...base(from, ts),
    dataMessage: {
      timestamp: ts,
      message: null,
      expiresInSeconds: 0,
      viewOnce: false,
      reaction: { emoji, targetAuthor: target.number, targetAuthorNumber: target.number, targetAuthorUuid: target.uuid, targetSentTimestamp: targetTs, isRemove },
    },
  };
}

export function remoteDelete(from: typeof ALICE, ts: number, targetTs: number) {
  return {
    ...base(from, ts),
    dataMessage: { timestamp: ts, message: null, expiresInSeconds: 0, viewOnce: false, remoteDelete: { targetTimestamp: targetTs, timestamp: targetTs } },
  };
}

export function edit(from: typeof ALICE, ts: number, targetTs: number, message: string, group = false) {
  return {
    ...base(from, ts),
    editMessage: {
      targetSentTimestamp: targetTs,
      dataMessage: {
        timestamp: ts,
        message,
        expiresInSeconds: 0,
        viewOnce: false,
        ...(group ? { groupInfo: { groupId: GROUP.id, groupName: GROUP.name, revision: 3, type: "DELIVER" } } : {}),
      },
    },
  };
}

export function typing(from: typeof ALICE, ts: number) {
  return { ...base(from, ts), typingMessage: { action: "STARTED", timestamp: ts } };
}
