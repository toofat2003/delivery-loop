# 07_HANDOFF — evidence-based state for the next session

> Updated before every context reset (token limit / compaction / fresh session).
> Write from `git status`/`git diff`, `.claude/state/`, and command output — never from memory.
> The next session reads this FIRST, then `milestone.mjs status`, then the active plan.

## Where the loop is

- Milestone / phase: <id> / <phase>  (from `node .claude/scripts/milestone.mjs status`)
- Branch: <branch>
- Backlog: <n>/<total> AC done; next: <AC-XXX>

## What is DONE (verified, with the command that proved it)

- <fact> — `<command>` → <observed output>

## What is IN FLIGHT (uncommitted / mid-step)

- <file/change> — <why it exists, what's left>

## Next action (one step, concrete)

<the single next command or edit the fresh session should perform>

## Blockers / gotchas discovered

- <anything that cost time this session and would cost it again>
