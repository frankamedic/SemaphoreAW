#!/usr/bin/env bash
# Packs everything git doesn't have (.env and the APNs .p8 key) into one password-protected disk image.
# Store it off this Mac: password manager attachment, iCloud Drive, USB stick. Restore: docs/DISASTER-RECOVERY.md.
#
# This script never runs git. The image holds plaintext secrets inside the encryption, so it must not
# land in the repo. The default path is ~/Desktop. *.dmg is git-ignored as a backstop.
#
# Usage: scripts/backup-secrets.sh [output.dmg]
#   default output: ~/Desktop/semaphore-secrets-YYYY-MM-DD.dmg
source "$(dirname "$0")/lib.sh"
[[ "$(uname)" == "Darwin" ]] || die "Run this on the Mac."
[[ -f "$ENV_FILE" ]] || die "No .env here — nothing to back up."

OUT="${1:-$HOME/Desktop/semaphore-secrets-$(date +%F).dmg}"
if [[ "$OUT" != /* ]]; then OUT="$PWD/$OUT"; fi
out_parent="$(dirname "$OUT")"
[[ -d "$out_parent" ]] || die "Output directory does not exist: $out_parent"
OUT="$(cd "$out_parent" && pwd)/$(basename "$OUT")"
case "$OUT" in
  "$REPO"|"$REPO"/*)
    die "Refusing to write the backup inside the repo ($OUT). Pass a path outside it, or omit the argument to use ~/Desktop." ;;
esac
[[ -e "$OUT" ]] && die "$OUT already exists. Pass another path or delete it first."

STAGE="$(mktemp -d)"
trap 'rm -rf "${STAGE:?}"' EXIT
DIR="$STAGE/semaphore-secrets"
mkdir -p "$DIR/secrets"
chmod 700 "$STAGE" "$DIR"

cp "$ENV_FILE" "$DIR/env.txt"                     # visible name; restore copies it back to .env
n=0
for k in "$REPO"/secrets/*.p8; do [[ -f "$k" ]] && cp "$k" "$DIR/secrets/" && n=$((n+1)); done
(( n > 0 )) || warn "no .p8 key in secrets/ — the backup will only contain .env"

cat > "$DIR/RESTORE.txt" <<TXT
Semaphore secrets backup — $(date)
From: $(scutil --get ComputerName 2>/dev/null || hostname)  repo: $REPO

Restore onto a fresh clone (see docs/DISASTER-RECOVERY.md for the full flow).
This backup was taken from: $REPO
  cp /Volumes/semaphore-secrets/env.txt "\$HOME/Developer/semaphore/.env"
  cp /Volumes/semaphore-secrets/secrets/*.p8 "\$HOME/Developer/semaphore/secrets/"
  chmod 600 "\$HOME/Developer/semaphore/.env" "\$HOME/Developer/semaphore/secrets/"*.p8
If you cloned somewhere else, copy into that directory instead. Do not commit .env or the .p8.
TXT

say "Creating encrypted disk image (AES-256)"
echo "  Pick a password you'll still know after a disaster, and save it in your password manager."
hdiutil create -quiet -volname semaphore-secrets -srcfolder "$DIR" -format UDZO -encryption AES-256 "$OUT" \
  || die "hdiutil failed"
ok "$OUT  (.env + $n key file(s))"
echo "Move it off this Mac. Re-run after rotating the token or the APNs key."
