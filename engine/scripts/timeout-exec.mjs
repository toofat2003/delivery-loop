#!/usr/bin/env node
// Reliable timeout for child processes — kills the ENTIRE process group on timeout.
//
// Why this exists: Node.js spawnSync({ timeout }) sends SIGTERM to the direct
// child only. If the child catches SIGTERM (e.g. Node.js processes often do) or
// has spawned grandchildren, spawnSync blocks forever. This wrapper spawns the
// command in its own process group (detached: true) and sends SIGKILL to the
// whole group on timeout. SIGKILL cannot be caught.
//
// Usage:
//   node timeout-exec.mjs <timeout-ms> [--input <file>] -- <command> [args...]
//
// Stdin: forwarded to the child (or --input file piped in).
// Stdout/stderr: forwarded from the child.
// Exit code: child's exit code, or 124 on timeout (matches GNU coreutils timeout).

import { spawn } from "node:child_process";
import fs from "node:fs";

const args = process.argv.slice(2);
const timeoutMs = parseInt(args[0], 10);
if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
  process.stderr.write("timeout-exec: first arg must be a positive integer (timeout in ms)\n");
  process.exit(1);
}

let inputFile = null;
let cmdStart = 1;
if (args[1] === "--input") {
  inputFile = args[2];
  cmdStart = 3;
}
if (args[cmdStart] === "--") cmdStart++;

const cmd = args[cmdStart];
const cmdArgs = args.slice(cmdStart + 1);

if (!cmd) {
  process.stderr.write("timeout-exec: no command specified\n");
  process.exit(1);
}

const child = spawn(cmd, cmdArgs, {
  stdio: ["pipe", "pipe", "pipe"],
  detached: true,
});

if (inputFile) {
  const data = fs.readFileSync(inputFile);
  child.stdin.write(data);
  child.stdin.end();
} else if (!process.stdin.isTTY) {
  process.stdin.pipe(child.stdin);
} else {
  child.stdin.end();
}

child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);

let timedOut = false;

const timer = setTimeout(() => {
  timedOut = true;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // already dead
    }
  }
}, timeoutMs);

child.on("exit", (code, signal) => {
  clearTimeout(timer);
  if (timedOut) process.exit(124);
  process.exit(code ?? (signal ? 128 : 1));
});

child.on("error", (err) => {
  clearTimeout(timer);
  process.stderr.write(`timeout-exec: ${err.message}\n`);
  process.exit(1);
});
