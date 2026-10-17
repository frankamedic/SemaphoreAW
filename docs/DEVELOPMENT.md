# Tweak and rebuild

Work happens in your checkout on your Mac, for example `~/Developer/semaphore`. That folder is also what
the live services run from.

## The loop

### Relay (TypeScript, `relay/`)

```bash
cd ~/Developer/semaphore/relay
# edit src/*.ts
bun test                       # 31 integration tests (mock signal-cli + mock APNs), ~5 s
bun run typecheck              # tsc --noEmit
launchctl kickstart -k gui/$(id -u)/com.semaphore.relay     # restart the live relay with your change
../scripts/logs.sh             # watch it come up
```

The relay is safe to restart any time. signal-cli holds messages on Signal's server while the relay is down
(`--receive-mode on-connection`), and the relay replays from `Last-Event-ID` on reconnect. Nothing is lost.

To run it in the foreground (prints logs to your terminal, Ctrl-C to stop):

```bash
launchctl bootout gui/$(id -u)/com.semaphore.relay
cd ~/Developer/semaphore/relay && bun --env-file=../.env --watch run src/index.ts      # restarts on save
# when done:
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.semaphore.relay.plist
```

### Watch app (Swift, `watch/`)

```bash
cd ~/Developer/semaphore
scripts/watch.sh                 # only needed after adding/removing/renaming files, editing project.yml, or changing .env
```

Then in Xcode: edit and press ⌘R with the watch as the destination.

- **The Xcode project is generated.** `watch/Semaphore.xcodeproj` is rebuilt from `watch/project.yml` by
  XcodeGen and is git-ignored.
  - Add new Swift files on disk under `watch/Semaphore/…`, then run `scripts/watch.sh`. Files added through
    Xcode's "New File" survive until the next regenerate, then vanish from the project. The files stay on
    disk, so you just re-run it.
  - Build settings, Info.plist keys and entitlements go in `project.yml`, not in Xcode's UI.
- **Config is baked in at build time.** Host, token and Cloudflare Access IDs come from
  `watch/Config.xcconfig`, which `scripts/watch.sh` writes from `.env`. After changing any of those in
  `.env`, run `scripts/watch.sh` and rebuild.
- **Deploying to the watch is slow** (wireless). Tips:
  - keep the watch on its charger and unlocked
  - keep the iPhone nearby
  - use the watchOS **Simulator** for UI work: same app, same relay (it reaches your `PUBLIC_HOST`, for
    example `semaphore.example.com`), no install wait

  Push and the microphone need the real watch.

### Commit and push

```bash
cd ~/Developer/semaphore
git status                       # secrets never show up here; .gitignore covers them
git add -A && git commit -m "Describe the change" && git push
```

`.gitignore` keeps out `.env`, `secrets/*`, `data/`, `watch/Config.xcconfig`, the generated Xcode project,
`Info.plist` and entitlements. Never `git add -f` any of them. If `git status` ever lists one, stop and fix
`.gitignore`.

## Where things are

### Relay modules (`relay/src`)

| File | Job |
|---|---|
| `index.ts` | Entry point: starts the API server (:8787), admin server (:8788), the event loop and the jobs |
| `config.ts` | Reads `.env` into a typed config. Defaults live here. |
| `context.ts` | Wires everything together (db, store, signal, apns, outbox, directory, linker) |
| `db.ts` | SQLite schema and migrations (`data/semaphore.db`, WAL) |
| `store.ts` | All reads and writes: conversations, messages, reactions, tombstones, the `seq` sync cursor, DTOs sent to the watch |
| `signal.ts` | signal-cli client: `rpc(method, params)` over JSON-RPC, plus the SSE event loop with reconnect and replay |
| `sse.ts` | Minimal SSE parser |
| `ingest.ts` | Turns signal-cli envelopes (messages, edits, deletes, reactions, receipts, sync messages) into store writes and pushes |
| `outbox.ts` | Sending: text, quote-reply, voice notes, read receipts, phone-number normalization |
| `directory.ts` | Contacts and groups refresh from signal-cli |
| `media.ts` | Attachments: fetch from signal-cli, cache, image thumbnails (`sips`), audio conversion (`afconvert`), HTTP Range |
| `apns.ts` | Push: ES256 JWT, HTTP/2 to Apple, sandbox/production auto-detect |
| `api.ts` | The watch REST API (`/v1/*`), bearer auth and lockout |
| `admin.ts` | Localhost admin page: status, link QR, test push, contacts refresh |
| `jobs.ts` | Timers: retention cleanup, disappearing messages, health pings, signal-cli age alert |
| `log.ts` | Structured logging. Never log message bodies. |

Tests live in `relay/test/`:

- `relay.test.ts`: the suite
- `mock-signal.ts`: a wire-compatible fake signal-cli daemon
- `fixtures/`: sample envelopes. The mock APNs TLS certificate is generated at test start (openssl, RSA) and is not committed

### Watch modules (`watch/Semaphore`)

| File | Job |
|---|---|
| `SemaphoreApp.swift`, `AppDelegate.swift` | App entry, push registration (on every launch), notification actions, background refresh |
| `Core/RelayConfig.swift` | Reads host and token from Info.plist (baked from Config.xcconfig) or the Keychain (manual setup) |
| `Core/RelayClient.swift` | One method per relay endpoint. URLSession only. |
| `Core/Models.swift` | Codable mirrors of the relay's DTOs |
| `Core/AppStore.swift` | `@Observable` app state: sync loop, send, read, mute, push registration |
| `Core/Cache.swift` | On-watch JSON snapshot (last 50 messages per chat) and the media cache |
| `Audio/VoiceRecorder.swift`, `Audio/VoicePlayer.swift` | Record AAC `.m4a`, play voice notes |
| `Views/*` | SwiftUI screens: conversation list, thread, compose bar, voice recorder, new chat, settings, setup |

## Adding a feature end to end

Use **mute** as the template. It touches every layer and is short.

1. **Store**: add the data operation in `relay/src/store.ts` (`setMuted`). If it changes what the watch sees,
   bump the row's `seq` so `/v1/sync` picks it up. Existing update helpers already do that.
2. **API**: add the route in `relay/src/api.ts`. For mute that's `POST /v1/conversations/:id/mute`: validate,
   call the store, return a DTO. Throw `HttpError(status, message)` for client errors.
3. **Test**: add a case in `relay/test/relay.test.ts`. Look for `"muted conversations don't push"`. The
   `j(path, {method, json})` helper calls the API with auth.
4. **Swift model**: if the response shape changed, update `watch/Semaphore/Core/Models.swift`.
5. **Client**: add a method in `watch/Semaphore/Core/RelayClient.swift` (`setMuted`).
6. **State**: add an action in `watch/Semaphore/Core/AppStore.swift` (`setMuted(_:muted:)`). Update local state
   optimistically, call the client, and reconcile.
7. **UI**: call it from a view.
8. Run `bun test`, restart the relay, run `scripts/watch.sh` if you added files, ⌘R, then commit and push.

Need something new from Signal? Call signal-cli through `ctx.signal.rpc("methodName", { ...params })`. The
`account` parameter is added automatically. The method list is in the signal-cli JSON-RPC docs:
https://github.com/AsamK/signal-cli/blob/master/man/signal-cli-jsonrpc.5.adoc (params are camelCase). Try a call
by hand first:

```bash
curl -s http://127.0.0.1:8686/api/v1/rpc -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"listGroups","params":{"account":"+1XXXXXXXXXX"}}' | head -c 600
```

Hit the relay API the way the watch does:

```bash
TOKEN=$(grep '^RELAY_BEARER_TOKEN=' ~/Developer/semaphore/.env | cut -d= -f2)
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8787/v1/health
curl -s -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:8787/v1/sync?cursor=0" | head -c 1000
```

## Gotchas (learned the hard way)

- **watchOS has no sockets or WebSockets** (TN3135). Everything the watch does must be plain HTTPS
  request/response. Long-polling and streaming are out. Push plus `/v1/sync` is the pattern.
- **Use Cloudflare Tunnel, not Tailscale Funnel.** The watch on cellular got `URLError -1004` through Funnel.
- **Use `127.0.0.1`, not `localhost`**, in the tunnel route. The relay binds IPv4 only.
- **xcconfig treats `//` as a comment.** That's why only the host (no `https://`) goes in `Config.xcconfig`;
  the scheme is added in code.
- **Bun ≥ 1.4 is required.** 1.3.x can't read the lockfile and fails the HTTP/2 tests. `install.sh` upgrades it.
- **Bun's TLS (BoringSSL) can't load LibreSSL-made EC test certs.** The tests generate a throwaway RSA
  certificate with `openssl` at startup. Don't commit that key.
- **Message ids are `<authorKey>:<timestamp>`** and conversation ids are `u_<aci>`, `p_<digits>` or
  `g_<base64url>`. Duplicates from replay are ignored because ids are deterministic.
- **The APNs key loads lazily.** Dropping a `.p8` into `secrets/` works without a restart (it retries every
  30 s), but `scripts/watch.sh` restarts the relay anyway.
- **Debug builds use the APNs sandbox.** The entitlement is `aps-environment: development`. The relay retries
  the other gateway on `BadDeviceToken` and remembers the answer, so a TestFlight/App Store build would just
  work. Change the entitlement to `production` for those.
- **signal-cli upgrades itself weekly** (`com.semaphore.update`). The mock in the tests won't catch a JSON-RPC
  change upstream. If things break on a Monday, check `data/logs/signal-cli.log` and `data/logs/update.log`
  first.

## Dependencies

| What | Pinned where | Upgrade |
|---|---|---|
| hono, qrcode, typescript, @types/bun | `relay/package.json` + `relay/bun.lock` | `cd relay && bun update && bun test`, then commit both files |
| bun | Homebrew or `~/.bun` | `bun upgrade` (or `brew upgrade bun`) |
| signal-cli | Homebrew | automatic weekly; now: `scripts/update.sh` |
| cloudflared | Homebrew | `brew upgrade cloudflared && sudo launchctl kickstart -k system/com.cloudflare.cloudflared` |
| xcodegen | Homebrew | `brew upgrade xcodegen` |
