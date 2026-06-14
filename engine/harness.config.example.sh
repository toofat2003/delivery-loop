# Source this (or export these) before running the harness in your project.
#   source harness.config.example.sh
#
# All are optional — defaults shown.

# Where the goal + acceptance docs live (relative to repo root).
export MILESTONE_AI_DOCS="docs"          # → docs/01_ACCEPTANCE_CRITERIA.md is the backlog of truth

# Git conventions the loop uses.
export MILESTONE_MAIN_BRANCH="main"      # protected branch the loop merges into
export MILESTONE_BRANCH_PREFIX="feat/"   # per-milestone branches: feat/<id>

# How approved branches land on main:
#   auto  (default) — gh PR + squash when an origin remote and gh exist, local otherwise
#   pr              — always push + gh PR + squash-merge (requires gh auth)
#   local           — always local `git merge --squash` (works fully offline)
# export MILESTONE_MERGE_MODE="auto"

# Project-specific deterministic checks run by `milestone commit` before it writes
# precommit-ok. Keep this non-interactive and bounded. Required for normal use.
# export MILESTONE_LIGHT_CHECK="npm run typecheck && npm test"

# Path to a file holding any live credentials your probes/serve/build checks need
# (API keys, cloud tokens). The harness sources it ONLY inside probe/light-check
# subprocesses, never into the driving agent's own environment (billing/safety).
# Leave unset if none. (Legacy alias SUPER_CMS_ENV_FILE is still accepted.)
# export HARNESS_ENV_FILE="$HOME/.config/delivery-loop/env"

# Escalation: after this many consecutive failed gate/probe attempts on one
# milestone, the harness writes .claude/state/needs-human.md and the supervisor
# stops instead of spinning forever.
# export MILESTONE_STUCK_LIMIT=10

# Orchestrator model for the unattended loop (Claude side: plans, prompts Codex,
# inspects diffs, drives gates, commits). Defaults to claude-opus-4-8.
# export INTERACTIVE_LOOP_MODEL="claude-opus-4-8"

# Models for the Codex roles. The reviewer model is pinned explicitly so gate
# behaviour doesn't drift with ~/.codex/config.toml; the implementer model is
# used by codex-implement.sh (companion `task --write`), which writes the
# production code while Claude stays the orchestrator (plans/probes/commits).
# export MILESTONE_REVIEW_MODEL="gpt-5.5"
# export MILESTONE_IMPLEMENT_MODEL="gpt-5.5"
# export MILESTONE_IMPLEMENT_EFFORT="high"   # none|minimal|low|medium|high|xhigh

# Swap the adversarial review engine (default: the Codex plugin). The command
# receives the focus text as arguments, must print JSON containing
# "verdict":"approve" or "verdict":"needs-attention" on stdout, and exit 0 when
# the review completed. codex-review.sh still mints the snapshot-bound proof.
# export MILESTONE_REVIEW_CMD="my-reviewer --json"

# Human-tty recovery-only escape hatches. Leave unset for autonomous operation;
# these are ignored from non-interactive hook/agent contexts.
# export MILESTONE_ALLOW_SET_PHASE=1        # permits `milestone set-phase` from a human terminal
# export MILESTONE_ALLOW_RESET=1            # permits `milestone reset` from a human terminal
# export MILESTONE_ALLOW_NO_LIGHT_CHECK=1   # permits docs-only precommit-ok from a human terminal
# export MILESTONE_ALLOW_NO_REVIEW_PROOF=1  # permits plan/branch/goal OK without review proof from a human terminal
