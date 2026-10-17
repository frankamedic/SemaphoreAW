# Deployment record

A worksheet for the identifiers *your* deployment uses. None of these are secrets. Secrets (the bearer
token and the APNs `.p8`) stay in `.env`, `secrets/`, and the encrypted backup from
`scripts/backup-secrets.sh`.

If this repository is public, do not commit a filled-in copy. Keep it in a private note, or copy this
file to `docs/DEPLOYMENT-RECORD.local.md` (git-ignored) and fill that in.

## Host

| Item | Value |
|---|---|
| Machine | |
| Repo checkout | for example `$HOME/Developer/semaphore` |
| User services (launchd, `~/Library/LaunchAgents`) | `com.semaphore.signal-cli`, `com.semaphore.relay`, `com.semaphore.update` |
| System service (`/Library/LaunchDaemons`) | `com.cloudflare.cloudflared`, installed by `cloudflared service install` |
| signal-cli data | `~/.local/share/signal-cli` |
| Ports (all `127.0.0.1`) | 8686 signal-cli · 8787 relay API · 8788 admin page |

## Signal

| Item | Value |
|---|---|
| Account | your phone (do not put the full number in a public repo) |
| Linked device name | `Semaphore Watch` (`LINK_DEVICE_NAME`) |
| signal-cli version at deploy | |

## Apple

| Item | Value | `.env` key |
|---|---|---|
| Developer team | 10-character Team ID from developer.apple.com → Membership | `APPLE_TEAM_ID`, `APNS_TEAM_ID` |
| Bundle ID | unique to your team. Not the placeholder `com.example.semaphore.watch` | `WATCH_BUNDLE_ID`, `APNS_TOPIC` |
| APNs key ID | 10 characters, from the key you created | `APNS_KEY_ID` |
| APNs key file | `secrets/AuthKey_<KEYID>.p8` (**secret**, git-ignored, in the backup) | `APNS_KEY_PATH` |
| Watch | | |
| Build type | Debug / development signing → APNs sandbox | |

`watch/project.yml` does not hard-code the bundle id. It uses `$(SEMAPHORE_BUNDLE_ID)`, which
`scripts/watch.sh` writes into the git-ignored `watch/Config.xcconfig` from `WATCH_BUNDLE_ID`.

## Cloudflare

| Item | Value |
|---|---|
| Account | |
| Zone | your domain |
| Tunnel | name (default `semaphore`) and the tunnel ID from the dashboard |
| Public hostname | your hostname, for example `semaphore.example.com`, → `http://127.0.0.1:8787` (`PUBLIC_HOST`) |
| DNS | CNAME created by the tunnel route |
| Cloudflare Access | on or off (`CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET`) |

## Git

| Item | Value |
|---|---|
| Repo | |
| Default branch | |

## Change log

| Date | Change |
|---|---|
| | |
