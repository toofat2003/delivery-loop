#!/usr/bin/env node
// dl-shim — the core of the (tiny) harness footprint vendored into a product.
//
// The delivery-loop engine lives OUTSIDE the product (shared, version-pinned).
// This file (a) resolves the pinned engine for THIS product and (b) when run
// directly, dispatches Claude Code hooks to it. The thin wrapper scripts beside
// it (milestone.mjs, acceptance-probe.mjs, …) import execEngine() from here so
// that the canonical `node .claude/scripts/<x>` commands keep working unchanged
// while the real logic lives in the shared engine.
//
//   node .claude/scripts/dl-shim.mjs hook <name>   (session-start|precompact|stop|git-gate)
//   node .claude/scripts/dl-shim.mjs engine        → print resolved engine dir
//
// Engine resolution order:
//   1. $DL_ENGINE                     (explicit override; dev/tests)
//   2. dl.lock.json -> enginePath     (the version pinned for this product)

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_DIR =
  process.env.CLAUDE_PROJECT_DIR || path.resolve(HERE, "..", "..");

function fail(msg) {
  process.stderr.write(`[dl-shim] ${msg}\n`);
  process.exit(1);
}

export function readLock() {
  try {
    return JSON.parse(fs.readFileSync(path.join(PROJECT_DIR, "dl.lock.json"), "utf8"));
  } catch {
    return {};
  }
}

export function resolveEngine() {
  if (process.env.DL_ENGINE) return process.env.DL_ENGINE;
  const lock = readLock();
  if (lock.enginePath && fs.existsSync(lock.enginePath)) return lock.enginePath;
  fail(
    "cannot resolve the delivery-loop engine.\n" +
      "  Set $DL_ENGINE, or fix enginePath in dl.lock.json (run `dl upgrade`)."
  );
}

// Run an engine script (under engine/scripts/) as a child, with the product dir
// and its assigned port wired into the environment. Returns the child exit code.
export function execEngine(scriptName, args = []) {
  const engine = resolveEngine();
  const lock = readLock();
  const script = path.join(engine, "scripts", scriptName);
  if (!fs.existsSync(script)) fail(`engine script not found: ${script}`);
  const env = { ...process.env, CLAUDE_PROJECT_DIR: PROJECT_DIR };
  if (lock.port && !env.DL_PORT) env.DL_PORT = String(lock.port);
  const runner = scriptName.endsWith(".sh") ? "bash" : "node";
  const res = spawnSync(runner, [script, ...args], { stdio: "inherit", env });
  return res.status == null ? 1 : res.status;
}

const HOOKS = {
  "session-start": "hook-session-start.mjs",
  precompact: "hook-precompact.mjs",
  stop: "hook-stop.mjs",
  "git-gate": "hook-git-gate.mjs",
};

// Only act as a CLI when executed directly (not when imported by a wrapper).
if (path.resolve(process.argv[1] || "") === fileURLToPath(import.meta.url)) {
  const [cmd, sub] = process.argv.slice(2);
  if (cmd === "engine") {
    process.stdout.write(resolveEngine() + "\n");
    process.exit(0);
  }
  if (cmd !== "hook" || !HOOKS[sub]) {
    fail(`usage: dl-shim hook <${Object.keys(HOOKS).join("|")}> | dl-shim engine`);
  }
  process.exit(execEngine(HOOKS[sub]));
}
