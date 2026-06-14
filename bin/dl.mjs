#!/usr/bin/env node
// dl — the delivery-loop CLI. Scaffolds products, keeps a registry, drives the
// shared engine per-product with isolation (own dir / port / tmux session).
//
//   dl new <name> [--dir <path>] [--port <n>]   scaffold + register a product
//   dl ls                                        dashboard of all products
//   dl status [name]                             detail for one (or all) products
//   dl exec <name> -- <milestone args...>        run the engine against a product
//   dl doctor                                    check the local toolchain
//
// The engine ships inside this package (engine/). Each product pins the engine
// it was created with via dl.lock.json -> enginePath (the version-pin; a shared
// version cache layers on later without changing this contract).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, "..");
const ENGINE_DIR = path.join(PKG_ROOT, "engine");
const PKG = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, "package.json"), "utf8"));

const HOME = process.env.DL_HOME || path.join(os.homedir(), ".delivery-loop");
const REGISTRY_FILE = path.join(HOME, "registry.json");
const PORT_BASE = Number(process.env.DL_PORT_BASE || 4300);

// Wrappers generated into each product's .claude/scripts so the canonical
// `node .claude/scripts/<x>` commands keep working against the shared engine.
const JS_WRAPPERS = ["milestone.mjs", "acceptance-probe.mjs", "validate-harness-docs.mjs"];
const SH_WRAPPERS = ["codex-review.sh", "codex-implement.sh", "interactive-loop.sh"];

const c = {
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  cyan: (s) => `\x1b[36m${s}\x1b[0m`,
};

function die(msg) {
  process.stderr.write(c.red("error: ") + msg + "\n");
  process.exit(1);
}

// ── registry ───────────────────────────────────────────────────────────────
function readRegistry() {
  try {
    return JSON.parse(fs.readFileSync(REGISTRY_FILE, "utf8"));
  } catch {
    return { products: {} };
  }
}
function writeRegistry(reg) {
  fs.mkdirSync(HOME, { recursive: true });
  fs.writeFileSync(REGISTRY_FILE, JSON.stringify(reg, null, 2) + "\n");
}
function nextPort(reg) {
  const used = new Set(Object.values(reg.products).map((p) => p.port));
  let port = PORT_BASE;
  while (used.has(port)) port += 1;
  return port;
}

// ── product status (read straight from the product's own state) ──────────────
function productStatus(p) {
  const st = { phase: "—", milestone: "—", goalRef: "—", acDone: 0, acTotal: 0, flag: "" };
  try {
    const m = JSON.parse(fs.readFileSync(path.join(p.path, ".claude/state/milestone.json"), "utf8"));
    st.phase = m.phase || "—";
    st.milestone = m.id || m.milestone || "—";
    st.goalRef = m.goalRef || "—";
  } catch {}
  try {
    const ac = fs.readFileSync(path.join(p.path, "docs/01_ACCEPTANCE_CRITERIA.md"), "utf8");
    st.acDone = (ac.match(/^\s*-\s*\[x\]/gim) || []).length;
    st.acTotal = (ac.match(/^\s*-\s*\[[x ]\]/gim) || []).length;
  } catch {}
  if (fs.existsSync(path.join(p.path, ".claude/state/GOAL_ACHIEVED.md"))) st.flag = c.green("GOAL ✓");
  else if (fs.existsSync(path.join(p.path, ".claude/state/needs-human.md"))) st.flag = c.red("needs-human");
  return st;
}

// ── scaffold ─────────────────────────────────────────────────────────────────
function copyDir(src, dst) {
  fs.cpSync(src, dst, { recursive: true });
}
function jsWrapper(name) {
  return (
    "#!/usr/bin/env node\n" +
    `// Thin wrapper → shared delivery-loop engine. Real logic: engine/scripts/${name}\n` +
    'import { execEngine } from "./dl-shim.mjs";\n' +
    `process.exit(execEngine(${JSON.stringify(name)}, process.argv.slice(2)));\n`
  );
}
function shWrapper(name) {
  return (
    "#!/usr/bin/env bash\n" +
    `# Thin wrapper → shared delivery-loop engine. Real logic: engine/scripts/${name}\n` +
    "set -euo pipefail\n" +
    'DIR="$(cd "$(dirname "$0")" && pwd)"\n' +
    'ENGINE="$(node "$DIR/dl-shim.mjs" engine)"\n' +
    'export CLAUDE_PROJECT_DIR="${CLAUDE_PROJECT_DIR:-$(cd "$DIR/../.." && pwd)}"\n' +
    "DL_PORT_LOCK=\"$(node -e 'try{process.stdout.write(String(JSON.parse(require(\"fs\").readFileSync(process.env.CLAUDE_PROJECT_DIR+\"/dl.lock.json\")).port||\"\"))}catch(e){}')\"\n" +
    'export DL_PORT="${DL_PORT:-$DL_PORT_LOCK}"\n' +
    `exec "$ENGINE/scripts/${name}" "$@"\n`
  );
}

function cmdNew(args) {
  const name = args._[0];
  if (!name) die("usage: dl new <name> [--dir <path>] [--port <n>]");
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) die(`invalid name '${name}' (use kebab-case: a-z 0-9 -)`);
  const reg = readRegistry();
  if (reg.products[name]) die(`product '${name}' already registered at ${reg.products[name].path}`);

  const dir = path.resolve(args.dir || path.join(process.cwd(), name));
  if (fs.existsSync(dir) && fs.readdirSync(dir).length) die(`target dir not empty: ${dir}`);
  const port = args.port ? Number(args.port) : nextPort(reg);
  const tmux = `dl-${name}`;

  // dirs
  fs.mkdirSync(path.join(dir, ".claude/scripts"), { recursive: true });
  fs.mkdirSync(path.join(dir, "docs/plans"), { recursive: true });

  // the one real vendored file + the canonical-path wrappers
  fs.copyFileSync(path.join(PKG_ROOT, "scaffold/dl-shim.mjs"), path.join(dir, ".claude/scripts/dl-shim.mjs"));
  fs.copyFileSync(path.join(PKG_ROOT, "scaffold/settings.json"), path.join(dir, ".claude/settings.json"));
  for (const w of JS_WRAPPERS) {
    const f = path.join(dir, ".claude/scripts", w);
    fs.writeFileSync(f, jsWrapper(w));
  }
  for (const w of SH_WRAPPERS) {
    const f = path.join(dir, ".claude/scripts", w);
    fs.writeFileSync(f, shWrapper(w));
    fs.chmodSync(f, 0o755);
  }

  // content the in-session agent reads (pinned by engineVersion; dl upgrade refreshes)
  copyDir(path.join(ENGINE_DIR, "skills"), path.join(dir, ".claude/skills"));
  copyDir(path.join(ENGINE_DIR, "prompts"), path.join(dir, ".claude/prompts"));
  copyDir(path.join(ENGINE_DIR, "templates"), path.join(dir, "templates"));
  fs.copyFileSync(path.join(ENGINE_DIR, "docs/PROTOCOL.md"), path.join(dir, "docs/PROTOCOL.md"));
  fs.copyFileSync(path.join(ENGINE_DIR, "docs/AUTHORING.md"), path.join(dir, "docs/AUTHORING.md"));
  fs.copyFileSync(path.join(ENGINE_DIR, "harness.config.example.sh"), path.join(dir, "harness.config.example.sh"));

  // operating rules: copy from the engine's bundled CLAUDE.md if present
  const claudeMd = path.join(ENGINE_DIR, "CLAUDE.md");
  if (fs.existsSync(claudeMd)) {
    fs.copyFileSync(claudeMd, path.join(dir, "CLAUDE.md"));
    fs.copyFileSync(claudeMd, path.join(dir, "AGENTS.md"));
  }

  fs.writeFileSync(path.join(dir, ".gitignore"), ".claude/state/\nnode_modules/\n*.log\n.DS_Store\n");
  fs.writeFileSync(
    path.join(dir, "dl.lock.json"),
    JSON.stringify(
      { name, enginePath: ENGINE_DIR, engineVersion: PKG.version, port, tmux, createdAt: new Date().toISOString() },
      null,
      2
    ) + "\n"
  );

  // git init + first commit (best effort)
  try {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["add", "-A"], { cwd: dir });
    execFileSync("git", ["commit", "-qm", "scaffold: delivery-loop product"], {
      cwd: dir,
      env: { ...process.env, GIT_AUTHOR_NAME: "delivery-loop", GIT_AUTHOR_EMAIL: "dl@local", GIT_COMMITTER_NAME: "delivery-loop", GIT_COMMITTER_EMAIL: "dl@local" },
    });
  } catch (e) {
    process.stderr.write(c.yellow("warn: git init/commit skipped: ") + (e.message || e) + "\n");
  }

  reg.products[name] = { path: dir, port, tmux, enginePath: ENGINE_DIR, engineVersion: PKG.version, createdAt: new Date().toISOString() };
  writeRegistry(reg);

  process.stdout.write(
    c.green("✓ created ") + c.bold(name) + "\n" +
      `  dir   ${dir}\n  port  ${port}\n  tmux  ${tmux}\n  engine ${PKG.version}\n\n` +
      "next:\n" +
      `  cd ${dir}\n` +
      `  claude            ${c.dim("# then: 「この事業アイデアから要件定義して」 (author-harness-docs)")}\n` +
      `  dl status ${name}\n`
  );
}

function fmtRow(cols, widths) {
  return cols.map((s, i) => String(s).padEnd(widths[i])).join("  ");
}

function cmdLs() {
  const reg = readRegistry();
  const names = Object.keys(reg.products);
  if (!names.length) {
    process.stdout.write(c.dim("no products yet — `dl new <name>`\n"));
    return;
  }
  const rows = names.map((n) => {
    const p = reg.products[n];
    const st = productStatus(p);
    return [n, st.phase, st.milestone, `${st.acDone}/${st.acTotal}`, String(p.port), st.flag];
  });
  const header = ["NAME", "PHASE", "MILESTONE", "AC", "PORT", ""];
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => stripAnsi(r[i]).length)));
  process.stdout.write(c.dim(fmtRow(header, widths)) + "\n");
  for (const r of rows) process.stdout.write(fmtRow(r, widths) + "\n");
}

function stripAnsi(s) {
  return String(s).replace(/\x1b\[[0-9;]*m/g, "");
}

function cmdStatus(args) {
  const reg = readRegistry();
  const names = args._[0] ? [args._[0]] : Object.keys(reg.products);
  for (const n of names) {
    const p = reg.products[n];
    if (!p) {
      process.stderr.write(c.red(`unknown product: ${n}\n`));
      continue;
    }
    const st = productStatus(p);
    process.stdout.write(
      c.bold(n) + (st.flag ? "  " + st.flag : "") + "\n" +
        `  dir       ${p.path}\n` +
        `  engine    ${p.engineVersion}  ${c.dim(p.enginePath)}\n` +
        `  port      ${p.port}     tmux ${p.tmux}\n` +
        `  phase     ${st.phase}\n` +
        `  milestone ${st.milestone}  ${c.dim("→ " + st.goalRef)}\n` +
        `  AC        ${st.acDone}/${st.acTotal} done\n`
    );
  }
}

function cmdExec(args) {
  const name = args._[0];
  if (!name) die("usage: dl exec <name> -- <milestone args...>");
  const reg = readRegistry();
  const p = reg.products[name];
  if (!p) die(`unknown product: ${name}`);
  const passthrough = args._.slice(1);
  const res = spawnSync("node", [path.join(p.enginePath, "scripts/milestone.mjs"), ...passthrough], {
    cwd: p.path,
    stdio: "inherit",
    env: { ...process.env, CLAUDE_PROJECT_DIR: p.path, DL_PORT: String(p.port) },
  });
  process.exit(res.status == null ? 1 : res.status);
}

function loopEnv(p) {
  return {
    ...process.env,
    CLAUDE_PROJECT_DIR: p.path,
    DL_PORT: String(p.port),
    INTERACTIVE_LOOP_CWD: p.path,
    INTERACTIVE_LOOP_TMUX: p.tmux,
  };
}

function cmdRun(args) {
  const name = args._[0];
  if (!name) die("usage: dl run <name> [--bg]");
  const reg = readRegistry();
  const p = reg.products[name];
  if (!p) die(`unknown product: ${name}`);
  const loop = path.join(p.enginePath, "scripts/interactive-loop.sh");
  if (!fs.existsSync(loop)) die(`engine interactive-loop.sh not found: ${loop}`);
  const log = path.join(p.path, ".claude/state/interactive-loop.log");

  if (args.bg) {
    fs.mkdirSync(path.dirname(log), { recursive: true });
    const out = fs.openSync(log, "a");
    const ch = spawn("bash", [loop], { cwd: p.path, env: loopEnv(p), detached: true, stdio: ["ignore", out, out] });
    ch.unref();
    process.stdout.write(
      c.green(`✓ ${name} loop started in background`) + ` (pid ${ch.pid}, tmux ${p.tmux})\n` +
        `  logs  dl logs ${name}\n  watch dl ls\n  stop  dl stop ${name}\n`
    );
    return;
  }
  process.stdout.write(c.dim(`running ${name} loop in foreground (Ctrl-C to stop the supervisor; tmux ${p.tmux})\n`));
  const res = spawnSync("bash", [loop], { cwd: p.path, env: loopEnv(p), stdio: "inherit" });
  process.exit(res.status == null ? 1 : res.status);
}

function cmdStop(args) {
  const name = args._[0];
  if (!name) die("usage: dl stop <name>");
  const reg = readRegistry();
  const p = reg.products[name];
  if (!p) die(`unknown product: ${name}`);
  const stop = path.join(p.path, ".claude/state/interactive-loop.stop");
  fs.mkdirSync(path.dirname(stop), { recursive: true });
  fs.writeFileSync(stop, "stop requested via `dl stop` at " + new Date().toISOString() + "\n");
  process.stdout.write(c.yellow(`stop requested for ${name}`) + c.dim(" — the loop ends after the current turn\n"));
}

function cmdLogs(args) {
  const name = args._[0];
  if (!name) die("usage: dl logs <name> [--no-follow]");
  const reg = readRegistry();
  const p = reg.products[name];
  if (!p) die(`unknown product: ${name}`);
  const log = path.join(p.path, ".claude/state/interactive-loop.log");
  if (!fs.existsSync(log)) die(`no log yet for ${name} (run \`dl run ${name}\`)`);
  const tailArgs = args["no-follow"] ? ["-n", "200", log] : ["-n", "200", "-f", log];
  const res = spawnSync("tail", tailArgs, { stdio: "inherit" });
  process.exit(res.status == null ? 0 : res.status);
}

function cmdAttach(args) {
  const name = args._[0];
  if (!name) die("usage: dl attach <name>");
  const reg = readRegistry();
  const p = reg.products[name];
  if (!p) die(`unknown product: ${name}`);
  const res = spawnSync("tmux", ["attach", "-t", p.tmux], { stdio: "inherit" });
  process.exit(res.status == null ? 1 : res.status);
}

function cmdDoctor() {
  const checks = [
    ["node", ["--version"]],
    ["git", ["--version"]],
    ["tmux", ["-V"]],
    ["gh", ["--version"]],
    ["codex", ["--version"]],
  ];
  process.stdout.write(c.bold("toolchain\n"));
  for (const [bin, a] of checks) {
    try {
      const out = execFileSync(bin, a, { encoding: "utf8" }).split("\n")[0].trim();
      process.stdout.write(`  ${c.green("✓")} ${bin.padEnd(6)} ${c.dim(out)}\n`);
    } catch {
      process.stdout.write(`  ${c.yellow("·")} ${bin.padEnd(6)} ${c.dim("not found")}\n`);
    }
  }
  process.stdout.write(`\nengine    ${PKG.version}  ${c.dim(ENGINE_DIR)}\nhome      ${HOME}\n`);
}

function cmdHelp() {
  process.stdout.write(
    c.bold(`dl — delivery-loop ${PKG.version}\n\n`) +
      "  dl new <name> [--dir <path>] [--port <n>]   scaffold + register a product\n" +
      "  dl ls                                        dashboard of all products\n" +
      "  dl status [name]                             detail for one (or all) products\n" +
      "  dl exec <name> -- <args...>                  run the engine (milestone) against a product\n" +
      "  dl run <name> [--bg]                          start the unattended loop (own tmux + port)\n" +
      "  dl stop <name>                               ask the loop to stop after the current turn\n" +
      "  dl logs <name> [--no-follow]                 tail the loop log\n" +
      "  dl attach <name>                             tmux attach to the product's loop session\n" +
      "  dl doctor                                    check the local toolchain\n"
  );
}

// ── arg parsing (tiny) ───────────────────────────────────────────────────────
function parse(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      out._.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) out[key] = true;
      else {
        out[key] = next;
        i++;
      }
    } else out._.push(a);
  }
  return out;
}

const [cmd, ...rest] = process.argv.slice(2);
const args = parse(rest);
switch (cmd) {
  case "new": cmdNew(args); break;
  case "ls": case "list": cmdLs(); break;
  case "status": cmdStatus(args); break;
  case "exec": cmdExec(args); break;
  case "run": cmdRun(args); break;
  case "stop": cmdStop(args); break;
  case "logs": cmdLogs(args); break;
  case "attach": cmdAttach(args); break;
  case "doctor": cmdDoctor(); break;
  case undefined: case "help": case "--help": case "-h": cmdHelp(); break;
  default: die(`unknown command: ${cmd}\nrun \`dl help\``);
}
