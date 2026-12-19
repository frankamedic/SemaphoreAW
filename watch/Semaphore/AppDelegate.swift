import UserNotifications
import WatchKit

/// App lifecycle: push registration, background refresh, notification categories.
@MainActor
final class AppDelegate: NSObject, WKApplicationDelegate {
    private let notifications = NotificationHandler()

    func applicationDidFinishLaunching() {
        let center = UNUserNotificationCenter.current()
        center.delegate = notifications
        NotificationHandler.registerCategories()
        AppStore.shared.bootstrap()

        Task {
            let granted = (try? await center.requestAuthorization(options: [.alert, .sound, .badge])) ?? false
            if !granted { AppStore.shared.pushStatus = "Notifications are off for Semaphore (Watch Settings → Notifications)" }
            WKApplication.shared().registerForRemoteNotifications()
        }
        scheduleRefresh()
    }

    func applicationDidBecomeActive() {
        Task { await AppStore.shared.sync() }
    }

    func didRegisterForRemoteNotifications(withDeviceToken deviceToken: Data) {
        Task { await AppStore.shared.registerPushToken(deviceToken) }
    }

    func didFailToRegisterForRemoteNotificationsWithError(_ error: Error) {
        AppStore.shared.pushStatus = "Push registration failed: \(error.localizedDescription)"
    }

    func handle(_ backgroundTasks: Set<WKRefreshBackgroundTask>) {
        for task in backgroundTasks {
            if let refresh = task as? WKApplicationRefreshBackgroundTask {
                Task {
                    await AppStore.shared.sync()
                    self.scheduleRefresh()
                    refresh.setTaskCompletedWithSnapshot(false)
                }
            } else {
                task.setTaskCompletedWithSnapshot(false)
            }
        }
    }

    /// Silent push (`content-available`, priority 5). watchOS does not guarantee this
    /// runs: Low Power Mode, an off-wrist watch, a force-quit, or a burst of background
    /// pushes can drop it. Sync reconciliation clears the same conversation on the next wake.
    func didReceiveRemoteNotification(_ userInfo: [AnyHashable: Any]) async -> WKBackgroundFetchResult {
        await AppStore.shared.handleRemoteNotification(userInfo)
        scheduleRefresh()
        return .newData
    }

    /// Keeps the local cache fresh roughly every 30 minutes; push notifications cover the urgent part.
    func scheduleRefresh() {
        WKApplication.shared().scheduleBackgroundRefresh(
            withPreferredDate: Date().addingTimeInterval(30 * 60),
            userInfo: nil
        ) { _ in }
    }
}

/// Notification delegate kept separate from the main-actor app delegate.
final class NotificationHandler: NSObject, UNUserNotificationCenterDelegate {
    static let markReadAction = "MARK_READ"
    static let replyAction = "REPLY"

    static func registerCategories() {
        let reply = UNNotificationAction(identifier: replyAction, title: "Reply", options: [.foreground])
        let markRead = UNNotificationAction(identifier: markReadAction, title: "Mark Read", options: [])
        let message = UNNotificationCategory(identifier: "MESSAGE", actions: [reply, markRead], intentIdentifiers: [], options: [])
        let system = UNNotificationCategory(identifier: "SYSTEM", actions: [], intentIdentifiers: [], options: [])
        UNUserNotificationCenter.current().setNotificationCategories([message, system])
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        let convId = notification.request.content.userInfo["convId"] as? String
        Task { @MainActor in
            let store = AppStore.shared
            let visible = store.visibleConversationId
            Task { await store.sync() }
            if let convId, convId == visible {
                completionHandler([])
            } else {
                completionHandler([.banner, .sound])
            }
        }
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let info = response.notification.request.content.userInfo
        let convId = info["convId"] as? String
        let action = response.actionIdentifier
        Task { @MainActor in
            let store = AppStore.shared
            store.bootstrap()
            if let convId {
                if action == NotificationHandler.markReadAction {
                    await store.markRead(convId, force: true)
                } else {
                    store.pendingOpenConversationId = convId
                    await store.sync()
                }
            }
            completionHandler()
        }
    }
}
