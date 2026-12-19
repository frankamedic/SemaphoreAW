# What to restart after a change

All commands run on the Mac that hosts Semaphore, in your checkout (for example `~/Developer/semaphore`).

| You changed… | Do this |
|---|---|
| Only Swift code in `watch/` (existing files) | ⌘R in Xcode. Nothing on the Mac side. |
| Added, removed or renamed Swift files, or edited `watch/project.yml` | `scripts/watch.sh` (regenerates the Xcode project), then ⌘R. It also restarts the relay, which is harmless. |
| `.env` (host, token, APNs settings) | `scripts/watch.sh`, then ⌘R. The token and host are baked into the app. |
| Relay code in `relay/src` | `launchctl kickstart -k gui/$(id -u)/com.semaphore.relay` |
| `relay/package.json` or `relay/bun.lock` | `cd relay && bun install --frozen-lockfile`, then restart the relay as above. |
| A feature that needs new data from the relay (a new field or endpoint) | Both: change the relay and restart it, then change the watch and ⌘R. |

## Pulling changes made elsewhere (Cursor PRs, another machine)

```bash
cd ~/Developer/semaphore && git pull
```

Then use the table above for whatever the pull touched (`git diff --stat HEAD@{1}` shows what changed).

**Never re-clone over this folder.** A fresh clone has none of the git-ignored files the live system needs:

- `.env`
- `secrets/*.p8`
- `data/`
- `relay/node_modules`
- `watch/Config.xcconfig`
- the generated Xcode project

The relay keeps running until its next restart, then fails: Cloudflare returns 502 and the watch shows "relay error 502". If it happens anyway:

```bash
cd ~/Developer/semaphore
hdiutil attach ~/Desktop/semaphore-secrets-*.dmg          # asks for the backup password
cp /Volumes/semaphore-secrets/env.txt .env
cp /Volumes/semaphore-secrets/secrets/*.p8 secrets/
chmod 600 .env secrets/*.p8
hdiutil detach /Volumes/semaphore-secrets
mkdir -p data/logs && chmod 700 data
(cd relay && bun install --frozen-lockfile)
scripts/watch.sh                                          # regenerates the Xcode project, restarts the relay
```

Then force-quit and reopen Semaphore on the watch. It registers for push again, because the new database has no device list.
