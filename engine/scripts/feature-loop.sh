#!/usr/bin/env bash
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENGINE="$HERE"
PROJECT_DIR="${FEATURE_LOOP_CWD:-${CLAUDE_PROJECT_DIR:-$(cd "$HERE/../.." && pwd)}}"
cd "$PROJECT_DIR" || { echo "cannot cd to $PROJECT_DIR" >&2; exit 1; }

STATE="$PROJECT_DIR/.claude/state"
LOG="${FEATURE_LOOP_LOG:-$STATE/feature-loop.log}"
mkdir -p "$STATE" "$(dirname "$LOG")"
STOP="$STATE/feature-loop.stop"
LOCK="$STATE/feature-loop.lock"
NEEDS_HUMAN="$STATE/needs-human.md"
SESSION="${FEATURE_LOOP_TMUX:-feature-loop}"
FEATURE_LOOP_K="${FEATURE_LOOP_K:-1}"

log() { echo "[floop $(date '+%Y-%m-%d %H:%M:%S')] $*" | tee -a "$LOG"; }

if [ -e "$LOCK" ] && kill -0 "$(cat "$LOCK" 2>/dev/null)" 2>/dev/null; then
  echo "feature-loop already running (pid $(cat "$LOCK"))." | tee -a "$LOG"
  exit 0
fi
echo $$ > "$LOCK"
cleanup() { rm -f "$LOCK"; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

export CLAUDE_PROJECT_DIR="$PROJECT_DIR"
unset ANTHROPIC_BASE_URL ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN

SECRETS_NOTE="no-secrets-file"
HARNESS_ENV_FILE="${HARNESS_ENV_FILE:-${SUPER_CMS_ENV_FILE:-}}"
if [ -z "$HARNESS_ENV_FILE" ]; then
  for env_file in "$PROJECT_DIR/.env" "$PROJECT_DIR/env"; do
    [ -f "$env_file" ] && { HARNESS_ENV_FILE="$env_file"; break; }
  done
fi
if [ -n "$HARNESS_ENV_FILE" ]; then
  export HARNESS_ENV_FILE
  SECRETS_NOTE="file-only:$(basename "$HARNESS_ENV_FILE")"
fi

_codex_gui_pid() { pgrep -f '/Applications/Codex.app/Contents/MacOS/Codex$' 2>/dev/null | head -1 || true; }
_owned_by_desktop() {
  local anc="$1" gui="$2" i=0
  [ -z "$gui" ] && return 1
  while [ "${anc:-1}" -gt 1 ] 2>/dev/null && [ "$i" -lt 30 ]; do
    [ "$anc" = "$gui" ] && return 0
    anc="$(ps -o ppid= -p "$anc" 2>/dev/null | tr -d ' ')"
    i=$((i + 1))
  done
  return 1
}
reap_codex_leak() {
  local gui cand p pids="" n=0
  gui="$(_codex_gui_pid)"
  cand="$({ pgrep -f 'Codex.app/Contents/Resources/codex app-server' 2>/dev/null || true; \
            pgrep -f 'Codex.app/Contents/Resources/node_repl' 2>/dev/null || true; \
            pgrep -f 'SkyComputerUseClient' 2>/dev/null || true; } | sort -u)"
  for p in $cand; do
    _owned_by_desktop "$p" "$gui" && continue
    pids="$pids $p"
    n=$((n + 1))
  done
  if [ "$n" -gt 0 ]; then
    kill $pids 2>/dev/null || true
    log "reaped ${n} leaked Codex computer-use proc(s) (desktop GUI spared)"
  fi
}

run_node() {
  local label="$1"
  shift
  log "$label"
  if node "$@"; then
    return 0
  else
    local rc=$?
    log "$label failed with exit $rc"
    return "$rc"
  fi
}

needs_human_check() {
  [ -f "$NEEDS_HUMAN" ] || return 1
  log "NEEDS HUMAN — $NEEDS_HUMAN exists; stopping the loop:"
  sed 's/^/  | /' "$NEEDS_HUMAN" | tee -a "$LOG"
  return 0
}

log "START project=$PROJECT_DIR session=$SESSION secrets=$SECRETS_NOTE"

case "$FEATURE_LOOP_K" in
  ''|*[!0-9]*)
    log "invalid FEATURE_LOOP_K=$FEATURE_LOOP_K"
    exit 1
    ;;
esac

while true; do
  if [ -f "$STOP" ]; then
    log "stop requested"
    exit 0
  fi
  if needs_human_check; then
    exit 0
  fi

  run_node "ingesting issues" "$ENGINE/issues.mjs" ingest
  run_node "classifying tiers" "$ENGINE/classify-tier.mjs" classify
  if ! run_node "closing completed decomposed parents" "$ENGINE/decompose.mjs" close-completed; then
    log "decompose close-completed failed; continuing"
  fi
  log "decomposing ready T2 parents"
  decomp_out="$(node "$ENGINE/decompose.mjs" decompose --json 2>>"$LOG" || true)"
  decomp_created="$(printf '%s\n' "$decomp_out" | node -e 'const fs=require("fs"); try { const doc=JSON.parse(fs.readFileSync(0,"utf8") || "{}"); const n=Number(doc.created); console.log(Number.isFinite(n) ? n : 0); } catch { console.log(0); }' 2>/dev/null || true)"
  decomp_created="${decomp_created:-0}"
  if [ "$decomp_created" -gt 0 ] 2>/dev/null; then
    log "decomposed ready T2 parent(s): created $decomp_created child issue(s); re-ingesting"
    reap_codex_leak
    continue
  fi

  if [ "$FEATURE_LOOP_K" -gt 1 ]; then
    log "running feature round k=$FEATURE_LOOP_K"
    round_err="$STATE/feature-loop.run-round.err"
    round_out="$(node "$ENGINE/issue-scheduler.mjs" run-round --k "$FEATURE_LOOP_K" --json 2>"$round_err")" || {
      rc=$?
      [ -s "$round_err" ] && sed 's/^/[run-round] /' "$round_err" | tee -a "$LOG"
      printf '%s\n' "$round_out" | tee -a "$LOG"
      log "run-round failed with exit $rc"
      exit 1
    }
    [ -s "$round_err" ] && sed 's/^/[run-round] /' "$round_err" | tee -a "$LOG"
    printf '%s\n' "$round_out" | tee -a "$LOG"
    planned_count="$(printf '%s\n' "$round_out" | node -e 'const fs=require("fs"); const doc=JSON.parse(fs.readFileSync(0,"utf8")); console.log(Array.isArray(doc.planned) ? doc.planned.length : 0);')" || {
      log "could not parse run-round summary"
      exit 1
    }
    if [ "$planned_count" -eq 0 ]; then
      log "drained"
      exit 0
    fi
    reap_codex_leak
    continue
  fi

  if ! n="$(node "$ENGINE/issue-scheduler.mjs" next --tiers T0,T1)"; then
    log "scheduler next failed"
    exit 1
  fi
  n="$(printf '%s' "$n" | tr -d '[:space:]')"
  if [ -z "$n" ]; then
    t2_json="$(node "$ENGINE/issue-scheduler.mjs" ready --tier T2 --json 2>/dev/null || true)"
    t2_count="$(printf '%s' "$t2_json" | node -e 'const fs=require("fs"); try { const doc=JSON.parse(fs.readFileSync(0,"utf8") || "[]"); console.log(Array.isArray(doc) ? doc.length : 0); } catch { console.log(0); }' 2>/dev/null || true)"
    t2_count="${t2_count:-0}"
    if [ "$t2_count" -gt 0 ] 2>/dev/null; then
      log "$t2_count T2 issue(s) need the full milestone loop — resolve individually with: node \"$ENGINE/feature-resolve.mjs\" resolve <n> --tier T2"
    fi
    log "no loop-ready T0 issues remain — draining done"
    exit 0
  fi

  log "resolving #$n"
  if node "$ENGINE/feature-resolve.mjs" resolve "$n"; then
    reap_codex_leak
    continue
  else
    rc=$?
    log "feature-resolve failed for #$n with exit $rc"
    exit 1
  fi
done
