#!/bin/bash
# bot-health-check.sh — Daily maintenance and health check for the EC2 bot instance
# Runs daily at 6 AM UTC (11 PM Pacific) via cron
# Checks resources, cleans up stale files, and alerts on issues via #bot-ops
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
source "$SCRIPT_DIR/lib/config.sh"

LOGDIR="$BOT_LOG_DIR"
LOGFILE="$LOGDIR/bot-health-check.log"
ALERTS=""

NL=$'\n'
# A log line that cannot be written must not stop the health check.
log() { { echo "[$(date)] $1" >> "$LOGFILE"; } 2>/dev/null || true; }
alert() { ALERTS="${ALERTS}${NL}$1"; log "ALERT: $1"; }

if [ ! -d "$LOGDIR" ]; then
  echo "bot-health-check: log folder missing: $LOGDIR (nothing can be logged; the check carries on)" >&2
  alert "Log folder missing: $LOGDIR — the bot's scripts cannot write their logs"
fi

log "=== Bot health check starting ==="

# ---------------------------------------------------------------------------
# 1. Memory
# ---------------------------------------------------------------------------
MEM_TOTAL=$(free -m | awk '/Mem:/ {print $2}')
MEM_USED=$(free -m | awk '/Mem:/ {print $3}')
MEM_PCT=$(( MEM_USED * 100 / MEM_TOTAL ))
log "Memory: ${MEM_USED}MB / ${MEM_TOTAL}MB (${MEM_PCT}%)"
[ "$MEM_PCT" -ge 80 ] && alert "Memory usage high: ${MEM_PCT}% (${MEM_USED}MB / ${MEM_TOTAL}MB)"

# Check for swap
if ! swapon --show | grep -q .; then
  log "WARNING: No swap configured"
fi

# Check for OOM kills in last 24h
OOM_KILLS=$(dmesg -T 2>/dev/null | grep -c "Killed process" || true)
[ "$OOM_KILLS" -gt 0 ] && alert "OOM kills detected in dmesg: $OOM_KILLS"

# ---------------------------------------------------------------------------
# 2. Disk
# ---------------------------------------------------------------------------
DISK_PCT=$(df -h / | awk 'NR==2 {print $5}' | tr -d '%')
DISK_AVAIL=$(df -h / | awk 'NR==2 {print $4}')
log "Disk: ${DISK_PCT}% used, ${DISK_AVAIL} available"
[ "$DISK_PCT" -ge 80 ] && alert "Disk usage high: ${DISK_PCT}% (${DISK_AVAIL} free)"

INODE_PCT=$(df -i / | awk 'NR==2 {print $5}' | tr -d '%')
log "Inodes: ${INODE_PCT}% used"
[ "$INODE_PCT" -ge 80 ] && alert "Inode usage high: ${INODE_PCT}%"

# ---------------------------------------------------------------------------
# 3. Runaway Claude processes
# ---------------------------------------------------------------------------
LARGE_PROCS=""
OLD_PROCS=""
while IFS= read -r line; do
  PID=$(echo "$line" | awk '{print $1}')
  RSS_KB=$(echo "$line" | awk '{print $2}')
  ELAPSED=$(echo "$line" | awk '{print $3}')
  RSS_MB=$(( RSS_KB / 1024 ))

  # Flag processes using > 1.5GB RSS
  if [ "$RSS_KB" -gt 1500000 ]; then
    LARGE_PROCS="${LARGE_PROCS}PID $PID: ${RSS_MB}MB RSS${NL}"
  fi

  # Flag processes older than 2 hours (elapsed > 7200 seconds)
  if [ "$ELAPSED" -gt 7200 ]; then
    OLD_PROCS="${OLD_PROCS}PID $PID: ${ELAPSED}s old, ${RSS_MB}MB RSS${NL}"
  fi
done < <(ps -eo pid,rss,etimes,cmd 2>/dev/null | grep '[c]laude' | awk '{print $1, $2, $3}')

[ -n "$LARGE_PROCS" ] && alert "Large Claude processes (>1.5GB):${NL}${LARGE_PROCS}"
[ -n "$OLD_PROCS" ] && alert "Old Claude processes (>2h):${NL}${OLD_PROCS}"

# Zombie processes
ZOMBIES=$(ps aux 2>/dev/null | awk '$8 == "Z"' | wc -l)
[ "$ZOMBIES" -gt 0 ] && alert "$ZOMBIES zombie process(es) detected"

# ---------------------------------------------------------------------------
# 4. Log folder (nothing is deleted here; logrotate rotates /var/log/slam-bot/*.log)
# ---------------------------------------------------------------------------
if [ -d "$LOGDIR" ]; then
  LOG_SIZE=$(du -sh "$LOGDIR" 2>/dev/null | awk '{print $1}' || true)
  LOG_COUNT=$(find "$LOGDIR" -type f 2>/dev/null | wc -l || true)
else
  LOG_SIZE="missing"
  LOG_COUNT=0
fi
log "Log dir: $LOG_SIZE across $LOG_COUNT files"

# ---------------------------------------------------------------------------
# 5. (Worktree cleanup removed: this script leaves git worktrees, their
#    folders and their registrations alone.)
# ---------------------------------------------------------------------------
# 6. Cron health — verify each script ran recently
# ---------------------------------------------------------------------------
check_cron_freshness() {
  local NAME="$1"
  local MAX_MINUTES="$2"
  local LOG_PATH="$3"

  if [ ! -f "$LOG_PATH" ]; then
    alert "Cron log missing: $NAME ($LOG_PATH)"
    return
  fi

  local LAST_MOD
  LAST_MOD=$(stat -c %Y "$LOG_PATH" 2>/dev/null || echo 0)
  local AGE_MIN=$(( ($(date +%s) - LAST_MOD) / 60 ))

  if [ "$AGE_MIN" -gt "$MAX_MINUTES" ]; then
    alert "Cron stale: $NAME — last activity ${AGE_MIN}m ago (expected <${MAX_MINUTES}m)"
  fi
}

check_cron_freshness "check-github" 10 "$LOGDIR/check-github.log"
check_cron_freshness "git-pull" 5 "$LOGDIR/git-pull.log"

# Check for repeated errors in check-github.log (last 100 lines)
GH_ERRORS=$(tail -100 "$LOGDIR/check-github.log" 2>/dev/null | grep -c "GitHub API error" || true)
[ "$GH_ERRORS" -gt 50 ] && alert "GitHub monitor failing: $GH_ERRORS errors in last 100 log lines"

# ---------------------------------------------------------------------------
# 7. Auth health
# ---------------------------------------------------------------------------
# Check local token only — gh auth status makes an API call that fails during
# rate limiting, producing false "auth broken" alerts. Instead, verify the
# token file exists and contains a token for github.com.
if [ ! -f "$HOME/.config/gh/hosts.yml" ] || ! grep -q "github.com" "$HOME/.config/gh/hosts.yml" 2>/dev/null; then
  alert "GitHub auth (gh) is broken — run \`gh auth login\` on the bot"
fi

# ---------------------------------------------------------------------------
# 7b. CloudWatch agent health
# ---------------------------------------------------------------------------
if ! systemctl is-active --quiet amazon-cloudwatch-agent; then
  alert "CloudWatch agent is not running — metrics and alarms are offline. Run: sudo systemctl start amazon-cloudwatch-agent"
else
  log "CloudWatch agent: running"
fi

# ---------------------------------------------------------------------------
# 8. System updates
# ---------------------------------------------------------------------------
UPGRADABLE=$(apt list --upgradable 2>/dev/null | grep -c upgradable || true)
log "Pending apt updates: $UPGRADABLE"
[ "$UPGRADABLE" -gt 20 ] && alert "$UPGRADABLE pending apt updates — consider running \`sudo apt upgrade\`"

if [ -f /var/run/reboot-required ]; then
  alert "System reboot required (kernel update pending)"
fi

# ---------------------------------------------------------------------------
# 9. Claim file report
# ---------------------------------------------------------------------------
CLAIM_COUNT=$(find "$CLAIMS_DIR" -name "claimed-*.txt" 2>/dev/null | wc -l || true)
log "Claim files: $CLAIM_COUNT"
[ "$CLAIM_COUNT" -gt 500 ] && alert "Claim directory growing large: $CLAIM_COUNT files"

# ---------------------------------------------------------------------------
# 10. What accumulates (read-only; nothing in the bot's housekeeping deletes these)
# ---------------------------------------------------------------------------
# "<entries> entries, <size>" for the entries directly inside folder $1 whose
# name matches $2, or "missing" when the folder is not there. The folder $1
# names is resolved once, so a link to a folder counts that folder's entries;
# links found inside it are counted as entries and never followed.
tally() {
  local DIR="$1" NAME="$2" ROOT COUNT SIZE
  [ -n "$DIR" ] && ROOT=$(realpath -e -- "$DIR" 2>/dev/null) && [ -d "$ROOT" ] || { echo "missing"; return 0; }
  COUNT=$(find "$ROOT" -mindepth 1 -maxdepth 1 -name "$NAME" 2>/dev/null | wc -l || true)
  SIZE=$(find "$ROOT" -mindepth 1 -maxdepth 1 -name "$NAME" -exec du -sck {} + 2>/dev/null | awk '$2 == "total" { kb += $1 } END { printf "%dK", kb }' || true)
  echo "${COUNT:-0} entries, ${SIZE:-0K}"
}

AGENT_TALLY=$(tally "$ACTIVE_DIR" "agent-*")
ARCHIVE_TALLY=$(tally "$ACTIVE_DIR/_archived" "agent-*")
CLAIMS_TALLY=$(tally "$CLAIMS_DIR" "*")
STATE_TALLY=$(tally "$BOT_STATE_DIR" "*")
TMP_TALLY=$(tally /tmp "${LOCK_PREFIX##*/}-*")
ACCUMULATION="Agent folders: ${AGENT_TALLY} | Archived agents: ${ARCHIVE_TALLY} | Claims folder: ${CLAIMS_TALLY} | State folder: ${STATE_TALLY} | Bot temp files in /tmp: ${TMP_TALLY} | Log folder: ${LOG_COUNT} files, ${LOG_SIZE}"
log "Accumulating: $ACCUMULATION"

# ---------------------------------------------------------------------------
# Report
# ---------------------------------------------------------------------------
if [ -n "$ALERTS" ]; then
  SUMMARY="🤖 *Bot Health Check* — $(date -u +%Y-%m-%d)${NL}${NL}"
  SUMMARY+="⚠️ *Issues found:*${NL}${ALERTS}${NL}${NL}"
  SUMMARY+="📊 Memory: ${MEM_PCT}% | Disk: ${DISK_PCT}% | Logs: ${LOG_SIZE} (${LOG_COUNT} files) | Claims: ${CLAIM_COUNT}${NL}"
  SUMMARY+="🗄️ Not cleaned automatically: ${ACCUMULATION}"

  curl -s -X POST https://slack.com/api/chat.postMessage \
    -H "Authorization: Bearer $SLACK_BOT_TOKEN" \
    -H "Content-Type: application/json" \
    -d "$(jq -n --arg ch "$BOT_OPS_CHANNEL_ID" --arg text "$SUMMARY" \
      '{channel: $ch, text: $text}')" >/dev/null
  log "Sent alert to Slack"
else
  SUMMARY="🤖 *Bot Health Check* — $(date -u +%Y-%m-%d) — ✅ All clear${NL}${NL}"
  SUMMARY+="📊 Memory: ${MEM_PCT}% | Disk: ${DISK_PCT}% | Logs: ${LOG_SIZE} (${LOG_COUNT} files) | Claims: ${CLAIM_COUNT}${NL}"
  SUMMARY+="🗄️ Not cleaned automatically: ${ACCUMULATION}"

  curl -s -X POST https://slack.com/api/chat.postMessage \
    -H "Authorization: Bearer $SLACK_BOT_TOKEN" \
    -H "Content-Type: application/json" \
    -d "$(jq -n --arg ch "$BOT_OPS_CHANNEL_ID" --arg text "$SUMMARY" \
      '{channel: $ch, text: $text}')" >/dev/null
  log "All clear — sent status to Slack"
fi

log "=== Bot health check complete ==="
