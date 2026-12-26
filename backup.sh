#!/usr/bin/env bash
# Snapshot this project to a timestamped folder next to it.
# Usage:  bash backup.sh [label]        e.g.  bash backup.sh los-fix
# Excludes node_modules (huge + regenerable via `npm install`) and transient logs.
# Restore = copy a snapshot's contents back over the project folder, then `npm install`.
set -euo pipefail

SRC="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(dirname "$SRC")/mineflayer-bot-backups"
STAMP="$(date +%Y-%m-%d_%H%M%S)"
LABEL=""

if [ -n "${1:-}" ]; then
  # Allow only letters, numbers, underscores, and hyphens in labels
  sanitized_label=$(printf '%s' "$1" | tr -c 'A-Za-z0-9_-' '_')
  sanitized_label="${sanitized_label#_}"
  sanitized_label="${sanitized_label%_}"
  sanitized_label="${sanitized_label:0:40}"
  if [ -z "$sanitized_label" ]; then
    echo "invalid label: must contain alphanumeric characters, '_' or '-'" >&2
    exit 1
  fi
  LABEL="_${sanitized_label}"
fi

DEST="${ROOT}/${STAMP}${LABEL}"

mkdir -p "$DEST"
cd "$SRC"

tar --exclude=./node_modules --exclude=./.git --exclude=./bot.log \
    --exclude=./smoke.log -cf - . | tar -xf - -C "$DEST"

echo "backed up -> $DEST"
echo "size: $(du -sh "$DEST" 2>/dev/null | cut -f1)"
echo "files: $(find "$DEST" -type f | wc -l)"
