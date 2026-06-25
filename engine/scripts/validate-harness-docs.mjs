#!/usr/bin/env node
// Validate the documents that define "done".
//
// This is the harness's spec-quality gate. It rejects the old failure shape where
// vague capability ACs, stale fact logs, fixture-only probes, or missing North
// Star evidence let an agent create green-looking progress without a product
// surface that can actually be checked.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_DIR = process.env.CLAUDE_PROJECT_DIR || path.resolve(HERE, "../..");
const AI_DOCS = process.env.MILESTONE_AI_DOCS || "docs";
const ACCEPTANCE_REL = `${AI_DOCS}/01_ACCEPTANCE_CRITERIA.md`;
const GOAL_REL = `${AI_DOCS}/00_GOAL.md`;
const PRODUCT_REL = `${AI_DOCS}/04_PRODUCT.md`;
const REGISTRY_REL = process.env.MILESTONE_PROBES_FILE
  ? path.relative(PROJECT_DIR, path.resolve(process.env.MILESTONE_PROBES_FILE))
  : ".claude/acceptance-probes.json";

const AC_LINE = /^- \[([ xX])\]\s+\*\*(AC-\d+)\b([^*]*)\*\*/;
const FIELD_RE = (name) => new RegExp(`^\\s*-\\s*\\*\\*${name}\\*\\*\\s*:\\s*(.+?)\\s*$`, "im");
const PLACEHOLDER_RE = /<[^>]+>|\bTBD\b|\bTODO\b|\.\.\.|…|TODO:/i;
const DONE_CLAIM_RE = /\b(done|passed|complete|closed)\b|RAN LIVE & PASSED|✅|完了|達成済|実クローズ|済\s*\(/i;
const CARVE_OUT_RE = /carve[- ]?out|belongs to|named follow[- ]?up|別AC|後続|follow-up|残ギャップ|先送り|別要件/i;
const CAPABILITY_RE = /\b(can|supports|is able to|ability to|capable of)\b|できる|可能|対応する|生成できる|サポート/i;
const PILOT_SCOPE_RE = /\b(pilot[- ]?only|single[- ]?(site|tenant|input|customer|pilot)|explicitly\s+pilot|pilot限定)\b/i;
const SECOND_SCOPE_RE = /\bsecond\s+(input|site|tenant|variant|workspace|url|customer)\s*[:=]\s*([^,;|]+)/i;
const SUSPICIOUS_SCRIPT_RE =
  /\b(mkdtemp|tmpdir|temporary|temp project|fixture|writeTwoPageFixture|node_modules\/\.cache|about:blank|data:text\/html|hand-?writes?|scaffold(?:ed)? page)\b/i;
const LOOPHOLE_PASS_RE = /^RAN LIVE & PASSED$|^PASSED$|✅ .*PASSED/i;
// A concrete surface URL/artifact, optionally containing env refs ($VAR or
// ${VAR}) — the probe runner expands these at run time. ${DL_PORT} is the
// standard way to keep parallel products off each other's ports, so braces are
// allowed inside the URL char class.
const URL_RE = /^(https?:\/\/|file:\/\/|[A-Za-z0-9_./:-]*\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|[A-Za-z0-9_.:/${}-]+)$/;
// A needle this generic can never falsify anything ("div" is in every page).
const WEAK_NEEDLE_RE = /^(div|span|html|body|head|main|app|page|<\/?[a-z]+>|ok|yes|true)$/i;

// Markdown comments are author guidance, not spec — strip them before scanning
// bodies so rule text inside <!-- --> can't trip DONE_CLAIM/CARVE_OUT (this is
// also why `--templates` used to fail on the harness's own templates).
function stripHtmlComments(text) {
  return String(text || "").replace(/<!--[\s\S]*?-->/g, "");
}

function read(rel) {
  return fs.readFileSync(path.join(PROJECT_DIR, rel), "utf8");
}

function tryRead(rel) {
  try {
    return read(rel);
  } catch (e) {
    throw new Error(`cannot read ${rel}: ${e.message}`);
  }
}

function parseArgs(argv) {
  const out = { templates: false, json: false, selftest: false };
  for (const a of argv) {
    if (a === "--templates") out.templates = true;
    else if (a === "--json") out.json = true;
    else if (a === "--selftest") out.selftest = true;
  }
  return out;
}

function parseAcs(text) {
  const lines = text.split("\n");
  const acs = [];
  let cur = null;
  for (const line of lines) {
    const m = AC_LINE.exec(line);
    if (m) {
      if (cur) acs.push(cur);
      cur = { id: m[2], done: m[1].toLowerCase() === "x", header: line, body: "" };
    } else if (cur) {
      cur.body += `${line}\n`;
    }
  }
  if (cur) acs.push(cur);
  return acs;
}

function field(ac, name) {
  const m = FIELD_RE(name).exec(ac.body);
  return m ? m[1].trim() : "";
}

function keyLooksLikeExample(key) {
  return /^AC-000|EXAMPLE|.*-EXAMPLE$/i.test(key);
}

function section(text, heading) {
  return new RegExp(`##\\s+${heading}\\b([\\s\\S]*?)(?:\\n##\\s+|\\s*$)`, "i").exec(text)?.[1]?.trim() || "";
}

function docField(body, name) {
  const m = FIELD_RE(name).exec(body || "");
  return m ? m[1].trim() : "";
}

function secondScopeMarker(scope) {
  const m = SECOND_SCOPE_RE.exec(scope || "");
  return m ? m[2].trim() : "";
}

function goalProbeEvidenceText(spec) {
  return [
    spec?.scriptPassRegex || "",
    spec?.script || "",
    JSON.stringify(spec?.checks || []),
  ].join(" ");
}

function validateGoal(goalText, registry, findings, opts = {}) {
  goalText = stripHtmlComments(goalText);
  const ns = section(goalText, "North Star");
  const goalProbe = section(goalText, "Goal Probe");
  const nonGoals = section(goalText, "Non-Goals");
  if (!ns || (!opts.templates && PLACEHOLDER_RE.test(ns))) {
    findings.push({
      code: "GOAL_NORTH_STAR_MISSING",
      message: `${GOAL_REL} must contain a concrete executable North Star scenario, not placeholders.`,
    });
  }
  const goalOutcome = docField(goalProbe, "Outcome");
  const goalSurface = docField(goalProbe, "Surface");
  const goalFalsifier = docField(goalProbe, "Falsifier");
  const goalScope = docField(goalProbe, "Scope");
  const goalEvidence = docField(goalProbe, "Evidence");
  for (const [name, value] of Object.entries({
    Outcome: goalOutcome,
    Surface: goalSurface,
    Falsifier: goalFalsifier,
    Scope: goalScope,
    Evidence: goalEvidence,
  })) {
    if (!value || (!opts.templates && PLACEHOLDER_RE.test(value))) {
      findings.push({
        code: "GOAL_PROBE_FIELD_MISSING",
        message: `${GOAL_REL} Goal Probe requires concrete ${name}.`,
      });
    }
  }
  if (goalEvidence && !/\bprobe GOAL\b/.test(goalEvidence)) {
    findings.push({
      code: "GOAL_EVIDENCE_ID_MISMATCH",
      message: `${GOAL_REL} Goal Probe Evidence must run \`milestone.mjs probe GOAL\` (got: "${goalEvidence}").`,
    });
  }
  if (!opts.templates && CAPABILITY_RE.test(goalOutcome)) {
    findings.push({
      code: "GOAL_CAPABILITY_OUTCOME",
      message: `${GOAL_REL} Goal Probe Outcome reads like a capability. Rewrite as an observable end-to-end product state.`,
    });
  }
  const secondMarker = secondScopeMarker(goalScope);
  const pilotOnly = PILOT_SCOPE_RE.test(goalScope);
  if (!opts.templates && goalScope && !pilotOnly && !secondMarker) {
    findings.push({
      code: "GOAL_SCOPE_UNCLEAR",
      message: `${GOAL_REL} Goal Probe Scope must say either pilot-only/single-scope explicitly, or name a concrete second input/site/tenant/variant using e.g. "second workspace: generated-workspace-b".`,
    });
  }
  if (!nonGoals || (!opts.templates && PLACEHOLDER_RE.test(nonGoals))) {
    findings.push({
      code: "GOAL_NON_GOALS_MISSING",
      message: `${GOAL_REL} must explicitly list Non-Goals so obligations cannot be punted between ACs.`,
    });
  }
  if (!opts.templates && !registry.GOAL) {
    findings.push({
      code: "GOAL_PROBE_MISSING",
      message: `${REGISTRY_REL} must register a GOAL probe for the North Star end-to-end scenario.`,
    });
  }
  if (!opts.templates && registry.GOAL) {
    if (String(registry.GOAL.outcome || "").trim() !== goalOutcome) {
      findings.push({
        code: "GOAL_PROBE_OUTCOME_MISMATCH",
        message: `GOAL probe outcome must exactly match ${GOAL_REL} Goal Probe Outcome.`,
      });
    }
    if (String(registry.GOAL.surface || "").trim() !== goalSurface) {
      findings.push({
        code: "GOAL_PROBE_SURFACE_MISMATCH",
        message: `GOAL probe surface must exactly match ${GOAL_REL} Goal Probe Surface.`,
      });
    }
    if (String(registry.GOAL.falsifier || "").trim() !== goalFalsifier) {
      findings.push({
        code: "GOAL_PROBE_FALSIFIER_MISMATCH",
        message: `GOAL probe falsifier must exactly match ${GOAL_REL} Goal Probe Falsifier.`,
      });
    }
    if (secondMarker) {
      const evidence = goalProbeEvidenceText(registry.GOAL);
      if (!evidence.includes(secondMarker) && !/\bvariants\s*=\s*(?:[2-9]|\d{2,})\b/i.test(evidence)) {
        findings.push({
          code: "GOAL_PROBE_SCOPE_NOT_EVIDENCED",
          message: `GOAL probe must evidence the Scope's second variant (${secondMarker}) in checks[]/scriptPassRegex, or include variants=2+ in its pass marker.`,
        });
      }
    }
  }
}

function validateRegistryShape(registry, findings, opts = {}) {
  for (const [key, spec] of Object.entries(registry)) {
    if (key.startsWith("_")) continue;
    if (keyLooksLikeExample(key)) {
      if (!opts.templates) {
        findings.push({
          code: "PROBE_EXAMPLE_LEFT_IN_REGISTRY",
          message: `${REGISTRY_REL} still contains example key ${key}; delete examples before delivery.`,
        });
      }
      continue;
    }
    if (key !== "GOAL" && !/^AC-\d+$/.test(key)) {
      findings.push({
        code: "PROBE_BAD_KEY",
        message: `${REGISTRY_REL} key ${key} must be GOAL or AC-XXX.`,
      });
    }
    if (!spec || typeof spec !== "object") {
      findings.push({ code: "PROBE_BAD_SPEC", message: `${key} probe must be an object.` });
      continue;
    }
    for (const f of ["outcome", "surface", "falsifier"]) {
      if (!String(spec[f] || "").trim() || PLACEHOLDER_RE.test(String(spec[f] || ""))) {
        findings.push({
          code: "PROBE_FIELD_MISSING",
          message: `${key} probe requires a concrete ${f}.`,
        });
      }
    }
    const checks = Array.isArray(spec.checks) ? spec.checks : [];
    const hasChecks = checks.length > 0;
    const hasScript = typeof spec.script === "string" && spec.script.trim().length > 0;
    if (!hasChecks && !hasScript) {
      findings.push({
        code: "PROBE_NO_ASSERTIONS",
        message: `${key} probe needs non-empty checks[] or a script.`,
      });
    }
    if (spec.serve !== undefined) validateServe(key, spec, findings);
    if (hasChecks) validateChecks(key, spec, checks, findings);
    if (hasScript) validateScript(key, spec, findings);
  }
}

// `serve` is how the HARNESS brings the surface up from the working tree —
// it is spec, so it gets the same fixture scrutiny as probe scripts.
function validateServe(key, spec, findings) {
  const serve = spec.serve;
  if (typeof serve !== "string" || !serve.trim() || PLACEHOLDER_RE.test(serve)) {
    findings.push({
      code: "SERVE_BAD",
      message: `${key} serve must be a concrete shell command that starts the real product surface.`,
    });
    return;
  }
  const surface = String(spec.surface || "").trim();
  if (!/^https?:\/\//.test(surface) && !/\$[A-Za-z_]/.test(surface)) {
    findings.push({
      code: "SERVE_SURFACE_NOT_HTTP",
      message: `${key} has serve but its surface "${surface}" is not http(s) — the harness cannot wait for readiness.`,
    });
  }
  const suspect = suspiciousScriptText(serve);
  if (suspect && spec.allowFixture !== true) {
    findings.push({
      code: "SERVE_FIXTURE_SUSPECT",
      message: `${key} serve appears to start a temp/fixture surface in ${suspect.name}. serve must start the REAL product from this repo.`,
    });
  }
}

function validateChecks(key, spec, checks, findings) {
  if (!String(spec.surface || "").trim() || !URL_RE.test(String(spec.surface || "").trim())) {
    findings.push({
      code: "CHECK_SURFACE_BAD",
      message: `${key} checks require a concrete surface URL/artifact.`,
    });
  }
  let presentN = 0;
  let absentN = 0;
  for (let i = 0; i < checks.length; i++) {
    const c = checks[i] || {};
    if (typeof c.path !== "string" || !c.path.startsWith("/")) {
      findings.push({
        code: "CHECK_PATH_BAD",
        message: `${key} checks[${i}].path must start with "/".`,
      });
    }
    const present = Array.isArray(c.present) ? c.present : [];
    const absent = Array.isArray(c.absent) ? c.absent : [];
    presentN += present.length;
    absentN += absent.length;
    for (const n of [...present, ...absent]) {
      if (typeof n !== "string" || !n.trim() || PLACEHOLDER_RE.test(n)) {
        findings.push({
          code: "CHECK_NEEDLE_BAD",
          message: `${key} checks[${i}] contains an empty or placeholder assertion needle.`,
        });
      } else if (n.trim().length < 4 || WEAK_NEEDLE_RE.test(n.trim())) {
        findings.push({
          code: "CHECK_NEEDLE_WEAK",
          message: `${key} checks[${i}] needle "${n}" is too generic to prove or falsify anything — use a requirement-essential string (heading text, data-testid, route marker).`,
        });
      }
    }
    for (const n of present) {
      if (absent.includes(n)) {
        findings.push({
          code: "CHECK_CONTRADICTION",
          message: `${key} checks[${i}] lists "${n}" in both present[] and absent[] — the probe can never pass.`,
        });
      }
    }
  }
  if (presentN === 0) {
    findings.push({ code: "CHECK_NO_OUTCOME", message: `${key} checks must assert at least one present[] outcome.` });
  }
  if (absentN === 0) {
    findings.push({ code: "CHECK_NO_FALSIFIER", message: `${key} checks must assert at least one absent[] falsifier.` });
  }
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

function suspiciousScriptText(script) {
  const texts = [{ name: "registry script", body: script }, ...resolvedPackageScriptBodies(script)];
  return texts.find((t) => SUSPICIOUS_SCRIPT_RE.test(t.body));
}

function validateScript(key, spec, findings) {
  const script = String(spec.script || "");
  const regex = String(spec.scriptPassRegex || "");
  if (!regex.trim()) {
    findings.push({
      code: "SCRIPT_PASS_REGEX_MISSING",
      message: `${key} script probe requires scriptPassRegex; exit 0 alone is not enough.`,
    });
  } else if ((LOOPHOLE_PASS_RE.test(regex) && regex.length < 36) || /(^|[^A-Z0-9_])PASSED($|[^A-Z0-9_])/i.test(regex)) {
    findings.push({
      code: "SCRIPT_PASS_REGEX_TOO_GENERIC",
      message: `${key} scriptPassRegex is too generic. Use a scenario-specific marker with concrete metrics.`,
    });
  }
  if (!String(spec.surface || "").trim()) {
    findings.push({
      code: "SCRIPT_SURFACE_MISSING",
      message: `${key} script probe requires surface so the runtime marker can be checked.`,
    });
  }
  const suspect = suspiciousScriptText(script);
  if (suspect && spec.allowFixture !== true) {
    findings.push({
      code: "SCRIPT_FIXTURE_SUSPECT",
      message: `${key} script appears to create/use a fixture or temp surface in ${suspect.name}. Set allowFixture=true with fixtureJustification only for non-product negative controls; otherwise hit the real product surface.`,
    });
  }
  if (spec.allowFixture === true && !String(spec.fixtureJustification || "").trim()) {
    findings.push({
      code: "SCRIPT_FIXTURE_NO_JUSTIFICATION",
      message: `${key} allowFixture=true requires fixtureJustification explaining why the product surface is still verified.`,
    });
  }
}

function validateAcs(acText, registry, findings, opts = {}) {
  const acs = parseAcs(stripHtmlComments(acText));
  if (!acs.length) {
    findings.push({ code: "NO_ACS", message: `${ACCEPTANCE_REL} contains no AC checkbox lines.` });
    return acs;
  }
  const seen = new Set();
  for (const ac of acs) {
    if (seen.has(ac.id)) findings.push({ code: "DUPLICATE_AC", message: `${ac.id} is duplicated.` });
    seen.add(ac.id);
    const outcome = field(ac, "Outcome");
    const surface = field(ac, "Surface");
    const falsifier = field(ac, "Falsifier");
    const evidence = field(ac, "Evidence");
    const values = { Outcome: outcome, Surface: surface, Falsifier: falsifier, Evidence: evidence };
    for (const [name, value] of Object.entries(values)) {
      if (!value || (!opts.templates && PLACEHOLDER_RE.test(value))) {
        findings.push({
          code: "AC_FIELD_MISSING",
          message: `${ac.id} requires concrete ${name}; placeholders are not valid acceptance criteria.`,
        });
      }
    }
    if (evidence && !evidence.includes(`probe ${ac.id}`)) {
      findings.push({
        code: "AC_EVIDENCE_ID_MISMATCH",
        message: `${ac.id} Evidence must run its OWN probe (\`… probe ${ac.id}\`); pointing at another AC's probe hides an unverified requirement.`,
      });
    }
    if (!opts.templates && CAPABILITY_RE.test(outcome)) {
      findings.push({
        code: "AC_CAPABILITY_OUTCOME",
        message: `${ac.id} Outcome reads like a capability. Rewrite as an observable product state.`,
      });
    }
    // Status/fact-log detection scans the body OUTSIDE the four spec fields —
    // a Falsifier legitimately says "…means NOT done"; a fact log appended
    // below the fields ("RAN LIVE & PASSED ✅") is the corruption to catch.
    const nonFieldBody = ac.body
      .split("\n")
      .filter((line) => !/^\s*-\s*\*\*(Outcome|Surface|Falsifier|Evidence)\*\*\s*:/i.test(line))
      .join("\n");
    if (DONE_CLAIM_RE.test(nonFieldBody)) {
      findings.push({
        code: "AC_DONE_CLAIM",
        message: `${ac.id} body contains done/pass/completion claims outside the spec fields. Keep status/facts out of AC specs.`,
      });
    }
    if (CARVE_OUT_RE.test(nonFieldBody)) {
      findings.push({
        code: "AC_CARVE_OUT",
        message: `${ac.id} body contains carve-out/follow-up language. Put scope in Outcome or Non-Goals, not AC punts.`,
      });
    }
    if (!opts.templates) {
      if (!registry[ac.id]) {
        findings.push({
          code: "AC_PROBE_MISSING",
          message: `${ac.id} has no registered probe in ${REGISTRY_REL}. Every AC must have a machine-run probe.`,
        });
      } else {
        const spec = registry[ac.id];
        if (String(spec.outcome || "").trim() !== outcome) {
          findings.push({
            code: "AC_PROBE_OUTCOME_MISMATCH",
            message: `${ac.id} probe outcome must exactly match the AC Outcome.`,
          });
        }
        if (String(spec.surface || "").trim() !== surface) {
          findings.push({
            code: "AC_PROBE_SURFACE_MISMATCH",
            message: `${ac.id} probe surface must exactly match the AC Surface.`,
          });
        }
        if (String(spec.falsifier || "").trim() !== falsifier) {
          findings.push({
            code: "AC_PROBE_FALSIFIER_MISMATCH",
            message: `${ac.id} probe falsifier must exactly match the AC Falsifier.`,
          });
        }
      }
    }
  }
  for (const key of Object.keys(registry)) {
    if (key.startsWith("_") || key === "GOAL" || keyLooksLikeExample(key)) continue;
    if (!seen.has(key)) {
      findings.push({
        code: "PROBE_ORPHAN",
        message: `${REGISTRY_REL} contains ${key}, but ${ACCEPTANCE_REL} does not define it.`,
      });
    }
  }
  return acs;
}

// 04_PRODUCT is where "market-ready" lives (authoring Stage C). The ACs must
// derive from it, and the derivation must be complete in both directions:
// every F-x/QB-x item the doc declares maps to an AC, and every AC traces back
// to a product item. This is the mechanical backstop for "tech-first prototype
// docs": you cannot reach delivery without a product definition.
function validateProduct(productText, acs, findings, opts = {}) {
  const text = stripHtmlComments(productText);
  if (!opts.templates) {
    const placeholderLines = text
      .split("\n")
      .filter((l) => PLACEHOLDER_RE.test(l))
      .slice(0, 5);
    if (placeholderLines.length) {
      findings.push({
        code: "PRODUCT_PLACEHOLDERS",
        message: `${PRODUCT_REL} still contains template placeholders (authoring Stage C unfinished): ${placeholderLines[0].trim().slice(0, 80)}`,
      });
    }
  }
  // section() relies on \b, which never matches after a Japanese heading —
  // extract the mapping section with an explicit pattern instead.
  const mapSection = (/##\s*導出マッピング[^\n]*\n([\s\S]*?)(?=\n##\s|\s*$)/.exec(text) || [])[1] || "";
  if (!mapSection.trim()) {
    findings.push({
      code: "PRODUCT_MAPPING_MISSING",
      message: `${PRODUCT_REL} must end with a 導出マッピング section mapping every F-x/QB-x item to AC ids.`,
    });
    return;
  }
  if (opts.templates) return; // templates show the shape only
  const mappedItems = new Set();
  const mappedAcs = new Set();
  for (const row of mapSection.split("\n")) {
    const cells = row.split("|").map((c) => c.trim());
    if (cells.length < 3) continue;
    for (const m of cells[1].matchAll(/\b(?:F|QB)-\d+\b/g)) mappedItems.add(m[0]);
    for (const m of cells[2].matchAll(/\bAC-\d+\b/g)) mappedAcs.add(m[0]);
  }
  const body = text.replace(mapSection, "");
  const declaredItems = new Set([...body.matchAll(/\*\*((?:F|QB)-\d+)\b/g)].map((m) => m[1]));
  for (const item of declaredItems) {
    if (!mappedItems.has(item)) {
      findings.push({
        code: "PRODUCT_ITEM_UNMAPPED",
        message: `${PRODUCT_REL} declares ${item} but the 導出マッピング table does not assign it to an AC (derivation gap — move it to 後回し/Non-Goals or give it an AC).`,
      });
    }
  }
  const acIds = new Set(acs.map((a) => a.id));
  for (const ac of mappedAcs) {
    if (!acIds.has(ac)) {
      findings.push({
        code: "PRODUCT_MAPPING_BAD_AC",
        message: `${PRODUCT_REL} 導出マッピング references ${ac}, which does not exist in ${ACCEPTANCE_REL}.`,
      });
    }
  }
  for (const ac of acIds) {
    if (!mappedAcs.has(ac)) {
      findings.push({
        code: "AC_WITHOUT_PRODUCT_ITEM",
        message: `${ac} does not appear in ${PRODUCT_REL}'s 導出マッピング — every AC must trace back to a product item (F-x/QB-x).`,
      });
    }
  }
}

function validateFiles(opts = {}) {
  const goalRel = opts.templates ? "templates/00_GOAL.md" : GOAL_REL;
  const acRel = opts.templates ? "templates/01_ACCEPTANCE_CRITERIA.md" : ACCEPTANCE_REL;
  const productRel = opts.templates ? "templates/04_PRODUCT.md" : PRODUCT_REL;
  const registryRel = REGISTRY_REL;
  const findings = [];
  let registry = {};
  let goalText = "";
  let acText = "";
  try {
    goalText = tryRead(goalRel);
    acText = tryRead(acRel);
    registry = JSON.parse(tryRead(registryRel));
  } catch (e) {
    findings.push({ code: "READ_ERROR", message: e.message });
    return { ok: false, findings, acs: [] };
  }
  validateRegistryShape(registry, findings, opts);
  validateGoal(goalText, registry, findings, opts);
  const acs = validateAcs(acText, registry, findings, opts);
  let productText = null;
  try {
    productText = read(productRel);
  } catch {
    findings.push({
      code: "PRODUCT_DOC_MISSING",
      message: `${productRel} is missing. ACs must derive from a product definition (authoring Stage C — run the author-harness-docs skill); a delivery loop without one ships a prototype, not a product.`,
    });
  }
  if (productText !== null) validateProduct(productText, acs, findings, opts);
  return { ok: findings.length === 0, findings, acs };
}

function selftest() {
  const goalText = [
    "# 00_GOAL",
    "## North Star (one scenario)",
    "A signed-in user opens the product, creates a workspace, completes the main workflow, and sees the final result on the production-like page.",
    "## Goal Probe",
    "  - **Outcome**: user completes the core scenario end to end",
    "  - **Surface**: http://localhost:3000",
    "  - **Falsifier**: the journey stops before production",
    "  - **Scope**: generalized across the seeded user and second workspace: generated-workspace-b; team administration is excluded",
    "  - **Evidence**: `node .claude/scripts/milestone.mjs probe GOAL`",
    "## Non-Goals (explicit — never counted as done, never punted between ACs)",
    "- Payments",
    "- Team administration",
  ].join("\n");
  const acText = [
    "- [ ] **AC-001 (ship)**",
    "  - **Outcome**: product home shows signed-in dashboard",
    "  - **Surface**: http://localhost:3000",
    "  - **Falsifier**: anonymous landing page is still served",
    "  - **Evidence**: `node .claude/scripts/milestone.mjs probe AC-001`",
  ].join("\n");
  const registry = {
    GOAL: {
      outcome: "user completes the core scenario end to end",
      surface: "http://localhost:3000",
      falsifier: "the journey stops before production",
      checks: [{ path: "/", present: ["dashboard", "generated-workspace-b"], absent: ["landing"] }],
    },
    "AC-001": {
      outcome: "product home shows signed-in dashboard",
      surface: "http://localhost:3000",
      falsifier: "anonymous landing page is still served",
      checks: [{ path: "/", present: ["dashboard"], absent: ["landing"] }],
    },
  };
  const findings = [];
  validateGoal(goalText, registry, findings);
  validateAcs(acText, registry, findings);
  validateRegistryShape(registry, findings);
  if (findings.length) {
    console.error(JSON.stringify(findings, null, 2));
    process.exit(1);
  }
  console.log("validate-harness-docs selftest PASS");
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.selftest) return selftest();
  const result = validateFiles(opts);
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.ok) {
    console.log(`harness docs validation PASS (${result.acs.length} ACs)`);
  } else {
    console.error(`harness docs validation FAIL (${result.findings.length} finding(s))`);
    for (const f of result.findings) console.error(`- ${f.code}: ${f.message}`);
  }
  process.exit(result.ok ? 0 : 2);
}

main();
