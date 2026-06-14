#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# interactive-loop.sh — autonomous milestone loop on the Claude SUBSCRIPTION.
#
# Why this exists: `claude -p` (headless) is METERED — from 2026-06-15 it draws a
# separate Agent-SDK credit then bills at API rates, NOT your Pro/Max plan. The
# INTERACTIVE CLI, by contrast, runs on your normal subscription. So instead of
# relaunching headless `claude -p`, we drive an INTERACTIVE `claude` inside tmux
# and reset it to a FRESH SESSION (same dir) when its context nears the
# auto-compaction point — giving "always-fresh-enough" context with ZERO
# compaction degradation, on the subscription.
#
# How a "reset" works (the user's idea): we do NOT /clear (fragile send-keys).
# We END the tmux session and START A NEW `claude` in the same directory. The
# official SessionStart hook re-injects the milestone state and the resume
# runbook; the new session reads git/docs/.claude/state and continues. That is
# the clean, official-ecosystem equivalent of /clear + handoff.
#
# Cadence (the user's refinement): we do NOT reset every turn (that would shred
# context). Within a coherent stretch of work the SAME session keeps full
# context; we only reset when ctx tokens reach RESET_TOKENS (≈ where compaction
# would otherwise trigger). Turn boundaries are detected via the Stop hook's
# idle signal (.claude/state/claude-idle) — no TUI scraping.
#
# Billing safety: ANTHROPIC_BASE_URL / API key / token are stripped so the CLI
# uses its subscription OAuth (a set base URL would force metered API mode).
#
# Start:  bash .claude/scripts/interactive-loop.sh   (foreground; tmux holds claude)
# Watch:  tail -f .claude/state/interactive-loop.log   ·   tmux attach -t mloop
# Stop:   touch .claude/state/interactive-loop.stop
# ─────────────────────────────────────────────────────────────────────────────
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="${INTERACTIVE_LOOP_CWD:-$(cd "$SCRIPT_DIR/../.." && pwd)}"
cd "$PROJECT_DIR" || { echo "cannot cd to $PROJECT_DIR" >&2; exit 1; }

STATE_DIR="$PROJECT_DIR/.claude/state"
mkdir -p "$STATE_DIR"
LOG="${INTERACTIVE_LOOP_LOG:-$STATE_DIR/interactive-loop.log}"
STOP_FILE="$STATE_DIR/interactive-loop.stop"
LOCK_FILE="$STATE_DIR/interactive-loop.lock"
IDLE_FILE="$STATE_DIR/claude-idle"
GOAL_FILE="$STATE_DIR/GOAL_ACHIEVED.md"
NEEDS_HUMAN_FILE="$STATE_DIR/needs-human.md"

TMUX_BIN="${TMUX_BIN:-$(command -v tmux || echo /opt/homebrew/bin/tmux)}"
CLAUDE_BIN="${CLAUDE_BIN:-$(command -v claude 2>/dev/null || echo "$HOME/.local/bin/claude")}"
SESSION="${INTERACTIVE_LOOP_TMUX:-mloop}"
MODEL="${INTERACTIVE_LOOP_MODEL:-claude-opus-4-8}" # orchestrator model (was claude-fable-5; Opus 4.8 1M)
RESET_TOKENS="${INTERACTIVE_LOOP_RESET_TOKENS:-700000}"  # reset ctx at ~70% of a 1M window
IDLE_TIMEOUT="${INTERACTIVE_LOOP_IDLE_TIMEOUT:-3600}"   # max sec to wait for one turn (foreground reviews can be long)
SHORT_TURN="${INTERACTIVE_LOOP_SHORT_TURN:-45}"         # a turn shorter than this with little ctx growth = likely a no-op/poll
MIN_DELTA="${INTERACTIVE_LOOP_MIN_DELTA:-3000}"         # ctx-token growth below this counts as "no real progress"
SPIN_LIMIT="${INTERACTIVE_LOOP_SPIN_LIMIT:-5}"         # N consecutive no-progress turns = doom-spin → force a fresh session early (don't wait for RESET_TOKENS)
POLL="${INTERACTIVE_LOOP_POLL:-10}"                # sec between idle-file polls
READY_TIMEOUT="${INTERACTIVE_LOOP_READY_TIMEOUT:-90}"   # sec to wait for the TUI to be ready

# Subscription, not metered API: never let a profile-level base URL / key route
# the CLI to API billing. (Interactive billing is the normal subscription.)
unset ANTHROPIC_BASE_URL ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN
# Disable the old 2-compaction handoff-due gate: here we reset on TOKENS before
# compaction can happen, and the supervisor writes the handoff itself at reset.
export MILESTONE_COMPACTION_THRESHOLD="${MILESTONE_COMPACTION_THRESHOLD:-99}"

WORK_PROMPT="${INTERACTIVE_LOOP_PROMPT:-Continue the delivery loop (see CLAUDE.md and docs/PROTOCOL.md). (1) Read milestone status (node .claude/scripts/milestone.mjs status), git status/diff, in-progress docs/plans, and docs/01_ACCEPTANCE_CRITERIA.md. (2) First run/keep green node .claude/scripts/milestone.mjs validate-docs. (3) Do the next step of the current phase: plan-ok/branch-ok/goal-ok require the approve proof written by codex-review.sh for the same git snapshot; end of a branch goes to milestone branch-review then branch-ok (which re-runs the AC probe) then milestone merge; all AC done goes to milestone goal-review (which re-runs all AC probes plus GOAL), then run codex-review.sh with MILESTONE_REVIEW_KIND=goal before goal-ok. (4) Decide and proceed; do not wait for approval. (5) Keep docs current.
DELEGATE IMPLEMENTATION: prefer delegating substantial code writing to the code subagent or Codex (pass the task via a temp --task-file to survive shell metacharacters). Your role is to plan, orchestrate, gate, verify against the REAL surface, make small commits (milestone commit then git commit), and merge. Return review output to the user verbatim.
NO HOLLOW CLOSE: make the cited AC fully checked -- its Outcome on its Surface with its Falsifier absent. A self-test, temp project, or fixture page is NEVER the served experience. Do not drop scope by deferring to another AC unless that AC Outcome explicitly owns it (no circular carve-out).
TICK EQUALS REAL-SURFACE PROBE: a checked AC means the live product satisfies it now. Every AC and GOAL must have a registered probe. Bring the real Surface up, then milestone probe AC-XXX must pass (outcome present AND falsifier absent) before merge or tick; branch-ok and tick re-run the probe, so a stored claim will not do. Manual served-proof never ticks.
GOAL EQUALS NORTH-STAR PROBE: the final product is not done until all checked AC probes still pass and milestone probe GOAL passes.
SPEC IS FROZEN after plan-ok: never edit docs/00_GOAL.md, docs/01_ACCEPTANCE_CRITERIA.md, or .claude/acceptance-probes.json mid-branch (the gates verify their hashes). If the spec is genuinely wrong, run milestone replan and take the revised docs back through validate-docs and the PLAN GATE. RED-FIRST: milestone start requires the AC probe to FAIL before work begins; if it already passes, either tick-ac (genuinely done) or strengthen the probe (vacuous).
STUCK MEANS ESCALATE: if a gate keeps failing, fix the cause, not the evidence. When .claude/state/needs-human.md appears, write the handoff and END the turn — a human must unblock; do not keep grinding.
GATES FOREGROUND: run codex-review.sh, milestone commit, and branch-review in the FOREGROUND; do not end the turn until the verdict returns and .claude/state/codex-review-proof.json reflects verdict=approve for the relevant kind. End a turn only on real progress: a landed commit, a handled review verdict, or a phase advance.
SECRETS: if probes or builds need live credentials, point HARNESS_ENV_FILE at them; the harness loads the file ONLY inside probe/light-check subprocesses, never into the driving agent own environment.}"
HANDOFF_PROMPT="Context is near the limit. So a fresh session can resume cleanly, update docs/07_HANDOFF.md from the current git status/diff, .claude/state, and test results -- record what is done and the next action, evidence-based. Then end the turn without starting new work."

log() { echo "[iloop $(date '+%Y-%m-%d %H:%M:%S')] $*" | tee -a "$LOG"; }

# Reap leaked Codex computer-use drivers. Codex's browser/computer-use spawns a
# Codex.app app-server + node_repl + SkyComputerUseClient per invocation and NEVER
# reaps them; each holds a Codex session → drains Codex capacity + RAM. Any of these
# at a turn boundary is an orphan from the gate's browser verification.
#
# CRITICAL: the user runs a SEPARATE desktop Codex.app GUI. It shares the same
# bundle binaries (and a possibly-shared computer-use service), so a blind
# pattern-kill SIGTERMs the desktop app's live helpers → the GUI force-quits.
# Guard every kill by ANCESTRY: if the desktop GUI is anywhere in a candidate's
# parent chain it belongs to the user's session — spare it. Only reap orphans
# that do NOT descend from the GUI. Never the CLI `codex app-server` broker
# (different path: /opt/homebrew/.../codex) nor any claude process.
_codex_gui_pid() { pgrep -f '/Applications/Codex.app/Contents/MacOS/Codex$' 2>/dev/null | head -1; }
_owned_by_desktop() { # $1=pid $2=gui_pid → 0 if the GUI is an ancestor of pid
  local anc="$1" i=0
  [ -z "$2" ] && return 1
  while [ "${anc:-1}" -gt 1 ] 2>/dev/null && [ $i -lt 30 ]; do
    [ "$anc" = "$2" ] && return 0
    anc=$(ps -o ppid= -p "$anc" 2>/dev/null | tr -d ' '); i=$((i+1))
  done
  return 1
}
reap_codex_leak() {
  local gui cand p pids n
  gui=$(_codex_gui_pid)
  cand=$( { pgrep -f 'Codex.app/Contents/Resources/codex app-server'; \
            pgrep -f 'Codex.app/Contents/Resources/node_repl'; \
            pgrep -f 'SkyComputerUseClient'; } 2>/dev/null | sort -u )
  pids=""
  for p in $cand; do
    _owned_by_desktop "$p" "$gui" && continue   # desktop session — never kill
    pids="$pids $p"
  done
  n=$(printf '%s\n' $pids | grep -c .)
  if [ "$n" -gt 0 ]; then
    kill $pids 2>/dev/null
    log "reaped ${n} leaked Codex computer-use proc(s) (desktop GUI spared)"
  fi
}

# Single-instance lock.
if [ -e "$LOCK_FILE" ] && kill -0 "$(cat "$LOCK_FILE" 2>/dev/null)" 2>/dev/null; then
  echo "interactive-loop already running (pid $(cat "$LOCK_FILE"))." | tee -a "$LOG"; exit 0
fi
echo $$ > "$LOCK_FILE"
cleanup() { "$TMUX_BIN" kill-session -t "$SESSION" 2>/dev/null; rm -f "$LOCK_FILE"; }
trap cleanup EXIT INT TERM

[ -x "$TMUX_BIN" ]  || { log "tmux not found ($TMUX_BIN) — brew install tmux"; exit 1; }
[ -x "$CLAUDE_BIN" ] || { log "claude not found ($CLAUDE_BIN)"; exit 1; }

idle_mtime() { stat -f %m "$IDLE_FILE" 2>/dev/null || echo 0; }
pane() { "$TMUX_BIN" capture-pane -t "$SESSION" -p 2>/dev/null; }

# Type a line into the claude TUI: literal text, settle, then Enter.
send_text() {
  "$TMUX_BIN" send-keys -t "$SESSION" -l -- "$1"
  sleep 0.6
  "$TMUX_BIN" send-keys -t "$SESSION" Enter
}

# Launch a fresh interactive claude in tmux; accept the trust prompt; wait until
# the input box is ready. Returns 0 ready, 1 on timeout.
start_session() {
  "$TMUX_BIN" kill-session -t "$SESSION" 2>/dev/null
  local cmd="cd '$PROJECT_DIR' && exec '$CLAUDE_BIN' --dangerously-skip-permissions"
  [ -n "$MODEL" ] && cmd="cd '$PROJECT_DIR' && exec '$CLAUDE_BIN' --model '$MODEL' --dangerously-skip-permissions"
  "$TMUX_BIN" new-session -d -s "$SESSION" -x 220 -y 50 "$cmd"
  local waited=0
  while [ "$waited" -lt "$READY_TIMEOUT" ]; do
    local p; p="$(pane)"
    if printf '%s' "$p" | grep -q "trust this folder"; then
      "$TMUX_BIN" send-keys -t "$SESSION" Enter; sleep 2; waited=$((waited+2)); continue
    fi
    if printf '%s' "$p" | grep -q "bypass permissions on"; then
      log "session ready"; return 0
    fi
    sleep 2; waited=$((waited+2))
  done
  log "TUI not ready after ${READY_TIMEOUT}s; pane was:"; pane | tail -5 | tee -a "$LOG"
  return 1
}

# Send a prompt, then wait for the turn to end (idle signal advances).
# Sets LAST_TURN_SECS. Returns 0 idle, 1 timeout, 2 stop-requested.
LAST_TURN_SECS=0
do_turn() {
  local base; base="$(idle_mtime)"; local t0=$SECONDS
  send_text "$1"
  local waited=0
  while [ "$waited" -lt "$IDLE_TIMEOUT" ]; do
    [ -f "$STOP_FILE" ] && { LAST_TURN_SECS=$((SECONDS-t0)); return 2; }
    if [ "$(idle_mtime)" -gt "$base" ]; then LAST_TURN_SECS=$((SECONDS-t0)); return 0; fi
    sleep "$POLL"; waited=$((waited+POLL))
  done
  LAST_TURN_SECS=$((SECONDS-t0)); return 1
}

cur_ctx() { node "$SCRIPT_DIR/milestone.mjs" ctx-tokens 2>/dev/null || echo 0; }

# ── Secrets injection ────────────────────────────────────────────────────────
# Point build/probe subprocesses at deployment secrets without loading those
# secrets into the driving Claude CLI environment. ANTHROPIC_API_KEY must never
# enter this process env because it would flip subscription CLI usage to metered
# API billing. milestone.mjs and acceptance-probe.mjs source HARNESS_ENV_FILE
# only inside their check/probe subprocesses.
SECRETS_NOTE="no-secrets-file"
HARNESS_ENV_FILE="${HARNESS_ENV_FILE:-${SUPER_CMS_ENV_FILE:-}}"
if [ -z "$HARNESS_ENV_FILE" ]; then
  for _envf in "$PROJECT_DIR/.env" "$PROJECT_DIR/env"; do
    [ -f "$_envf" ] && { HARNESS_ENV_FILE="$_envf"; break; }
  done
fi
if [ -n "$HARNESS_ENV_FILE" ]; then
  export HARNESS_ENV_FILE
  unset ANTHROPIC_API_KEY ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN
  _have=""
  grep -q '^ANTHROPIC_API_KEY=' "$HARNESS_ENV_FILE" 2>/dev/null && _have="${_have} anthropic(file-only)"
  SECRETS_NOTE="available[${_have:- present} ] via $(basename "$HARNESS_ENV_FILE")"
fi

# Escalation: when the harness writes needs-human.md (stuck counter tripped),
# burning more turns is waste — notify and stop instead.
needs_human_check() {
  [ -f "$NEEDS_HUMAN_FILE" ] || return 1
  log "NEEDS HUMAN — $NEEDS_HUMAN_FILE exists; stopping the loop:"
  sed 's/^/  | /' "$NEEDS_HUMAN_FILE" | tee -a "$LOG"
  command -v osascript >/dev/null 2>&1 && \
    osascript -e 'display notification "delivery loop needs a human — see .claude/state/needs-human.md" with title "delivery-loop-harness"' 2>/dev/null
  return 0
}

# Preflight: refuse to start unattended with known blockers (missing light
# check, no review engine, invalid docs, missing GOAL probe, …).
if ! node "$SCRIPT_DIR/milestone.mjs" preflight; then
  log "preflight FAILED — fix the findings above, then restart. (The predecessor project burned hours on blockers that preflight now catches up front.)"
  exit 1
fi
needs_human_check && exit 1

log "START project=$PROJECT_DIR billing=subscription(interactive) model=${MODEL:-<cli-default>} reset_tokens=$RESET_TOKENS secrets=$SECRETS_NOTE"
rm -f "$STOP_FILE"

if ! start_session; then log "could not start claude session"; exit 1; fi
prev_ctx="$(cur_ctx)"
do_turn "$WORK_PROMPT"; rc=$?
[ "$rc" = 2 ] && { log "stop requested"; exit 0; }

backoff=0
spin=0          # consecutive no-progress turns; trips a forced fresh session at SPIN_LIMIT
while true; do
  if [ -f "$STOP_FILE" ]; then log "stop file → exiting"; rm -f "$STOP_FILE"; break; fi
  if [ -f "$GOAL_FILE" ]; then log "GOAL_ACHIEVED → exiting"; break; fi
  needs_human_check && break

  toks="$(cur_ctx)"; delta=$(( toks - prev_ctx )); prev_ctx="$toks"
  log "turn ended in ${LAST_TURN_SECS}s; ctx=${toks} (+${delta}) reset@${RESET_TOKENS}"
  reap_codex_leak   # bound the Codex computer-use leak at every turn boundary

  # Previous turn wedged (no idle within IDLE_TIMEOUT) → restart the session clean.
  if [ "$rc" = 1 ]; then
    log "turn hit ${IDLE_TIMEOUT}s with no idle → restarting session"
    start_session || { sleep 15; continue; }
    prev_ctx="$(cur_ctx)"; do_turn "$WORK_PROMPT"; rc=$?; [ "$rc" = 2 ] && break
    continue
  fi

  # Context near the compaction point → handoff, then FRESH session (no compaction).
  if [ "${toks:-0}" -ge "$RESET_TOKENS" ]; then
    log "context near limit → write handoff, then fresh session"
    do_turn "$HANDOFF_PROMPT"; [ "$?" = 2 ] && break
    start_session || { sleep 15; continue; }
    prev_ctx="$(cur_ctx)"; do_turn "$WORK_PROMPT"; rc=$?; [ "$rc" = 2 ] && break
    backoff=0; spin=0; continue
  fi

  # Poll-spam guard: a very short turn that barely grew context = the agent ended
  # without real progress (e.g. it backgrounded a review and is just waiting). Back
  # off (30→60→…→300s) before re-prompting so we don't burn subscription quota.
  if [ "$LAST_TURN_SECS" -lt "$SHORT_TURN" ] && [ "$delta" -lt "$MIN_DELTA" ]; then
    spin=$(( spin + 1 ))
    # Doom-spin early detection: SPIN_LIMIT consecutive no-progress turns means the
    # session is wedged (e.g. a backgrounded review that never lands, or ctx bloat
    # short of RESET_TOKENS). Backoff alone burned ~40min here on 2026-06-09; force a
    # fresh session NOW instead of waiting for the token threshold.
    if [ "$spin" -ge "$SPIN_LIMIT" ]; then
      log "doom-spin: ${spin} consecutive no-progress turns → write handoff, then fresh session"
      do_turn "$HANDOFF_PROMPT"; [ "$?" = 2 ] && break
      start_session || { sleep 15; continue; }
      prev_ctx="$(cur_ctx)"; do_turn "$WORK_PROMPT"; rc=$?; [ "$rc" = 2 ] && break
      backoff=0; spin=0; continue
    fi
    if [ "$backoff" -le 0 ]; then backoff=30; else backoff=$(( backoff * 2 )); fi
    [ "$backoff" -gt 300 ] && backoff=300
    log "no-progress turn (${LAST_TURN_SECS}s, +${delta} tok, spin ${spin}/${SPIN_LIMIT}) → backoff ${backoff}s"
    sleep "$backoff"
  else
    backoff=0; spin=0
  fi

  do_turn "$WORK_PROMPT"; rc=$?; [ "$rc" = 2 ] && break
done

log "STOP"
