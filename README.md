# delivery-loop

An opinionated harness for shipping software with an AI agent — where **"done" means a machine-verified fact about the running product, not a claim the agent wrote.**

This package distributes the harness as a CLI (`dl`) plus a shared, version-pinned engine, so you can run and manage **many products in parallel** without them colliding.

## Install

```sh
npm i -g delivery-loop      # or: npx delivery-loop <cmd>
```

## Use

```sh
dl new acme-clinic          # scaffold + register a product (own dir, port, tmux session)
cd acme-clinic && claude    # author the goal/AC with the author-harness-docs skill
dl ls                       # dashboard: RUN / phase / milestone / AC progress / port for every product
dl status acme-clinic       # detail for one product (--json for machines)
dl exec acme-clinic -- status   # run the engine (milestone loop) against a product
dl doctor                   # check node / git / tmux / gh / codex
```

Each product is its own git repo with a tiny footprint in `.claude/`: the engine lives **outside** the
product (shared) and is resolved per-product via `dl.lock.json -> enginePath` (the version pin). The
canonical `node .claude/scripts/milestone.mjs …` commands keep working through thin wrappers that
delegate to the shared engine.

## Improving an existing codebase (brownfield)

The loop works on a repo you already have — not just fresh projects:

```sh
cd my-existing-app
dl init                     # adopt this repo: merges hooks, appends to CLAUDE.md/.gitignore,
                            #   detects your branch + test command — never overwrites your files
git status                  # review what was added, then commit it
claude                      # author docs: SKIP business discovery — first document what the
                            #   code already does, then define THIS improvement's GOAL + AC
dl exec my-existing-app -- validate-docs
dl run my-existing-app      # red-first: the improvement's probe must fail on your branch first
```

`dl init` is non-destructive and idempotent: it merges the harness hooks into an existing
`.claude/settings.json`, appends a delimited section to an existing `CLAUDE.md`, adds only the missing
`.gitignore` lines, and writes wrappers only where they don't already exist. Your integration branch and
light check (from `package.json` scripts) are detected into `dl.lock.json` and exported per-run.

## Feature-add mode (Issue-driven)

Once a product has launched, the bottleneck flips from "define done" to **throughput** — shipping many
independent changes. Beside the 0→1 milestone loop, `dl` runs a second mode that pulls **Gitea Issues**
and resolves them one at a time (in parallel where they don't conflict) until the open queue drains.

```sh
dl issues acme-clinic       # ingest open issues + classify each into a tier (read-only dashboard)
dl features acme-clinic      # run the loop (T0 auto-resolve · merge · close · repeat); --bg detaches
FEATURE_LOOP_K=3 dl features acme-clinic   # resolve up to 3 non-conflicting issues in parallel
```

An Issue is **loop-ready** only if its body is AC-shaped — the same four fields the harness uses —
plus labels for routing:

```text
- **Outcome**:   observable end state (one sentence)
- **Surface**:   real URL / artifact / CLI output
- **Falsifier**: what makes it fail (true today = red-first)
- **Evidence**:  how to check it
Depends-on: #12, #14          # optional dependency edges (in the body)
```

Labels: `area:<x>` (cheap parallel-conflict filter), `tier:0|1|2` (optional human override of the
classifier), `type:research` (surfaced but never auto-resolved — human review only).

A Codex classifier routes each Issue to a **tier** (a human `tier:` label always wins):

| Tier | When | Flow |
|---|---|---|
| **T0** quick | no new observable behaviour (refactor, dep bump, docs, already-covered bugfix) | implement → light-check → `audit-probes` (shipped probes stay green = regression contract) → merge → close |
| **T1** light-probe | adds a new, falsifiable, local behaviour | scoped red-first probe → implement → live probe passes → 1 Codex review → merge → **promote** the probe into the product's AC + registry → close |
| **T2** full loop | touches a contract / Non-Goal, or is ambiguous / high-risk | first try to **decompose** into T1 children (see below); if irreducible, the full milestone machine (PLAN / BRANCH / GOAL gates, `replan` when an invariant changes) |

**Decompose-before-resolve (T2 → T1).** Before paying for the heavy T2 loop, the loop asks a Codex
decomposer to split a T2 into a *set* of independent T1 child issues — each its own falsifiable behaviour
with a red-first probe — created as real Gitea sub-issues (`Parent: #N`), while the parent is **held**
until its children all land, then auto-closed. A deterministic guard prevents gaming: the split is
rejected (and the parent stays a real T2) unless it has ≥2 AC-shaped children, all tiers T0/T1, and **at
least one T1** — so observable work can never be quietly flattened into ungated T0. A human `tier:` label
always wins.

done/not-done stays a **deterministic probe** decision; Codex only classifies and writes code. Parallel
Issues each get an isolated git worktree + port; merges (and AC numbering) are serialized through one
queue, so they can't collide. Triggerable as a skill — say "resolve the issues / run the feature loop on
&lt;product&gt;". Full design + rationale: [`engine/docs/FEATURE_MODE.md`](engine/docs/FEATURE_MODE.md).

## Command reference

`dl help` prints this list; `dl <command>` with bad/missing args prints that command's usage.

| Command | What it does |
|---|---|
| `dl new <name> [--dir <path>] [--port <n>] [--link]` | **Greenfield.** Scaffold a NEW product (own git repo, `.env.harness`, wrappers) and register it. Auto-assigns a free port + tmux name. `--dir` sets the location (default `./<name>`), `--port` overrides the port, `--link` pins this package's live engine instead of the version cache (harness dev). |
| `dl init [dir] [--name <n>] [--docs-dir <d>] [--light-check <cmd>]` | **Brownfield.** Adopt an EXISTING git repo (default: cwd) non-destructively: merges hooks into an existing `.claude/settings.json`, appends a delimited section to an existing `CLAUDE.md`/`AGENTS.md`, appends missing `.gitignore` lines, writes wrappers only where absent (skips+warns on collision), never commits your tree. Detects the integration branch + the light check (from `package.json`) into `dl.lock.json`. Idempotent. |
| `dl ls [--json]` | Fleet dashboard: RUN ● / phase / milestone / AC progress / port. `--json` for machines. |
| `dl status [name] [--json]` | Detail for one product (or all): dir, engine pin, port/tmux, phase, milestone, AC, secrets-file presence, needs-human path. |
| `dl watch [--interval <s>]` | Live auto-refreshing dashboard (default 5s). |
| `dl exec <name> -- <args...>` | Run the engine (`milestone.mjs`) against a product with its dir/port/secrets wired in. e.g. `dl exec acme -- status`, `-- validate-docs`, `-- probe AC-001`, `-- preflight`, `-- audit-probes`. |
| `dl run <name> [--bg]` | Start the unattended milestone loop in the product's own tmux session (`dl-<name>`) on its own port. `--bg` detaches and logs to file. |
| `dl issues <name>` | **Feature-add mode.** Ingest the product's open Gitea Issues (`tea`) and classify each into a tier (T0/T1/T2) — prints a dashboard (number · tier · area · ready · deps). Read-only triage. |
| `dl features <name> [--bg]` | **Feature-add mode.** Run the Issue-driven loop: ingest → classify → resolve loop-ready Issues one-by-one (T0 auto), merge, close, until the open queue drains. `--bg` detaches; parallelism via `FEATURE_LOOP_K>1` (non-conflicting `area:` issues, serialized merges). See `engine/docs/FEATURE_MODE.md`. |
| `dl stop <name>` | Ask the running loop to stop after the current turn. |
| `dl logs <name> [--no-follow]` | Tail the loop log (`--no-follow` prints and exits). |
| `dl attach <name>` | `tmux attach` to the product's loop session to watch/intervene live. |
| `dl supervise [install] [--project <dir>] [--launch]` | Supervise the fleet from your current Claude session. `install` adds the supervisor skill to `~/.claude/skills` (or `--project` a repo) so "supervise my products" triggers it; bare `dl supervise` prints the how-to; `--launch` (advanced) spawns a dedicated supervisor Claude. |
| `dl upgrade <name> [--to <v>] [--force] [--no-selftest]` | Roll the product's engine pin forward — only if the target engine passes its self-test **and** the product's docs still validate, else the pin is held. `--force` re-populates the cache from this package; `--to` targets a specific cached version. |
| `dl versions` | List cached engine versions under `~/.delivery-loop/versions/`. |
| `dl doctor` | Check the local toolchain (node / git / tmux / gh / codex) + engine + home paths. |

Env knobs: `DL_HOME` (registry/cache root, default `~/.delivery-loop`), `DL_PORT_BASE` (port auto-assign start, default 4300), `DL_ENGINE` (override engine resolution), plus the engine's own `MILESTONE_*` / `HARNESS_ENV_FILE` (see `harness.config.example.sh`, scaffolded into each product).

## Two ways to drive it

**1. Standalone CLI** — the harness runs itself; no Claude needed for orchestration.

```sh
dl run acme-clinic --bg     # start the unattended milestone loop in its own tmux session
dl logs acme-clinic         # tail the loop
dl watch                    # live auto-refreshing fleet dashboard
dl stop acme-clinic         # stop after the current turn
```

**2. Claude supervises the fleet — from the session you're already in.** No separate Claude is spawned:
your current Claude Code / Desktop session pushes product loops to the background and watches them.

```sh
# in your session, just run dl:
dl run acme-clinic --bg     # push this product's loop to the background
dl ls                       # watch RUN / phase / milestone / AC for every product
dl logs acme-clinic         # tail one background loop

# make "supervise my delivery-loop products" a triggerable skill in your sessions:
dl supervise install        # → ~/.claude/skills (then say it, optionally under /loop 5m)
```

The supervisor skill triages `needs-human` first, reports finished products, and starts idle ones. The
data plane is just `dl ls --json` / `dl status <name> --json`, so any agent or script can poll it.

## Secrets (API keys, tokens)

`dl new` scaffolds `.env.harness.example` and gitignores `.env.harness` / `.env`. Put your keys there:

```sh
cp .env.harness.example .env.harness   # then fill in ANTHROPIC_API_KEY=… etc.
```

`dl run` and `dl exec` automatically point `HARNESS_ENV_FILE` at it. The engine loads it **only inside
probe / build / serve subprocesses — never into the AI agent's own environment**, so a key needed to
serve or test the product can't leak into the orchestrating model's context. `dl status <name>` shows
whether a secrets file is present (never its contents). To share one file across products, set
`HARNESS_ENV_FILE` in your shell and it wins over the per-product file.

## Versions

```sh
dl versions                 # cached engine versions (~/.delivery-loop/versions/<v>)
dl upgrade acme-clinic       # roll the product's engine pin forward — only if the new engine passes
                            #   its self-test AND the product's docs still validate (else pin is held)
```

## Isolation (parallel-safe by construction)

| Resource | Per-product key | Set by |
|---|---|---|
| state + git branch | own directory | `dl new` |
| serve port | `dl.lock.json.port` → `$DL_PORT` | `dl new` (auto-assign) |
| unattended tmux session | `dl.lock.json.tmux` (`dl-<name>`) | `dl new` |

## Layout

| Path | What |
|---|---|
| `bin/dl.mjs` | the CLI (new / ls / status / exec / doctor) |
| `engine/scripts/` | the loop: `milestone.mjs`, `acceptance-probe.mjs`, hooks, validators, selftest |
| `engine/docs/`, `engine/templates/`, `engine/skills/` | protocol, authoring method, doc templates, the authoring / supervisor / feature-mode skills |
| `scaffold/` | files written into a new product (`dl-shim.mjs`, `settings.json`) |
| `scripts/check-engine-drift.mjs` | flags divergence between this (canonical) engine and the example repo |

## Source of truth

This package's `engine/` is the **canonical** harness. The original `delivery-loop-harness` repo keeps a
vendored copy as a working example + self-test mother; `npm run drift` flags if the two diverge. After
changing anything under `engine/`, run `npm run selftest` (full loop against a sandbox, 66 checks).
