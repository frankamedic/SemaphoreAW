import SwiftUI

@main
struct SemaphoreApp: App {
    @WKApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(AppStore.shared)
        }
    }
}
