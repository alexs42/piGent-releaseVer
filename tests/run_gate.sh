#!/usr/bin/env bash
# The 100% gate for piGent. Order: offline unit tests on the repository tree -> install the skill
# -> installed-copy integrity -> live runs against the local model. Every stage must pass; the
# live stage runs only when pi and the endpoint answer and is otherwise REPORTED as pending.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
REPO="$(cd .. && pwd)"

echo "=== Stage 1/4: unit tests (repository tree) ==="
python3 -m pytest -m unit -q || { echo "GATE FAILED at unit stage"; exit 1; }

echo "=== Stage 2/4: install the skill ==="
bash "$REPO/install.sh" || { echo "GATE FAILED: install.sh errored"; exit 1; }

echo "=== Stage 3/4: installed-copy integrity ==="
python3 -m pytest -m sync -q || { echo "GATE FAILED at sync stage"; exit 1; }

echo "=== Stage 4/4: live runs against the local model (live_pi) ==="
if node "$HOME/.claude/skills/pigent-runtime/scripts/pigent.mjs" status >/dev/null 2>&1; then
  python3 -m pytest -m live_pi -q || { echo "GATE FAILED at live_pi stage"; exit 1; }
  echo "GATE: 100% PASS including live runs."
else
  echo "GATE: all offline stages 100% PASS; live_pi is PENDING: the pi launcher or the model endpoint is not ready."
  exit 2
fi
