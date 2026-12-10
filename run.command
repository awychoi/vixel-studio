#!/bin/bash
# Vixel Studio launcher — double-click from Finder or run from a terminal.
#
# Starts the studio on http://127.0.0.1:8765 (override with VIXEL_PORT) and
# opens the browser. The console output is appended to artifacts/server.log so
# a Finder-launched window that closes is not the only record of a failure.

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

if [ ! -x ".venv/bin/vixel" ]; then
    echo "error: .venv/bin/vixel is missing or not executable." >&2
    echo "run: uv sync --extra mlx" >&2
    exit 1
fi

mkdir -p artifacts

PORT="${VIXEL_PORT:-8765}"
LOG="artifacts/server.log"

{
    printf '\n--- %s | vixel serve --port %s ---\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$PORT"
} >> "$LOG"

set +e
.venv/bin/vixel serve --open --port "$PORT" 2>&1 | tee -a "$LOG"
STATUS=${PIPESTATUS[0]}
set -e

if [ "$STATUS" -ne 0 ]; then
    echo "vixel exited with status $STATUS; see $SCRIPT_DIR/$LOG" >&2
    # Keep a Finder-launched Terminal window open long enough to read this.
    if [ -t 0 ]; then
        read -r -p "Press Return to close..." _ || true
    fi
fi

exit "$STATUS"
