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
