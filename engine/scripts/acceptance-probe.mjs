#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────────────────
// ACCEPTANCE PROBE — the harness's OWN check against the real product surface.
//
// Root-cause fix for the "hollow close" class (AC-002/008/005): the Codex gate
// only ever judged the implementer's *evidence text* and never looked at the
// running product, so a rigorous-but-misdirected selftest (real Chromium on a
// throwaway fixture) sailed through. This runner closes that gap structurally:
// it HITS THE REAL SERVED SURFACE itself and asserts the AC's observable
// Outcome is present AND its Falsifier is absent (old behaviour gone). On PASS
// it records a machine-backed served-proof (kind=probe); milestone.mjs requires
// that probe-backed proof before it will tick an AC that has a registered probe.
//
// "done" thus becomes a fact about the running product the harness verified —
// not an adjective the implementer wrote.
//
// Usage:  node .claude/scripts/acceptance-probe.mjs AC-XXX|GOAL [--no-record]
//   exit 0 = probe PASS (served-proof recorded unless --no-record)
//   exit 2 = probe FAIL (outcome missing or FALSIFIER hit) — nothing recorded
//   exit 1 = usage / config error (no entry, surface unreachable, etc.)
// ─────────────────────────────────────────────────────────────────────────────
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
// Honor CLAUDE_PROJECT_DIR (set by the `dl` CLI / Claude Code) so the probe
// reads the PRODUCT's registry + state even when the engine lives elsewhere
// (shared-engine layout). Falls back to 2-up for the vendored layout.
const PROJECT_DIR = process.env.CLAUDE_PROJECT_DIR || path.resolve(HERE, "../..");
const REGISTRY = process.env.MILESTONE_PROBES_FILE
  ? path.resolve(process.env.MILESTONE_PROBES_FILE)
  : path.join(PROJECT_DIR, ".claude", "acceptance-probes.json");
const STATE_DIR = path.join(PROJECT_DIR, ".claude", "state");
const SERVED_PROOF_FILE = path.join(STATE_DIR, "served-proof.json");
const MILESTONE_FILE = path.join(STATE_DIR, "milestone.json");
const SUSPICIOUS_SCRIPT_RE =
  /\b(mkdtemp|tmpdir|temporary|temp project|fixture|writeTwoPageFixture|node_modules\/\.cache|about:blank|data:text\/html|hand-?writes?|scaffold(?:ed)? page)\b/i;

// Mint the kind=probe served-proof DIRECTLY here — there is deliberately NO CLI
// subcommand that records kind=probe, so the ONLY way a kind=probe proof exists
// is for THIS code path to run, which is reached only after the real-surface
// checks above passed. Binds to the active milestone (same rule milestone.mjs
// uses) so a probe from a prior milestone can't satisfy a later AC.
function recordProbeProof(ac, evidence) {
  let milestone = null;
  try {
    milestone = JSON.parse(fs.readFileSync(MILESTONE_FILE, "utf8")).milestone || null;
  } catch {
    /* no active milestone */
  }
  let all = {};
  try {
    all = JSON.parse(fs.readFileSync(SERVED_PROOF_FILE, "utf8"));
  } catch {
    /* first proof */
  }
  const ts = new Date().toISOString();
  all[ac] = { ac, milestone, kind: "probe", evidence, at: ts, updatedAt: ts };
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const tmp = `${SERVED_PROOF_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(all, null, 2) + "\n");
  fs.renameSync(tmp, SERVED_PROOF_FILE);
  return all[ac];
}

function die(msg, code = 1) {
  console.error(msg);
  process.exit(code);
}

function loadRegistry() {
  let raw;
  try {
    raw = fs.readFileSync(REGISTRY, "utf8");
  } catch {
    die(`no acceptance-probe registry at ${REGISTRY}`);
  }
  try {
    return JSON.parse(raw);
  } catch (e) {
    die(`acceptance-probes.json is not valid JSON: ${e.message}`);
  }
}

function envWithConfiguredFile() {
  const env = { ...process.env };
  // HARNESS_ENV_FILE is canonical; SUPER_CMS_ENV_FILE accepted for back-compat.
  const envFile = env.HARNESS_ENV_FILE || env.SUPER_CMS_ENV_FILE;
  if (!envFile) return env;
  const resolved = path.isAbsolute(envFile) ? envFile : path.join(PROJECT_DIR, envFile);
  let text = "";
  try {
    text = fs.readFileSync(resolved, "utf8");
  } catch (e) {
    die(`HARNESS_ENV_FILE is set but cannot be read: ${resolved}: ${e.message}`);
  }
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) continue;
    const idx = trimmed.indexOf("=");
    const key = trimmed.slice(0, idx).trim();
    let value = trimmed.slice(idx + 1).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    env[key] = value;
  }
  return env;
}

function expandEnvRefs(value, env) {
  return String(value || "").replace(/\$([A-Za-z_][A-Za-z0-9_]*)|\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, a, b) => {
    const key = a || b;
    return env[key] || "";
  });
}

function resolvedPackageScriptBodies(command) {
  const bodies = [];
  const npmRe = /\b(?:npm|pnpm)\s+run(?:-script)?(?:\s+-[A-Za-z-]+)*\s+([A-Za-z0-9:_./-]+)/g;
  const yarnRe = /\byarn\s+(?:run\s+)?([A-Za-z0-9:_./-]+)/g;
  let pkg = null;
  function readPkg() {
    if (pkg) return pkg;
    try {
      pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_DIR, "package.json"), "utf8"));
    } catch {
      pkg = { scripts: {} };
    }
    return pkg;
  }
  for (const re of [npmRe, yarnRe]) {
    let m;
    while ((m = re.exec(command))) {
      const name = m[1];
      const body = readPkg().scripts?.[name];
      if (typeof body === "string") bodies.push({ name, body });
    }
  }
  return bodies;
}

function suspiciousScriptText(spec) {
  const command = String(spec.script || "");
  const serve = String(spec.serve || "");
  const texts = [
    { name: "registry script", body: command },
    { name: "registry serve command", body: serve },
    ...resolvedPackageScriptBodies(command),
    ...resolvedPackageScriptBodies(serve),
  ];
  return texts.find((t) => SUSPICIOUS_SCRIPT_RE.test(t.body));
}

// ─────────────────────────── serve lifecycle ───────────────────────────
// When a probe entry declares `serve`, the HARNESS brings the surface up itself
// from the current working tree, waits until the surface answers HTTP, runs the
// probe, then tears the server down. This closes two holes at once:
//   1. lifecycle — the autonomous loop no longer depends on "someone" having
//      started the right server before probing;
//   2. provenance — what answers on the Surface is whatever `serve` (a frozen,
//      doc-gated part of the spec) starts from THIS repo checkout, not an
//      arbitrary process an implementer happened to leave listening.
async function surfaceAnswers(url, timeoutMs = 4000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    await fetch(url, { signal: ctrl.signal, redirect: "manual" });
    return true; // any HTTP response counts as "up" (status is judged later)
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function startServe(spec, env, resolvedSurface) {
  if (typeof spec.serve !== "string" || !spec.serve.trim()) return null;
  if (!/^https?:\/\//.test(resolvedSurface)) {
    die(`serve is set but surface "${resolvedSurface}" is not http(s) — the harness cannot wait for readiness. Use a script probe that manages its own process, or fix the surface.`);
  }
  if (await surfaceAnswers(resolvedSurface, 2000)) {
    die(
      `serve is set but something ALREADY answers at ${resolvedSurface}. The harness must be the one to start the surface (provenance). Stop the existing process and re-run the probe.`
    );
  }
  console.log(`▶ serve: ${spec.serve}`);
  const child = spawn("/bin/sh", ["-c", spec.serve], {
    cwd: PROJECT_DIR,
    env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let outTail = "";
  const keepTail = (buf) => {
    outTail = (outTail + buf.toString()).slice(-4000);
  };
  child.stdout.on("data", keepTail);
  child.stderr.on("data", keepTail);
  let exited = false;
  let exitCode = null;
  child.on("exit", (code) => {
    exited = true;
    exitCode = code;
  });
  const readySec = Number(spec.serveReadySec || 90);
  const deadline = Date.now() + readySec * 1000;
  while (Date.now() < deadline) {
    if (exited) {
      die(`serve command exited (${exitCode}) before the surface came up.\n--- serve tail ---\n${outTail}`);
    }
    if (await surfaceAnswers(resolvedSurface, 2000)) {
      console.log(`✓ surface is up at ${resolvedSurface} (started by the harness)`);
      return {
        stop: () => {
          // Synchronous teardown: TERM the whole process group, wait up to 3s,
          // then KILL — so the probe process never exits leaving an orphan
          // server holding the port for the next probe.
          const sleep = (ms) => {
            try {
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
            } catch {
              const end = Date.now() + ms;
              while (Date.now() < end) {
                /* busy fallback */
              }
            }
          };
          try {
            process.kill(-child.pid, "SIGTERM");
          } catch {
            return; // already gone
          }
          for (let i = 0; i < 10; i++) {
            sleep(300);
            try {
              process.kill(-child.pid, 0);
            } catch {
              return; // group exited
            }
          }
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            /* already gone */
          }
        },
      };
    }
    await new Promise((r) => setTimeout(r, 1200));
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    /* already gone */
  }
  die(`serve started but ${resolvedSurface} did not answer within ${readySec}s (set serveReadySec to extend).\n--- serve tail ---\n${outTail}`);
}

async function fetchBody(url, timeoutMs = 20000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal, redirect: "follow" });
    const body = await res.text();
    return { status: res.status, body };
  } finally {
    clearTimeout(timer);
  }
}

// Declarative real-surface probe: fetch each route and assert present[]/absent[].
async function runChecks(ac, spec, env) {
  const base = expandEnvRefs(spec.surface, env).replace(/\/$/, "");
  if (!base) return { ran: false, failures: ["spec has checks[] but no surface URL"] };
  const failures = [];
  const notes = [];
  for (const check of spec.checks) {
    const url = `${base}${check.path || "/"}`;
    let fetched;
    try {
      fetched = await fetchBody(url);
    } catch (e) {
      failures.push(`UNREACHABLE ${url}: ${e.message} (is the served surface up? start the project dev/preview server or deployed artifact, then re-run)`);
      continue;
    }
    if (fetched.status !== 200) {
      failures.push(`HTTP ${fetched.status} at ${url} (expected 200)`);
      continue;
    }
    for (const needle of check.present || []) {
      if (!fetched.body.includes(needle)) failures.push(`OUTCOME MISSING at ${url}: expected to find "${needle}" in served HTML`);
    }
    for (const needle of check.absent || []) {
      if (fetched.body.includes(needle)) failures.push(`FALSIFIER HIT at ${url}: "${needle}" is still present in served HTML (old behaviour not gone)`);
    }
    notes.push(`${url} HTTP 200, +${(check.present || []).length}/-${(check.absent || []).length} checks`);
  }
  return { ran: true, failures, notes };
}

// Script probe: run a richer check (real Chromium / pixel) the harness invokes.
async function runScript(ac, spec, env) {
  const resolvedSurface = expandEnvRefs(spec.surface, env);
  if (!resolvedSurface.trim()) {
    return {
      ran: false,
      ok: false,
      reason: "script probe surface resolved to empty; check the Surface field or HARNESS_ENV_FILE",
      tail: spec.script,
    };
  }
  // Independent reachability check: for an http(s) surface the HARNESS verifies
  // the surface answers before trusting any script output. A script that
  // fabricates its pass marker without a live product fails here.
  if (/^https?:\/\//.test(resolvedSurface)) {
    if (!(await surfaceAnswers(resolvedSurface, 5000))) {
      return {
        ran: false,
        ok: false,
        reason: `surface ${resolvedSurface} is unreachable from the harness — the script probe was not run. Bring the real surface up (or register a \`serve\` command) and retry.`,
        tail: "",
      };
    }
  }
  const suspect = suspiciousScriptText(spec);
  if (suspect && spec.allowFixture !== true) {
    return {
      ran: false,
      ok: false,
      reason:
        `script appears to create/use a temp or fixture surface in ${suspect.name}. A probe must hit the real product surface; set allowFixture=true with fixtureJustification only for non-product negative controls.`,
      tail: suspect.body,
    };
  }
  if (spec.allowFixture === true && !String(spec.fixtureJustification || "").trim()) {
    return {
      ran: false,
      ok: false,
      reason: "allowFixture=true requires fixtureJustification explaining why the real product surface is still verified",
      tail: spec.script,
    };
  }
  const res = spawnSync("/bin/sh", ["-c", spec.script], {
    cwd: PROJECT_DIR,
    encoding: "utf8",
    env,
    timeout: 20 * 60 * 1000,
    maxBuffer: 64 * 1024 * 1024,
  });
  const out = `${res.stdout || ""}\n${res.stderr || ""}`;
  const tail = out.trim().split("\n").slice(-8).join("\n");
  // SKIP/SKIPPED is an UNCONDITIONAL failure — even if a pass-marker also appears
  // in the output, a skipped probe has NOT verified the surface and must never pass.
  if (/\bSKIP(?:PED)?\b/i.test(out)) {
    return { ran: true, ok: false, reason: "script SKIPPED (missing env/Chromium or a guard) — a skip is NOT a pass; bring the surface/keys up and re-run", tail };
  }
  if (res.status !== 0) return { ran: true, ok: false, reason: `script exited ${res.status}`, tail };
  const surfaceMarker = `HARNESS_PROBE_SURFACE=${resolvedSurface}`;
  if (!out.includes(surfaceMarker)) {
    return {
      ran: true,
      ok: false,
      reason: `script did not emit required real-surface marker: ${surfaceMarker}`,
      tail,
    };
  }
  if (spec.scriptPassRegex) {
    const re = new RegExp(spec.scriptPassRegex);
    if (!re.test(out)) return { ran: true, ok: false, reason: `script exit 0 but pass-pattern /${spec.scriptPassRegex}/ not found in output`, tail };
  }
  return { ran: true, ok: true, tail };
}

async function main() {
  const args = process.argv.slice(2);
  const ac = args.find((a) => /^AC-\d+$/i.test(a) || /^GOAL$/i.test(a));
  const noRecord = args.includes("--no-record");
  if (!ac) die("usage: acceptance-probe.mjs AC-XXX|GOAL [--no-record]");

  const registry = loadRegistry();
  const spec = registry[ac.toUpperCase()];
  if (!spec) {
    die(
      `no acceptance probe registered for ${ac.toUpperCase()}.\n` +
        `Add an entry to .claude/acceptance-probes.json with its Outcome / Surface / Falsifier,\n` +
        `and at least one of: checks[] (declarative real-surface assertions) or script (a richer probe).\n` +
        `This is REQUIRED before ${ac.toUpperCase()} can be accepted — see docs/PROTOCOL.md §Acceptance format.`,
    );
  }

  // A registered probe MUST actually verify something. An empty checks[] with no
  // script is a config error — it must NOT reach the PASS path (else it would
  // record a kind=probe proof without ever touching the surface).
  const hasChecks = Array.isArray(spec.checks) && spec.checks.length > 0;
  const hasScript = typeof spec.script === "string" && spec.script.trim().length > 0;
  if (!hasChecks && !hasScript) {
    die(`${ac} probe entry has neither a non-empty checks[] nor a script — nothing to verify (config error). A probe must assert the real surface.`);
  }

  const summaryParts = [];
  let failed = false;

  const env = envWithConfiguredFile();
  const resolvedSurface = expandEnvRefs(spec.surface, env);
  // If the spec declares `serve`, the harness owns the surface lifecycle for
  // the whole probe (declarative checks + script run against it).
  const server = await startServe(spec, env, resolvedSurface);
  try {
    if (hasChecks) {
      const r = await runChecks(ac, spec, env);
      if (!r.ran || r.failures.length) {
        failed = true;
        console.error(`\n⛔ ${ac} declarative probe FAILED:`);
        for (const f of r.failures) console.error(`   - ${f}`);
      } else {
        console.log(`✓ ${ac} declarative real-surface checks PASS: ${r.notes.join("; ")}`);
        summaryParts.push(`surface ${spec.surface} ${r.notes.join("; ")}`);
      }
    }

    if (!failed && typeof spec.script === "string" && spec.script.trim()) {
      console.log(`▶ ${ac} running script probe…`);
      const r = await runScript(ac, spec, env);
      if (!r.ok) {
        failed = true;
        console.error(`\n⛔ ${ac} script probe FAILED: ${r.reason}\n--- tail ---\n${r.tail}`);
      } else {
        console.log(`✓ ${ac} script probe PASS\n--- tail ---\n${r.tail}`);
        summaryParts.push(`script PASS`);
      }
    }
  } finally {
    if (server) server.stop();
  }
  if (server) summaryParts.push("served-by-harness");

  if (failed) {
    console.error(`\n${ac}: NOT done. Falsifier/outcome check against the REAL surface did not pass. Fix the product, not the evidence.`);
    process.exit(2);
  }

  const evidence = `PROBE ${ac}: ${summaryParts.join(" | ")} | outcome="${spec.outcome || ""}"`;
  console.log(`\n✅ ${ac} acceptance probe PASSED against the real surface.`);
  if (noRecord) {
    console.log(`(--no-record: served-proof not written)`);
    return;
  }
  // Mint the kind=probe served-proof here (the only code path that does so),
  // reached only after the real-surface checks above passed.
  const p = recordProbeProof(ac.toUpperCase(), evidence);
  console.log(`served-proof recorded for ${p.ac} (milestone ${p.milestone || "?"}, kind=probe).`);
}

main().catch((e) => die(`acceptance-probe error: ${e?.message || e}`));
