import Foundation

enum RelayError: LocalizedError {
    case notConfigured
    case http(Int, String)
    case transport(String)
    case decoding(String)

    var errorDescription: String? {
        switch self {
        case .notConfigured:
            return "Relay isn't configured."
        case let .http(401, _):
            return "Relay rejected the token. Run scripts/watch.sh on the Mac and rebuild."
        case let .http(403, _):
            return "Blocked by Cloudflare Access. Check the service token in .env, then rebuild."
        case let .http(code, message):
            return code >= 500 && message.isEmpty ? "Relay error \(code)." : message
        case let .transport(message):
            return "Can't reach the relay: \(message)"
        case let .decoding(message):
            return "Unexpected relay response: \(message)"
        }
    }

    var isAuth: Bool {
        if case let .http(code, _) = self { return code == 401 || code == 403 }
        return false
    }
}

/// HTTPS client for the relay. Only high-level URLSession tasks — watchOS blocks sockets/WebSockets (TN3135).
final class RelayClient: @unchecked Sendable {
    let config: RelayConfig
    private let session: URLSession
    private let decoder = JSONDecoder()
    private let encoder = JSONEncoder()

    init(config: RelayConfig) {
        self.config = config
        let c = URLSessionConfiguration.default
        c.timeoutIntervalForRequest = 30
        c.timeoutIntervalForResource = 180
        c.requestCachePolicy = .reloadIgnoringLocalCacheData
        c.urlCache = nil
        c.httpAdditionalHeaders = ["Accept": "application/json"]
        session = URLSession(configuration: c)
    }

    // MARK: - API

    func health() async throws -> Health {
        try await get("/v1/health")
    }

    func sync(cursor: Int64) async throws -> SyncResponse {
        try await get("/v1/sync", query: [URLQueryItem(name: "cursor", value: String(cursor))])
    }

    func messages(convId: String, before: Int64?, limit: Int = 30) async throws -> MessagesPage {
        var q = [URLQueryItem(name: "limit", value: String(limit))]
        if let before { q.append(URLQueryItem(name: "before", value: String(before))) }
        return try await get("/v1/conversations/\(seg(convId))/messages", query: q)
    }

    func react(convId: String, messageId: String, emoji: String, remove: Bool) async throws -> Message {
        struct Body: Encodable {
            var emoji: String
            var remove: Bool
        }
        let env: MessageEnvelope = try await post(
            "/v1/conversations/\(seg(convId))/messages/\(seg(messageId))/reaction",
            json: Body(emoji: emoji, remove: remove),
            timeout: 130
        )
        return env.message
    }

    func sendText(convId: String, text: String, quoteId: String?, clientId: String) async throws -> Message {
        var body: [String: String] = ["text": text, "clientId": clientId]
        if let quoteId { body["quoteId"] = quoteId }
        let env: MessageEnvelope = try await post("/v1/conversations/\(seg(convId))/messages", json: body, timeout: 130)
        return env.message
    }

    func sendVoice(convId: String, fileURL: URL, durationMs: Int, clientId: String) async throws -> Message {
        let data = try Data(contentsOf: fileURL)
        var req = try request("/v1/conversations/\(seg(convId))/voice", method: "POST", timeout: 150)
        req.setValue("audio/mp4", forHTTPHeaderField: "Content-Type")
        req.setValue(String(durationMs), forHTTPHeaderField: "X-Duration-Ms")
        req.setValue(clientId, forHTTPHeaderField: "X-Client-Id")
        let (respData, _) = try await perform(req, upload: data)
        return try decode(MessageEnvelope.self, from: respData).message
    }

    func markRead(convId: String) async throws -> ReadResult {
        try await post("/v1/conversations/\(seg(convId))/read", json: [String: String]())
    }

    func setMuted(convId: String, muted: Bool) async throws -> Conversation {
        let env: ConversationEnvelope = try await post("/v1/conversations/\(seg(convId))/mute", json: ["muted": muted])
        return env.conversation
    }

    func contacts(query: String) async throws -> ContactsResponse {
        try await get("/v1/contacts", query: [URLQueryItem(name: "q", value: query)])
    }

    func createConversation(recipient: String?, groupId: String?) async throws -> Conversation {
        var body: [String: String] = [:]
        if let recipient { body["recipient"] = recipient }
        if let groupId { body["groupId"] = groupId }
        let env: ConversationEnvelope = try await post("/v1/conversations", json: body)
        return env.conversation
    }

    /// Raw attachment bytes plus the served MIME type (the relay may transcode audio to m4a).
    func attachment(id: String, thumb: Int?) async throws -> (Data, String) {
        var q: [URLQueryItem] = []
        if let thumb { q.append(URLQueryItem(name: "thumb", value: String(thumb))) }
        let req = try request("/v1/attachments/\(seg(id))", query: q, timeout: 90)
        let (data, resp) = try await perform(req)
        let mime = resp.value(forHTTPHeaderField: "Content-Type") ?? "application/octet-stream"
        return (data, mime)
    }

    func registerDevice(token: String, env: String) async throws {
        let _: OKResponse = try await post("/v1/devices", json: ["token": token, "env": env])
    }

    // MARK: - Plumbing

    private func seg(_ s: String) -> String {
        var allowed = CharacterSet.urlPathAllowed
        allowed.remove(charactersIn: "/?#%")
        return s.addingPercentEncoding(withAllowedCharacters: allowed) ?? s
    }

    private func request(_ path: String, method: String = "GET", query: [URLQueryItem] = [], timeout: TimeInterval = 30) throws -> URLRequest {
        guard let base = config.baseURL, var comps = URLComponents(url: base, resolvingAgainstBaseURL: false) else {
            throw RelayError.notConfigured
        }
        comps.percentEncodedPath = path
        if !query.isEmpty { comps.queryItems = query }
        guard let url = comps.url else { throw RelayError.transport("bad URL") }
        var req = URLRequest(url: url, timeoutInterval: timeout)
        req.httpMethod = method
        req.setValue("Bearer \(config.token)", forHTTPHeaderField: "Authorization")
        if !config.cfClientId.isEmpty {
            req.setValue(config.cfClientId, forHTTPHeaderField: "CF-Access-Client-Id")
            req.setValue(config.cfClientSecret, forHTTPHeaderField: "CF-Access-Client-Secret")
        }
        return req
    }

    private func get<T: Decodable>(_ path: String, query: [URLQueryItem] = []) async throws -> T {
        let req = try request(path, query: query)
        let (data, _) = try await perform(req)
        return try decode(T.self, from: data)
    }

    private func post<T: Decodable, B: Encodable>(_ path: String, json: B, timeout: TimeInterval = 30) async throws -> T {
        var req = try request(path, method: "POST", timeout: timeout)
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try encoder.encode(json)
        let (data, _) = try await perform(req)
        return try decode(T.self, from: data)
    }

    private func decode<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        do {
            return try decoder.decode(T.self, from: data)
        } catch {
            throw RelayError.decoding(String(describing: error).prefix(160).description)
        }
    }

    private func perform(_ req: URLRequest, upload: Data? = nil) async throws -> (Data, HTTPURLResponse) {
        let result: (Data, URLResponse)
        do {
            if let upload {
                result = try await session.upload(for: req, from: upload)
            } else {
                result = try await session.data(for: req)
            }
        } catch let error as URLError {
            if error.code == .cancelled { throw CancellationError() }
            throw RelayError.transport(error.localizedDescription)
        }
        let (data, response) = result
        guard let http = response as? HTTPURLResponse else { throw RelayError.transport("no HTTP response") }
        guard (200 ..< 300).contains(http.statusCode) else {
            let message = (try? decoder.decode(APIErrorBody.self, from: data).error) ?? ""
            throw RelayError.http(http.statusCode, message)
        }
        return (data, http)
    }
}
