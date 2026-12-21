#!/bin/bash
# Clean up stale lockfiles, claim files, and kill stuck Claude processes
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

# Clean up any leftover rate limit state files from the removed rate limiting infrastructure
rm -f "${LOCK_PREFIX}-rate-limit-state.json" "${LOCK_PREFIX}-github-rate-limit-state.json" 2>/dev/null || true
rm -f "${LOCK_PREFIX}-rate-limited.flag" "${LOCK_PREFIX}-rate-limit-snapshot.txt" "${LOCK_PREFIX}-rate-limit-warning.flag" 2>/dev/null || true

for LOCK in ${LOCK_PREFIX}-*.lock; do
  [ -f "$LOCK" ] || continue

  SLUG=$(basename "$LOCK" | sed "s/^${BOT_DISK_PREFIX}-//; s/\.lock$//")
  PID=$(cat "$LOCK" 2>/dev/null)
  LOCK_AGE_MIN=$(( ($(date +%s) - $(stat -c %Y "$LOCK")) / 60 ))

  # If PID is empty or not a number, it's a legacy lock — just check age
  if [ -z "$PID" ] || ! [[ "$PID" =~ ^[0-9]+$ ]]; then
    if [ "$LOCK_AGE_MIN" -ge "$IDLE_THRESHOLD_MIN" ]; then
      rm -f "$LOCK"
      echo "[$(date)] Removed orphan lock for $SLUG (no PID, ${LOCK_AGE_MIN}m old)" >> "$LOGFILE"
    fi
    continue
  fi

  # PID exists — check if process is still running
  if ! kill -0 "$PID" 2>/dev/null; then
    # Process is dead, lock is stale — clean up heartbeat too
    rm -f "$LOCK"
    rm -f "$HEARTBEAT_DIR/heartbeat-${PID}.txt" 2>/dev/null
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
    rm -f "$LOCK"
    rm -f "$HEARTBEAT_DIR/heartbeat-${PID}.txt" 2>/dev/null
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
      rm -f "$LOCK"
      rm -f "$HEARTBEAT_DIR/heartbeat-${PID}.txt" 2>/dev/null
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
    [ -f "$HB_FILE" ] || continue
    HB_PID=$(basename "$HB_FILE" | sed 's/^heartbeat-//; s/\.txt$//')
    if [ -n "$HB_PID" ] && [[ "$HB_PID" =~ ^[0-9]+$ ]]; then
      if ! kill -0 "$HB_PID" 2>/dev/null; then
        rm -f "$HB_FILE"
      fi
    fi
  done
fi

# Clean up stale claim files (>24 hours old)
# CLAIMS_DIR provided by config.sh
if [ -d "$CLAIMS_DIR" ]; then
  CLEANED=$(find "$CLAIMS_DIR" -name "claimed-*.txt" -mmin +1440 -delete -print 2>/dev/null | wc -l)
  [ "$CLEANED" -gt 0 ] && echo "[$(date)] Cleaned $CLEANED stale claim files" >> "$LOGFILE"

  # Clean up stale waiting-human markers (>7 days old).
  # These are written by keep-label workspaces (spec-builder, needs-info) when
  # waiting for human input. 7 days matches the spec-builder stale threshold.
  WAITING_CLEANED=$(find "$CLAIMS_DIR" -name "waiting-human-*.txt" -mmin +10080 -delete -print 2>/dev/null | wc -l)
  [ "$WAITING_CLEANED" -gt 0 ] && echo "[$(date)] Cleaned $WAITING_CLEANED stale waiting-human markers" >> "$LOGFILE"

  # Auto-clear waiting-human markers when a non-bot user has replied on the issue.
  # Without this, the bot stays deaf to human replies once a marker is written
  # (pipeline-monitor Check 7 only runs while a bot:milestone-builder issue is open).
  # Gate on github-state.json updatedAt to avoid unnecessary API calls.
  # Refs: #150, #151, #152, #169, #173
  GITHUB_STATE_FILE="${GITHUB_STATE_FILE:-${BOT_STATE_DIR}/github-state.json}"
  for MARKER in "$CLAIMS_DIR"/waiting-human-*.txt; do
    [ -f "$MARKER" ] || continue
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
      rm -f "$MARKER"
      echo "[$(date)] Auto-cleared waiting-human-${ISSUE_NUM} — human reply from $COMMENT_AUTHOR at $COMMENT_DATE" >> "$LOGFILE"
    fi
  done
fi

# Clean up temp prompt/context files (>1 hour old)
find /tmp -maxdepth 1 -name "${BOT_DISK_PREFIX}-prompt-*" -mmin +60 -delete 2>/dev/null
find /tmp -maxdepth 1 -name "${BOT_DISK_PREFIX}-context-*" -mmin +60 -delete 2>/dev/null
find /tmp -maxdepth 1 -name "${BOT_DISK_PREFIX}-thread-replies-*" -mmin +60 -delete 2>/dev/null

# Clean up legacy directories (one-time removal)
rm -rf "${BOT_STATE_DIR}/pmf1-claims" 2>/dev/null
rm -rf "${BOT_STATE_DIR}/active-threads" 2>/dev/null

# ── Clean up stale _active/ agent directories (where PID no longer exists) ──
# ACTIVE_DIR provided by config.sh
if [ -d "$ACTIVE_DIR" ]; then
  for AGENT_DIR in "$ACTIVE_DIR"/agent-*; do
    [ -d "$AGENT_DIR" ] || continue
    AGENT_PID=$(basename "$AGENT_DIR" | sed 's/^agent-//')
    if [ -n "$AGENT_PID" ] && [[ "$AGENT_PID" =~ ^[0-9]+$ ]]; then
      if ! kill -0 "$AGENT_PID" 2>/dev/null; then
        # Remove symlinks from workspace stage output/ directories
        if [ -f "$AGENT_DIR/route.json" ]; then
          ROUTE_WS=$(jq -r '.workspace // empty' "$AGENT_DIR/route.json" 2>/dev/null || true)
          ROUTE_STAGE=$(jq -r '.stage // empty' "$AGENT_DIR/route.json" 2>/dev/null || true)
          if [ -n "$ROUTE_WS" ] && [ -n "$ROUTE_STAGE" ]; then
            rm -f "${WORKSPACES_DIR}/${ROUTE_WS}/stages/${ROUTE_STAGE}/output/agent-${AGENT_PID}" 2>/dev/null || true
          fi
        fi
        rm -rf "$AGENT_DIR"
        echo "[$(date)] Removed stale _active/agent-${AGENT_PID} (PID dead)" >> "$LOGFILE"
      fi
    fi
  done

  # Clean up archived agent directories (default 60 min, override with AGENT_ARCHIVE_TTL_MIN)
  ARCHIVE_DIR="$ACTIVE_DIR/_archived"
  ARCHIVE_TTL="${AGENT_ARCHIVE_TTL_MIN:-60}"
  if [ -d "$ARCHIVE_DIR" ]; then
    find "$ARCHIVE_DIR" -maxdepth 1 -type d -name "agent-*" -mmin +"$ARCHIVE_TTL" -exec rm -rf {} \; 2>/dev/null
    # Remove _archived/ itself if empty
    rmdir "$ARCHIVE_DIR" 2>/dev/null || true
  fi
fi

# ── Worktrees and branches are deliberately left alone ───────────────────────
# This script removes no git worktree, no worktree folder, no branch and no
# worktree registration. Desks and people keep worktrees and branches in this
# same repository, and nothing here can tell theirs from the bot's for certain.
