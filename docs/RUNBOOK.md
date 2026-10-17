# Runbook

All commands run on your Mac from the repo checkout (the examples use `~/Developer/semaphore`).

| Do this | Command |
|---|---|
| Health at a glance | `scripts/status.sh` or http://127.0.0.1:8788 |
| Follow logs | `scripts/logs.sh` (relay logs never contain message text) |
| Restart the relay | `launchctl kickstart -k gui/$(id -u)/com.semaphore.relay` |
| Restart signal-cli | `launchctl kickstart -k gui/$(id -u)/com.semaphore.signal-cli` |
| Restart the tunnel | `sudo launchctl kickstart -k system/com.cloudflare.cloudflared` (a system service, so it needs sudo) |
| Tunnel logs | `tail -50 /Library/Logs/com.cloudflare.cloudflared.err.log` |
| Update signal-cli now | `scripts/update.sh` (also runs Sundays 04:17) |
| Rotate the watch token | `scripts/rotate-token.sh`, then ⌘R in Xcode |
| Back up secrets | `scripts/backup-secrets.sh` → move the `.dmg` off the Mac |
| Deploy code changes | `git pull && launchctl kickstart -k gui/$(id -u)/com.semaphore.relay` (watch: `scripts/watch.sh` + ⌘R) |
| Remove everything | `scripts/uninstall.sh` (add `--purge` to delete relay data), then `sudo cloudflared service uninstall` |

## How it fits together

```
iPhone Signal (primary) ──links──▶ signal-cli daemon (127.0.0.1:8686, launchd)
                                      │  JSON-RPC  /api/v1/rpc
                                      │  SSE       /api/v1/events (Last-Event-ID replay)
                                      ▼
                                   relay (Bun, 127.0.0.1:8787 API, :8788 admin)
                                      │  SQLite: data/semaphore.db
                                      │  APNs (HTTP/2, .p8 token) ──▶ watch push
                                      ▼
              cloudflared (system service) ─▶ Cloudflare edge: https://semaphore.example.com
                                      ▼
                                 Apple Watch app (URLSession only)
```

- signal-cli runs with `--receive-mode on-connection`. It only pulls from Signal while the relay's event
  stream is connected, so a relay crash or restart doesn't lose messages: they wait on Signal's server.
- On reconnect the relay sends `Last-Event-ID`, so signal-cli replays anything it buffered. Duplicates are
  ignored, because message ids are deterministic (`<sender>:<timestamp>`).
- The watch never talks to Signal. It calls `/v1/sync?cursor=N` and gets only what changed.

## Re-link Signal

You need this if the phone removed the linked device or signal-cli's data got corrupted.

1. iPhone → Signal → Settings → Linked Devices: remove "Semaphore Watch" if it's still listed.
2. Open http://127.0.0.1:8788/link and scan.
3. If linking fails with "user already exists": stop signal-cli, move its data aside, and link again.
   ```bash
   launchctl bootout gui/$(id -u)/com.semaphore.signal-cli
   mv ~/.local/share/signal-cli ~/.local/share/signal-cli.old
   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.semaphore.signal-cli.plist
   ```

History from before a link never syncs to linked devices. That's how Signal works.

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| Watch: "Relay rejected the token" | `.env` token changed after the build | `scripts/watch.sh`, then ⌘R |
| Watch: "Blocked by Cloudflare Access" | Service token missing, wrong or expired | Fix `CF_ACCESS_*` in `.env`, `scripts/watch.sh`, ⌘R |
| Watch: "Can't reach the relay" | Tunnel down, Mac asleep, or home internet down | `scripts/status.sh`: is cloudflared running and is `no-auth` 401? If not: `sudo launchctl kickstart -k system/com.cloudflare.cloudflared` and check the tunnel logs. The dashboard shows the tunnel as Healthy or Down. |
| Watch: `URLError -1004` | Hostname not reachable from the watch's network | Happened with Tailscale Funnel; Cloudflare fixed it. Check that the tunnel route still points to `http://127.0.0.1:8787` |
| Watch app won't open after about a year | Development provisioning profile expired | Open Xcode → ⌘R to the watch (renews it). Keep the Apple Developer membership renewed |
| Mac page: event stream disconnected | signal-cli not running or crashed | `tail -50 data/logs/signal-cli.log`, restart signal-cli |
| No pushes | Key not loaded, wrong topic, or watch not registered | Mac page → Push should say *configured · 1 watch*. Watch → Settings → Register again. `.env` `APNS_TOPIC` must equal `WATCH_BUNDLE_ID` |
| Push says "BadDeviceToken" in the logs | Debug build vs production gateway | Handled automatically (it retries on the other gateway) |
| Send fails: "Safety number changed" | Contact reinstalled Signal | The daemon runs with `--trust-new-identities always`, so this should be rare. Verify on the phone, then retry |
| Send fails: "rate-limited" | Signal anti-spam | Wait a minute. If it persists, send one message from the phone |
| Voice note arrives as a file, not a voice bubble | Old signal-cli | `scripts/update.sh` (needs ≥ 0.13 for `--voice-note`) |
| Everything stopped after a power cut | FileVault blocks auto-login, so launchd *user* agents (signal-cli, relay) wait for you to log in. The tunnel (system service) comes up, but the relay behind it doesn't | Log in to the Mac once |
| "signal-cli hasn't updated in 60+ days" push | Homebrew didn't upgrade | `brew upgrade signal-cli && launchctl kickstart -k gui/$(id -u)/com.semaphore.signal-cli` |

## Data and privacy

- **Decrypted messages** live in `data/semaphore.db`.
  - Messages older than `RETENTION_DAYS` (90) are deleted.
  - Cached attachments are deleted after `ATTACHMENT_RETENTION_DAYS` (30).
  - Disappearing messages are deleted when their timer runs out. The timer starts when you read them, like in Signal.
  - Keep FileVault on.
- **Signal keys** live in `~/.local/share/signal-cli`. Don't back them up to the cloud; re-linking is the recovery path.
- **Push previews** (`PUSH_PREVIEW=true`) send sender and text through Apple's push service. Set it to `false` and restart the relay to send only "New message".
- **The watch caches** the last 50 messages per chat. Watch → Settings → Sign out clears them (manual setup only), or delete the app.
- **Logs** record envelope types and timestamps, never message bodies.

## Ports

| Port | What | Exposed |
|---|---|---|
| 8686 | signal-cli JSON-RPC/SSE | localhost only |
| 8787 | relay watch API | only through the Cloudflare Tunnel |
| 8788 | relay admin page | localhost only, never tunneled |

## Dead-man switch (optional)

Create a check at healthchecks.io with a 10-minute period, then:
`.env` → `HEALTHCHECK_URL=https://hc-ping.com/<uuid>` and restart the relay.
The relay pings every 5 minutes while Signal is connected and pings `/fail` when it isn't. If the Mac dies,
healthchecks.io emails you.

## Disaster recovery

Losing the Mac, a key or the repo: see [DISASTER-RECOVERY.md](DISASTER-RECOVERY.md).
