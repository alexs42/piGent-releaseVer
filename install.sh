#!/usr/bin/env bash
# install.sh — install piGent into this machine's Claude Code setup.
#
#   bash install.sh          copy skill/pigent-runtime -> ~/.claude/skills/pigent-runtime
#   bash install.sh --all    also copy claude/agents/pigent.md -> ~/.claude/agents/ and
#                            claude/commands/piGent.md -> ~/.claude/commands/ (user level)
#   bash install.sh --check  report what differs, change nothing
#
# Skip --all when a project already ships the agent and command in its own .claude/ tree,
# because Claude Code loads both and the user-level copy takes precedence for skills. Idempotent: only files that differ are copied.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CLAUDE_HOME="${CLAUDE_HOME:-$HOME/.claude}"
MODE="skill"; CHECK=0
for a in "$@"; do
  case "$a" in
    --all) MODE="all" ;;
    --check) CHECK=1 ;;
    -h|--help) sed -n '2,13p' "$0"; exit 0 ;;
    *) echo "install.sh: unknown option $a" >&2; exit 2 ;;
  esac
done

changed=0; differing=0
sync_file() { # src dst
  if [ ! -f "$2" ] || ! cmp -s "$1" "$2"; then
    differing=$((differing + 1))
    if [ "$CHECK" = 1 ]; then echo "[pigent] differs: $2"; return; fi
    mkdir -p "$(dirname "$2")" && cp "$1" "$2" && echo "[pigent] installed $2" && changed=$((changed + 1))
  fi
}

while IFS= read -r f; do
  rel="${f#$HERE/skill/pigent-runtime/}"
  sync_file "$f" "$CLAUDE_HOME/skills/pigent-runtime/$rel"
done < <(find "$HERE/skill/pigent-runtime" -type f)

if [ "$MODE" = "all" ]; then
  sync_file "$HERE/claude/agents/pigent.md" "$CLAUDE_HOME/agents/pigent.md"
  sync_file "$HERE/claude/commands/piGent.md" "$CLAUDE_HOME/commands/piGent.md"
fi

if [ "$CHECK" = 1 ]; then
  echo "[pigent] $differing file(s) differ"; exit $(( differing > 0 ? 1 : 0 ))
fi
echo "[pigent] $changed file(s) copied; skill at $CLAUDE_HOME/skills/pigent-runtime"

if ! command -v node >/dev/null 2>&1; then
  echo "[pigent] node was not found; piGent needs Node.js 22.19 or newer" >&2; exit 1
fi
RUNNER="$CLAUDE_HOME/skills/pigent-runtime/scripts/pigent.mjs"
if ! node "$RUNNER" status; then
  echo "[pigent] piGent is installed, but no working local model was found. The README explains how to connect one in ~/.pi/agent/models.json."
  echo "[pigent] If you use only a cloud model, check the setup with: node $RUNNER status --cloud"
fi
