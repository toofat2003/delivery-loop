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
| `engine/docs/`, `engine/templates/`, `engine/skills/` | protocol, authoring method, doc templates, the authoring + supervisor skills |
| `scaffold/` | files written into a new product (`dl-shim.mjs`, `settings.json`) |
| `scripts/check-engine-drift.mjs` | flags divergence between this (canonical) engine and the example repo |

## Source of truth

This package's `engine/` is the **canonical** harness. The original `delivery-loop-harness` repo keeps a
vendored copy as a working example + self-test mother; `npm run drift` flags if the two diverge. After
changing anything under `engine/`, run `npm run selftest` (full loop against a sandbox, 29 checks).
