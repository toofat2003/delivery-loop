#!/usr/bin/env node
// CDP Collector — connects to a running Chrome via Chrome DevTools Protocol,
// subscribes to Console and Network events, and writes them to a JSONL file
// in real time. The QA agent reads this file via devtools-report.mjs.
//
// Usage:
//   node cdp-collector.mjs <debug-port> <output-jsonl> [--navigate <url>]
//
// The collector runs until killed (SIGTERM/SIGINT). visual-verify.sh manages
// its lifecycle.
//
// Zero external dependencies — uses Node's built-in WebSocket (v22+) and fetch.

import fs from "node:fs";
import path from "node:path";

const debugPort = parseInt(process.argv[2], 10);
const outputFile = process.argv[3];
const navIdx = process.argv.indexOf("--navigate");
const navigateUrl = navIdx !== -1 ? process.argv[navIdx + 1] : null;

if (!debugPort || !outputFile) {
  console.error("usage: cdp-collector.mjs <debug-port> <output-jsonl> [--navigate <url>]");
  process.exit(1);
}

const outStream = fs.createWriteStream(outputFile, { flags: "a" });
let msgId = 1;
const pending = new Map();

function emit(event) {
  const line = JSON.stringify({ ...event, _ts: Date.now() });
  outStream.write(line + "\n");
}

async function getWsUrl() {
  for (let i = 0; i < 30; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
      const targets = await res.json();
      const page = targets.find((t) => t.type === "page");
      if (page) return page.webSocketDebuggerUrl;
    } catch {
      // Chrome not ready yet
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`Chrome debug port ${debugPort} did not respond within 30s`);
}

function send(ws, method, params = {}) {
  const id = msgId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function main() {
  const wsUrl = await getWsUrl();
  console.error(`cdp-collector: connected to ${wsUrl}`);

  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });

  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message));
      else p.resolve(msg.result);
      return;
    }
    // CDP event — write to JSONL
    if (msg.method) {
      const entry = { type: "cdp-event", method: msg.method, params: msg.params };

      // Enrich based on event type
      if (msg.method === "Console.messageAdded") {
        const m = msg.params.message;
        emit({
          type: "console",
          level: m.level,
          text: m.text,
          url: m.url || null,
          line: m.line || null,
          column: m.column || null,
        });
      } else if (msg.method === "Runtime.consoleAPICalled") {
        emit({
          type: "console",
          level: msg.params.type,
          text: msg.params.args.map((a) => a.value ?? a.description ?? JSON.stringify(a)).join(" "),
          stackTrace: msg.params.stackTrace?.callFrames?.slice(0, 3) || null,
        });
      } else if (msg.method === "Runtime.exceptionThrown") {
        const ex = msg.params.exceptionDetails;
        emit({
          type: "exception",
          text: ex.text,
          description: ex.exception?.description || null,
          url: ex.url || null,
          line: ex.lineNumber,
          column: ex.columnNumber,
          stackTrace: ex.stackTrace?.callFrames?.slice(0, 5) || null,
        });
      } else if (msg.method === "Network.requestWillBeSent") {
        const req = msg.params.request;
        emit({
          type: "network-request",
          requestId: msg.params.requestId,
          method: req.method,
          url: req.url,
          postData: req.postData?.slice(0, 1000) || null,
          headers: Object.fromEntries(
            Object.entries(req.headers).filter(([k]) =>
              /^(content-type|accept|authorization|cookie|origin|referer)$/i.test(k)
            )
          ),
        });
      } else if (msg.method === "Network.responseReceived") {
        const resp = msg.params.response;
        emit({
          type: "network-response",
          requestId: msg.params.requestId,
          status: resp.status,
          statusText: resp.statusText,
          url: resp.url,
          mimeType: resp.mimeType,
          headers: Object.fromEntries(
            Object.entries(resp.headers).filter(([k]) =>
              /^(content-type|content-length|location|set-cookie|access-control)$/i.test(k)
            )
          ),
        });
      } else if (msg.method === "Network.loadingFailed") {
        emit({
          type: "network-error",
          requestId: msg.params.requestId,
          errorText: msg.params.errorText,
          canceled: msg.params.canceled || false,
          blockedReason: msg.params.blockedReason || null,
          corsErrorStatus: msg.params.corsErrorStatus || null,
        });
      } else if (msg.method === "Page.javascriptDialogOpening") {
        emit({
          type: "dialog",
          dialogType: msg.params.type,
          message: msg.params.message,
          url: msg.params.url,
        });
        // Auto-dismiss dialogs so the journey can continue
        send(ws, "Page.handleJavaScriptDialog", { accept: true }).catch(() => {});
      }
    }
  };

  ws.onclose = () => {
    console.error("cdp-collector: WebSocket closed");
    process.exit(0);
  };

  // Enable all the domains we need
  await send(ws, "Console.enable");
  await send(ws, "Runtime.enable");
  await send(ws, "Network.enable");
  await send(ws, "Page.enable");
  await send(ws, "DOM.enable");

  // Capture response bodies for failed requests
  await send(ws, "Network.setAttachDebugStack", { enabled: true }).catch(() => {});

  emit({ type: "collector-started", debugPort, navigateUrl });

  if (navigateUrl) {
    await send(ws, "Page.navigate", { url: navigateUrl });
    emit({ type: "navigated", url: navigateUrl });
  }

  console.error("cdp-collector: capturing events (kill to stop)");

  // Keep alive
  process.on("SIGTERM", () => {
    outStream.end();
    ws.close();
    process.exit(0);
  });
  process.on("SIGINT", () => {
    outStream.end();
    ws.close();
    process.exit(0);
  });
}

main().catch((e) => {
  console.error(`cdp-collector error: ${e.message}`);
  process.exit(1);
});
