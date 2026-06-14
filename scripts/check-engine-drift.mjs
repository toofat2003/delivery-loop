#!/usr/bin/env node
// Engine drift checker. The package's engine/ is the CANONICAL source of the
// harness logic. The original delivery-loop-harness repo keeps a vendored copy
// (it stays a working example + selftest mother) — this script flags when the
// two diverge so a fix to one is not silently lost on the other.
//
//   node scripts/check-engine-drift.mjs [path-to-sample-repo]
//
// Compares the engine SCRIPTS (the logic) by content hash. Exit 0 = in sync,
// 1 = drift (prints which files), 2 = sample not found. Docs/templates are not
// compared (they are allowed to differ between distributable and example).

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import os from "node:os";
import { fileURLToPath } from "node:url";

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CANON = path.join(PKG_ROOT, "engine", "scripts");
const sample = path.resolve(
  process.argv[2] || path.join(os.homedir(), "Desktop", "delivery-loop-harness")
);
const SAMPLE_SCRIPTS = path.join(sample, ".claude", "scripts");

if (!fs.existsSync(SAMPLE_SCRIPTS)) {
  console.error(`sample scripts not found: ${SAMPLE_SCRIPTS}\n(pass the sample repo path as arg 1)`);
  process.exit(2);
}

const sha = (f) => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
const list = (d) => fs.readdirSync(d).filter((f) => /\.(mjs|sh)$/.test(f));

const canonFiles = new Set(list(CANON));
const sampleFiles = new Set(list(SAMPLE_SCRIPTS));
const drift = [];

for (const f of canonFiles) {
  if (!sampleFiles.has(f)) { drift.push(`only in package: ${f}`); continue; }
  if (sha(path.join(CANON, f)) !== sha(path.join(SAMPLE_SCRIPTS, f))) drift.push(`differs: ${f}`);
}
for (const f of sampleFiles) {
  // dl-shim + wrappers are expected only in dl-managed products, not the sample.
  if (!canonFiles.has(f) && f !== "dl-shim.mjs") drift.push(`only in sample: ${f}`);
}

if (!drift.length) {
  console.log(`✓ engine scripts in sync (package ⇄ ${path.basename(sample)})`);
  process.exit(0);
}
console.error(`engine drift detected (${drift.length}):`);
for (const d of drift) console.error("  - " + d);
console.error(`\nThe package engine is canonical. Reconcile, then re-run.`);
process.exit(1);
