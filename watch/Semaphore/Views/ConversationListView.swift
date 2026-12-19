import SwiftUI

struct ConversationListView: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        List {
            if let error = store.lastError {
                ErrorBanner(text: error) {
                    store.lastError = nil
                    Task { await store.sync() }
                }
            }
            if let health = store.health, !health.signal.linked {
                ErrorBanner(text: "Signal isn't linked on the Mac yet. Open http://127.0.0.1:8788/link there.")
            } else if let health = store.health, !health.signal.connected {
                ErrorBanner(text: "The Mac lost its Signal connection. Messages will catch up when it's back.") {
                    Task { await store.refreshHealth() }
                }
            }
            if store.conversations.isEmpty {
                emptyState
            }
            ForEach(store.conversations) { conversation in
                NavigationLink(value: Route.conversation(conversation.id)) {
                    ConversationRow(conversation: conversation)
                }
                // Muted chats send no notifications; a muted group still notifies when you're @-mentioned.
                .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                    Button {
                        Task { await store.setMuted(conversation.id, muted: !conversation.muted) }
                    } label: {
                        Label(conversation.muted ? "Unmute" : "Mute", systemImage: conversation.muted ? "bell.fill" : "bell.slash.fill")
                    }
                    .tint(conversation.muted ? .blue : .gray)
                }
            }
        }
        .navigationTitle("Signal")
        .toolbar {
            ToolbarItem(placement: .topBarLeading) {
                NavigationLink(value: Route.settings) {
                    Image(systemName: "gearshape")
                }
                .accessibilityLabel("Settings")
            }
            ToolbarItem(placement: .topBarTrailing) {
                NavigationLink(value: Route.newChat) {
                    Image(systemName: "square.and.pencil")
                }
                .accessibilityLabel("New chat")
            }
        }
        .refreshable {
            await store.sync()
        }
        .task {
            await store.sync()
            if store.health == nil { await store.refreshHealth() }
        }
    }

    @ViewBuilder
    private var emptyState: some View {
        VStack(spacing: 6) {
            if store.isSyncing {
                ProgressView()
                Text("Syncing…").font(.footnote).foregroundStyle(.secondary)
            } else {
                Image(systemName: "bubble.left.and.bubble.right")
                    .font(.title3)
                    .foregroundStyle(.secondary)
                Text("No conversations yet. New messages show up here.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            }
        }
        .frame(maxWidth: .infinity)
        .listRowBackground(Color.clear)
    }
}

struct ConversationRow: View {
    let conversation: Conversation

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            Avatar(title: conversation.title, isGroup: conversation.isGroup)
                .frame(width: 26, height: 26)
                .padding(.top, 2)
            VStack(alignment: .leading, spacing: 1) {
                HStack(alignment: .firstTextBaseline, spacing: 4) {
                    Text(conversation.title)
                        .font(.system(.headline, design: .rounded))
                        .fontWeight(conversation.unreadCount > 0 ? Font.Weight.bold : Font.Weight.semibold)
                        .lineLimit(1)
                    Spacer(minLength: 2)
                    if conversation.muted {
                        Image(systemName: "bell.slash.fill")
                            .font(.system(size: 9))
                            .foregroundStyle(.secondary)
                    }
                    if conversation.lastTs > 0 {
                        Text(TimeLabel.short(conversation.lastDate))
                            .font(.caption2)
                            .foregroundStyle(conversation.unreadCount > 0 ? Palette.outgoing : Color.secondary)
                    }
                }
                HStack(alignment: .top, spacing: 4) {
                    Text(conversation.lastPreview.isEmpty ? " " : conversation.lastPreview)
                        .font(.footnote)
                        .foregroundStyle(conversation.unreadCount > 0 ? Color.primary : Color.secondary)
                        .lineLimit(2)
                    Spacer(minLength: 0)
                    if conversation.unreadCount > 0 {
                        Text("\(conversation.unreadCount)")
                            .font(.system(size: 11, weight: .bold, design: .rounded))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(Capsule().fill(Palette.outgoing))
                    }
                }
            }
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .combine)
    }
}
