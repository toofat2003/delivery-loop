# Plan — `<milestone-id>` (goal AC-XXX)

Goal: satisfy **AC-XXX** as written in `docs/01_ACCEPTANCE_CRITERIA.md` — its Outcome on its Surface, with its Falsifier absent.

> Preconditions (the harness already enforced these at `milestone start`):
> the probe for AC-XXX is registered, `validate-docs` passes, and the probe was
> **RED** on main. After `plan-ok` the spec (goal/AC/probes) is FROZEN — if this
> plan discovers the spec is wrong, run `milestone replan`, do not edit around it.

## Outcome to deliver (restate the AC)
- **Outcome**: …
- **Surface**: …
- **Falsifier this milestone must drive to absent**: …
- **Evidence (probe)**: `node .claude/scripts/milestone.mjs probe AC-XXX`

## Scope
- **In**: <the smallest set of changes that makes the probe pass on the real surface>
- **Out (must already be owned by 00_GOAL Non-Goals or another AC's Outcome — name it; circular punts are rejected)**: …

## Steps (small commits)
1. …
2. …
3. `milestone probe AC-XXX` green — the harness brings the Surface up itself via the probe's `serve` command.

## Verification
- Tests + typecheck green (`milestone commit` light check before each commit).
- `milestone probe AC-XXX` passes against the real Surface (Outcome present AND Falsifier absent) — red→green transition from `start`.
- Branch gate (whole branch vs main) OK; `milestone branch-ok` re-runs the AC probe live.

## Risks
- …
