#!/usr/bin/env bash
# Drive the Codex *adversarial-review* engine directly (the same companion that
# backs /codex:adversarial-review, which is disable-model-invocation:true and so
# can't be fired by the model via the slash form). Foreground = the review runs
# to completion and its verdict is printed, so the milestone loop can read it
# and iterate "until OK".
#
# Usage:
#   .claude/scripts/codex-review.sh [--scope working-tree|branch] [--base <ref>] [focus text...]
#
# Examples:
#   # PLAN gate — challenge the plan file against the goal:
#   .claude/scripts/codex-review.sh --scope working-tree \
#     "Adversarially review docs/plans/<id>.md against docs/00_GOAL.md and the cited AC in docs/01_ACCEPTANCE_CRITERIA.md. Does the PLAN actually reach the AC's Outcome on its Surface, or is it drifting / incomplete? List required changes."
#   # BRANCH gate — challenge the whole branch against the AC:
#   MILESTONE_REVIEW_KIND=branch .claude/scripts/codex-review.sh --scope branch --base main \
#     "Verify the branch satisfies AC-XXX as written (Outcome on Surface, Falsifier absent) with real probe evidence."
#
# Pluggable engine: set MILESTONE_REVIEW_CMD to swap Codex for another reviewer.
# Contract: the command receives the focus text as its arguments, prints (JSON
# containing) "verdict":"approve" or "verdict":"needs-attention" on stdout, and
# exits 0 when the review itself completed. The proof file is written either way.
set -uo pipefail

ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
STATE_DIR="$ROOT/.claude/state"
REVIEW_PROOF="$STATE_DIR/codex-review-proof.json"

ARGS_JOINED="$*"
SCOPE="working-tree"
_prev=""
for _arg in "$@"; do
  if [ "$_prev" = "--scope" ]; then
    SCOPE="$_arg"
    break
  fi
  _prev="$_arg"
done

KIND="${MILESTONE_REVIEW_KIND:-}"
if [ -z "$KIND" ]; then
  _lower="$(printf '%s' "$ARGS_JOINED" | tr '[:upper:]' '[:lower:]')"
  if [ "$SCOPE" = "branch" ]; then
    KIND="branch"
  elif printf '%s' "$_lower" | grep -Eq '\bplan\b|plans/|plan vs'; then
    KIND="plan"
  elif printf '%s' "$_lower" | grep -Eq 'final goal|goal gate|north star'; then
    KIND="goal"
  else
    KIND="unknown"
  fi
fi

# Alternate review engine (no Codex dependency): MILESTONE_REVIEW_CMD runs the
# whole review; we only capture its output and mint the proof.
if [ -n "${MILESTONE_REVIEW_CMD:-}" ]; then
  _tmp="$(mktemp "${TMPDIR:-/tmp}/codex-review.XXXXXX")"
  /bin/sh -c "$MILESTONE_REVIEW_CMD \"\$@\"" review-cmd "$@" | tee "$_tmp"; rc=${PIPESTATUS[0]}
  REVIEW_ENGINE="custom"
else
  COMP="$(ls -1 "$HOME"/.claude/plugins/cache/openai-codex/codex/*/scripts/codex-companion.mjs 2>/dev/null | sort -V | tail -1)"
  if [ -z "${COMP:-}" ] || [ ! -f "$COMP" ]; then
    echo "ERROR: Codex plugin (codex-companion.mjs) not found. Run /codex:setup, or set MILESTONE_REVIEW_CMD to an alternate reviewer." >&2
    exit 3
  fi
  # Mirror how the slash command runs it so prompt templates resolve.
  export CLAUDE_PLUGIN_ROOT="$(cd "$(dirname "$COMP")/.." && pwd)"
  REVIEW_ENGINE="codex"
fi

if [ "$REVIEW_ENGINE" = "codex" ]; then
  # Self-healing gate prompt: the engine ("adversarial-review") loads
  # prompts/adversarial-review.md from the plugin dir. We override its *stance*
  # with this project's REQUIREMENTS-CONFORMANCE gate (PASS unless a cited AC /
  # requirement is unmet or a concrete defect breaks it — NOT "always find a
  # weakness"). Source of truth is tracked in-repo; re-install it on every run so
  # a plugin reinstall/update can't silently revert us to the nitpick template.
  GATE_SRC="$(cd "$(dirname "$0")/.." && pwd)/prompts/codex-gate.md"
  PLUGIN_PROMPT="$CLAUDE_PLUGIN_ROOT/prompts/adversarial-review.md"
  if [ -f "$GATE_SRC" ] && [ -d "$(dirname "$PLUGIN_PROMPT")" ]; then
    [ -f "$PLUGIN_PROMPT.orig" ] || cp "$PLUGIN_PROMPT" "$PLUGIN_PROMPT.orig" 2>/dev/null || true
    if ! cmp -s "$GATE_SRC" "$PLUGIN_PROMPT" 2>/dev/null; then
      cp "$GATE_SRC" "$PLUGIN_PROMPT" && echo "codex-review: installed requirements-conformance gate prompt" >&2
    fi
  fi

  # Pass all args as one raw string (the companion splits it itself).
  # Codex's review DRIVES a real browser (computer-use) per <browser_verification> —
  # that is intended and must continue. But those drivers (Codex.app app-server +
  # node_repl + SkyComputerUseClient) are never self-reaped and each holds an open
  # Codex session → they drain Codex capacity. The review is the spawn source, so
  # reap them the moment it returns: once the verdict is produced the drivers are
  # orphaned. This targets ONLY orphaned computer-use drivers — never the CLI
  # `codex app-server` broker (path /opt/homebrew/.../codex).
  #
  # CRITICAL: the user also runs a SEPARATE desktop Codex.app GUI that shares these
  # bundle binaries / computer-use service. A blind pattern-kill SIGTERMs its live
  # helpers and force-quits the desktop app. Guard every kill by ANCESTRY: skip any
  # candidate whose parent chain reaches the desktop GUI main process.
  _tmp="$(mktemp "${TMPDIR:-/tmp}/codex-review.XXXXXX")"
  # Pin the review model explicitly (don't depend on ~/.codex/config.toml drift).
  node "$COMP" adversarial-review "--model ${MILESTONE_REVIEW_MODEL:-gpt-5.5} $*" | tee "$_tmp"; rc=${PIPESTATUS[0]}
fi

mkdir -p "$STATE_DIR"
_tree_hash="$(node - "$ROOT" <<'NODE'
const { execFileSync } = require("child_process");
const crypto = require("crypto");
const root = process.argv[2];
const diff = execFileSync("git", ["diff", "HEAD", "--binary"], { cwd: root, encoding: "utf8" }).trim();
const status = execFileSync("git", ["status", "--porcelain=v1", "-uall"], { cwd: root, encoding: "utf8" }).trim();
process.stdout.write(crypto.createHash("sha1").update(`${diff}\0${status}`).digest("hex"));
NODE
)"
_head="$(git -C "$ROOT" rev-parse HEAD 2>/dev/null || true)"
_branch="$(git -C "$ROOT" rev-parse --abbrev-ref HEAD 2>/dev/null || true)"
node - "$REVIEW_PROOF" "$_tmp" "$SCOPE" "$KIND" "$rc" "$_tree_hash" "$_head" "$_branch" "$REVIEW_ENGINE" "$ARGS_JOINED" <<'NODE'
const fs = require("fs");
const [proofFile, outputFile, scope, kind, rc, treeHash, head, branch, engine, args] = process.argv.slice(2);
const output = fs.readFileSync(outputFile, "utf8");
let verdict = null;
try {
  verdict = JSON.parse(output).verdict || null;
} catch {
  const m = /"verdict"\s*:\s*"([^"]+)"/.exec(output);
  if (m) verdict = m[1];
}
// Fallback: newer Codex companion renders only a Markdown report on stdout
// (the structured "verdict" JSON goes to stderr). Match the rendered
// "Verdict: <x>" line; take the LAST occurrence so intermediate placeholder
// turns can never outrank the final verdict.
if (!verdict) {
  const md = [...output.matchAll(/^[ \t>]*Verdict:\s*([A-Za-z][\w-]*)/gm)];
  if (md.length) verdict = md[md.length - 1][1].toLowerCase();
}
fs.writeFileSync(
  proofFile,
  JSON.stringify(
    {
      at: new Date().toISOString(),
      scope,
      kind,
      rc: Number(rc),
      verdict,
      treeHash,
      head,
      branch,
      engine,
      args,
      outputTail: output.slice(-4000),
    },
    null,
    2
  ) + "\n"
);
NODE
rm -f "$_tmp"
if [ "$REVIEW_ENGINE" = "codex" ]; then
  _gui=$(pgrep -f '/Applications/Codex.app/Contents/MacOS/Codex$' 2>/dev/null | head -1)
  for _p in $( { pgrep -f 'Codex.app/Contents/Resources/codex app-server'; \
                 pgrep -f 'Codex.app/Contents/Resources/node_repl'; \
                 pgrep -f 'SkyComputerUseClient'; } 2>/dev/null | sort -u ); do
    _anc="$_p"; _i=0; _own=1
    while [ -n "$_gui" ] && [ "${_anc:-1}" -gt 1 ] 2>/dev/null && [ $_i -lt 30 ]; do
      [ "$_anc" = "$_gui" ] && { _own=0; break; }
      _anc=$(ps -o ppid= -p "$_anc" 2>/dev/null | tr -d ' '); _i=$((_i+1))
    done
    [ "$_own" = 1 ] && kill "$_p" 2>/dev/null || true
  done
fi
exit "$rc"
