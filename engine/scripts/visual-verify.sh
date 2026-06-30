#!/usr/bin/env bash
# Visual Verification Gate — spawn a SEPARATE QA agent that operates a real
# browser to walk through the user journey and verify the product works.
#
# This agent has NO implementation context. It receives ONLY:
#   - The AC's Outcome / Surface / Falsifier
#   - The journey steps from the probe's visualVerify.journey array
# It opens the Surface, walks the journey, and reports pass/fail.
#
# Usage:
#   engine/scripts/visual-verify.sh AC-XXX
#   engine/scripts/visual-verify.sh GOAL
#
# The script:
#   1. Reads the probe spec from acceptance-probes.json
#   2. Starts the Surface via `serve`
#   3. Launches Chrome with --remote-debugging-port (DevTools Protocol)
#   4. Starts cdp-collector.mjs to capture Console/Network events in real time
#   5. Builds a prompt from visual-verify-gate.md + AC fields + journey steps
#   6. Spawns the QA agent — it can:
#        a. Use the browser directly (Computer Use / Browser Use)
#        b. Call `devtools-report.mjs collect` at any time to get captured DevTools data
#   7. Captures the verdict and writes .claude/state/visual-verify-proof.json
#   8. Appends DevTools evidence summary to the proof
#   9. Tears down Chrome + collector + serve
#
# Pluggable engine: set MILESTONE_VISUAL_VERIFY_CMD to swap the QA agent.
# Contract: the command receives the assembled prompt as its first argument,
# prints JSON with "verdict":"pass" or "verdict":"fail" on stdout, and exits 0
# when the verification itself completed. The proof file is written either way.
set -uo pipefail

ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ENGINE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
STATE_DIR="$ROOT/.claude/state"
PROOF_FILE="$STATE_DIR/visual-verify-proof.json"
PROBES_FILE="${MILESTONE_PROBES_FILE:-$ROOT/.claude/acceptance-probes.json}"
PROMPT_TEMPLATE="$ENGINE_DIR/prompts/visual-verify-gate.md"
CDP_COLLECTOR="$SCRIPT_DIR/cdp-collector.mjs"
DEVTOOLS_REPORT="$SCRIPT_DIR/devtools-report.mjs"

AC="${1:?usage: visual-verify.sh AC-XXX|GOAL}"

if [ ! -f "$PROBES_FILE" ]; then
  echo "ERROR: acceptance-probes.json not found at $PROBES_FILE" >&2
  exit 1
fi

if [ ! -f "$PROMPT_TEMPLATE" ]; then
  echo "ERROR: visual-verify-gate.md prompt template not found at $PROMPT_TEMPLATE" >&2
  exit 1
fi

# ── Extract probe spec fields ──────────────────────────────────────────
PROBE_DATA="$(node - "$PROBES_FILE" "$AC" <<'NODE'
const fs = require("fs");
const [file, ac] = process.argv.slice(2);
let reg;
try { reg = JSON.parse(fs.readFileSync(file, "utf8")); }
catch (e) { console.error(`cannot parse ${file}: ${e.message}`); process.exit(1); }
const spec = reg[ac] || reg[ac.toUpperCase()];
if (!spec) { console.error(`no probe entry for ${ac}`); process.exit(1); }
if (!spec.visualVerify) { console.error(`no visualVerify field for ${ac} — visual verification skipped (not required)`); process.exit(0); }
const env = { ...process.env };
function expand(v) {
  return String(v || "").replace(/\$([A-Za-z_]\w*)|\$\{([A-Za-z_]\w*)\}/g, (_,a,b) => env[a||b] || "");
}
process.stdout.write(JSON.stringify({
  outcome: spec.outcome || "",
  surface: expand(spec.surface),
  falsifier: spec.falsifier || "",
  serve: spec.serve || "",
  journey: spec.visualVerify.journey || [],
  tooling: spec.visualVerify.tooling || "browser-use",
}));
NODE
)"

rc=$?
if [ $rc -ne 0 ]; then
  if [ -z "$PROBE_DATA" ]; then
    echo "visual-verify: no visualVerify field for $AC — skipping (not required)"
    exit 0
  fi
  exit $rc
fi

OUTCOME="$(echo "$PROBE_DATA" | node -e "process.stdout.write(JSON.parse(require('fs').readFileSync('/dev/stdin','utf8')).outcome)")"
SURFACE="$(echo "$PROBE_DATA" | node -e "process.stdout.write(JSON.parse(require('fs').readFileSync('/dev/stdin','utf8')).surface)")"
FALSIFIER="$(echo "$PROBE_DATA" | node -e "process.stdout.write(JSON.parse(require('fs').readFileSync('/dev/stdin','utf8')).falsifier)")"
SERVE_CMD="$(echo "$PROBE_DATA" | node -e "process.stdout.write(JSON.parse(require('fs').readFileSync('/dev/stdin','utf8')).serve)")"
TOOLING="$(echo "$PROBE_DATA" | node -e "process.stdout.write(JSON.parse(require('fs').readFileSync('/dev/stdin','utf8')).tooling)")"
JOURNEY="$(echo "$PROBE_DATA" | node -e "
  const j = JSON.parse(require('fs').readFileSync('/dev/stdin','utf8')).journey;
  process.stdout.write(j.map((s,i) => (i+1)+'. '+s).join('\n'));
")"

if [ -z "$JOURNEY" ]; then
  echo "ERROR: visualVerify.journey is empty for $AC — cannot verify without journey steps" >&2
  exit 1
fi

echo "═══════════════════════════════════════════════════════════"
echo "  VISUAL VERIFICATION: $AC"
echo "  Surface:   $SURFACE"
echo "  Tooling:   $TOOLING"
echo "  Journey:   $(echo "$PROBE_DATA" | node -e "const j=JSON.parse(require('fs').readFileSync('/dev/stdin','utf8')).journey; console.log(j.length+' steps')")"
echo "═══════════════════════════════════════════════════════════"

# ── Cleanup infrastructure ────────────────────────────────────────────
SERVE_PID=""
CHROME_PID=""
COLLECTOR_PID=""
CDP_JSONL="$(mktemp "${TMPDIR:-/tmp}/cdp-events.XXXXXX.jsonl")"

cleanup_all() {
  echo "visual-verify: cleaning up…" >&2
  [ -n "$COLLECTOR_PID" ] && kill "$COLLECTOR_PID" 2>/dev/null && wait "$COLLECTOR_PID" 2>/dev/null || true
  [ -n "$CHROME_PID" ] && kill "$CHROME_PID" 2>/dev/null && wait "$CHROME_PID" 2>/dev/null || true
  if [ -n "$SERVE_PID" ]; then
    kill -TERM "-$SERVE_PID" 2>/dev/null || true
    sleep 1
    kill -KILL "-$SERVE_PID" 2>/dev/null || true
  fi
  rm -f "$CDP_JSONL" 2>/dev/null || true
}
trap cleanup_all EXIT

# ── Start the Surface if `serve` is defined ────────────────────────────
if [ -n "$SERVE_CMD" ]; then
  echo "▶ serve: $SERVE_CMD"
  /bin/sh -c "$SERVE_CMD" &
  SERVE_PID=$!
  _ready=0
  for _i in $(seq 1 60); do
    if curl -so /dev/null -w '' "$SURFACE" 2>/dev/null; then
      _ready=1
      break
    fi
    sleep 1.5
  done
  if [ "$_ready" -ne 1 ]; then
    echo "ERROR: surface did not come up at $SURFACE within 90s" >&2
    exit 1
  fi
  echo "✓ surface is up at $SURFACE"
fi

# ── Launch Chrome with DevTools Protocol ───────────────────────────────
# Pick a debug port that doesn't collide
CDP_PORT="${VISUAL_VERIFY_CDP_PORT:-0}"
if [ "$CDP_PORT" = "0" ]; then
  # Let the OS pick a free port
  CDP_PORT="$(node -e "const s=require('net').createServer();s.listen(0,()=>{process.stdout.write(''+s.address().port);s.close()})")"
fi

# Find Chrome/Chromium binary
CHROME_BIN="${CHROME_BIN:-}"
if [ -z "$CHROME_BIN" ]; then
  for _candidate in \
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
    "/Applications/Chromium.app/Contents/MacOS/Chromium" \
    "$(which chromium 2>/dev/null)" \
    "$(which google-chrome 2>/dev/null)" \
    "$(which google-chrome-stable 2>/dev/null)"; do
    if [ -n "$_candidate" ] && [ -x "$_candidate" ]; then
      CHROME_BIN="$_candidate"
      break
    fi
  done
fi

if [ -n "$CHROME_BIN" ]; then
  CHROME_USER_DATA="$(mktemp -d "${TMPDIR:-/tmp}/chrome-qa.XXXXXX")"
  echo "▶ launching Chrome (debug port $CDP_PORT)…"
  "$CHROME_BIN" \
    --remote-debugging-port="$CDP_PORT" \
    --user-data-dir="$CHROME_USER_DATA" \
    --no-first-run \
    --no-default-browser-check \
    --disable-extensions \
    --disable-popup-blocking \
    --headless=new \
    "$SURFACE" \
    >/dev/null 2>&1 &
  CHROME_PID=$!

  # Wait for Chrome debug port to answer
  _chrome_ready=0
  for _i in $(seq 1 20); do
    if curl -so /dev/null "http://127.0.0.1:$CDP_PORT/json/version" 2>/dev/null; then
      _chrome_ready=1
      break
    fi
    sleep 0.5
  done

  if [ "$_chrome_ready" -eq 1 ]; then
    echo "✓ Chrome DevTools Protocol listening on port $CDP_PORT"

    # Start the CDP event collector in the background
    node "$CDP_COLLECTOR" "$CDP_PORT" "$CDP_JSONL" --navigate "$SURFACE" &
    COLLECTOR_PID=$!
    sleep 2  # Let the collector subscribe before the QA agent starts

    echo "✓ CDP collector capturing Console/Network events → $CDP_JSONL"
  else
    echo "⚠ Chrome did not start on port $CDP_PORT — proceeding without CDP collector" >&2
    kill "$CHROME_PID" 2>/dev/null || true
    CHROME_PID=""
  fi
else
  echo "⚠ No Chrome/Chromium binary found — proceeding without CDP collector" >&2
  echo "  Set CHROME_BIN to enable DevTools data capture." >&2
fi

# ── Build the QA prompt ────────────────────────────────────────────────
PROMPT="$(cat "$PROMPT_TEMPLATE")"
PROMPT="${PROMPT//\{\{SURFACE_URL\}\}/$SURFACE}"
PROMPT="${PROMPT//\{\{AC_ID\}\}/$AC}"
PROMPT="${PROMPT//\{\{OUTCOME\}\}/$OUTCOME}"
PROMPT="${PROMPT//\{\{FALSIFIER\}\}/$FALSIFIER}"
PROMPT="${PROMPT//\{\{JOURNEY_STEPS\}\}/$JOURNEY}"

# Append DevTools instrumentation instructions to the prompt
if [ -n "$COLLECTOR_PID" ]; then
  DEVTOOLS_INSTRUCTIONS="

<devtools_infrastructure>
A Chrome instance is running with DevTools Protocol on port ${CDP_PORT}, and a CDP
collector is capturing ALL console messages and network requests in real time.

AFTER EVERY journey step, you MUST call this command to get DevTools data:
  node ${DEVTOOLS_REPORT} ${CDP_JSONL} collect --since <last_timestamp>

The first call should omit --since to get everything from page load.
Subsequent calls should pass --since with the timestamp from the previous response.

The command returns structured JSON with:
- console.errors / console.warnings / console.logs (exact message text + stack traces)
- exceptions (unhandled JS exceptions with stack traces)
- network.requests (method, url, status, mimeType, postData, errorText)
- dialogs (alert/confirm/prompt dialogs that appeared)

Quick diagnostic commands:
  node ${DEVTOOLS_REPORT} ${CDP_JSONL} errors           # Only errors + failed requests
  node ${DEVTOOLS_REPORT} ${CDP_JSONL} summary          # Counts: N errors, N failures
  node ${DEVTOOLS_REPORT} ${CDP_JSONL} network           # All network requests
  node ${DEVTOOLS_REPORT} ${CDP_JSONL} network --failures-only  # Only 4xx/5xx/CORS

Include the DevTools data in EVERY step of your structured output. Missing DevTools
evidence is a deficiency in your report — the developer cannot fix what you did not
diagnose.
</devtools_infrastructure>"
  PROMPT="${PROMPT}${DEVTOOLS_INSTRUCTIONS}"
fi

# ── Spawn the QA agent ─────────────────────────────────────────────────
_tmp="$(mktemp "${TMPDIR:-/tmp}/visual-verify.XXXXXX")"

if [ -n "${MILESTONE_VISUAL_VERIFY_CMD:-}" ]; then
  /bin/sh -c "$MILESTONE_VISUAL_VERIFY_CMD \"\$@\"" verify-cmd "$PROMPT" | tee "$_tmp"; rc=${PIPESTATUS[0]}
  VERIFY_ENGINE="custom"
else
  COMP="$(ls -1 "$HOME"/.claude/plugins/cache/openai-codex/codex/*/scripts/codex-companion.mjs 2>/dev/null | sort -V | tail -1)"
  if [ -z "${COMP:-}" ] || [ ! -f "$COMP" ]; then
    echo "ERROR: Codex plugin (codex-companion.mjs) not found. Set MILESTONE_VISUAL_VERIFY_CMD to an alternate QA agent." >&2
    exit 3
  fi
  export CLAUDE_PLUGIN_ROOT="$(cd "$(dirname "$COMP")/.." && pwd)"

  PLUGIN_PROMPT="$CLAUDE_PLUGIN_ROOT/prompts/visual-verify.md"
  if [ -d "$(dirname "$PLUGIN_PROMPT")" ]; then
    if ! cmp -s "$PROMPT_TEMPLATE" "$PLUGIN_PROMPT" 2>/dev/null; then
      cp "$PROMPT_TEMPLATE" "$PLUGIN_PROMPT" && echo "visual-verify: installed QA gate prompt" >&2
    fi
  fi

  VERIFY_MODEL="${MILESTONE_VISUAL_VERIFY_MODEL:-${MILESTONE_REVIEW_MODEL:-gpt-5.5}}"
  node "$COMP" visual-verify "--model $VERIFY_MODEL $PROMPT" | tee "$_tmp"; rc=${PIPESTATUS[0]}
  VERIFY_ENGINE="codex"
fi

# ── Collect final DevTools summary ─────────────────────────────────────
DEVTOOLS_SUMMARY=""
if [ -n "$COLLECTOR_PID" ] && [ -f "$CDP_JSONL" ]; then
  DEVTOOLS_SUMMARY="$(node "$DEVTOOLS_REPORT" "$CDP_JSONL" errors 2>/dev/null || echo "{}")"
  echo ""
  echo "─── DevTools Evidence Summary ───"
  node "$DEVTOOLS_REPORT" "$CDP_JSONL" summary 2>/dev/null || true
  echo "─────────────────────────────────"
fi

# ── Record proof ───────────────────────────────────────────────────────
mkdir -p "$STATE_DIR"
_tree_hash="$(node - "$ROOT" <<'NODE'
const { execFileSync } = require("child_process");
const crypto = require("crypto");
const root = process.argv[2];
const diff = execFileSync("git", ["diff", "HEAD", "--binary"], { cwd: root, encoding: "utf8" }).trim();
const status = execFileSync("git", ["status", "--porcelain=v1", "-uall"], { cwd: root, encoding: "utf8" }).trim();
process.stdout.write(crypto.createHash("sha1").update(`${diff}\0${status}`).digest("hex"));
NODE
)"
_head="$(git -C "$ROOT" rev-parse HEAD 2>/dev/null || true)"
_branch="$(git -C "$ROOT" rev-parse --abbrev-ref HEAD 2>/dev/null || true)"

node - "$PROOF_FILE" "$_tmp" "$AC" "$rc" "$_tree_hash" "$_head" "$_branch" "$VERIFY_ENGINE" "$DEVTOOLS_SUMMARY" <<'NODE'
const fs = require("fs");
const [proofFile, outputFile, ac, rc, treeHash, head, branch, engine, devtoolsRaw] = process.argv.slice(2);
const output = fs.readFileSync(outputFile, "utf8");

let verdict = null;
try {
  const parsed = JSON.parse(output);
  verdict = parsed.verdict || null;
} catch {
  const m = /"verdict"\s*:\s*"([^"]+)"/.exec(output);
  if (m) verdict = m[1];
}
if (!verdict) {
  const md = [...output.matchAll(/^[ \t>]*Verdict:\s*([A-Za-z][\w-]*)/gm)];
  if (md.length) verdict = md[md.length - 1][1].toLowerCase();
}

let devtools = null;
try { devtools = JSON.parse(devtoolsRaw); } catch { /* no devtools data */ }

fs.writeFileSync(
  proofFile,
  JSON.stringify(
    {
      at: new Date().toISOString(),
      ac,
      kind: "visual-verify",
      rc: Number(rc),
      verdict,
      treeHash,
      head,
      branch,
      engine,
      devtools,
      outputTail: output.slice(-4000),
    },
    null,
    2
  ) + "\n"
);
NODE

rm -f "$_tmp"

# ── Report result ──────────────────────────────────────────────────────
_verdict="$(node -e "
  try {
    const p = JSON.parse(require('fs').readFileSync('$PROOF_FILE','utf8'));
    process.stdout.write(p.verdict || 'unknown');
  } catch { process.stdout.write('unknown'); }
")"

if [ "$_verdict" = "pass" ]; then
  echo ""
  echo "✅ VISUAL VERIFICATION PASSED for $AC"
  exit 0
else
  echo ""
  echo "⛔ VISUAL VERIFICATION FAILED for $AC (verdict: $_verdict)"
  exit 1
fi
