#!/usr/bin/env bash
# codex-implement.sh — delegate a CODING task to Codex, which edits the working
# tree directly (companion `task --write`). Division of labor:
#   - Claude (orchestrator): plans, writes/maintains probes and docs, reviews the
#     diff Codex produced, and lands it via `milestone commit`.
#   - Codex (implementer): writes the production code described by the prompt.
# Claude must NEVER blind-commit Codex output: inspect `git diff`, run the light
# check, and only then `milestone commit`.
#
# Usage:
#   .claude/scripts/codex-implement.sh "<task description (paths, AC ref, constraints)>"
#   .claude/scripts/codex-implement.sh --prompt-file <file>
#   .claude/scripts/codex-implement.sh --resume "<follow-up on the previous task>"
#
# Env (see harness.config.example.sh):
#   MILESTONE_IMPLEMENT_MODEL   default gpt-5.5
#   MILESTONE_IMPLEMENT_EFFORT  default high
set -euo pipefail

# Honor the project root the wrapper/shim exports; only fall back to a path
# relative to this engine script when CLAUDE_PROJECT_DIR is unset (direct use).
ROOT="${CLAUDE_PROJECT_DIR:-$(cd "$(dirname "$0")/../.." && pwd)}"
COMP="$(ls -1 "$HOME"/.claude/plugins/cache/openai-codex/codex/*/scripts/codex-companion.mjs 2>/dev/null | sort -V | tail -1)"
if [ -z "$COMP" ]; then
  echo "ERROR: Codex plugin (codex-companion.mjs) not found. Run /codex:setup." >&2
  exit 1
fi

MODEL="${MILESTONE_IMPLEMENT_MODEL:-gpt-5.5}"
EFFORT="${MILESTONE_IMPLEMENT_EFFORT:-high}"

RESUME_FLAG=""
if [ "${1:-}" = "--resume" ]; then RESUME_FLAG="--resume-last"; shift; fi

if [ "${1:-}" = "--prompt-file" ]; then
  [ -n "${2:-}" ] || { echo "ERROR: --prompt-file needs a path" >&2; exit 1; }
  exec node "$COMP" task --write --model "$MODEL" --effort "$EFFORT" ${RESUME_FLAG:+$RESUME_FLAG} --cwd "$ROOT" --prompt-file "$2"
fi

[ -n "${1:-}" ] || { echo "ERROR: no task prompt. Usage: codex-implement.sh \"<task>\"" >&2; exit 1; }
exec node "$COMP" task --write --model "$MODEL" --effort "$EFFORT" ${RESUME_FLAG:+$RESUME_FLAG} --cwd "$ROOT" "$*"
