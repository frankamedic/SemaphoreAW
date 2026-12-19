import Foundation
import Observation
import WatchKit

/// Single source of truth for the UI. Mirrors the relay through /v1/sync and holds optimistic sends.
@MainActor
@Observable
final class AppStore {
    static let shared = AppStore()

    // MARK: Observed state

    var config: RelayConfig?
    var conversations: [Conversation] = []
    var messages: [String: [Message]] = [:]
    var hasMoreHistory: [String: Bool] = [:]
    var isSyncing = false
    var lastError: String?
    var lastSyncAt: Date?
    var health: Health?
    var quickReplies: [String] = []
    var visibleConversationId: String?
    var pendingOpenConversationId: String?
    var pushStatus = "Not registered yet"

    // MARK: Private

    @ObservationIgnored private var cursor: Int64 = 0
    @ObservationIgnored private var client: RelayClient?
    @ObservationIgnored private var syncTask: Task<Void, Never>?
    @ObservationIgnored private var saveTask: Task<Void, Never>?
    @ObservationIgnored private var bootstrapped = false
    @ObservationIgnored private var pushToken: Data?
    @ObservationIgnored private var pendingQuoteIds: [String: String] = [:]

    static let defaultQuickReplies = ["👍", "On my way", "Can't talk — text you soon", "Yes", "No", "Thanks!", "❤️"]
    private static let quickRepliesKey = "quickReplies"
    private static let maxMessagesPerConversation = 200

    var api: RelayClient? { client }

    var totalUnread: Int { conversations.reduce(0) { $0 + ($1.muted ? 0 : $1.unreadCount) } }

    // MARK: - Lifecycle

    func bootstrap() {
        guard !bootstrapped else { return }
        bootstrapped = true
        quickReplies = UserDefaults.standard.stringArray(forKey: Self.quickRepliesKey) ?? Self.defaultQuickReplies
        let cfg = RelayConfig.load()
        if let snapshot = Cache.load(), let cfg, snapshot.host == cfg.host {
            cursor = snapshot.cursor
            conversations = snapshot.conversations
            messages = snapshot.messages
            sortConversations()
        }
        if let cfg { configure(cfg, isNew: false) }
    }

    func configure(_ cfg: RelayConfig, isNew: Bool = true) {
        if isNew, config?.host != cfg.host {
            cursor = 0
            conversations = []
            messages = [:]
        }
        config = cfg
        client = RelayClient(config: cfg)
        Task {
            await sync()
            await refreshHealth()
            if let pushToken { await registerPushToken(pushToken) }
        }
    }

    func signOut() {
        RelayConfig.clearKeychain()
        Cache.clear()
        config = nil
        client = nil
        cursor = 0
        conversations = []
        messages = [:]
    }

    // MARK: - Sync

    func sync() async {
        if let running = syncTask {
            await running.value
            return
        }
        let task = Task { await self.performSync() }
        syncTask = task
        await task.value
        syncTask = nil
    }

    func fullResync() async {
        cursor = 0
        await sync()
    }

    private func performSync() async {
        guard let client else { return }
        isSyncing = true
        defer { isSyncing = false }
        do {
            var rounds = 0
            var more = true
            while more, rounds < 10 {
                rounds += 1
                let beforeUnread = unreadSnapshot()
                let response = try await client.sync(cursor: cursor)
                apply(response)
                await reconcileReadNotifications(before: beforeUnread)
                more = response.more
            }
            lastError = nil
            lastSyncAt = Date()
            scheduleSave()
        } catch is CancellationError {
            // view went away; next sync picks up
        } catch {
            lastError = error.localizedDescription
        }
    }

    func refreshHealth() async {
        guard let client else { return }
        do {
            health = try await client.health()
        } catch {
            health = nil
            lastError = error.localizedDescription
        }
    }

    private func apply(_ r: SyncResponse) {
        if r.reset {
            // Keep unsent local messages; everything else comes fresh from the relay.
            var keep: [String: [Message]] = [:]
            for (convId, list) in messages {
                let local = list.filter { $0.isLocal }
                if !local.isEmpty { keep[convId] = local }
            }
            messages = keep
            conversations = []
            hasMoreHistory = [:]
        }
        for c in r.conversations { upsertConversation(c) }
        for m in r.messages { upsertMessage(m) }
        for id in r.removedMessageIds { removeMessage(id: id) }
        for id in r.removedConversationIds {
            conversations.removeAll { $0.id == id }
            messages[id] = nil
        }
        sortConversations()
        cursor = r.cursor
    }

    private func upsertConversation(_ c: Conversation) {
        if let i = conversations.firstIndex(where: { $0.id == c.id }) {
            conversations[i] = c
        } else {
            conversations.append(c)
        }
    }

    private func sortConversations() {
        conversations.sort { a, b in
            if a.lastTs != b.lastTs { return a.lastTs > b.lastTs }
            return a.title < b.title
        }
    }

    private func upsertMessage(_ m: Message) {
        // A message can move threads when the relay merges a phone-number chat into an ACI chat.
        for (convId, list) in messages where convId != m.convId {
            if list.contains(where: { $0.id == m.id }) {
                messages[convId] = list.filter { $0.id != m.id }
            }
        }
        var list = messages[m.convId] ?? []
        if let cid = m.clientId, !m.isLocal {
            list.removeAll { $0.isLocal && $0.clientId == cid }
        }
        if let i = list.firstIndex(where: { $0.id == m.id }) {
            list[i] = m
        } else {
            list.append(m)
        }
        list.sort { $0.ts < $1.ts }
        if list.count > Self.maxMessagesPerConversation {
            list.removeFirst(list.count - Self.maxMessagesPerConversation)
            hasMoreHistory[m.convId] = true
        }
        messages[m.convId] = list
    }

    private func removeMessage(id: String) {
        for (convId, list) in messages where list.contains(where: { $0.id == id }) {
            messages[convId] = list.filter { $0.id != id }
        }
    }

    private func setStatus(_ status: String, messageId: String, convId: String) {
        guard var list = messages[convId], let i = list.firstIndex(where: { $0.id == messageId }) else { return }
        list[i].status = status
        messages[convId] = list
    }

    private func bumpPreview(_ convId: String, preview: String, ts: Int64) {
        guard let i = conversations.firstIndex(where: { $0.id == convId }) else { return }
        conversations[i].lastPreview = preview
        conversations[i].lastTs = max(conversations[i].lastTs, ts)
        sortConversations()
    }

    // MARK: - History

    func openConversation(_ convId: String) async {
        visibleConversationId = convId
        if (messages[convId] ?? []).filter({ !$0.isLocal }).count < 15 {
            await loadOlder(convId, latest: true)
        }
        await markRead(convId)
    }

    func loadOlder(_ convId: String, latest: Bool = false) async {
        guard let client else { return }
        let oldest = latest ? nil : messages[convId]?.first(where: { !$0.isLocal })?.ts
        do {
            let page = try await client.messages(convId: convId, before: oldest, limit: 30)
            for m in page.messages { upsertMessage(m) }
            if !latest || hasMoreHistory[convId] == nil { hasMoreHistory[convId] = page.hasMore }
            scheduleSave()
        } catch is CancellationError {
        } catch {
            lastError = error.localizedDescription
        }
    }

    // MARK: - Sending

    /// `false` when the relay did not accept the message. The compose field uses that to decide whether to clear.
    @discardableResult
    func sendText(_ text: String, in convId: String, quote: Message? = nil) async -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        let clientId = UUID().uuidString.lowercased()
        let q = quote.map { Quote(ts: $0.ts, authorName: $0.outgoing ? "You" : ($0.authorName ?? ""), text: $0.body) }
        let local = Message.local(convId: convId, body: trimmed, clientId: clientId, quote: q)
        if let quote { pendingQuoteIds[clientId] = quote.id }
        upsertMessage(local)
        bumpPreview(convId, preview: "You: " + trimmed, ts: local.ts)
        return await deliverText(local)
    }

    @discardableResult
    private func deliverText(_ local: Message) async -> Bool {
        guard let client, let clientId = local.clientId else { return false }
        setStatus("sending", messageId: local.id, convId: local.convId)
        var accepted = false
        do {
            let sent = try await client.sendText(convId: local.convId, text: local.body, quoteId: pendingQuoteIds[clientId], clientId: clientId)
            pendingQuoteIds[clientId] = nil
            upsertMessage(sent)
            WKInterfaceDevice.current().play(.success)
            accepted = true
        } catch {
            setStatus("failed", messageId: local.id, convId: local.convId)
            lastError = error.localizedDescription
            WKInterfaceDevice.current().play(.failure)
        }
        scheduleSave()
        return accepted
    }

    func sendVoice(fileURL: URL, durationMs: Int, in convId: String) async {
        let clientId = UUID().uuidString.lowercased()
        let dest = Cache.pendingVoiceURL(clientId)
        try? FileManager.default.removeItem(at: dest)
        do {
            try FileManager.default.moveItem(at: fileURL, to: dest)
        } catch {
            lastError = "Couldn't save the recording: \(error.localizedDescription)"
            return
        }
        let att = Attachment(id: "local:" + clientId, kind: "audio", mime: "audio/mp4", filename: nil, size: nil, width: nil, height: nil, isVoice: true, durationMs: durationMs)
        let local = Message.local(convId: convId, body: "", clientId: clientId, quote: nil, attachments: [att])
        upsertMessage(local)
        bumpPreview(convId, preview: "You: 🎤 Voice message", ts: local.ts)
        await deliverVoice(local)
    }

    private func deliverVoice(_ local: Message) async {
        guard let client, let clientId = local.clientId else { return }
        let file = Cache.pendingVoiceURL(clientId)
        guard FileManager.default.fileExists(atPath: file.path) else {
            setStatus("failed", messageId: local.id, convId: local.convId)
            lastError = "The recording is gone; record it again."
            return
        }
        setStatus("sending", messageId: local.id, convId: local.convId)
        do {
            let sent = try await client.sendVoice(convId: local.convId, fileURL: file, durationMs: local.attachments.first?.durationMs ?? 0, clientId: clientId)
            if let att = sent.attachments.first { await MediaLoader.shared.adoptAudio(from: file, attachmentId: att.id) }
            try? FileManager.default.removeItem(at: file)
            upsertMessage(sent)
            WKInterfaceDevice.current().play(.success)
        } catch {
            setStatus("failed", messageId: local.id, convId: local.convId)
            lastError = error.localizedDescription
            WKInterfaceDevice.current().play(.failure)
        }
        scheduleSave()
    }

    /// Optimistic reaction. Tapping the emoji we already used sends `remove`; any other emoji replaces it.
    /// A relay error puts the previous reactions back — nothing is left stored as failed.
    func react(_ emoji: String, to message: Message) async {
        guard let client, !message.isLocal, !message.deleted, !message.isSending else { return }
        let previous = message.reactions
        let removing = previous.contains { $0.mine && $0.emoji == emoji }
        var optimistic = previous.filter { !$0.mine }
        if !removing {
            optimistic.append(Reaction(emoji: emoji, authorName: "You", mine: true))
        }
        replaceReactions(optimistic, messageId: message.id, convId: message.convId)
        do {
            let updated = try await client.react(convId: message.convId, messageId: message.id, emoji: emoji, remove: removing)
            upsertMessage(updated)
            WKInterfaceDevice.current().play(.success)
        } catch {
            replaceReactions(previous, messageId: message.id, convId: message.convId)
            lastError = error.localizedDescription
            WKInterfaceDevice.current().play(.failure)
        }
        scheduleSave()
    }

    private func replaceReactions(_ reactions: [Reaction], messageId: String, convId: String) {
        guard var list = messages[convId], let i = list.firstIndex(where: { $0.id == messageId }) else { return }
        list[i].reactions = reactions
        messages[convId] = list
    }

    func retry(_ message: Message) async {
        guard message.isLocal, message.isFailed else { return }
        if message.isVoice {
            await deliverVoice(message)
        } else {
            await deliverText(message)
        }
    }

    func discard(_ message: Message) {
        guard message.isLocal else { return }
        if let cid = message.clientId { try? FileManager.default.removeItem(at: Cache.pendingVoiceURL(cid)) }
        removeMessage(id: message.id)
        scheduleSave()
    }

    // MARK: - Read state, mute

    func markRead(_ convId: String, force: Bool = false) async {
        guard let client else { return }
        var needsPost = true
        if let i = conversations.firstIndex(where: { $0.id == convId }) {
            if conversations[i].unreadCount > 0 || force {
                conversations[i].unreadCount = 0
            } else {
                needsPost = false
            }
        }
        // Prefer the relay's boundary. A local optimistic send uses the watch clock and
        // must not extend the window far enough to remove a message that is still unread.
        let through: Int64
        if needsPost {
            do {
                let result = try await client.markRead(convId: convId)
                through = result.readThroughTs ?? localReadThroughTs(convId)
            } catch {
                through = localReadThroughTs(convId)
            }
        } else {
            through = localReadThroughTs(convId)
        }
        guard through > 0 else { return }
        await NotificationClearing.clear(convId: convId, readThroughTs: through)
    }

    /// Silent clear from the relay, then a sync so the thread list matches.
    /// If watchOS never delivers the push, `reconcileReadNotifications` does the same work on the next wake.
    func handleRemoteNotification(_ userInfo: [AnyHashable: Any]) async {
        bootstrap()
        if (userInfo["intent"] as? String) == "clear-notifications",
           let convId = userInfo["convId"] as? String,
           let through = NotificationClearing.timestamp(userInfo["readThroughTs"]),
           through > 0 {
            await NotificationClearing.clear(convId: convId, readThroughTs: through)
        }
        await sync()
    }

    private func unreadSnapshot() -> [String: Int] {
        var snapshot: [String: Int] = [:]
        snapshot.reserveCapacity(conversations.count)
        for conversation in conversations { snapshot[conversation.id] = conversation.unreadCount }
        return snapshot
    }

    /// Unread dropped. Remove this conversation's notifications up to the messages we know are read.
    /// A notification newer than that boundary, or for any other conversation, stays.
    private func reconcileReadNotifications(before: [String: Int]) async {
        for conv in conversations {
            let previous = before[conv.id] ?? 0
            guard previous > conv.unreadCount else { continue }
            guard let through = clearBoundary(convId: conv.id, fullyRead: conv.unreadCount == 0) else { continue }
            await NotificationClearing.clear(convId: conv.id, readThroughTs: through)
        }
    }

    /// Fully read: newest message we have. Partially read: just before the oldest message that is still unread.
    /// If unread remains but those messages are not in the cache, return nil rather than guess.
    private func clearBoundary(convId: String, fullyRead: Bool) -> Int64? {
        if !fullyRead {
            let unreadTs = (messages[convId] ?? []).compactMap { message -> Int64? in
                guard !message.outgoing, !message.isLocal, message.status == "received", !message.deleted else { return nil }
                return message.ts
            }
            guard let oldestUnread = unreadTs.min(), oldestUnread > 0 else { return nil }
            return oldestUnread - 1
        }
        let through = localReadThroughTs(convId)
        return through > 0 ? through : nil
    }

    private func localReadThroughTs(_ convId: String) -> Int64 {
        let synced = (messages[convId] ?? []).filter { !$0.isLocal }.map(\.ts).max() ?? 0
        let convTs = conversations.first(where: { $0.id == convId })?.lastTs ?? 0
        return max(synced, convTs)
    }

    func setMuted(_ convId: String, muted: Bool) async {
        guard let client else { return }
        do {
            let updated = try await client.setMuted(convId: convId, muted: muted)
            upsertConversation(updated)
        } catch {
            lastError = error.localizedDescription
        }
    }

    // MARK: - New chats

    func searchContacts(_ query: String) async -> ContactsResponse? {
        guard let client else { return nil }
        do {
            return try await client.contacts(query: query)
        } catch is CancellationError {
            return nil
        } catch {
            lastError = error.localizedDescription
            return nil
        }
    }

    func startConversation(recipient: String? = nil, groupId: String? = nil) async -> Conversation? {
        guard let client else { return nil }
        do {
            let c = try await client.createConversation(recipient: recipient, groupId: groupId)
            upsertConversation(c)
            sortConversations()
            return c
        } catch {
            lastError = error.localizedDescription
            return nil
        }
    }

    // MARK: - Push

    func registerPushToken(_ token: Data) async {
        pushToken = token
        guard let client else { return }
        let hex = token.map { String(format: "%02x", $0) }.joined()
        #if DEBUG
        let env = "sandbox"
        #else
        let env = "production"
        #endif
        do {
            try await client.registerDevice(token: hex, env: env)
            pushStatus = "Registered (\(env))"
        } catch {
            pushStatus = "Couldn't register with relay: \(error.localizedDescription)"
        }
    }

    // MARK: - Quick replies

    func addQuickReply(_ text: String) {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty, !quickReplies.contains(t) else { return }
        quickReplies.append(t)
        UserDefaults.standard.set(quickReplies, forKey: Self.quickRepliesKey)
    }

    func removeQuickReplies(at offsets: IndexSet) {
        for index in offsets.sorted(by: >) where quickReplies.indices.contains(index) {
            quickReplies.remove(at: index)
        }
        UserDefaults.standard.set(quickReplies, forKey: Self.quickRepliesKey)
    }

    func resetQuickReplies() {
        quickReplies = Self.defaultQuickReplies
        UserDefaults.standard.set(quickReplies, forKey: Self.quickRepliesKey)
    }

    // MARK: - Persistence

    private func scheduleSave() {
        saveTask?.cancel()
        saveTask = Task {
            try? await Task.sleep(nanoseconds: 700_000_000)
            if Task.isCancelled { return }
            self.saveNow()
        }
    }

    func saveNow() {
        guard let host = config?.host else { return }
        var trimmed: [String: [Message]] = [:]
        for (convId, list) in messages {
            let keep = list.filter { !$0.isSending }
            trimmed[convId] = Array(keep.suffix(50))
        }
        Cache.save(CacheSnapshot(host: host, cursor: cursor, conversations: conversations, messages: trimmed))
    }
}
