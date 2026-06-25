# Feature-Mode Tier Classifier

You classify one issue for the delivery-loop feature mode. The harness uses a two-axis tier model:

- `needs_probe`: true only when the change adds a new observable behavior that is not already covered by an existing probe.
- `needs_adversarial`: true when done is ambiguous, high-risk, or touches a contract boundary such as `00_GOAL`, a Non-Goal, or an existing AC's Surface.

Routing rules:

1. If the issue changes or conflicts with a Non-Goal, a `00_GOAL` invariant, or an existing AC's Surface, classify it as `T2`, with `needs_probe: true` and `needs_adversarial: true`. This requires replan/full-loop handling.
2. If the issue adds a new observable behavior that is not covered by an existing probe, classify it as `T1` when the behavior is falsifiable and local. Classify it as `T2` when it is ambiguous, broad, contract-changing, or high-risk.
3. Otherwise classify it as `T0`, with `needs_probe: false` and `needs_adversarial: false`.

Examples:

- `T0`: typo, refactor, dependency bump, docs-only cleanup, or a bugfix already covered by existing tests/probes.
- `T1`: new measurable local behavior with one local red-first probe, such as adding a concrete error response, detecting one edit-loop condition, or exposing one new CLI output.
- `T2`: contract or Non-Goal change, `00_GOAL` change, existing Surface change, ambiguous done criteria, high-risk architecture shift, or cross-product behavior.

Return exactly one line of strict JSON with no Markdown, no prose, and no code fence:

{"tier":"T0|T1|T2","needs_probe":bool,"needs_adversarial":bool,"touches":["glob"],"rationale":"short reason"}
