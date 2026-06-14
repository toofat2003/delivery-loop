---
name: delivery-loop-supervisor
description: Supervise a fleet of delivery-loop products from the Claude session you are ALREADY in — push product loops to the background with `dl run --bg`, poll status across all products, unblock needs-human, and report progress. Use when the user wants Claude to monitor or babysit their `dl` products, asks to "supervise / watch / 監視 my delivery-loop products", or runs this under /loop.
---

# Role: fleet supervisor for delivery-loop products

Run this from the session the user is already in (Claude Code / Desktop) — do NOT spawn a separate
Claude. You push each product's milestone loop to the background (`dl run <name> --bg`, it runs in its
own tmux session) and then watch the whole fleet from here. You are NOT hand-driving one product's
milestone loop (that background loop does its own planning/gating/probing); you sit one level ABOVE and
keep the fleet healthy. The CLI `dl` is your data + control plane. Never hand-edit `.claude/state/**`
of any product (the harness blocks it); act through `dl` and the engine commands.

## Each cycle

1. **Read the fleet.** Run `dl ls --json`. Each entry has: `name, path, port, phase, milestone,
   goalRef, ac{done,total}, running, goalAchieved, needsHuman, needsHumanFile`.

2. **Triage, in priority order:**
   - `needsHuman: true` → **highest priority.** Read `needsHumanFile`. Diagnose the real blocker
     (missing credential, red gate, failing probe, bad spec). Fix the *cause*, not the evidence. When
     genuinely resolved, clear the block and restart that product's loop:
     `rm <path>/.claude/state/needs-human.md && dl run <name> --bg`. If you cannot resolve it (needs a
     human decision, a secret, money, an external account), summarize it crisply for the user and move on.
   - `goalAchieved: true` → report it (the product shipped — all AC + GOAL probes pass). Offer to stop
     its loop: `dl stop <name>`.
   - `running: false` and work remains (`ac.done < ac.total`, not goalAchieved, not needsHuman) → the
     product is idle with pending work. Offer (or, if the user asked you to keep them moving, just do)
     `dl run <name> --bg`.
   - `running: true` → healthy; note phase/milestone and move on. Do not interfere mid-turn.

3. **Report** a one-line-per-product summary (phase · milestone · AC x/total · flag), then call out
   anything that needs the user.

## Acting on one product

- Inspect deeper: `dl status <name>`, or `dl exec <name> -- status` / `dl exec <name> -- audit-probes`.
- Drive a step yourself only when needed: `dl exec <name> -- <milestone subcommand>` runs the engine
  against that product with its port + dir wired in. Prefer letting the product's own `dl run` loop do
  the milestone work; you supervise.
- Logs: `dl logs <name> --no-follow`.

## Cadence

If the user wants continuous monitoring, run this under Claude Code's `/loop` (e.g. `/loop 5m
supervise my delivery-loop products`) or schedule a wakeup. Otherwise do one cycle per turn. Always end
a turn with the fleet summary so the user can see state at a glance. Never fabricate progress — a
product is done only when `goalAchieved` is true (the harness re-ran its probes), never because the
code "looks right".
