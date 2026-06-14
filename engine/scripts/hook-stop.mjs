#!/usr/bin/env node
// Stop hook: (1) backstop for the handoff-due flag, (2) idle signal for the
// interactive tmux supervisor.
//
// (1) When a 2nd (≥ threshold) compaction has happened, this blocks the very
// next stop ONCE so the handoff (docs/07_HANDOFF.md) gets
// written before the session winds down. As soon as HANDOFF is updated (mtime
// past the due timestamp) or `milestone.mjs handoff-done` is run, the flag
// clears and stops pass through.
//
// (2) Whenever the stop is ALLOWED (the turn genuinely ended), we write
// .claude/state/claude-idle so interactive-loop.sh can detect turn boundaries
// robustly (no TUI scraping). We do NOT signal idle when we block (the model is
// being told to keep working).
//
// Loop-safety: respects stop_hook_active and self-clears, so it can never trap
// the model in a continue loop.

import { readFileSync, writeFileSync, statSync } from "node:fs";
import path from "node:path";
import { readSession, writeSession, PROJECT_DIR, HANDOFF_REL } from "./milestone.mjs";

let stopHookActive = false;
let sessionId = null;
try {
  const p = JSON.parse(readFileSync(0, "utf8"));
  stopHookActive = p.stop_hook_active === true;
  sessionId = p.session_id || null;
} catch {
  /* ignore */
}

// "Claude went idle (turn ended)" — the interactive supervisor watches this file.
function signalIdle() {
  try {
    writeFileSync(
      path.join(PROJECT_DIR, ".claude", "state", "claude-idle"),
      JSON.stringify({ at: new Date().toISOString(), sessionId }) + "\n"
    );
  } catch {
    /* best effort */
  }
}

if (stopHookActive) {
  signalIdle();
  process.exit(0); // already continuing once — don't re-block
}

const s = readSession();
if (!s.handoffDue) {
  signalIdle();
  process.exit(0);
}

// Has HANDOFF been written since the flag was raised? If so, consider it done.
const handoffPath = path.join(PROJECT_DIR, HANDOFF_REL);
try {
  const mtime = statSync(handoffPath).mtimeMs;
  const dueAt = s.handoffDueAt ? Date.parse(s.handoffDueAt) : 0;
  if (mtime >= dueAt) {
    s.handoffDue = false;
    writeSession(s);
    signalIdle();
    process.exit(0);
  }
} catch {
  /* HANDOFF missing → still due */
}

const auto = process.env.AUTO_LOOP === "1";
const reason = [
  "⚠️ ミルストーン運用: 2回目以降の compaction に到達しています (handoff due)。停止する前に次を実施してください:",
  `1. ${HANDOFF_REL} を現状(git status/diff + .claude/state + テスト結果)から更新する。`,
  auto
    ? "2. 更新したらこのターンを終了してよい（外部スーパーバイザが新セッションを起動して継続します）。"
    : "2. ユーザーに『/clear してよいか』を確認・依頼する（hook は /clear を自動実行できません）。",
  "HANDOFF を更新すれば due は自動解除されます（または `node .claude/scripts/milestone.mjs handoff-done`）。",
].join("\n");

process.stdout.write(JSON.stringify({ decision: "block", reason }));
process.exit(0);
