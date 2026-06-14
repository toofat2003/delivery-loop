# 01_ACCEPTANCE_CRITERIA

Completion conditions. The agent checks against these before and after every milestone.
**Each AC is written as Outcome / Surface / Falsifier / Evidence (see docs/PROTOCOL.md §2). No capability verbs.**
The `[ ]` / `[x]` checkboxes are the backlog of truth — but a box is ticked ONLY when its acceptance
probe passes against the real surface (the harness re-runs it at tick time).
Keep this file as immutable spec only. Do not add fact logs, progress notes, carve-outs, or "done" claims here.

## Acceptance Criteria

- [ ] **AC-001 (<short name>)**
  - **Outcome**: <what a user/the product observably does — no "can/supports/able to">
  - **Surface**: <real URL / deployed artifact / exact CLI output>
  - **Falsifier**: <what, if present, means NOT done — written first>
  - **Evidence**: `node .claude/scripts/milestone.mjs probe AC-001`  (probe registered in `.claude/acceptance-probes.json`)

- [ ] **AC-002 (<short name>)**
  - **Outcome**: …
  - **Surface**: …
  - **Falsifier**: …
  - **Evidence**: `… probe AC-002`

<!--
Rules:
- If you cannot name a Surface and a Falsifier, it is a capability, not an AC — rewrite it.
- Do not write "carve-out / belongs to AC-X / named follow-up" to drop scope. An obligation is in this
  AC's Outcome, or in 00_GOAL.md Non-Goals. Deferring to another AC is valid only if that AC's Outcome
  explicitly owns it (the gate rejects circular punts).
- Do not write "done" / "RAN LIVE & PASSED" as an adjective. "Done" is derived from the probe passing.
- Every AC must have an exactly matching entry in .claude/acceptance-probes.json.
- The registry must also include GOAL for the North Star scenario.
-->
