# Disaster recovery

Semaphore is built so that losing the Mac costs you about 30 minutes and no data you can't get back. The phone
keeps the full Signal history, and everything else is either in this repo, at Cloudflare, at Apple, or
regenerated.

## What lives where

| Piece | Lives in | In git? | If it's lost |
|---|---|---|---|
| Code, scripts, docs, watch project spec | This git repository | **yes** | Clone it. |
| `.env`: bearer token, IDs, settings | `~/Developer/semaphore/.env` | no | From the secrets backup. Or let `install.sh` make a new token, refill the IDs from your private copy of [DEPLOYMENT-RECORD.md](DEPLOYMENT-RECORD.md), and rebuild the watch app. |
| APNs key `AuthKey_<KEYID>.p8` | `~/Developer/semaphore/secrets/` | no | From the secrets backup. Apple **won't** let you download it again. Without a backup, make a new key (below). |
| Signal keys (the linked device) | `~/.local/share/signal-cli` | no, and **never back it up** | Re-link from the phone. Takes 2 minutes. |
| Message database | `~/Developer/semaphore/data/semaphore.db` | no | Gone. The watch starts fresh with new messages. The phone still has everything. |
| Cloudflare tunnel `semaphore`, route, DNS record | Your Cloudflare account | n/a | Survives losing the Mac. Reconnect a new Mac with `scripts/cloudflare.sh`. |
| Tunnel connector token | Cloudflare | n/a | Retrievable any time: `cloudflared tunnel token semaphore`, or dashboard → tunnel → Configure. |
| App ID, push capability, signing | Apple developer account | n/a | Xcode recreates profiles automatically on ⌘R. |
| `watch/Config.xcconfig`, Xcode project | Generated | no | `scripts/watch.sh` |
| The app on the watch | The watch | n/a | ⌘R from Xcode. |

Why not back up the Signal keys? Signal's encryption state moves forward with every message. A restored
copy is out of date, so the server and contacts reject it and messages fail to decrypt. Re-linking is clean
and fast. Same reason not to restore `~/.local/share/signal-cli` from Time Machine.

## The two backups to keep

1. **This repo.** Commit and push after every change (see [DEVELOPMENT.md](DEVELOPMENT.md)).
2. **The secrets image.** Create it on the Mac:
   ```bash
   cd ~/Developer/semaphore && scripts/backup-secrets.sh
   ```
   - It creates `~/Desktop/semaphore-secrets-<date>.dmg`, encrypted with AES-256, holding `env.txt` (your
     `.env`), `secrets/AuthKey_*.p8` and `RESTORE.txt`.
   - Put the image in your password manager as an attachment, or on iCloud Drive or a USB stick. Put its
     password in the password manager.
   - Re-run it after `scripts/rotate-token.sh` or a new APNs key.

   If you'd rather not keep a disk image: put the `.p8` file and the `RELAY_BEARER_TOKEN` value in a
   password-manager item. That's all that's irreplaceable. Everything else in `.env` belongs in your private
   copy of [DEPLOYMENT-RECORD.md](DEPLOYMENT-RECORD.md), not in a public commit.

---

## Scenario A: the Mac is dead, or you're moving to a new Mac

About 30 minutes. The watch app already on your wrist keeps working once the new Mac is up, as long as the
hostname and token stay the same (they do if you restore `.env`).

1. **Prepare the new Mac.**
   - Install Homebrew (https://brew.sh).
   - Install Xcode from the App Store, open it once, and sign in under Xcode → Settings → Accounts.
   - Install `git`. Use `gh` only if you clone from GitHub.
   - Turn on FileVault.
   - Turn off sleep: `sudo pmset -a sleep 0 autorestart 1`
2. **Clone.**
   ```bash
   mkdir -p ~/Developer && git clone <repository-url> ~/Developer/semaphore && cd ~/Developer/semaphore
   ```
3. **Restore the secrets.** Double-click the `.dmg` and enter its password, then:
   ```bash
   cp /Volumes/semaphore-secrets/env.txt .env
   cp /Volumes/semaphore-secrets/secrets/*.p8 secrets/
   chmod 600 .env secrets/*.p8
   ```
   No backup? Skip this step. Step 4 generates a new token. Afterwards, fill in `.env` from your private
   copy of [DEPLOYMENT-RECORD.md](DEPLOYMENT-RECORD.md) and follow Scenario C for the APNs key.
4. **Install.**
   ```bash
   scripts/install.sh
   ```
   It keeps an existing `.env`, installs everything, starts the services, and opens the link page.
5. **Re-link Signal.**
   - iPhone → Signal → Settings → Linked Devices → remove the old **Semaphore Watch**.
   - Scan the new code at http://127.0.0.1:8788/link.
6. **Reconnect the tunnel.**
   - If the old Mac still runs (you're moving, not recovering), stop its connector first:
     `sudo cloudflared service uninstall` on the old Mac. Otherwise both Macs serve the hostname and requests
     split between them.
   - Then, on the new Mac:
     ```bash
     scripts/cloudflare.sh
     ```
     The tunnel, route and DNS record already exist at Cloudflare. This only installs the connector.
7. **Watch.**
   - Restored `.env` (same token and host): nothing to rebuild. Force-quit and reopen Semaphore on the watch.
     It re-registers for push on launch, because the new database has no device list. Or use Watch →
     Settings → **Register again**.
   - New token: `scripts/watch.sh`, then ⌘R in Xcode.
8. **Check.**
   - `scripts/status.sh` → all services running, `public: {...}`, `no-auth: HTTP 401`.
   - Mac page → Push: **configured · 1 watch** → **Send test push**.
9. **Back up again** with `scripts/backup-secrets.sh` if anything changed.

## Scenario B: the repo folder was deleted or corrupted, but the Mac is fine

Signal keys (`~/.local/share/signal-cli`) and the cloudflared service are outside the repo, so they're
untouched.

```bash
cd ~/Developer && git clone <repository-url> semaphore && cd semaphore
# restore .env + .p8 from the secrets image (Scenario A, step 3)
scripts/install.sh            # re-renders the launchd plists and restarts services
```

- signal-cli is still linked. http://127.0.0.1:8788 shows the event stream connected with no re-link.
- The message database starts empty.
- Reopen the watch app so it re-registers for push.

## Scenario C: the APNs key is lost (no backup)

1. developer.apple.com → Certificates, IDs & Profiles → Keys → **+** → *Apple Push Notifications service* →
   **Sandbox & Production** → download the new `AuthKey_NEWKEYID.p8`.
   - A team can have only 2 APNs keys. If you're at the limit, revoke an old key first.
2. Put the key in `secrets/` and update `.env`:
   ```
   APNS_KEY_ID=NEWKEYID
   APNS_KEY_PATH=./secrets/AuthKey_NEWKEYID.p8
   ```
3. Restart the relay: `launchctl kickstart -k gui/$(id -u)/com.semaphore.relay`. No watch rebuild needed.
4. Update [DEPLOYMENT-RECORD.md](DEPLOYMENT-RECORD.md) and re-run `scripts/backup-secrets.sh`.

## Scenario D: the bearer token is lost or leaked

```bash
scripts/rotate-token.sh     # new token, restarts the relay, regenerates the watch config, opens Xcode
```

Then ⌘R to the watch and re-run `scripts/backup-secrets.sh`. The old token stops working immediately.

## Scenario E: the Cloudflare tunnel was deleted

Redo [SETUP.md §4a](SETUP.md#4a-create-the-tunnel-and-route-cloudflare-dashboard-once-per-account), then
`scripts/cloudflare.sh` (it replaces the old connector). As long as you use the same hostname, the watch
needs no rebuild.

## Scenario F: Signal unlinked the device

This happens if you removed it on the phone, or the phone was reset or replaced. See
[RUNBOOK.md → Re-link Signal](RUNBOOK.md#re-link-signal). No watch changes are needed.

## Scenario G: new watch, or the app was deleted from the watch

`scripts/watch.sh`, then ⌘R with the new watch as the destination. On the watch, turn on Developer Mode,
allow Notifications, and allow the Microphone the first time you record.

## Scenario H: the app on the watch stopped launching after about a year

Development-signed apps expire when their provisioning profile does (1 year with a paid developer account).
The Apple Developer Program also has to be renewed yearly. Fix: open Xcode → ⌘R to the watch. Xcode renews
the profile.

---

## Restore drill (do once, so the real thing is boring)

On any Mac with Homebrew, Xcode and `gh`:

1. Clone to a scratch folder.
2. Mount the secrets image and check that `env.txt` and the `.p8` are there and readable.
3. `cd relay && bun install && bun test` → 31 pass.

Don't run `install.sh` on a second Mac while the real one is live. It would start a second signal-cli with no
link, which is harmless, but a second `scripts/cloudflare.sh` would split traffic.
