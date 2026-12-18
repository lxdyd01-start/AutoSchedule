// Verify the 星仔排课 rename and SQLite archive workflow: save, list, load,
// save as new, and delete.

import fs from "node:fs";
import path from "node:path";

const APP_URL = process.env.APP_URL || "http://127.0.0.1:8765";
const DEBUG_URL = process.env.CHROME_DEBUG_URL || "http://127.0.0.1:9222";
const SHOT_DIR = process.env.SCREENSHOT_DIR || "/tmp/xingzai-archive-shots";
fs.mkdirSync(SHOT_DIR, { recursive: true });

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
const errors = [];
ws.addEventListener("message", (event) => {
  const message = JSON.parse(event.data);
  if (message.id) {
    const handler = pending.get(message.id);
    if (!handler) return;
    pending.delete(message.id);
    if (message.error) handler.reject(new Error(message.error.message));
    else handler.resolve(message.result);
  } else if (message.method === "Runtime.exceptionThrown") {
    errors.push(
      message.params.exceptionDetails.exception?.description ||
        message.params.exceptionDetails.text,
    );
  }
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
async function waitFor(expression, timeoutMs = 10000, label = expression) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await evaluate(`Boolean(${expression})`)) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${label}`);
}
async function screenshot(filename) {
  const response = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(
    path.join(SHOT_DIR, filename),
    Buffer.from(response.data, "base64"),
  );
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

const brand = await evaluate(`(async () => ({
  sidebar: document.querySelector('.brand-name').textContent.trim(),
  title: document.title,
  health: await fetch('/api/health').then(response => response.json())
}))()`);
if (
  brand.sidebar !== "星仔排课" ||
  !brand.title.includes("星仔排课") ||
  brand.health.name !== "星仔排课"
) {
  throw new Error(`Brand rename incomplete: ${JSON.stringify(brand)}`);
}

// Clear previous test archives through the public API.
const existing = await evaluate(
  "fetch('/api/archives').then(response => response.json())",
);
for (const archive of existing.archives || []) {
  await evaluate(
    `fetch('/api/archives/delete',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:${archive.id}})})`,
  );
}

// Generate and save a schedule with its result.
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
await evaluate("document.querySelector('#saveArchiveButton').click()");
await waitFor("!document.querySelector('#archiveSaveModal').hidden");
const defaultName = await evaluate(
  "document.querySelector('#archiveNameInput').value",
);
if (!defaultName.includes("阳光小学") || !defaultName.includes("2027")) {
  throw new Error(`Unexpected default archive name: ${defaultName}`);
}
await evaluate(`(() => {
  document.querySelector('#archiveNameInput').value = '测试正式存档';
  document.querySelector('#archiveSaveConfirmButton').click();
})()`);
await waitFor("document.querySelector('#archiveSaveModal').hidden");
await waitFor("document.querySelector('#toastRoot').innerText.includes('已保存到本机数据库')");
await screenshot("50-archive-saved.png");

// Open list and verify metadata.
await evaluate("document.querySelector('#openArchiveButton').click()");
await waitFor("!document.querySelector('#archiveOpenModal').hidden");
await waitFor("document.querySelectorAll('#archiveList .archive-card').length === 1");
const archived = await evaluate(`({
  text: document.querySelector('#archiveList .archive-card').innerText,
  dbPath: document.querySelector('#archiveDbPath').textContent
})`);
if (!archived.text.includes("测试正式存档") || !archived.text.includes("含课表结果")) {
  throw new Error(`Archive metadata is wrong: ${JSON.stringify(archived)}`);
}
await screenshot("51-archive-list.png");
await evaluate("document.querySelector('#archiveOpenCancel').click()");
await waitFor("document.querySelector('#archiveOpenModal').hidden");

// Clear the draft and restore the saved archive, including the result page.
await evaluate("document.querySelector('#resetButton').click()");
await waitFor("!document.querySelector('#confirmModal').hidden");
await evaluate("document.querySelector('#confirmOkButton').click()");
await waitFor("document.querySelector('#schoolNameInput').value === ''");
await evaluate("document.querySelector('#openArchiveButton').click()");
await waitFor("document.querySelector('#archiveList [data-load-archive]')");
await evaluate("document.querySelector('#archiveList [data-load-archive]').click()");
await waitFor("document.querySelector('#archiveOpenModal').hidden");
await waitFor("!document.querySelector('[data-step=\"5\"]').hidden");
const restored = await evaluate(`({
  school: document.querySelector('#schoolNameInput').value,
  cards: document.querySelectorAll('#teacherList .teacher-card').length,
  resultTitle: document.querySelector('#resultTitle').textContent.trim()
})`);
if (
  restored.school !== "阳光小学" ||
  restored.cards !== 8 ||
  !restored.resultTitle.includes("课表已编排完成")
) {
  throw new Error(`Archive restore failed: ${JSON.stringify(restored)}`);
}

// Save as a second archive.
await evaluate("document.querySelector('#saveArchiveButton').click()");
await waitFor("!document.querySelector('#archiveSaveModal').hidden");
await evaluate(`(() => {
  document.querySelector('#archiveNameInput').value = '第二份存档';
  document.querySelector('#archiveSaveAsNewButton').click();
})()`);
await waitFor("document.querySelector('#archiveSaveModal').hidden");
await evaluate("document.querySelector('#openArchiveButton').click()");
await waitFor("document.querySelectorAll('#archiveList .archive-card').length === 2");

// Delete the first archive, leaving the current second one.
await evaluate(`(() => {
  const card = [...document.querySelectorAll('#archiveList .archive-card')].find(
    item => item.innerText.includes('测试正式存档')
  );
  card.querySelector('[data-delete-archive]').click();
})()`);
await waitFor("!document.querySelector('#confirmModal').hidden");
await evaluate("document.querySelector('#confirmOkButton').click()");
await waitFor("document.querySelectorAll('#archiveList .archive-card').length === 1");
const finalList = await evaluate(
  "document.querySelector('#archiveList').innerText",
);
if (!finalList.includes("第二份存档") || finalList.includes("测试正式存档")) {
  throw new Error(`Archive delete failed: ${finalList}`);
}

// Clean the remaining test archive.
await evaluate("document.querySelector('#archiveList [data-delete-archive]').click()");
await waitFor("!document.querySelector('#confirmModal').hidden");
await evaluate("document.querySelector('#confirmOkButton').click()");
await waitFor("document.querySelector('#archiveList').innerText.includes('还没有存档')");

if (errors.length) throw new Error(`Browser errors:\n${errors.join("\n")}`);
console.log(
  JSON.stringify(
    {
      ok: true,
      brand,
      defaultName,
      archived,
      restored,
      finalList,
      screenshots: SHOT_DIR,
    },
    null,
    2,
  ),
);
ws.close();
await fetch(`${DEBUG_URL}/json/close/${target.id}`);

