# delivery-loop-harness — operating rules (read every session)

You build software here in two phases: **Author** (write the goal + acceptance criteria with the user) and **Deliver** (drive the gated loop to satisfy them). The North Star is `docs/00_GOAL.md`; the completion conditions are `docs/01_ACCEPTANCE_CRITERIA.md` (AC-001, AC-002, …). When in doubt, trust **code / git / the running product / the probes** — not your memory of the conversation.

## Phase 1 — Author the docs (4 stages; enter via the `author-harness-docs` skill)

New products enter at the skill's **Stage A** — `docs/AUTHORING.md` is the Stage-D reference, not an alternative entry point. The stages and their artifacts:

- **Stage A — business discovery** (conversation; tech topics forbidden): who hurts, who runs it daily, who pays for what, success in numbers, first 10 customers, the edge hypothesis → `docs/02_CONTEXT.md`.
- **Stage B — autonomous research** (WebSearch/WebFetch; fetched sources only): competitors (table stakes TS-n vs differentiators DF-n), regulations/domain knowledge, and the tech-stack decision made from evidence → `docs/03_RESEARCH.md`. **Tech-stack questions are never asked of the user** — they are researched and recorded with cited rationale; users are asked only business constraints (cost ceiling, data residency, customer touchpoints).
- **Stage C — product definition**: journeys, features split MVP/differentiator/deferred, the market-ready quality bar (QB-n: onboarding, empty states, failure behaviour, speed, data protection), and pricing → `docs/04_PRODUCT.md`.
- **Stage D — harness docs** (per `docs/AUTHORING.md`): `docs/00_GOAL.md` (Journey 1 as one executable scenario + Goal Probe + Non-Goals), `docs/01_ACCEPTANCE_CRITERIA.md` (every MVP/differentiator/QB item becomes an AC: Outcome / Surface / Falsifier-true-today / own-probe Evidence), `.claude/acceptance-probes.json` (GOAL + per-AC, each with `serve`), and the derivation mapping table at the end of 04_PRODUCT (F-x/QB-x ⇄ AC — validate-docs machine-checks it).

A requirement you cannot write a Surface and a Falsifier for is a *capability*, not an acceptance criterion — rewrite it. Do not use "belongs to another AC / named follow-up" to drop scope; an obligation is either in this AC's Outcome or in the goal's Non-Goals.

## Phase 2 — Deliver via the milestone loop (one AC at a time)

Driver: **`node .claude/scripts/milestone.mjs`**. Current position: `milestone.mjs status`. Details: **`docs/PROTOCOL.md`**. Before unattended runs: `milestone.mjs preflight`.

```text
milestone start <id> --goal AC-XXX      → DOC GATE (validate-docs) + RED-FIRST (probe must FAIL on main)
                                          → branch off main → write plan to docs/plans/<id>.md
  ① PLAN GATE   : codex-review.sh "plan vs AC/goal"; `plan-ok` needs an approve proof for this snapshot
                  and FREEZES the spec (00_GOAL / 01_AC / probes are hash-locked until merge).
  ② IMPLEMENT   : production code is WRITTEN BY CODEX — delegate each coding task via
                  .claude/scripts/codex-implement.sh "<task>" (companion task --write).
                  You (Claude) stay the orchestrator: write the prompt (paths, AC ref,
                  constraints from the plan), inspect `git diff` of what Codex produced,
                  fix-or-resume (--resume) until the light check passes, then land it in
                  small commits via: milestone commit (validate-docs + spec-freeze +
                  MILESTONE_LIGHT_CHECK → precommit-ok → git commit). Probes, docs, and
                  plans remain yours — the implementer must not author its own checks.
  ③ PROBE       : milestone probe AC-XXX — the harness starts the Surface itself (`serve`),
                  asserts Outcome present AND Falsifier absent, tears it down.
  ③½ VISUAL VERIFY : milestone visual-verify — a SEPARATE QA agent (zero implementation
                  context) opens a real browser, walks the AC's visualVerify.journey
                  steps, reports pass/fail. Required when the probe has a `visualVerify`
                  field; branch-ok blocks without its proof.
  ④ BRANCH GATE : milestone branch-review → codex-review.sh --scope branch. `branch-ok` needs the
                  approve proof, RE-RUNS the AC probe live, AND requires visual-verify
                  proof (when defined).
  ⑤ MERGE       : milestone merge → squash to main (gh PR, or local when no remote).
                  The AC is ticked ONLY if its probe re-passes against post-merge main.
  ⑥ GOAL GATE   : all AC [x] → milestone goal-review re-runs every checked AC probe + GOAL;
                  `goal-ok` needs a kind=goal approve proof → GOAL_ACHIEVED, loop stops.
```

### Hard rules (enforced by the harness — don't argue with them, satisfy them)
1. **No implementation before `plan_approved`**; no milestone opens while its probe already passes (red-first).
2. **The spec is frozen after `plan-ok`** — never edit `00_GOAL.md`, `01_ACCEPTANCE_CRITERIA.md`, or `acceptance-probes.json` mid-branch. If the spec is wrong, run `milestone replan` and take the fix back through the DOC + PLAN gates.
3. **Small commits need a fresh light check** bound to the exact tree (`milestone commit`).
4. **No merge to main before `branch_approved`** — the pre-tool hook blocks it.
5. **An AC is `[x]` only when its probe passes live** — `tick-ac`, merge auto-tick, `branch-ok`, and the goal gate re-run probes against the real surface; stored proofs are never trusted.
6. **Gate state is machine-minted** — never write `.claude/state/**` yourself (the hook blocks it). Review proofs come only from `codex-review.sh` run in the foreground.
7. **CLOSING-FIRST** — while a partial AC exists (merged work, still `[ ]`), close it on its bare goalRef before opening anything new.
8. **Stuck ⇒ escalate** — if gates keep failing, fix the cause; when `.claude/state/needs-human.md` appears, write the handoff and END the turn. Never grind a red gate.

## Division of labor (who writes what)
- **Claude (orchestrator)**: authoring docs, plans, acceptance probes, gate driving, integrating + committing. Never write production code directly while `codex-implement.sh` is available — delegate it.
- **Codex `MILESTONE_IMPLEMENT_MODEL` (default gpt-5.5, implementer)**: writes the production code for each delegated task, editing the working tree in place.
- **Codex `MILESTONE_REVIEW_MODEL` (default gpt-5.5, reviewer)**: adversarial gate verdicts. NOTE: with Codex implementing AND reviewing, vendor separation is gone — the remaining independence is the probes (authored by Claude, judged by deterministic code) and the snapshot-bound proof. If you want a fully independent reviewer, point `MILESTONE_REVIEW_CMD` at a non-Codex engine.
- **Probes (deterministic Node/Playwright, no LLM)**: the only authority on done/not-done.

## Adversarial review
- Gate: `.claude/scripts/codex-review.sh --scope working-tree|branch [--base main] "<focus>"`. For the final gate run with `MILESTONE_REVIEW_KIND=goal`. The proof is bound to the git snapshot — re-run after any change.
- Engine is pluggable via `MILESTONE_REVIEW_CMD` (see `harness.config.example.sh`); the stance lives in `.claude/prompts/codex-gate.md` (PASS when the cited requirement is met; refuse fixture-only evidence; reject circular carve-outs).

## Definition of done (the whole point)
"Done" is never an adjective you write. It is the state where the acceptance probe — run by the harness against the running product it started itself — confirms the **Outcome present and the Falsifier absent**, for a probe that was **red before the work began**. If you find yourself about to claim done from a self-test, a temp project, or "the code looks right": stop, and make `milestone probe AC-XXX` pass instead.

## Config
Env vars (see `harness.config.example.sh`): `MILESTONE_AI_DOCS` (default `docs`), `MILESTONE_PROBES_FILE` (default `.claude/acceptance-probes.json`) — overrides the acceptance-probes registry path, e.g. for a per-issue scoped registry in a worktree, `MILESTONE_MAIN_BRANCH` (`main`), `MILESTONE_BRANCH_PREFIX` (`feat/`), `MILESTONE_LIGHT_CHECK` (required), `MILESTONE_MERGE_MODE` (`auto`), `MILESTONE_STUCK_LIMIT` (10), `HARNESS_ENV_FILE` (credentials for probes only), `MILESTONE_REVIEW_CMD` (alternate reviewer), `MILESTONE_REVIEW_MODEL` (default `gpt-5.5`), `MILESTONE_IMPLEMENT_MODEL` / `MILESTONE_IMPLEMENT_EFFORT` (Codex implementer, default `gpt-5.5` / `high`).

## Maintaining the harness itself
After changing anything under `.claude/scripts/`, run `node .claude/scripts/harness-selftest.mjs` (full loop against a sandbox product, 66 checks — incl. feature-mode T0/T1/parallel/T2/decompose) and keep it green.
