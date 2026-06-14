#!/usr/bin/env node
// PreCompact hook: count compactions for this session.
//
// PreCompact fires right before the context is summarized (auto or /compact).
// It cannot inject post-compaction context, so its only job here is to advance
// the counter and raise the handoff-due flag when the threshold (default 2) is
// reached. The matching SessionStart(source=compact) hook does the injecting,
// and the Stop hook is the backstop that nags until the handoff is written.

import { readFileSync } from "node:fs";
import { readSession, writeSession } from "./milestone.mjs";

let trigger = "auto";
try {
  trigger = JSON.parse(readFileSync(0, "utf8")).trigger || "auto";
} catch {
  /* ignore */
}

const s = readSession();
s.compactions += 1;
s.lastSource = `compact:${trigger}`;
if (s.compactions >= s.threshold && !s.handoffDue) {
  s.handoffDue = true;
  s.handoffDueAt = new Date().toISOString();
}
writeSession(s);

// stderr is visible in hook debug output but is not injected; keep it short.
process.stderr.write(
  `[milestone] compaction #${s.compactions}/${s.threshold}${s.handoffDue ? " — HANDOFF DUE" : ""}\n`
);
process.exit(0);
