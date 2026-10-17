#!/usr/bin/env bash
# Stops and removes the launchd services. Data stays unless you pass --purge.
source "$(dirname "$0")/lib.sh"
for l in com.semaphore.update com.semaphore.relay com.semaphore.signal-cli; do
  launchctl bootout "$GUI/$l" 2>/dev/null && ok "stopped $l" || true
  rm -f "${AGENTS:?}/${l:?}.plist"
done
if [[ -f /Library/LaunchDaemons/com.cloudflare.cloudflared.plist ]]; then
  warn "cloudflared (the tunnel) is still installed as a system service. Remove it with: sudo cloudflared service uninstall"
fi
if [[ "${1:-}" == "--purge" ]]; then
  rm -rf "${REPO:?}/data"
  ok "deleted relay data (signal-cli keys in ~/.local/share/signal-cli are untouched; unlink the device from your phone)"
fi
