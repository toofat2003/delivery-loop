#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const PROJECT_DIR = process.env.CLAUDE_PROJECT_DIR || process.cwd();
const STATE_DIR = path.join(PROJECT_DIR, ".claude", "state");
const ISSUES_FILE = path.join(STATE_DIR, "issues.json");

const FIELD_RE = (name) => new RegExp(`^\\s*(?:-\\s*)?\\*\\*${name}\\*\\*\\s*:\\s*(.+?)\\s*$`, "im");

function ensureStateDir() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
}

function writeJson(file, obj) {
  ensureStateDir();
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function usage() {
  console.error("usage: issues.mjs ingest [--json] | list [--json]");
  process.exit(1);
}

function labelName(label) {
  if (typeof label === "string") return label;
  if (label && typeof label === "object") return String(label.name || label.title || label.label || "").trim();
  return "";
}

function normalizeLabels(labels) {
  if (!Array.isArray(labels)) return [];
  return labels.map(labelName).filter(Boolean);
}

function field(body, name) {
  const m = FIELD_RE(name).exec(body || "");
  return m ? m[1].trim() : "";
}

function dependsOn(body) {
  const deps = [];
  const seen = new Set();
  const lineRe = /^\s*Depends-on:\s*(.+)$/gim;
  let line;
  while ((line = lineRe.exec(body || ""))) {
    const refRe = /#(\d+)/g;
    let ref;
    while ((ref = refRe.exec(line[1]))) {
      const n = Number(ref[1]);
      if (!seen.has(n)) {
        deps.push(n);
        seen.add(n);
      }
    }
  }
  return deps;
}

function defaultSurface() {
  return process.env.DL_DEFAULT_SURFACE || "http://localhost:${DL_PORT:-3000}";
}

function synthesizeAC(title, body) {
  const surface = defaultSurface();
  const outcome = title || "the described change is implemented";
  const raw = `${title}\n${body}`.trim();
  const falsifier = raw
    ? `the behavior described in "${title}" is not present`
    : "the product shows no change";
  return {
    outcome,
    surface,
    falsifier,
    evidence: "`node .claude/scripts/acceptance-probe.mjs GOAL`",
  };
}

function parseIssue(raw) {
  const labels = normalizeLabels(raw.labels || raw.labels_list || raw.label_names);
  const body = String(raw.body || raw.description || raw.content || "");
  const area = labels.find((l) => /^area:/i.test(l))?.replace(/^area:/i, "") || null;
  const tierRaw = labels.find((l) => /^tier:\d+$/i.test(l))?.replace(/^tier:/i, "");
  const tierLabel = tierRaw == null ? null : Number(tierRaw);
  const type = labels.find((l) => /^type:/i.test(l))?.replace(/^type:/i, "") || null;
  const title = String(raw.title || raw.name || raw.summary || "").trim();
  const parsed = {
    outcome: field(body, "Outcome"),
    surface: field(body, "Surface"),
    falsifier: field(body, "Falsifier"),
    evidence: field(body, "Evidence"),
  };
  const missing = Object.entries(parsed).find(([, value]) => !value)?.[0] || null;
  let acSource = "parsed";
  let ac = parsed;
  if (missing) {
    const synth = synthesizeAC(title, body);
    ac = {
      outcome: parsed.outcome || synth.outcome,
      surface: parsed.surface || synth.surface,
      falsifier: parsed.falsifier || synth.falsifier,
      evidence: parsed.evidence || synth.evidence,
    };
    acSource = "synthesized";
  }
  let loopReady = type !== "research";
  let rejectReason = null;
  if (type === "research") {
    loopReady = false;
    rejectReason = "research issue — human review only";
  }
  return {
    number: Number(raw.number ?? raw.id ?? raw.index),
    title,
    state: String(raw.state || raw.status || "open").toLowerCase(),
    labels,
    area,
    tierLabel,
    type,
    dependsOn: dependsOn(body),
    ac,
    acSource,
    loopReady,
    rejectReason,
  };
}

function loadSourceIssues() {
  if (process.env.HARNESS_TEST_ISSUES) {
    return { source: "test", issues: JSON.parse(process.env.HARNESS_TEST_ISSUES) };
  }
  const res = spawnSync("tea", ["issues", "ls", "--state", "open", "--output", "json"], {
    cwd: PROJECT_DIR,
    encoding: "utf8",
  });
  if (res.status !== 0) {
    const msg = (res.stderr || res.stdout || "").trim();
    throw new Error(`tea issues ls failed${msg ? `: ${msg}` : ""}`);
  }
  return { source: "tea", issues: JSON.parse(res.stdout || "[]") };
}

function formatTable(doc) {
  const rows = doc.issues || [];
  const lines = ["#  tier area       ready ac    deps       title"];
  for (const it of rows) {
    const ready = it.loopReady ? "yes" : "no";
    const tier = it.tierLabel == null ? "-" : `T${it.tierLabel}`;
    const deps = it.dependsOn?.length ? it.dependsOn.map((n) => `#${n}`).join(",") : "-";
    const acTag = it.acSource === "synthesized" ? "synth" : "spec";
    const suffix = it.loopReady ? "" : ` (${it.rejectReason})`;
    lines.push(
      `${String(it.number).padEnd(3)} ${tier.padEnd(4)} ${String(it.area || "-").padEnd(10)} ${ready.padEnd(5)} ${acTag.padEnd(5)} ${deps.padEnd(10)} ${it.title}${suffix}`
    );
  }
  return `${lines.join("\n")}\n`;
}

function ingest(opts) {
  const loaded = loadSourceIssues();
  const doc = {
    ingestedAt: new Date().toISOString(),
    source: loaded.source,
    issues: loaded.issues.map(parseIssue),
  };
  writeJson(ISSUES_FILE, doc);
  if (opts.json) {
    process.stdout.write(JSON.stringify(doc, null, 2) + "\n");
  } else {
    process.stdout.write(formatTable(doc));
  }
}

function list(opts) {
  const doc = readJson(ISSUES_FILE);
  if (opts.json) {
    process.stdout.write(JSON.stringify(doc, null, 2) + "\n");
  } else {
    process.stdout.write(formatTable(doc));
  }
}

function parseOpts(args) {
  return { json: args.includes("--json") };
}

const [cmd, ...rest] = process.argv.slice(2);
try {
  if (cmd === "ingest") ingest(parseOpts(rest));
  else if (cmd === "list") list(parseOpts(rest));
  else usage();
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
