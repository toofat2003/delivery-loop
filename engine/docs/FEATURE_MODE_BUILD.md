# FEATURE_MODE — implementation plan (for the Codex implementer)

> Companion to [FEATURE_MODE.md](FEATURE_MODE.md) (the design). This file is the **build spec**:
> exact files, interfaces, line anchors, and the hermetic tests each phase must keep green.
> The design says *what/why*; this says *where/how*. When they disagree, this file's concrete
> contracts win (they were reconciled against the real engine code).

## Ground rules (do not violate)

1. **`npm run selftest` (= `node engine/scripts/harness-selftest.mjs`) must stay green after every phase.**
   It is 29 checks today; each phase ADDS checks and must keep the old ones passing. Run it yourself
   before declaring a phase done.
2. **Never touch the 0→1 loop's behaviour.** `milestone.mjs`, `codex-implement.sh`, `codex-review.sh`,
   `interactive-loop.sh`, `acceptance-probe.mjs`, `validate-harness-docs.mjs` may only be changed where
   this plan explicitly says so (the `MILESTONE_PROBES_FILE` small-fix in Phase 0). Everything else is
   **new files**.
3. **Determinism boundary:** scheduling, dependency resolution, the merge queue, and done/not-done are
   **deterministic code**. Codex (LLM) is used only for (a) tier classification (advisory, human-overridable)
   and (b) writing implementation code via the existing `codex-implement.sh`. Probes remain the only
   authority on done.
4. **Hermetic tests:** the engine selftest runs with no live `tea` and no live Codex. Every new module must
   degrade to test injection:
   - `issues.mjs` reads `HARNESS_TEST_ISSUES` (JSON array) instead of shelling to `tea` when that env is set.
   - `classify-tier.mjs` honours an explicit `tier:` label, then `HARNESS_TEST_TIERS` / `MILESTONE_CLASSIFY_CMD`,
     then live Codex, then a deterministic heuristic — in that order. It must produce a tier with **no Codex available.**
   - The tier resolvers shell out to the implementer and reviewer through **overridable commands**
     (`MILESTONE_IMPLEMENT_CMD` default `codex-implement.sh`, `MILESTONE_REVIEW_CMD` default `codex-review.sh`)
     so the selftest can inject trivial stubs. `tea` close is gated behind `HARNESS_TEST_ISSUES` / a `--dry-run`.
5. **State writes:** harness *node scripts* may write under `.claude/state/` (that's how `milestone.mjs` and
   `acceptance-probe.mjs` already mint `milestone.json` / `served-proof.json`). The PreToolUse hook only blocks
   the *agent's* Write/Edit/Bash into `.claude/state/**`, not a node script's `fs.writeFileSync`. So the
   feature-mode side artifacts (`issues.json`, `issue-tiers.json`) live at **`.claude/state/issues.json`** and
   **`.claude/state/issue-tiers.json`** (ephemeral, gitignored) — written by the modules, never by the agent.

---

## Engine facts cheat-sheet (verified against current code)

**`bin/dl.mjs`**
- `JS_WRAPPERS` array — line **33**: `["milestone.mjs", "acceptance-probe.mjs", "validate-harness-docs.mjs"]`.
- `SH_WRAPPERS` array — line **34**: `["codex-review.sh", "codex-implement.sh", "interactive-loop.sh"]`.
- `loopEnv(p)` — lines **609–621**: builds child env (`CLAUDE_PROJECT_DIR`, `DL_PORT`, `INTERACTIVE_LOOP_CWD`,
  `INTERACTIVE_LOOP_TMUX`, `HARNESS_ENV_FILE`, plus `productConfigEnv`).
- `cmdRun(args)` — lines **623–647**: the template for a new per-product loop command (resolves product from
  registry, `--bg` → detached `spawn` into a log; foreground → `spawnSync ... stdio:"inherit"`). tmux name = `p.tmux`.
- `cmdHelp()` — lines **750–767**: the help block.
- dispatch `switch (cmd)` — lines **794–811**.
- `nextPort(reg)` lines 62–67; product port is the scalar `p.port`; base `DL_PORT_BASE` default 4300.

**`acceptance-probe.mjs`**
- `const REGISTRY = path.join(PROJECT_DIR, ".claude", "acceptance-probes.json");` — line **32**.
- `loadRegistry()` reads `REGISTRY` — lines 71–83; `die(...)` mentions `REGISTRY` at line 76.
- Probe entry shape: `{ outcome, surface, falsifier, checks?, script?, serve?, serveReadySec?, allowFixture?, scriptPassRegex? }`.
  Keys are `GOAL` or `AC-XXX`.

**`validate-harness-docs.mjs`**
- `const REGISTRY_REL = ".claude/acceptance-probes.json";` — line **19**. Used in error messages and the load.

**`milestone.mjs`**
- `SPEC_RELS = () => [ \`${AI_DOCS}/00_GOAL.md\`, ACCEPTANCE_REL, ".claude/acceptance-probes.json" ]` — lines **285–289**.
  This list is hashed at `plan-ok` to freeze the spec, so the probes path here MUST match the env override.
- `hasRegisteredProbe(ac)` reads `path.join(PROJECT_DIR, ".claude", "acceptance-probes.json")` — line **651**.
- `runAcceptanceProbe(...)` spawns `acceptance-probe.mjs` as a subprocess and inherits `process.env`
  (so a `MILESTONE_PROBES_FILE` set on the milestone process flows through automatically).
- `AI_DOCS = process.env.MILESTONE_AI_DOCS || "docs"` — line 52. `merge`, `audit-probes`, `probe`, `replan`,
  `start`, `branch-ok`, `goal-ok` are existing subcommands (reused by T2).

**`codex-implement.sh`** — `node $COMP task --write --model $MODEL --effort $EFFORT [--resume-last] --cwd $ROOT <task|--prompt-file>`.
Env: `MILESTONE_IMPLEMENT_MODEL` (default `gpt-5.5`), `MILESTONE_IMPLEMENT_EFFORT` (default `high`), `CLAUDE_PROJECT_DIR`.
Exit 0 ok / 1 config / 2 task-failed.

**`codex-review.sh`** — `--scope working-tree|branch [--base main] "<focus>"`; writes
`.claude/state/codex-review-proof.json` (snapshot-bound: `treeHash`, `head`, `verdict`, `kind`, `scope`). `MILESTONE_REVIEW_KIND=goal`
for the final gate. Companion resolved via `ls -1 $HOME/.claude/plugins/cache/openai-codex/codex/*/scripts/codex-companion.mjs | sort -V | tail -1`,
exports `CLAUDE_PLUGIN_ROOT`, copies the in-repo `engine/prompts/codex-gate.md` over the plugin default each run.

**`harness-selftest.mjs`** — helpers: `check(label, cond, detail)`, `run(args, opts)`, `ms(...)`, `git(...)`,
`write(rel, content)`, `read(rel)`, `mintProof(kind)` (simulates an approve proof bound to the tree).
Sandbox is a tmpdir git repo; `.claude/state/` is gitignored. New sections append after the last existing
section, before the final report. Codex impl + review are **mocked** in selftest (use `mintProof` and stub
implement commands).

---

## Module responsibilities (the new surface)

New files under `engine/scripts/` (Node unless noted) and `engine/prompts/`:

| File | Role | Tier resolvers reuse |
|---|---|---|
| `engine/scripts/issues.mjs` | INGEST: `tea issues ls --output json` (or `HARNESS_TEST_ISSUES`) → parse AC fields / `area:` / `Depends-on:` / `tier:` → `.claude/state/issues.json`. Subcommands: `ingest [--json]`, `list`. | — |
| `engine/scripts/classify-tier.mjs` + `engine/prompts/classify-tier.md` | CLASSIFY: per issue → `{tier,needs_probe,needs_adversarial,touches,rationale,source}` → `.claude/state/issue-tiers.json`. Codex advisory, human `tier:` overrides, deterministic fallback. Subcommands: `classify [--issue N]`, `show`. | Codex (advisory) |
| `engine/scripts/issue-scheduler.mjs` | SCHEDULE: dependency graph → ready set; `area:` pre-filter for non-conflicting; worktree + **port pool** allocation; serial **merge queue**. Subcommands: `ready [--k N]`, `next`, `plan [--json]`, `alloc <issue>`, `release <issue>`. | deterministic |
| `engine/scripts/feature-resolve.mjs` | RESOLVE + MERGE + PROMOTE + CLOSE for **one** issue, dispatched by tier (§6 of the design). Reuses `codex-implement.sh` / `acceptance-probe.mjs` / `codex-review.sh` / `milestone merge`. Subcommand: `resolve <issue> [--tier T0\|T1\|T2] [--worktree DIR] [--port N] [--dry-run]`. | mixed |
| `engine/scripts/feature-loop.sh` | DRIVER: thin infinite operational wrapper modelled on `interactive-loop.sh` (tmux, stop/needs-human files, idle/log, secrets to subprocess only, orphan reaping). Loops INGEST→CLASSIFY→SCHEDULE→(per ready issue) `feature-resolve`→CLOSE until no open issues. | — |
| `engine/prompts/classify-tier.md` | The Codex classifier prompt (2-axis tier model + routing rules from design §3). | — |

> NOTE — we add **`feature-resolve.mjs`** beyond the design's named module list. Rationale: the resolver flows
> (T1 red-first probe synthesis + promotion-on-merge, T2 milestone handoff) are stateful and must be unit-tested
> in the hermetic selftest; doing that in `bash` inside `feature-loop.sh` would be untestable. `feature-loop.sh`
> stays a thin driver; the orchestration logic is testable Node. This is the only structural deviation.

State/side-artifact JSON shapes (write these exactly so downstream modules + selftest can read them):

```jsonc
// .claude/state/issues.json  (written by issues.mjs)
{ "ingestedAt": "<ISO>", "source": "tea|test",
  "issues": [ { "number": 1, "title": "...", "state": "open",
    "labels": ["area:ingest", "tier:1", "type:research"],
    "area": "ingest", "tierLabel": 1, "type": "research|null",
    "dependsOn": [2,3],
    "ac": { "outcome": "...", "surface": "...", "falsifier": "...", "evidence": "..." },
    "loopReady": true, "rejectReason": null } ] }

// .claude/state/issue-tiers.json  (written by classify-tier.mjs; advisory)
{ "classifiedAt": "<ISO>",
  "tiers": { "1": { "tier": "T0|T1|T2", "needs_probe": false, "needs_adversarial": false,
    "touches": ["src/**"], "rationale": "...", "source": "label|codex|heuristic|test" } } }
```

`loopReady` is false (and `rejectReason` set) when the body is not AC-shaped (missing Outcome/Surface/Falsifier/Evidence)
or `type:research` is present — those are surfaced but never auto-resolved.

---

## Phase 0 — prerequisite: `MILESTONE_PROBES_FILE`

Make the probes-registry path env-overridable (default unchanged). This is the only edit to existing engine files.

1. **`acceptance-probe.mjs`** line 32 — replace the hardcoded `REGISTRY` with:
   ```js
   const REGISTRY = process.env.MILESTONE_PROBES_FILE
     ? path.resolve(process.env.MILESTONE_PROBES_FILE)
     : path.join(PROJECT_DIR, ".claude", "acceptance-probes.json");
   ```
   Keep `die(...)` showing the resolved `REGISTRY` path (already does).
2. **`validate-harness-docs.mjs`** line 19 — keep `REGISTRY_REL` as the default string, but where the registry is
   actually resolved/loaded, prefer the env override. Simplest: add
   `const REGISTRY_REL = process.env.MILESTONE_PROBES_FILE ? path.relative(PROJECT_DIR, path.resolve(process.env.MILESTONE_PROBES_FILE)) : ".claude/acceptance-probes.json";`
   so every existing use (error messages + load) follows the override. Verify the load site still resolves against `PROJECT_DIR`.
3. **`milestone.mjs`** `SPEC_RELS()` lines 285–289 and `hasRegisteredProbe()` line 651 — both must use the same
   override so the spec-freeze hash covers the *actual* registry being used:
   ```js
   const PROBES_REL = process.env.MILESTONE_PROBES_FILE
     ? path.relative(PROJECT_DIR, path.resolve(process.env.MILESTONE_PROBES_FILE))
     : ".claude/acceptance-probes.json";
   ```
   Use `PROBES_REL` in `SPEC_RELS()` and in `hasRegisteredProbe` (resolve against `PROJECT_DIR`). Define it once
   near the other `*_REL` constants.
4. **`engine/CLAUDE.md` §Config** — add one line documenting `MILESTONE_PROBES_FILE` (default `.claude/acceptance-probes.json`)
   next to `MILESTONE_AI_DOCS`.

**Selftest for Phase 0:** add a check that runs an existing probe with `MILESTONE_PROBES_FILE` pointed at a copy of the
registry in a non-default location and confirms it still passes (proves the override is wired through `milestone probe`
→ `acceptance-probe.mjs` subprocess). All 29 existing checks must remain green.

---

## Phase 1 — P1 MVP (T0 end-to-end, serial K=1, manual launch)

Deliver `dl features <product>` running INGEST→CLASSIFY→(T0 only)RESOLVE→light-check→audit-probes→merge→close,
serially, with T1/T2 issues classified and **queued for human / the existing loop** (logged, not auto-resolved).

Build:
- **`issues.mjs`** — `tea issues ls --output json` wrapper + `HARNESS_TEST_ISSUES` fallback; parse the 4 AC fields
  (same regexes as `01_ACCEPTANCE_CRITERIA` field parsing — see `validate-harness-docs.mjs` `FIELD_RE`), `area:*`,
  `tier:N`, `type:*` labels, and `Depends-on: #N` lines in the body. Reject non-AC-shaped / `type:research` as
  `loopReady:false`. Write `.claude/state/issues.json`. `ingest` prints a short table; `--json` prints the file.
- **`classify-tier.md`** — the classifier prompt: teach the 2-axis model (`needs_probe` × `needs_adversarial`) and
  routing rules (design §3): (1) touches a Non-Goal / 00_GOAL invariant → **T2 + replan**; (2) adds a new observable
  behaviour not covered by an existing probe → **T1** (falsifiable+local) or **T2** (ambiguous/high-risk); (3) else **T0**.
  Demand a single-line JSON verdict `{tier,needs_probe,needs_adversarial,touches,rationale}`.
- **`classify-tier.mjs`** — resolution order per issue: explicit `tier:N` label → `HARNESS_TEST_TIERS` env /
  `MILESTONE_CLASSIFY_CMD` → live Codex (companion, model `${MILESTONE_CLASSIFY_MODEL:-gpt-5.5}`, prompt = classify-tier.md,
  pass the issue's AC+labels+dependsOn) → deterministic heuristic (default T0; T1 if body declares a new measurable
  behaviour; T2 if it mentions changing a Non-Goal/contract). **Must classify with no Codex available.** Write
  `.claude/state/issue-tiers.json`. Never block the loop on classification failure.
- **`feature-resolve.mjs` (T0 path only this phase)** — `resolve <issue> --tier T0`:
  worktree-or-in-place → run implement command (`${MILESTONE_IMPLEMENT_CMD:-engine/scripts/codex-implement.sh}`
  with the issue as the task) → light-check (`MILESTONE_LIGHT_CHECK`) → `milestone audit-probes` (all shipped probes
  must stay green — **regression contract, not skippable**) → merge (local squash; reuse `milestone merge` semantics or
  a local git squash) → `tea issues close` (skipped under `--dry-run`/test). No new AC, no red-first, no review for T0.
- **`feature-loop.sh`** — thin infinite driver in the `interactive-loop.sh` idiom: env-var driven, tmux session
  (`FEATURE_LOOP_TMUX`, default from `dl` as `dlf-<product>`), stop file `.claude/state/feature-loop.stop`,
  honour `.claude/state/needs-human.md` and exit, log to `.claude/state/feature-loop.log`, secrets only via
  `HARNESS_ENV_FILE` exported to subprocesses (never sourced into the driver), reuse the orphan-reaper pattern.
  Loop body: `issues.mjs ingest` → `classify-tier.mjs classify` → `issue-scheduler.mjs next` (Phase 1: just the next
  loop-ready T0 issue, K=1) → `feature-resolve.mjs resolve <n>` → repeat until no open loop-ready T0 issues remain,
  then idle/exit. T1/T2 ready issues are logged as "queued for human" and skipped.
- **`bin/dl.mjs` wiring:**
  - `JS_WRAPPERS` (line 33) += `"issues.mjs", "classify-tier.mjs", "issue-scheduler.mjs", "feature-resolve.mjs"`.
  - `SH_WRAPPERS` (line 34) += `"feature-loop.sh"`.
  - New `cmdFeatures(args)` modelled on `cmdRun` (lines 623–647): launch `feature-loop.sh` (tmux `dlf-<name>`,
    `--bg` support, log `.claude/state/feature-loop.log`, env via `loopEnv(p)` plus `FEATURE_LOOP_TMUX`).
  - New `cmdIssues(args)`: run `issues.mjs ingest` + `classify-tier.mjs` against the product (via `dl exec`-style
    env) and print the ingested issue + tier dashboard (number, title, area, tier, loopReady, deps).
  - dispatch (lines 794–811) += `case "features": cmdFeatures(args); break;` and `case "issues": cmdIssues(args); break;`.
  - help (lines 750–767) += two lines for `dl features` and `dl issues`.
- **selftest** — new section **§10 feature-mode T0**: inject a T0 issue via `HARNESS_TEST_ISSUES`; assert
  `issues.mjs` extracts the 4 AC fields + area + deps; assert `classify-tier.mjs` yields `T0` (via label or heuristic,
  no Codex); run `feature-resolve resolve --tier T0 --dry-run` with a stub implement command (e.g.
  `MILESTONE_IMPLEMENT_CMD` = a script that touches a file) and a trivial light-check; assert `audit-probes` stays
  green and the issue is marked resolved/closed in the test sink. Keep §1–§9 (29 checks) green.

---

## Phase 2 — P2 (T1 light-probe loop + promotion-on-merge)

- **`feature-resolve.mjs` T1 path** — `resolve <issue> --tier T1`, run inside a scoped worktree using a **scoped
  probes registry** via `MILESTONE_PROBES_FILE` and scoped docs via `MILESTONE_AI_DOCS` (so the issue's probe never
  pollutes the product registry until merge):
  1. Synthesize a scoped acceptance probe from the issue's Evidence (acceptance-probe format: `outcome/surface/falsifier/serve`).
  2. **RED-FIRST**: run the probe, assert it FAILS now.
  3. Implement via `${MILESTONE_IMPLEMENT_CMD:-codex-implement.sh}`.
  4. light-check.
  5. probe live → must PASS (outcome present, falsifier absent).
  6. one **Codex review**: `${MILESTONE_REVIEW_CMD:-codex-review.sh} --scope branch`.
  7. merge (optimistic local squash).
  8. **promotion-on-merge**: append the scoped probe to the product `.claude/acceptance-probes.json` and add a ticked
     `[x] **AC-NNN**` entry to `01_ACCEPTANCE_CRITERIA.md` (Layer-2 → Layer-1). AC number = next free `AC-NNN`
     (serialized by the merge queue).
  9. post-merge: re-run product `GOAL` probe + `audit-probes` (regression contract); `tea issues close`.
  This is **not** the full milestone machine (no PLAN/BRANCH/GOAL ceremony, no 04_PRODUCT derivation) — that's what
  separates T1 from T2.
- Wire `MILESTONE_PROBES_FILE` (Phase 0) into the T1 worktree so the scoped probe lives at e.g.
  `<worktree>/.claude/acceptance-probes.json` and the product registry is untouched pre-merge.
- **selftest §11 feature-mode T1**: inject a T1 issue; synthesize a fixture probe that is red-first against a fixture
  surface; stub implement to make it green; `mintProof` for the branch review; run the T1 resolve; assert (a) the new
  probe is appended to the product registry, (b) a new `[x] AC-NNN` is in `01_AC`, (c) the issue is closed, (d) the
  product `GOAL` probe still passes. Keep all prior checks green.

---

## Phase 3 — P3 (parallel: worktree + port pool + merge queue + deps + optimistic conflict, K>1)

- **`issue-scheduler.mjs`** full implementation:
  - Build the dependency graph from `Depends-on:` edges; `ready` = issues whose deps are all merged/closed.
  - `area:` pre-filter: from the ready set, select up to **K** issues with pairwise-disjoint `area:*` (optimistic
    cheap conflict filter; no `touches:` glob investment yet — measure conflict rate first, per design §4).
  - **Port pool**: allocate a free port per active worktree from a base (`DL_PORT` is the product default; pool =
    `DL_PORT_BASE_FEATURE` or product port + offset), overriding `DL_PORT` for each worktree's probes.
  - **Worktree lifecycle**: `git worktree add` per issue under a scoped dir; `.claude/state/` auto-separates per
    worktree; reclaim worktrees on success/failure; reap orphan tmux/Codex (reuse the `interactive-loop.sh` reaper).
  - **Merge queue**: serial. After each merge: run product `GOAL` + `audit-probes`; recompute `ready` (a merge can
    release dependents). On optimistic conflict/regression: rebase + re-probe that one branch; others proceed.
  - Subcommands finalized: `ready [--k N]`, `next`, `plan [--json]`, `alloc <issue>` (→ `{worktree,port}`), `release <issue>`,
    `merge-next` (pop the queue, merge, re-audit, recompute ready).
- **`feature-loop.sh`** upgraded to launch up to K resolvers concurrently (still: merges serialized through the queue).
- **selftest §12**: two non-conflicting issues (disjoint `area:`) → both allocate distinct worktrees+ports and resolve;
  one dependent issue (`Depends-on:`) stays not-ready until its dep merges, then becomes ready. Assert serial merge +
  AC numbering has no collisions. Hermetic (stub implement/review).

---

## Phase 4 — P4 (T2 full milestone machine + replan)

- **`feature-resolve.mjs` T2 path** — `resolve <issue> --tier T2`:
  1. Promote the issue into the product spec: append an AC to `01_ACCEPTANCE_CRITERIA.md` (+ the `04_PRODUCT`
     derivation row), register its probe in `.claude/acceptance-probes.json`.
  2. Drive the **existing** milestone machine: `milestone start <id> --goal AC-NNN` → PLAN GATE
     (`codex-review.sh` plan) → implement (`codex-implement.sh`) → `milestone probe` → BRANCH GATE → `milestone merge`
     → (if all AC done) GOAL GATE. Reuse the real subcommands — do not reimplement them.
  3. If the issue changes a Non-Goal / 00_GOAL invariant (design example #8), run `milestone replan` first and take the
     spec change back through the DOC + PLAN gates.
- This is the only tier that pays the full ceremony. Classifier routes ambiguous/contract-touching issues here.
- **selftest §13**: inject a T2 issue; assert the resolver promotes it into the spec and that a (stubbed) full
  milestone cycle reaches merge with the AC ticked only after a live probe pass (reuse the existing §1–§9 milestone
  scaffolding patterns). Keep everything green.

---

## Acceptance for the whole feature

- `npm run selftest` green with all new sections (T0, T1, parallel, T2).
- `dl features <p>` / `dl issues <p>` registered, in help, and wrappers vendored into new/upgraded products
  (`JS_WRAPPERS`/`SH_WRAPPERS`).
- No behavioural change to the 0→1 loop (the 29 original checks unchanged).
- `MILESTONE_PROBES_FILE` documented in `engine/CLAUDE.md`.
