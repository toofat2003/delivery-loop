# PROTOCOL — the gated delivery loop + Acceptance format

## 0. The document set (what the loop treats as truth)

| File | Role | Mutability |
|---|---|---|
| `docs/00_GOAL.md` | North Star scenario + Goal Probe + Non-Goals | spec — frozen during a milestone |
| `docs/01_ACCEPTANCE_CRITERIA.md` | the backlog of truth (AC-001…), Outcome/Surface/Falsifier/Evidence each | spec — frozen; only the harness ticks `[x]` |
| `.claude/acceptance-probes.json` | machine probes for GOAL + every AC (incl. `serve`) | spec — frozen |
| `docs/02_CONTEXT.md` | business context + authoring decisions (the WHY, incl. who pays) | reference for reviews |
| `docs/03_RESEARCH.md` | market/tech research behind stack & feature choices (sourced) | reference; written in authoring Stage B |
| `docs/04_PRODUCT.md` | product definition the ACs derive from (MVP/QB items + derivation mapping) | validated by validate-docs; cite it in PLAN-gate focus |
| `docs/plans/<id>.md` | one plan per milestone | written in planning, reviewed at the PLAN GATE |
| `docs/07_HANDOFF.md` | evidence-based state for the next session | rewritten at every context reset |

"Spec — frozen" is mechanical: at `plan-ok` the three spec files are hashed into
`.claude/state/milestone.json`; every later commit/gate verifies they are unchanged
(checkbox ticks excluded). The only way to change the spec mid-milestone is
`milestone replan`, which returns to planning and re-runs the DOC + PLAN gates.

## 1. The loop (one acceptance criterion at a time)

```text
milestone preflight                    # before unattended runs: light check set, review engine up,
                                       # docs valid, GOAL probe present, gh/local merge resolvable
milestone start <id> --goal AC-XXX     # DOC GATE (validate-docs) + RED-FIRST (the AC probe must FAIL
                                       # on main) → cut feat/<id> → write docs/plans/<id>.md
  PLAN GATE     codex-review.sh --scope working-tree "plan vs AC/goal" → approve proof → plan-ok
                (plan-ok FREEZES the spec: 00_GOAL / 01_AC / acceptance-probes.json)
  IMPLEMENT     small commits; before each: milestone commit (validate-docs + spec-freeze check +
                MILESTONE_LIGHT_CHECK → precommit-ok bound to the exact tree)
  PROBE         milestone probe AC-XXX — the harness BRINGS THE SURFACE UP ITSELF (probe `serve`),
                asserts Outcome present AND Falsifier absent, tears it down
  VISUAL VERIFY milestone visual-verify — a SEPARATE QA agent (no implementation context) opens a
                real browser, walks the user journey defined in visualVerify.journey, reports pass/fail.
                Required when the AC probe has a visualVerify field; branch-ok blocks without it.
  BRANCH GATE   milestone branch-review → codex-review.sh --scope branch --base main → approve proof;
                branch-ok re-runs the AC probe live AND requires visual-verify proof (when defined)
  MERGE         milestone merge → squash to main (gh PR, or local merge when no remote);
                the AC is ticked ONLY if its probe re-passes live against post-merge main
  GOAL GATE     when all AC [x]: milestone goal-review re-runs EVERY checked AC probe + GOAL probe;
                goal-ok needs a kind=goal approve proof → GOAL_ACHIEVED, supervisor stops
```

State of truth lives under `.claude/state/` (gitignored): `milestone.json`,
`precommit-ok.json`, `served-proof.json`, `codex-review-proof.json`,
`visual-verify-proof.json`. Backlog of truth = the AC checkboxes in
`docs/01_ACCEPTANCE_CRITERIA.md`.

### Gates the harness enforces (each is mechanical, not advisory)

- **DOC GATE** — `validate-docs` rejects missing fields, capability outcomes, status text inside AC specs, carve-out punts, missing/misaligned probes, weak/contradictory needles, evidence pointing at another AC's probe, fixture-looking serve/script commands, generic pass markers, a missing/unbound GOAL probe, and a missing/placeholder-ridden `docs/04_PRODUCT.md` or an incomplete derivation mapping (every F-x/QB-x item and every AC must appear in the mapping table).
- **RED-FIRST** — `start` runs the target AC's probe and requires it to FAIL on the current product. A probe that already passes means "tick it" or "the probe is vacuous"; either way no milestone opens. This is the only structural proof that a probe *can* fail.
- **SPEC FREEZE** — from `plan-ok` to merge, the spec files' hashes must not change. Weakened needles, reworded ACs, or edited serve/scripts are caught at the next commit/gate. `replan` is the sanctioned path back.
- **PLAN GATE / BRANCH GATE / GOAL GATE** — `plan-ok`/`branch-ok`/`goal-ok` require `.claude/state/codex-review-proof.json` with `verdict=approve`, the right `kind`, and the SAME git snapshot (tree hash + HEAD). Any change after the review invalidates the proof.
- **LIGHT CHECK** — `milestone commit` runs validate-docs + spec-freeze + `MILESTONE_LIGHT_CHECK` and writes a marker bound to the exact tree; the Bash hook blocks `git commit` without a fresh marker.
- **VISUAL VERIFY** — when an AC probe has a `visualVerify` field, `branch-ok` requires a `visual-verify-proof.json` with `verdict=pass` for that AC. A separate QA agent (no implementation context) opens a real browser, walks the journey steps, and reports whether each step succeeds. This is Layer 2 verification: it catches "the button is there but does nothing" failures that declarative `checks[]` cannot detect. Run via `milestone visual-verify` or `engine/scripts/visual-verify.sh AC-XXX`. The proof is cleared when `branch-review` starts.
- **PROBE = TICK** — `tick-ac`, merge auto-tick, `branch-ok`, and the goal gate all RE-RUN probes live. Stored or hand-written proofs are never trusted; `kind=probe` proofs are minted only by `acceptance-probe.mjs` after it verified the surface.
- **MERGE GATE** — the PreToolUse hook blocks `gh pr merge` / `git push …main` unless phase is `branch_approved` with a snapshot-bound approve proof and an intact spec freeze. (The hook stays cheap by design — hooks have timeouts and a timed-out hook fails open; the heavy live probe re-runs live in `branch-ok`/`merge`/tick.)
- **TAMPER GUARD** — the hook blocks Write/Edit and Bash redirects into `.claude/state/**`: gate evidence is minted by the harness, never written by the agent. It also blocks `git reset --hard`, broad `rm -rf`, and friends.
- **CLOSING-FIRST** — while an unticked AC has merged work (a "partial"), `start` refuses new or sub-scoped milestones; the partial must be closed on its bare goalRef first (`--slice-ok` is the justified, logged override). This killed the predecessor's 36-slices-2-closed death spiral.
- **STUCK ⇒ ESCALATE** — consecutive failed gate/probe attempts are counted; at `MILESTONE_STUCK_LIMIT` (default 10) the harness writes `.claude/state/needs-human.md`, the supervisor notifies and STOPS. An autonomous loop must either advance or escalate — never grind.

## 2. Acceptance format — "done" is an observation of the running product

The recurring failure this harness prevents: a milestone proves a *capability* in an
isolated self-test (real browser on a throwaway fixture), writes "RAN LIVE & PASSED",
and ticks the box — while the actual served product is unchanged. The review never
looked at the product. Fix: **make done a machine-verified fact about the real
surface, and write ACs so a self-test cannot satisfy them.**

### Write each AC as exactly four fields

| Field | Meaning | Anti-example → example |
|---|---|---|
| **Outcome** | what a user/the product observably does (1 sentence, no capability verbs) | ❌ "can generate a component from an image" → ✅ "the served page shows the heading as real text, not an image" |
| **Surface** | the real URL / deployed artifact / CLI output where it's checked | `http://localhost:8080` or the real deploy |
| **Falsifier** | what, if present, means NOT done — **write it FIRST**, and pick one that is TRUE TODAY so the probe starts red | "the old baked-in `<img>` still appears in the served HTML" / "the UNDER CONSTRUCTION placeholder is still served" |
| **Evidence** | this AC's own probe (`… probe AC-XXX`) — a self-test is never enough | `node .claude/scripts/milestone.mjs probe AC-XXX` |

If you cannot name a Surface and a Falsifier, you have written a capability, not an
acceptance criterion. Rewrite it. Order ACs in build order — the loop executes them
top-to-bottom, and each AC's probe must be satisfiable using only previously-ticked
ACs plus its own milestone.

`docs/00_GOAL.md` also has a `## Goal Probe` section. Its `Outcome / Surface /
Falsifier` must exactly match the `GOAL` registry entry, and its `Scope` must say
whether completion is pilot-only by explicit business decision or generalized across
named input/site/tenant variants (the GOAL probe must then evidence the second variant).

### Register a probe per AC + GOAL (`.claude/acceptance-probes.json`)

- **`serve`** (strongly recommended): the shell command the HARNESS runs from the
  checkout to bring the Surface up before probing; it waits for readiness and tears
  it down after. This is the provenance guarantee — the thing probed is what THIS
  repo serves. The probe refuses to run `serve` if something already answers on the
  surface, and `serve` is scanned for fixture/temp patterns like any probe script.
- **Declarative `checks[]`**: fetch each `path` on the `surface`, assert all
  `present[]` (Outcome) appear and no `absent[]` (Falsifier) appears. Start here —
  it is harness-executed end to end and cannot be fabricated by a script.
- **`script`**: a richer probe (real browser / pixel / multi-step flow). Pass
  requires exit 0 + `HARNESS_PROBE_SURFACE=<surface>` in output + a
  scenario-specific `scriptPassRegex`, **no `SKIP`** anywhere (a skip is never a
  pass), and the harness independently verifies the surface answers before
  trusting the script. Fixture-looking scripts are rejected unless
  `allowFixture=true` carries a `fixtureJustification`.
- **GOAL**: one extra probe for the North Star end-to-end scenario. The final gate
  cannot pass without it.

### Run it

```sh
node .claude/scripts/milestone.mjs probe AC-XXX      # serve up → assert → teardown; records kind=probe proof on PASS
node .claude/scripts/milestone.mjs tick-ac AC-XXX    # RE-RUNS the probe live, then ticks
node .claude/scripts/milestone.mjs audit-probes      # re-runs checked AC probes; failing ACs are mechanically reopened
node .claude/scripts/milestone.mjs probe GOAL        # North Star E2E probe used by the final gate
```

A probe FAILS (and records nothing) if the outcome is missing, the falsifier is hit,
the surface is unreachable, a non-200 is returned, the script SKIPs, or `serve` is
declared but something else already occupies the surface. The message is always:
**fix the product, not the evidence.**

### Rules that keep it honest

- `kind=probe` proofs are minted **only** by `acceptance-probe.mjs` after it verified the surface — there is no CLI to forge one, the tamper hook blocks direct state writes, and every tick re-runs the probe anyway.
- No "belongs to another AC / named follow-up" to drop scope. An obligation is in this AC's Outcome, or in the goal's Non-Goals. The doc validator rejects carve-out/follow-up language in AC specs, and the Codex gate rejects circular punts (A defers to B while B defers to A ⇒ owned by no one).
- Re-run every `[x]` AC's probe with `audit-probes`; failing ACs are mechanically reopened. Don't let past "done" rot — the predecessor declared 12/12 done and was at 10/12 the next morning.
- Debug shortcuts are human-tty recovery only: `set-phase` requires `MILESTONE_ALLOW_SET_PHASE=1`, `reset` requires `MILESTONE_ALLOW_RESET=1`, and review/light-check bypass envs are ignored from non-interactive agent contexts. Destructive shell actions are blocked by the hook.

## 3. Files

| Path | Role |
|---|---|
| `.claude/scripts/milestone.mjs` | loop state machine, gates, red-first, spec freeze, machine-verified tick, preflight |
| `.claude/scripts/acceptance-probe.mjs` | independent real-surface probe runner + serve lifecycle |
| `.claude/scripts/validate-harness-docs.mjs` | spec/probe linter that must pass before delivery gates |
| `.claude/acceptance-probes.json` | per-AC + GOAL probe registry (outcome/surface/falsifier/serve/checks/script) |
| `.claude/scripts/codex-review.sh` + `.claude/prompts/codex-gate.md` | adversarial gate + stance (pluggable via `MILESTONE_REVIEW_CMD`) |
| `.claude/scripts/hook-git-gate.mjs` | pre-tool hook: commit/merge gates + state tamper guard + destructive-command block |
| `.claude/scripts/interactive-loop.sh` | unattended driver (tmux, subscription billing, preflight, needs-human stop) |
| `.claude/scripts/harness-selftest.mjs` | end-to-end regression test of the harness itself (run it after harness changes) |
