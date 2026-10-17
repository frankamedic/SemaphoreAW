import SwiftUI

/// Fallback when the app was built without Config.xcconfig. Normally scripts/watch.sh bakes the config in.
struct SetupView: View {
    @Environment(AppStore.self) private var store
    @State private var host = ""
    @State private var token = ""
    @State private var cfId = ""
    @State private var cfSecret = ""
    @State private var connecting = false
    @State private var result: String?

    var body: some View {
        List {
            Text("Easiest: run scripts/watch.sh on the Mac and rebuild. Or enter the relay details here.")
                .font(.footnote)
                .foregroundStyle(.secondary)
            TextField("Host (semaphore.example.com)", text: $host)
                .autocorrectionDisabled()
            SecureField("Token", text: $token)
            TextField("CF Access client ID (optional)", text: $cfId)
                .autocorrectionDisabled()
            SecureField("CF Access secret (optional)", text: $cfSecret)
            Button(connecting ? "Connecting…" : "Connect") {
                Task { await connect() }
            }
            .disabled(connecting || host.isEmpty || token.count < 32)
            if let result {
                Text(result)
                    .font(.footnote)
                    .foregroundStyle(.red)
            }
        }
        .navigationTitle("Setup")
    }

    private func connect() async {
        let cfg = RelayConfig(
            host: host.trimmingCharacters(in: .whitespacesAndNewlines),
            token: token.trimmingCharacters(in: .whitespacesAndNewlines),
            cfClientId: cfId.trimmingCharacters(in: .whitespacesAndNewlines),
            cfClientSecret: cfSecret.trimmingCharacters(in: .whitespacesAndNewlines)
        )
        connecting = true
        defer { connecting = false }
        do {
            _ = try await RelayClient(config: cfg).health()
            cfg.saveToKeychain()
            result = nil
            store.configure(cfg)
        } catch {
            result = error.localizedDescription
        }
    }
}
