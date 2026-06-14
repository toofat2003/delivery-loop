# 00_GOAL

> The product as ONE executable scenario a real user performs end-to-end — not a feature list.
> Notation: **Goal** = intended end state · **Fact** = verified in code/product · **Inference** = unverified.

## North Star (one scenario)

<!-- Write what a user does, start to finish, and what they end up with. It should
     read like something you could RUN and watch succeed. The GOAL probe in
     .claude/acceptance-probes.json must verify this scenario end to end. -->

A user <does X> → <system does Y> → <user observes Z>, and the result is <observable quality>.

## Goal Probe

<!-- These fields must exactly match the GOAL entry in .claude/acceptance-probes.json.
     Scope must state whether the product is deliberately pilot-only, or which
     second input/site/tenant/variant proves general behavior. -->

- **Outcome**: <observable end-to-end product state>
- **Surface**: <real URL / deployed artifact / CLI output>
- **Falsifier**: <what proves the North Star is not done>
- **Scope**: <pilot-only by explicit business decision OR generalized with "second workspace: named-variant">
- **Evidence**: `node .claude/scripts/milestone.mjs probe GOAL`

## Why this is the goal / what makes it hard

<!-- The differentiators. The thing that, if you skipped it, would make this "just another <category>". -->

## Non-Goals (explicit — never counted as done, never punted between ACs)

- <thing people might assume is included but isn't>
- <out-of-scope integration / surface / platform>

## Stages → Acceptance Criteria

<!-- Map the scenario into stages; each stage's observable outcome becomes one or
     more ACs in 01_ACCEPTANCE_CRITERIA.md, each with Outcome/Surface/Falsifier/Evidence. -->

- Stage 1: … → AC-001
- Stage 2: … → AC-002
