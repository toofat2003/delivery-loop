#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────────────────
// HARNESS SELFTEST — run the whole delivery loop against a toy product in a
// throwaway sandbox and assert every gate behaves: doc validation, red-first,
// spec freeze, harness-owned serve lifecycle, live probes, local squash merge,
// machine-verified tick, the final goal gate, probe-rot reopening, and the
// state-tamper hook. This is the regression net for the harness itself.
//
//   node .claude/scripts/harness-selftest.mjs        # exit 0 = all green
//
// NOTE: the sandbox is a TEMP git repo (a toy product). Fixture use is correct
// here — we are testing the harness machinery, not shipping a product probe.
// ─────────────────────────────────────────────────────────────────────────────
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = 18200 + (process.pid % 1200);
const SURFACE = `http://127.0.0.1:${PORT}`;

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "harness-selftest-"));
const results = [];
function check(label, cond, detail = "") {
  results.push({ label, ok: !!cond, detail });
  console.log(`${cond ? "✓" : "✗"} ${label}${cond || !detail ? "" : `\n    ${detail.split("\n").slice(0, 6).join("\n    ")}`}`);
}

function cleanEnv() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (k.startsWith("MILESTONE_") || k === "HARNESS_ENV_FILE" || k === "SUPER_CMS_ENV_FILE" || k === "CLAUDE_PROJECT_DIR") delete env[k];
  }
  env.CLAUDE_PROJECT_DIR = sandbox;
  env.MILESTONE_LIGHT_CHECK = "node --version";
  return env;
}

function run(args, opts = {}) {
  const res = spawnSync(args[0], args.slice(1), {
    cwd: sandbox,
    encoding: "utf8",
    env: { ...cleanEnv(), ...(opts.env || {}) },
    input: opts.input,
    timeout: 180000,
  });
  return { status: res.status ?? 1, out: `${res.stdout || ""}\n${res.stderr || ""}` };
}

const ms = (...a) => run(["node", path.join(sandbox, ".claude/scripts/milestone.mjs"), ...a]);
const git = (...a) => run(["git", ...a]);

function write(rel, content) {
  const p = path.join(sandbox, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
}
const read = (rel) => fs.readFileSync(path.join(sandbox, rel), "utf8");
function parseJson(text, fallback) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}
function parseLeadingJson(text, fallback) {
  const start = String(text).indexOf("{");
  if (start < 0) return fallback;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, i + 1));
        } catch {
          return fallback;
        }
      }
    }
  }
  return fallback;
}

function treeHash() {
  const sh = (cmd, args) =>
    spawnSync(cmd, args, { cwd: sandbox, encoding: "utf8" }).stdout.trim();
  const diff = sh("git", ["diff", "HEAD", "--binary"]);
  const status = sh("git", ["status", "--porcelain=v1", "-uall"]);
  return crypto.createHash("sha1").update(`${diff}\0${status}`).digest("hex");
}
const headSha = () => spawnSync("git", ["rev-parse", "HEAD"], { cwd: sandbox, encoding: "utf8" }).stdout.trim();

// The selftest plays the role of codex-review.sh: it mints proof the same way
// (this is NOT agent-reachable in real use — the PreToolUse hook blocks state
// writes from the agent; here we ARE the trusted reviewer process).
function mintProof(kind) {
  write(
    ".claude/state/codex-review-proof.json",
    JSON.stringify({ at: new Date().toISOString(), scope: kind === "plan" ? "working-tree" : kind, kind, rc: 0, verdict: "approve", treeHash: treeHash(), head: headSha(), branch: "", engine: "selftest", args: "", outputTail: "" }, null, 2) + "\n"
  );
}

// ── sandbox setup ────────────────────────────────────────────────────────────
for (const f of ["milestone.mjs", "acceptance-probe.mjs", "validate-harness-docs.mjs", "hook-git-gate.mjs"]) {
  write(path.join(".claude/scripts", f), fs.readFileSync(path.join(HERE, f), "utf8"));
}
write(
  "server.mjs",
  `import http from "node:http";\nimport fs from "node:fs";\nhttp.createServer((req, res) => { res.writeHead(200, {"content-type": "text/html"}); res.end(fs.readFileSync("content.html", "utf8")); }).listen(${PORT});\n`
);
write("content.html", "<h1>UNDER CONSTRUCTION placeholder</h1>\n");

const GOAL_OUTCOME = "a visitor opens the home page and reads the Hello Dashboard heading with the construction placeholder gone";
const GOAL_FALSIFIER = "the UNDER CONSTRUCTION placeholder is still served on the home page";
write(
  "docs/00_GOAL.md",
  [
    "# 00_GOAL",
    "## North Star (one scenario)",
    "A visitor opens the home page and reads the Hello Dashboard heading; the construction placeholder is gone from the served HTML.",
    "## Goal Probe",
    `- **Outcome**: ${GOAL_OUTCOME}`,
    `- **Surface**: ${SURFACE}`,
    `- **Falsifier**: ${GOAL_FALSIFIER}`,
    "- **Scope**: pilot-only by explicit business decision (single demo page)",
    "- **Evidence**: `node .claude/scripts/milestone.mjs probe GOAL`",
    "## Non-Goals (explicit)",
    "- Authentication",
    "- Styling beyond the heading",
    "## Stages → Acceptance Criteria",
    "- Stage 1: home page heading → AC-001",
  ].join("\n") + "\n"
);
const AC_OUTCOME = "the served home page shows the Hello Dashboard heading as real text";
const AC_FALSIFIER = "the UNDER CONSTRUCTION placeholder is still present in the served HTML";
write(
  "docs/01_ACCEPTANCE_CRITERIA.md",
  [
    "# 01_ACCEPTANCE_CRITERIA",
    "",
    "## Acceptance Criteria",
    "",
    "- [ ] **AC-001 (home heading)**",
    `  - **Outcome**: ${AC_OUTCOME}`,
    `  - **Surface**: ${SURFACE}`,
    `  - **Falsifier**: ${AC_FALSIFIER}`,
    "  - **Evidence**: `node .claude/scripts/milestone.mjs probe AC-001`",
  ].join("\n") + "\n"
);
write(
  "docs/04_PRODUCT.md",
  [
    "# 04_PRODUCT — toy product definition",
    "## ユーザージャーニー",
    "### Journey 1: a visitor reads the heading",
    "1. home — open the page — the Hello Dashboard heading is shown",
    "## 機能リスト",
    "### MVP必須",
    "- **F-1**: the home page serves the Hello Dashboard heading — 根拠: Journey 1",
    "## 価格と支払い構造(v1)",
    "- 価格仮説: free demo (toy)",
    "## Market-ready 品質バー",
    "- (toy product: no additional bar)",
    "## 画面一覧",
    "| home | / | Hello Dashboard |",
    "## 導出マッピング",
    "| 項目 | AC |",
    "|---|---|",
    "| F-1 | AC-001 |",
  ].join("\n") + "\n"
);
const probes = {
  GOAL: {
    outcome: GOAL_OUTCOME,
    surface: SURFACE,
    falsifier: GOAL_FALSIFIER,
    serve: "node server.mjs",
    checks: [{ path: "/", present: ["Hello Dashboard"], absent: ["UNDER CONSTRUCTION"] }],
  },
  "AC-001": {
    outcome: AC_OUTCOME,
    surface: SURFACE,
    falsifier: AC_FALSIFIER,
    serve: "node server.mjs",
    checks: [{ path: "/", present: ["Hello Dashboard"], absent: ["UNDER CONSTRUCTION"] }],
  },
};
write(".claude/acceptance-probes.json", JSON.stringify(probes, null, 2) + "\n");

git("init", "-b", "main");
git("config", "user.email", "selftest@example.com");
git("config", "user.name", "harness-selftest");
write(".gitignore", ".claude/state/\n");
git("add", "-A");
git("commit", "-m", "init: toy product + harness docs");

// ── 1. doc validation ────────────────────────────────────────────────────────
let r = ms("validate-docs");
check("validate-docs PASSES on well-formed docs", r.status === 0, r.out);

const goodAc = read("docs/01_ACCEPTANCE_CRITERIA.md");
write("docs/01_ACCEPTANCE_CRITERIA.md", goodAc.replace(AC_OUTCOME, "the system can render headings"));
r = ms("validate-docs");
check("validate-docs REJECTS a capability Outcome", r.status !== 0 && /CAPABILITY/.test(r.out), r.out);
write("docs/01_ACCEPTANCE_CRITERIA.md", goodAc);

const goodProduct = read("docs/04_PRODUCT.md");
write("docs/04_PRODUCT.md", goodProduct.replace("- **F-1**:", "- **F-2**: an unmapped feature — 根拠: nowhere\n- **F-1**:"));
r = ms("validate-docs");
check("validate-docs REJECTS a product item missing from the derivation mapping", r.status !== 0 && /PRODUCT_ITEM_UNMAPPED/.test(r.out), r.out);
fs.rmSync(path.join(sandbox, "docs/04_PRODUCT.md"));
r = ms("validate-docs");
check("validate-docs REJECTS a missing 04_PRODUCT.md (no product definition → no delivery)", r.status !== 0 && /PRODUCT_DOC_MISSING/.test(r.out), r.out);
write("docs/04_PRODUCT.md", goodProduct);
git("checkout", "--", "."); // pristine

// ── 2. red-first ─────────────────────────────────────────────────────────────
write("content.html", "<h1>Hello Dashboard</h1>\n"); // pretend it's already built
git("add", "-A");
git("commit", "-m", "tmp: already satisfied");
r = ms("start", "ac-001", "--goal", "AC-001");
check("start BLOCKS when the AC probe already passes (red-first)", r.status === 2 && /RED-FIRST/.test(r.out), r.out);
git("revert", "--no-edit", "HEAD");
r = ms("start", "ac-001", "--goal", "AC-001");
check("start proceeds when the probe is RED (and records probeRedAt)", r.status === 0 && /probe is RED/.test(r.out), r.out);
const m1 = JSON.parse(read(".claude/state/milestone.json"));
check("phase=planning on a fresh feat branch", m1.phase === "planning" && /^feat\//.test(m1.branch || ""), JSON.stringify(m1));

// ── 3. plan gate ─────────────────────────────────────────────────────────────
r = ms("gate", "commit");
check("commit gate CLOSED while planning", r.status === 2, r.out);
write("docs/plans/ac-001.md", "# Plan ac-001\nMake / serve the Hello Dashboard heading; placeholder gone; probe AC-001 green.\n");
ms("review-plan");
r = ms("plan-ok");
check("plan-ok REFUSED without review proof", r.status === 2 && /no Codex review proof/.test(r.out), r.out);
mintProof("plan");
r = ms("plan-ok");
check("plan-ok accepted with approve proof for this snapshot", r.status === 0, r.out);
const m2 = JSON.parse(read(".claude/state/milestone.json"));
check("spec freeze recorded at plan-ok", m2.specHashes && Object.keys(m2.specHashes).length === 3, JSON.stringify(m2.specHashes));

// ── 4. spec freeze ───────────────────────────────────────────────────────────
const goodProbes = read(".claude/acceptance-probes.json");
write(".claude/acceptance-probes.json", goodProbes.replace("Hello Dashboard", "Hello"));
r = ms("gate", "commit");
check("commit gate BLOCKS after a probe needle is weakened mid-branch", r.status === 2 && /SPEC changed/.test(r.out), r.out);
write(".claude/acceptance-probes.json", goodProbes);
r = ms("replan");
check("replan drops back to planning and unfreezes the spec", r.status === 0 && JSON.parse(read(".claude/state/milestone.json")).phase === "planning", r.out);
ms("review-plan");
mintProof("plan");
ms("plan-ok");

// ── 5. implement + harness-owned serve probe ────────────────────────────────
ms("implement");
write("content.html", "<h1>Hello Dashboard</h1>\n");
r = ms("commit");
check("milestone commit runs validate-docs + light check and mints precommit-ok", r.status === 0 && fs.existsSync(path.join(sandbox, ".claude/state/precommit-ok.json")), r.out);
r = ms("gate", "commit");
check("commit gate OPEN with fresh light check on this exact tree", r.status === 0, r.out);
git("add", "-A");
git("commit", "-m", "ac-001: serve Hello Dashboard heading");
r = ms("probe", "AC-001");
check("probe brings the surface up itself (serve) and PASSES live", r.status === 0 && /served-by-harness|probe PASSED/.test(r.out), r.out);
const proofs = JSON.parse(read(".claude/state/served-proof.json"));
check("kind=probe served-proof minted by the probe runner", proofs["AC-001"]?.kind === "probe", JSON.stringify(proofs));

// ── 6. branch gate + local merge + machine-verified tick ────────────────────
ms("branch-review");
mintProof("branch");
r = ms("branch-ok");
check("branch-ok re-runs the live AC probe and opens the merge gate", r.status === 0 && JSON.parse(read(".claude/state/milestone.json")).phase === "branch_approved", r.out);
r = ms("merge");
check("merge lands via LOCAL squash (no remote) and ticks the AC", r.status === 0 && /"mode": "local"/.test(r.out) && /"tickedAc": "AC-001"/.test(r.out), r.out);
check("AC-001 is [x] in the backlog of truth", /- \[x\] \*\*AC-001/.test(read("docs/01_ACCEPTANCE_CRITERIA.md")));
r = git("status", "--porcelain", "--", "docs/01_ACCEPTANCE_CRITERIA.md");
check("the tick was committed by the harness (next `start` won't hit a dirty tree)", r.status === 0 && !r.out.trim());

// ── 7. final goal gate ───────────────────────────────────────────────────────
r = ms("goal-review");
check("goal-review re-runs all checked AC probes + GOAL probe", r.status === 0, r.out);
mintProof("goal");
r = ms("goal-ok");
check("goal-ok passes; GOAL_ACHIEVED + auto-loop.done written", r.status === 0 && fs.existsSync(path.join(sandbox, ".claude/state/GOAL_ACHIEVED.md")) && fs.existsSync(path.join(sandbox, ".claude/state/auto-loop.done")), r.out);

// ── 8. probe rot is reopened ─────────────────────────────────────────────────
write("content.html", "<h1>UNDER CONSTRUCTION placeholder</h1>\n"); // regress the product
r = ms("audit-probes");
check("audit-probes FAILS on a rotted AC and reopens it", r.status === 2 && /- \[ \] \*\*AC-001/.test(read("docs/01_ACCEPTANCE_CRITERIA.md")), r.out);
r = git("status", "--porcelain", "--", "docs/01_ACCEPTANCE_CRITERIA.md");
check("the reopen was committed by the harness", r.status === 0 && !r.out.trim());
write("content.html", "<h1>Hello Dashboard</h1>\n");

// ── 9. state-tamper hook ─────────────────────────────────────────────────────
const hook = (payload) =>
  run(["node", path.join(sandbox, ".claude/scripts/hook-git-gate.mjs")], { input: JSON.stringify(payload) });
r = hook({ tool_name: "Write", tool_input: { file_path: ".claude/state/codex-review-proof.json", content: "{}" } });
check("hook BLOCKS Write into .claude/state (proof forging)", r.status === 2, r.out);
r = hook({ tool_name: "Bash", tool_input: { command: "echo '{}' > .claude/state/served-proof.json" } });
check("hook BLOCKS Bash redirect into .claude/state", r.status === 2, r.out);
r = hook({ tool_name: "Bash", tool_input: { command: "cat .claude/state/milestone.json" } });
check("hook ALLOWS reading state", r.status === 0, r.out);
// Put the loop in a frozen phase and confirm the Bash hook blocks `git commit`.
const mstate = JSON.parse(read(".claude/state/milestone.json"));
write(".claude/state/milestone.json", JSON.stringify({ ...mstate, phase: "branch_review" }, null, 2));
r = hook({ tool_name: "Bash", tool_input: { command: "git commit -m x" } });
check("hook BLOCKS git commit while the branch is frozen (branch_review)", r.status === 2 && /frozen/i.test(r.out), r.out);
write(".claude/state/milestone.json", JSON.stringify(mstate, null, 2));

const altProbes = path.join(sandbox, ".claude/probes-alt.json");
fs.copyFileSync(path.join(sandbox, ".claude/acceptance-probes.json"), altProbes);
r = run(["node", path.join(sandbox, ".claude/scripts/milestone.mjs"), "probe", "GOAL"], { env: { MILESTONE_PROBES_FILE: altProbes } });
check("MILESTONE_PROBES_FILE override is honored by the probe runner", r.status === 0, r.out);

// ── 10. feature-mode T0 ─────────────────────────────────────────────────────
const featureIssueNumber = 410;
const featureIssueBody = [
  "Depends-on: #999",
  "- **Outcome**: the served home page remains the Hello Dashboard page after an internal refactor",
  `- **Surface**: ${SURFACE}`,
  "- **Falsifier**: the UNDER CONSTRUCTION placeholder returns",
  "- **Evidence**: `node .claude/scripts/milestone.mjs audit-probes`",
].join("\n");
const featureIssueEnv = {
  HARNESS_TEST_ISSUES: JSON.stringify([
    {
      number: featureIssueNumber,
      title: "Refactor home page internals without changing behavior",
      state: "open",
      labels: ["area:home", "tier:0"],
      body: featureIssueBody,
    },
  ]),
};
r = run(["node", path.join(HERE, "issues.mjs"), "ingest", "--json"], { env: featureIssueEnv });
const ingested = JSON.parse(read(".claude/state/issues.json"));
const ingestedIssue = ingested.issues.find((it) => it.number === featureIssueNumber);
check(
  "feature-mode T0: ingest extracts AC fields",
  r.status === 0 &&
    ingested.source === "test" &&
    ingestedIssue?.loopReady === true &&
    ingestedIssue.area === "home" &&
    ingestedIssue.tierLabel === 0 &&
    ingestedIssue.dependsOn?.[0] === 999 &&
    ingestedIssue.ac.outcome &&
    ingestedIssue.ac.surface &&
    ingestedIssue.ac.falsifier &&
    ingestedIssue.ac.evidence,
  r.out
);
r = run(["node", path.join(HERE, "classify-tier.mjs"), "classify"], { env: featureIssueEnv });
const tiered = JSON.parse(read(".claude/state/issue-tiers.json"));
check("feature-mode T0: classifies as T0", r.status === 0 && tiered.tiers[String(featureIssueNumber)]?.tier === "T0", r.out);
r = run(["node", path.join(HERE, "issue-scheduler.mjs"), "next", "--tier", "T0"], { env: featureIssueEnv });
check("feature-mode T0: scheduler picks it", r.status === 0 && r.out.trim() === String(featureIssueNumber), r.out);
r = run(["node", path.join(HERE, "feature-resolve.mjs"), "resolve", String(featureIssueNumber), "--tier", "T0"], {
  env: {
    ...featureIssueEnv,
    MILESTONE_IMPLEMENT_CMD: "node --version",
    MILESTONE_LIGHT_CHECK: "node --version",
  },
});
const closed = JSON.parse(read(".claude/state/feature-closed.json"));
check(
  "feature-mode T0: resolve runs audit-probes green + closes",
  r.status === 0 && /audit-probes ran green/.test(r.out) && closed.includes(featureIssueNumber),
  r.out
);

// ── 11. feature-mode T1 ─────────────────────────────────────────────────────
const featureT1IssueNumber = 420;
const featureT1IssueBody = [
  "- **Outcome**: the home page also shows a Settings link",
  `- **Surface**: ${SURFACE}`,
  "- **Falsifier**: no Settings link is shown",
  "- **Evidence**: `node .claude/scripts/acceptance-probe.mjs GOAL`",
].join("\n");
const featureT1Env = {
  HARNESS_TEST_ISSUES: JSON.stringify([
    {
      number: featureT1IssueNumber,
      title: "Add Settings navigation link",
      state: "open",
      labels: ["area:nav", "tier:1"],
      body: featureT1IssueBody,
    },
  ]),
  MILESTONE_IMPLEMENT_CMD: "node impl-settings.mjs",
  MILESTONE_T1_SERVE: "node server.mjs",
  MILESTONE_T1_CHECKS: JSON.stringify([{ path: "/", present: ["Settings"], absent: ["UNDER CONSTRUCTION"] }]),
  MILESTONE_REVIEW_CMD: "true",
  MILESTONE_LIGHT_CHECK: "node --version",
};
write("impl-settings.mjs", `import fs from "node:fs";\nfs.writeFileSync("content.html", "<h1>Hello Dashboard</h1>\\n<a>Settings</a>\\n");\n`);
r = run(["node", path.join(HERE, "issues.mjs"), "ingest", "--json"], { env: featureT1Env });
r = run(["node", path.join(HERE, "classify-tier.mjs"), "classify"], { env: featureT1Env });
const tieredT1 = JSON.parse(read(".claude/state/issue-tiers.json"));
check("feature-mode T1: classifies as T1", r.status === 0 && tieredT1.tiers[String(featureT1IssueNumber)]?.tier === "T1", r.out);
r = run(["node", path.join(HERE, "feature-resolve.mjs"), "resolve", String(featureT1IssueNumber), "--tier", "T1"], {
  env: featureT1Env,
});
const resolveT1 = r;
check(
  "feature-mode T1: red-first then live probe passes",
  resolveT1.status === 0 && /T1 red-first probe is RED/.test(resolveT1.out) && /T1 live probe passed/.test(resolveT1.out),
  resolveT1.out
);
const promotedProbes = JSON.parse(read(".claude/acceptance-probes.json"));
check(
  "feature-mode T1: probe promoted to product registry",
  promotedProbes["AC-002"]?.checks?.some((c) => (c.present || []).includes("Settings")),
  JSON.stringify(promotedProbes["AC-002"] || null, null, 2)
);
check("feature-mode T1: AC ticked in 01_AC", /^- \[x\] \*\*AC-002\b/m.test(read("docs/01_ACCEPTANCE_CRITERIA.md")));
r = ms("validate-docs");
check("feature-mode T1: validate-docs still green after promotion", r.status === 0, r.out);
const closedAfterT1 = JSON.parse(read(".claude/state/feature-closed.json"));
check(
  "feature-mode T1: audit-probes green post-promotion + issue closed",
  resolveT1.status === 0 && /audit-probes ran green/.test(resolveT1.out) && closedAfterT1.includes(featureT1IssueNumber),
  resolveT1.out
);

// ── 12. feature-mode P3 scheduler core ──────────────────────────────────────
const p3Body = (outcome, extra = []) =>
  [
    ...extra,
    `- **Outcome**: ${outcome}`,
    `- **Surface**: ${SURFACE}`,
    "- **Falsifier**: the feature-mode P3 scheduler invariant is broken",
    "- **Evidence**: `node engine/scripts/issue-scheduler.mjs ready --json`",
  ].join("\n");
const p3IssuesOpen = [
  {
    number: 601,
    title: "P3 alpha first",
    state: "open",
    labels: ["area:alpha", "tier:0"],
    body: p3Body("alpha issue 601 is ready"),
  },
  {
    number: 602,
    title: "P3 alpha second",
    state: "open",
    labels: ["area:alpha", "tier:0"],
    body: p3Body("alpha issue 602 is ready"),
  },
  {
    number: 603,
    title: "P3 beta",
    state: "open",
    labels: ["area:beta", "tier:0"],
    body: p3Body("beta issue 603 is ready"),
  },
  {
    number: 604,
    title: "P3 dependent gamma",
    state: "open",
    labels: ["area:gamma", "tier:0"],
    body: p3Body("gamma issue 604 waits for alpha 601", ["Depends-on: #601"]),
  },
];
const p3OpenEnv = { HARNESS_TEST_ISSUES: JSON.stringify(p3IssuesOpen), DL_PORT_BASE_FEATURE: "4720" };
r = run(["node", path.join(HERE, "issues.mjs"), "ingest", "--json"], { env: p3OpenEnv });
r = run(["node", path.join(HERE, "classify-tier.mjs"), "classify"], { env: p3OpenEnv });
const p3ReadyOpenRun = run(["node", path.join(HERE, "issue-scheduler.mjs"), "ready", "--json"], { env: p3OpenEnv });
const p3ReadyOpen = parseJson(p3ReadyOpenRun.out, []);
const p3AfterDepEnv = {
  HARNESS_TEST_ISSUES: JSON.stringify(p3IssuesOpen.filter((it) => it.number !== 601)),
  DL_PORT_BASE_FEATURE: "4720",
};
r = run(["node", path.join(HERE, "issues.mjs"), "ingest", "--json"], { env: p3AfterDepEnv });
r = run(["node", path.join(HERE, "classify-tier.mjs"), "classify"], { env: p3AfterDepEnv });
const p3ReadyAfterRun = run(["node", path.join(HERE, "issue-scheduler.mjs"), "ready", "--json"], { env: p3AfterDepEnv });
const p3ReadyAfter = parseJson(p3ReadyAfterRun.out, []);
check(
  "feature-mode P3: dependency blocks until dep closes",
  p3ReadyOpenRun.status === 0 &&
    p3ReadyAfterRun.status === 0 &&
    !p3ReadyOpen.some((it) => Number(it.number) === 604) &&
    p3ReadyAfter.some((it) => Number(it.number) === 604),
  `${p3ReadyOpenRun.out}\n--- after #601 closed ---\n${p3ReadyAfterRun.out}`
);

r = run(["node", path.join(HERE, "issues.mjs"), "ingest", "--json"], { env: p3OpenEnv });
r = run(["node", path.join(HERE, "classify-tier.mjs"), "classify"], { env: p3OpenEnv });
const p3PlanRun = run(["node", path.join(HERE, "issue-scheduler.mjs"), "plan", "--k", "3", "--json"], { env: p3OpenEnv });
const p3Plan = parseJson(p3PlanRun.out, []);
const p3AreaKeys = p3Plan.map((it) => it.area || `issue:${it.number}`);
const p3AlphaCount = p3Plan.filter((it) => it.area === "alpha").length;
check(
  "feature-mode P3: area pre-filter selects disjoint areas",
  p3PlanRun.status === 0 &&
    p3Plan.length > 0 &&
    new Set(p3AreaKeys).size === p3AreaKeys.length &&
    p3AlphaCount <= 1 &&
    p3Plan.some((it) => Number(it.number) === 603),
  p3PlanRun.out
);
const p3Ports = p3Plan.map((it) => Number(it.port));
check(
  "feature-mode P3: port pool assigns distinct ports",
  p3PlanRun.status === 0 && p3Ports.every(Number.isFinite) && new Set(p3Ports).size === p3Ports.length,
  p3PlanRun.out
);

const p3AllocRun = run(["node", path.join(HERE, "issue-scheduler.mjs"), "alloc", "601", "--json"], { env: p3OpenEnv });
const p3Alloc = parseJson(p3AllocRun.out, {});
const p3Worktree = p3Alloc.worktree || path.join(sandbox, ".claude", "worktrees", "issue-601");
const p3InsideRun = fs.existsSync(p3Worktree) ? run(["git", "-C", p3Worktree, "rev-parse", "--is-inside-work-tree"]) : { status: 1, out: "" };
const p3BranchRun = fs.existsSync(p3Worktree) ? run(["git", "-C", p3Worktree, "branch", "--show-current"]) : { status: 1, out: "" };
check(
  "feature-mode P3: alloc creates an isolated worktree",
  p3AllocRun.status === 0 &&
    fs.existsSync(p3Worktree) &&
    p3InsideRun.status === 0 &&
    p3InsideRun.out.trim() === "true" &&
    p3BranchRun.out.trim() === "feat/issue-601" &&
    /^\.claude\/worktrees\/$/m.test(read(".gitignore")),
  `${p3AllocRun.out}\n${p3InsideRun.out}\n${p3BranchRun.out}\n${read(".gitignore")}`
);
const p3ReleaseRun = run(["node", path.join(HERE, "issue-scheduler.mjs"), "release", "601"], { env: p3OpenEnv });
const p3AllocStatePath = path.join(sandbox, ".claude/state/feature-worktrees.json");
const p3AllocState = fs.existsSync(p3AllocStatePath) ? parseJson(read(".claude/state/feature-worktrees.json"), {}) : {};
check(
  "feature-mode P3: release reclaims the worktree",
  p3ReleaseRun.status === 0 && !fs.existsSync(p3Worktree) && !p3AllocState["601"],
  `${p3ReleaseRun.out}\n${JSON.stringify(p3AllocState, null, 2)}`
);

// ── 13. feature-mode P3 run-round ───────────────────────────────────────────
const p3bBody = (outcome, area) =>
  [
    `- **Outcome**: ${outcome}`,
    `- **Surface**: ${SURFACE}/${area}`,
    `- **Falsifier**: feature file for ${area} is missing`,
    "- **Evidence**: `node --version`",
  ].join("\n");
const p3bIssues = [
  {
    number: 701,
    title: "P3b service A quick change",
    state: "open",
    labels: ["area:svc-a", "tier:0"],
    body: p3bBody("service A feature file exists", "svc-a"),
  },
  {
    number: 702,
    title: "P3b service B quick change",
    state: "open",
    labels: ["area:svc-b", "tier:0"],
    body: p3bBody("service B feature file exists", "svc-b"),
  },
];
write(
  "impl-feature-file.mjs",
  [
    'import fs from "node:fs";',
    'const task = process.argv.slice(2).join("\\n");',
    'const m = /#(\\d+)/.exec(task);',
    'if (!m) { console.error("missing issue number"); process.exit(1); }',
    'fs.writeFileSync(`feat-${m[1]}.txt`, `feature ${m[1]}\\n`);',
  ].join("\n") + "\n"
);
const p3bEnv = {
  HARNESS_TEST_ISSUES: JSON.stringify(p3bIssues),
  DL_PORT_BASE_FEATURE: "4820",
  MILESTONE_IMPLEMENT_CMD: `node ${JSON.stringify(path.join(sandbox, "impl-feature-file.mjs"))}`,
  MILESTONE_LIGHT_CHECK: "node --version",
  MILESTONE_AUDIT_PROBES_CMD: "node --version",
};
r = run(["node", path.join(HERE, "issues.mjs"), "ingest", "--json"], { env: p3bEnv });
r = run(["node", path.join(HERE, "classify-tier.mjs"), "classify"], { env: p3bEnv });
const p3bRun = run(["node", path.join(HERE, "issue-scheduler.mjs"), "run-round", "--k", "2", "--json"], { env: p3bEnv });
const p3bSummary = parseLeadingJson(p3bRun.out, {});
check(
  "feature-mode P3 run-round: both issues resolved in parallel worktrees",
  p3bRun.status === 0 &&
    p3bSummary.merged?.includes(701) &&
    p3bSummary.merged?.includes(702),
  p3bRun.out
);
const p3bPorts = (p3bSummary.planned || []).map((it) => Number(it.port));
check(
  "feature-mode P3 run-round: distinct ports assigned",
  p3bPorts.length === 2 && p3bPorts.every(Number.isFinite) && new Set(p3bPorts).size === 2,
  JSON.stringify(p3bSummary.planned || [], null, 2)
);
const p3bLog = run(["git", "log", "--oneline", "--", "feat-701.txt", "feat-702.txt"]);
check(
  "feature-mode P3 run-round: both branches merged to main",
  fs.existsSync(path.join(sandbox, "feat-701.txt")) &&
    fs.existsSync(path.join(sandbox, "feat-702.txt")) &&
    /feature #701:/.test(p3bLog.out) &&
    /feature #702:/.test(p3bLog.out),
  `${p3bLog.out}\n${fs.existsSync(path.join(sandbox, "feat-701.txt"))}\n${fs.existsSync(path.join(sandbox, "feat-702.txt"))}`
);
const p3bClosed = JSON.parse(read(".claude/state/feature-closed.json"));
check(
  "feature-mode P3 run-round: both issues closed",
  p3bClosed.includes(701) && p3bClosed.includes(702),
  JSON.stringify(p3bClosed)
);
const p3bAllocState = parseJson(read(".claude/state/feature-worktrees.json"), {});
check(
  "feature-mode P3 run-round: worktrees reclaimed",
  !fs.existsSync(path.join(sandbox, ".claude", "worktrees", "issue-701")) &&
    !fs.existsSync(path.join(sandbox, ".claude", "worktrees", "issue-702")) &&
    Object.keys(p3bAllocState).length === 0,
  JSON.stringify(p3bAllocState, null, 2)
);

// ── 14. feature-mode T2 full milestone machine ─────────────────────────────
ms("tick-ac", "AC-001");
git("add", "-A");
git("commit", "--allow-empty", "-m", "selftest: settle feature-mode fixtures before T2");

const featureT2IssueNumber = 801;
const featureT2IssueBody = [
  "- **Outcome**: the home page also shows a Reports section",
  `- **Surface**: ${SURFACE}`,
  "- **Falsifier**: the UNDER CONSTRUCTION placeholder is still served on the home page",
  "- **Evidence**: `node .claude/scripts/milestone.mjs probe AC-003`",
].join("\n");
const featureT2Env = {
  HARNESS_TEST_ISSUES: JSON.stringify([
    {
      number: featureT2IssueNumber,
      title: "Add Reports section",
      state: "open",
      labels: ["area:reports", "tier:2"],
      body: featureT2IssueBody,
    },
  ]),
  MILESTONE_T1_SERVE: "node server.mjs",
  MILESTONE_T1_CHECKS: JSON.stringify([{ path: "/", present: ["Reports"], absent: ["UNDER CONSTRUCTION"] }]),
  MILESTONE_IMPLEMENT_CMD: "node impl-reports.mjs",
  MILESTONE_LIGHT_CHECK: "node --version",
  MILESTONE_REVIEW_CMD: "node review-proof.mjs",
};
write(
  "impl-reports.mjs",
  `import fs from "node:fs";\nfs.writeFileSync("content.html", "<h1>Hello Dashboard</h1>\\n<a>Settings</a>\\n<section>Reports</section>\\n");\n`
);
write(
  "review-proof.mjs",
  [
    'import fs from "node:fs";',
    'import crypto from "node:crypto";',
    'import { spawnSync } from "node:child_process";',
    'const sh = (args) => spawnSync("git", args, { cwd: process.cwd(), encoding: "utf8" }).stdout.trim();',
    'const diff = sh(["diff", "HEAD", "--binary"]);',
    'const status = sh(["status", "--porcelain=v1", "-uall"]);',
    'const kind = process.env.MILESTONE_REVIEW_KIND || "branch";',
    'const proof = {',
    '  at: new Date().toISOString(),',
    '  scope: kind === "plan" ? "working-tree" : "branch",',
    '  kind,',
    '  rc: 0,',
    '  verdict: "approve",',
    '  treeHash: crypto.createHash("sha1").update(`${diff}\\0${status}`).digest("hex"),',
    '  head: sh(["rev-parse", "HEAD"]),',
    '  branch: sh(["branch", "--show-current"]),',
    '  engine: "selftest",',
    '  args: process.argv.slice(2).join(" "),',
    '  outputTail: "",',
    '};',
    'fs.mkdirSync(".claude/state", { recursive: true });',
    'fs.writeFileSync(".claude/state/codex-review-proof.json", JSON.stringify(proof, null, 2) + "\\n");',
  ].join("\n") + "\n"
);

r = run(["node", path.join(HERE, "issues.mjs"), "ingest", "--json"], { env: featureT2Env });
r = run(["node", path.join(HERE, "classify-tier.mjs"), "classify"], { env: featureT2Env });
const tieredT2 = JSON.parse(read(".claude/state/issue-tiers.json"));
check("feature-mode T2: classifies as T2", r.status === 0 && tieredT2.tiers[String(featureT2IssueNumber)]?.tier === "T2", r.out);

// The stub helpers written just above are untracked; commit them so the T2 drive's
// `milestone start` sees a clean tree (it refuses to cut a branch on a dirty tree).
// In real use the promotion commit already leaves the tree clean — this only settles
// the selftest's own fixture scripts.
git("add", "-A");
git("commit", "--allow-empty", "-m", "selftest: commit T2 stub scripts (clean tree for milestone start)");
const resolveT2Run = run(["node", path.join(HERE, "feature-resolve.mjs"), "resolve", String(featureT2IssueNumber), "--tier", "T2"], {
  env: featureT2Env,
});
const t2AcId = "AC-003";
const t2PromotionHashRun = git("log", "--all", "--grep", `feature #${featureT2IssueNumber}: promote ${t2AcId}`, "--format=%H", "-n", "1");
const t2PromotionHash = t2PromotionHashRun.out.trim().split(/\s+/)[0] || "";
const t2PromotionAcRun = t2PromotionHash ? git("show", `${t2PromotionHash}:docs/01_ACCEPTANCE_CRITERIA.md`) : { status: 1, out: "" };
const t2Probes = JSON.parse(read(".claude/acceptance-probes.json"));
const t2Product = read("docs/04_PRODUCT.md");
check(
  "feature-mode T2: promotes an UNTICKED AC into the spec",
  resolveT2Run.status === 0 &&
    /^- \[ \] \*\*AC-003\b/m.test(t2PromotionAcRun.out) &&
    t2Probes[t2AcId]?.checks?.some((c) => (c.present || []).includes("Reports")) &&
    /\| F-3 \| AC-003 \|/.test(t2Product),
  `${resolveT2Run.out}\n--- promotion commit ---\n${t2PromotionAcRun.out}\n--- probes ---\n${JSON.stringify(t2Probes[t2AcId] || null, null, 2)}`
);
const t2Milestone = JSON.parse(read(".claude/state/milestone.json"));
check(
  "feature-mode T2: drives milestone start→plan→implement→probe→branch→merge",
  resolveT2Run.status === 0 &&
    t2Milestone.phase === "merged" &&
    t2Milestone.goalRef === t2AcId &&
    t2Milestone.planReview?.verdict === "ok" &&
    t2Milestone.branchReview?.verdict === "ok" &&
    /T2 step log: .*milestone start -> plan gate -> implement -> commit -> probe -> branch gate -> merge/.test(resolveT2Run.out),
  `${resolveT2Run.out}\n${JSON.stringify(t2Milestone, null, 2)}`
);
check(
  "feature-mode T2: AC ticked only after live post-merge probe",
  /^- \[ \] \*\*AC-003\b/m.test(t2PromotionAcRun.out) &&
    /^- \[x\] \*\*AC-003\b/m.test(read("docs/01_ACCEPTANCE_CRITERIA.md")) &&
    /"tickedAc": "AC-003"/.test(resolveT2Run.out),
  resolveT2Run.out
);
r = ms("validate-docs");
const t2GoalProbe = ms("probe", "GOAL");
check(
  "feature-mode T2: validate-docs green + GOAL probe still passes",
  r.status === 0 && t2GoalProbe.status === 0,
  `${r.out}\n--- GOAL ---\n${t2GoalProbe.out}`
);
const closedAfterT2 = JSON.parse(read(".claude/state/feature-closed.json"));
check("feature-mode T2: issue closed", closedAfterT2.includes(featureT2IssueNumber), JSON.stringify(closedAfterT2));

// ── 15. feature-mode serial T0/T1 scheduler filter ─────────────────────────
const serialBody = (outcome) =>
  [
    `- **Outcome**: ${outcome}`,
    `- **Surface**: ${SURFACE}/serial-filter`,
    "- **Falsifier**: the feature-mode serial tier filter selects the wrong issue",
    "- **Evidence**: `node engine/scripts/issue-scheduler.mjs next --tiers T0,T1`",
  ].join("\n");
const serialT1IssueNumber = 901;
const serialT2IssueNumber = 902;
const serialTierEnv = {
  HARNESS_TEST_ISSUES: JSON.stringify([
    {
      number: serialT1IssueNumber,
      title: "Serial loop T1 auto-selectable change",
      state: "open",
      labels: ["area:serial-t1", "tier:1"],
      body: serialBody("the serial FEATURE_LOOP_K=1 path can pick a T1 issue"),
    },
    {
      number: serialT2IssueNumber,
      title: "Serial loop leaves T2 for full milestone",
      state: "open",
      labels: ["area:serial-t2", "tier:2"],
      body: serialBody("the serial FEATURE_LOOP_K=1 path leaves a T2 issue for the full milestone loop"),
    },
  ]),
};
r = run(["node", path.join(HERE, "issues.mjs"), "ingest", "--json"], { env: serialTierEnv });
r = run(["node", path.join(HERE, "classify-tier.mjs"), "classify"], { env: serialTierEnv });
const serialNextRun = run(["node", path.join(HERE, "issue-scheduler.mjs"), "next", "--tiers", "T0,T1"], { env: serialTierEnv });
const serialT2ReadyRun = run(["node", path.join(HERE, "issue-scheduler.mjs"), "ready", "--tier", "T2", "--json"], { env: serialTierEnv });
const serialT2Ready = parseJson(serialT2ReadyRun.out, []);
check(
  "feature-mode serial: next --tiers T0,T1 picks T1 and excludes T2",
  serialNextRun.status === 0 &&
    serialNextRun.out.trim() === String(serialT1IssueNumber) &&
    serialNextRun.out.trim() !== String(serialT2IssueNumber) &&
    serialT2ReadyRun.status === 0 &&
    serialT2Ready.some((it) => Number(it.number) === serialT2IssueNumber),
  `${serialNextRun.out}\n--- ready T2 ---\n${serialT2ReadyRun.out}`
);

// ── report ───────────────────────────────────────────────────────────────────
const failed = results.filter((x) => !x.ok);
console.log(`\nharness selftest: ${results.length - failed.length}/${results.length} checks passed${failed.length ? " — FAIL" : ""}`);
if (failed.length) {
  for (const f of failed) console.error(`  ✗ ${f.label}`);
  console.error(`sandbox kept for inspection: ${sandbox}`);
  process.exit(1);
}
fs.rmSync(sandbox, { recursive: true, force: true });
process.exit(0);
