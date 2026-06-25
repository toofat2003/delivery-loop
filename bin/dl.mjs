#!/usr/bin/env node
// dl — the delivery-loop CLI. Scaffolds products, keeps a registry, drives the
// shared engine per-product with isolation (own dir / port / tmux session).
//
//   dl new <name> [--dir <path>] [--port <n>]   scaffold + register a product
//   dl init [dir]                                adopt an existing git repo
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
const JS_WRAPPERS = [
  "milestone.mjs",
  "acceptance-probe.mjs",
  "validate-harness-docs.mjs",
  "issues.mjs",
  "classify-tier.mjs",
  "issue-scheduler.mjs",
  "feature-resolve.mjs",
];
const SH_WRAPPERS = ["codex-review.sh", "codex-implement.sh", "interactive-loop.sh", "feature-loop.sh"];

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
function loopRunning(p) {
  const r = spawnSync("tmux", ["has-session", "-t", p.tmux], { stdio: "ignore" });
  return r.status === 0;
}

function productStatus(p) {
  const st = {
    phase: "—", milestone: "—", goalRef: "—", acDone: 0, acTotal: 0,
    goalAchieved: false, needsHuman: false, running: false, flag: "",
  };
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
  st.goalAchieved = fs.existsSync(path.join(p.path, ".claude/state/GOAL_ACHIEVED.md"));
  st.needsHuman = fs.existsSync(path.join(p.path, ".claude/state/needs-human.md"));
  st.running = loopRunning(p);
  st.flag = st.goalAchieved ? c.green("GOAL ✓") : st.needsHuman ? c.red("needs-human") : st.running ? c.cyan("running") : "";
  return st;
}

// Structured snapshot for `--json` (the data plane a supervising Claude polls).
function snapshot(reg, names) {
  return names.map((name) => {
    const p = reg.products[name];
    const st = productStatus(p);
    return {
      name, path: p.path, port: p.port, tmux: p.tmux,
      engineVersion: p.engineVersion,
      phase: st.phase, milestone: st.milestone, goalRef: st.goalRef,
      ac: { done: st.acDone, total: st.acTotal },
      running: st.running, goalAchieved: st.goalAchieved, needsHuman: st.needsHuman,
      needsHumanFile: st.needsHuman ? path.join(p.path, ".claude/state/needs-human.md") : null,
    };
  });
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

// ── version cache (the "shared engine + version pin" model) ──────────────────
// Engines are cached once per version under ~/.delivery-loop/versions/<v>/engine.
// Products pin a version (dl.lock.json.enginePath -> a cache dir), so they are
// independent of where the `dl` package itself happens to live, and many
// versions can coexist. `dl upgrade` rolls a product's pin forward.
function versionsDir() {
  return path.join(HOME, "versions");
}
function cachedEngineDir(v) {
  return path.join(versionsDir(), v, "engine");
}
function ensureEngineCached(v, { force = false } = {}) {
  const dst = cachedEngineDir(v);
  const cached = fs.existsSync(path.join(dst, "scripts/milestone.mjs"));
  if (cached && !force) return dst;
  if (!cached && v !== PKG.version) {
    die(`engine version ${v} is not cached. Install delivery-loop@${v} and run \`dl versions\`, or use --to a cached version.`);
  }
  if (force && v !== PKG.version) {
    die(`--force can only re-cache the running CLI's version (${PKG.version}), not ${v}.`);
  }
  // (re)populate the cache from this package's engine
  fs.rmSync(dst, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  copyDir(ENGINE_DIR, dst);
  return dst;
}

// (Re)write the harness footprint + engine-pinned content into a product dir.
// Used by `dl new` and `dl upgrade`. Product-authored files (docs/00_GOAL.md,
// 01_…, .claude/acceptance-probes.json, .claude/state) are NEVER touched here.
function installProductFiles(dir, engineDir, { overwriteSettings = true } = {}) {
  fs.mkdirSync(path.join(dir, ".claude/scripts"), { recursive: true });
  fs.mkdirSync(path.join(dir, "docs/plans"), { recursive: true });

  // the one real vendored file + the canonical-path wrappers
  fs.copyFileSync(path.join(PKG_ROOT, "scaffold/dl-shim.mjs"), path.join(dir, ".claude/scripts/dl-shim.mjs"));
  const settingsDst = path.join(dir, ".claude/settings.json");
  if (overwriteSettings || !fs.existsSync(settingsDst)) {
    fs.copyFileSync(path.join(PKG_ROOT, "scaffold/settings.json"), settingsDst);
  }
  for (const w of JS_WRAPPERS) fs.writeFileSync(path.join(dir, ".claude/scripts", w), jsWrapper(w));
  for (const w of SH_WRAPPERS) {
    const f = path.join(dir, ".claude/scripts", w);
    fs.writeFileSync(f, shWrapper(w));
    fs.chmodSync(f, 0o755);
  }

  // engine-pinned content the in-session agent reads
  copyDir(path.join(engineDir, "skills"), path.join(dir, ".claude/skills"));
  copyDir(path.join(engineDir, "prompts"), path.join(dir, ".claude/prompts"));
  copyDir(path.join(engineDir, "templates"), path.join(dir, "templates"));
  fs.copyFileSync(path.join(engineDir, "docs/PROTOCOL.md"), path.join(dir, "docs/PROTOCOL.md"));
  fs.copyFileSync(path.join(engineDir, "docs/AUTHORING.md"), path.join(dir, "docs/AUTHORING.md"));
  fs.copyFileSync(path.join(engineDir, "harness.config.example.sh"), path.join(dir, "harness.config.example.sh"));
  const claudeMd = path.join(engineDir, "CLAUDE.md");
  if (fs.existsSync(claudeMd)) {
    fs.copyFileSync(claudeMd, path.join(dir, "CLAUDE.md"));
    fs.copyFileSync(claudeMd, path.join(dir, "AGENTS.md"));
  }
}

function harnessExampleContent() {
  return (
    "# delivery-loop secrets for THIS product. Copy to `.env.harness` and fill in.\n" +
    "# Loaded ONLY inside probe / build / serve subprocesses — NEVER into the AI\n" +
    "# agent's own environment. `.env.harness` is gitignored. `dl run`/`dl exec`\n" +
    "# auto-set HARNESS_ENV_FILE to it.\n" +
    "# ANTHROPIC_API_KEY=\n# OPENAI_API_KEY=\n# DATABASE_URL=\n# STRIPE_SECRET_KEY=\n"
  );
}

function installProductFilesBrownfield(dir, engineDir, docsDir) {
  const skipped = [];
  fs.mkdirSync(path.join(dir, ".claude/scripts"), { recursive: true });

  fs.copyFileSync(path.join(PKG_ROOT, "scaffold/dl-shim.mjs"), path.join(dir, ".claude/scripts/dl-shim.mjs"));
  for (const w of JS_WRAPPERS) {
    const f = path.join(dir, ".claude/scripts", w);
    if (fs.existsSync(f)) skipped.push(w);
    else fs.writeFileSync(f, jsWrapper(w));
  }
  for (const w of SH_WRAPPERS) {
    const f = path.join(dir, ".claude/scripts", w);
    if (fs.existsSync(f)) {
      skipped.push(w);
      continue;
    }
    fs.writeFileSync(f, shWrapper(w));
    fs.chmodSync(f, 0o755);
  }

  const settingsSrc = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, "scaffold/settings.json"), "utf8"));
  const settingsDst = path.join(dir, ".claude/settings.json");
  if (!fs.existsSync(settingsDst)) {
    fs.copyFileSync(path.join(PKG_ROOT, "scaffold/settings.json"), settingsDst);
  } else {
    try {
      const existing = JSON.parse(fs.readFileSync(settingsDst, "utf8"));
      if (!existing.hooks || typeof existing.hooks !== "object" || Array.isArray(existing.hooks)) existing.hooks = {};
      for (const event of ["SessionStart", "PreCompact", "Stop", "PreToolUse"]) {
        const srcEntries = settingsSrc.hooks?.[event] || [];
        if (!Array.isArray(existing.hooks[event])) existing.hooks[event] = [];
        for (const srcEntry of srcEntries) {
          const srcCommands = (srcEntry.hooks || []).map((h) => h.command).filter(Boolean);
          const hasCommand = existing.hooks[event].some((entry) =>
            (entry.hooks || []).some((hook) => srcCommands.includes(hook.command))
          );
          if (!hasCommand) existing.hooks[event].push(JSON.parse(JSON.stringify(srcEntry)));
        }
      }
      fs.writeFileSync(settingsDst, JSON.stringify(existing, null, 2) + "\n");
    } catch {
      fs.writeFileSync(settingsDst + ".dl-merge", JSON.stringify(settingsSrc, null, 2) + "\n");
      process.stderr.write(c.yellow("warn: could not parse .claude/settings.json; wrote .claude/settings.json.dl-merge\n"));
    }
  }

  copyDir(path.join(engineDir, "skills"), path.join(dir, ".claude/skills"));
  copyDir(path.join(engineDir, "prompts"), path.join(dir, ".claude/prompts"));

  fs.mkdirSync(path.join(dir, docsDir, "plans"), { recursive: true });
  for (const doc of ["PROTOCOL.md", "AUTHORING.md"]) {
    const dst = path.join(dir, docsDir, doc);
    if (!fs.existsSync(dst)) fs.copyFileSync(path.join(engineDir, "docs", doc), dst);
  }

  const claudeMd = path.join(engineDir, "CLAUDE.md");
  if (fs.existsSync(claudeMd)) {
    const body = fs.readFileSync(claudeMd, "utf8");
    const section = "\n<!-- BEGIN delivery-loop -->\n" + body + "\n<!-- END delivery-loop -->\n";
    for (const f of ["CLAUDE.md", "AGENTS.md"]) {
      const dst = path.join(dir, f);
      if (!fs.existsSync(dst)) fs.writeFileSync(dst, body);
      else {
        const existing = fs.readFileSync(dst, "utf8");
        if (!existing.includes("<!-- BEGIN delivery-loop -->")) fs.appendFileSync(dst, section);
      }
    }
  }

  const gitignore = path.join(dir, ".gitignore");
  const required = [".claude/state/", ".env.harness", ".env"];
  const existing = fs.existsSync(gitignore) ? fs.readFileSync(gitignore, "utf8") : "";
  const lines = existing.split(/\r?\n/);
  const missing = required.filter((line) => !lines.includes(line));
  if (missing.length) {
    const prefix = existing && !existing.endsWith("\n") ? "\n" : "";
    fs.appendFileSync(gitignore, prefix + missing.join("\n") + "\n");
  } else if (!fs.existsSync(gitignore)) {
    fs.writeFileSync(gitignore, "");
  }

  const envExample = path.join(dir, ".env.harness.example");
  if (!fs.existsSync(envExample)) fs.writeFileSync(envExample, harnessExampleContent());
  return skipped;
}

function writeLock(dir, lock) {
  fs.writeFileSync(path.join(dir, "dl.lock.json"), JSON.stringify(lock, null, 2) + "\n");
}

function detectLightCheck(dir) {
  const pkgFile = path.join(dir, "package.json");
  if (!fs.existsSync(pkgFile)) return "";
  try {
    const scripts = JSON.parse(fs.readFileSync(pkgFile, "utf8")).scripts || {};
    if (scripts.typecheck && scripts.test) return "npm run typecheck && npm test";
    if (scripts.test) return "npm test";
    if (scripts.typecheck) return "npm run typecheck";
    if (scripts.build) return "npm run build";
    if (scripts.lint) return "npm run lint";
  } catch {}
  return "";
}

function sanitizedName(raw) {
  return raw.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^-+|-+$/g, "");
}

function cmdNew(args) {
  const name = args._[0];
  if (!name) die("usage: dl new <name> [--dir <path>] [--port <n>] [--link]");
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) die(`invalid name '${name}' (use kebab-case: a-z 0-9 -)`);
  const reg = readRegistry();
  if (reg.products[name]) die(`product '${name}' already registered at ${reg.products[name].path}`);

  const dir = path.resolve(args.dir || path.join(process.cwd(), name));
  if (fs.existsSync(dir) && fs.readdirSync(dir).length) die(`target dir not empty: ${dir}`);
  const port = args.port ? Number(args.port) : nextPort(reg);
  const tmux = `dl-${name}`;
  // --link pins straight at this package's engine/ (live, for harness dev);
  // default pins at the version cache (production: location-independent).
  const enginePath = args.link ? ENGINE_DIR : ensureEngineCached(PKG.version);

  installProductFiles(dir, enginePath, { overwriteSettings: true });
  fs.writeFileSync(path.join(dir, ".gitignore"), ".claude/state/\nnode_modules/\n*.log\n.DS_Store\n.env\n.env.harness\n");
  // Where API keys / tokens go. Loaded ONLY into probe/build/serve subprocesses
  // (never the agent's env). `dl run`/`dl exec` auto-point HARNESS_ENV_FILE here.
  fs.writeFileSync(path.join(dir, ".env.harness.example"), harnessExampleContent());
  const createdAt = new Date().toISOString();
  writeLock(dir, {
    name, enginePath, engineVersion: PKG.version, port, tmux,
    mainBranch: "main", docsDir: "docs", lightCheck: "", createdAt,
  });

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

  reg.products[name] = {
    path: dir, port, tmux, enginePath, engineVersion: PKG.version,
    mainBranch: "main", docsDir: "docs", lightCheck: "", createdAt,
  };
  writeRegistry(reg);

  process.stdout.write(
    c.green("✓ created ") + c.bold(name) + "\n" +
      `  dir   ${dir}\n  port  ${port}\n  tmux  ${tmux}\n  engine ${PKG.version} ${c.dim(enginePath)}\n\n` +
      "next:\n" +
      `  cd ${dir}\n` +
      `  claude            ${c.dim("# then: 「この事業アイデアから要件定義して」 (author-harness-docs)")}\n` +
      `  dl status ${name}\n`
  );
}

function cmdInit(args) {
  const dir = path.resolve(args._[0] || process.cwd());
  const git = spawnSync("git", ["-C", dir, "rev-parse", "--is-inside-work-tree"], { stdio: "ignore" });
  if (git.status !== 0) die(`not a git repo: ${dir} — use \`dl new\` for a fresh project, or \`git init\` here first`);

  const rawBase = path.basename(dir);
  const name = args.name || sanitizedName(rawBase);
  if (!name) die(`could not derive product name from '${rawBase}' — pass --name <n>`);
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) die(`invalid name '${name}' (use kebab-case: a-z 0-9 -)`);
  if (!args.name && name !== rawBase) process.stderr.write(c.yellow("note: ") + `sanitized product name '${rawBase}' → '${name}'\n`);

  const reg = readRegistry();
  const existingProduct = reg.products[name];
  if (existingProduct && path.resolve(existingProduct.path) !== dir) {
    die(`product '${name}' already registered at ${existingProduct.path} — pass --name`);
  }
  const port = args.port ? Number(args.port) : existingProduct?.port || nextPort(reg);
  const tmux = existingProduct?.tmux || `dl-${name}`;
  const enginePath = args.link ? ENGINE_DIR : ensureEngineCached(PKG.version);
  let mainBranch = "main";
  try {
    mainBranch = execFileSync("git", ["-C", dir, "symbolic-ref", "--short", "HEAD"], { encoding: "utf8" }).trim() || "main";
  } catch {}
  const docsDir = args["docs-dir"] || "docs";
  const lightCheck = args["light-check"] || detectLightCheck(dir) || "";
  const skipped = installProductFilesBrownfield(dir, enginePath, docsDir);
  const createdAt = existingProduct?.createdAt || new Date().toISOString();

  const entry = {
    path: dir, port, tmux, enginePath, engineVersion: PKG.version,
    mainBranch, docsDir, lightCheck, brownfield: true, createdAt,
  };
  reg.products[name] = entry;
  writeRegistry(reg);
  writeLock(dir, {
    name, enginePath, engineVersion: PKG.version, port, tmux,
    mainBranch, docsDir, lightCheck, brownfield: true, createdAt,
  });

  process.stdout.write(
    c.green("✓ adopted ") + c.bold(name) + "\n" +
      `  dir        ${dir}\n` +
      `  port       ${port}\n` +
      `  tmux       ${tmux}\n` +
      `  mainBranch ${mainBranch}\n` +
      `  engine     ${PKG.version} ${c.dim(enginePath)}\n` +
      (lightCheck ? `  lightCheck ${lightCheck}\n` : `  lightCheck ${c.dim("none (set with --light-check <cmd>)")}\n`) +
      (skipped.length ? c.yellow(`  skipped wrappers already present: ${skipped.join(", ")}\n`) : "") +
      "\nnext:\n" +
      `  review:  git -C ${dir} status\n` +
      "  docs:    skip business discovery — first DOCUMENT what the existing code already does\n" +
      "           (02_CONTEXT/04_PRODUCT), then define the improvement's GOAL + AC, then probes\n" +
      `  check:   dl exec ${name} -- validate-docs\n` +
      `  run:     dl run ${name}\n`
  );
}

function cmdVersions() {
  const vd = versionsDir();
  let vs = [];
  try {
    vs = fs.readdirSync(vd).filter((v) => fs.existsSync(path.join(vd, v, "engine/scripts/milestone.mjs")));
  } catch {}
  if (!vs.includes(PKG.version)) vs.push(PKG.version + c.dim(" (not yet cached — run `dl new`/`dl upgrade`)"));
  process.stdout.write(c.bold("cached engine versions\n"));
  for (const v of vs.sort()) {
    const bare = stripAnsi(v).split(" ")[0];
    const tag = bare === PKG.version ? c.green("  ← this CLI") : "";
    process.stdout.write(`  ${v}${tag}\n`);
  }
  process.stdout.write(c.dim(`\ncache: ${vd}\n`));
}

function cmdUpgrade(args) {
  const name = args._[0];
  if (!name) die("usage: dl upgrade <name> [--to <version>] [--force] [--no-selftest]");
  const reg = readRegistry();
  const p = reg.products[name];
  if (!p) die(`unknown product: ${name}`);
  const target = args.to || PKG.version;
  const from = p.engineVersion;
  const engineDir = ensureEngineCached(target, { force: !!args.force });

  // 1. engine health: the target engine must pass its own full-loop self-test.
  if (!args["no-selftest"]) {
    process.stdout.write(c.dim(`· self-testing engine ${target} …\n`));
    const st = spawnSync("node", [path.join(engineDir, "scripts/harness-selftest.mjs")], { stdio: ["ignore", "ignore", "inherit"] });
    if (st.status !== 0) die(`engine ${target} failed its self-test — pin NOT changed (still ${from}).`);
  }
  // 2. product compat: if the product is authored, its docs must still validate.
  if (fs.existsSync(path.join(p.path, "docs/00_GOAL.md"))) {
    process.stdout.write(c.dim(`· validating ${name} docs against engine ${target} …\n`));
    const vd = spawnSync("node", [path.join(engineDir, "scripts/milestone.mjs"), "validate-docs"], {
      cwd: p.path,
      stdio: ["ignore", "ignore", "inherit"],
      env: { ...process.env, CLAUDE_PROJECT_DIR: p.path, DL_PORT: String(p.port) },
    });
    if (vd.status !== 0) die(`${name} docs do not validate against engine ${target} — pin NOT changed (still ${from}).`);
  }

  // 3. roll the pin forward + refresh engine-pinned content (keep settings.json).
  installProductFiles(p.path, engineDir, { overwriteSettings: false });
  const lock = (() => {
    try { return JSON.parse(fs.readFileSync(path.join(p.path, "dl.lock.json"), "utf8")); } catch { return {}; }
  })();
  writeLock(p.path, { ...lock, name, enginePath: engineDir, engineVersion: target, port: p.port, tmux: p.tmux });
  reg.products[name] = { ...p, enginePath: engineDir, engineVersion: target };
  writeRegistry(reg);
  process.stdout.write(c.green(`✓ ${name} upgraded`) + `  engine ${from} → ${c.bold(target)}\n`);
}

function fmtRow(cols, widths) {
  return cols.map((s, i) => String(s).padEnd(widths[i])).join("  ");
}

function cmdLs(args) {
  const reg = readRegistry();
  const names = Object.keys(reg.products);
  if (args && args.json) {
    process.stdout.write(JSON.stringify(snapshot(reg, names), null, 2) + "\n");
    return;
  }
  if (!names.length) {
    process.stdout.write(c.dim("no products yet — `dl new <name>`\n"));
    return;
  }
  const rows = names.map((n) => {
    const p = reg.products[n];
    const st = productStatus(p);
    return [n, st.running ? "●" : "·", st.phase, st.milestone, `${st.acDone}/${st.acTotal}`, String(p.port), st.flag];
  });
  const header = ["NAME", "RUN", "PHASE", "MILESTONE", "AC", "PORT", ""];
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
  if (args.json) {
    const known = names.filter((n) => reg.products[n]);
    process.stdout.write(JSON.stringify(args._[0] ? snapshot(reg, known)[0] || null : snapshot(reg, known), null, 2) + "\n");
    return;
  }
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
        `  port      ${p.port}     tmux ${p.tmux}  ${st.running ? c.cyan("(loop running)") : c.dim("(idle)")}\n` +
        `  phase     ${st.phase}\n` +
        `  milestone ${st.milestone}  ${c.dim("→ " + st.goalRef)}\n` +
        `  AC        ${st.acDone}/${st.acTotal} done\n` +
        `  secrets   ${secretsFile(p) ? c.green("✓ " + path.basename(secretsFile(p))) : c.dim("none (cp .env.harness.example .env.harness)")}\n` +
        (st.needsHuman ? c.red(`  ⚠ needs-human: ${path.join(p.path, ".claude/state/needs-human.md")}\n`) : "")
    );
  }
}

function cmdWatch(args) {
  const interval = Number(args.interval || 5) * 1000;
  const tick = () => {
    process.stdout.write("\x1b[2J\x1b[H"); // clear + home
    process.stdout.write(c.bold(`delivery-loop · ${new Date().toLocaleTimeString()}`) + c.dim(`  (every ${interval / 1000}s, Ctrl-C to exit)\n\n`));
    cmdLs({ _: [] });
    const reg = readRegistry();
    const needs = snapshot(reg, Object.keys(reg.products)).filter((s) => s.needsHuman);
    if (needs.length) process.stdout.write("\n" + c.red(`⚠ needs-human: ${needs.map((n) => n.name).join(", ")}\n`));
  };
  tick();
  const t = setInterval(tick, interval);
  process.on("SIGINT", () => {
    clearInterval(t);
    process.stdout.write("\n");
    process.exit(0);
  });
}

function cmdExec(args) {
  const name = args._[0];
  if (!name) die("usage: dl exec <name> -- <milestone args...>");
  const reg = readRegistry();
  const p = reg.products[name];
  if (!p) die(`unknown product: ${name}`);
  const passthrough = args._.slice(1);
  const env = { ...process.env, ...productConfigEnv(p), CLAUDE_PROJECT_DIR: p.path, DL_PORT: String(p.port) };
  const sf = secretsFile(p);
  if (sf) env.HARNESS_ENV_FILE = sf;
  const res = spawnSync("node", [path.join(p.enginePath, "scripts/milestone.mjs"), ...passthrough], {
    cwd: p.path,
    stdio: "inherit",
    env,
  });
  process.exit(res.status == null ? 1 : res.status);
}

// The product's secrets file, if any: an explicit HARNESS_ENV_FILE wins, else
// the product's .env.harness / .env. Loaded by the engine ONLY into
// probe/build/serve subprocesses, never the agent env.
function secretsFile(p) {
  if (process.env.HARNESS_ENV_FILE) return process.env.HARNESS_ENV_FILE;
  for (const f of [".env.harness", ".env"]) {
    const abs = path.join(p.path, f);
    if (fs.existsSync(abs)) return abs;
  }
  return null;
}

function productConfigEnv(p) {
  const cfg = { ...p };
  if (!cfg.mainBranch || !cfg.docsDir || !cfg.lightCheck) {
    try {
      const lock = JSON.parse(fs.readFileSync(path.join(p.path, "dl.lock.json"), "utf8"));
      if (!cfg.mainBranch && lock.mainBranch) cfg.mainBranch = lock.mainBranch;
      if (!cfg.docsDir && lock.docsDir) cfg.docsDir = lock.docsDir;
      if (!cfg.lightCheck && lock.lightCheck) cfg.lightCheck = lock.lightCheck;
    } catch {}
  }
  const env = {};
  if (cfg.mainBranch) env.MILESTONE_MAIN_BRANCH = cfg.mainBranch;
  if (cfg.docsDir && cfg.docsDir !== "docs") env.MILESTONE_AI_DOCS = cfg.docsDir;
  if (cfg.lightCheck && process.env.MILESTONE_LIGHT_CHECK === undefined) env.MILESTONE_LIGHT_CHECK = cfg.lightCheck;
  return env;
}

function loopEnv(p) {
  const env = {
    ...process.env,
    ...productConfigEnv(p),
    CLAUDE_PROJECT_DIR: p.path,
    DL_PORT: String(p.port),
    INTERACTIVE_LOOP_CWD: p.path,
    INTERACTIVE_LOOP_TMUX: p.tmux,
  };
  const sf = secretsFile(p);
  if (sf) env.HARNESS_ENV_FILE = sf;
  return env;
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

function cmdFeatures(args) {
  const name = args._[0];
  if (!name) die("usage: dl features <name> [--bg]");
  const reg = readRegistry();
  const p = reg.products[name];
  if (!p) die(`unknown product: ${name}`);
  const loop = path.join(p.enginePath, "scripts/feature-loop.sh");
  if (!fs.existsSync(loop)) die(`engine feature-loop.sh not found: ${loop}`);
  const log = path.join(p.path, ".claude/state/feature-loop.log");
  const stop = path.join(p.path, ".claude/state/feature-loop.stop");
  const tmux = `dlf-${name}`;
  const env = {
    ...loopEnv(p),
    FEATURE_LOOP_CWD: p.path,
    FEATURE_LOOP_LOG: log,
    FEATURE_LOOP_TMUX: tmux,
  };

  if (args.bg) {
    fs.mkdirSync(path.dirname(log), { recursive: true });
    const out = fs.openSync(log, "a");
    const ch = spawn("bash", [loop], { cwd: p.path, env, detached: true, stdio: ["ignore", out, out] });
    ch.unref();
    process.stdout.write(
      c.green(`✓ ${name} feature loop started in background`) + ` (pid ${ch.pid}, tmux ${tmux})\n` +
        `  tail -f ${log} to watch\n  touch ${stop} to stop\n`
    );
    return;
  }
  process.stdout.write(c.dim(`running ${name} feature loop in foreground (Ctrl-C to stop; tmux ${tmux})\n`));
  const res = spawnSync("bash", [loop], { cwd: p.path, env, stdio: "inherit" });
  process.exit(res.status == null ? 1 : res.status);
}

function cmdIssues(args) {
  const name = args._[0];
  if (!name) die("usage: dl issues <name>");
  const reg = readRegistry();
  const p = reg.products[name];
  if (!p) die(`unknown product: ${name}`);
  const env = loopEnv(p);
  const steps = [
    ["ingest open issues", path.join(p.enginePath, "scripts/issues.mjs"), ["ingest"]],
    ["classify tiers", path.join(p.enginePath, "scripts/classify-tier.mjs"), ["classify"]],
    ["ready issue dashboard", path.join(p.enginePath, "scripts/issue-scheduler.mjs"), ["ready"]],
  ];

  for (let i = 0; i < steps.length; i++) {
    const [label, script, stepArgs] = steps[i];
    process.stdout.write(c.bold(`\n${label}\n`));
    const res = spawnSync("node", [script, ...stepArgs], { cwd: p.path, env, stdio: "inherit" });
    if (res.status !== 0) {
      const status = res.status == null ? 1 : res.status;
      if (i === 0) process.exit(status);
      process.stdout.write(c.yellow(`warning: ${label} failed with exit ${status}\n`));
    }
  }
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

function cmdSupervise(args) {
  // Mode 2 — "Claude monitors the fleet" — is meant to run from the session you
  // are ALREADY in (Claude Code / Desktop): kick off `dl run --bg` in the
  // background and watch it with `dl ls` / `dl logs` from the same session. No
  // separate Claude is spawned. `install` makes the supervisor skill available
  // so "supervise my products" triggers it in your existing sessions.
  const sub = args._[0];

  if (sub === "install") {
    const base = args.project ? path.resolve(args.project) : os.homedir();
    const dest = path.join(base, ".claude/skills/delivery-loop-supervisor");
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    copyDir(path.join(ENGINE_DIR, "skills/delivery-loop-supervisor"), dest);
    process.stdout.write(
      c.green("✓ supervisor skill installed: ") + dest + "\n" +
        c.dim('  In any Claude session there, say: "supervise my delivery-loop products".\n') +
        c.dim("  It polls `dl ls --json`, triages needs-human, starts idle loops, reports the fleet.\n")
    );
    return;
  }

  // Optional: a dedicated workspace + a freshly spawned claude (only if asked).
  if (args.launch) {
    const dir = path.resolve(typeof args.launch === "string" ? args.launch : args.dir || path.join(HOME, "supervisor"));
    fs.mkdirSync(path.join(dir, ".claude/skills"), { recursive: true });
    copyDir(path.join(ENGINE_DIR, "skills/delivery-loop-supervisor"), path.join(dir, ".claude/skills/delivery-loop-supervisor"));
    process.stdout.write(c.green("✓ supervisor workspace: ") + dir + c.dim(" — launching claude…\n"));
    const res = spawnSync(process.env.CLAUDE_BIN || "claude", [], { cwd: dir, stdio: "inherit" });
    process.exit(res.status == null ? 1 : res.status);
  }

  // Default: explain supervising from the session you're already in.
  process.stdout.write(
    c.bold("Supervise the fleet from the session you're already in") + " — no extra Claude needed:\n" +
      `  dl run <name> --bg     ${c.dim("# push a product's loop to the background")}\n` +
      `  dl ls                  ${c.dim("# RUN / phase / milestone / AC for every product")}\n` +
      `  dl ls --json           ${c.dim("# machine-readable, for the agent to poll")}\n` +
      `  dl logs <name>         ${c.dim("# tail one background loop")}\n` +
      `  dl watch               ${c.dim("# live dashboard")}\n\n` +
      c.bold('Make "supervise my products" a triggerable skill in your sessions:') + "\n" +
      `  dl supervise install                 ${c.dim("# → ~/.claude/skills (all your sessions)")}\n` +
      `  dl supervise install --project <dir> ${c.dim("# → that repo's .claude/skills")}\n` +
      c.dim("\n  (advanced) dl supervise --launch [dir]   spawn a dedicated supervisor Claude\n")
  );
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
      "  dl new <name> [--dir <path>] [--port <n>] [--link]   scaffold + register a product\n" +
      "  dl init [dir] [--name <n>] [--docs-dir <d>] [--light-check <cmd>]   adopt an EXISTING git repo (brownfield)\n" +
      "  dl ls [--json]                               dashboard of all products\n" +
      "  dl status [name] [--json]                    detail for one (or all) products\n" +
      "  dl watch [--interval <s>]                    live auto-refreshing dashboard\n" +
      "  dl exec <name> -- <args...>                  run the engine (milestone) against a product\n" +
      "  dl run <name> [--bg]                         start the unattended loop (own tmux + port)\n" +
      "  dl features <name> [--bg]                    run the feature-add loop (Issue-driven, T0 auto-resolve)\n" +
      "  dl issues <name>                             ingest + classify open issues (tier dashboard)\n" +
      "  dl stop <name>                               ask the loop to stop after the current turn\n" +
      "  dl logs <name> [--no-follow]                 tail the loop log\n" +
      "  dl attach <name>                             tmux attach to the product's loop session\n" +
      "  dl supervise [install]                       supervise the fleet from your current session\n" +
      "  dl upgrade <name> [--to <v>] [--force] [--no-selftest]  roll/refresh a product's engine pin\n" +
      "  dl versions                                  list cached engine versions\n" +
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
  case "init": cmdInit(args); break;
  case "ls": case "list": cmdLs(args); break;
  case "status": cmdStatus(args); break;
  case "exec": cmdExec(args); break;
  case "run": cmdRun(args); break;
  case "features": cmdFeatures(args); break;
  case "issues": cmdIssues(args); break;
  case "stop": cmdStop(args); break;
  case "logs": cmdLogs(args); break;
  case "attach": cmdAttach(args); break;
  case "watch": cmdWatch(args); break;
  case "supervise": cmdSupervise(args); break;
  case "upgrade": cmdUpgrade(args); break;
  case "versions": cmdVersions(); break;
  case "doctor": cmdDoctor(); break;
  case undefined: case "help": case "--help": case "-h": cmdHelp(); break;
  default: die(`unknown command: ${cmd}\nrun \`dl help\``);
}
