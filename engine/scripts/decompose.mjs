#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TIMEOUT_EXEC = path.join(HERE, "timeout-exec.mjs");
const PROJECT_DIR = process.env.CLAUDE_PROJECT_DIR || process.cwd();
const STATE_DIR = path.join(PROJECT_DIR, ".claude", "state");
const ISSUES_FILE = path.join(STATE_DIR, "issues.json");
const TIERS_FILE = path.join(STATE_DIR, "issue-tiers.json");
const DECOMP_FILE = path.join(STATE_DIR, "decompositions.json");
const CREATED_FILE = path.join(STATE_DIR, "feature-created-issues.json");
const CLOSED_FILE = path.join(STATE_DIR, "feature-closed.json");
const PROMPT_FILE = path.join(HERE, "..", "prompts", "decompose.md");

// spawnSync({ timeout }) only sends SIGTERM to the direct child — if it catches
// the signal or has grandchildren, spawnSync blocks forever.  This helper routes
// through timeout-exec.mjs which spawns in a dedicated process group and sends
// SIGKILL to the whole group on timeout.
function timedSpawnSync(cmd, args, opts = {}) {
  const { timeout, input, ...rest } = opts;
  if (!timeout) return spawnSync(cmd, args, { ...rest, input });
  const wrapperArgs = [TIMEOUT_EXEC, String(timeout)];
  let inputFile;
  if (input != null) {
    inputFile = path.join(
      process.env.TMPDIR || "/tmp",
      `decompose-input-${process.pid}-${Date.now()}.tmp`
    );
    fs.writeFileSync(inputFile, input);
    wrapperArgs.push("--input", inputFile);
  }
  wrapperArgs.push("--", cmd, ...args);
  try {
    const res = spawnSync("node", wrapperArgs, { ...rest, timeout: timeout + 5000 });
    const exitCode = res.status ?? 1;
    return {
      status: exitCode === 124 ? null : exitCode,
      stdout: res.stdout ?? "",
      stderr: res.stderr ?? "",
      signal: exitCode === 124 ? "SIGKILL" : res.signal,
      error: exitCode === 124 ? new Error(`timed out after ${timeout}ms`) : res.error,
    };
  } finally {
    if (inputFile) try { fs.unlinkSync(inputFile); } catch {}
  }
}
const AC_FIELDS = ["outcome", "surface", "falsifier", "evidence"];

function ensureStateDir() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
}

function writeJson(file, value) {
  ensureStateDir();
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function usage() {
  console.error(
    "usage: decompose.mjs plan [--issue N] [--json] | decompose [--issue N] [--dry-run] [--json] | close-completed [--dry-run] [--json]"
  );
  process.exit(1);
}

function parseArgs(args, cmd) {
  const out = { issue: null, json: false, dryRun: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--issue") {
      out.issue = Number(args[++i]);
      if (!Number.isFinite(out.issue)) usage();
    } else if (a === "--json" && (cmd === "plan" || cmd === "decompose" || cmd === "close-completed")) {
      out.json = true;
    } else if (a === "--dry-run" && (cmd === "decompose" || cmd === "close-completed")) {
      out.dryRun = true;
    } else {
      usage();
    }
  }
  return out;
}

function normalizeTier(value) {
  const tier = String(value || "").toUpperCase();
  return /^T[012]$/.test(tier) ? tier : String(value || "");
}

function objectDoc(value, fallback = {}) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : fallback;
}

function loadDecompositions() {
  return objectDoc(readJson(DECOMP_FILE, {}), {});
}

function readIssuesList() {
  const doc = objectDoc(readJson(ISSUES_FILE, { issues: [] }), { issues: [] });
  return Array.isArray(doc.issues) ? doc.issues : [];
}

function decompositionChildren(decompositions) {
  const out = new Set();
  for (const entry of Object.values(decompositions || {})) {
    for (const n of Array.isArray(entry?.children) ? entry.children : []) {
      if (Number.isFinite(Number(n))) out.add(Number(n));
    }
  }
  return out;
}

function loadCandidates(opts) {
  const issues = readIssuesList();
  const tiers = objectDoc(readJson(TIERS_FILE, { tiers: {} }).tiers, {});
  const decompositions = loadDecompositions();
  const childNumbers = decompositionChildren(decompositions);
  return issues
    .filter((it) => it.loopReady)
    .filter((it) => (opts.issue == null || Number(it.number) === opts.issue))
    .filter((it) => tiers[String(it.number)]?.tier === "T2")
    .filter((it) => !Object.prototype.hasOwnProperty.call(decompositions, String(it.number)))
    .filter((it) => !childNumbers.has(Number(it.number)))
    .sort((a, b) => Number(a.number) - Number(b.number));
}

function parseJsonObject(text) {
  const raw = String(text || "").trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return objectDoc(parsed, null);
  } catch {
    /* fall through */
  }
  const start = raw.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < raw.length; i++) {
    const ch = raw[i];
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
          return objectDoc(JSON.parse(raw.slice(start, i + 1)), null);
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function testProposal(issue) {
  if (!process.env.HARNESS_TEST_DECOMP) return null;
  try {
    const map = JSON.parse(process.env.HARNESS_TEST_DECOMP);
    const key = String(issue.number);
    if (Object.prototype.hasOwnProperty.call(map, key)) return { source: "test", proposal: map[key] };
  } catch {
    return null;
  }
  return null;
}

function commandProposal(issue) {
  if (!process.env.MILESTONE_DECOMPOSE_CMD) return null;
  const res = timedSpawnSync("/bin/sh", ["-c", process.env.MILESTONE_DECOMPOSE_CMD], {
    cwd: PROJECT_DIR,
    env: { ...process.env, CLAUDE_PROJECT_DIR: PROJECT_DIR },
    input: JSON.stringify(issue),
    encoding: "utf8",
    timeout: Number(process.env.MILESTONE_DECOMPOSE_TIMEOUT_MS || 120000),
  });
  if (res.status !== 0) return null;
  const proposal = parseJsonObject(res.stdout);
  return proposal ? { source: "cmd", proposal } : null;
}

function findCompanion() {
  const res = spawnSync(
    "/bin/sh",
    [
      "-c",
      'ls -1 "$HOME"/.claude/plugins/cache/openai-codex/codex/*/scripts/codex-companion.mjs 2>/dev/null | sort -V | tail -1',
    ],
    { encoding: "utf8" }
  );
  const comp = res.stdout.trim();
  return comp && fs.existsSync(comp) ? comp : null;
}

function issuePrompt(issue) {
  const base = fs.readFileSync(PROMPT_FILE, "utf8");
  const payload = {
    number: issue.number,
    title: issue.title,
    labels: issue.labels || [],
    area: issue.area || null,
    type: issue.type || null,
    dependsOn: issue.dependsOn || [],
    ac: issue.ac || {},
  };
  return `${base}\n\nIssue JSON:\n${JSON.stringify(payload, null, 2)}\n`;
}

function codexProposal(issue) {
  try {
    const comp = findCompanion();
    if (!comp) return null;
    const pluginRoot = path.resolve(path.dirname(comp), "..");
    const model = process.env.MILESTONE_DECOMPOSE_MODEL || process.env.MILESTONE_CLASSIFY_MODEL || "gpt-5.5";
    const res = timedSpawnSync(
      "node",
      [comp, "task", "--model", model, "--effort", "low", "--cwd", PROJECT_DIR, issuePrompt(issue)],
      {
        cwd: PROJECT_DIR,
        env: { ...process.env, CLAUDE_PROJECT_DIR: PROJECT_DIR, CLAUDE_PLUGIN_ROOT: pluginRoot },
        encoding: "utf8",
        timeout: Number(process.env.MILESTONE_DECOMPOSE_TIMEOUT_MS || 120000),
      }
    );
    if (res.status !== 0) return null;
    const proposal = parseJsonObject(`${res.stdout || ""}\n${res.stderr || ""}`);
    return proposal ? { source: "codex", proposal } : null;
  } catch {
    return null;
  }
}

function proposalFor(issue) {
  return (
    testProposal(issue) ||
    commandProposal(issue) ||
    codexProposal(issue) || {
      source: "none",
      proposal: { decomposable: false, reason: "no decomposer available", children: [] },
    }
  );
}

function cleanArea(area, fallback = "general") {
  const value = String(area || fallback || "general")
    .replace(/^area:/i, "")
    .trim();
  return value || "general";
}

function normalizeChild(child, parent) {
  const ac = child?.ac || {};
  return {
    title: String(child?.title || `Sub-issue for #${parent.number}`).trim(),
    area: cleanArea(child?.area, parent.area || "general"),
    tier: normalizeTier(child?.tier),
    ac: Object.fromEntries(AC_FIELDS.map((field) => [field, String(ac[field] || "").trim()])),
    dependsOn: Array.isArray(child?.dependsOn)
      ? child.dependsOn.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 0)
      : [],
  };
}

function normalizeProposal(proposal, parent) {
  const doc = objectDoc(proposal, {});
  return {
    decomposable: doc.decomposable === true,
    reason: String(doc.reason || "").trim(),
    children: Array.isArray(doc.children) ? doc.children.map((child) => normalizeChild(child, parent)) : [],
  };
}

export function guardDecomposition(proposal) {
  if (!proposal || typeof proposal !== "object" || Array.isArray(proposal)) {
    return { accepted: false, reason: "proposal is not an object" };
  }
  if (proposal.decomposable !== true) {
    return { accepted: false, reason: "proposal.decomposable is not true" };
  }
  const children = Array.isArray(proposal.children) ? proposal.children : [];
  if (children.length < 2) {
    return { accepted: false, reason: "decomposition requires at least 2 children" };
  }
  for (let i = 0; i < children.length; i++) {
    const child = children[i] || {};
    const missing = AC_FIELDS.find((field) => !String(child.ac?.[field] || "").trim());
    if (missing) return { accepted: false, reason: `child ${i + 1} missing AC ${missing}` };
    const tier = String(child.tier || "").toUpperCase();
    if (tier !== "T0" && tier !== "T1") {
      return { accepted: false, reason: `child ${i + 1} tier must be T0 or T1 (no T2 child)` };
    }
  }
  if (!children.some((child) => String(child?.tier || "").toUpperCase() === "T1")) {
    return { accepted: false, reason: "anti-gut: decomposition must include at least one T1 child" };
  }
  return { accepted: true, reason: "accepted" };
}

function planOne(issue) {
  const sourced = proposalFor(issue);
  const proposal = normalizeProposal(sourced.proposal, issue);
  const guard = guardDecomposition(proposal);
  const reason = guard.accepted
    ? proposal.reason || guard.reason
    : !proposal.decomposable && proposal.reason
      ? proposal.reason
      : guard.reason;
  return {
    issue,
    row: {
      parent: Number(issue.number),
      source: sourced.source,
      decomposable: proposal.decomposable,
      accepted: guard.accepted,
      reason,
      children: proposal.children,
    },
  };
}

function planRows(opts) {
  const rows = [];
  for (const issue of loadCandidates(opts)) {
    try {
      rows.push(planOne(issue));
    } catch (e) {
      console.error(`decompose warning: #${issue.number}: ${e.message}`);
      rows.push({
        issue,
        row: {
          parent: Number(issue.number),
          source: "error",
          decomposable: false,
          accepted: false,
          reason: `error: ${e.message}`,
          children: [],
        },
      });
    }
  }
  return rows;
}

function publicRows(rows) {
  return rows.map(({ row }) => row);
}

function formatTable(rows) {
  const lines = ["#  source decomp accepted children reason"];
  for (const { row } of rows) {
    lines.push(
      `${String(row.parent).padEnd(3)} ${String(row.source || "-").padEnd(6)} ${String(row.decomposable).padEnd(6)} ${String(
        row.accepted
      ).padEnd(8)} ${String(row.children?.length || 0).padEnd(8)} ${row.reason || ""}`
    );
  }
  return `${lines.join("\n")}\n`;
}

function plan(opts) {
  const rows = planRows(opts);
  if (opts.json) process.stdout.write(JSON.stringify(publicRows(rows), null, 2) + "\n");
  else process.stdout.write(formatTable(rows));
}

function childBody(parent, child) {
  return [
    `- **Outcome**: ${child.ac.outcome}`,
    `- **Surface**: ${child.ac.surface}`,
    `- **Falsifier**: ${child.ac.falsifier}`,
    `- **Evidence**: ${child.ac.evidence}`,
    `Parent: #${parent.number}`,
  ].join("\n") + "\n";
}

function childLabels(parent, child) {
  const tier = normalizeTier(child.tier);
  return [`area:${cleanArea(child.area, parent.area || "general")}`, tier === "T1" ? "tier:1" : "tier:0"];
}

function readCreated() {
  const created = readJson(CREATED_FILE, []);
  return Array.isArray(created) ? created : [];
}

function maxKnownIssueNumber(created) {
  const issues = readIssuesList();
  const decompositions = loadDecompositions();
  const nums = [
    ...issues.map((it) => Number(it.number)),
    ...created.map((it) => Number(it.number)),
    ...Array.from(decompositionChildren(decompositions)),
  ].filter(Number.isFinite);
  return nums.length ? Math.max(...nums) : 0;
}

function createSinkIssue(parent, child) {
  const created = readCreated();
  const number = maxKnownIssueNumber(created) + 1;
  const entry = {
    number,
    title: String(child.title || `Sub-issue for #${parent.number}`).trim(),
    body: childBody(parent, child),
    labels: childLabels(parent, child),
    parent: Number(parent.number),
  };
  created.push(entry);
  writeJson(CREATED_FILE, created);
  return number;
}

let teaAvailableMemo = null;
function teaAvailable() {
  if (teaAvailableMemo != null) return teaAvailableMemo;
  const res = spawnSync("tea", ["--version"], { cwd: PROJECT_DIR, encoding: "utf8" });
  teaAvailableMemo = res.status === 0;
  return teaAvailableMemo;
}

function useSink(kind = "create") {
  if (process.env.HARNESS_TEST_ISSUES || process.env.HARNESS_TEST_DECOMP) return true;
  const commandEnv = kind === "close" ? process.env.MILESTONE_TEA_CLOSE_CMD : process.env.MILESTONE_TEA_CREATE_CMD;
  return !commandEnv && !teaAvailable();
}

function parseCreatedNumber(output) {
  const text = String(output || "");
  const patterns = [/#(\d+)\b/, /\/issues\/(\d+)\b/, /\bissue[^\d#]*(\d+)\b/i, /\bnumber[^\d#]*(\d+)\b/i, /\b(\d+)\b/];
  for (const pattern of patterns) {
    const m = pattern.exec(text);
    if (m) return Number(m[1]);
  }
  return null;
}

function createLiveIssue(parent, child) {
  const command = process.env.MILESTONE_TEA_CREATE_CMD || "tea issues create";
  const res = spawnSync(
    "/bin/sh",
    ["-c", `${command} "$@"`, "decompose-create", "--title", child.title, "--body", childBody(parent, child), "--labels", childLabels(parent, child).join(",")],
    {
      cwd: PROJECT_DIR,
      env: { ...process.env, CLAUDE_PROJECT_DIR: PROJECT_DIR },
      encoding: "utf8",
    }
  );
  const output = `${res.stdout || ""}\n${res.stderr || ""}`;
  if (res.status !== 0) throw new Error(`issue create failed: ${output.trim() || `exit ${res.status ?? 1}`}`);
  const number = parseCreatedNumber(output);
  if (!Number.isFinite(number)) throw new Error(`issue create did not report a number: ${output.trim()}`);
  return number;
}

function createChild(parent, child) {
  return useSink() ? createSinkIssue(parent, child) : createLiveIssue(parent, child);
}

function isOpen(issue) {
  return String(issue?.state || "open").toLowerCase() === "open";
}

function openIssueNumbers() {
  const issues = readIssuesList();
  return new Set(issues.filter(isOpen).map((it) => Number(it.number)).filter(Number.isFinite));
}

function removeClosedParentsFromIssues(numbers) {
  const remove = new Set(normalizeNumberList(numbers));
  if (!remove.size) return;
  const doc = objectDoc(readJson(ISSUES_FILE, null), null);
  if (!doc || !Array.isArray(doc.issues)) return;
  const issues = doc.issues.filter((it) => !remove.has(Number(it?.number)));
  if (issues.length === doc.issues.length) return;
  // In the feature loop, issues.json was written by ingest earlier in this cycle.
  // Prune just-closed parents here so the following decompose step cannot split them again.
  writeJson(ISSUES_FILE, { ...doc, issues });
}

function readClosed() {
  const closed = readJson(CLOSED_FILE, []);
  return Array.isArray(closed) ? closed.map(Number).filter(Number.isFinite) : [];
}

function recordTestClosure(number) {
  const closed = readClosed();
  if (!closed.includes(Number(number))) closed.push(Number(number));
  writeJson(CLOSED_FILE, closed);
}

function closeLiveIssue(number) {
  const command = process.env.MILESTONE_TEA_CLOSE_CMD || "tea issues close";
  const res = spawnSync("/bin/sh", ["-c", `${command} "$@"`, "decompose-close", String(number)], {
    cwd: PROJECT_DIR,
    env: { ...process.env, CLAUDE_PROJECT_DIR: PROJECT_DIR },
    encoding: "utf8",
  });
  const output = `${res.stdout || ""}\n${res.stderr || ""}`.trim();
  if (res.status !== 0) {
    return { ok: false, error: output || `exit ${res.status ?? 1}` };
  }
  return { ok: true, output };
}

function closeParentIssue(number, dryRun) {
  if (dryRun) return { ok: true, closed: false, dryRun: true };
  if (useSink("close")) {
    recordTestClosure(number);
    return { ok: true, closed: true, sink: true };
  }
  const live = closeLiveIssue(number);
  return live.ok ? { ok: true, closed: true, output: live.output } : live;
}

function normalizeNumberList(values) {
  const out = [];
  const seen = new Set();
  for (const value of Array.isArray(values) ? values : []) {
    const n = Number(value);
    if (!Number.isFinite(n) || seen.has(n)) continue;
    seen.add(n);
    out.push(n);
  }
  return out;
}

function closeCompleted(opts) {
  const decompositions = loadDecompositions();
  const open = openIssueNumbers();
  const complete = [];
  const closed = [];
  const held = [];
  const failed = [];

  for (const [parent, entry] of Object.entries(decompositions)) {
    try {
      const parentNumber = Number(parent);
      const children = normalizeNumberList(entry?.children);
      const seen = new Set(normalizeNumberList(entry?.seen));
      for (const child of children) {
        if (open.has(child)) seen.add(child);
      }
      decompositions[parent] = { ...objectDoc(entry, {}), children, seen: [...seen] };

      const seenCount = children.filter((child) => seen.has(child)).length;
      const openCount = children.filter((child) => open.has(child)).length;
      const isComplete = children.length > 0 && seenCount === children.length && openCount === 0;
      if (!isComplete) {
        held.push({ parent: parentNumber, children: children.length, seen: seenCount, open: openCount });
        continue;
      }

      complete.push(parentNumber);
      const result = closeParentIssue(parentNumber, opts.dryRun);
      if (!result.ok) {
        failed.push({ parent: parentNumber, error: result.error || "close failed" });
        held.push({ parent: parentNumber, children: children.length, seen: seenCount, open: openCount, closeFailed: true });
        continue;
      }
      if (!opts.dryRun) {
        delete decompositions[parent];
        closed.push(parentNumber);
      }
    } catch (e) {
      failed.push({ parent: Number(parent), error: e.message });
    }
  }

  writeJson(DECOMP_FILE, decompositions);
  if (!opts.dryRun) removeClosedParentsFromIssues(closed);
  if (opts.json) {
    process.stdout.write(JSON.stringify({ closed, held: held.map((row) => ({ parent: row.parent, openChildren: row.open })) }) + "\n");
    for (const row of failed) {
      process.stderr.write(`decompose close-completed warning: #${row.parent}: ${row.error}\n`);
    }
    return;
  }
  for (const parent of complete) {
    if (opts.dryRun) process.stdout.write(`decompose close-completed: complete #${parent} (dry-run)\n`);
  }
  for (const parent of closed) {
    process.stdout.write(`decompose close-completed: closed #${parent}\n`);
  }
  for (const row of held) {
    const suffix = row.closeFailed ? " close-failed" : "";
    process.stdout.write(
      `decompose close-completed: held #${row.parent} open-children=${row.open}/${row.children} seen=${row.seen}/${row.children}${suffix}\n`
    );
  }
  for (const row of failed) {
    process.stderr.write(`decompose close-completed warning: #${row.parent}: ${row.error}\n`);
  }
  if (!complete.length && !held.length && !failed.length) process.stdout.write("decompose close-completed: no held parents\n");
}

function decompose(opts) {
  const rows = planRows(opts);
  const summary = { created: 0, decomposed: [] };
  for (const entry of rows) {
    const { issue, row } = entry;
    if (!row.accepted || opts.dryRun) continue;
    try {
      const numbers = [];
      for (const child of row.children) numbers.push(createChild(issue, child));
      const decompositions = loadDecompositions();
      decompositions[String(issue.number)] = { children: numbers, at: new Date().toISOString(), source: row.source, seen: [] };
      writeJson(DECOMP_FILE, decompositions);
      summary.created += numbers.length;
      summary.decomposed.push(Number(issue.number));
    } catch (e) {
      row.accepted = false;
      row.reason = `create failed: ${e.message}`;
      console.error(`decompose warning: #${issue.number}: ${e.message}`);
    }
  }
  if (opts.json) process.stdout.write(JSON.stringify(summary) + "\n");
  else process.stdout.write(formatTable(rows));
}

function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  try {
    const opts = parseArgs(rest, cmd);
    if (cmd === "plan") plan(opts);
    else if (cmd === "decompose") decompose(opts);
    else if (cmd === "close-completed") closeCompleted(opts);
    else usage();
  } catch (e) {
    console.error(`decompose warning: ${e.message}`);
    process.exit(0);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
