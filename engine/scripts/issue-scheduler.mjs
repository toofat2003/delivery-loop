#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_DIR = process.env.CLAUDE_PROJECT_DIR || process.cwd();
const STATE_DIR = path.join(PROJECT_DIR, ".claude", "state");
const ISSUES_FILE = path.join(STATE_DIR, "issues.json");
const TIERS_FILE = path.join(STATE_DIR, "issue-tiers.json");
const DECOMP_FILE = path.join(STATE_DIR, "decompositions.json");
const ALLOC_FILE = path.join(STATE_DIR, "feature-worktrees.json");
const WORKTREES_DIR = path.join(PROJECT_DIR, ".claude", "worktrees");
const FEATURE_RESOLVE = path.join(HERE, "feature-resolve.mjs");

function usage() {
  console.error(
    "usage: issue-scheduler.mjs ready [--tier T0] [--tiers T0,T1] [--k N] [--json] | next [--tier T0] [--tiers T0,T1] | plan [--k N] [--json] | alloc <number> [--port P] [--json] | release <number> | run-round [--k N] [--json]"
  );
  process.exit(1);
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function objectDoc(value, fallback = {}) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : fallback;
}

function ensureStateDir() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
}

function writeJson(file, value) {
  ensureStateDir();
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

function normalizeCount(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, n) : fallback;
}

function parseArgs(args) {
  const out = { tier: null, tiers: null, k: null, json: false, port: null, rest: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--tier") out.tier = String(args[++i] || "").toUpperCase();
    else if (a === "--tiers") out.tiers = String(args[++i] || "")
      .split(",")
      .map((tier) => tier.trim().toUpperCase())
      .filter(Boolean);
    else if (a === "--k") out.k = normalizeCount(args[++i], 0);
    else if (a === "--json") out.json = true;
    else if (a === "--port") out.port = Number(args[++i]);
    else out.rest.push(a);
  }
  return out;
}

function loadState() {
  return {
    issues: readJson(ISSUES_FILE, { issues: [] }).issues || [],
    tiers: readJson(TIERS_FILE, { tiers: {} }).tiers || {},
  };
}

function loadAllocations() {
  const doc = readJson(ALLOC_FILE, {});
  return objectDoc(doc, {});
}

function saveAllocations(allocations) {
  writeJson(ALLOC_FILE, allocations);
}

function isOpen(issue) {
  return String(issue.state || "open").toLowerCase() === "open";
}

function readyIssues(opts = {}) {
  const { issues, tiers } = loadState();
  const openNumbers = new Set(issues.filter(isOpen).map((it) => Number(it.number)));
  const heldParents = new Set(Object.keys(objectDoc(readJson(DECOMP_FILE, {}), {})).map(Number).filter(Number.isFinite));
  let ready = issues
    .filter((it) => it.loopReady)
    .filter((it) => !heldParents.has(Number(it.number)))
    .filter((it) => (it.dependsOn || []).every((dep) => !openNumbers.has(Number(dep))))
    .map((it) => ({ ...it, tier: tiers[String(it.number)] || null }));
  if (opts.tiers?.length) {
    const allowed = new Set(opts.tiers);
    ready = ready.filter((it) => allowed.has(it.tier?.tier));
  } else if (opts.tier) {
    ready = ready.filter((it) => it.tier?.tier === opts.tier);
  }
  ready = ready.sort((a, b) => Number(a.number) - Number(b.number));
  if (opts.k != null) ready = ready.slice(0, opts.k);
  return ready;
}

function branchName(number) {
  return `feat/issue-${Number(number)}`;
}

function worktreeDir(number) {
  return path.join(WORKTREES_DIR, `issue-${Number(number)}`);
}

function planEntry(issue, port) {
  const number = Number(issue.number);
  return {
    number,
    tier: issue.tier?.tier || null,
    area: issue.area || null,
    port,
    branch: branchName(number),
    worktree: worktreeDir(number),
  };
}

function areaKey(issue) {
  const area = String(issue.area || "").trim();
  return area || `issue:${Number(issue.number)}`;
}

function portBase() {
  const raw = process.env.DL_PORT_BASE_FEATURE || process.env.DL_PORT || "4400";
  const n = Number(raw);
  return Number.isFinite(n) ? n : 4400;
}

function usedPorts(allocations = loadAllocations()) {
  const used = new Set();
  for (const entry of Object.values(allocations)) {
    const port = Number(entry?.port);
    if (Number.isFinite(port)) used.add(port);
  }
  return used;
}

function nextFreePort(used, base = portBase()) {
  let port = base;
  while (used.has(port)) port++;
  used.add(port);
  return port;
}

function planRows(opts) {
  const k = opts.k == null ? normalizeCount(process.env.FEATURE_LOOP_K || 1, 1) : opts.k;
  const ready = readyIssues({ tier: opts.tier, tiers: opts.tiers });
  const selected = [];
  const areas = new Set();
  for (const issue of ready) {
    if (selected.length >= k) break;
    const key = areaKey(issue);
    if (areas.has(key)) continue;
    areas.add(key);
    selected.push(issue);
  }
  const used = usedPorts();
  return selected.map((issue) => planEntry(issue, nextFreePort(used)));
}

function formatTable(rows) {
  const lines = ["#  tier area       deps       title"];
  for (const it of rows) {
    const deps = it.dependsOn?.length ? it.dependsOn.map((n) => `#${n}`).join(",") : "-";
    lines.push(
      `${String(it.number).padEnd(3)} ${String(it.tier?.tier || "-").padEnd(4)} ${String(it.area || "-").padEnd(10)} ${deps.padEnd(10)} ${it.title}`
    );
  }
  return `${lines.join("\n")}\n`;
}

function formatPlanTable(rows) {
  const lines = ["#  tier area       port  branch           worktree"];
  for (const row of rows) {
    lines.push(
      `${String(row.number).padEnd(3)} ${String(row.tier || "-").padEnd(4)} ${String(row.area || "-").padEnd(10)} ${String(
        row.port
      ).padEnd(5)} ${row.branch.padEnd(16)} ${row.worktree}`
    );
  }
  return `${lines.join("\n")}\n`;
}

function ready(opts) {
  const rows = readyIssues(opts);
  if (opts.json) process.stdout.write(JSON.stringify(rows, null, 2) + "\n");
  else process.stdout.write(formatTable(rows));
}

function next(opts) {
  const row = readyIssues({ ...opts, k: 1 })[0];
  if (row) process.stdout.write(`${row.number}\n`);
}

function plan(opts) {
  const rows = planRows(opts);
  if (opts.json) process.stdout.write(JSON.stringify(rows, null, 2) + "\n");
  else process.stdout.write(formatPlanTable(rows));
}

function parseNumberArg(opts) {
  const number = Number(opts.rest[0]);
  if (!Number.isFinite(number)) usage();
  return number;
}

function ensureWorktreesIgnored() {
  const file = path.join(PROJECT_DIR, ".gitignore");
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    text = "";
  }
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  if (lines.includes(".claude/worktrees/")) return;
  const prefix = text && !text.endsWith("\n") ? `${text}\n` : text;
  fs.writeFileSync(file, `${prefix}.claude/worktrees/\n`);
}

function runGit(args) {
  return spawnSync("git", args, {
    cwd: PROJECT_DIR,
    encoding: "utf8",
  });
}

function gitOutput(res) {
  return `${res.stdout || ""}\n${res.stderr || ""}`.trim();
}

function ensureWorktree(number) {
  const worktree = worktreeDir(number);
  const branch = branchName(number);
  if (fs.existsSync(worktree)) return { worktree, branch };
  fs.mkdirSync(path.dirname(worktree), { recursive: true });
  let res = runGit(["worktree", "add", "-b", branch, worktree, "HEAD"]);
  if (res.status === 0) return { worktree, branch };
  const out = gitOutput(res);
  if (/already exists|a branch named .* exists/i.test(out)) {
    res = runGit(["worktree", "add", worktree, branch]);
    if (res.status === 0) return { worktree, branch };
  }
  throw new Error(`git worktree add failed: ${gitOutput(res) || `exit ${res.status ?? 1}`}`);
}

function allocateIssue(number, opts = {}) {
  const allocations = loadAllocations();
  ensureWorktreesIgnored();
  const { worktree, branch } = ensureWorktree(number);
  const used = usedPorts(allocations);
  if (allocations[String(number)]?.port != null) used.delete(Number(allocations[String(number)].port));
  const port = Number.isFinite(opts.port)
    ? Number(opts.port)
    : allocations[String(number)]?.port != null
      ? Number(allocations[String(number)].port)
      : nextFreePort(used);
  allocations[String(number)] = {
    worktree,
    branch,
    port,
    allocatedAt: allocations[String(number)]?.allocatedAt || new Date().toISOString(),
  };
  saveAllocations(allocations);
  return { number, worktree, branch, port };
}

function alloc(opts) {
  const number = parseNumberArg(opts);
  const out = allocateIssue(number, opts);
  if (opts.json) process.stdout.write(JSON.stringify(out, null, 2) + "\n");
  else process.stdout.write(formatPlanTable([out]));
}

function releaseIssue(number) {
  const allocations = loadAllocations();
  const entry = allocations[String(number)];
  if (!entry) return false;
  const worktree = String(entry.worktree || worktreeDir(number));
  const branch = String(entry.branch || branchName(number));
  if (fs.existsSync(worktree)) {
    const res = runGit(["worktree", "remove", "--force", worktree]);
    if (res.status !== 0 && !/not a working tree|No such file or directory/i.test(gitOutput(res))) {
      throw new Error(`git worktree remove failed: ${gitOutput(res) || `exit ${res.status ?? 1}`}`);
    }
  }
  runGit(["worktree", "prune"]);
  runGit(["branch", "-D", branch]);
  delete allocations[String(number)];
  saveAllocations(allocations);
  return true;
}

function release(opts) {
  const number = parseNumberArg(opts);
  const released = releaseIssue(number);
  if (!released) return;
  process.stdout.write(`released #${number}\n`);
}

function logLine(opts, text) {
  if (opts.json) process.stderr.write(text.endsWith("\n") ? text : `${text}\n`);
  else process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
}

function copyIssueStateToWorktree(worktree) {
  const targetState = path.join(worktree, ".claude", "state");
  fs.mkdirSync(targetState, { recursive: true });
  for (const source of [ISSUES_FILE, TIERS_FILE]) {
    if (fs.existsSync(source)) fs.copyFileSync(source, path.join(targetState, path.basename(source)));
  }
}

function spawnBuffered(label, command, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: opts.cwd || PROJECT_DIR,
      env: opts.env || process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (chunk) => {
      out += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      out += chunk.toString();
    });
    child.on("error", (e) => {
      resolve({ label, status: 1, out: e.message });
    });
    child.on("close", (code) => {
      resolve({ label, status: code ?? 1, out });
    });
  });
}

function scopedProbesFile(worktree, number) {
  return path.join(worktree, ".claude", "state", `issue-${number}-scoped-probes.json`);
}

function spawnWork(row) {
  copyIssueStateToWorktree(row.worktree);
  const probesFile = scopedProbesFile(row.worktree, row.number);
  const env = {
    ...process.env,
    CLAUDE_PROJECT_DIR: row.worktree,
    DL_PORT: String(row.port),
    MILESTONE_PROBES_FILE: probesFile,
  };
  return spawnBuffered(
    `work #${row.number}`,
    process.execPath,
    [FEATURE_RESOLVE, "work", String(row.number), "--tier", row.tier || "T0", "--worktree", row.worktree],
    { cwd: row.worktree, env }
  ).then((result) => ({ ...result, row }));
}

function runMerge(row) {
  const env = {
    ...process.env,
    CLAUDE_PROJECT_DIR: PROJECT_DIR,
  };
  return spawnBuffered(
    `merge #${row.number}`,
    process.execPath,
    [
      FEATURE_RESOLVE,
      "merge",
      String(row.number),
      "--tier",
      row.tier || "T0",
      "--worktree",
      row.worktree,
      "--branch",
      row.branch,
    ],
    { cwd: PROJECT_DIR, env }
  ).then((result) => ({ ...result, row }));
}

function printSummary(summary, opts) {
  if (opts.json) {
    process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
    return;
  }
  const nums = (values) => (values.length ? values.map((value) => (typeof value === "number" ? `#${value}` : `#${value.number}`)).join(", ") : "-");
  process.stdout.write(`planned: ${nums(summary.planned)}\n`);
  process.stdout.write(`worked: ${nums(summary.worked)}\n`);
  process.stdout.write(`merged: ${nums(summary.merged)}\n`);
  process.stdout.write(`failed: ${summary.failed.length ? summary.failed.map((it) => `#${it.number}:${it.phase}`).join(", ") : "-"}\n`);
}

async function runRound(opts) {
  const rows = planRows({ ...opts, tier: null, tiers: ["T0", "T1"] });
  const summary = { planned: rows, worked: [], merged: [], failed: [] };
  if (!rows.length) {
    if (opts.json) printSummary(summary, opts);
    else process.stdout.write("no ready issues\n");
    return;
  }

  const allocated = [];
  for (const row of rows) {
    try {
      const allocatedRow = allocateIssue(row.number, { port: row.port });
      allocated.push({ ...row, ...allocatedRow, tier: row.tier, area: row.area });
    } catch (e) {
      summary.failed.push({ number: row.number, phase: "alloc", status: 1, error: e.message });
      logLine(opts, `alloc #${row.number} failed: ${e.message}`);
    }
  }

  const workResults = await Promise.all(allocated.map(spawnWork));
  const workedRows = [];
  for (const result of workResults) {
    if (result.out) logLine(opts, result.out);
    if (result.status === 0) {
      summary.worked.push(result.row.number);
      workedRows.push(result.row);
    } else {
      summary.failed.push({ number: result.row.number, phase: "work", status: result.status });
      logLine(opts, `work #${result.row.number} failed with exit ${result.status}`);
      try {
        releaseIssue(result.row.number);
      } catch (e) {
        summary.failed.push({ number: result.row.number, phase: "release", status: 1, error: e.message });
        logLine(opts, `release #${result.row.number} failed: ${e.message}`);
      }
    }
  }

  const byNumber = new Map(workedRows.map((row) => [Number(row.number), row]));
  for (const plannedRow of rows) {
    const row = byNumber.get(Number(plannedRow.number));
    if (!row) continue;
    const result = await runMerge(row);
    if (result.out) logLine(opts, result.out);
    if (result.status === 0) {
      summary.merged.push(row.number);
    } else {
      summary.failed.push({ number: row.number, phase: "merge", status: result.status });
      logLine(opts, `merge #${row.number} failed with exit ${result.status}`);
    }
  }

  printSummary(summary, opts);
}

const [cmd, ...rest] = process.argv.slice(2);
const opts = parseArgs(rest);
try {
  if (cmd === "ready") ready(opts);
  else if (cmd === "next") next(opts);
  else if (cmd === "plan") plan(opts);
  else if (cmd === "alloc") alloc(opts);
  else if (cmd === "release") release(opts);
  else if (cmd === "run-round") await runRound(opts);
  else usage();
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
