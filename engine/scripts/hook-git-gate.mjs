#!/usr/bin/env node
// PreToolUse(Bash) hook: HARD git gates for the milestone loop.
//
// Two gated actions (see gitGate in milestone.mjs):
//   - `git commit`  — blocked while the tree is frozen (planning / plan_review /
//     branch_review) and, during `implementing`, until the pre-commit light
//     check has run for the exact working tree (precommit-ok marker).
//   - merge to main (`gh pr merge`, `git push … main`) — blocked until the whole
//     branch has passed the branch-end adversarial-review (phase branch_approved).
//
// Everything else passes through untouched, so non-git Bash calls pay almost no
// cost (we exit before importing the state machine unless the command looks like
// a commit or a main-merge).
//
// Block mechanism: exit code 2 + stderr (the universally-supported PreToolUse
// deny path; stderr is fed back to Claude as the reason).

import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const MAIN = process.env.MILESTONE_MAIN_BRANCH || "main";
let INLINE_ALIASES = {};

function readStdin() {
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

// Split a command into runnable segments with quoted regions stripped, so a
// git/commit/merge mention inside a string (echo "... git commit ...", a JSON
// payload, a commit *message*) does not count, while a real invocation does.
function segmentsOf(command) {
  const unquoted = command
    .replace(/'[^']*'/g, " ")
    .replace(/"(\\.|[^"\\])*"/g, " ");
  return unquoted.split(/\n|;|&&|\|\||\||&/);
}

function parseInlineAliases(command) {
  const aliases = {};
  const re =
    /(?:^|[;&|]\s*)(?:command\s+|sudo\s+)?(?:\/[^\s;]+\/)?git\s+config\s+alias\.([A-Za-z0-9_-]+)\s+(?:"((?:\\.|[^"\\])*)"|'([^']*)'|([^\s;&|]+))/g;
  let m;
  while ((m = re.exec(command || ""))) {
    aliases[m[1]] = (m[2] ?? m[3] ?? m[4] ?? "").trim();
  }
  return aliases;
}

const VALUE_FLAGS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace"]);
const WRAPPERS = new Set(["command", "sudo", "noglob"]);
const SUDO_VALUE_FLAGS = new Set(["-u", "-g", "-h", "-p", "-C", "-T"]);

// Tokens of a segment with leading `FOO=bar` env assignments and a leading
// `env` stripped, so `FOO=1 git commit` still resolves to a git invocation.
function commandTokens(seg) {
  let tokens = seg.trim().split(/\s+/).filter(Boolean);
  while (tokens.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0]) || baseName(tokens[0]) === "env")) {
    if (baseName(tokens[0]) === "env") {
      tokens = tokens.slice(1);
      while (tokens.length && tokens[0].startsWith("-")) tokens = tokens.slice(1);
      continue;
    }
    tokens = tokens.slice(1);
  }
  while (tokens.length && WRAPPERS.has(baseName(tokens[0]))) {
    const wrapper = baseName(tokens[0]);
    tokens = tokens.slice(1);
    if (wrapper === "sudo") {
      while (tokens.length && tokens[0].startsWith("-")) {
        const flag = tokens[0];
        tokens = tokens.slice(1);
        if (SUDO_VALUE_FLAGS.has(flag) && tokens.length) tokens = tokens.slice(1);
      }
    }
  }
  return tokens;
}

function baseName(token) {
  return String(token || "").split("/").pop();
}

// Index of the first git subcommand (after global value-consuming flags).
function gitSubcmdIndex(tokens) {
  let i = 1;
  while (i < tokens.length && tokens[i].startsWith("-")) {
    if (VALUE_FLAGS.has(tokens[i])) i++;
    i++;
  }
  return i;
}

function isGitExe(token) {
  return baseName(token) === "git";
}

function isGhExe(token) {
  return baseName(token) === "gh";
}

function gitAliasExpansion(name) {
  if (!name || /^-/.test(name)) return "";
  if (Object.prototype.hasOwnProperty.call(INLINE_ALIASES, name)) {
    return INLINE_ALIASES[name];
  }
  try {
    return execFileSync("git", ["config", "--get", `alias.${name}`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

function gitSubcmd(tokens) {
  if (!isGitExe(tokens[0])) return "";
  const sub = tokens[gitSubcmdIndex(tokens)] || "";
  const alias = gitAliasExpansion(sub);
  return alias ? alias.trim().split(/\s+/)[0] : sub;
}

function gitAliasCommand(tokens) {
  if (!isGitExe(tokens[0])) return "";
  const sub = tokens[gitSubcmdIndex(tokens)] || "";
  const alias = gitAliasExpansion(sub);
  if (!alias) return "";
  const rest = tokens.slice(gitSubcmdIndex(tokens) + 1).join(" ");
  if (alias.startsWith("!")) return `${alias.slice(1)} ${rest}`.trim();
  return `git ${alias} ${rest}`.trim();
}

function isGitCommit(command, depth = 0) {
  if (!command) return false;
  if (/\b(?:bash|sh|zsh)\b[^;\n]*\s-[A-Za-z]*c\s+['"][\s\S]*(?:\b|\/)git\s+[^'"]*\bcommit\b/i.test(command)) {
    return true;
  }
  for (const seg of segmentsOf(command)) {
    const tokens = commandTokens(seg);
    if (!isGitExe(tokens[0])) continue;
    const aliasCommand = gitAliasCommand(tokens);
    if (aliasCommand && depth < 4 && isGitCommit(aliasCommand, depth + 1)) return true;
    if (gitSubcmd(tokens) === "commit") return true;
  }
  return false;
}

// Does the command land work on main? `gh pr merge …` (squash-merges the PR into
// its base = main in our flow) or `git push … <refspec ending in main>`.
function isMainMerge(command, depth = 0) {
  if (!command) return false;
  if (/\b(?:bash|sh|zsh)\b[^;\n]*\s-[A-Za-z]*c\s+['"][\s\S]*(?:(?:\b|\/)gh\s+pr\s+merge\b|(?:\b|\/)git\s+push\b[\s\S]*\bmain\b)/i.test(command)) {
    return true;
  }
  for (const seg of segmentsOf(command)) {
    const tokens = commandTokens(seg);
    if (!tokens.length) continue;

    // gh pr merge ...
    if (isGhExe(tokens[0]) && tokens.includes("pr") && tokens.includes("merge")) {
      return true;
    }

    // git push <remote> <refspec>  where a dst ref is main
    if (isGitExe(tokens[0])) {
      const aliasCommand = gitAliasCommand(tokens);
      if (aliasCommand && depth < 4 && isMainMerge(aliasCommand, depth + 1)) return true;
    }
    if (isGitExe(tokens[0]) && gitSubcmd(tokens) === "push") {
      for (const t of tokens.slice(1)) {
        if (t.startsWith("-")) continue;
        const dst = t.includes(":") ? t.split(":").pop() : t; // src:dst → dst
        if (dst === MAIN || dst === `refs/heads/${MAIN}`) return true;
      }
    }
  }
  return false;
}

function dangerousActionReason(command) {
  const raw = command || "";
  const unquoted = segmentsOf(command).join(" ");
  if (/(?:\b|\/)git\s+reset\s+--hard\b/.test(unquoted) || /(?:\b|\/)git\s+reset\s+--hard\b/.test(raw)) {
    return "git reset --hard is blocked by the harness safety gate.";
  }
  if (/(?:\b|\/)git\s+clean\s+-(?:[a-zA-Z]*f[a-zA-Z]*d|[a-zA-Z]*d[a-zA-Z]*f)\b/.test(unquoted)) {
    return "git clean -fd/-df is blocked by the harness safety gate.";
  }
  if (/\brm\s+-(?:[a-zA-Z]*r[a-zA-Z]*f|[a-zA-Z]*f[a-zA-Z]*r)\s+(?:\/|\$HOME|~|\.\.|\*)/.test(unquoted)) {
    return "broad rm -rf is blocked by the harness safety gate.";
  }
  if (/\bchmod\s+-R\s+777\b/.test(unquoted)) {
    return "chmod -R 777 is blocked by the harness safety gate.";
  }
  return null;
}

// ----- harness-state tamper guard ------------------------------------------
// .claude/state/* is MINTED by the harness (review proofs, probe proofs, gate
// markers). An agent writing those files directly is forging gate evidence —
// the exact shortcut the gates exist to stop. Block file-tool writes into the
// state dir, and Bash commands that redirect/copy/edit into it. Reads pass.
const STATE_RE = /\.claude\/state\//;

function isStateFileWrite(toolName, input) {
  if (toolName === "Write" || toolName === "Edit" || toolName === "MultiEdit") {
    return STATE_RE.test(String(input?.file_path || ""));
  }
  if (toolName === "NotebookEdit") {
    return STATE_RE.test(String(input?.notebook_path || ""));
  }
  return false;
}

function bashWritesState(command) {
  if (!STATE_RE.test(command || "")) return false;
  const c = command;
  return (
    />{1,2}\s*["']?[^\s"']*\.claude\/state\//.test(c) || // echo … > .claude/state/x
    /\btee\b[^|;&]*\.claude\/state\//.test(c) ||
    /\b(cp|mv|install|rsync)\b[^|;&]*\.claude\/state\//.test(c) ||
    /\bsed\b[^|;&]*-i[^|;&]*\.claude\/state\//.test(c) ||
    /\b(truncate|dd|touch)\b[^|;&]*\.claude\/state\//.test(c) ||
    /\brm\b[^|;&]*\.claude\/state\//.test(c) ||
    /\b(node|python3?|perl|ruby)\b[^|;&]*-e[^|;&]*\.claude\/state\//.test(c)
  );
}

const raw = readStdin();
let payload = {};
try {
  payload = JSON.parse(raw);
} catch {
  process.exit(0); // can't parse → don't interfere
}

if (isStateFileWrite(payload.tool_name, payload.tool_input)) {
  process.stderr.write(
    "Writing .claude/state/** directly is blocked: gate state (review proofs, probe proofs, markers) is minted ONLY by the harness scripts after they verify the real thing.\n" +
      "Run the real command instead (codex-review.sh, milestone.mjs probe/commit, …). A human can manage state from a terminal.\n"
  );
  process.exit(2);
}

if (payload.tool_name !== "Bash") process.exit(0);
const command = payload.tool_input?.command || "";

if (bashWritesState(command)) {
  process.stderr.write(
    "This Bash command writes into .claude/state/** — blocked. Gate state is minted only by the harness scripts; forging or clearing it defeats the gates.\n" +
      "Reads (cat/tail/jq) are fine. A human can manage state from a terminal.\n"
  );
  process.exit(2);
}
INLINE_ALIASES = parseInlineAliases(command);

const danger = dangerousActionReason(command);
if (danger) {
  process.stderr.write(
    `${danger}\n` +
      `Destructive Bash is not available to the autonomous loop; use a human terminal for explicit recovery.\n`
  );
  process.exit(2);
}

// Decide which gate (if any) applies. Merge-to-main is the stronger protection,
// so check it first.
let action = null;
if (isMainMerge(command)) action = "merge_main";
else if (isGitCommit(command)) action = "commit";
if (!action) process.exit(0);

const { gitGate } = await import("./milestone.mjs");
const gate = gitGate(action);
if (gate.allow) {
  process.exit(0);
}
process.stderr.write(gate.reason + "\n");
process.exit(2);
