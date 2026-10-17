#!/usr/bin/env bash
# Keeps signal-cli current (old builds stop working as Signal changes its servers). Runs weekly via launchd.
source "$(dirname "$0")/lib.sh"
echo "== $(date) =="
before="$(signal-cli --version 2>/dev/null || echo unknown)"
brew update --quiet >/dev/null 2>&1 || true
brew upgrade signal-cli 2>&1 | tail -3 || true
brew upgrade cloudflared 2>&1 | tail -1 || true
after="$(signal-cli --version 2>/dev/null || echo unknown)"
if [[ "$before" != "$after" ]]; then
  echo "signal-cli: $before → $after; restarting the daemon"
  restart_agent com.semaphore.signal-cli || true
  sleep 10
fi
# cloudflared runs as root (system service); a new binary takes effect on its next restart or reboot.
# signal-cli keeps every received attachment forever; the relay keeps its own 30-day cache.
find "$HOME/.local/share/signal-cli/attachments" -type f -mtime +30 -delete 2>/dev/null || true
echo "signal-cli: $after"
curl -fsS --max-time 5 "http://127.0.0.1:$(env_or ADMIN_PORT 8788)/healthz" || echo "relay healthz failed"
echo
