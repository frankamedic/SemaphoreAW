import SwiftUI
import WatchKit

struct SettingsView: View {
    @Environment(AppStore.self) private var store
    @State private var newReply = ""
    @State private var checking = false

    var body: some View {
        List {
            Section("Relay") {
                row("Host", store.config?.displayHost ?? "—")
                if let health = store.health {
                    row("Signal", health.signal.linked ? (health.signal.connected ? "Connected" : "Disconnected") : "Not linked")
                    row("Push", health.push.configured ? "\(health.push.devices) device(s)" : "Not set up on Mac")
                    row("Relay", "v\(health.version)")
                } else {
                    row("Status", checking ? "Checking…" : "Unknown")
                }
                if let last = store.lastSyncAt {
                    row("Last sync", TimeLabel.short(last))
                }
                Button(checking ? "Checking…" : "Check connection") {
                    Task {
                        checking = true
                        await store.refreshHealth()
                        await store.sync()
                        checking = false
                    }
                }
                .disabled(checking)
            }

            Section("Notifications") {
                Text(store.pushStatus)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                Button("Register again") {
                    WKApplication.shared().registerForRemoteNotifications()
                }
            }

            Section("Quick replies") {
                ForEach(store.quickReplies, id: \.self) { reply in
                    Text(reply)
                }
                .onDelete { offsets in
                    store.removeQuickReplies(at: offsets)
                }
                TextField("Add a reply", text: $newReply)
                    .onSubmit {
                        store.addQuickReply(newReply)
                        newReply = ""
                    }
                Button("Reset to defaults") {
                    store.resetQuickReplies()
                }
            }

            Section {
                Button("Re-sync everything") {
                    Task { await store.fullResync() }
                }
                if RelayConfig.isManual {
                    Button("Sign out", role: .destructive) {
                        store.signOut()
                    }
                }
            } footer: {
                Text("The last 50 messages per chat are cached on the watch. The full history lives on your Mac.")
                    .font(.caption2)
            }
        }
        .navigationTitle("Settings")
        .task {
            if store.health == nil {
                checking = true
                await store.refreshHealth()
                checking = false
            }
        }
    }

    private func row(_ label: String, _ value: String) -> some View {
        HStack {
            Text(label)
            Spacer(minLength: 4)
            Text(value)
                .foregroundStyle(.secondary)
                .lineLimit(1)
                .minimumScaleFactor(0.7)
        }
        .font(.footnote)
    }
}
