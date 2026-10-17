#!/usr/bin/env bash
# One-time setup on your Mac. Safe to re-run.
source "$(dirname "$0")/lib.sh"

[[ "$(uname)" == "Darwin" ]] || die "Run this on the Mac that will host Semaphore (macOS)."

# launchd jobs can't read ~/Desktop, ~/Documents, ~/Downloads or iCloud Drive without extra privacy grants.
case "$REPO" in
  "$HOME/Desktop"*|"$HOME/Documents"*|"$HOME/Downloads"*|"$HOME/Library/Mobile Documents"*)
    die "Move the repo out of Desktop/Documents/Downloads/iCloud first (launchd can't read those):
    mkdir -p ~/Developer && mv \"$REPO\" ~/Developer/semaphore && cd ~/Developer/semaphore && scripts/install.sh" ;;
esac

command -v brew >/dev/null || die "Install Homebrew first: https://brew.sh"

say "Installing dependencies (Homebrew)"
brew list signal-cli >/dev/null 2>&1 || brew install signal-cli
ok "signal-cli $(signal-cli --version 2>/dev/null | awk '{print $2}')"
command -v bun >/dev/null || brew install oven-sh/bun/bun
if ! ver_ge "$(bun --version)" 1.4.0; then
  warn "bun $(bun --version) is too old (need ≥ 1.4); upgrading"
  if [[ "$(command -v bun)" == "$HOME/.bun/"* ]]; then bun upgrade; else brew upgrade bun 2>/dev/null || bun upgrade; fi
  hash -r
  ver_ge "$(bun --version)" 1.4.0 || die "bun is still $(bun --version). Run 'bun upgrade' and re-run."
fi
ok "bun $(bun --version)"
command -v xcodegen >/dev/null || brew install xcodegen
ok "xcodegen"
command -v cloudflared >/dev/null || brew install cloudflared
ok "cloudflared"

say "Configuring .env"
if [[ ! -f "$ENV_FILE" ]]; then cp "$REPO/.env.example" "$ENV_FILE"; ok "created .env from .env.example"; fi
chmod 600 "$ENV_FILE"
if [[ -z "$(env_get RELAY_BEARER_TOKEN)" ]]; then
  env_set RELAY_BEARER_TOKEN "$(openssl rand -hex 32)"
  ok "generated RELAY_BEARER_TOKEN"
fi
mkdir -p "$REPO/data/logs" "$REPO/secrets"
chmod 700 "$REPO/data" "$REPO/secrets"

SIG_PORT="$(env_or SIGNAL_CLI_PORT 8686)"
RELAY_PORT="$(env_or RELAY_PORT 8787)"
ADMIN_PORT="$(env_or ADMIN_PORT 8788)"
for p in "$SIG_PORT" "$RELAY_PORT" "$ADMIN_PORT"; do
  owner="$(lsof -nP -iTCP:"$p" -sTCP:LISTEN 2>/dev/null | awk 'NR==2{print $1}' || true)"
  case "$owner" in
    ""|java|signal-cl*|bun) ;;
    *) die "Port $p is already used by $owner. Pick another port in .env and re-run." ;;
  esac
done

say "Installing relay dependencies"
(cd "$REPO/relay" && { bun install --frozen-lockfile >/dev/null 2>&1 || bun install >/dev/null; })
ok "bun install"

say "Running relay tests"
# One retry: a timing-sensitive test can flake on a busy machine.
if (cd "$REPO/relay" && { bun test >"$REPO/data/logs/install-tests.log" 2>&1 || bun test >"$REPO/data/logs/install-tests.log" 2>&1; }); then
  ok "$(grep -E '^ *[0-9]+ pass' "$REPO/data/logs/install-tests.log" | tr -s ' ' || true)"
else
  tail -30 "$REPO/data/logs/install-tests.log"
  die "Relay tests failed — don't deploy. Full log: data/logs/install-tests.log"
fi

say "Starting services (launchd)"
render_plist com.semaphore.signal-cli >/dev/null && load_agent com.semaphore.signal-cli
if wait_http "http://127.0.0.1:$SIG_PORT/api/v1/check" 60; then ok "signal-cli daemon on 127.0.0.1:$SIG_PORT"
else warn "signal-cli didn't answer yet. Check: tail -50 data/logs/signal-cli.log"; fi

render_plist com.semaphore.relay >/dev/null && load_agent com.semaphore.relay
if wait_http "http://127.0.0.1:$ADMIN_PORT/healthz" 30; then ok "relay on 127.0.0.1:$RELAY_PORT (admin page on :$ADMIN_PORT)"
else warn "relay didn't answer yet. Check: tail -50 data/logs/relay.log"; fi

render_plist com.semaphore.update >/dev/null && load_agent com.semaphore.update
ok "weekly signal-cli auto-update (Sundays 04:17)"

say "Power and disk"
if pmset -g | grep -qE '^ *sleep +0( |$)'; then ok "system sleep is off"
else warn "System sleep is on. Turn it off so Signal keeps flowing:  sudo pmset -a sleep 0 autorestart 1"; fi
if fdesetup status 2>/dev/null | grep -q "On"; then ok "FileVault is on"
else warn "FileVault is off. Turn it on — messages are stored decrypted in $REPO/data"; fi

bold "
Next: link Signal. Opening http://127.0.0.1:$ADMIN_PORT/link
Scan the code from your iPhone: Signal → Settings → Linked Devices → Link New Device."
open "http://127.0.0.1:$ADMIN_PORT/link" 2>/dev/null || true
