import SwiftUI

struct ThreadView: View {
    let conversationId: String

    @Environment(AppStore.self) private var store
    @State private var quoting: Message?
    @State private var actionTarget: Message?
    @State private var showActions = false
    @State private var reactionTarget: Message?
    @State private var showReactions = false
    @State private var showVoice = false
    @State private var loadingOlder = false

    private var conversation: Conversation? {
        store.conversations.first { $0.id == conversationId }
    }

    private var thread: [Message] {
        store.messages[conversationId] ?? []
    }

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 6) {
                    if store.hasMoreHistory[conversationId] != false && thread.count >= 15 {
                        Button {
                            Task {
                                loadingOlder = true
                                await store.loadOlder(conversationId)
                                loadingOlder = false
                            }
                        } label: {
                            Text(loadingOlder ? "Loading…" : "Earlier messages")
                                .font(.footnote)
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.plain)
                        .foregroundStyle(Palette.outgoing)
                        .disabled(loadingOlder)
                    }
                    if thread.isEmpty {
                        Text(store.isSyncing ? "Loading…" : "No messages yet. Say hi.")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 8)
                    }
                    ForEach(thread) { message in
                        messageRow(message)
                    }
                    if let error = store.lastError {
                        ErrorBanner(text: error) { store.lastError = nil }
                    }
                    ComposeBar(conversationId: conversationId, quoting: $quoting)
                        .id("compose")
                        .padding(.top, 4)
                }
                .padding(.horizontal, 2)
            }
            .onAppear {
                proxy.scrollTo("compose", anchor: .bottom)
            }
            .onChange(of: thread.last?.id) { _, _ in
                withAnimation(.easeOut(duration: 0.2)) {
                    proxy.scrollTo("compose", anchor: .bottom)
                }
                if store.visibleConversationId == conversationId, thread.last?.outgoing == false {
                    Task { await store.markRead(conversationId) }
                }
            }
        }
        .navigationTitle(conversation?.title ?? "")
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    showVoice = true
                } label: {
                    Image(systemName: "mic.fill")
                }
                .accessibilityLabel("Record voice message")
            }
        }
        .sheet(isPresented: $showVoice) {
            VoiceRecordView(conversationId: conversationId)
        }
        .confirmationDialog("React", isPresented: $showReactions, titleVisibility: .visible, presenting: reactionTarget) { message in
            ForEach(Self.reactionEmojis, id: \.self) { emoji in
                Button(message.mineReaction == emoji ? "\(emoji) Remove" : emoji) {
                    Task { await store.react(emoji, to: message) }
                }
            }
            Button("Cancel", role: .cancel) {}
        } message: { _ in
            EmptyView()
        }
        .confirmationDialog("Message", isPresented: $showActions, presenting: actionTarget) { message in
            if message.isLocal && message.isFailed {
                Button("Retry") { Task { await store.retry(message) } }
                Button("Delete", role: .destructive) { store.discard(message) }
            } else {
                Button("Reply") { quoting = message }
            }
            Button("Cancel", role: .cancel) {}
        } message: { message in
            Text(message.body.isEmpty ? (message.isVoice ? "Voice message" : "Attachment") : message.body)
        }
        .task {
            await store.openConversation(conversationId)
        }
        .onDisappear {
            if store.visibleConversationId == conversationId {
                store.visibleConversationId = nil
            }
            VoicePlayer.shared.stop()
        }
    }

    /// Signal iOS quick reactions. A custom emoji picker is not offered.
    private static let reactionEmojis = ["❤️", "👍", "👎", "😂", "😮", "😢", "🙏"]

    /// watchOS only presents a context menu attached to the top-level view, so a menu on
    /// each bubble never opens and no reaction is sent. Long press uses the same
    /// confirmation dialog as reply/retry. The tap recognizer is what lets the scroll view
    /// keep the drag; a raw LongPressGesture would take it.
    @ViewBuilder
    private func messageRow(_ message: Message) -> some View {
        MessageBubble(message: message, showSender: conversation?.isGroup ?? false)
            .id(message.id)
            .contentShape(Rectangle())
            .onTapGesture { tapped(message) }
            .onLongPressGesture(minimumDuration: 0.5) { react(message) }
    }

    private func canReact(_ message: Message) -> Bool {
        !message.deleted && !message.isLocal && !message.isSending
    }

    private func react(_ message: Message) {
        guard canReact(message) else { return }
        reactionTarget = message
        showReactions = true
    }

    private func tapped(_ message: Message) {
        if message.deleted || message.isSending { return }
        if message.outgoing && !(message.isLocal && message.isFailed) { return }
        actionTarget = message
        showActions = true
    }
}

struct MessageBubble: View {
    let message: Message
    let showSender: Bool

    var body: some View {
        HStack(alignment: .bottom, spacing: 0) {
            if message.outgoing { Spacer(minLength: 18) }
            VStack(alignment: message.outgoing ? .trailing : .leading, spacing: 2) {
                if showSender, !message.outgoing, let name = message.authorName {
                    Text(name)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(Palette.color(for: name))
                        .lineLimit(1)
                        .padding(.horizontal, 4)
                }
                bubble
                footer
            }
            if !message.outgoing { Spacer(minLength: 18) }
        }
    }

    private var bubble: some View {
        VStack(alignment: .leading, spacing: 4) {
            if let quote = message.quote {
                QuoteView(quote: quote, outgoing: message.outgoing)
            }
            if message.deleted {
                Text("This message was deleted")
                    .italic()
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            } else {
                ForEach(message.attachments) { attachment in
                    AttachmentView(attachment: attachment, outgoing: message.outgoing)
                }
                if !message.body.isEmpty {
                    Text(message.body)
                        .font(.body)
                        .foregroundStyle(message.outgoing ? Color.white : Color.primary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .padding(.horizontal, 9)
        .padding(.vertical, 6)
        .background(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .fill(message.outgoing ? Palette.outgoing.opacity(message.isLocal ? 0.6 : 1) : Palette.incoming)
        )
    }

    private var footer: some View {
        HStack(spacing: 3) {
            if !message.reactions.isEmpty {
                Text(message.reactions.map(\.emoji).joined())
                    .font(.system(size: 11))
            }
            if message.edited {
                Text("edited")
            }
            Text(TimeLabel.clock(message.date))
            if message.outgoing {
                StatusIcon(status: message.status)
            }
        }
        .font(.system(size: 10))
        .foregroundStyle(message.isFailed ? Color.red : Color.secondary)
        .padding(.horizontal, 4)
    }
}

struct StatusIcon: View {
    let status: String

    var body: some View {
        switch status {
        case "sending":
            Image(systemName: "clock")
        case "sent":
            Image(systemName: "checkmark")
        case "delivered":
            Image(systemName: "checkmark.circle")
        case "read", "viewed":
            Image(systemName: "checkmark.circle.fill")
        case "failed":
            Label("Tap to retry", systemImage: "exclamationmark.circle.fill")
                .labelStyle(.titleAndIcon)
        default:
            EmptyView()
        }
    }
}

struct QuoteView: View {
    let quote: Quote
    let outgoing: Bool

    var body: some View {
        HStack(spacing: 4) {
            RoundedRectangle(cornerRadius: 1)
                .fill(outgoing ? Color.white.opacity(0.8) : Palette.color(for: quote.authorName))
                .frame(width: 2)
            VStack(alignment: .leading, spacing: 0) {
                Text(quote.authorName)
                    .font(.caption2.weight(.semibold))
                Text(quote.text.isEmpty ? "Attachment" : quote.text)
                    .font(.caption2)
                    .lineLimit(2)
            }
            .foregroundStyle(outgoing ? Color.white.opacity(0.9) : Color.secondary)
        }
        .fixedSize(horizontal: false, vertical: true)
    }
}
