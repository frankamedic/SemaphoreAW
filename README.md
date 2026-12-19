# Semaphore — Signal on Apple Watch

A personal Signal client for Apple Watch. It works on the watch's own cellular or Wi-Fi with the iPhone off or
far away:

- read 1:1 and group threads
- reply by dictation, scribble or keyboard
- record and play voice messages
- start new chats
- push notifications for new messages

You run the relay on a Mac you leave on. The watch reaches it at a hostname you choose, for example
`https://semaphore.example.com`.

| I want to… | Read |
|---|---|
| Set it up from scratch on a Mac | [docs/SETUP.md](docs/SETUP.md) |
| Recover after the Mac, a key or the repo is lost | [docs/DISASTER-RECOVERY.md](docs/DISASTER-RECOVERY.md) |
| Change something and rebuild | [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) |
| Know what to restart after a change | [docs/WHAT-TO-RESTART.md](docs/WHAT-TO-RESTART.md) |
| Keep it running, fix a problem | [docs/RUNBOOK.md](docs/RUNBOOK.md) |
| Record your own deployment identifiers | [docs/DEPLOYMENT-RECORD.md](docs/DEPLOYMENT-RECORD.md) (blank template; keep the filled copy private) |
| Know why it's designed this way | [PLAN.md](PLAN.md) |

## Why it's built this way

Two platform facts shape the design:

1. **watchOS blocks raw sockets and WebSockets** for normal apps (Apple TN3135). The watch can only make
   HTTPS requests through URLSession, so it can't be a Signal linked device itself.
2. **Signal only pushes to its own app.** A third-party linked device gets no wake-ups.

So the Mac is the Signal linked device, and the watch talks to the Mac over HTTPS:

```
iPhone Signal (primary device)
    │  linked once by QR code
    ▼
your Mac (always on)
    signal-cli daemon      127.0.0.1:8686   holds the Signal keys
        │  SSE events + JSON-RPC
        ▼
    relay (Bun + SQLite)   127.0.0.1:8787   watch API ──────────▶ APNs ──▶ push to the watch
                           127.0.0.1:8788   admin + link page (never exposed)
        ▲
        │  http://127.0.0.1:8787
    cloudflared            system service, outbound-only tunnel
        ▲
        │
Cloudflare edge            https://semaphore.example.com
        ▲
        │  HTTPS over the watch's own cellular or Wi-Fi
Apple Watch app
```

- **signal-cli** (Homebrew) holds the Signal keys and talks to Signal's servers.
- **relay** (`relay/`, TypeScript on Bun) stores messages in SQLite, serves a small REST API to the watch,
  sends pushes through APNs, and hosts a localhost-only admin page with the device-link QR code.
- **cloudflared** gives the relay a public HTTPS hostname without opening router ports.
- **watch app** (`watch/`, SwiftUI) polls `/v1/sync` for changes and gets woken by push.

## Repo map

```
relay/                Bun + Hono + SQLite relay (31 integration tests in relay/test)
watch/                SwiftUI watch app; project.yml is the XcodeGen spec (the .xcodeproj is generated)
scripts/              everything you run on the Mac:
  install.sh            first-time install (deps, .env, tests, launchd services)
  cloudflare.sh         connects the Cloudflare Tunnel and installs cloudflared as a system service
  watch.sh              writes watch/Config.xcconfig from .env, generates the Xcode project, opens Xcode
  status.sh             health report        logs.sh        follow all logs
  update.sh             weekly signal-cli upgrade (launchd runs it)
  rotate-token.sh       new watch token      backup-secrets.sh   encrypted backup of .env + .p8
  uninstall.sh          remove the services
infra/launchd/        plist templates for the three user services
docs/                 setup, recovery, development, runbook, deployment record
.env.example          every setting, documented (copy lives at .env, git-ignored)
```

**Not in git, on purpose:** `.env` (bearer token and settings), `secrets/*.p8` (APNs key), `data/`
(decrypted messages), `watch/Config.xcconfig` and the generated Xcode project. Back up the first two with
`scripts/backup-secrets.sh` (it refuses to write the disk image inside the repo). See
[docs/DISASTER-RECOVERY.md](docs/DISASTER-RECOVERY.md).

## Make it yours

Nothing here is tied to a particular Apple team, domain, or Signal account. Set these before building the
watch. The full walkthrough is [docs/SETUP.md](docs/SETUP.md#make-it-yours).

| You supply | Where |
|---|---|
| Hostname, for example `semaphore.example.com` | `PUBLIC_HOST` in `.env` (`scripts/cloudflare.sh` writes it) |
| Bearer token | `RELAY_BEARER_TOKEN` — `scripts/install.sh` generates it |
| Apple Team ID | `APPLE_TEAM_ID` |
| Bundle ID, unique to your team | `WATCH_BUNDLE_ID`. `watch/project.yml` uses `$(SEMAPHORE_BUNDLE_ID)`, which `scripts/watch.sh` writes into `watch/Config.xcconfig`. The placeholder `com.example.semaphore.watch` is rejected on purpose. |
| APNs auth key | `secrets/AuthKey_<KEYID>.p8` (git-ignored), plus `APNS_KEY_ID` and `APNS_KEY_PATH`. `scripts/watch.sh` copies the team into `APNS_TEAM_ID` and the bundle id into `APNS_TOPIC`. |
| Signal account | Link your phone once. Set `SIGNAL_ACCOUNT` only if signal-cli has more than one account. |
| Cloudflare Access service token (optional) | `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET` |
| Dead-man switch (optional) | `HEALTHCHECK_URL` |
| Linked-device name (optional) | `LINK_DEVICE_NAME` (default `Semaphore Watch`) |

## Everyday commands (on the Mac)

```bash
cd ~/Developer/semaphore
scripts/status.sh                                            # is everything up?
scripts/logs.sh                                              # follow logs
launchctl kickstart -k gui/$(id -u)/com.semaphore.relay      # restart the relay
scripts/watch.sh                                             # regenerate + open the watch project, then ⌘R
```

Admin page: http://127.0.0.1:8788 (on the Mac only).

## Security model

- The relay listens on `127.0.0.1` only. The only way in from outside is the Cloudflare Tunnel.
- Every watch request needs `Authorization: Bearer <64-hex token>`. Ten bad tokens from one IP within 15
  minutes locks that IP out for 15 minutes.
- An optional Cloudflare Access service token can sit in front of that (`CF_ACCESS_*` in `.env`).
- The admin and link page is on a separate localhost port the tunnel never routes to.
- Decrypted messages are stored on the Mac with retention limits (`RETENTION_DAYS`). Logs carry metadata only.
- FileVault should be on.

Third-party Signal clients are tolerated, not supported by Signal. This is for personal use, not the App Store.
