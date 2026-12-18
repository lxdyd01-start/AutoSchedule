// End-to-end check of teacher assignment Excel export, template download,
// three-sheet import preview, merge import, and continued manual editing.

import fs from "node:fs";
import path from "node:path";

const APP_URL = process.env.APP_URL || "http://127.0.0.1:8765";
const DEBUG_URL = process.env.CHROME_DEBUG_URL || "http://127.0.0.1:9222";
const DOWNLOAD_DIR = "/tmp/kebiaojiang-teacher-io";
fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
for (const name of fs.readdirSync(DOWNLOAD_DIR)) {
  fs.rmSync(path.join(DOWNLOAD_DIR, name), { force: true });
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
async function waitForFile(predicate, timeoutMs = 8000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const files = fs
      .readdirSync(DOWNLOAD_DIR)
      .filter((name) => name.endsWith(".xlsx") && !name.endsWith(".crdownload"));
    const match = files.find(predicate);
    if (match) return match;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Timed out waiting for teacher Excel download");
}

await send("Page.enable");
await send("Runtime.enable");
await send("DOM.enable");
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
await evaluate("document.querySelector('#stepNav [data-step=\"3\"]').click()");
await waitFor("!document.querySelector('[data-step=\"3\"]').hidden");

// Export current assignments.
await evaluate("document.querySelector('#exportTeachersButton').click()");
const exportName = await waitForFile((name) => name.includes("教师任课表"));
// Download an empty template too.
await evaluate("document.querySelector('#downloadTeacherTemplateButton').click()");
const templateName = await waitForFile((name) => name.includes("空白模板"));

// Import the exported workbook and apply merge mode.
const exportedPath = path.join(DOWNLOAD_DIR, exportName);
const inputObject = await send("Runtime.evaluate", {
  expression: "document.querySelector('#importTeachersInput')",
});
await send("DOM.setFileInputFiles", {
  files: [exportedPath],
  objectId: inputObject.result.objectId,
});
await waitFor("!document.querySelector('#teacherImportModal').hidden", 12000, "import preview");
const preview = await evaluate(`({
  cards: [...document.querySelectorAll('#teacherImportSummary .import-summary-card strong')].map(el => el.textContent),
  messages: document.querySelector('#teacherImportMessages').innerText,
  mergeDisabled: document.querySelector('#teacherImportMergeButton').disabled,
  overwriteDisabled: document.querySelector('#teacherImportOverwriteButton').disabled
})`);
if (
  preview.cards[0] !== "20" ||
  preview.cards[1] !== "8" ||
  preview.mergeDisabled ||
  preview.overwriteDisabled ||
  !preview.messages.includes("40 / 40")
) {
  throw new Error(`Unexpected teacher import preview: ${JSON.stringify(preview)}`);
}

await evaluate("document.querySelector('#teacherImportMergeButton').click()");
await waitFor("document.querySelector('#teacherImportModal').hidden");
await waitFor("document.querySelector('#coverageFraction').textContent.trim() === '100 / 100 节'");
const afterImport = await evaluate(`({
  cards: document.querySelectorAll('#teacherList .teacher-card').length,
  fraction: document.querySelector('#coverageFraction').textContent.trim(),
  addButton: Boolean(document.querySelector('#addTeacherButton'))
})`);
if (afterImport.cards !== 8 || afterImport.fraction !== "100 / 100 节" || !afterImport.addButton) {
  throw new Error(`Import did not populate editable page: ${JSON.stringify(afterImport)}`);
}

// Manual editing is still available after the Excel import.
await evaluate("document.querySelector('#addTeacherButton').click()");
await waitFor("!document.querySelector('#teacherModal').hidden");
await evaluate("document.querySelector('#teacherModalCancel').click()");
await waitFor("document.querySelector('#teacherModal').hidden");

console.log(
  JSON.stringify(
    {
      ok: true,
      exportName,
      templateName,
      exportPath: exportedPath,
      templatePath: path.join(DOWNLOAD_DIR, templateName),
      preview,
      afterImport,
    },
    null,
    2,
  ),
);
ws.close();
await fetch(`${DEBUG_URL}/json/close/${target.id}`);

