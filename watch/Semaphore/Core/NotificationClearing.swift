import UserNotifications

/// Removes delivered notifications for a single conversation.
///
/// Alert pushes set `aps.thread-id` and `convId` to the conversation id, plus `msgTs`
/// (the Signal timestamp of the event). A clear only removes notifications at or
/// before `readThroughTs`, so a read of an older message cannot eat a newer alert.
///
/// watchOS does not promise the silent push that carries this clear. Low Power Mode,
/// an off-wrist watch, a force-quit, or a burst of background pushes can drop it.
/// The next sync (launch, foreground, push, or the 30-minute refresh) repeats the
/// same removal for chats whose unread count fell.
enum NotificationClearing {
    /// `nil` when the notification has no timestamp. Those are left in place so a
    /// clear cannot guess and remove something newer.
    static func eventTimestamp(_ userInfo: [AnyHashable: Any]) -> Int64? {
        if let ts = timestamp(userInfo["msgTs"]) { return ts }
        if let msgId = userInfo["msgId"] as? String, let colon = msgId.lastIndex(of: ":") {
            let suffix = msgId[msgId.index(after: colon)...]
            return Int64(suffix)
        }
        return nil
    }

    static func timestamp(_ value: Any?) -> Int64? {
        switch value {
        case let n as Int64:
            return n
        case let n as Int:
            return Int64(n)
        case let n as NSNumber:
            return n.int64Value
        case let s as String:
            return Int64(s)
        case let d as Double where d.isFinite:
            return Int64(d)
        default:
            return nil
        }
    }

    static func belongsToConversation(_ note: UNNotification, convId: String) -> Bool {
        if note.request.content.threadIdentifier == convId { return true }
        if let id = note.request.content.userInfo["convId"] as? String, id == convId { return true }
        return false
    }

    /// Identifiers to pass to `removeDeliveredNotifications`. Never every delivered notification.
    static func identifiersToRemove(from delivered: [UNNotification], convId: String, readThroughTs: Int64) -> [String] {
        guard !convId.isEmpty, readThroughTs > 0 else { return [] }
        return delivered.compactMap { note in
            guard belongsToConversation(note, convId: convId) else { return nil }
            guard let ts = eventTimestamp(note.request.content.userInfo), ts <= readThroughTs else { return nil }
            return note.request.identifier
        }
    }

    @MainActor
    static func clear(convId: String, readThroughTs: Int64) async {
        let center = UNUserNotificationCenter.current()
        let delivered = await center.deliveredNotifications()
        let ids = identifiersToRemove(from: delivered, convId: convId, readThroughTs: readThroughTs)
        guard !ids.isEmpty else { return }
        center.removeDeliveredNotifications(withIdentifiers: ids)
    }
}
