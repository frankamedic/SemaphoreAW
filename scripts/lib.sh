#!/usr/bin/env bash
# Shared helpers for Semaphore scripts. Source this; don't run it.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="$REPO/.env"
AGENTS="$HOME/Library/LaunchAgents"
GUI="gui/$(id -u)"

bold() { printf '\033[1m%s\033[0m\n' "$*"; }
say()  { printf '\n\033[1m▸ %s\033[0m\n' "$*"; }
ok()   { printf '  \033[32m✓\033[0m %s\n' "$*"; }
warn() { printf '  \033[33m!\033[0m %s\n' "$*"; }
die()  { printf '\n\033[31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

env_get() {
  [[ -f "$ENV_FILE" ]] || return 0
  local v
  v="$(grep -E "^$1=" "$ENV_FILE" | tail -1 | cut -d= -f2- || true)"
  v="${v%\"}"; v="${v#\"}"
  printf '%s' "$v"
}

env_set() {
  local key="$1" val="$2"
  touch "$ENV_FILE"
  if grep -qE "^${key}=" "$ENV_FILE"; then
    KEY="$key" VAL="$val" perl -pi -e 's/^\Q$ENV{KEY}\E=.*$/$ENV{KEY}=$ENV{VAL}/' "$ENV_FILE"
  else
    printf '%s=%s\n' "$key" "$val" >> "$ENV_FILE"
  fi
}

env_or() { local v; v="$(env_get "$1")"; printf '%s' "${v:-$2}"; }

brew_prefix() { brew --prefix 2>/dev/null || echo /opt/homebrew; }

# render_plist <label>: fills a template from infra/launchd into ~/Library/LaunchAgents
render_plist() {
  local label="$1"
  local tpl="$REPO/infra/launchd/$label.plist.template"
  local out="$AGENTS/$label.plist"
  mkdir -p "$AGENTS"
  env REPO="$REPO" HOME_DIR="$HOME" BREW_PREFIX="$(brew_prefix)" \
      SIGNAL_CLI="$(command -v signal-cli || true)" BUN="$(command -v bun || true)" \
      SIGNAL_CLI_PORT="$(env_or SIGNAL_CLI_PORT 8686)" \
    perl -pe 's/__REPO__/$ENV{REPO}/g; s/__HOME__/$ENV{HOME_DIR}/g; s/__BREW_PREFIX__/$ENV{BREW_PREFIX}/g;
              s/__SIGNAL_CLI__/$ENV{SIGNAL_CLI}/g; s/__BUN__/$ENV{BUN}/g;
              s/__SIGNAL_CLI_PORT__/$ENV{SIGNAL_CLI_PORT}/g;' "$tpl" > "$out"
  plutil -lint "$out" >/dev/null || die "Generated $out is not a valid plist"
  printf '%s' "$out"
}

load_agent() {
  local label="$1" plist="$AGENTS/$1.plist"
  launchctl bootout "$GUI/$label" 2>/dev/null || true
  # bootout is asynchronous; give launchd a moment before bootstrapping again
  for _ in 1 2 3 4 5; do launchctl print "$GUI/$label" >/dev/null 2>&1 || break; sleep 1; done
  launchctl bootstrap "$GUI" "$plist"
  launchctl enable "$GUI/$label" 2>/dev/null || true
}

restart_agent() { launchctl kickstart -k "$GUI/$1"; }

agent_running() { launchctl print "$GUI/$1" 2>/dev/null | grep -q 'state = running'; }

wait_http() { # wait_http <url> <seconds>
  local url="$1" secs="${2:-30}"
  for ((i=0; i<secs; i++)); do
    curl -fsS -o /dev/null --max-time 2 "$url" 2>/dev/null && return 0
    sleep 1
  done
  return 1
}

json_get() { # json_get '<perl expression on $d>' < json
  perl -MJSON::PP -0777 -ne 'my $d = decode_json($_); print eval { '"$1"' } // ""'
}

# ver_ge A B → true when version A >= B (numeric dotted compare)
# shellcheck disable=SC2206  # splitting on IFS=. is the point
ver_ge() {
  local IFS=.
  local -a a=($1) b=($2)
  local i
  for i in 0 1 2; do
    (( ${a[i]:-0} > ${b[i]:-0} )) && return 0
    (( ${a[i]:-0} < ${b[i]:-0} )) && return 1
  done
  return 0
}
