import SwiftUI

/// Bottom of a thread: dictation/Scribble/keyboard field and quick replies.
struct ComposeBar: View {
    let conversationId: String
    @Binding var quoting: Message?

    @Environment(AppStore.self) private var store
    @State private var draft = ""
    /// New identity after a clear, so watchOS shows the empty field instead of the previous buffer.
    @State private var fieldGeneration = 0
    /// Snapshot to clear once the text-input modal closes, if a send already succeeded while it was open.
    @State private var pendingClear: String?
    @State private var sendGeneration = 0
    @FocusState private var fieldFocused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let quote = quoting {
                HStack(spacing: 4) {
                    Image(systemName: "arrowshape.turn.up.left.fill")
                        .font(.system(size: 10))
                    Text(quote.body.isEmpty ? "Attachment" : quote.body)
                        .font(.caption2)
                        .lineLimit(1)
                    Spacer(minLength: 2)
                    Button {
                        quoting = nil
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Cancel reply")
                }
                .foregroundStyle(.secondary)
            }

            TextField("Message", text: $draft)
                .id(fieldGeneration)
                .focused($fieldFocused)
                .submitLabel(.send)
                .onSubmit { send(draft) }
                .onChange(of: fieldFocused) { _, focused in
                    guard !focused else { return }
                    applyPendingClear()
                }

            if !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Button {
                    send(draft)
                } label: {
                    Label("Send", systemImage: "arrow.up.circle.fill")
                        .frame(maxWidth: .infinity)
                }
                .tint(Palette.outgoing)
            }

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(store.quickReplies, id: \.self) { reply in
                        Button {
                            send(reply)
                        } label: {
                            Text(reply)
                                .font(.footnote)
                                .lineLimit(1)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .background(Capsule().fill(Color.gray.opacity(0.3)))
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
    }

    /// watchOS writes the submitted string back onto the binding after `onSubmit`, so clearing
    /// `draft` in the submit handler does not stick. Wait for the relay, then clear only if this
    /// send succeeded and the field still holds the text it had when the send started.
    private func send(_ text: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let snapshot = draft
        let quote = quoting
        pendingClear = nil
        sendGeneration += 1
        let generation = sendGeneration
        Task { @MainActor in
            let accepted = await store.sendText(trimmed, in: conversationId, quote: quote)
            guard generation == sendGeneration else { return }
            guard accepted else { return }
            if quoting?.id == quote?.id {
                quoting = nil
            }
            guard draft == snapshot, snapshot.trimmingCharacters(in: .whitespacesAndNewlines) == trimmed else { return }
            if fieldFocused {
                pendingClear = snapshot
                return
            }
            clearField()
        }
    }

    private func applyPendingClear() {
        guard let pending = pendingClear else { return }
        pendingClear = nil
        guard draft == pending else { return }
        clearField()
    }

    private func clearField() {
        draft = ""
        fieldGeneration += 1
    }
}
