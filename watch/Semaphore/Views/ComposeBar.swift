import SwiftUI

/// Bottom of a thread: dictation/Scribble/keyboard field, quick replies, voice button.
struct ComposeBar: View {
    let conversationId: String
    @Binding var quoting: Message?
    @Binding var showVoice: Bool

    @Environment(AppStore.self) private var store
    @State private var draft = ""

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
                .submitLabel(.send)
                .onSubmit { send(draft) }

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

            Button {
                showVoice = true
            } label: {
                Label("Voice message", systemImage: "mic.fill")
                    .frame(maxWidth: .infinity)
            }
        }
    }

    private func send(_ text: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let quote = quoting
        quoting = nil
        draft = ""
        Task { await store.sendText(trimmed, in: conversationId, quote: quote) }
    }
}
