import Foundation

// Mirrors the relay's JSON contract (relay/src/store.ts → *DTO types).

struct Conversation: Codable, Identifiable, Hashable {
    let id: String
    var type: String
    var title: String
    var lastTs: Int64
    var lastPreview: String
    var unreadCount: Int
    var muted: Bool
    var seq: Int64

    var isGroup: Bool { type == "group" }
    var lastDate: Date { Date(timeIntervalSince1970: TimeInterval(lastTs) / 1000) }
}

struct Attachment: Codable, Identifiable, Hashable {
    let id: String
    var kind: String
    var mime: String?
    var filename: String?
    var size: Int?
    var width: Int?
    var height: Int?
    var isVoice: Bool
    var durationMs: Int?

    var isLocal: Bool { id.hasPrefix("local:") }
}

struct Reaction: Codable, Hashable {
    var emoji: String
    var authorName: String
    /// True when this reaction is ours (`author == "self"` on the relay).
    var mine: Bool
}

struct Quote: Codable, Hashable {
    var ts: Int64
    var authorName: String
    var text: String
}

struct Message: Codable, Identifiable, Hashable {
    let id: String
    var convId: String
    var ts: Int64
    var authorName: String?
    var outgoing: Bool
    var body: String
    var quote: Quote?
    /// received | read | sending | sent | delivered | viewed | failed
    var status: String
    var deleted: Bool
    var edited: Bool
    var attachments: [Attachment]
    var reactions: [Reaction]
    var clientId: String?
    var seq: Int64

    var date: Date { Date(timeIntervalSince1970: TimeInterval(ts) / 1000) }
    var isLocal: Bool { id.hasPrefix("local:") }
    var isFailed: Bool { status == "failed" }
    var isSending: Bool { status == "sending" }
    var isVoice: Bool { attachments.first?.isVoice == true }
    var mineReaction: String? { reactions.first(where: \.mine)?.emoji }

    /// Optimistic copy shown while the relay sends it; replaced when the server copy (same clientId) arrives.
    static func local(convId: String, body: String, clientId: String, quote: Quote?, attachments: [Attachment] = []) -> Message {
        Message(
            id: "local:" + clientId,
            convId: convId,
            ts: Int64(Date().timeIntervalSince1970 * 1000),
            authorName: nil,
            outgoing: true,
            body: body,
            quote: quote,
            status: "sending",
            deleted: false,
            edited: false,
            attachments: attachments,
            reactions: [],
            clientId: clientId,
            seq: 0
        )
    }
}

struct SyncResponse: Codable {
    var cursor: Int64
    var reset: Bool
    var more: Bool
    var conversations: [Conversation]
    var messages: [Message]
    var removedConversationIds: [String]
    var removedMessageIds: [String]
}

struct MessagesPage: Codable {
    var messages: [Message]
    var hasMore: Bool
}

struct MessageEnvelope: Codable {
    var message: Message
}

struct ConversationEnvelope: Codable {
    var conversation: Conversation
}

struct ContactHit: Codable, Identifiable, Hashable {
    var recipient: String
    var name: String
    var number: String?
    var id: String { recipient }
}

struct GroupHit: Codable, Identifiable, Hashable {
    var groupId: String
    var name: String
    var memberCount: Int
    var id: String { groupId }
}

struct ContactsResponse: Codable {
    var contacts: [ContactHit]
    var groups: [GroupHit]
}

struct SignalHealth: Codable {
    var connected: Bool
    var linked: Bool
    var lastEventAt: Int64?
    var since: Int64
}

struct PushHealth: Codable {
    var configured: Bool
    var devices: Int
}

struct Health: Codable {
    var ok: Bool
    var version: String
    var signal: SignalHealth
    var push: PushHealth
}

struct APIErrorBody: Codable {
    var error: String
}

struct OKResponse: Codable {
    var ok: Bool
}

struct ReadResult: Codable {
    var ok: Bool
    var marked: Int
    /// Newest incoming message the relay marked read. Newer notifications stay.
    var readThroughTs: Int64?
}
