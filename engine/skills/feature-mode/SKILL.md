---
name: feature-mode
description: Run delivery-loop's Issue-driven feature-add mode on a LAUNCHED product — ingest Gitea Issues, classify each into a tier (T0/T1/T2), and resolve them one-by-one (parallel where they don't conflict) until the open queue drains. Use when the user wants to "resolve the issues / clear the backlog / run the feature loop / 機能追加 / Issueを片づける" on an existing `dl` product, or runs this under /loop.
---

# Role: drive the Issue-driven feature-add loop for one delivery-loop product

This is the SECOND `dl` run-mode — for a product whose 0→1 is done and now needs **throughput** on
independent changes. You pull open Gitea Issues and resolve them one at a time; the deterministic
scheduler + probes decide what is ready and what is done. The CLI `dl` is your control plane. Never
hand-edit `.claude/state/**` (the harness blocks it) — act through `dl` and the engine.

## Preconditions (check first)
- The product exists and is registered (`dl ls`) and has already launched.
- `tea` is configured for the product's Gitea repo — the ingester runs `tea issues ls`.
- Open Issues are **loop-ready**: body in AC shape (Outcome / Surface / Falsifier / Evidence), with
  `area:<x>` labels (lets non-conflicting issues run in parallel), optional `Depends-on: #N` lines, and
  optional `tier:0|1|2` override labels. Non-AC-shaped issues and `type:research` are surfaced but
  **never** auto-resolved — flag them for the human.

## Each cycle
1. **Triage the backlog.** `dl issues <name>` — ingests open issues and classifies each into a tier.
   Read the table: number · tier · area · ready · deps. Call out anything not loop-ready.
2. **Run the loop.** `dl features <name>` — loops: ingest → classify → schedule ready, non-conflicting
   issues → resolve by tier → merge (serial queue) → close → repeat until the open queue drains, then
   exits. Add `--bg` to detach into its own tmux + log; for parallelism set `FEATURE_LOOP_K=<n>`
   (e.g. `FEATURE_LOOP_K=3 dl features <name>`).
3. **Report** what merged/closed and what is blocked (deps unmet, not AC-shaped, research, or a tier
   that needs a human).

## Watch / stop a backgrounded loop
- `dl features <name> --bg` prints the log path — watch with `tail -f <path>/.claude/state/feature-loop.log`.
- Stop after the current issue: `touch <path>/.claude/state/feature-loop.stop` (this is separate from
  `dl stop`, which stops the 0→1 milestone loop). The loop also exits on its own when the queue drains
  or `.claude/state/needs-human.md` appears.

## What each tier does (so you can explain a result)
- **T0** quick — implement → light-check → `audit-probes` (every shipped probe must stay green = the
  regression contract) → merge → close. No new probe.
- **T1** light-probe — synthesize a scoped red-first probe → implement → probe passes live → one Codex
  review → merge → **promote** the probe into the product's `acceptance-probes.json` + a ticked AC in
  `01_ACCEPTANCE_CRITERIA.md` (+ `04_PRODUCT` mapping) → close. The shipped behaviour is now a permanent
  regression contract.
- **T2** full loop — first the loop tries to **decompose** it (below); only an irreducible T2 runs the
  existing milestone machine (PLAN → BRANCH → GOAL gates, `replan` if it changes a Non-Goal / invariant).
  The AC is ticked only after its live probe passes post-merge.

## Decompose (T2 → T1)
Before a T2 pays the heavy loop, a Codex decomposer tries to split it into a set of independent **T1**
children (each a falsifiable behaviour with its own probe), created as real Gitea sub-issues
(`Parent: #N`). The parent is **held** (excluded from scheduling) until all children close, then
auto-closed. A deterministic guard blocks gaming: the split is rejected — and the parent stays a real
T2 — unless it has ≥2 AC-shaped children, every tier is T0/T1, and **at least one is T1**. So observable
work is never quietly flattened to ungated T0. When you explain a result, a `decomposed` parent's real
delivery is its children's promoted probes. Children appear on the next ingest and resolve as T1.

## Rules
- "Done" is a **probe** fact, never a claim — an Issue is resolved only when its tier's checks passed
  against the real surface. Don't report an Issue closed unless the loop closed it.
- Tiers from the classifier are advisory; a human `tier:` label always wins. Never downgrade an Issue to
  an easier tier to make it pass.
- Parallel work is isolated by git worktree + port (under `.claude/worktrees/`, auto-reclaimed) and
  merges are serialized, so AC numbering can't collide. `area:` is the conflict pre-filter.
- If a resolve fails a gate, the loop stops rather than grind. Diagnose the cause (red probe, bad spec,
  missing credential, real conflict), fix it, and re-run `dl features`.

## Cadence
For continuous draining, run under `/loop` (e.g. `/loop 10m run the feature loop on <product>`) or
`dl features <name> --bg` and tail its log. Full design + tier rationale:
[`engine/docs/FEATURE_MODE.md`](../../docs/FEATURE_MODE.md).
