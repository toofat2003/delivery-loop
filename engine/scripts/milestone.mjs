#!/usr/bin/env node
// Milestone-loop state machine — the delivery-loop harness.
//
// Tracks, per active milestone, which phase of the loop we are in so the loop
// survives compaction / clear / new sessions and so hard gates (commit + the
// merge-to-main) can be enforced. Two JSON files under .claude/state/
// (gitignored runtime state):
//   - milestone.json : the current milestone + branch + phase + review verdicts
//   - session.json   : per-session compaction counter + handoff-due flag
//
// The loop no longer ends at "commit". One milestone now runs on its OWN branch:
//   plan → PLAN GATE → implement (SMALL commits, each behind a light check) →
//   BRANCH GATE (full adversarial review of the whole branch vs main) →
//   merge to main (gh PR, squash) → cut the next milestone's branch.
// When every acceptance criterion in 01_ACCEPTANCE_CRITERIA.md is checked, a
// FINAL GOAL GATE runs; passing it notifies the user and stops the loop.
//
// This file is BOTH a CLI (node milestone.mjs <cmd> ...) and a module that the
// hook scripts import for readState/writeState/summary/gitGate helpers.

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const PROJECT_DIR =
  process.env.CLAUDE_PROJECT_DIR || path.resolve(__dirname, "..", "..");
const STATE_DIR = path.join(PROJECT_DIR, ".claude", "state");
const MILESTONE_FILE = path.join(STATE_DIR, "milestone.json");
const SESSION_FILE = path.join(STATE_DIR, "session.json");
const PRECOMMIT_FILE = path.join(STATE_DIR, "precommit-ok.json"); // light-check marker
const REVIEW_PROOF_FILE = path.join(STATE_DIR, "codex-review-proof.json"); // minted by codex-review.sh on approve
const SERVED_PROOF_FILE = path.join(STATE_DIR, "served-proof.json"); // per-AC live/served-surface attestation required before an AC box may be ticked
const VISUAL_VERIFY_PROOF_FILE = path.join(STATE_DIR, "visual-verify-proof.json"); // minted by visual-verify.sh
const VISUAL_VERIFY_SCRIPT = path.join(__dirname, "visual-verify.sh");
const GOAL_ACHIEVED_FILE = path.join(STATE_DIR, "GOAL_ACHIEVED.md");
const AUTO_LOOP_DONE_FILE = path.join(STATE_DIR, "auto-loop.done"); // touch → supervisor stops
const NEEDS_HUMAN_FILE = path.join(STATE_DIR, "needs-human.md"); // written when the loop is stuck → supervisor pauses + notifies
// These sibling scripts ship WITH the engine — resolve them next to this file
// (__dirname), not under the product. In the vendored layout both are the same
// directory; in the shared-engine layout the engine lives outside the product
// while CLAUDE_PROJECT_DIR still points at the product's data.
const ACCEPTANCE_PROBE = path.join(__dirname, "acceptance-probe.mjs");
const DOC_VALIDATOR = path.join(__dirname, "validate-harness-docs.mjs");

// Where the goal + acceptance docs live (00_GOAL.md, 01_ACCEPTANCE_CRITERIA.md,
// 02_CONTEXT.md, 07_HANDOFF.md, plans/). Override with MILESTONE_AI_DOCS for a
// different layout.
export const AI_DOCS = process.env.MILESTONE_AI_DOCS || "docs";
export const PLANS_DIR = process.env.MILESTONE_PLANS_DIR || "docs/plans";
export const HANDOFF_REL = `${AI_DOCS}/07_HANDOFF.md`;
export const ACCEPTANCE_REL = `${AI_DOCS}/01_ACCEPTANCE_CRITERIA.md`;
const PROBES_REL = process.env.MILESTONE_PROBES_FILE
  ? path.relative(PROJECT_DIR, path.resolve(process.env.MILESTONE_PROBES_FILE))
  : ".claude/acceptance-probes.json";

// Branch naming + integration target.
const BRANCH_PREFIX = process.env.MILESTONE_BRANCH_PREFIX || "feat/";
const MAIN_BRANCH = process.env.MILESTONE_MAIN_BRANCH || "main";
const LIGHT_CHECK = process.env.MILESTONE_LIGHT_CHECK || "";
// How a finished branch lands on main: "pr" (push + gh PR + squash-merge),
// "local" (git merge --squash, no remote needed), or "auto" (pr when an origin
// remote exists and gh is available, local otherwise).
const MERGE_MODE = process.env.MILESTONE_MERGE_MODE || "auto";
// After this many consecutive failed gate/probe attempts on one milestone the
// harness writes .claude/state/needs-human.md so the supervisor stops burning
// turns and a human gets pulled in (the super-cms loop spun for hours instead).
const STUCK_LIMIT = Number(process.env.MILESTONE_STUCK_LIMIT || 10);

export const COMPACTION_THRESHOLD = Number(
  process.env.MILESTONE_COMPACTION_THRESHOLD || 2
);

// Phases of the loop, in order.
export const PHASES = [
  "idle",
  "planning",
  "plan_review",
  "plan_approved",
  "implementing",
  "branch_review",
  "branch_approved",
  "merging",
  "merged",
  "goal_review",
  "goal_approved",
  "done",
];

// While the tree is being planned, reviewed, approved for merge, or merging, no
// commit of milestone work may land. Small commits ARE allowed only before the
// branch gate (each behind the light precommit-ok check — see gitGate).
const COMMIT_FROZEN_PHASES = new Set(["planning", "plan_review", "branch_review", "branch_approved", "merging"]);
const COMMIT_LIGHT_CHECK_PHASES = new Set(["plan_approved", "implementing"]);

// A merge to main is only allowed once the whole branch has passed the
// branch-end adversarial review (phase ∈ these). This is the hard gate that
// protects main from unreviewed, auto-merged work.
const MERGE_ALLOWED_PHASES = new Set(["branch_approved", "merging"]);

const now = () => new Date().toISOString();

function ensureDir() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
}

function readJson(file, fallback) {
  try {
    return { ...fallback, ...JSON.parse(fs.readFileSync(file, "utf8")) };
  } catch {
    return { ...fallback };
  }
}

function writeJson(file, obj) {
  ensureDir();
  obj.updatedAt = now();
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n");
  fs.renameSync(tmp, file);
  return obj;
}

// Run a command and return stdout (trimmed). Throws on non-zero exit. Used only
// by the git/gh-touching commands; pure state commands never call this.
function sh(cmd, args, opts = {}) {
  return execFileSync(cmd, args, {
    cwd: PROJECT_DIR,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...opts,
  }).trim();
}

const MILESTONE_DEFAULT = {
  milestone: null,
  title: null,
  goalRef: null,
  planPath: null,
  branch: null,
  phase: "idle",
  planReview: { rounds: 0, verdict: "pending", note: null, at: null },
  branchReview: { rounds: 0, verdict: "pending", note: null, at: null },
  goalReview: { rounds: 0, verdict: "pending", note: null, at: null },
  prUrl: null,
  // Red-first evidence: the AC probe FAILED on main before this milestone began
  // (proves the probe can fail — a vacuous probe is caught before work starts).
  probeRedAt: null,
  // Spec freeze: sha1 of the goal/AC/probe spec at plan approval. While set,
  // commits/gates verify the spec is byte-identical (checkbox ticks excluded) —
  // the implementer cannot quietly weaken needles or rewrite probe scripts.
  specHashes: null,
  // Consecutive failed gate/probe attempts; reaching MILESTONE_STUCK_LIMIT
  // writes needs-human.md and the supervisor stops instead of spinning.
  stuck: 0,
  updatedAt: null,
};

const SESSION_DEFAULT = {
  sessionId: null,
  compactions: 0,
  threshold: COMPACTION_THRESHOLD,
  handoffDue: false,
  handoffDueAt: null,
  lastSource: null,
  updatedAt: null,
};

export const readMilestone = () => readJson(MILESTONE_FILE, MILESTONE_DEFAULT);
export const writeMilestone = (m) => writeJson(MILESTONE_FILE, m);
export const readSession = () => readJson(SESSION_FILE, SESSION_DEFAULT);
export const writeSession = (s) => writeJson(SESSION_FILE, s);

// --------------------------- light-check marker ---------------------------
// The marker records the working-tree state that PASSED the pre-commit light
// check (tests + typecheck + focused Codex). A small commit during
// `implementing` is only allowed when the current working tree still matches it.

function currentTreeHash() {
  // Hash of the tracked diff + porcelain status (covers staged+unstaged tracked
  // changes and the presence of untracked files). Not cryptographic proof, just
  // "the light check was run against THIS state".
  const diff = sh("git", ["diff", "HEAD", "--binary"]);
  const status = sh("git", ["status", "--porcelain=v1", "-uall"]);
  return crypto.createHash("sha1").update(`${diff}\0${status}`).digest("hex");
}

function readPrecommit() {
  try {
    return JSON.parse(fs.readFileSync(PRECOMMIT_FILE, "utf8"));
  } catch {
    return null;
  }
}

function writePrecommit() {
  ensureDir();
  let head = null;
  try {
    head = sh("git", ["rev-parse", "HEAD"]);
  } catch {
    /* no HEAD yet */
  }
  const marker = { head, treeHash: currentTreeHash(), at: now() };
  fs.writeFileSync(PRECOMMIT_FILE, JSON.stringify(marker, null, 2) + "\n");
  return marker;
}

function clearPrecommit() {
  try {
    fs.unlinkSync(PRECOMMIT_FILE);
  } catch {
    /* already gone */
  }
}

function readReviewProof() {
  try {
    return JSON.parse(fs.readFileSync(REVIEW_PROOF_FILE, "utf8"));
  } catch {
    return null;
  }
}

function clearReviewProof() {
  try {
    fs.unlinkSync(REVIEW_PROOF_FILE);
  } catch {
    /* already gone */
  }
}

// ── Visual-verify proof helpers ──────────────────────────────────────
function readVisualVerifyProof() {
  try {
    return JSON.parse(fs.readFileSync(VISUAL_VERIFY_PROOF_FILE, "utf8"));
  } catch {
    return null;
  }
}

function clearVisualVerifyProof() {
  try {
    fs.unlinkSync(VISUAL_VERIFY_PROOF_FILE);
  } catch {
    /* already gone */
  }
}

function acHasVisualVerify(goalRef) {
  try {
    const probesFile = path.join(PROJECT_DIR, PROBES_REL);
    const reg = JSON.parse(fs.readFileSync(probesFile, "utf8"));
    const spec = reg[goalRef] || reg[goalRef.toUpperCase()];
    return !!(spec && spec.visualVerify);
  } catch {
    return false;
  }
}

function requireVisualVerifyProof(ac, context) {
  if (!acHasVisualVerify(ac)) return;
  if (humanRecoveryAllowed("MILESTONE_ALLOW_NO_VISUAL_VERIFY")) {
    console.log(`${context}: MILESTONE_ALLOW_NO_VISUAL_VERIFY=1 permits skipping visual verification.`);
    return;
  }
  const proof = readVisualVerifyProof();
  if (!proof) {
    throw new Error(
      `${context} blocked: no visual-verify proof on record for ${ac}. Run: engine/scripts/visual-verify.sh ${ac}`
    );
  }
  if (proof.ac !== ac && proof.ac !== ac.toUpperCase()) {
    throw new Error(`${context} blocked: visual-verify proof is for ${proof.ac}, need ${ac}.`);
  }
  if (proof.verdict !== "pass") {
    throw new Error(`${context} blocked: visual-verify verdict is "${proof.verdict || "unknown"}", need "pass". The QA agent found the journey does not complete successfully.`);
  }
  if ((proof.rc ?? 1) !== 0) {
    throw new Error(`${context} blocked: visual-verify exited ${proof.rc}.`);
  }
}

function currentHead() {
  return sh("git", ["rev-parse", "HEAD"]);
}

function requireReviewProof(kind, context) {
  if (humanRecoveryAllowed("MILESTONE_ALLOW_NO_REVIEW_PROOF")) {
    console.log(`${context}: MILESTONE_ALLOW_NO_REVIEW_PROOF=1 permits skipping the Codex review proof.`);
    return;
  }
  const proof = readReviewProof();
  if (!proof) {
    throw new Error(
      `${context} blocked: no Codex review proof on record. Run codex-review.sh in the foreground until it returns verdict=approve.`
    );
  }
  if (proof.kind !== kind) {
    throw new Error(`${context} blocked: last Codex review proof is kind=${proof.kind || "(none)"}, need kind=${kind}.`);
  }
  if (proof.verdict !== "approve") {
    throw new Error(`${context} blocked: last Codex review verdict is ${proof.verdict || "(unknown)"}, need approve.`);
  }
  if ((proof.rc ?? 1) !== 0) {
    throw new Error(`${context} blocked: last Codex review command exited ${proof.rc}.`);
  }
  let curTree;
  let curHead;
  try {
    curTree = currentTreeHash();
    curHead = currentHead();
  } catch (e) {
    throw new Error(`${context} blocked: cannot verify current git snapshot for review proof: ${e.message}`);
  }
  if (proof.treeHash !== curTree) {
    throw new Error(`${context} blocked: working tree changed since the approving Codex review. Re-run the review.`);
  }
  if ((kind === "branch" || kind === "goal") && proof.head !== curHead) {
    throw new Error(`${context} blocked: HEAD changed since the approving Codex review. Re-run the review.`);
  }
}

function humanRecoveryAllowed(envName) {
  return process.env[envName] === "1" && process.stdin.isTTY === true;
}

// --------------------------- spec freeze ---------------------------
// The spec = the three files the loop treats as truth. At plan approval their
// content is hashed into milestone.json; until merge, every commit/gate verifies
// they are unchanged (AC checkbox ticks are normalized out — ticking is the
// harness's job, not a spec change). This closes the "weaken the needle
// mid-branch" shortcut: changing the goal, an AC, a probe needle, a serve
// command, or a scriptPassRegex during implementation invalidates the freeze
// and the only way forward is `milestone replan` → doc gate → plan gate again.
const SPEC_RELS = () => [
  `${AI_DOCS}/00_GOAL.md`,
  ACCEPTANCE_REL,
  PROBES_REL,
];

function specSnapshot() {
  const out = {};
  for (const rel of SPEC_RELS()) {
    let text = "";
    try {
      text = fs.readFileSync(path.join(PROJECT_DIR, rel), "utf8");
    } catch {
      /* missing file hashes as empty */
    }
    if (rel === ACCEPTANCE_REL) text = text.replace(/^- \[[xX]\]/gm, "- [ ]");
    out[rel] = crypto.createHash("sha1").update(text).digest("hex");
  }
  return out;
}

function requireSpecFrozen(context) {
  const m = readMilestone();
  if (!m.specHashes) return; // freeze begins at plan-ok
  const cur = specSnapshot();
  const changed = Object.keys(m.specHashes).filter((rel) => m.specHashes[rel] !== cur[rel]);
  if (changed.length) {
    throw new Error(
      `${context} blocked: the SPEC changed after plan approval: ${changed.join(", ")}.\n` +
        `The goal/AC/probe spec is frozen while a plan is approved — weakening a probe or rewording an AC mid-branch is exactly the failure this harness exists to stop.\n` +
        `If the spec is genuinely wrong, run \`node .claude/scripts/milestone.mjs replan\` (back to planning), fix the docs, re-run validate-docs, and take the plan through the PLAN GATE again.\n` +
        `If the change was accidental, restore the files to their approved content.`
    );
  }
}

// --------------------------- stuck counter ---------------------------
// Convergence guard: the loop must either advance or escalate. Every failed
// gate/probe attempt bumps the counter; every real phase advance resets it.
// At STUCK_LIMIT the harness writes needs-human.md — interactive-loop.sh sees
// it, notifies, and exits instead of burning turns forever.
function bumpStuck(reason) {
  const m = readMilestone();
  m.stuck = (m.stuck || 0) + 1;
  writeMilestone(m);
  if (m.stuck >= STUCK_LIMIT) {
    ensureDir();
    const body = [
      "# ⚠️ NEEDS HUMAN — the delivery loop is stuck",
      "",
      `At: ${now()}`,
      `Milestone: ${m.milestone || "(none)"}  phase: ${m.phase}  goalRef: ${m.goalRef || "-"}`,
      `Consecutive failed attempts: ${m.stuck} (limit ${STUCK_LIMIT})`,
      `Last failure: ${reason}`,
      "",
      "The autonomous loop has been asked to stop so a human can unblock it.",
      "Typical causes: the Surface cannot be brought up (missing credentials/env),",
      "the review engine is unavailable, or an AC is genuinely unachievable as written.",
      "",
      "To resume: fix the blocker, then `rm .claude/state/needs-human.md` and restart the loop.",
    ].join("\n");
    fs.writeFileSync(NEEDS_HUMAN_FILE, body + "\n");
    console.error(`\n⚠️ stuck ${m.stuck}/${STUCK_LIMIT} — wrote ${NEEDS_HUMAN_FILE}; the supervisor will stop.\n`);
  } else {
    console.error(`(stuck ${m.stuck}/${STUCK_LIMIT}: ${reason})`);
  }
}

function resetStuck() {
  const m = readMilestone();
  if (m.stuck) {
    m.stuck = 0;
    writeMilestone(m);
  }
  try {
    fs.unlinkSync(NEEDS_HUMAN_FILE);
  } catch {
    /* not present */
  }
}

// --------------------------- the git gate ---------------------------
// action = "commit"     → may this `git commit` land right now?
// action = "merge_main" → may this branch be merged/pushed into main right now?
// Returns { allow, reason }.
export function gitGate(action = "commit") {
  const m = readMilestone();
  const phase = m.phase;

  if (action === "merge_main") {
    if (MERGE_ALLOWED_PHASES.has(phase)) {
      // Keep this gate CHEAP: it runs inside a PreToolUse hook with a hard
      // timeout, and a timed-out hook fails OPEN. The live AC probe re-run
      // happens in the sanctioned paths (`branch-ok`, `milestone merge`,
      // tick) — here we verify the recorded facts that those paths minted:
      // approving branch review proof bound to this exact tree/HEAD, and an
      // unchanged frozen spec.
      try {
        requireSpecFrozen("merge-main gate");
        requireReviewProof("branch", "merge-main gate");
      } catch (e) {
        return { allow: false, reason: `${e.message}\n` };
      }
      return { allow: true, reason: `phase=${phase} (merge gate open; spec frozen + branch proof bound to this snapshot)` };
    }
    return {
      allow: false,
      reason:
        `Merge to ${MAIN_BRANCH} blocked by the milestone gate.\n` +
        `Active milestone "${m.milestone}" is in phase "${phase}" — the branch has NOT passed the ` +
        `branch-end Codex adversarial-review yet (need phase "branch_approved").\n` +
        `Per docs/PROTOCOL.md, main only receives a branch after the whole-branch review returns OK.\n` +
        `Do: run the branch review until OK — /milestone branch-review — then /milestone merge.\n`,
    };
  }

  // action === "commit"
  if (COMMIT_FROZEN_PHASES.has(phase)) {
    const detail =
      phase === "branch_review"
        ? `The branch is frozen while its whole-branch adversarial-review runs. Fixes must return to implementing through branch-changes.\n`
        : phase === "branch_approved" || phase === "merging"
          ? `The branch has already passed review or is merging. New commits would invalidate the review proof; run branch-changes to reopen implementation.\n`
          : `The plan is not approved yet — no milestone code is committed before phase "plan_approved".\n`;
    return {
      allow: false,
      reason:
        `Commit blocked by the milestone gate (phase "${phase}").\n` +
        detail,
    };
  }
  if (COMMIT_LIGHT_CHECK_PHASES.has(phase)) {
    try {
      requireSpecFrozen("commit gate");
    } catch (e) {
      return { allow: false, reason: `${e.message}\n` };
    }
    const marker = readPrecommit();
    if (!marker) {
      return {
        allow: false,
        reason:
          `Commit blocked: no pre-commit light check on record.\n` +
          `Before each small commit run the light check (validate-docs + MILESTONE_LIGHT_CHECK): /milestone commit\n` +
          `It writes .claude/state/precommit-ok.json; then the commit is allowed.\n`,
      };
    }
    let cur;
    try {
      cur = currentTreeHash();
    } catch (e) {
      return {
        allow: false,
        reason:
          `Commit blocked: tree hash unavailable, so the light-check marker cannot be verified.\n` +
          `Reason: ${e.message}\n` +
          `Fix git/env state and re-run /milestone commit.\n`,
      };
    }
    if (marker.treeHash !== cur) {
      return {
        allow: false,
        reason:
          `Commit blocked: the working tree changed since the last light check.\n` +
          `Re-run /milestone commit (validate-docs + MILESTONE_LIGHT_CHECK) so the check covers exactly what you are about to commit.\n`,
      };
    }
    return { allow: true, reason: "precommit-ok marker matches working tree" };
  }
  return { allow: true, reason: `phase=${phase} (commit gate open)` };
}

// Back-compat alias (older imports). Prefer gitGate("commit").
export const commitGate = () => gitGate("commit");

// --------------------------- backlog (from 01_AC) ---------------------------
// The ordered milestone backlog is NOT a separate file — it is the acceptance
// criteria list in 01_ACCEPTANCE_CRITERIA.md (document/stage order). A milestone
// satisfies an AC; when it merges, tick-ac checks that AC's box. When every AC
// is checked, the milestones are exhausted → the final goal gate runs.
const AC_LINE = /^- \[([ xX])\]\s+\*\*(AC-\d+)\b/;

function acNum(id) {
  const m = /AC-0*(\d+)/i.exec(id || "");
  return m ? Number(m[1]) : null;
}

// AC numbers that ALREADY have merged/landed work (their id appears in a commit
// subject on the current history, which on a feature branch = main + this branch).
// An unticked AC in this set is a "partial": it has been worked but never closed.
// Used to enforce CLOSING-FIRST so the "named follow-up" escape hatch can't keep
// minting new partials (perf-baseline 2026-06-08 finding: 36 slices → 2 [x]).
function workedAcNums() {
  let subjects = "";
  try {
    subjects = sh("git", ["log", "--format=%s", "-n", "500"]);
  } catch {
    return new Set();
  }
  const nums = new Set();
  // Only subjects that START with a milestone-ish id ("ac-002-design: …",
  // "AC-002: implement …") count as worked. A mere mention elsewhere in a
  // subject ("docs: AC-007/013 wording updated") used to mark untouched ACs
  // as partials and derail CLOSING-FIRST ordering.
  for (const line of subjects.split("\n")) {
    const m = /^ac-0*(\d+)\b/i.exec(line.trim());
    if (m) nums.add(Number(m[1]));
  }
  return nums;
}

export function readBacklog() {
  const file = path.join(PROJECT_DIR, ACCEPTANCE_REL);
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return { items: [], next: null, allDone: false, error: `cannot read ${ACCEPTANCE_REL}` };
  }
  const items = [];
  for (const line of text.split("\n")) {
    const mm = AC_LINE.exec(line);
    if (mm) {
      const done = mm[1].toLowerCase() === "x";
      // Title = text after the bold id chunk, trimmed of markdown noise.
      const title = line.replace(AC_LINE, "").replace(/^\**:?\s*/, "").trim();
      items.push({ id: mm[2], done, title });
    }
  }
  // CLOSING-FIRST: an unticked AC that already has merged work (a "partial")
  // must be closed before any untouched AC is opened. So `next` prefers the
  // first partial; only when none remain does it fall through to the first
  // untouched AC (document order within each group).
  const worked = workedAcNums();
  const open = items.filter((it) => !it.done);
  const partials = open.filter((it) => worked.has(acNum(it.id)));
  const untouched = open.filter((it) => !worked.has(acNum(it.id)));
  const next = partials[0] || untouched[0] || null;
  const allDone = items.length > 0 && items.every((it) => it.done);
  return { items, next, partials, untouched, allDone };
}

function tickAc(id) {
  const file = path.join(PROJECT_DIR, ACCEPTANCE_REL);
  const text = fs.readFileSync(file, "utf8");
  const lines = text.split("\n");
  let changed = false;
  for (let i = 0; i < lines.length; i++) {
    const mm = AC_LINE.exec(lines[i]);
    if (mm && mm[2] === id && mm[1] === " ") {
      lines[i] = lines[i].replace(/^- \[ \]/, "- [x]");
      changed = true;
      break;
    }
  }
  if (changed) fs.writeFileSync(file, lines.join("\n"));
  return changed;
}

function untickAc(id) {
  const file = path.join(PROJECT_DIR, ACCEPTANCE_REL);
  const text = fs.readFileSync(file, "utf8");
  const lines = text.split("\n");
  let changed = false;
  for (let i = 0; i < lines.length; i++) {
    const mm = AC_LINE.exec(lines[i]);
    if (mm && mm[2] === id && mm[1].toLowerCase() === "x") {
      lines[i] = lines[i].replace(/^- \[[xX]\]/, "- [ ]");
      changed = true;
      break;
    }
  }
  if (changed) fs.writeFileSync(file, lines.join("\n"));
  return changed;
}

// Ticking/reopening a checkbox is the HARNESS's edit, so the harness commits it
// (only that file). Leaving it uncommitted wedged the loop: the next `start`
// refuses to cut a branch from a dirty tree. Best-effort — a failure to commit
// is reported but never blocks the tick itself.
function commitBacklogChange(message) {
  try {
    sh("git", ["add", "--", ACCEPTANCE_REL]);
    const staged = sh("git", ["diff", "--cached", "--name-only", "--", ACCEPTANCE_REL]);
    if (!staged.trim()) return false;
    sh("git", ["commit", "-m", message, "--", ACCEPTANCE_REL]);
    return true;
  } catch (e) {
    console.error(`(backlog checkbox changed but could not be committed: ${e.message.split("\n")[0]})`);
    return false;
  }
}

function runDocValidation({ stdio = "inherit" } = {}) {
  const res = spawnSync("node", [DOC_VALIDATOR], { cwd: PROJECT_DIR, stdio });
  return { ok: (res.status ?? 1) === 0, status: res.status ?? 1 };
}

function requireDocValidation(context) {
  const r = runDocValidation();
  if (!r.ok) {
    throw new Error(
      `${context} blocked: goal/AC/probe docs are invalid. Fix docs/00_GOAL.md, docs/01_ACCEPTANCE_CRITERIA.md, and .claude/acceptance-probes.json first.`
    );
  }
}

function runAcceptanceProbe(target, { record = true } = {}) {
  const args = [ACCEPTANCE_PROBE, target, ...(record ? [] : ["--no-record"])];
  const res = spawnSync("node", args, { cwd: PROJECT_DIR, stdio: "inherit" });
  return { ok: (res.status ?? 1) === 0, status: res.status ?? 1 };
}

function envWithConfiguredFile() {
  const env = { ...process.env };
  // HARNESS_ENV_FILE is the canonical name; SUPER_CMS_ENV_FILE is accepted for
  // back-compat with the project this harness was extracted from.
  const envFile = env.HARNESS_ENV_FILE || env.SUPER_CMS_ENV_FILE;
  if (!envFile) return env;
  const resolved = path.isAbsolute(envFile) ? envFile : path.join(PROJECT_DIR, envFile);
  let text = "";
  try {
    text = fs.readFileSync(resolved, "utf8");
  } catch (e) {
    throw new Error(`HARNESS_ENV_FILE is set but cannot be read: ${resolved}: ${e.message}`);
  }
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) continue;
    const idx = trimmed.indexOf("=");
    const key = trimmed.slice(0, idx).trim();
    let value = trimmed.slice(idx + 1).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    env[key] = value;
  }
  return env;
}

// --------- served-proof: an AC box may NOT be ticked until the LIVE product
// surface was verified (not a selftest / temp-project / fixture page). This is
// the mechanical backstop for the AC-008 "hollow close" failure mode: a
// capability proven in an isolated selftest got the box ticked while the actual
// served product still shipped the old behaviour. The attestation is bound to
// the CURRENT milestone id, so a proof from an earlier milestone (or after a
// `reset`/new `start`) is stale and does not satisfy a later AC.
function readServedProofs() {
  return readJson(SERVED_PROOF_FILE, {});
}
function recordServedProof(ac, evidence, kind = "manual") {
  const m = readMilestone();
  const all = readServedProofs();
  all[ac] = { ac, milestone: m.milestone || null, kind, evidence: evidence || "", at: now() };
  writeJson(SERVED_PROOF_FILE, all);
  return all[ac];
}
// True iff this AC has a registered acceptance probe (.claude/acceptance-probes.json).
// Such ACs may only be ticked with a machine-backed (kind=probe) served-proof —
// a hand-typed manual attestation is NOT enough. This closes the "implementer
// writes its own pass" gap: the harness must have hit the real surface itself
// via `acceptance-probe.mjs`, which asserts the AC's outcome present AND its
// falsifier (old behaviour) absent.
function hasRegisteredProbe(ac) {
  try {
    const reg = JSON.parse(fs.readFileSync(path.join(PROJECT_DIR, PROBES_REL), "utf8"));
    return Object.prototype.hasOwnProperty.call(reg, ac);
  } catch {
    return false;
  }
}
// Returns the attestation iff it exists AND was recorded under the active
// milestone (so it actually attests THIS branch's work, not a prior one).
function servedProofFor(ac) {
  const m = readMilestone();
  const all = readServedProofs();
  const p = all[ac];
  if (!p || typeof p !== "object") return null;
  if (m.milestone && p.milestone && p.milestone === m.milestone) return p;
  return null;
}
function servedProofBlockMessage(id, reason) {
  const why =
    reason === "needs-probe"
      ? `   ${id} has a registered acceptance probe, so a hand-typed attestation is NOT enough.\n` +
        `   The harness must verify the REAL surface itself:\n` +
        `     node .claude/scripts/acceptance-probe.mjs ${id}\n` +
        `   (it asserts the outcome is present AND the falsifier/old-behaviour is gone, then records a kind=probe proof)`
      : `   Every AC must have a machine-run acceptance probe in .claude/acceptance-probes.json.\n` +
        `   Backend/CLI-only ACs still use a script probe; manual served-proof is only an audit note and never ticks.\n` +
        `   Add the probe, then run:\n` +
        `     node .claude/scripts/acceptance-probe.mjs ${id}`;
  return `⛔ ${id} was NOT ticked: served-proof requirement unmet.\n${why}\n   then: node .claude/scripts/milestone.mjs tick-ac ${id}`;
}
// Tick only when the AC is demonstrably satisfied. For a probe-registered AC the
// guard RE-RUNS the acceptance probe against the real surface AT TICK TIME — it
// does NOT trust the stored served-proof JSON (which a caller could forge by
// editing state). A forged proof is therefore useless: the live probe must pass
// now. Probe-unregistered ACs cannot be ticked. Returns { ticked, blocked, reason }.
function tickAcGuarded(id) {
  requireDocValidation(`tick ${id}`);
  if (hasRegisteredProbe(id)) {
    const probe = runAcceptanceProbe(id, { record: false });
    if (!probe.ok) {
      return {
        ticked: false,
        blocked: true,
        reason:
          `⛔ ${id} was NOT ticked: the live acceptance probe did not pass AT TICK TIME (exit ${probe.status}).\n` +
          `   The real served surface must satisfy the AC right now (outcome present AND falsifier/old-behaviour absent).\n` +
          `   A stored served-proof is not trusted here — fix the product and/or bring the surface up, then re-run:\n` +
          `     node .claude/scripts/acceptance-probe.mjs ${id}  &&  node .claude/scripts/milestone.mjs tick-ac ${id}`,
      };
    }
    const ticked = tickAc(id);
    if (ticked) commitBacklogChange(`harness: tick ${id} (live probe passed)`);
    return { ticked, blocked: false };
  }
  return { ticked: false, blocked: true, reason: servedProofBlockMessage(id, "no-proof") };
}

function runAllCheckedAcProbes({ reopenOnFail = false } = {}) {
  requireDocValidation("all-AC probe audit");
  const b = readBacklog();
  const failures = [];
  let reopened = 0;
  for (const it of b.items.filter((x) => x.done)) {
    if (!hasRegisteredProbe(it.id)) {
      failures.push(`${it.id}: no registered probe`);
      if (reopenOnFail && untickAc(it.id)) reopened++;
      continue;
    }
    const r = runAcceptanceProbe(it.id, { record: false });
    if (!r.ok) {
      failures.push(`${it.id}: probe exit ${r.status}`);
      if (reopenOnFail && untickAc(it.id)) reopened++;
    }
  }
  if (reopened) commitBacklogChange(`harness: reopen ${reopened} AC(s) whose live probes failed\n\n${failures.join("\n")}`);
  return { ok: failures.length === 0, failures };
}

function requireGoalReadyAndProven() {
  requireDocValidation("final goal gate");
  const b = readBacklog();
  if (!b.allDone) {
    throw new Error(
      `final goal gate blocked: not all ACs are [x] (${b.items.filter((it) => it.done).length}/${b.items.length}).`
    );
  }
  const acAudit = runAllCheckedAcProbes({ reopenOnFail: true });
  if (!acAudit.ok) {
    throw new Error(
      `final goal gate blocked: one or more checked AC probes failed and were reopened:\n${acAudit.failures.join("\n")}`
    );
  }
  if (!hasRegisteredProbe("GOAL")) {
    throw new Error("final goal gate blocked: .claude/acceptance-probes.json must contain a GOAL probe.");
  }
  const goal = runAcceptanceProbe("GOAL", { record: false });
  if (!goal.ok) {
    throw new Error(`final goal gate blocked: GOAL North Star probe failed (exit ${goal.status}).`);
  }
}

function requireActiveGoalProbe(context) {
  const m = readMilestone();
  if (!m.goalRef || !/^AC-\d+$/.test(m.goalRef)) return;
  requireDocValidation(context);
  if (!hasRegisteredProbe(m.goalRef)) {
    throw new Error(`${context} blocked: ${m.goalRef} has no registered acceptance probe.`);
  }
  const r = runAcceptanceProbe(m.goalRef, { record: true });
  if (!r.ok) {
    throw new Error(`${context} blocked: ${m.goalRef} live acceptance probe failed (exit ${r.status}).`);
  }
}

function runLightCheck() {
  requireDocValidation("precommit light check");
  requireSpecFrozen("precommit light check");
  if (!LIGHT_CHECK.trim()) {
    if (humanRecoveryAllowed("MILESTONE_ALLOW_NO_LIGHT_CHECK")) {
      console.log("MILESTONE_LIGHT_CHECK is unset; MILESTONE_ALLOW_NO_LIGHT_CHECK=1 permits docs-only precommit-ok.");
      return;
    }
    throw new Error("MILESTONE_LIGHT_CHECK is unset. Configure project tests/typecheck, or use human-tty recovery only when explicitly needed.");
  }
  const res = spawnSync("/bin/sh", ["-c", LIGHT_CHECK], {
    cwd: PROJECT_DIR,
    stdio: "inherit",
    env: envWithConfiguredFile(),
    timeout: 60 * 60 * 1000,
  });
  if ((res.status ?? 1) !== 0) {
    throw new Error(`MILESTONE_LIGHT_CHECK failed (exit ${res.status ?? "?"}).`);
  }
}

// --------------------------- next-action guidance ---------------------------
export function nextAction(phase) {
  switch (phase) {
    case "idle":
      return `No active milestone. First ensure \`milestone validate-docs\` passes, then pick the next AC from ${AI_DOCS}/01_ACCEPTANCE_CRITERIA.md and \`milestone start <id> --goal AC-XXX\` (cuts a fresh branch off main). If the backlog is all done, run the final gate: \`milestone goal-review\`.`;
    case "planning":
      return "Write the plan to the plan file, then run the PLAN adversarial-review (/milestone review-plan). Do NOT implement yet.";
    case "plan_review":
      return "PLAN is under adversarial-review. Revise until Codex confirms it matches the goal & is complete. NO implementation until plan-approved.";
    case "plan_approved":
      return "Plan approved. Implement (yourself or via /codex:rescue) in SMALL commits. Before each commit run the light check: /milestone commit.";
    case "implementing":
      return "Implement in small commits. Before EACH commit: /milestone commit (validate-docs + MILESTONE_LIGHT_CHECK) → it writes precommit-ok → then `git commit`. When the milestone scope is fully built, run the BRANCH gate: /milestone branch-review.";
    case "branch_review":
      return "Whole branch is under FULL adversarial-review (branch vs main). Fix every finding (back in implementing) until Codex returns OK. If the AC has visualVerify, run /milestone visual-verify BEFORE branch-ok. Commits are FROZEN; merge to main is BLOCKED.";
    case "branch_approved":
      return "Branch review OK and active AC probe re-passed. Land it: /milestone merge (push + gh PR + squash-merge to main, tick the AC if complete, then cut the next branch). Merge gate is OPEN.";
    case "merging":
      return "PR merge in progress. On success: main is pulled, the AC is ticked if fully satisfied, phase → merged.";
    case "merged":
      return "Milestone merged to main. Start the next: /milestone start <next-id> --goal AC-XXX. If the backlog is all done → /milestone goal-review.";
    case "goal_review":
      return "ALL acceptance criteria are checked and probes have just re-passed. FINAL GOAL GATE: run codex-review.sh with MILESTONE_REVIEW_KIND=goal against 00_GOAL.md (North Star + Goal Probe + Non-Goals) and every AC; iterate until approve, then goal-ok.";
    case "goal_approved":
    case "done":
      return "🎉 Goal achieved & verified end-to-end. The user has been notified and the autonomous loop is stopped.";
    default:
      return "Unknown phase.";
  }
}

// A compact human+machine summary string that hooks inject into context so the
// loop survives compaction/clear and every fresh session knows where it is.
export function summary() {
  const m = readMilestone();
  const s = readSession();
  const b = readBacklog();
  const lines = [];
  lines.push("=== MILESTONE LOOP STATE (source of truth: .claude/state/) ===");
  if (!m.milestone) {
    lines.push("Active milestone: (none)");
  } else {
    lines.push(`Active milestone: ${m.milestone}${m.title ? ` — ${m.title}` : ""}`);
    if (m.goalRef) lines.push(`Goal ref: ${m.goalRef}`);
    if (m.branch) lines.push(`Branch: ${m.branch}`);
    if (m.planPath) lines.push(`Plan: ${m.planPath}`);
    lines.push(`Phase: ${m.phase}`);
    lines.push(
      `Plan review: ${m.planReview.verdict} (rounds=${m.planReview.rounds})  |  ` +
        `Branch review: ${m.branchReview.verdict} (rounds=${m.branchReview.rounds})`
    );
    if (m.prUrl) lines.push(`PR: ${m.prUrl}`);
  }
  if (b.items.length) {
    const doneN = b.items.filter((it) => it.done).length;
    lines.push(
      `Backlog (01_ACCEPTANCE_CRITERIA): ${doneN}/${b.items.length} AC done` +
        (b.allDone ? "  ✅ ALL DONE → final goal gate" : b.next ? `  | next: ${b.next.id}` : "")
    );
  }
  lines.push(
    `Compactions this session: ${s.compactions}/${s.threshold}` +
      (s.handoffDue ? "  ⚠️ HANDOFF DUE" : "")
  );
  if (m.milestone) {
    const flags = [];
    if (m.specHashes) flags.push("spec FROZEN (replan to change docs/probes)");
    if (m.probeRedAt) flags.push(`probe red-first ✓ (${m.probeRedAt})`);
    if (m.stuck) flags.push(`stuck ${m.stuck}/${STUCK_LIMIT}`);
    const vvProof = readVisualVerifyProof();
    if (vvProof) flags.push(`visual-verify: ${vvProof.verdict || "?"} (${vvProof.ac || "?"})`);
    else if (m.goalRef && acHasVisualVerify(m.goalRef)) flags.push("visual-verify: PENDING");
    if (flags.length) lines.push(`Guards: ${flags.join("  |  ")}`);
  }
  if (fs.existsSync(NEEDS_HUMAN_FILE)) {
    lines.push("⛔ NEEDS HUMAN: .claude/state/needs-human.md exists — the loop escalated. Do not keep grinding; a human must unblock and remove the file.");
  }
  lines.push(`NEXT: ${nextAction(m.phase)}`);
  if (b.partials && b.partials.length) {
    lines.push(
      `⚠️ CLOSING-FIRST: ${b.partials.length} partial AC(s) have merged work but are still [ ]: ` +
        `${b.partials.map((p) => p.id).join(", ")}. Close one with a CLOSING milestone on its BARE ` +
        `parent goalRef (\`milestone start ${b.partials[0].id.toLowerCase()}-close --goal ${b.partials[0].id}\`) ` +
        `whose plan INTEGRATES the named follow-ups and reaches the AC's served/E2E [x] — NOT another sub-scoped slice. ` +
        `\`milestone start\` BLOCKS new/sub-scoped scope while a partial exists (justified override: --slice-ok).`
    );
  }
  lines.push(
    "Gates: no implement before plan_approved; small commits need validate-docs + light-check; " +
      "plan/branch/goal OK need Codex approve proof; AC/GOAL done needs live probes; " +
      "branch-ok requires visual-verify pass (when visualVerify defined in probe); " +
      "MERGE TO MAIN is HARD-BLOCKED until branch_approved."
  );
  return lines.join("\n");
}

// Current context size (tokens) of the active session, read from the newest
// transcript, so an external supervisor can reset to a fresh session BEFORE
// auto-compaction would fire. Returns input + cache_creation + cache_read of the
// last usage record (≈ the model's effective context for the next turn), or 0 if
// there's no transcript/usage yet.
export function readContextTokens() {
  try {
    const enc = PROJECT_DIR.replace(/[^a-zA-Z0-9]/g, "-");
    const dir = path.join(os.homedir(), ".claude", "projects", enc);
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".jsonl"))
      .map((f) => ({ f, m: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.m - a.m);
    if (!files.length) return 0;
    const lines = fs.readFileSync(path.join(dir, files[0].f), "utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].indexOf('"usage"') === -1) continue;
      try {
        const obj = JSON.parse(lines[i]);
        const u = obj?.message?.usage || obj?.usage;
        if (u && (u.input_tokens != null || u.cache_read_input_tokens != null)) {
          return (
            (u.input_tokens || 0) +
            (u.cache_creation_input_tokens || 0) +
            (u.cache_read_input_tokens || 0)
          );
        }
      } catch {
        /* not a JSON line — keep scanning */
      }
    }
    return 0;
  } catch {
    return 0;
  }
}

// ----------------------------- CLI -----------------------------

function setMilestonePhase(phase) {
  const m = readMilestone();
  m.phase = phase;
  return writeMilestone(m);
}

function recordReview(kind, verdict, note) {
  const m = readMilestone();
  const key =
    kind === "plan" ? "planReview" : kind === "branch" ? "branchReview" : "goalReview";
  m[key] = {
    rounds: (m[key]?.rounds || 0) + 1,
    verdict,
    note: note || null,
    at: now(),
  };
  if (kind === "plan") {
    m.phase = verdict === "ok" ? "plan_approved" : "plan_review";
  } else if (kind === "branch") {
    // OK → ready to merge; CHANGES → back to implementing to fix.
    m.phase = verdict === "ok" ? "branch_approved" : "implementing";
  } else {
    // goal
    m.phase = verdict === "ok" ? "goal_approved" : "merged";
  }
  return writeMilestone(m);
}

// Cut a fresh branch for milestone <id> off an up-to-date main.
function createBranch(id, explicitName) {
  const branch = explicitName || `${BRANCH_PREFIX}${id}`;
  const dirty = sh("git", ["status", "--porcelain"]);
  if (dirty) {
    throw new Error(
      `working tree is dirty — commit/stash before cutting a new branch:\n${dirty}`
    );
  }
  try {
    sh("git", ["fetch", "origin", MAIN_BRANCH]);
  } catch {
    /* offline / no remote — fall through to local main */
  }
  sh("git", ["checkout", MAIN_BRANCH]);
  try {
    sh("git", ["merge", "--ff-only", `origin/${MAIN_BRANCH}`]);
  } catch {
    /* no remote-tracking or already up to date */
  }
  sh("git", ["checkout", "-b", branch]);
  return branch;
}

// Which merge path applies: "pr" needs an origin remote + gh; "local" works
// fully offline (squash-merge without a PR). "auto" picks pr only when both
// prerequisites exist, so a repo with no remote can still finish the loop.
function resolveMergeMode() {
  if (MERGE_MODE === "pr" || MERGE_MODE === "local") return MERGE_MODE;
  let hasOrigin = false;
  try {
    sh("git", ["remote", "get-url", "origin"]);
    hasOrigin = true;
  } catch {
    /* no remote */
  }
  let hasGh = false;
  try {
    sh("gh", ["--version"]);
    hasGh = true;
  } catch {
    /* gh missing */
  }
  return hasOrigin && hasGh ? "pr" : "local";
}

// Land the approved branch into main (squash) — via a gh PR when a remote
// exists, or a local squash-merge otherwise — then return to main.
function mergeBranch() {
  const m = readMilestone();
  // Retry-safe: allow a fresh attempt from branch_approved, or a re-attempt from
  // merging (a prior try failed/queued partway — push/PR/merge are idempotent).
  if (m.phase !== "branch_approved" && m.phase !== "merging") {
    throw new Error(
      `merge requires phase "branch_approved" (got "${m.phase}"). Run /milestone branch-review until OK.`
    );
  }
  requireDocValidation("merge");
  requireSpecFrozen("merge");
  requireReviewProof("branch", "merge");
  requireActiveGoalProbe("merge");
  const branch = m.branch || sh("git", ["rev-parse", "--abbrev-ref", "HEAD"]);
  const mode = resolveMergeMode();
  setMilestonePhase("merging");

  if (mode === "local") {
    // Local squash-merge: no remote/PR. The branch gate already approved this
    // exact HEAD, so the squash commit content equals the reviewed tree.
    sh("git", ["checkout", MAIN_BRANCH]);
    try {
      sh("git", ["merge", "--squash", branch]);
      sh("git", ["commit", "-m", `${m.milestone}: ${m.title || branch}\n\nSquash of ${branch} (branch_approved; goal ${m.goalRef || "n/a"}).`]);
    } catch (e) {
      try {
        sh("git", ["merge", "--abort"]);
      } catch {
        /* nothing to abort */
      }
      sh("git", ["checkout", branch]);
      throw new Error(`local squash-merge failed: ${e.message}. Main is untouched; resolve conflicts and retry.`);
    }
    sh("git", ["branch", "-D", branch]);
    let ticked = false;
    let servedProofBlock = null;
    if (m.goalRef && /^AC-\d+$/.test(m.goalRef)) {
      const res = tickAcGuarded(m.goalRef);
      ticked = res.ticked;
      if (res.blocked) servedProofBlock = res.reason;
    }
    const mm = readMilestone();
    mm.prUrl = null;
    mm.phase = "merged";
    writeMilestone(mm);
    if (servedProofBlock) console.error(`\n${servedProofBlock}\n`);
    return { merged: true, mode, prUrl: null, tickedAc: ticked ? m.goalRef : null, servedProofBlock };
  }

  // Publish the branch.
  sh("git", ["push", "-u", "origin", branch]);

  // Create the PR (idempotent: reuse an existing one).
  let prUrl;
  try {
    prUrl = sh("gh", [
      "pr", "create",
      "--base", MAIN_BRANCH,
      "--head", branch,
      "--title", `${m.milestone}: ${m.title || branch}`,
      "--body",
      `Milestone ${m.milestone} (${m.goalRef || "no goal ref"}).\n\n` +
        `Plan: ${m.planPath || "n/a"}\n` +
        `Branch passed the milestone-end Codex adversarial-review (branch_approved).\n\n` +
        `🤖 Generated with [Claude Code](https://claude.com/claude-code)`,
    ]);
  } catch {
    prUrl = sh("gh", ["pr", "view", branch, "--json", "url", "-q", ".url"]);
  }

  // Squash-merge and delete the branch. Fall back to --auto if protection
  // requires checks to pass first. Never swallow a hard failure.
  try {
    sh("gh", ["pr", "merge", branch, "--squash", "--delete-branch"]);
  } catch (e1) {
    try {
      sh("gh", ["pr", "merge", branch, "--squash", "--auto", "--delete-branch"]);
      const mm = readMilestone();
      mm.prUrl = prUrl;
      writeMilestone(mm);
      return {
        merged: false,
        auto: true,
        prUrl,
        note: "direct squash-merge failed; queued --auto (will merge once required checks pass). Re-run /milestone merge after checks, or merge in the UI.",
      };
    } catch (e2) {
      throw new Error(
        `gh pr merge failed.\n--squash: ${e1.message}\n--squash --auto: ${e2.message}\n` +
          `PR: ${prUrl}\nMain is untouched. Resolve protection/conflicts, then retry.`
      );
    }
  }

  // Merged: resync local main without discarding local work. If local main has
  // drifted, fail loudly rather than hiding it with a destructive reset.
  sh("git", ["checkout", MAIN_BRANCH]);
  try {
    sh("git", ["fetch", "origin", MAIN_BRANCH]);
    sh("git", ["merge", "--ff-only", `origin/${MAIN_BRANCH}`]);
  } catch (e) {
    throw new Error(`could not fast-forward local ${MAIN_BRANCH} to origin/${MAIN_BRANCH}: ${e.message}`);
  }
  let ticked = false;
  let servedProofBlock = null;
  if (m.goalRef && /^AC-\d+$/.test(m.goalRef)) {
    const res = tickAcGuarded(m.goalRef);
    ticked = res.ticked;
    if (res.blocked) servedProofBlock = res.reason;
  }
  if (ticked) {
    // The tick commit lands on local main; publish it (best effort — branch
    // protection may require it to ride the next PR instead).
    try {
      sh("git", ["push", "origin", MAIN_BRANCH]);
    } catch (e) {
      console.error(`(tick commit not pushed to origin/${MAIN_BRANCH}: ${e.message.split("\n")[0]} — push manually or let it ride the next PR)`);
    }
  }

  const mm = readMilestone();
  mm.prUrl = prUrl;
  mm.phase = "merged";
  writeMilestone(mm);
  if (servedProofBlock) console.error(`\n${servedProofBlock}\n`);
  return { merged: true, mode, prUrl, tickedAc: ticked ? m.goalRef : null, servedProofBlock };
}

// Final goal gate passed → notify + freeze the loop.
function finishGoal() {
  const m = readMilestone();
  m.phase = "goal_approved";
  writeMilestone(m);
  const b = readBacklog();
  ensureDir();
  const body = [
    "# 🎉 GOAL ACHIEVED",
    "",
    `At: ${now()}`,
    `Final goal gate verdict: ${m.goalReview.verdict} (rounds=${m.goalReview.rounds})`,
    m.goalReview.note ? `Note: ${m.goalReview.note}` : "",
    "",
    "All acceptance criteria are checked in 01_ACCEPTANCE_CRITERIA.md:",
    ...b.items.map((it) => `- [${it.done ? "x" : " "}] ${it.id}`),
    "",
    "The autonomous loop has been stopped (.claude/state/auto-loop.done).",
  ].join("\n");
  fs.writeFileSync(GOAL_ACHIEVED_FILE, body + "\n");
  fs.writeFileSync(AUTO_LOOP_DONE_FILE, `goal achieved ${now()}\n`);
  setMilestonePhase("done");
  return { goalAchieved: GOAL_ACHIEVED_FILE, stopped: AUTO_LOOP_DONE_FILE };
}

function parseFlags(args) {
  const out = { _: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--goal" || a === "--title" || a === "--plan" || a === "--branch" || a === "--evidence" || a === "--kind") {
      out[a.slice(2)] = args[++i];
    } else if (a === "--json") {
      out.json = true;
    } else if (a === "--existing" || a === "--no-branch") {
      out.existing = true;
    } else if (a === "--slice-ok") {
      out.sliceOk = true;
    } else if (a === "--no-record") {
      out["no-record"] = true;
    } else {
      out._.push(a);
    }
  }
  return out;
}

function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const flags = parseFlags(rest);
  const note = flags._.join(" ").trim() || null;

  switch (cmd) {
    case "status": {
      if (flags.json) {
        console.log(
          JSON.stringify(
            { milestone: readMilestone(), session: readSession(), backlog: readBacklog() },
            null,
            2
          )
        );
      } else {
        console.log(summary());
      }
      break;
    }
    case "summary":
      console.log(summary());
      break;
    case "ctx-tokens":
      console.log(readContextTokens());
      break;
    case "start": {
      const id = flags._[0];
      if (!id) {
        console.error("usage: milestone.mjs start <id> [--title T] [--goal REF] [--branch NAME] [--existing] [--slice-ok]");
        process.exit(1);
      }
      if (!/^AC-\d+$/.test(flags.goal || "")) {
        console.error("milestone start requires --goal AC-XXX so every milestone is tied to an acceptance probe.");
        process.exit(2);
      }
      try {
        requireDocValidation("milestone start");
      } catch (e) {
        console.error(e.message);
        process.exit(2);
      }
      // CLOSING-FIRST guard: while any partial AC (merged work, still [ ]) exists,
      // refuse to open a new untouched AC or a SUB-SCOPED goalRef (the "named
      // follow-up" deferral move). A BARE parent goalRef on a partial AC (a real
      // closing milestone) is always allowed; --slice-ok is the justified override.
      {
        const bl = readBacklog();
        const partials = bl.partials || [];
        if (partials.length && !flags.sliceOk) {
          const goal = flags.goal || null;
          const partialIds = partials.map((p) => p.id);
          const goalIsBarePartial = goal && /^AC-\d+$/.test(goal) && partialIds.includes(goal);
          if (!goalIsBarePartial) {
            const tgt = partialIds[0];
            console.error(
              [
                `BLOCKED (CLOSING-FIRST): ${partialIds.length} partial AC(s) have merged work but are still [ ]: ${partialIds.join(", ")}.`,
                `You may not open new/sub-scoped scope (goal=${goal || "(none)"}) while a partial AC is unclosed.`,
                `→ Start a CLOSING milestone on a BARE parent goalRef, e.g.:`,
                `    node .claude/scripts/milestone.mjs start ${tgt.toLowerCase()}-close --goal ${tgt}`,
                `  Its plan MUST integrate the named follow-ups and reach the AC's served/E2E [x] (no further slicing).`,
                `(Genuinely too large to close in one milestone? Re-run with --slice-ok and justify in the plan.)`,
              ].join("\n")
            );
            process.exit(1);
          }
        }
      }
      // RED-FIRST: before any work begins, the AC's probe must FAIL against the
      // current product (usually main). A probe that already passes means either
      // (a) the AC is already satisfied — then the honest move is `tick-ac`, not
      // a milestone — or (b) the probe is vacuous (needles trivially present,
      // falsifier trivially absent) and would have ticked a hollow feature later.
      // Either way, starting implementation is wrong. This is the harness
      // equivalent of "watch the test fail before you make it pass".
      let probeRedAt = null;
      if (flags.existing) {
        probeRedAt = "skipped(--existing: in-flight work may already satisfy the probe)";
      } else if (hasRegisteredProbe(flags.goal)) {
        console.log(`▶ red-first check: running ${flags.goal} probe (it must FAIL before work starts)…`);
        const red = runAcceptanceProbe(flags.goal, { record: false });
        if (red.ok) {
          console.error(
            [
              `BLOCKED (RED-FIRST): the ${flags.goal} acceptance probe ALREADY PASSES before any work.`,
              `Two possibilities — decide which and act, do not start this milestone:`,
              `  1. ${flags.goal} is genuinely already satisfied → \`node .claude/scripts/milestone.mjs tick-ac ${flags.goal}\` and move to the next AC.`,
              `  2. The probe is too weak to fail (vacuous needles / falsifier that was never present) → strengthen`,
              `     its checks in .claude/acceptance-probes.json so it fails on today's product, re-run validate-docs, then start again.`,
            ].join("\n")
          );
          process.exit(2);
        }
        probeRedAt = now();
        console.log(`✓ ${flags.goal} probe is RED on the current product — the probe can fail, work may begin.`);
      }
      let branch = flags.branch || `${BRANCH_PREFIX}${id}`;
      if (flags.existing) {
        // Reuse the current branch (used to land in-flight work as the first PR).
        try {
          branch = sh("git", ["rev-parse", "--abbrev-ref", "HEAD"]);
        } catch {
          /* keep computed default */
        }
      } else {
        try {
          branch = createBranch(id, flags.branch);
        } catch (e) {
          console.error(`branch creation failed: ${e.message}`);
          process.exit(1);
        }
      }
      const m = { ...MILESTONE_DEFAULT };
      m.milestone = id;
      m.title = flags.title || null;
      m.goalRef = flags.goal || null;
      m.planPath = flags.plan || `${PLANS_DIR}/${id}.md`;
      m.branch = branch;
      m.phase = "planning";
      m.probeRedAt = probeRedAt;
      writeMilestone(m);
      clearPrecommit();
      console.log(summary());
      break;
    }
    case "branch": {
      // Cut/record a branch for the active milestone without re-running `start`.
      const m = readMilestone();
      if (!m.milestone) {
        console.error("no active milestone; run `milestone start <id>` first.");
        process.exit(1);
      }
      try {
        m.branch = createBranch(m.milestone, flags.branch);
      } catch (e) {
        console.error(`branch creation failed: ${e.message}`);
        process.exit(1);
      }
      writeMilestone(m);
      console.log(summary());
      break;
    }
    case "set-phase": {
      if (!humanRecoveryAllowed("MILESTONE_ALLOW_SET_PHASE")) {
        console.error(
          "set-phase is disabled by default because it can bypass the milestone gates. " +
            "Set MILESTONE_ALLOW_SET_PHASE=1 from a human TTY only for explicit recovery/debugging."
        );
        process.exit(2);
      }
      const phase = flags._[0];
      if (!PHASES.includes(phase)) {
        console.error(`unknown phase "${phase}". one of: ${PHASES.join(", ")}`);
        process.exit(1);
      }
      setMilestonePhase(phase);
      console.log(summary());
      break;
    }
    case "review-plan":
    case "plan-review": {
      const m = readMilestone();
      if (m.phase !== "planning" && m.phase !== "plan_review") {
        console.error(`plan-review blocked: phase is "${m.phase}", need "planning".`);
        process.exit(2);
      }
      clearReviewProof();
      setMilestonePhase("plan_review");
      console.log(summary());
      break;
    }
    case "plan-ok":
      try {
        const m = readMilestone();
        if (m.phase !== "plan_review") throw new Error(`plan-ok blocked: phase is "${m.phase}", need "plan_review".`);
        requireDocValidation("plan-ok");
        requireReviewProof("plan", "plan-ok");
      } catch (e) {
        console.error(e.message);
        bumpStuck(`plan-ok rejected: ${e.message.split("\n")[0]}`);
        process.exit(2);
      }
      recordReview("plan", "ok", note);
      // SPEC FREEZE begins: the reviewed goal/AC/probe spec is now immutable
      // until merge (or an explicit `replan`).
      {
        const m = readMilestone();
        m.specHashes = specSnapshot();
        writeMilestone(m);
      }
      resetStuck();
      console.log(summary());
      break;
    case "plan-changes": {
      const m = readMilestone();
      if (m.phase !== "plan_review") {
        console.error(`plan-changes blocked: phase is "${m.phase}", need "plan_review".`);
        process.exit(2);
      }
      clearReviewProof();
      recordReview("plan", "changes", note);
      bumpStuck(`plan review returned changes${note ? `: ${note}` : ""}`);
      console.log(summary());
      break;
    }
    case "replan": {
      // The ONLY sanctioned way to change the spec after plan approval: drop
      // back to planning, clear the freeze + proofs, and take the revised docs
      // through the DOC GATE and PLAN GATE again.
      const m = readMilestone();
      if (!m.milestone) {
        console.error("replan: no active milestone.");
        process.exit(2);
      }
      if (!["plan_approved", "implementing", "branch_review", "branch_approved"].includes(m.phase)) {
        console.error(`replan blocked: phase is "${m.phase}" — replan applies between plan approval and merge.`);
        process.exit(2);
      }
      m.phase = "planning";
      m.specHashes = null;
      writeMilestone(m);
      clearPrecommit();
      clearReviewProof();
      console.log(
        "spec unfrozen; phase → planning. Fix the docs/probes, make `validate-docs` pass, update the plan, then re-run the PLAN GATE (review-plan → codex review → plan-ok)."
      );
      console.log(summary());
      break;
    }
    case "implement": {
      const m = readMilestone();
      if (m.phase !== "plan_approved" && m.phase !== "implementing") {
        console.error(`implement blocked: phase is "${m.phase}", need "plan_approved". Run the plan gate until approved.`);
        process.exit(2);
      }
      setMilestonePhase("implementing");
      console.log(summary());
      break;
    }
    case "precommit-ok": {
      // Back-compat alias for `commit`; it must run the same checks and cannot
      // mint a marker directly.
      try {
        runLightCheck();
        const marker = writePrecommit();
        console.log(`light check passed; precommit-ok written (treeHash=${marker.treeHash.slice(0, 12)}…)`);
      } catch (e) {
        console.error(`light check failed: ${e.message}`);
        process.exit(2);
      }
      break;
    }
    case "commit": {
      try {
        runLightCheck();
        const marker = writePrecommit();
        console.log(`light check passed; precommit-ok written (treeHash=${marker.treeHash.slice(0, 12)}…)`);
      } catch (e) {
        console.error(`light check failed: ${e.message}`);
        process.exit(2);
      }
      break;
    }
    case "precommit-clear":
      clearPrecommit();
      console.log("precommit-ok cleared");
      break;
    case "visual-verify": {
      const m = readMilestone();
      if (!m.goalRef) {
        console.error("visual-verify requires an active milestone with --goal AC-XXX");
        process.exit(1);
      }
      if (!acHasVisualVerify(m.goalRef)) {
        console.log(`visual-verify: no visualVerify field for ${m.goalRef} — skipping (not required)`);
        break;
      }
      clearVisualVerifyProof();
      console.log(`▶ visual-verify: spawning QA agent for ${m.goalRef}…`);
      const vvRes = spawnSync("/bin/bash", [VISUAL_VERIFY_SCRIPT, m.goalRef], {
        cwd: PROJECT_DIR,
        stdio: "inherit",
        env: { ...process.env, CLAUDE_PROJECT_DIR: PROJECT_DIR },
      });
      if (vvRes.status !== 0) {
        console.error(`⛔ visual-verify FAILED for ${m.goalRef} (exit ${vvRes.status})`);
        bumpStuck(`visual-verify failed for ${m.goalRef}`);
        process.exit(2);
      }
      const vvProof = readVisualVerifyProof();
      if (!vvProof || vvProof.verdict !== "pass") {
        console.error(`⛔ visual-verify verdict is "${vvProof?.verdict || "unknown"}" — QA agent found the journey does not complete.`);
        bumpStuck(`visual-verify verdict: ${vvProof?.verdict || "unknown"}`);
        process.exit(2);
      }
      resetStuck();
      console.log(`✅ visual-verify PASSED for ${m.goalRef}`);
      break;
    }
    case "branch-review":
      {
        const m = readMilestone();
        if (m.phase !== "implementing" && m.phase !== "branch_review") {
          console.error(`branch-review blocked: phase is "${m.phase}", need "implementing".`);
          process.exit(2);
        }
        try {
          requireSpecFrozen("branch-review");
        } catch (e) {
          console.error(e.message);
          process.exit(2);
        }
      }
      clearPrecommit(); // freeze: no stale light-check carries into the branch gate
      clearReviewProof();
      clearVisualVerifyProof();
      setMilestonePhase("branch_review");
      console.log(summary());
      break;
    case "branch-ok":
      try {
        const m = readMilestone();
        if (m.phase !== "branch_review") throw new Error(`branch-ok blocked: phase is "${m.phase}", need "branch_review".`);
        requireSpecFrozen("branch-ok");
        requireReviewProof("branch", "branch-ok");
        requireActiveGoalProbe("branch-ok");
        requireVisualVerifyProof(m.goalRef, "branch-ok");
      } catch (e) {
        console.error(e.message);
        bumpStuck(`branch-ok rejected: ${e.message.split("\n")[0]}`);
        process.exit(2);
      }
      recordReview("branch", "ok", note);
      resetStuck();
      console.log(summary());
      break;
    case "branch-changes": {
      const m = readMilestone();
      if (m.phase !== "branch_review") {
        console.error(`branch-changes blocked: phase is "${m.phase}", need "branch_review".`);
        process.exit(2);
      }
      clearReviewProof();
      recordReview("branch", "changes", note);
      bumpStuck(`branch review returned changes${note ? `: ${note}` : ""}`);
      console.log(summary());
      break;
    }
    case "merge": {
      try {
        const r = mergeBranch();
        console.log(JSON.stringify(r, null, 2));
        if (r.merged) resetStuck();
      } catch (e) {
        console.error(`merge failed: ${e.message}`);
        bumpStuck(`merge failed: ${e.message.split("\n")[0]}`);
        process.exit(1);
      }
      console.log(summary());
      break;
    }
    case "merge-start": {
      const m = readMilestone();
      if (m.phase !== "branch_approved") {
        console.error(`merge-start blocked: phase is "${m.phase}", need "branch_approved".`);
        process.exit(2);
      }
      setMilestonePhase("merging");
      console.log(summary());
      break;
    }
    case "merged": {
      // Manual finalize (when merge happened outside `milestone merge`).
      const m = readMilestone();
      if (m.phase !== "merging") {
        console.error(`merged blocked: phase is "${m.phase}", need "merging".`);
        process.exit(2);
      }
      if (!/^AC-\d+$/.test(m.goalRef || "")) {
        console.error("merged blocked: active milestone has no --goal AC-XXX.");
        process.exit(2);
      }
      const res = tickAcGuarded(m.goalRef);
      if (res.blocked) {
        console.error(`\n${res.reason}\n`);
        process.exit(2);
      }
      setMilestonePhase("merged");
      console.log(summary());
      break;
    }
    case "served-proof": {
      const id = flags._[0];
      if (!/^AC-\d+$/.test(id || "")) {
        console.error('usage: milestone.mjs served-proof AC-XXX --evidence "<served URL> | <flow> | <result>"');
        process.exit(1);
      }
      const evidence = typeof flags.evidence === "string" ? flags.evidence : "";
      if (!evidence.trim()) {
        console.error("served-proof requires --evidence describing the REAL served surface verified (URL + flow + result).");
        process.exit(1);
      }
      // kind=probe is UNFORGEABLE from this user-facing command — it is minted
      // ONLY by acceptance-probe.mjs (via the internal `record-probe-proof`),
      // which actually verifies the real surface. A hand-typed "--kind probe"
      // here is refused.
      if (flags.kind === "probe") {
        console.error(
          `kind=probe cannot be set from \`served-proof\`. It is recorded ONLY by the harness running the real-surface probe:\n` +
            `  node .claude/scripts/acceptance-probe.mjs ${id}`,
        );
        process.exit(2);
      }
      if (hasRegisteredProbe(id)) {
        console.error(
          `${id} has a registered acceptance probe — a manual served-proof will NOT satisfy its tick.\n` +
            `Run the probe instead (it verifies the real surface itself):\n  node .claude/scripts/acceptance-probe.mjs ${id}`,
        );
        process.exit(2);
      }
      const p = recordServedProof(id, evidence, "manual-audit");
      console.error(
        `manual served-proof recorded for audit only (milestone ${p.milestone || "?"}); it can no longer tick an AC.\n` +
          `Every AC must have a machine-run probe in .claude/acceptance-probes.json.`
      );
      process.exit(2);
    }
    case "probe": {
      // Run the independent real-surface acceptance probe for an AC.
      const id = flags._[0];
      if (!(/^AC-\d+$/.test(id || "") || /^GOAL$/i.test(id || ""))) {
        console.error("usage: milestone.mjs probe AC-XXX|GOAL   (runs .claude/scripts/acceptance-probe.mjs against the real surface)");
        process.exit(1);
      }
      const probe = path.join(PROJECT_DIR, ".claude", "scripts", "acceptance-probe.mjs");
      const res = spawnSync("node", [probe, id, ...(flags["no-record"] ? ["--no-record"] : [])], { cwd: PROJECT_DIR, stdio: "inherit" });
      process.exit(res.status ?? 1);
      break;
    }
    case "tick-ac": {
      const id = flags._[0];
      if (!/^AC-\d+$/.test(id || "")) {
        console.error("usage: milestone.mjs tick-ac AC-XXX");
        process.exit(1);
      }
      const res = tickAcGuarded(id);
      if (res.blocked) {
        console.error(`\n${res.reason}\n`);
        bumpStuck(`tick-ac ${id} blocked`);
        process.exit(2);
      }
      if (res.ticked) resetStuck();
      console.log(res.ticked ? `ticked ${id}` : `${id} not found or already ticked`);
      break;
    }
    case "preflight": {
      // Surface blockers BEFORE unattended delivery starts (the predecessor
      // project discovered missing credentials/infra only after hours of loop
      // time). Exit 0 = ready for the autonomous loop.
      const problems = [];
      const notes = [];
      if (!LIGHT_CHECK.trim()) problems.push("MILESTONE_LIGHT_CHECK is unset — configure the project's deterministic test/typecheck command.");
      const docs = runDocValidation({ stdio: "pipe" });
      if (!docs.ok) problems.push("validate-docs FAILS — run `node .claude/scripts/milestone.mjs validate-docs` and fix every finding.");
      if (!hasRegisteredProbe("GOAL")) problems.push("no GOAL probe in .claude/acceptance-probes.json.");
      const mode = resolveMergeMode();
      notes.push(`merge mode: ${mode}${MERGE_MODE === "auto" ? " (auto-detected)" : ""}`);
      if (mode === "pr") {
        try {
          sh("gh", ["auth", "status"]);
        } catch {
          problems.push("merge mode is pr but `gh auth status` fails — authenticate gh or set MILESTONE_MERGE_MODE=local.");
        }
      }
      const reviewCmd = process.env.MILESTONE_REVIEW_CMD || "";
      if (reviewCmd.trim()) {
        notes.push(`review engine: MILESTONE_REVIEW_CMD (${reviewCmd.trim().split(/\s+/)[0]})`);
      } else {
        const companions = [];
        try {
          const base = path.join(os.homedir(), ".claude", "plugins", "cache", "openai-codex", "codex");
          for (const v of fs.readdirSync(base)) {
            if (fs.existsSync(path.join(base, v, "scripts", "codex-companion.mjs"))) companions.push(v);
          }
        } catch {
          /* plugin dir missing */
        }
        if (!companions.length) {
          problems.push("Codex review plugin not found (run /codex:setup) and MILESTONE_REVIEW_CMD is unset — the plan/branch/goal gates cannot mint review proof.");
        } else {
          notes.push(`review engine: codex plugin (${companions.sort().pop()})`);
        }
      }
      const envFile = process.env.HARNESS_ENV_FILE || process.env.SUPER_CMS_ENV_FILE;
      if (envFile) {
        const resolved = path.isAbsolute(envFile) ? envFile : path.join(PROJECT_DIR, envFile);
        if (!fs.existsSync(resolved)) problems.push(`HARNESS_ENV_FILE points at a missing file: ${resolved}`);
        else notes.push(`env file: ${resolved} (loaded only inside probe/check subprocesses)`);
      } else {
        notes.push("env file: none (set HARNESS_ENV_FILE if probes/builds need live credentials)");
      }
      try {
        fs.accessSync(NEEDS_HUMAN_FILE);
        problems.push("needs-human.md exists — a previous run escalated; resolve it and `rm .claude/state/needs-human.md`.");
      } catch {
        /* good */
      }
      for (const n of notes) console.log(`• ${n}`);
      if (problems.length) {
        console.error(`\npreflight FAIL (${problems.length}):`);
        for (const p of problems) console.error(`✗ ${p}`);
        process.exit(2);
      }
      console.log("\npreflight PASS — ready for unattended delivery.");
      break;
    }
    case "backlog": {
      const b = readBacklog();
      if (flags.json) {
        console.log(JSON.stringify(b, null, 2));
      } else {
        for (const it of b.items) console.log(`[${it.done ? "x" : " "}] ${it.id}  ${it.title}`);
        console.log(
          b.allDone
            ? "\nALL DONE → run the final goal gate: milestone goal-review"
            : `\nnext: ${b.next ? b.next.id : "(none)"}`
        );
      }
      break;
    }
    case "validate-docs": {
      const r = runDocValidation();
      process.exit(r.ok ? 0 : 2);
      break;
    }
    case "audit-probes": {
      try {
        const r = runAllCheckedAcProbes({ reopenOnFail: true });
        if (!r.ok) {
          console.error(`probe audit failed; reopened failing ACs:\n${r.failures.join("\n")}`);
          process.exit(2);
        }
        console.log("probe audit PASS: all checked AC probes still pass live");
      } catch (e) {
        console.error(`probe audit failed: ${e.message}`);
        process.exit(2);
      }
      break;
    }
    case "goal-review":
      try {
        const m = readMilestone();
        // "idle" is allowed when the whole backlog is checked: the final gate
        // must stay reachable even after state loss / a fresh clone (the old
        // "need merged" rule made the goal gate unreachable from a reset state).
        const allowed = m.phase === "merged" || m.phase === "goal_review" || (m.phase === "idle" && readBacklog().allDone);
        if (!allowed) throw new Error(`goal-review blocked: phase is "${m.phase}", need "merged" (or "idle" with every AC checked).`);
        requireGoalReadyAndProven();
      } catch (e) {
        console.error(e.message);
        bumpStuck(`goal-review rejected: ${e.message.split("\n")[0]}`);
        process.exit(2);
      }
      clearReviewProof();
      setMilestonePhase("goal_review");
      console.log(summary());
      break;
    case "goal-ok": {
      try {
        const m = readMilestone();
        if (m.phase !== "goal_review") throw new Error(`goal-ok blocked: phase is "${m.phase}", need "goal_review".`);
        requireGoalReadyAndProven();
        requireReviewProof("goal", "goal-ok");
      } catch (e) {
        console.error(e.message);
        bumpStuck(`goal-ok rejected: ${e.message.split("\n")[0]}`);
        process.exit(2);
      }
      recordReview("goal", "ok", note);
      resetStuck();
      const r = finishGoal();
      console.log(JSON.stringify(r, null, 2));
      console.log(summary());
      break;
    }
    case "goal-changes": {
      const m = readMilestone();
      if (m.phase !== "goal_review") {
        console.error(`goal-changes blocked: phase is "${m.phase}", need "goal_review".`);
        process.exit(2);
      }
      clearReviewProof();
      recordReview("goal", "changes", note);
      bumpStuck(`goal review returned changes${note ? `: ${note}` : ""}`);
      console.log(summary());
      break;
    }
    case "done":
      console.error("done is only set by goal-ok after probes and Codex goal review proof pass.");
      process.exit(2);
      break;
    case "reset":
      if (!humanRecoveryAllowed("MILESTONE_ALLOW_RESET")) {
        console.error("reset is disabled by default because it can erase gate state. Set MILESTONE_ALLOW_RESET=1 from a human TTY only for explicit recovery.");
        process.exit(2);
      }
      writeMilestone({ ...MILESTONE_DEFAULT });
      clearPrecommit();
      clearReviewProof();
      console.log(summary());
      break;
    case "gate": {
      const action = flags._[0] === "merge_main" ? "merge_main" : "commit";
      const g = gitGate(action);
      if (g.allow) {
        process.exit(0);
      } else {
        process.stderr.write(g.reason + "\n");
        process.exit(2);
      }
      break;
    }
    case "gate-commit": {
      // back-compat
      const g = gitGate("commit");
      if (g.allow) process.exit(0);
      process.stderr.write(g.reason + "\n");
      process.exit(2);
      break;
    }
    case "compaction-inc": {
      const s = readSession();
      s.compactions += 1;
      if (s.compactions >= s.threshold && !s.handoffDue) {
        s.handoffDue = true;
        s.handoffDueAt = now();
      }
      writeSession(s);
      console.log(JSON.stringify(s));
      break;
    }
    case "compaction-reset": {
      const s = readSession();
      s.compactions = 0;
      s.handoffDue = false;
      s.handoffDueAt = null;
      s.lastSource = flags._[0] || null;
      writeSession(s);
      console.log(JSON.stringify(s));
      break;
    }
    case "handoff-done": {
      const s = readSession();
      s.handoffDue = false;
      writeSession(s);
      console.log(JSON.stringify(s));
      break;
    }
    case "session": {
      const s = readSession();
      console.log(flags.json ? JSON.stringify(s, null, 2) : JSON.stringify(s));
      break;
    }
    default:
      console.log(
        [
          "milestone.mjs — milestone-loop state machine",
          "commands:",
          "  status [--json] | summary | backlog [--json] | preflight",
          "  start <id> --goal AC-XXX [--title T] [--branch NAME] [--existing] [--slice-ok]   (red-first: the AC probe must FAIL before work starts)",
          "  branch [--branch NAME]",
          "  review-plan | plan-ok [note] (requires approve review proof; freezes the spec) | plan-changes [note]",
          "  replan   (the only way to change goal/AC/probes after plan approval: back to planning)",
          "  implement | commit | precommit-ok | precommit-clear",
          "  branch-review | branch-ok [note] (requires approve review proof + live AC probe) | branch-changes [note]",
          "  merge (pr or local squash per MILESTONE_MERGE_MODE) | merge-start | merged | tick-ac AC-XXX",
          "  probe AC-XXX|GOAL [--no-record]   (independent real-surface probe; starts `serve` itself when registered)",
          "  validate-docs | audit-probes",
          '  served-proof AC-XXX --evidence "<URL>|<flow>|<result>"   (legacy audit note only; never ticks)',
          "  goal-review | goal-ok [note] (requires GOAL/AC probes + approve review proof) | goal-changes [note]",
          "  reset (requires MILESTONE_ALLOW_RESET=1) | set-phase <phase> (requires MILESTONE_ALLOW_SET_PHASE=1)",
          "  gate <commit|merge_main>   (exit 2 = block)",
          "  compaction-inc | compaction-reset [source] | handoff-done | session [--json]",
        ].join("\n")
      );
  }
}

// Robust main-module detection: compare REAL paths. The naive
// `import.meta.url === file://argv[1]` check fails open (silent exit 0!) when
// the script is invoked through a symlinked path (e.g. macOS /var → /private/var)
// because Node's ESM loader realpath-resolves the module URL but argv does not.
// A gate script that silently no-ops is the worst possible failure mode.
const isMainModule = (() => {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();
if (isMainModule) {
  main();
}
