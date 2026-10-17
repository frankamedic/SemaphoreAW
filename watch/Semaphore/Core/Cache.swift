import Foundation

/// What survives an app relaunch: the sync cursor plus recent conversations/messages.
struct CacheSnapshot: Codable {
    var host: String
    var cursor: Int64
    var conversations: [Conversation]
    var messages: [String: [Message]]
}

enum Cache {
    static var appSupport: URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        return ensureDir(base.appendingPathComponent("Semaphore", isDirectory: true))
    }

    static var mediaDir: URL {
        let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        return ensureDir(base.appendingPathComponent("media", isDirectory: true))
    }

    static var pendingDir: URL {
        ensureDir(appSupport.appendingPathComponent("pending", isDirectory: true))
    }

    private static var snapshotURL: URL { appSupport.appendingPathComponent("snapshot.json") }

    static func load() -> CacheSnapshot? {
        guard let data = try? Data(contentsOf: snapshotURL) else { return nil }
        return try? JSONDecoder().decode(CacheSnapshot.self, from: data)
    }

    static func save(_ snapshot: CacheSnapshot) {
        guard let data = try? JSONEncoder().encode(snapshot) else { return }
        try? data.write(to: snapshotURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }

    static func clear() {
        try? FileManager.default.removeItem(at: snapshotURL)
        try? FileManager.default.removeItem(at: mediaDir)
    }

    /// Recorded voice note waiting to be (re)sent, keyed by clientId.
    static func pendingVoiceURL(_ clientId: String) -> URL {
        pendingDir.appendingPathComponent(safe(clientId) + ".m4a")
    }

    static func mediaURL(key: String, ext: String) -> URL {
        mediaDir.appendingPathComponent(safe(key) + "." + ext)
    }

    static func safe(_ s: String) -> String {
        String(s.map { $0.isLetter || $0.isNumber || $0 == "-" || $0 == "_" || $0 == "." ? $0 : "_" }.prefix(150))
    }

    @discardableResult
    private static func ensureDir(_ url: URL) -> URL {
        if !FileManager.default.fileExists(atPath: url.path) {
            try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        }
        return url
    }
}

/// Downloads and caches attachment bytes (thumbnails, audio) on disk and in memory.
actor MediaLoader {
    static let shared = MediaLoader()

    private var memory: [String: Data] = [:]
    private var order: [String] = []
    private var inflight: [String: Task<Data, Error>] = [:]

    func imageData(id: String, thumb: Int, client: RelayClient) async throws -> Data {
        let key = "\(id)@\(thumb)"
        if let hit = memory[key] { return hit }
        let file = Cache.mediaURL(key: key, ext: "img")
        if let data = try? Data(contentsOf: file) {
            remember(key, data)
            return data
        }
        if let running = inflight[key] { return try await running.value }
        let task = Task<Data, Error> {
            let (data, _) = try await client.attachment(id: id, thumb: thumb)
            try? data.write(to: file, options: .atomic)
            return data
        }
        inflight[key] = task
        defer { inflight[key] = nil }
        let data = try await task.value
        remember(key, data)
        return data
    }

    /// Local file URL for an audio attachment, with an extension AVAudioPlayer recognizes.
    func audioFile(id: String, client: RelayClient) async throws -> URL {
        for ext in ["m4a", "aac", "mp3", "wav"] {
            let candidate = Cache.mediaURL(key: id, ext: ext)
            if FileManager.default.fileExists(atPath: candidate.path) { return candidate }
        }
        let (data, mime) = try await client.attachment(id: id, thumb: nil)
        let baseMime = mime.lowercased().split(separator: ";").first.map({ String($0) }) ?? ""
        let ext: String
        switch baseMime {
        case "audio/aac": ext = "aac"
        case "audio/mpeg", "audio/mp3": ext = "mp3"
        case "audio/wav", "audio/x-wav": ext = "wav"
        default: ext = "m4a"
        }
        let file = Cache.mediaURL(key: id, ext: ext)
        try data.write(to: file, options: .atomic)
        return file
    }

    /// Keeps our own just-sent voice note so playing it back doesn't re-download it.
    func adoptAudio(from local: URL, attachmentId: String) {
        let dest = Cache.mediaURL(key: attachmentId, ext: "m4a")
        try? FileManager.default.removeItem(at: dest)
        try? FileManager.default.copyItem(at: local, to: dest)
    }

    private func remember(_ key: String, _ data: Data) {
        memory[key] = data
        order.removeAll { $0 == key }
        order.append(key)
        while order.count > 40 {
            let evict = order.removeFirst()
            memory[evict] = nil
        }
    }
}
