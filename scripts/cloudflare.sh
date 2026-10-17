#!/usr/bin/env bash
# Connects this Mac to the dashboard-managed Cloudflare Tunnel and installs cloudflared as a
# system service (starts at boot, no login needed). The public hostname → relay route lives in
# the Cloudflare dashboard, not on this Mac.
#
# Usage: scripts/cloudflare.sh [tunnel-name] [public-host]
#   tunnel name defaults to semaphore
#   public host defaults to PUBLIC_HOST in .env (example: semaphore.example.com)
source "$(dirname "$0")/lib.sh"

TUNNEL="${1:-semaphore}"
if [[ -n "${2:-}" ]]; then HOST="$2"; else HOST="$(env_or PUBLIC_HOST "")"; fi
[[ -n "$HOST" ]] || die "No public hostname. Set PUBLIC_HOST in .env, or pass it:
  scripts/cloudflare.sh semaphore semaphore.example.com"
RELAY_PORT="$(env_or RELAY_PORT 8787)"
command -v cloudflared >/dev/null || brew install cloudflared

say "Cloudflare login (one-time per Mac)"
if [[ -f "$HOME/.cloudflared/cert.pem" ]]; then ok "already logged in"
else
  echo "  A browser window opens: pick the zone for $HOST and click Authorize."
  cloudflared tunnel login
fi

say "Fetching the connector token for tunnel '$TUNNEL'"
TOKEN="$(cloudflared tunnel token "$TUNNEL" 2>/dev/null || true)"
if [[ -z "$TOKEN" ]]; then
  die "Tunnel '$TUNNEL' doesn't exist yet. Create it once in the dashboard, then re-run this script:
    dash.cloudflare.com → Networking → Tunnels → Create Tunnel → name: $TUNNEL
    Routes → Add route → Published application:
      subdomain + domain = $HOST
      service URL        = http://127.0.0.1:$RELAY_PORT   (127.0.0.1, not localhost — the relay is IPv4-only)"
fi
ok "got token (not shown)"

say "Installing cloudflared as a system service (asks for your Mac password)"
if sudo launchctl print system/com.cloudflare.cloudflared >/dev/null 2>&1; then
  warn "a cloudflared service is already installed; replacing it"
  sudo cloudflared service uninstall || true
fi
sudo cloudflared service install "$TOKEN"
unset TOKEN
ok "cloudflared service installed (LaunchDaemon com.cloudflare.cloudflared)"

env_set PUBLIC_HOST "$HOST"
ok "PUBLIC_HOST=$HOST"

say "Checking https://$HOST"
code=""
for _ in $(seq 1 20); do
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "https://$HOST/v1/health" || true)"
  [[ "$code" == "401" || "$code" == "403" ]] && break
  sleep 3
done
case "$code" in
  401) ok "https://$HOST is live (401 without a token = correct)" ;;
  403) ok "https://$HOST is live behind Cloudflare Access (403 without the service token = correct)" ;;
  *)   warn "https://$HOST answered '$code'. Check the tunnel's route in the dashboard (service URL http://127.0.0.1:$RELAY_PORT)." ;;
esac
echo "Next: scripts/watch.sh, then ⌘R in Xcode."
