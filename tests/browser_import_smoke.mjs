// End-to-end import check using the supplied real timetable workbook.
// Requires Chrome DevTools and the local app. Set APP_URL to the printed port.

import fs from "node:fs";
import path from "node:path";

const APP_URL = process.env.APP_URL || "http://127.0.0.1:8765";
const DEBUG_URL = process.env.CHROME_DEBUG_URL || "http://127.0.0.1:9222";
const REFERENCE_FILE =
  process.env.REFERENCE_XLSX || "/home/zlp01/文档/总课程表6.xlsx";
const DOWNLOAD_DIR = "/tmp/kebiaojiang-import-downloads";
const SHOT_DIR = process.env.SCREENSHOT_DIR || "/tmp/kebiaojiang-shots-import";

if (!fs.existsSync(REFERENCE_FILE)) {
  throw new Error(`Reference timetable not found: ${REFERENCE_FILE}`);
}
fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
fs.mkdirSync(SHOT_DIR, { recursive: true });

const targetResponse = await fetch(
  `${DEBUG_URL}/json/new?${encodeURIComponent(APP_URL)}`,
  { method: "PUT" },
);
const target = await targetResponse.json();
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  ws.addEventListener("open", resolve, { once: true });
  ws.addEventListener("error", reject, { once: true });
});

let nextId = 1;
const pending = new Map();
const errors = [];
ws.addEventListener("message", (event) => {
  const message = JSON.parse(event.data);
  if (message.id) {
    const handlers = pending.get(message.id);
    if (!handlers) return;
    pending.delete(message.id);
    if (message.error) handlers.reject(new Error(message.error.message));
    else handlers.resolve(message.result);
  } else if (message.method === "Runtime.exceptionThrown") {
    errors.push(
      message.params.exceptionDetails.exception?.description ||
        message.params.exceptionDetails.text,
    );
  } else if (
    message.method === "Runtime.consoleAPICalled" &&
    message.params.type === "error"
  ) {
    errors.push(
      message.params.args.map((item) => item.value || item.description).join(" "),
    );
  }
});

function send(method, params = {}) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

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
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function screenshot(filename) {
  const response = await send("Page.captureScreenshot", {
    format: "png",
    fromSurface: true,
    captureBeyondViewport: false,
  });
  fs.writeFileSync(
    path.join(SHOT_DIR, filename),
    Buffer.from(response.data, "base64"),
  );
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
await waitFor("document.readyState === 'complete'", 10000, "page load");
await new Promise((resolve) => setTimeout(resolve, 400));

const inputObject = await send("Runtime.evaluate", {
  expression: "document.querySelector('#importTimetableInput')",
});
await send("DOM.setFileInputFiles", {
  files: [REFERENCE_FILE],
  objectId: inputObject.result.objectId,
});
await waitFor(
  "document.querySelector('#solvingOverlay').hidden && !document.querySelector('[data-step=\"5\"]').hidden",
  15000,
  "import result page",
);

const imported = await evaluate(`({
  title: document.querySelector('#resultTitle').textContent,
  subtitle: document.querySelector('#resultSubtitle').textContent,
  school: document.querySelector('#schoolEyebrow').textContent,
  term: document.querySelector('#termHeading').textContent,
  classes: document.querySelector('#classSelect').options.length,
  firstClass: document.querySelector('#classSelect').options[0].textContent,
  teachers: document.querySelector('#teacherSelect').options.length,
  cards: [...document.querySelectorAll('#statsStrip .stat-card strong')].map(el => el.textContent),
  lessonsInClass: document.querySelectorAll('#classTimetable td[data-slot]:not(.is-empty)').length,
  firstCell: document.querySelector('#classTimetable td[data-slot="0"]')?.innerText,
  resetText: document.querySelector('#resetAdjustButton').textContent,
  demoHidden: document.querySelector('#demoBanner').hidden
})`);
if (
  imported.school !== "澧县大堰垱镇中心小学" ||
  imported.classes !== 15 ||
  imported.teachers !== 47 ||
  imported.cards[0] !== "430" ||
  imported.cards[3] !== "0"
) {
  throw new Error(`Unexpected import result: ${JSON.stringify(imported)}`);
}
if (imported.firstClass !== "五（1）") {
  throw new Error(`Unexpected first class: ${imported.firstClass}`);
}
await new Promise((resolve) => setTimeout(resolve, 350));
await screenshot("11-imported-result.png");

// The report must describe an import, not an algorithmic solve.
await evaluate("document.querySelector('[data-result-tab=\"report\"]').click()");
const report = await evaluate(`({
  heading: document.querySelector('#reportContent h3').textContent,
  cards: document.querySelectorAll('#reportContent .report-card').length,
  text: document.querySelector('#reportContent').innerText
})`);
if (report.heading !== "导入课表核对" || report.cards !== 4) {
  throw new Error(`Unexpected imported report: ${JSON.stringify(report)}`);
}
if (report.text.includes("导入时需要核对的内容")) {
  throw new Error("Reference timetable unexpectedly produced import warnings");
}
await evaluate("document.querySelector('[data-result-tab=\"class\"]').click()");

// Verify manual adjustment works on the imported schedule and can be restored.
await evaluate("document.querySelector('#toggleAdjustButton').click()");
await waitFor("document.querySelector('#adjustBar').classList.contains('is-active')");
const candidatePairs = await evaluate(`(() => {
  const cells = [...document.querySelectorAll('#classTimetable td[data-slot]')];
  return {
    occupied: cells.filter(cell => !cell.classList.contains('is-empty')).map(cell => Number(cell.dataset.slot)),
    all: cells.map(cell => Number(cell.dataset.slot))
  };
})()`);
let adjusted = false;
outer: for (const sourceSlot of candidatePairs.occupied.slice(0, 10)) {
  for (const targetSlot of candidatePairs.all) {
    if (sourceSlot === targetSlot) continue;
    await evaluate(`document.querySelector('#classTimetable td[data-slot="${sourceSlot}"]').click()`);
    await waitFor("document.querySelector('#classTimetable td.is-selected-source')", 1200);
    await evaluate(`document.querySelector('#classTimetable td[data-slot="${targetSlot}"]').click()`);
    await waitFor("!document.querySelector('#confirmModal').hidden", 1200);
    const title = await evaluate("document.querySelector('#confirmTitle').textContent");
    if (title === "确认这次手动调课") {
      await evaluate("document.querySelector('#confirmOkButton').click()");
      await waitFor(
        "document.querySelector('#resultSubtitle').textContent.includes('已完成 1 次手动调课')",
        4000,
        "imported timetable adjusted",
      );
      adjusted = true;
      break outer;
    }
    await evaluate("document.querySelector('#confirmOkButton').click()");
    await waitFor("document.querySelector('#confirmModal').hidden", 1200);
  }
}
if (!adjusted) throw new Error("Could not find a valid adjustment on imported timetable");
if ((await evaluate("document.querySelector('#resetAdjustButton').textContent")) !== "恢复导入课表") {
  throw new Error("Imported timetable reset label is incorrect");
}
await screenshot("12-imported-adjusted.png");
await evaluate("document.querySelector('#resetAdjustButton').click()");
await waitFor("document.querySelector('#confirmTitle').textContent === '恢复导入课表？'");
await evaluate("document.querySelector('#confirmOkButton').click()");
await waitFor("document.querySelector('#undoAdjustButton').disabled === true");

// Export the imported timetable through the real endpoint/download path.
for (const name of fs.readdirSync(DOWNLOAD_DIR)) {
  fs.rmSync(path.join(DOWNLOAD_DIR, name), { force: true });
}
await evaluate("document.querySelector('#downloadExcelButton').click()");
const started = Date.now();
let downloaded = null;
while (Date.now() - started < 8000) {
  const files = fs
    .readdirSync(DOWNLOAD_DIR)
    .filter((name) => name.endsWith(".xlsx") && !name.endsWith(".crdownload"));
  if (files.length) {
    downloaded = files[0];
    break;
  }
  await new Promise((resolve) => setTimeout(resolve, 150));
}
if (!downloaded) throw new Error("Imported timetable Excel was not downloaded");
const downloadSize = fs.statSync(path.join(DOWNLOAD_DIR, downloaded)).size;
if (downloadSize < 3000) {
  throw new Error(`Imported timetable Excel is unexpectedly small: ${downloadSize}`);
}

// The imported state must also populate the editable setup pages.
await evaluate("document.querySelector('#stepNav [data-step=\"2\"]').click()");
await waitFor("!document.querySelector('[data-step=\"2\"]').hidden");
const setup = await evaluate(`({
  grades: document.querySelectorAll('#gradeList .grade-item').length,
  subjects: document.querySelectorAll('#courseMatrixBody tr').length,
  gradeHeaders: document.querySelectorAll('#courseMatrixHead th').length - 1
})`);
if (setup.grades !== 5 || setup.subjects !== 14 || setup.gradeHeaders !== 5) {
  throw new Error(`Imported setup pages were not populated: ${JSON.stringify(setup)}`);
}
await new Promise((resolve) => setTimeout(resolve, 300));
await screenshot("13-imported-step2.png");

if (errors.length) throw new Error(`Browser errors:\n${errors.join("\n")}`);
console.log(
  JSON.stringify(
    {
      ok: true,
      imported,
      report: { heading: report.heading, cards: report.cards },
      adjusted,
      downloaded,
      downloadSize,
      setup,
      screenshots: SHOT_DIR,
    },
    null,
    2,
  ),
);
ws.close();
await fetch(`${DEBUG_URL}/json/close/${target.id}`);

