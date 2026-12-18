// Export class, teacher, and whole-school views through Chrome's real print
// pipeline. Generated files are checked separately with pdfinfo/pdftotext.

import fs from "node:fs";
import path from "node:path";

const APP_URL = process.env.APP_URL || "http://127.0.0.1:8765";
const DEBUG_URL = process.env.CHROME_DEBUG_URL || "http://127.0.0.1:9222";
const OUT_DIR = process.env.PRINT_CHECK_DIR || "/tmp/kebiaojiang-print-checks";
fs.mkdirSync(OUT_DIR, { recursive: true });

const target = await (
  await fetch(`${DEBUG_URL}/json/new?${encodeURIComponent(APP_URL)}`, {
    method: "PUT",
  })
).json();
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  ws.addEventListener("open", resolve, { once: true });
  ws.addEventListener("error", reject, { once: true });
});
let id = 0;
const pending = new Map();
ws.addEventListener("message", (event) => {
  const message = JSON.parse(event.data);
  if (!message.id) return;
  const handler = pending.get(message.id);
  if (!handler) return;
  pending.delete(message.id);
  if (message.error) handler.reject(new Error(message.error.message));
  else handler.resolve(message.result);
});
const send = (method, params = {}) => {
  const callId = ++id;
  return new Promise((resolve, reject) => {
    pending.set(callId, { resolve, reject });
    ws.send(JSON.stringify({ id: callId, method, params }));
  });
};
async function evaluate(expression) {
  const response = await send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
  });
  if (response.exceptionDetails) {
    throw new Error(
      response.exceptionDetails.exception?.description ||
        response.exceptionDetails.text,
    );
  }
  return response.result.value;
}
async function waitFor(expression, timeoutMs = 12000, label = expression) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await evaluate(`Boolean(${expression})`)) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

await send("Page.enable");
await send("Runtime.enable");
await send("Emulation.setDeviceMetricsOverride", {
  width: 1440,
  height: 1000,
  deviceScaleFactor: 1,
  mobile: false,
});
await waitFor("document.readyState === 'complete'", 10000, "load");
await evaluate("document.querySelector('#demoButton').click()");
await waitFor("!document.querySelector('#confirmModal').hidden");
await evaluate("document.querySelector('#confirmOkButton').click()");
await waitFor("document.querySelectorAll('#gradeList .grade-item').length === 2");
await evaluate("document.querySelector('#sidebarRunButton').click()");
await waitFor(
  "document.querySelector('#solvingOverlay').hidden && !document.querySelector('[data-step=\"5\"]').hidden",
  15000,
  "schedule",
);

const reports = {};
for (const [tab, filename] of [
  ["class", "class-a4.pdf"],
  ["teacher", "teacher-a4.pdf"],
  ["school", "school-a3.pdf"],
]) {
  await evaluate(`document.querySelector('[data-result-tab="${tab}"]').click()`);
  await new Promise((resolve) => setTimeout(resolve, 150));
  const printed = await send("Page.printToPDF", {
    printBackground: true,
    preferCSSPageSize: true,
    displayHeaderFooter: false,
    marginTop: 0,
    marginBottom: 0,
    marginLeft: 0,
    marginRight: 0,
  });
  const outputPath = path.join(OUT_DIR, filename);
  fs.writeFileSync(outputPath, Buffer.from(printed.data, "base64"));
  reports[tab] = outputPath;
}

console.log(JSON.stringify({ ok: true, reports }, null, 2));
ws.close();
await fetch(`${DEBUG_URL}/json/close/${target.id}`);

