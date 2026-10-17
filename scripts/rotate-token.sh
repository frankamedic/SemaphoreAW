#!/usr/bin/env bash
# New bearer token: restarts the relay and regenerates the watch config. Rebuild the watch app afterwards (⌘R).
source "$(dirname "$0")/lib.sh"
env_set RELAY_BEARER_TOKEN "$(openssl rand -hex 32)"
ok "new RELAY_BEARER_TOKEN"
restart_agent com.semaphore.relay && ok "relay restarted (old token rejected from now on)"
"$REPO/scripts/watch.sh"
