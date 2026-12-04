#!/usr/bin/env bash
# Publish completion for Pi-spawned Claude sessions, not arbitrary Claude turns.
set -euo pipefail
[[ -n "${PI_CLAUDE_SENTINEL:-}" ]] || exit 0
hook="$(dirname "$0")/on-stop.py"
export PYTHONUTF8=1
if [[ "$OSTYPE" == msys* || "$OSTYPE" == cygwin* ]]; then
  if command -v py >/dev/null; then exec py -3 "$hook"; fi
fi
exec python3 "$hook"
