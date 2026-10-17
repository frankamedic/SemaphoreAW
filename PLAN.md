# Semaphore — plan (as built)

## What changed while building (2026-10-17)

| Plan said | Built | Why |
|---|---|---|
| `bbernhard/signal-cli-rest-api` in Docker | **Native `signal-cli daemon --http`** from Homebrew, under launchd. No Docker. | The rest-api's json-rpc mode drops incoming messages whenever no websocket client is connected, so a relay restart would lose messages. It also can't send voice notes: there's no voice-note flag. signal-cli 0.14.9 has an SSE event stream with `Last-Event-ID` replay, `--receive-mode on-connection` (messages wait on Signal's server while the relay is down) and `send --voice-note`. |
| WebSocket `/v1/receive/{number}` | SSE `/api/v1/events` + JSON-RPC `/api/v1/rpc` | Same reason |
| Link via rest-api QR endpoint | Relay admin page `http://127.0.0.1:8788/link` (JSON-RPC `startLink`/`finishLink`, QR rendered locally) | No Docker. The page never leaves localhost. |
| Cloudflare Tunnel only | **Cloudflare Tunnel**, dashboard-managed, `cloudflared` installed as a system service (`scripts/cloudflare.sh`) → your hostname, for example `semaphore.example.com` | Tailscale Funnel was built as a no-domain alternative and tried first. The watch on its own network failed with `URLError -1004`, so Funnel was removed. A system service starts at boot, before login. |
| SwiftData cache on the watch | Codable JSON snapshot (last 50 messages per chat) | Fewer moving parts; the relay is the source of truth |
| Hold-to-record | Tap mic → recording starts → tap ↑ to send (or ✕) | Hold gestures are unreliable on the watch |
| Voice MIME `audio/mp4` "if supported" | `audio/mp4` + `voiceNote: true` | Matches Signal-iOS (UTType.mpeg4Audio, .m4a) |

Extras added along the way:
- mute per chat
- quote-reply
- reactions shown, plus a push when someone reacts to your message
- edits and remote deletes
- disappearing-message timers that start on read
- read receipts that also sync read state to your phone
- the phone-number chat merges into the ACI chat once the number is resolved
- signal-cli age alert and dead-man switch
- APNs sandbox/production auto-detect

---

# Semaphore — Signal client for Apple Watch

## Goal
A personal Apple Watch app for Signal. It needs to read threads, reply by text or dictation, send and play voice messages, start new 1:1 and group chats, and receive push notifications. It is a single-user app and won't go on the App Store.

## Hard constraints (design around these, don't fight them)
1. **watchOS blocks WebSockets and other low-level networking** (Apple TN3135), except for audio streaming and CallKit. The watch can only use URLSession data, upload and download tasks over HTTPS.
2. **Signal only sends push notifications to the official app.** A third-party linked device gets no push. That means the watch is NOT the linked device. A relay is.
3. **Tailscale doesn't run on watchOS.** The relay has to be reachable from the public internet, so it's exposed through a Cloudflare Tunnel and locked down.
4. **signal-cli builds stop working after about 3 months** as Signal's servers change. It must update itself automatically.

## Architecture
```
iPhone (official Signal = primary device)
      │  link via QR
      ▼
your Mac (always on)
 ├─ signal-api   bbernhard/signal-cli-rest-api, MODE=json-rpc, 127.0.0.1:8080
 │               ← the linked device; holds Signal keys
 ├─ relay        TypeScript · Bun + Hono + SQLite · 127.0.0.1:8787
 │    ├─ WS client → signal-api /v1/receive/{number}  (ingest every envelope)
 │    ├─ SQLite: conversations, messages, attachments, reactions, devices
 │    ├─ APNs sender (token auth, .p8) → watch
 │    └─ REST API for the watch
 └─ cloudflared  named tunnel → https://semaphore.<domain>
                 Cloudflare Access (service token) + bearer token
      │  HTTPS only
      ▼
Apple Watch app  SwiftUI · standalone · watchOS 26+ · SwiftData cache
```

## Repo layout
```
semaphore/
  PLAN.md
  infra/   docker-compose.yml, cloudflared/config.yml, launchd/*.plist, .env.example
  relay/   src/, test/, package.json
  watch/   Semaphore.xcodeproj  (watchOS app target)
  docs/    RUNBOOK.md
```

## Secrets (`.env`, never committed)
`SIGNAL_NUMBER`, `RELAY_BEARER_TOKEN`, `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET`, `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_KEY_PATH`, `APNS_TOPIC` (watch bundle id), `APNS_ENV` (sandbox|production), `PUSH_PREVIEW` (true|false), `RETENTION_DAYS` (default 90).

As built, the names are the ones in `.env.example`. `SIGNAL_ACCOUNT` replaced `SIGNAL_NUMBER`, and the APNs environment is detected automatically instead of an `APNS_ENV` setting.

The watch app reads its base URL and tokens from a git-ignored `.xcconfig` file, or from a first-launch setup screen that stores them in the Keychain.

---

## M0: signal-api running and linked
- `docker-compose.yml`:
  - image `bbernhard/signal-cli-rest-api:latest`
  - `MODE=json-rpc`
  - port `127.0.0.1:8080:8080` (never bind to 0.0.0.0)
  - volume `./data/signal-cli:/home/.local/share/signal-cli`
  - `restart: unless-stopped`
- Auto-update: a weekly launchd job runs `docker compose pull && docker compose up -d` (Watchtower also works).
- Linking: open `http://127.0.0.1:8080/v1/qrcodelink?device_name=Semaphore`. You scan it from iPhone Signal → Settings → Linked Devices.
- **Verify every endpoint against the current signal-cli-rest-api README before coding.** The paths here are expected, not guaranteed.
- **Accept:** `POST /v2/send` to your own number shows up in Note to Self, and an incoming message appears on the `/v1/receive/{number}` websocket.

## M1: Relay core
- Keep a websocket open to signal-api's receive endpoint. Reconnect with exponential backoff and log disconnects.
- Handle these envelope types:
  - `dataMessage`: incoming message
  - `syncMessage.sentMessage`: sent from the phone or another device; store as outgoing
  - `receiptMessage`: update delivery/read status
  - reactions: store as reaction rows
  - remote delete: tombstone the message
  - edits: best effort
  - typing: ignore
- Conversation key: a 1:1 chat uses the peer's ACI/UUID (falling back to phone number). A group uses its groupId.
- Message identity: sender plus the Signal sent timestamp.
- Attachments: download through signal-api's attachments endpoint into `data/attachments/`. Record mime type, size, audio duration, and the voice-note flag if present.
- Contacts and groups: refresh from signal-api every 6 hours, and whenever a message comes from an unknown sender or group.
- SQLite tables:
  - `conversations(id, type, title, avatar_path, last_ts, unread_count, muted)`
  - `messages(id, conv_id, ts, sender, direction, body, quote_id, status, deleted)`
  - `attachments(id, msg_id, mime, path, is_voice, duration_ms, size)`
  - `reactions(msg_id, sender, emoji, ts)`
  - `devices(apns_token, env, created_at)`
  - `sync_cursor` (a monotonically increasing change sequence)
- Retention: delete messages older than `RETENTION_DAYS` and attachments older than 30 days.
- Logs record envelope metadata only, never message bodies.

## M2: Watch API (relay REST)
Every route requires `Authorization: Bearer <RELAY_BEARER_TOKEN>`. Cloudflare Access sits in front.

| Method | Path | Purpose |
|---|---|---|
| GET | `/v1/health` | `{signalConnected, lastEnvelopeAt, version}` |
| GET | `/v1/sync?cursor=` | Changes since the cursor (changed conversations plus new or updated messages) and a new cursor. The watch's main call. |
| GET | `/v1/conversations` | List, newest first |
| GET | `/v1/conversations/:id/messages?before=&limit=50` | Paginated history |
| POST | `/v1/conversations/:id/messages` | `{text, quoteId?}` → send via signal-api; store optimistically; return the message with its status |
| POST | `/v1/conversations/:id/voice` | Body `audio/mp4` (.m4a), header `X-Duration-Ms`. Send as an attachment with the **voice-note flag if signal-cli supports it** (verify this). Otherwise send as `voice.m4a`. |
| POST | `/v1/conversations/:id/read` | Mark read locally and send read receipts through signal-api (verify the endpoint) |
| POST | `/v1/conversations` | `{recipient}` (number or uuid) or `{groupId}` → get the conversation or create it |
| GET | `/v1/contacts?q=` | Contact and group search |
| GET | `/v1/attachments/:id?thumb=200` | File stream with Range support. With `thumb`, return a downscaled JPEG for images. |
| POST | `/v1/devices` | `{apnsToken, env}` |

- Write integration tests against a mocked signal-api (record real envelopes from M0 as fixtures).
- Rate-limit by IP and lock out for 15 minutes after 10 bad tokens.

## M3: Exposure and uptime
- Named cloudflared tunnel → `127.0.0.1:8787`, hostname `semaphore.<domain>`.
- Cloudflare Access application with a **service-token** policy. The watch sends the `CF-Access-Client-Id` and `CF-Access-Client-Secret` headers on every request.
- launchd plists for the relay and cloudflared, both with `KeepAlive` set.
- The Mac: turn off system sleep, and have Docker (OrbStack or Docker Desktop) start at login.
- **Accept:** from a phone on cellular with Wi-Fi off, `curl /v1/health` with the headers returns 200. Without them it returns 403.

## M4: Watch app, reading and sending text
- An independent watchOS app (enable "Supports Running Without iOS App Installation"), built in SwiftUI with a SwiftData cache.
- **Conversation list:** title, last-message preview, relative time, unread dot. Pull to refresh calls `/v1/sync`.
- **Thread view:** message bubbles, sender names in groups, image thumbnails, a voice-note row with play button and duration, quoted replies shown as one-line context.
- **Compose:** a `TextField` (covers dictation, Scribble and keyboard) plus quick-reply chips from a configurable list.
- **Send states:** sending, sent, delivered, read, failed. Tap a failed message to retry.
- **Sync** on launch, on foreground, on push, and via `WKApplicationRefreshBackgroundTask` about every 30 minutes.

## M5: Push notifications
- Add the Push Notifications capability to the watch target. Call `registerForRemoteNotifications` in the `WKApplicationDelegate` and POST the token to `/v1/devices`.
- On each incoming `dataMessage`, the relay sends an APNs notification:
  - type `alert`
  - title = sender, or the group name for groups
  - body = message preview if `PUSH_PREVIEW=true`, otherwise "New message"
  - `thread-id` = conversation id
  - custom key `convId`
  - `apns-collapse-id` = message id
- Don't push for `syncMessage` (your own sends) or for muted conversations.
- Tapping a notification opens that thread.
- **Accept:** a message from another phone shows on the watch within about 10 seconds with the iPhone off.

## M6: Voice notes
- **Record:** `AVAudioSession` category `.record`, activated with the async `activate(options:completionHandler:)`. `AVAudioRecorder` settings: AAC, mono, 22.05 kHz, .m4a.
- Recording UI: hold to record with an elapsed timer and a cancel gesture, capped at 2 minutes.
- **Upload** with a URLSession upload task, showing progress and retrying on failure.
- **Playback:** download to cache, play with `AVAudioPlayer`, mark as played.
- Info.plist needs `NSMicrophoneUsageDescription`.
- **Accept:** a 10-second voice note sent from the watch plays on the recipient's iPhone (ideally as a native voice message). Voice notes from iOS and Android senders play on the watch.

## M7: New chats and groups
- A "+" button opens a searchable contacts list from `/v1/contacts?q=` with a groups section. Picking one opens the thread, and the first send creates the conversation.

## M8: Hardening
- The relay pings an external dead-man's switch (healthchecks.io or similar) every 5 minutes. If pings stop, you get an email or text, which covers the case where the relay itself is down and can't send a push.
- If the signal-api websocket stays down for more than 10 minutes, the relay sends a "Semaphore: Signal disconnected" push.
- Alert when the signal-cli image is more than 60 days old.
- Don't back up the Signal keys to the cloud. Recovery means linking again. The Mac must have FileVault on.
- Write `docs/RUNBOOK.md` covering how to relink, rotate tokens, update signal-cli, and read logs.

## Out of scope for v1
Stories, calls, sending reactions, edits, typing indicators, sending stickers, history from before the link date, App Store distribution, an iOS companion app.

## Steps only you can do
1. Scan the link QR code from iPhone Signal (M0).
2. In the Apple Developer portal, create an App ID with Push enabled for the watch bundle id and generate an APNs `.p8` key (M5).
3. In Cloudflare, add the domain, run `cloudflared tunnel login`, and create the Access service token (M3).
4. Turn on Developer Mode on the watch and install the app from Xcode (M4).
5. In the iPhone Watch app, turn off notification mirroring for Signal so notifications don't double up (M5).

## Risks
- **Home network outage = no Signal on the wrist.** The relay is hosted at home.
- **Plaintext lives on the Mac.** Mitigated by FileVault, retention limits, and bodies kept out of logs.
- **Unsupported third-party client.** Signal server changes can break it, so signal-cli has to stay current.
- **Previews pass through Apple** when `PUSH_PREVIEW=true`.

## Definition of done
Away from the iPhone, on the watch's own connection:
- a push for a new message arrives within about 10 seconds
- the thread opens
- a dictated reply sends
- a 10-second voice note sends and plays on the recipient's phone
- a new chat starts with a contact picked from search
