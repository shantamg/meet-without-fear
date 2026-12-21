#!/bin/bash
# Clear stale lockfiles, heartbeats and answered waiting-human markers, and kill stuck Claude processes
# Runs every 5 minutes via cron
#
# Process lifecycle detection:
#   1. Activity-based: checks heartbeat files (touched by PostToolUse hook after
#      every tool call) and log file modification time. If either shows recent
#      activity, the process is considered alive regardless of total age.
#   2. AI triage: when a process appears idle (no activity in IDLE_THRESHOLD_MIN),
#      spawns a lightweight Claude instance to analyze the log and decide whether
#      to kill, extend, or escalate to a human.
#   3. Hard safety cap: processes exceeding HARD_CAP_MIN are killed regardless
#      of activity — a safety net for runaway loops.

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
source "$SCRIPT_DIR/lib/config.sh"

LOGFILE="${BOT_LOG_DIR}/lock-cleanup.log"

# On-disk prefix for bot-owned paths (lockfiles, temp files, worktree dirs).
# Differs from $BOT_NAME after the slam-bot → slam-paws rename:
#   BOT_NAME is the identity ("slam-paws"), but LOCK_PREFIX is still "/tmp/slam-bot"
#   and files on disk still use the "slam-bot-" prefix. Match on this, not BOT_NAME.
BOT_DISK_PREFIX="${LOCK_PREFIX##*/}"

mkdir -p "$HEARTBEAT_DIR" 2>/dev/null || true

# The only removal this script makes. It removes exactly one of the bot's own
# files: a lock, a heartbeat or a waiting-human marker. Never a folder, never a
# link, never recursively, and not at all when the setting the path was built
# from is empty.
#   $1  the setting the path was built from (must not be empty)
#   $2  the path
remove_bot_file() {
  [ -n "$1" ] && [ -n "$2" ] || return 0
  [ -f "$2" ] && [ ! -L "$2" ] || return 0
  rm -f -- "$2"
}

for LOCK in "${LOCK_PREFIX}"-*.lock; do
  [ -n "$LOCK_PREFIX" ] || break
  [ -f "$LOCK" ] && [ ! -L "$LOCK" ] || continue

  SLUG=$(basename "$LOCK" | sed "s/^${BOT_DISK_PREFIX}-//; s/\.lock$//")
  PID=$(cat "$LOCK" 2>/dev/null)
  LOCK_AGE_MIN=$(( ($(date +%s) - $(stat -c %Y "$LOCK")) / 60 ))

  # If PID is empty or not a number, it's a legacy lock — just check age
  if [ -z "$PID" ] || ! [[ "$PID" =~ ^[0-9]+$ ]]; then
    if [ "$LOCK_AGE_MIN" -ge "$IDLE_THRESHOLD_MIN" ]; then
      remove_bot_file "$LOCK_PREFIX" "$LOCK"
      echo "[$(date)] Removed orphan lock for $SLUG (no PID, ${LOCK_AGE_MIN}m old)" >> "$LOGFILE"
    fi
    continue
  fi

  # PID exists — check if process is still running
  if ! kill -0 "$PID" 2>/dev/null; then
    # Process is dead, lock is stale — clean up heartbeat too
    remove_bot_file "$LOCK_PREFIX" "$LOCK"
    remove_bot_file "$HEARTBEAT_DIR" "$HEARTBEAT_DIR/heartbeat-${PID}.txt"
    echo "[$(date)] Removed stale lock for $SLUG (PID $PID dead, ${LOCK_AGE_MIN}m old)" >> "$LOGFILE"
    continue
  fi

  # ── Process is alive — check activity ──

  # Find the most recent activity signal: heartbeat file or log file mtime
  LAST_ACTIVITY=0

  # Check heartbeat (most reliable — updated by PostToolUse hook after every tool call)
  HEARTBEAT_FILE="$HEARTBEAT_DIR/heartbeat-${PID}.txt"
  if [ -f "$HEARTBEAT_FILE" ]; then
    HB_MTIME=$(stat -c %Y "$HEARTBEAT_FILE" 2>/dev/null || echo 0)
    [ "$HB_MTIME" -gt "$LAST_ACTIVITY" ] && LAST_ACTIVITY=$HB_MTIME
  fi

  # Check log file mtime as fallback (log slug matches lock slug)
  LOGDIR="$BOT_LOG_DIR"
  LOG_CANDIDATE="$LOGDIR/${SLUG}.log"
  if [ -f "$LOG_CANDIDATE" ]; then
    LOG_MTIME=$(stat -c %Y "$LOG_CANDIDATE" 2>/dev/null || echo 0)
    [ "$LOG_MTIME" -gt "$LAST_ACTIVITY" ] && LAST_ACTIVITY=$LOG_MTIME
  fi

  NOW=$(date +%s)
  if [ "$LAST_ACTIVITY" -gt 0 ]; then
    IDLE_MIN=$(( (NOW - LAST_ACTIVITY) / 60 ))
  else
    # No activity signal found — fall back to lock age as idle time
    IDLE_MIN=$LOCK_AGE_MIN
  fi

  # ── Decision logic ──

  # Hard safety cap: kill regardless of activity
  if [ "$LOCK_AGE_MIN" -ge "$HARD_CAP_MIN" ]; then
    pkill -P "$PID" 2>/dev/null
    kill "$PID" 2>/dev/null
    sleep 2
    kill -9 "$PID" 2>/dev/null
    remove_bot_file "$LOCK_PREFIX" "$LOCK"
    remove_bot_file "$HEARTBEAT_DIR" "$HEARTBEAT_DIR/heartbeat-${PID}.txt"
    echo "[$(date)] HARD CAP: killed $SLUG (PID $PID, ${LOCK_AGE_MIN}m old, idle ${IDLE_MIN}m)" >> "$LOGFILE"

    curl -s -X POST https://slack.com/api/chat.postMessage \
      -H "Authorization: Bearer $SLACK_BOT_TOKEN" \
      -H "Content-Type: application/json" \
      -d "$(jq -n --arg ch "$BOT_OPS_CHANNEL_ID" --arg slug "$SLUG" --arg age "$LOCK_AGE_MIN" --arg bot "$BOT_NAME" \
        '{channel: $ch, text: ("⚠️ " + $bot + ": killed `" + $slug + "` — hit hard safety cap (" + $age + " min). Process was force-terminated.")}')" >/dev/null
    continue
  fi

  # Recently active: skip
  if [ "$IDLE_MIN" -lt "$IDLE_THRESHOLD_MIN" ]; then
    continue
  fi

  # Idle but too young to triage: skip (give it time to start producing output)
  if [ "$LOCK_AGE_MIN" -lt "$TRIAGE_MIN_AGE" ]; then
    continue
  fi

  # ── Idle and old enough: run AI triage ──
  echo "[$(date)] Triaging idle $SLUG (PID $PID, age ${LOCK_AGE_MIN}m, idle ${IDLE_MIN}m)" >> "$LOGFILE"

  TRIAGE_RESULT=""
  if [ -x "$SCRIPT_DIR/triage-stuck-process.sh" ]; then
    TRIAGE_RESULT=$("$SCRIPT_DIR/triage-stuck-process.sh" "$SLUG" "$PID" "$LOCK_AGE_MIN" "$LOG_CANDIDATE" 2>/dev/null || echo "")
  fi

  VERDICT=$(echo "$TRIAGE_RESULT" | jq -r '.verdict // "kill"' 2>/dev/null || echo "kill")
  REASON=$(echo "$TRIAGE_RESULT" | jq -r '.reason // "triage failed"' 2>/dev/null || echo "triage failed")

  echo "[$(date)] Triage verdict for $SLUG: $VERDICT — $REASON" >> "$LOGFILE"

  case "$VERDICT" in
    extend)
      # Process is doing real work — touch the heartbeat to give it another cycle
      touch "$HEARTBEAT_FILE" 2>/dev/null || true
      echo "[$(date)] Extended $SLUG (PID $PID) — triage says: $REASON" >> "$LOGFILE"
      ;;
    alert)
      # Unclear — alert human, don't kill yet
      curl -s -X POST https://slack.com/api/chat.postMessage \
        -H "Authorization: Bearer $SLACK_BOT_TOKEN" \
        -H "Content-Type: application/json" \
        -d "$(jq -n --arg ch "$BOT_OPS_CHANNEL_ID" --arg slug "$SLUG" --arg age "$LOCK_AGE_MIN" \
           --arg idle "$IDLE_MIN" --arg reason "$REASON" --arg bot "$BOT_NAME" \
          '{channel: $ch, text: ("🔍 " + $bot + ": `" + $slug + "` may be stuck (" + $age + " min old, idle " + $idle + " min). AI triage says: _" + $reason + "_\nNot auto-killing — please review.")}')" >/dev/null
      ;;
    kill|*)
      # Kill the process
      pkill -P "$PID" 2>/dev/null
      kill "$PID" 2>/dev/null
      sleep 2
      kill -9 "$PID" 2>/dev/null
      remove_bot_file "$LOCK_PREFIX" "$LOCK"
      remove_bot_file "$HEARTBEAT_DIR" "$HEARTBEAT_DIR/heartbeat-${PID}.txt"
      echo "[$(date)] Killed stuck $SLUG (PID $PID, ${LOCK_AGE_MIN}m old, idle ${IDLE_MIN}m) — triage: $REASON" >> "$LOGFILE"

      curl -s -X POST https://slack.com/api/chat.postMessage \
        -H "Authorization: Bearer $SLACK_BOT_TOKEN" \
        -H "Content-Type: application/json" \
        -d "$(jq -n --arg ch "$BOT_OPS_CHANNEL_ID" --arg slug "$SLUG" --arg age "$LOCK_AGE_MIN" \
           --arg idle "$IDLE_MIN" --arg reason "$REASON" --arg bot "$BOT_NAME" \
          '{channel: $ch, text: ("⚠️ " + $bot + ": killed stuck `" + $slug + "` after " + $age + " min (idle " + $idle + " min). AI triage: _" + $reason + "_")}')" >/dev/null
      ;;
  esac
done

# Clean up stale heartbeat files (where PID no longer exists)
if [ -d "$HEARTBEAT_DIR" ]; then
  for HB_FILE in "$HEARTBEAT_DIR"/heartbeat-*.txt; do
    [ -f "$HB_FILE" ] && [ ! -L "$HB_FILE" ] || continue
    HB_PID=$(basename "$HB_FILE" | sed 's/^heartbeat-//; s/\.txt$//')
    if [ -n "$HB_PID" ] && [[ "$HB_PID" =~ ^[0-9]+$ ]]; then
      if ! kill -0 "$HB_PID" 2>/dev/null; then
        remove_bot_file "$HEARTBEAT_DIR" "$HB_FILE"
      fi
    fi
  done
fi

# Claim files and waiting-human markers are no longer swept by age.
# CLAIMS_DIR provided by config.sh
if [ -d "$CLAIMS_DIR" ]; then
  # Auto-clear waiting-human markers when a non-bot user has replied on the issue.
  # Without this, the bot stays deaf to human replies once a marker is written
  # (pipeline-monitor Check 7 only runs while a bot:milestone-builder issue is open).
  # Gate on github-state.json updatedAt to avoid unnecessary API calls.
  # Refs: #150, #151, #152, #169, #173
  GITHUB_STATE_FILE="${GITHUB_STATE_FILE:-${BOT_STATE_DIR}/github-state.json}"
  for MARKER in "$CLAIMS_DIR"/waiting-human-*.txt; do
    [ -f "$MARKER" ] && [ ! -L "$MARKER" ] || continue
    ISSUE_NUM=$(basename "$MARKER" | sed 's/^waiting-human-//; s/\.txt$//')
    [ -z "$ISSUE_NUM" ] && continue

    # Gate: only check if the issue has been updated since the marker was written
    MARKER_EPOCH=$(stat -c %Y "$MARKER" 2>/dev/null || echo 0)
    if [ -f "$GITHUB_STATE_FILE" ]; then
      UPDATED_AT=$(jq -r --arg n "$ISSUE_NUM" '.issues[$n].updatedAt // empty' "$GITHUB_STATE_FILE" 2>/dev/null)
      if [ -n "$UPDATED_AT" ]; then
        UPDATED_EPOCH=$(date -d "$UPDATED_AT" +%s 2>/dev/null || echo 0)
        if [ "$UPDATED_EPOCH" -le "$MARKER_EPOCH" ]; then
          continue  # Issue not updated since marker — skip API call
        fi
      fi
    fi

    # Fetch the latest comment on the issue
    LATEST_COMMENT=$(gh api "repos/${GITHUB_REPO}/issues/${ISSUE_NUM}/comments?per_page=1&direction=desc" 2>/dev/null | jq '.[0] // empty' 2>/dev/null)
    [ -z "$LATEST_COMMENT" ] && continue

    COMMENT_AUTHOR=$(echo "$LATEST_COMMENT" | jq -r '.user.login // empty')
    COMMENT_DATE=$(echo "$LATEST_COMMENT" | jq -r '.created_at // empty')
    [ -z "$COMMENT_AUTHOR" ] || [ -z "$COMMENT_DATE" ] && continue

    # Skip if the latest comment is from the bot itself
    if [ "$COMMENT_AUTHOR" = "$BOT_NAME" ] || [ "$COMMENT_AUTHOR" = "slam-paws" ]; then
      continue
    fi

    # Only clear if the comment was posted after the marker was written
    COMMENT_EPOCH=$(date -d "$COMMENT_DATE" +%s 2>/dev/null || echo 0)
    if [ "$COMMENT_EPOCH" -gt "$MARKER_EPOCH" ]; then
      remove_bot_file "$CLAIMS_DIR" "$MARKER"
      echo "[$(date)] Auto-cleared waiting-human-${ISSUE_NUM} — human reply from $COMMENT_AUTHOR at $COMMENT_DATE" >> "$LOGFILE"
    fi
  done
fi

# ── Everything else is deliberately left alone ───────────────────────────────
# No removal of temp files in /tmp, of state folders, of dead agents' folders
# under _active/, of their stage output links, or of archived agent folders.
# bot-health-check.sh reports how many there are and how big.

# ── Worktrees and branches are deliberately left alone ───────────────────────
# This script removes no git worktree, no worktree folder, no branch and no
# worktree registration. Desks and people keep worktrees and branches in this
# same repository, and nothing here can tell theirs from the bot's for certain.
