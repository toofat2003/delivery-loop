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
const PROMPT_FILE = path.join(HERE, "..", "prompts", "classify-tier.md");

function timedSpawnSync(cmd, args, opts = {}) {
  const { timeout, input, ...rest } = opts;
  if (!timeout) return spawnSync(cmd, args, { ...rest, input });
  const wrapperArgs = [TIMEOUT_EXEC, String(timeout)];
  let inputFile;
  if (input != null) {
    inputFile = path.join(
      process.env.TMPDIR || "/tmp",
      `classify-input-${process.pid}-${Date.now()}.tmp`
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

function ensureStateDir() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
}

function writeJson(file, obj) {
  ensureStateDir();
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n");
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
  console.error("usage: classify-tier.mjs classify [--issue N] | show [--json]");
  process.exit(1);
}

function parseArgs(args) {
  const out = { json: false, issue: null };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--json") out.json = true;
    else if (a === "--issue") out.issue = Number(args[++i]);
  }
  return out;
}

function flagsForTier(tier) {
  if (tier === "T2") return { needs_probe: true, needs_adversarial: true };
  if (tier === "T1") return { needs_probe: true, needs_adversarial: false };
  return { needs_probe: false, needs_adversarial: false };
}

function normalizeVerdict(value, source, fallbackRationale = "") {
  let raw = value;
  if (typeof raw === "string") raw = { tier: raw };
  const tier = String(raw?.tier || "").toUpperCase();
  if (!/^T[012]$/.test(tier)) return null;
  const flags = flagsForTier(tier);
  return {
    tier,
    needs_probe: typeof raw.needs_probe === "boolean" ? raw.needs_probe : flags.needs_probe,
    needs_adversarial:
      typeof raw.needs_adversarial === "boolean" ? raw.needs_adversarial : flags.needs_adversarial,
    touches: Array.isArray(raw.touches) ? raw.touches.map(String) : [],
    rationale: String(raw.rationale || fallbackRationale || `${source} classified ${tier}`),
    source,
  };
}

function parseVerdictOutput(output, source) {
  const text = String(output || "").trim();
  if (!text) return null;
  try {
    return normalizeVerdict(JSON.parse(text), source);
  } catch {
    const firstJsonLine = text.split(/\r?\n/).find((line) => line.trim().startsWith("{") && line.trim().endsWith("}"));
    if (firstJsonLine) {
      try {
        return normalizeVerdict(JSON.parse(firstJsonLine), source);
      } catch {
        return null;
      }
    }
    return null;
  }
}

function explicitLabel(issue) {
  if (issue.tierLabel == null) return null;
  const tier = `T${issue.tierLabel}`;
  return normalizeVerdict(
    {
      tier,
      rationale: `human override from tier:${issue.tierLabel} label`,
    },
    "label"
  );
}

function testTier(issue) {
  if (process.env.HARNESS_TEST_TIERS) {
    try {
      const map = JSON.parse(process.env.HARNESS_TEST_TIERS);
      if (Object.prototype.hasOwnProperty.call(map, String(issue.number))) {
        return normalizeVerdict(map[String(issue.number)], "test", "test tier map");
      }
      if (Object.prototype.hasOwnProperty.call(map, issue.number)) {
        return normalizeVerdict(map[issue.number], "test", "test tier map");
      }
    } catch {
      /* invalid test map falls through */
    }
  }
  if (!process.env.MILESTONE_CLASSIFY_CMD) return null;
  const res = spawnSync("/bin/sh", ["-c", process.env.MILESTONE_CLASSIFY_CMD], {
    cwd: PROJECT_DIR,
    env: { ...process.env, CLAUDE_PROJECT_DIR: PROJECT_DIR },
    input: JSON.stringify(issue),
    encoding: "utf8",
  });
  if (res.status !== 0) return null;
  return parseVerdictOutput(res.stdout, "test");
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

function codexTier(issue) {
  try {
    const comp = findCompanion();
    if (!comp) return null;
    const pluginRoot = path.resolve(path.dirname(comp), "..");
    const model = process.env.MILESTONE_CLASSIFY_MODEL || "gpt-5.5";
    const res = timedSpawnSync(
      "node",
      [comp, "task", "--model", model, "--effort", "low", "--cwd", PROJECT_DIR, issuePrompt(issue)],
      {
        cwd: PROJECT_DIR,
        env: { ...process.env, CLAUDE_PROJECT_DIR: PROJECT_DIR, CLAUDE_PLUGIN_ROOT: pluginRoot },
        encoding: "utf8",
        timeout: Number(process.env.MILESTONE_CLASSIFY_TIMEOUT_MS || 120000),
      }
    );
    if (res.status !== 0) return null;
    return parseVerdictOutput(`${res.stdout || ""}\n${res.stderr || ""}`, "codex");
  } catch {
    return null;
  }
}

function heuristicTier(issue) {
  const text = [
    issue.title,
    issue.ac?.outcome,
    issue.ac?.surface,
    issue.ac?.falsifier,
    issue.ac?.evidence,
    (issue.labels || []).join(" "),
  ]
    .filter(Boolean)
    .join("\n");
  if (/\b(non[- ]?goal|00_GOAL|contract|invariant|replan)\b|非ゴール|契約|不変/i.test(text)) {
    return normalizeVerdict(
      {
        tier: "T2",
        touches: ["docs/00_GOAL.md", "docs/01_ACCEPTANCE_CRITERIA.md"],
        rationale: "mentions a goal, non-goal, contract, invariant, or replan boundary",
      },
      "heuristic"
    );
  }
  if (
    /\b(new|add|introduce|observable|measurable|surface|shows|renders|returns|emits|exports|creates|updates|detects|blocks|prevents|responds|http|cli)\b|観測|追加|検出/i.test(
      text
    )
  ) {
    return normalizeVerdict(
      {
        tier: "T1",
        touches: [],
        rationale: "appears to add a new measurable or observable behavior",
      },
      "heuristic"
    );
  }
  return normalizeVerdict({ tier: "T0", touches: [], rationale: "no new observable behavior or contract change detected" }, "heuristic");
}

function classifyIssue(issue) {
  return explicitLabel(issue) || testTier(issue) || codexTier(issue) || heuristicTier(issue);
}

function formatTable(doc) {
  const lines = ["#  tier probe adv source     touches     rationale"];
  for (const [num, verdict] of Object.entries(doc.tiers || {}).sort((a, b) => Number(a[0]) - Number(b[0]))) {
    lines.push(
      `${String(num).padEnd(3)} ${String(verdict.tier || "-").padEnd(4)} ${String(!!verdict.needs_probe).padEnd(5)} ${String(
        !!verdict.needs_adversarial
      ).padEnd(5)} ${String(verdict.source || "-").padEnd(10)} ${String((verdict.touches || []).join(",") || "-").padEnd(11)} ${verdict.rationale || ""}`
    );
  }
  return `${lines.join("\n")}\n`;
}

function classify(opts) {
  const issuesDoc = readJson(ISSUES_FILE, { issues: [] });
  const selected = (issuesDoc.issues || []).filter((it) => it.loopReady && (!opts.issue || Number(it.number) === opts.issue));
  const tiers = {};
  for (const issue of selected) {
    const verdict = classifyIssue(issue);
    if (verdict) tiers[String(issue.number)] = verdict;
  }
  const doc = { classifiedAt: new Date().toISOString(), tiers };
  writeJson(TIERS_FILE, doc);
  if (opts.json) process.stdout.write(JSON.stringify(doc, null, 2) + "\n");
  else process.stdout.write(formatTable(doc));
}

function show(opts) {
  const doc = readJson(TIERS_FILE, { classifiedAt: null, tiers: {} });
  if (opts.json) process.stdout.write(JSON.stringify(doc, null, 2) + "\n");
  else process.stdout.write(formatTable(doc));
}

const [cmd, ...rest] = process.argv.slice(2);
try {
  const opts = parseArgs(rest);
  if (cmd === "classify") classify(opts);
  else if (cmd === "show") show(opts);
  else usage();
} catch (e) {
  console.error(`classification warning: ${e.message}`);
  process.exit(0);
}
