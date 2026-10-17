import SwiftUI

struct NewChatView: View {
    @Binding var path: [Route]

    @Environment(AppStore.self) private var store
    @State private var query = ""
    @State private var results: ContactsResponse?
    @State private var opening = false

    var body: some View {
        List {
            TextField("Name or number", text: $query)
                .autocorrectionDisabled()

            if looksLikePhoneNumber(query) {
                Button {
                    Task { await open(recipient: query) }
                } label: {
                    Label("Message \(query)", systemImage: "message.fill")
                }
            }

            if let results {
                if results.contacts.isEmpty && results.groups.isEmpty {
                    Text(query.isEmpty ? "No contacts synced yet." : "No matches.")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
                if !results.contacts.isEmpty {
                    Section("People") {
                        ForEach(results.contacts) { contact in
                            Button {
                                Task { await open(recipient: contact.recipient) }
                            } label: {
                                HStack(spacing: 8) {
                                    Avatar(title: contact.name, isGroup: false)
                                        .frame(width: 24, height: 24)
                                    VStack(alignment: .leading, spacing: 0) {
                                        Text(contact.name).lineLimit(1)
                                        if let number = contact.number {
                                            Text(number).font(.caption2).foregroundStyle(.secondary)
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                if !results.groups.isEmpty {
                    Section("Groups") {
                        ForEach(results.groups) { group in
                            Button {
                                Task { await open(groupId: group.groupId) }
                            } label: {
                                HStack(spacing: 8) {
                                    Avatar(title: group.name, isGroup: true)
                                        .frame(width: 24, height: 24)
                                    VStack(alignment: .leading, spacing: 0) {
                                        Text(group.name).lineLimit(1)
                                        Text("\(group.memberCount) members").font(.caption2).foregroundStyle(.secondary)
                                    }
                                }
                            }
                        }
                    }
                }
            } else {
                ProgressView().frame(maxWidth: .infinity)
            }
        }
        .navigationTitle("New Chat")
        .disabled(opening)
        .task(id: query) {
            if !query.isEmpty {
                try? await Task.sleep(nanoseconds: 300_000_000)
                if Task.isCancelled { return }
            }
            let found = await store.searchContacts(query)
            if !Task.isCancelled, let found { results = found }
        }
    }

    private func looksLikePhoneNumber(_ s: String) -> Bool {
        let digits = s.filter(\.isNumber)
        let allowed = s.allSatisfy { $0.isNumber || " +-().".contains($0) }
        return allowed && digits.count >= 7
    }

    private func open(recipient: String? = nil, groupId: String? = nil) async {
        opening = true
        defer { opening = false }
        if let conversation = await store.startConversation(recipient: recipient, groupId: groupId) {
            path = [.conversation(conversation.id)]
        }
    }
}
