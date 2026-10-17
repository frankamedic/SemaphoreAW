#!/usr/bin/env bash
# Follow all service logs. Relay logs never contain message text.
source "$(dirname "$0")/lib.sh"
files=("$REPO/data/logs/relay.log" "$REPO/data/logs/signal-cli.log")
# cloudflared runs as a system service and logs to /Library/Logs (readable by admin users).
for f in /Library/Logs/com.cloudflare.cloudflared.err.log /Library/Logs/com.cloudflare.cloudflared.out.log; do
  [[ -r "$f" ]] && files+=("$f")
done
tail -n 30 -F "${files[@]}" 2>/dev/null
