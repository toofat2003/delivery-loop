#!/usr/bin/env node
// DevTools Report — reads the JSONL file written by cdp-collector.mjs and
// returns structured DevTools data for the QA agent. Supports incremental
// reads (returns only events since last `collect` call).
//
// Usage:
//   node devtools-report.mjs <jsonl-file> collect [--since <timestamp>]
//   node devtools-report.mjs <jsonl-file> summary
//   node devtools-report.mjs <jsonl-file> errors
//   node devtools-report.mjs <jsonl-file> network [--failures-only]
//
// Returns JSON on stdout — the QA agent parses this for evidence.

import fs from "node:fs";

const jsonlFile = process.argv[2];
const command = process.argv[3] || "collect";
const sinceIdx = process.argv.indexOf("--since");
const sinceTs = sinceIdx !== -1 ? parseInt(process.argv[sinceIdx + 1], 10) : 0;
const failuresOnly = process.argv.includes("--failures-only");

if (!jsonlFile) {
  console.error("usage: devtools-report.mjs <jsonl-file> [collect|summary|errors|network]");
  process.exit(1);
}

function readEvents() {
  if (!fs.existsSync(jsonlFile)) return [];
  return fs
    .readFileSync(jsonlFile, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .filter((e) => !sinceTs || e._ts > sinceTs);
}

function collect(events) {
  const console_messages = events
    .filter((e) => e.type === "console")
    .map((e) => ({
      level: e.level,
      text: e.text,
      url: e.url || null,
      line: e.line || null,
      stackTrace: e.stackTrace || null,
      timestamp: e._ts,
    }));

  const exceptions = events
    .filter((e) => e.type === "exception")
    .map((e) => ({
      text: e.text,
      description: e.description,
      url: e.url || null,
      line: e.line,
      column: e.column,
      stackTrace: e.stackTrace || null,
      timestamp: e._ts,
    }));

  // Pair requests with responses
  const requests = new Map();
  for (const e of events) {
    if (e.type === "network-request") {
      requests.set(e.requestId, {
        method: e.method,
        url: e.url,
        postData: e.postData,
        timestamp: e._ts,
      });
    }
  }
  const network = [];
  for (const e of events) {
    if (e.type === "network-response") {
      const req = requests.get(e.requestId) || {};
      const entry = {
        method: req.method || "?",
        url: e.url,
        status: e.status,
        statusText: e.statusText,
        mimeType: e.mimeType,
        postData: req.postData || null,
        timestamp: e._ts,
        failed: e.status >= 400,
      };
      if (!failuresOnly || entry.failed) network.push(entry);
    }
    if (e.type === "network-error") {
      const req = requests.get(e.requestId) || {};
      const entry = {
        method: req.method || "?",
        url: req.url || "?",
        status: null,
        errorText: e.errorText,
        canceled: e.canceled,
        blockedReason: e.blockedReason,
        corsErrorStatus: e.corsErrorStatus,
        timestamp: e._ts,
        failed: true,
      };
      if (!failuresOnly || entry.failed) network.push(entry);
    }
  }

  const dialogs = events
    .filter((e) => e.type === "dialog")
    .map((e) => ({
      dialogType: e.dialogType,
      message: e.message,
      timestamp: e._ts,
    }));

  return {
    timestamp: Date.now(),
    events_since: sinceTs || "start",
    console: {
      errors: console_messages.filter((m) => m.level === "error"),
      warnings: console_messages.filter((m) => m.level === "warning"),
      logs: console_messages.filter((m) => m.level !== "error" && m.level !== "warning"),
      total: console_messages.length,
    },
    exceptions,
    network: {
      requests: network,
      total: network.length,
      failures: network.filter((r) => r.failed).length,
    },
    dialogs,
  };
}

function summary(events) {
  const data = collect(events);
  return {
    timestamp: Date.now(),
    console_errors: data.console.errors.length,
    console_warnings: data.console.warnings.length,
    console_logs: data.console.logs.length,
    exceptions: data.exceptions.length,
    network_total: data.network.total,
    network_failures: data.network.failures,
    dialogs: data.dialogs.length,
    has_issues:
      data.console.errors.length > 0 ||
      data.exceptions.length > 0 ||
      data.network.failures > 0,
  };
}

function errors(events) {
  const data = collect(events);
  return {
    timestamp: Date.now(),
    console_errors: data.console.errors,
    exceptions: data.exceptions,
    network_failures: data.network.requests.filter((r) => r.failed),
    total_issues:
      data.console.errors.length +
      data.exceptions.length +
      data.network.requests.filter((r) => r.failed).length,
  };
}

const events = readEvents();

switch (command) {
  case "collect":
    console.log(JSON.stringify(collect(events), null, 2));
    break;
  case "summary":
    console.log(JSON.stringify(summary(events), null, 2));
    break;
  case "errors":
    console.log(JSON.stringify(errors(events), null, 2));
    break;
  case "network":
    console.log(
      JSON.stringify(
        {
          timestamp: Date.now(),
          requests: collect(events).network.requests,
        },
        null,
        2
      )
    );
    break;
  default:
    console.error(`unknown command: ${command}`);
    process.exit(1);
}
