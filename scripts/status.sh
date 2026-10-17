#!/usr/bin/env bash
# Quick health report: services, relay, public endpoint.
source "$(dirname "$0")/lib.sh"
for l in com.semaphore.signal-cli com.semaphore.relay com.semaphore.update; do
  if launchctl print "$GUI/$l" >/dev/null 2>&1; then
    st="$(launchctl print "$GUI/$l" | awk -F'= ' '/^[[:space:]]+state = /{print $2; exit}' || true)"
    printf '  %-28s %s\n' "$l" "${st:-loaded}"
  else
    printf '  %-28s %s\n' "$l" "not installed"
  fi
done
# cloudflared runs as a system LaunchDaemon (installed by scripts/cloudflare.sh), not a user agent.
if pgrep -qx cloudflared; then printf '  %-28s %s\n' "cloudflared (system service)" "running"
elif [[ -f /Library/LaunchDaemons/com.cloudflare.cloudflared.plist ]]; then printf '  %-28s %s\n' "cloudflared (system service)" "installed, NOT running"
else printf '  %-28s %s\n' "cloudflared (system service)" "not installed — run scripts/cloudflare.sh"; fi
echo
echo "relay:   $(curl -fsS --max-time 5 "http://127.0.0.1:$(env_or ADMIN_PORT 8788)/healthz" 2>/dev/null || echo 'not answering')"
HOST="$(env_get PUBLIC_HOST)"
if [[ -n "$HOST" ]]; then
  hdr=(-H "Authorization: Bearer $(env_get RELAY_BEARER_TOKEN)")
  if [[ -n "$(env_get CF_ACCESS_CLIENT_ID)" ]]; then
    hdr+=(-H "CF-Access-Client-Id: $(env_get CF_ACCESS_CLIENT_ID)" -H "CF-Access-Client-Secret: $(env_get CF_ACCESS_CLIENT_SECRET)")
  fi
  echo "public:  $(curl -sS --max-time 10 "${hdr[@]}" "https://$HOST/v1/health" 2>&1 | head -c 400)"
  echo "no-auth: HTTP $(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "https://$HOST/v1/health") (expect 401, or 403 with Cloudflare Access)"
fi
echo
echo "last relay log lines:"
tail -5 "$REPO/data/logs/relay.log" 2>/dev/null || true
