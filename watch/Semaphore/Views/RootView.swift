import SwiftUI

enum Route: Hashable {
    case conversation(String)
    case newChat
    case settings
}

struct RootView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.scenePhase) private var scenePhase
    @State private var path: [Route] = []

    var body: some View {
        Group {
            if store.config == nil {
                NavigationStack { SetupView() }
            } else {
                NavigationStack(path: $path) {
                    ConversationListView()
                        .navigationDestination(for: Route.self) { route in
                            switch route {
                            case let .conversation(id):
                                ThreadView(conversationId: id)
                            case .newChat:
                                NewChatView(path: $path)
                            case .settings:
                                SettingsView()
                            }
                        }
                }
            }
        }
        .task {
            store.bootstrap()
            openPendingConversation()
        }
        .onChange(of: store.pendingOpenConversationId) { _, _ in
            openPendingConversation()
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active {
                Task { await store.sync() }
            } else if phase == .background {
                store.saveNow()
            }
        }
    }

    private func openPendingConversation() {
        guard let id = store.pendingOpenConversationId, store.config != nil else { return }
        store.pendingOpenConversationId = nil
        path = [.conversation(id)]
    }
}
