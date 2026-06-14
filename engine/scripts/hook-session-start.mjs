#!/usr/bin/env node
// SessionStart hook: keep the milestone loop alive across compaction / clear /
// new sessions by injecting the live loop state (and the right instructions)
// into the fresh context.
//
//   source=startup  → fresh `claude` launch: reset session counter, point at
//                     the protocol + show current milestone state.
//   source=resume   → --continue/--resume: keep the counter, show state.
//   source=clear    → after /clear: reset counter, inject the RESUME runbook
//                     (read docs+git, continue the active milestone).
//   source=compact  → after a compaction: if handoff is due, inject the
//                     handoff+/clear runbook; otherwise just re-assert state.
//
// Output: JSON with hookSpecificOutput.additionalContext (delivered to Claude
// as a system reminder).

import { readFileSync } from "node:fs";
import { readSession, writeSession, summary, AI_DOCS, HANDOFF_REL } from "./milestone.mjs";

let source = "startup";
let sessionId = null;
try {
  const p = JSON.parse(readFileSync(0, "utf8"));
  source = p.source || "startup";
  sessionId = p.session_id || null;
} catch {
  /* ignore */
}

const s = readSession();
if (sessionId) s.sessionId = sessionId;

// AUTO_LOOP=1 is exported by .claude/scripts/auto-loop.sh (headless supervisor).
// In that mode there is no human to run /clear — Claude just ends the turn and
// the supervisor relaunches a fresh session.
const auto = process.env.AUTO_LOOP === "1";

let context;

if (source === "clear" || source === "startup") {
  s.compactions = 0;
  s.handoffDue = false;
  s.handoffDueAt = null;
  s.lastSource = source;
  writeSession(s);

  if (source === "clear") {
    context = [
      "🔄 新セッション (source=clear)。会話履歴は無いものとして、docs と git を唯一の正本に再開します。運用は docs/PROTOCOL.md のミルストーンループに従ってください。",
      "",
      "実装の続きに入る前に必ず:",
      `1. 読む: ${AI_DOCS}/00_GOAL.md, ${AI_DOCS}/01_ACCEPTANCE_CRITERIA.md, ${AI_DOCS}/02_CONTEXT.md(あれば), ${AI_DOCS}/07_HANDOFF.md, アクティブな plan (docs/plans/<id>.md)`,
      "2. `git status` / `git diff` で未コミットツリーを確認（記憶より git が正）",
      "3. 下の ACTIVE MILESTONE STATE の phase の NEXT から再開",
      "",
      summary(),
    ].join("\n");
  } else {
    context = [
      "▶ セッション開始。このリポジトリは docs/PROTOCOL.md の『ミルストーンループ』で運用します（plan→PLAN GATE→実装(小コミット)→実サーフェスPROBE→BRANCH GATE→merge、全AC完了でGOAL GATE）。",
      `着手前に ${AI_DOCS}/00_GOAL.md・01_ACCEPTANCE_CRITERIA.md・02_CONTEXT.md(あれば)・07_HANDOFF.md を確認してください。`,
      "",
      summary(),
    ].join("\n");
  }
} else if (source === "resume") {
  s.lastSource = source;
  writeSession(s);
  context = [
    "▶ セッション再開 (source=resume)。docs/PROTOCOL.md のミルストーンループ継続中。",
    "",
    summary(),
  ].join("\n");
} else {
  // source === "compact"
  s.lastSource = "compact";
  if (s.compactions >= s.threshold) s.handoffDue = true; // idempotent re-assert
  writeSession(s);

  if (s.handoffDue) {
    const step2 = auto
      ? "2. handoff を書いたら、このターンを速やかに終了してください（新しい作業を始めない）。外部スーパーバイザ(auto-loop.sh)が fresh セッションを起動して続行します。"
      : "2. 区切りが良ければユーザーに『/clear してよいか』を確認・依頼（hook は /clear を自動実行できません）。";
    const tail = auto
      ? "ターン終了 → スーパーバイザが docs とコードを読み直して自動継続します。"
      : "/clear 後の新セッションは docs とコードを読み直して自動で続行します。";
    context = [
      `⚠️ compaction が ${s.compactions}/${s.threshold} に到達 (handoff due)。次を最優先で実行してください:`,
      `1. ${HANDOFF_REL} を現在の git 状態 + .claude/state + 検証結果から更新（記憶でなく証拠ベース）`,
      step2,
      "3. handoff を書いたら自動で due は解除されます（手動なら `node .claude/scripts/milestone.mjs handoff-done`）。",
      tail,
      "",
      summary(),
    ].join("\n");
  } else {
    const left = Math.max(0, s.threshold - s.compactions);
    context = [
      `(compaction後) ミルストーンループ継続中。あと ${left} 回の compaction で handoff→/clear を推奨。下の状態から作業を継続してください。`,
      "",
      summary(),
    ].join("\n");
  }
}

process.stdout.write(
  JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext: context,
    },
  })
);
process.exit(0);
