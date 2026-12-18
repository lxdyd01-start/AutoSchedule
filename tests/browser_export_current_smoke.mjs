// Verify that “导出当前课表” exports exactly the currently selected view:
// one class, one teacher, or the whole-school timetable.

import fs from "node:fs";
import path from "node:path";

const APP_URL = process.env.APP_URL || "http://127.0.0.1:8765";
const DEBUG_URL = process.env.CHROME_DEBUG_URL || "http://127.0.0.1:9222";
const DOWNLOAD_DIR = "/tmp/kebiaojiang-current-downloads";
const EXPORT_DIR = "/tmp/kebiaojiang-current-exports";
fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
fs.mkdirSync(EXPORT_DIR, { recursive: true });
for (const name of fs.readdirSync(EXPORT_DIR)) {
  fs.rmSync(path.join(EXPORT_DIR, name), { force: true });
}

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
function clearDownloads() {
  for (const name of fs.readdirSync(DOWNLOAD_DIR)) {
    fs.rmSync(path.join(DOWNLOAD_DIR, name), { force: true });
  }
}
async function waitForDownload() {
  const started = Date.now();
  while (Date.now() - started < 8000) {
    const files = fs
      .readdirSync(DOWNLOAD_DIR)
      .filter((name) => name.endsWith(".xlsx") && !name.endsWith(".crdownload"));
    if (files.length) {
      const filePath = path.join(DOWNLOAD_DIR, files[0]);
      return { name: files[0], size: fs.statSync(filePath).size };
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("No current-timetable workbook was downloaded");
}

await send("Page.enable");
await send("Runtime.enable");
await send("Page.setDownloadBehavior", {
  behavior: "allow",
  downloadPath: DOWNLOAD_DIR,
});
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

const results = {};
for (const [tab, expectedPart] of [
  ["class", "一年级1班课表"],
  ["teacher", "张老师课表"],
  ["school", "全校总课表"],
]) {
  await evaluate(`document.querySelector('[data-result-tab="${tab}"]').click()`);
  await new Promise((resolve) => setTimeout(resolve, 120));
  clearDownloads();
  await evaluate("document.querySelector('#downloadExcelButton').click()");
  const file = await waitForDownload();
  if (!file.name.includes(expectedPart) || file.size < 3000) {
    throw new Error(`Wrong current export for ${tab}: ${JSON.stringify(file)}`);
  }
  fs.copyFileSync(
    path.join(DOWNLOAD_DIR, file.name),
    path.join(EXPORT_DIR, `${tab}.xlsx`),
  );
  results[tab] = file;
}

// On the report tab there is no current timetable to export.
await evaluate("document.querySelector('[data-result-tab=\"report\"]').click()");
clearDownloads();
await evaluate("document.querySelector('#downloadExcelButton').click()");
await waitFor(
  "document.querySelector('#toastRoot').innerText.includes('请先切换到班级课表')",
  3000,
  "report export guidance",
);
if (fs.readdirSync(DOWNLOAD_DIR).some((name) => name.endsWith(".xlsx"))) {
  throw new Error("An Excel file was exported from the report tab");
}

console.log(JSON.stringify({ ok: true, results }, null, 2));
ws.close();
await fetch(`${DEBUG_URL}/json/close/${target.id}`);

