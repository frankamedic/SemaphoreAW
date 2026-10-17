import Foundation
import Security

/// Where the relay lives and how to authenticate. Normally baked in at build time from Config.xcconfig;
/// the Setup screen can store one in the Keychain instead.
struct RelayConfig: Codable, Equatable {
    var host: String
    var token: String
    var cfClientId: String
    var cfClientSecret: String

    var baseURL: URL? {
        var h = host.trimmingCharacters(in: .whitespacesAndNewlines)
        while h.hasSuffix("/") { h.removeLast() }
        guard !h.isEmpty else { return nil }
        if h.hasPrefix("https://") || h.hasPrefix("http://") { return URL(string: h) }
        return URL(string: "https://" + h)
    }

    var isComplete: Bool { baseURL != nil && token.count >= 32 }

    var displayHost: String { baseURL?.host ?? host }

    /// Values injected into Info.plist from Config.xcconfig by scripts/watch.sh.
    static func fromBundle() -> RelayConfig? {
        let info = Bundle.main.infoDictionary ?? [:]
        func value(_ key: String) -> String {
            let v = (info[key] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            return v.hasPrefix("$(") ? "" : v
        }
        let config = RelayConfig(
            host: value("SemaphoreHost"),
            token: value("SemaphoreToken"),
            cfClientId: value("SemaphoreCFId"),
            cfClientSecret: value("SemaphoreCFSecret")
        )
        return config.isComplete ? config : nil
    }

    /// Build-time config wins (so rotating the token + rebuilding just works); Keychain is the manual fallback.
    static func load() -> RelayConfig? {
        if let bundled = fromBundle() { return bundled }
        if let saved = Keychain.load(RelayConfig.self, key: keychainKey), saved.isComplete { return saved }
        return nil
    }

    static var isManual: Bool { fromBundle() == nil }

    func saveToKeychain() { Keychain.save(self, key: RelayConfig.keychainKey) }
    static func clearKeychain() { Keychain.delete(key: keychainKey) }

    private static let keychainKey = "relay-config"
}

enum Keychain {
    private static let service = "semaphore.relay"

    static func save<T: Encodable>(_ value: T, key: String) {
        guard let data = try? JSONEncoder().encode(value) else { return }
        let base: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key,
        ]
        SecItemDelete(base as CFDictionary)
        var add = base
        add[kSecValueData as String] = data
        add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        SecItemAdd(add as CFDictionary, nil)
    }

    static func load<T: Decodable>(_ type: T.Type, key: String) -> T? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var out: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &out) == errSecSuccess, let data = out as? Data else { return nil }
        return try? JSONDecoder().decode(T.self, from: data)
    }

    static func delete(key: String) {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key,
        ]
        SecItemDelete(query as CFDictionary)
    }
}
