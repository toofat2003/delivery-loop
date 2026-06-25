#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_DIR = process.env.CLAUDE_PROJECT_DIR || process.cwd();
const STATE_DIR = path.join(PROJECT_DIR, ".claude", "state");
const ISSUES_FILE = path.join(STATE_DIR, "issues.json");
const TIERS_FILE = path.join(STATE_DIR, "issue-tiers.json");
const CLOSED_FILE = path.join(STATE_DIR, "feature-closed.json");
const DEFAULT_IMPLEMENT = path.join(HERE, "codex-implement.sh");
const DEFAULT_REVIEW = path.join(HERE, "codex-review.sh");
const DEFAULT_MILESTONE = path.join(HERE, "milestone.mjs");
const DEFAULT_ACCEPTANCE_PROBE = path.join(HERE, "acceptance-probe.mjs");
const DEFAULT_SCHEDULER = path.join(HERE, "issue-scheduler.mjs");

function usage() {
  console.error(
    "usage: feature-resolve.mjs resolve <number> [--tier T0|T1|T2] [--dry-run] [--replan] | work <number> [--tier T0|T1|T2] [--worktree DIR] | merge <number> [--tier T0|T1|T2] [--worktree DIR] [--branch B]"
  );
  process.exit(1);
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function ensureStateDir() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  ensureStateDir();
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

function writeTextAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

function writeJsonAtomic(file, value) {
  writeTextAtomic(file, JSON.stringify(value, null, 2) + "\n");
}

function parseArgs(args, cmd) {
  const out = { number: null, tier: null, dryRun: false, replan: false, worktree: null, branch: null };
  const rest = [...args];
  out.number = Number(rest.shift());
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--tier") out.tier = normalizeTier(rest[++i]);
    else if (a === "--dry-run" && cmd === "resolve") out.dryRun = true;
    else if (a === "--replan" && cmd === "resolve") out.replan = true;
    else if (a === "--worktree" && (cmd === "work" || cmd === "merge")) out.worktree = path.resolve(rest[++i]);
    else if (a === "--branch" && cmd === "merge") out.branch = String(rest[++i] || "");
    else usage();
  }
  if (!Number.isFinite(out.number)) usage();
  return out;
}

function normalizeTier(value) {
  if (value == null) return null;
  const v = String(value).toUpperCase();
  if (/^[012]$/.test(v)) return `T${v}`;
  return v;
}

function findIssue(number) {
  const issues = readJson(ISSUES_FILE, { issues: [] }).issues || [];
  return issues.find((it) => Number(it.number) === Number(number)) || null;
}

function resolveTier(number, override) {
  if (override) return override;
  const tiers = readJson(TIERS_FILE, { tiers: {} }).tiers || {};
  return normalizeTier(tiers[String(number)]?.tier);
}

function taskText(issue, tier = "T0") {
  const tierLine =
    tier === "T1"
      ? "Tier: T1 Light-probe. Satisfy the issue's observable behavior without editing product acceptance docs or the product probe registry; the resolver promotes the probe after the live gate passes."
      : tier === "T2"
        ? "Tier: T2 Full loop. Satisfy the promoted product acceptance criterion through the milestone plan, implement, live probe, branch review, and merge gates."
      : "Tier: T0 Quick. Do not add new acceptance criteria, probes, or review gates for this issue.";
  return [
    `Resolve feature-mode issue #${issue.number}: ${issue.title}`,
    "",
    tierLine,
    "",
    "Acceptance contract from the issue:",
    `- Outcome: ${issue.ac?.outcome || ""}`,
    `- Surface: ${issue.ac?.surface || ""}`,
    `- Falsifier: ${issue.ac?.falsifier || ""}`,
    `- Evidence: ${issue.ac?.evidence || ""}`,
    "",
    `Labels: ${(issue.labels || []).join(", ") || "(none)"}`,
    `Depends-on: ${(issue.dependsOn || []).map((n) => `#${n}`).join(", ") || "(none)"}`,
  ].join("\n");
}

function childEnv(extraEnv = {}) {
  const env = { ...process.env, CLAUDE_PROJECT_DIR: PROJECT_DIR };
  for (const [key, value] of Object.entries(extraEnv)) {
    if (value === undefined || value === null) delete env[key];
    else env[key] = String(value);
  }
  return env;
}

function runShellWithArgs(label, command, args = [], extraEnv = {}) {
  console.log(`▶ ${label}`);
  const res = spawnSync("/bin/sh", ["-c", `${command} "$@"`, "feature-resolve", ...args], {
    cwd: PROJECT_DIR,
    env: childEnv(extraEnv),
    encoding: "utf8",
  });
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  if (res.status !== 0) {
    console.error(`✗ ${label} failed with exit ${res.status ?? 1}`);
    return res.status ?? 1;
  }
  console.log(`✓ ${label}`);
  return 0;
}

function runShell(label, command, extraEnv = {}) {
  console.log(`▶ ${label}`);
  const res = spawnSync("/bin/sh", ["-c", command], {
    cwd: PROJECT_DIR,
    env: childEnv(extraEnv),
    encoding: "utf8",
  });
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  if (res.status !== 0) {
    console.error(`✗ ${label} failed with exit ${res.status ?? 1}`);
    return res.status ?? 1;
  }
  console.log(`✓ ${label}`);
  return 0;
}

function runProbe(label, scopedProbesFile) {
  console.log(`▶ ${label}`);
  const res = spawnSync("node", [DEFAULT_ACCEPTANCE_PROBE, "GOAL", "--no-record"], {
    cwd: PROJECT_DIR,
    env: childEnv({ MILESTONE_PROBES_FILE: scopedProbesFile }),
    encoding: "utf8",
  });
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  console.log(`${res.status === 0 ? "✓" : "✗"} ${label} exit ${res.status ?? 1}`);
  return { ok: (res.status ?? 1) === 0, status: res.status ?? 1 };
}

function runGit(args, opts = {}) {
  const res = spawnSync("git", args, {
    cwd: opts.cwd || PROJECT_DIR,
    env: childEnv(opts.env || {}),
    encoding: "utf8",
  });
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  return res.status ?? 1;
}

function runGitQuiet(args, opts = {}) {
  return spawnSync("git", args, {
    cwd: opts.cwd || PROJECT_DIR,
    env: childEnv(opts.env || {}),
    encoding: "utf8",
  });
}

function runMilestone(label, args, extraEnv = {}) {
  console.log(`▶ ${label}: milestone ${args.join(" ")}`);
  const res = spawnSync("node", [DEFAULT_MILESTONE, ...args], {
    cwd: PROJECT_DIR,
    env: childEnv(extraEnv),
    encoding: "utf8",
  });
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  if (res.status !== 0) {
    console.error(`✗ T2 gate failed at ${label} (exit ${res.status ?? 1})`);
    return res.status ?? 1;
  }
  console.log(`✓ ${label}`);
  return 0;
}

function commitWork(issue, tier) {
  let rc = runGit(["add", "-A"]);
  if (rc !== 0) return rc;
  rc = runGit(["commit", "--allow-empty", "-m", `feature #${issue.number} (${tier}): ${issue.title}`]);
  if (rc !== 0) return rc;
  console.log(`✓ committed work for #${issue.number} (${tier})`);
  return 0;
}

function runLightCheck() {
  if (process.env.MILESTONE_LIGHT_CHECK) {
    return runShell("light-check", process.env.MILESTONE_LIGHT_CHECK);
  }
  console.log("- light-check skipped: MILESTONE_LIGHT_CHECK is not set");
  return 0;
}

function runAuditProbes() {
  const audit = process.env.MILESTONE_AUDIT_PROBES_CMD || `node ${shellQuote(DEFAULT_MILESTONE)} audit-probes`;
  const rc = runShell("audit-probes", audit, { MILESTONE_PROBES_FILE: undefined });
  if (rc !== 0) return rc;
  console.log("✓ audit-probes ran green");
  return 0;
}

function releaseIssue(number) {
  console.log(`▶ release worktree #${number}`);
  const res = spawnSync("node", [DEFAULT_SCHEDULER, "release", String(number)], {
    cwd: PROJECT_DIR,
    env: childEnv(),
    encoding: "utf8",
  });
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  if (res.status !== 0) {
    console.error(`✗ release worktree #${number} failed with exit ${res.status ?? 1}`);
    return res.status ?? 1;
  }
  console.log(`✓ released worktree #${number}`);
  return 0;
}

function recordTestClosure(number) {
  const closed = readJson(CLOSED_FILE, []);
  const next = Array.isArray(closed) ? closed.map(Number) : [];
  if (!next.includes(Number(number))) next.push(Number(number));
  writeJson(CLOSED_FILE, next);
}

function closeIssue(number, dryRun) {
  if (process.env.HARNESS_TEST_ISSUES) {
    console.log("▶ close issue (test sink)");
    recordTestClosure(number);
    console.log(`✓ recorded test closure for #${number}`);
    return 0;
  }
  if (dryRun) {
    console.log(`- dry-run: would close issue #${number}`);
    return 0;
  }
  const command = process.env.MILESTONE_TEA_CLOSE_CMD || "tea issues close";
  return runShellWithArgs(`close issue #${number}`, command, [String(number)]);
}

function resolveT0(issue, opts) {
  console.log(`feature-resolve: #${issue.number} T0 start`);
  const implement = process.env.MILESTONE_IMPLEMENT_CMD || shellQuote(DEFAULT_IMPLEMENT);
  let rc = runShellWithArgs("implement", implement, [taskText(issue, "T0")]);
  if (rc !== 0) return rc;

  if (process.env.MILESTONE_LIGHT_CHECK) {
    rc = runShell("light-check", process.env.MILESTONE_LIGHT_CHECK);
    if (rc !== 0) return rc;
  } else {
    console.log("- light-check skipped: MILESTONE_LIGHT_CHECK is not set");
  }

  const audit = process.env.MILESTONE_AUDIT_PROBES_CMD || `node ${shellQuote(DEFAULT_MILESTONE)} audit-probes`;
  rc = runShell("audit-probes", audit);
  if (rc !== 0) return rc;
  console.log("✓ audit-probes ran green");

  console.log("- P1: leaving working-tree changes in place");
  rc = closeIssue(issue.number, opts.dryRun);
  if (rc !== 0) return rc;
  console.log(`feature-resolve: #${issue.number} T0 complete`);
  return 0;
}

function productDocsDir() {
  return process.env.MILESTONE_AI_DOCS || "docs";
}

function productRegistryFile() {
  return path.join(PROJECT_DIR, ".claude", "acceptance-probes.json");
}

function productAcceptanceFile() {
  return path.join(PROJECT_DIR, productDocsDir(), "01_ACCEPTANCE_CRITERIA.md");
}

function productDefinitionFile() {
  return path.join(PROJECT_DIR, productDocsDir(), "04_PRODUCT.md");
}

function parseChecksOverride(raw) {
  if (!raw) return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(`MILESTONE_T1_CHECKS is not valid JSON: ${e.message}`);
  }
  const checks = Array.isArray(parsed) ? parsed : parsed?.checks;
  if (!Array.isArray(checks) || !checks.length) {
    throw new Error("MILESTONE_T1_CHECKS must be a non-empty JSON array, or an object with a non-empty checks array");
  }
  return checks.map((check, index) => {
    const pathValue = typeof check.path === "string" && check.path ? check.path : "/";
    const present = Array.isArray(check.present) ? check.present.map(String) : [];
    const absent = Array.isArray(check.absent) ? check.absent.map(String) : [];
    if (!present.length) throw new Error(`MILESTONE_T1_CHECKS[${index}] must include present[]`);
    if (!absent.length) throw new Error(`MILESTONE_T1_CHECKS[${index}] must include absent[]`);
    return { path: pathValue, present, absent };
  });
}

function pathFromSurface(surface) {
  try {
    const u = new URL(surface);
    return u.pathname && u.pathname !== "/" ? u.pathname : "/";
  } catch {
    return "/";
  }
}

function readProductRegistry() {
  return readJson(productRegistryFile(), {});
}

function defaultServe(issue) {
  if (process.env.MILESTONE_T1_SERVE) return process.env.MILESTONE_T1_SERVE;
  const registry = readProductRegistry();
  const issueSurface = String(issue.ac?.surface || "").trim();
  const bySurface = Object.values(registry).find(
    (spec) => spec && typeof spec === "object" && String(spec.surface || "").trim() === issueSurface && String(spec.serve || "").trim()
  );
  return bySurface?.serve || registry.GOAL?.serve || "";
}

function buildScopedProbe(issue) {
  const ac = issue.ac || {};
  for (const field of ["outcome", "surface", "falsifier"]) {
    if (!String(ac[field] || "").trim()) throw new Error(`issue #${issue.number} is missing AC ${field}`);
  }
  const checks =
    parseChecksOverride(process.env.MILESTONE_T1_CHECKS) || [
      {
        path: pathFromSurface(ac.surface),
        present: [String(ac.outcome).trim()],
        absent: [String(ac.falsifier).trim()],
      },
    ];
  const probe = {
    outcome: String(ac.outcome).trim(),
    surface: String(ac.surface).trim(),
    falsifier: String(ac.falsifier).trim(),
    checks,
  };
  const serve = defaultServe(issue);
  if (serve) probe.serve = serve;
  return probe;
}

function writeScopedProbe(issue, probe) {
  ensureStateDir();
  const file = path.join(STATE_DIR, `issue-${issue.number}-probes.json`);
  writeJsonAtomic(file, { GOAL: probe });
  return file;
}

function writeScopedProbeTo(file, probe) {
  writeJsonAtomic(file, { GOAL: probe });
  return file;
}

function nextAcId(acText) {
  let max = 0;
  for (const m of acText.matchAll(/\bAC-(\d+)\b/g)) max = Math.max(max, Number(m[1]));
  return `AC-${String(max + 1).padStart(3, "0")}`;
}

function nextFeatureId(productText) {
  let max = 0;
  for (const m of productText.matchAll(/\*\*F-(\d+)\b/g)) max = Math.max(max, Number(m[1]));
  return `F-${max + 1}`;
}

function appendAcBlock(acText, acId, issue, probe, opts = {}) {
  const tick = opts.ticked === false ? " " : "x";
  const block = [
    "",
    `- [${tick}] **${acId} (feature issue #${issue.number})**`,
    `  - **Outcome**: ${probe.outcome}`,
    `  - **Surface**: ${probe.surface}`,
    `  - **Falsifier**: ${probe.falsifier}`,
    `  - **Evidence**: \`node .claude/scripts/milestone.mjs probe ${acId}\``,
  ].join("\n");
  return `${acText.replace(/\s*$/, "\n")}${block}\n`;
}

function appendMvpFeature(productText, featureId, issue, probe) {
  const line = `- **${featureId}**: ${probe.outcome} — 根拠: feature issue #${issue.number}\n`;
  const heading = /^###\s+MVP必須[^\n]*\n/m.exec(productText);
  if (!heading) {
    return `${productText.replace(/\s*$/, "\n")}## 機能リスト\n### MVP必須\n${line}`;
  }
  const start = heading.index + heading[0].length;
  const rest = productText.slice(start);
  const nextHeading = /^#{2,3}\s+/m.exec(rest);
  const insertAt = nextHeading ? start + nextHeading.index : productText.length;
  const before = productText.slice(0, insertAt).replace(/\s*$/, "\n");
  const after = productText.slice(insertAt).replace(/^\n*/, "");
  return `${before}${line}${after ? `\n${after}` : ""}`;
}

function appendDerivationRow(productText, featureId, acId) {
  const sectionRe = /##\s*導出マッピング[^\n]*\n([\s\S]*?)(?=\n##\s|\s*$)/;
  const m = sectionRe.exec(productText);
  const row = `| ${featureId} | ${acId} |\n`;
  if (!m) {
    return `${productText.replace(/\s*$/, "\n")}## 導出マッピング\n| 項目 | AC |\n|---|---|\n${row}`;
  }
  const insertAt = m.index + m[0].length;
  const before = productText.slice(0, insertAt).replace(/\s*$/, "\n");
  const after = productText.slice(insertAt).replace(/^\n*/, "");
  return `${before}${row}${after ? `\n${after}` : ""}`;
}

function promoteProbe(issue, probe, opts = {}) {
  const registryFile = productRegistryFile();
  const acFile = productAcceptanceFile();
  const productFile = productDefinitionFile();
  const registry = readJson(registryFile, {});
  const acText = fs.readFileSync(acFile, "utf8");
  const productText = fs.readFileSync(productFile, "utf8");
  const acId = nextAcId(acText);
  if (registry[acId]) throw new Error(`${acId} already exists in ${registryFile}`);
  const featureId = nextFeatureId(productText);
  const promotedProbe = JSON.parse(JSON.stringify(probe));
  registry[acId] = promotedProbe;
  const nextAcText = appendAcBlock(acText, acId, issue, promotedProbe, { ticked: opts.ticked !== false });
  const withFeature = appendMvpFeature(productText, featureId, issue, promotedProbe);
  const nextProductText = appendDerivationRow(withFeature, featureId, acId);

  writeJsonAtomic(registryFile, registry);
  writeTextAtomic(acFile, nextAcText);
  writeTextAtomic(productFile, nextProductText);
  return { acId, featureId };
}

function resolveT1(issue, opts) {
  console.log(`feature-resolve: #${issue.number} T1 start`);
  const stepLog = [];
  const mark = (step) => {
    stepLog.push(step);
    console.log(`T1 step: ${step}`);
  };
  let scopedFile = null;
  try {
    mark("build scoped probe");
    const scopedProbe = buildScopedProbe(issue);
    scopedFile = writeScopedProbe(issue, scopedProbe);
    console.log(`scoped probes registry: ${scopedFile}`);

    mark("red-first scoped probe");
    let probe = runProbe("red-first probe", scopedFile);
    if (probe.ok) {
      console.error("BLOCKED (RED-FIRST): T1 scoped probe already passes before implementation.");
      return 2;
    }
    if (probe.status !== 2) {
      console.error(`T1 red-first probe could not run cleanly (exit ${probe.status}); expected acceptance failure exit 2.`);
      return probe.status || 1;
    }
    console.log("✓ T1 red-first probe is RED");

    mark("implement");
    const implement = process.env.MILESTONE_IMPLEMENT_CMD || shellQuote(DEFAULT_IMPLEMENT);
    let rc = runShellWithArgs("implement", implement, [taskText(issue, "T1")]);
    if (rc !== 0) return rc;

    mark("light-check");
    if (process.env.MILESTONE_LIGHT_CHECK) {
      rc = runShell("light-check", process.env.MILESTONE_LIGHT_CHECK);
      if (rc !== 0) return rc;
    } else {
      console.log("- light-check skipped: MILESTONE_LIGHT_CHECK is not set");
    }

    mark("probe live");
    probe = runProbe("live scoped probe", scopedFile);
    if (!probe.ok) {
      console.error(`T1 live probe failed with exit ${probe.status}`);
      return probe.status || 1;
    }
    console.log("✓ T1 live probe passed");

    mark("review");
    const review = process.env.MILESTONE_REVIEW_CMD || shellQuote(DEFAULT_REVIEW);
    rc = runShellWithArgs("review", review, [
      "--scope",
      "branch",
      `Review feature-mode T1 issue #${issue.number}. Require the scoped probe to pass live and the implementation to satisfy: ${scopedProbe.outcome}`,
    ]);
    if (rc !== 0) return rc;

    mark("promote probe");
    const promotion = promoteProbe(issue, scopedProbe);
    console.log(`✓ promoted T1 probe as ${promotion.acId} (${promotion.featureId})`);

    mark("validate-docs");
    rc = runShell("validate-docs", `node ${shellQuote(DEFAULT_MILESTONE)} validate-docs`, {
      MILESTONE_PROBES_FILE: undefined,
    });
    if (rc !== 0) return rc;

    mark("post-merge audit-probes");
    const audit = process.env.MILESTONE_AUDIT_PROBES_CMD || `node ${shellQuote(DEFAULT_MILESTONE)} audit-probes`;
    rc = runShell("audit-probes", audit, { MILESTONE_PROBES_FILE: undefined });
    if (rc !== 0) return rc;
    console.log("✓ audit-probes ran green");

    mark("close issue");
    rc = closeIssue(issue.number, opts.dryRun);
    if (rc !== 0) return rc;

    console.log(`feature-resolve: #${issue.number} T1 complete`);
    console.log(`feature-resolve T1 step log: ${stepLog.join(" -> ")}`);
    return 0;
  } catch (e) {
    console.error(`feature-resolve T1 failed: ${e.message}`);
    return 1;
  } finally {
    if (scopedFile) {
      try {
        fs.rmSync(scopedFile, { force: true });
        console.log(`✓ cleaned scoped probes registry: ${scopedFile}`);
      } catch (e) {
        console.error(`could not clean scoped probes registry ${scopedFile}: ${e.message}`);
      }
    }
  }
}

function issueTierVerdict(number) {
  const tiers = readJson(TIERS_FILE, { tiers: {} }).tiers || {};
  return tiers[String(number)] || null;
}

function issueTextTripsContractHeuristic(issue) {
  const text = [
    issue.title,
    issue.body,
    issue.ac?.outcome,
    issue.ac?.surface,
    issue.ac?.falsifier,
    issue.ac?.evidence,
    (issue.labels || []).join(" "),
  ]
    .filter(Boolean)
    .join("\n");
  return /\b(non[- ]?goal|00_GOAL|contract|invariant|replan)\b|非ゴール|契約|不変/i.test(text);
}

function warnIfReplanMayBeRequired(issue) {
  const verdict = issueTierVerdict(issue.number);
  if (verdict?.needs_adversarial === true || issueTextTripsContractHeuristic(issue)) {
    console.log(`issue #${issue.number} may touch a Non-Goal/00_GOAL invariant — replan may be required`);
  }
}

function t2PlanText(issue, acId, featureId, probe) {
  return [
    `# Plan ${issue.number} / ${acId}`,
    "",
    `Milestone goal: ${acId} promoted from feature issue #${issue.number}.`,
    "",
    "## Acceptance",
    `- Outcome: ${probe.outcome}`,
    `- Surface: ${probe.surface}`,
    `- Falsifier: ${probe.falsifier}`,
    `- Product mapping: ${featureId} -> ${acId}`,
    "",
    "## Implementation plan",
    "- Update the real product surface so the Outcome needle is present.",
    "- Preserve existing GOAL and checked AC behavior while removing the Falsifier.",
    `- Run \`node .claude/scripts/milestone.mjs probe ${acId}\` and proceed through branch review before merge.`,
    "",
  ].join("\n");
}

function writeT2Plan(id, issue, acId, featureId, probe) {
  const rel = path.join(productDocsDir(), "plans", `${id}.md`);
  const file = path.join(PROJECT_DIR, rel);
  writeTextAtomic(file, t2PlanText(issue, acId, featureId, probe));
  console.log(`✓ wrote plan ${rel}`);
}

function runT2Review(kind, issue, acId, extraFocus) {
  const review = process.env.MILESTONE_REVIEW_CMD || shellQuote(DEFAULT_REVIEW);
  const scope = kind === "plan" ? "working-tree" : "branch";
  const focus =
    kind === "plan"
      ? `Review the plan for feature-mode T2 issue #${issue.number} against ${acId}, docs/00_GOAL.md, and docs/04_PRODUCT.md. Require the plan to reach the full Outcome on the real Surface without narrowing the AC.`
      : `Review the completed branch for feature-mode T2 issue #${issue.number} against ${acId}. Require the live probe to pass and existing product contracts to remain intact.`;
  return runShellWithArgs(`${kind} review`, review, ["--scope", scope, extraFocus || focus], {
    MILESTONE_REVIEW_KIND: kind,
  });
}

function driveT2PlanGate(issue, id, acId, featureId, probe) {
  writeT2Plan(id, issue, acId, featureId, probe);
  let rc = runMilestone("review-plan", ["review-plan"]);
  if (rc !== 0) return rc;
  rc = runT2Review("plan", issue, acId);
  if (rc !== 0) return rc;
  return runMilestone("plan-ok", ["plan-ok"]);
}

function resolveT2(issue, opts) {
  console.log(`feature-resolve: #${issue.number} T2 start`);
  const stepLog = [];
  const mark = (step) => {
    stepLog.push(step);
    console.log(`T2 step: ${step}`);
  };
  try {
    warnIfReplanMayBeRequired(issue);

    mark("build product probe");
    const probe = buildScopedProbe(issue);

    mark("promote unticked AC");
    const promotion = promoteProbe(issue, probe, { ticked: false });
    console.log(`✓ promoted T2 probe as unticked ${promotion.acId} (${promotion.featureId})`);

    mark("validate-docs");
    let rc = runMilestone("validate-docs", ["validate-docs"], { MILESTONE_PROBES_FILE: undefined });
    if (rc !== 0) return rc;

    mark("commit promotion");
    rc = commitPromotion(issue, promotion);
    if (rc !== 0) return rc;

    const id = `issue-${issue.number}`;
    mark("milestone start");
    rc = runMilestone("start", ["start", id, "--goal", promotion.acId]);
    if (rc !== 0) return rc;

    mark("plan gate");
    rc = driveT2PlanGate(issue, id, promotion.acId, promotion.featureId, probe);
    if (rc !== 0) return rc;

    if (opts.replan) {
      mark("replan");
      rc = runMilestone("replan", ["replan"]);
      if (rc !== 0) return rc;
      rc = driveT2PlanGate(issue, id, promotion.acId, promotion.featureId, probe);
      if (rc !== 0) return rc;
    }

    mark("implement");
    rc = runMilestone("implement", ["implement"]);
    if (rc !== 0) return rc;
    const implement = process.env.MILESTONE_IMPLEMENT_CMD || shellQuote(DEFAULT_IMPLEMENT);
    rc = runShellWithArgs("implement", implement, [taskText(issue, "T2")]);
    if (rc !== 0) return rc;

    mark("commit");
    rc = runMilestone("commit", ["commit"]);
    if (rc !== 0) return rc;
    rc = runGit(["add", "-A"]);
    if (rc !== 0) return rc;
    rc = runGit(["commit", "--allow-empty", "-m", `${id}: implement ${promotion.acId}`]);
    if (rc !== 0) return rc;

    mark("probe");
    rc = runMilestone("probe", ["probe", promotion.acId]);
    if (rc !== 0) return rc;

    mark("branch gate");
    rc = runMilestone("branch-review", ["branch-review"]);
    if (rc !== 0) return rc;
    rc = runT2Review("branch", issue, promotion.acId);
    if (rc !== 0) return rc;
    rc = runMilestone("branch-ok", ["branch-ok"]);
    if (rc !== 0) return rc;

    mark("merge");
    rc = runMilestone("merge", ["merge"]);
    if (rc !== 0) return rc;

    mark("close issue");
    rc = closeIssue(issue.number, opts.dryRun);
    if (rc !== 0) return rc;

    console.log(`feature-resolve: #${issue.number} T2 complete`);
    console.log(`feature-resolve T2 step log: ${stepLog.join(" -> ")}`);
    return 0;
  } catch (e) {
    console.error(`feature-resolve T2 failed: ${e.message}`);
    return 1;
  }
}

function resolve(number, opts) {
  const issue = findIssue(number);
  if (!issue) {
    console.error(`issue #${number} not found in ${ISSUES_FILE}`);
    return 1;
  }
  if (!issue.loopReady) {
    console.error(`issue #${number} is not loop-ready: ${issue.rejectReason || "unknown reason"}`);
    return 1;
  }
  const tier = resolveTier(number, opts.tier);
  if (!tier) {
    console.error(`no tier found for issue #${number}; run classify-tier.mjs classify or pass --tier`);
    return 1;
  }
  if (tier === "T0") return resolveT0(issue, opts);
  if (tier === "T1") {
    return resolveT1(issue, opts);
  }
  if (tier === "T2") {
    return resolveT2(issue, opts);
  }
  console.error(`unsupported tier for issue #${number}: ${tier}`);
  return 1;
}

function workT0(issue) {
  console.log(`feature-resolve: #${issue.number} T0 work start`);
  const implement = process.env.MILESTONE_IMPLEMENT_CMD || shellQuote(DEFAULT_IMPLEMENT);
  let rc = runShellWithArgs("implement", implement, [taskText(issue, "T0")]);
  if (rc !== 0) return rc;
  rc = runLightCheck();
  if (rc !== 0) return rc;
  rc = commitWork(issue, "T0");
  if (rc !== 0) return rc;
  console.log(`feature-resolve: #${issue.number} T0 work complete`);
  return 0;
}

function workT1(issue) {
  console.log(`feature-resolve: #${issue.number} T1 work start`);
  let scopedFile = null;
  try {
    const scopedProbe = buildScopedProbe(issue);
    scopedFile = process.env.MILESTONE_PROBES_FILE
      ? path.resolve(PROJECT_DIR, process.env.MILESTONE_PROBES_FILE)
      : path.join(STATE_DIR, `issue-${issue.number}-probes.json`);
    writeScopedProbeTo(scopedFile, scopedProbe);
    console.log(`scoped probes registry: ${scopedFile}`);

    let probe = runProbe("red-first probe", scopedFile);
    if (probe.ok) {
      console.error("BLOCKED (RED-FIRST): T1 scoped probe already passes before implementation.");
      return 2;
    }
    if (probe.status !== 2) {
      console.error(`T1 red-first probe could not run cleanly (exit ${probe.status}); expected acceptance failure exit 2.`);
      return probe.status || 1;
    }
    console.log("✓ T1 red-first probe is RED");

    const implement = process.env.MILESTONE_IMPLEMENT_CMD || shellQuote(DEFAULT_IMPLEMENT);
    let rc = runShellWithArgs("implement", implement, [taskText(issue, "T1")]);
    if (rc !== 0) return rc;

    rc = runLightCheck();
    if (rc !== 0) return rc;

    probe = runProbe("live scoped probe", scopedFile);
    if (!probe.ok) {
      console.error(`T1 live probe failed with exit ${probe.status}`);
      return probe.status || 1;
    }
    console.log("✓ T1 live probe passed");

    const review = process.env.MILESTONE_REVIEW_CMD || shellQuote(DEFAULT_REVIEW);
    rc = runShellWithArgs("review", review, [
      "--scope",
      "branch",
      `Review feature-mode T1 issue #${issue.number}. Require the scoped probe to pass live and the implementation to satisfy: ${scopedProbe.outcome}`,
    ]);
    if (rc !== 0) return rc;

    rc = commitWork(issue, "T1");
    if (rc !== 0) return rc;
    console.log(`feature-resolve: #${issue.number} T1 work complete`);
    return 0;
  } catch (e) {
    console.error(`feature-resolve T1 work failed: ${e.message}`);
    return 1;
  } finally {
    if (scopedFile) {
      try {
        fs.rmSync(scopedFile, { force: true });
        console.log(`✓ cleaned scoped probes registry: ${scopedFile}`);
      } catch (e) {
        console.error(`could not clean scoped probes registry ${scopedFile}: ${e.message}`);
      }
    }
  }
}

function work(number, opts) {
  const issue = findIssue(number);
  if (!issue) {
    console.error(`issue #${number} not found in ${ISSUES_FILE}`);
    return 1;
  }
  if (!issue.loopReady) {
    console.error(`issue #${number} is not loop-ready: ${issue.rejectReason || "unknown reason"}`);
    return 1;
  }
  const tier = resolveTier(number, opts.tier);
  if (!tier) {
    console.error(`no tier found for issue #${number}; run classify-tier.mjs classify or pass --tier`);
    return 1;
  }
  if (tier === "T0") return workT0(issue);
  if (tier === "T1") return workT1(issue);
  if (tier === "T2") {
    console.log("TODO: tier not yet implemented — Phase 4");
    return 0;
  }
  console.error(`unsupported tier for issue #${number}: ${tier}`);
  return 1;
}

function branchName(number) {
  return `feat/issue-${Number(number)}`;
}

function mergeConflictCleanup() {
  runGitQuiet(["merge", "--abort"]);
  runGitQuiet(["reset", "--merge"]);
}

function mergeBranch(issue, branch) {
  console.log(`▶ merge branch ${branch}`);
  const res = runGitQuiet(["merge", "--squash", branch]);
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  if (res.status !== 0) {
    const out = `${res.stdout || ""}\n${res.stderr || ""}`;
    mergeConflictCleanup();
    if (/CONFLICT|Automatic merge failed|conflict/i.test(out)) {
      console.error(`optimistic conflict on #${issue.number} — needs rebase+retry`);
      return 3;
    }
    console.error(`✗ merge branch ${branch} failed with exit ${res.status ?? 1}`);
    return res.status ?? 1;
  }
  const rc = runGit(["commit", "--allow-empty", "-m", `feature #${issue.number}: ${issue.title}`]);
  if (rc !== 0) return rc;
  console.log(`✓ merged branch ${branch}`);
  return 0;
}

function commitPromotion(issue, promotion) {
  let rc = runGit(["add", productRegistryFile(), productAcceptanceFile(), productDefinitionFile()]);
  if (rc !== 0) return rc;
  rc = runGit(["commit", "-m", `feature #${issue.number}: promote ${promotion.acId}`]);
  if (rc !== 0) return rc;
  console.log(`✓ committed promotion for #${issue.number} as ${promotion.acId}`);
  return 0;
}

function mergeResolved(number, opts) {
  const issue = findIssue(number);
  if (!issue) {
    console.error(`issue #${number} not found in ${ISSUES_FILE}`);
    return 1;
  }
  if (!issue.loopReady) {
    console.error(`issue #${number} is not loop-ready: ${issue.rejectReason || "unknown reason"}`);
    return 1;
  }
  const tier = resolveTier(number, opts.tier);
  if (!tier) {
    console.error(`no tier found for issue #${number}; run classify-tier.mjs classify or pass --tier`);
    return 1;
  }
  if (tier === "T2") {
    console.log("TODO: tier not yet implemented — Phase 4");
    return 0;
  }
  if (tier !== "T0" && tier !== "T1") {
    console.error(`unsupported tier for issue #${number}: ${tier}`);
    return 1;
  }

  const branch = opts.branch || branchName(number);
  let rc = mergeBranch(issue, branch);
  if (rc !== 0) return rc;

  if (tier === "T1") {
    try {
      const scopedProbe = buildScopedProbe(issue);
      const promotion = promoteProbe(issue, scopedProbe);
      console.log(`✓ promoted T1 probe as ${promotion.acId} (${promotion.featureId})`);
      rc = commitPromotion(issue, promotion);
      if (rc !== 0) return rc;
    } catch (e) {
      console.error(`feature-resolve T1 promotion failed: ${e.message}`);
      return 1;
    }
  }

  rc = runAuditProbes();
  if (rc !== 0) return rc;

  rc = closeIssue(issue.number, false);
  if (rc !== 0) return rc;

  rc = releaseIssue(issue.number);
  if (rc !== 0) return rc;

  console.log(`feature-resolve: #${issue.number} ${tier} merge complete`);
  return 0;
}

const [cmd, ...rest] = process.argv.slice(2);
if (cmd !== "resolve" && cmd !== "work" && cmd !== "merge") usage();
const opts = parseArgs(rest, cmd);
if (cmd === "resolve") process.exit(resolve(opts.number, opts));
if (cmd === "work") process.exit(work(opts.number, opts));
process.exit(mergeResolved(opts.number, opts));
