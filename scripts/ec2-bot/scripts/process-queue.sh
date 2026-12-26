#!/bin/bash
# process-queue.sh - compatibility wrapper around the Python queue processor.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
set -a
source "$SCRIPT_DIR/lib/config.sh"
set +a
export BOT_SCRIPTS_DIR="$SCRIPT_DIR"

# Cron runs this every minute and the queue is almost always empty. The Python
# processor does nothing in that case, so do not start it. The pattern must
# match queue_files() in lib/bot_harness/paths.py.
compgen -G "$BOT_QUEUE_DIR/queue-*.json" >/dev/null || exit 0

exec env PYTHONPATH="$SCRIPT_DIR/lib${PYTHONPATH:+:$PYTHONPATH}" python3 -m bot_harness queue "$@"
