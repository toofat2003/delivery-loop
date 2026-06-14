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
dl ls                       # dashboard: phase / milestone / AC progress / port for every product
dl status acme-clinic       # detail for one product
dl exec acme-clinic -- status   # run the engine (milestone loop) against a product
dl doctor                   # check node / git / tmux / gh / codex
```

Each product is its own git repo with a tiny footprint in `.claude/`: the engine lives **outside** the
product (shared) and is resolved per-product via `dl.lock.json -> enginePath` (the version pin). The
canonical `node .claude/scripts/milestone.mjs …` commands keep working through thin wrappers that
delegate to the shared engine.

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
| `engine/docs/`, `engine/templates/`, `engine/skills/` | protocol, authoring method, doc templates, the authoring skill |
| `scaffold/` | files written into a new product (`dl-shim.mjs`, `settings.json`) |

After changing anything under `engine/`, run `npm run selftest` (full loop against a sandbox, 29 checks).
