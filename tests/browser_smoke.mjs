// End-to-end smoke test against a running app and a Chrome DevTools endpoint.
// Usage:
//   python3 app.py --no-browser
//   google-chrome --headless=new --remote-debugging-port=9222 ...
//   node tests/browser_smoke.mjs

import fs from "node:fs";
import path from "node:path";

const APP_URL = process.env.APP_URL || "http://127.0.0.1:8765";
const DEBUG_URL = process.env.CHROME_DEBUG_URL || "http://127.0.0.1:9222";
const DOWNLOAD_DIR = "/tmp/kebiaojiang-downloads";
const SHOT_DIR = process.env.SCREENSHOT_DIR || "/tmp/kebiaojiang-shots";

fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
fs.mkdirSync(SHOT_DIR, { recursive: true });

const targetResponse = await fetch(
  `${DEBUG_URL}/json/new?${encodeURIComponent(APP_URL)}`,
  { method: "PUT" },
);
if (!targetResponse.ok) {
  throw new Error(`Cannot create Chrome target: ${targetResponse.status}`);
}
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
    return;
  }
  if (message.method === "Runtime.exceptionThrown") {
    errors.push(`JS exception: ${message.params.exceptionDetails.text}`);
  }
  if (
    message.method === "Runtime.consoleAPICalled" &&
    message.params.type === "error"
  ) {
    errors.push(
      `Console error: ${message.params.args.map((item) => item.value || item.description).join(" ")}`,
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

async function evaluate(expression, awaitPromise = true) {
  const response = await send("Runtime.evaluate", {
    expression,
    awaitPromise,
    returnByValue: true,
    userGesture: true,
  });
  if (response.exceptionDetails) {
    throw new Error(
      `Evaluation failed: ${response.exceptionDetails.exception?.description || response.exceptionDetails.text}`,
    );
  }
  return response.result.value;
}

async function waitFor(expression, timeoutMs = 12000, label = expression) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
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
  fs.writeFileSync(path.join(SHOT_DIR, filename), Buffer.from(response.data, "base64"));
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

await waitFor("document.readyState === 'complete' && document.querySelector('#gradeList')", 12000, "app load");
await evaluate("document.querySelector('#demoButton').click()");
await waitFor("!document.querySelector('#confirmModal').hidden");
await evaluate("document.querySelector('#confirmOkButton').click()");
await waitFor("document.querySelectorAll('#gradeList .grade-item').length === 2", 5000, "demo grades");
await new Promise((resolve) => setTimeout(resolve, 400));

const initial = await evaluate(`({
  title: document.querySelector('#termHeading').textContent,
  grades: document.querySelectorAll('#gradeList .grade-item').length,
  teachers: document.querySelectorAll('#teacherList .teacher-card').length,
  coverage: document.querySelector('#coverageFraction').textContent,
  demoVisible: !document.querySelector('#demoBanner').hidden
})`);
if (initial.grades !== 2 || initial.teachers !== 8 || initial.coverage.trim() !== "100 / 100 节") {
  throw new Error(`Unexpected initial demo state: ${JSON.stringify(initial)}`);
}
await screenshot("01-step1-desktop.png");

// Run the demo schedule directly from the sidebar action.
await evaluate("document.querySelector('#sidebarRunButton').click()");
await waitFor(
  "document.querySelector('#solvingOverlay').hidden && !document.querySelector('[data-step=\"5\"]').hidden",
  15000,
  "solver result",
);
const solved = await evaluate(`({
  title: document.querySelector('#resultTitle').textContent,
  classes: document.querySelector('#classSelect').options.length,
  teachers: document.querySelector('#teacherSelect').options.length,
  cards: [...document.querySelectorAll('#statsStrip .stat-card strong')].map(el => el.textContent),
  slots: document.querySelectorAll('#classTimetable td[data-slot]').length,
  lessons: document.querySelectorAll('#classTimetable td[data-slot]:not(.is-empty)').length
})`);
if (solved.classes !== 4 || solved.teachers !== 8 || solved.lessons !== 25) {
  throw new Error(`Unexpected solver result: ${JSON.stringify(solved)}`);
}
if (solved.cards[3] !== "0") {
  throw new Error(`Hard conflict card is not zero: ${JSON.stringify(solved.cards)}`);
}
await screenshot("02-result-desktop.png");

// Teacher timetable uses the subject as the large primary line and the class
// as the smaller secondary line, matching the class timetable hierarchy.
await evaluate("document.querySelector('[data-result-tab=\"teacher\"]').click()");
await waitFor("!document.querySelector('#teacherResultView').hidden");
const teacherFormat = await evaluate(`(() => {
  const cell = document.querySelector('#teacherTimetable td:not(.is-empty)');
  const subject = cell.querySelector('strong');
  const klass = cell.querySelector('small');
  return {
    subject: subject.textContent.trim(),
    klass: klass.textContent.trim(),
    title: document.querySelector('#teacherPrintTitle strong').textContent.trim(),
    subjectSize: parseFloat(getComputedStyle(subject).fontSize),
    classSize: parseFloat(getComputedStyle(klass).fontSize)
  };
})()`);
if (
  !teacherFormat.subject ||
  !teacherFormat.klass.includes("班") ||
  teacherFormat.title !== "阳光小学  张老师课表" ||
  teacherFormat.subjectSize <= teacherFormat.classSize
) {
  throw new Error(`Teacher timetable hierarchy is wrong: ${JSON.stringify(teacherFormat)}`);
}
await screenshot("02a-teacher-timetable.png");

// Whole-school timetable puts every class and every weekday horizontally in
// the reference two-row-per-class layout.
await evaluate("document.querySelector('[data-result-tab=\"school\"]').click()");
await waitFor("!document.querySelector('#schoolResultView').hidden");
const schoolFormat = await evaluate(`(() => {
  const grid = document.querySelector('#schoolTimetable .reference-grid');
  const course = grid.querySelector('tbody tr:nth-child(1) .course-cell:not(.empty-reference)');
  const teacher = grid.querySelector('tbody tr:nth-child(2) .teacher-cell:not(.empty-reference)');
  const printTitle = document.querySelector('#schoolPrintTitle');
  return {
    dayHeaders: [...grid.querySelectorAll('thead .day-header')].map(item => item.textContent.trim()),
    bandHeaders: grid.querySelectorAll('thead .band-header').length,
    periodHeaders: grid.querySelectorAll('thead .period-header').length,
    bodyRows: grid.querySelectorAll('tbody tr').length,
    courseCells: grid.querySelectorAll('tbody .course-cell').length,
    classCells: grid.querySelectorAll('tbody .class-cell').length,
    course: course?.textContent.trim(),
    teacher: teacher?.textContent.trim(),
    subjectSize: parseFloat(getComputedStyle(course).fontSize),
    teacherSize: parseFloat(getComputedStyle(teacher).fontSize),
    printMain: parseFloat(getComputedStyle(document.querySelector('#schoolTimetable')).getPropertyValue('--print-main-size')),
    printMeta: parseFloat(getComputedStyle(document.querySelector('#schoolTimetable')).getPropertyValue('--print-meta-size')),
    titleSchool: printTitle.querySelector('strong')?.textContent.trim(),
    titleSubtitle: printTitle.querySelector('span')?.textContent.trim()
  };
})()`);
if (
  schoolFormat.dayHeaders.length !== 5 ||
  schoolFormat.dayHeaders[0] !== "星期一" ||
  schoolFormat.dayHeaders[4] !== "星期五" ||
  schoolFormat.bandHeaders !== 10 ||
  schoolFormat.periodHeaders !== 35 ||
  schoolFormat.bodyRows !== 8 ||
  schoolFormat.courseCells !== 140 ||
  schoolFormat.classCells !== 4 ||
  !schoolFormat.course ||
  !schoolFormat.teacher ||
  schoolFormat.subjectSize <= schoolFormat.teacherSize ||
  !(schoolFormat.printMain > schoolFormat.printMeta && schoolFormat.printMain > 0) ||
  schoolFormat.titleSchool !== "阳光小学  全校总课表" ||
  schoolFormat.titleSubtitle !== "2027 年春季学期"
) {
  throw new Error(`Whole-school timetable is incomplete: ${JSON.stringify(schoolFormat)}`);
}
await screenshot("02a-whole-school-timetable.png");
await evaluate("document.querySelector('[data-result-tab=\"class\"]').click()");
await waitFor("!document.querySelector('#classResultView').hidden");

// Enter manual adjustment mode and find a valid swap/move through the real UI.
await evaluate("document.querySelector('#toggleAdjustButton').click()");
await waitFor("document.querySelector('#adjustBar').classList.contains('is-active')");

// Selecting one lesson must colour every other slot: green when movable or
// swappable, red when a hard rule would be broken.
const colorSource = await evaluate(`(() => {
  const cell = [...document.querySelectorAll('#classTimetable td[data-slot]:not(.is-empty):not([data-fixed="true"])')][0];
  return Number(cell.dataset.slot);
})()`);
await evaluate(`document.querySelector('#classTimetable td[data-slot="${colorSource}"]').click()`);
await waitFor("document.querySelector('#classTimetable td.is-selected-source')");
const eligibilityColors = await evaluate(`({
  total: document.querySelectorAll('#classTimetable td[data-slot]').length,
  green: document.querySelectorAll('#classTimetable td.is-adjustable-target').length,
  red: document.querySelectorAll('#classTimetable td.is-unadjustable-target').length,
  text: document.querySelector('#adjustBarText').textContent
})`);
if (
  eligibilityColors.green < 1 ||
  eligibilityColors.red < 1 ||
  eligibilityColors.green + eligibilityColors.red !== eligibilityColors.total - 1 ||
  !eligibilityColors.text.includes("绿色格") ||
  !eligibilityColors.text.includes("红色格")
) {
  throw new Error(`Adjustment eligibility colours are wrong: ${JSON.stringify(eligibilityColors)}`);
}
await screenshot("02b-adjustment-eligibility.png");
const greenTarget = await evaluate(
  "Number(document.querySelector('#classTimetable td.is-adjustable-target').dataset.slot)",
);
await evaluate(`document.querySelector('#classTimetable td[data-slot="${greenTarget}"]').click()`);
await waitFor("!document.querySelector('#confirmModal').hidden");
await evaluate("document.querySelector('#confirmCancelButton').click()");
await waitFor("document.querySelector('#confirmModal').hidden");
const colorsAfterCancel = await evaluate(`({
  selected: document.querySelectorAll('#classTimetable td.is-selected-source').length,
  green: document.querySelectorAll('#classTimetable td.is-adjustable-target').length,
  red: document.querySelectorAll('#classTimetable td.is-unadjustable-target').length
})`);
if (!colorsAfterCancel.selected || !colorsAfterCancel.green || !colorsAfterCancel.red) {
  throw new Error(`Eligibility colours were lost after cancelling: ${JSON.stringify(colorsAfterCancel)}`);
}
await evaluate(`document.querySelector('#classTimetable td[data-slot="${colorSource}"]').click()`);
await waitFor("document.querySelectorAll('#classTimetable td.is-adjustable-target, #classTimetable td.is-unadjustable-target').length === 0");

const candidatePairs = await evaluate(`(() => {
  const cells = [...document.querySelectorAll('#classTimetable td[data-slot]')];
  const occupied = cells.filter(cell => !cell.classList.contains('is-empty')).map(cell => Number(cell.dataset.slot));
  const all = cells.map(cell => Number(cell.dataset.slot));
  return { occupied, all };
})()`);

let adjusted = false;
outer: for (const sourceSlot of candidatePairs.occupied.slice(0, 8)) {
  for (const targetSlot of candidatePairs.all) {
    if (sourceSlot === targetSlot) continue;
    await evaluate(`document.querySelector('#classTimetable td[data-slot="${sourceSlot}"]').click()`);
    await waitFor("document.querySelector('#classTimetable td.is-selected-source')", 1500);
    await evaluate(`document.querySelector('#classTimetable td[data-slot="${targetSlot}"]').click()`);
    await waitFor("!document.querySelector('#confirmModal').hidden", 1500);
    const info = await evaluate(`({
      title: document.querySelector('#confirmTitle').textContent,
      okText: document.querySelector('#confirmOkButton').textContent
    })`);
    if (info.title === "确认这次手动调课") {
      await evaluate("document.querySelector('#confirmOkButton').click()");
      await waitFor(
        "document.querySelector('#resultSubtitle').textContent.includes('手动调课')",
        4000,
        "manual adjustment applied",
      );
      adjusted = true;
      break outer;
    }
    // The attempted swap violates a hard rule (for example a blocked period);
    // close the warning and try another target.
    await evaluate("document.querySelector('#confirmOkButton').click()");
    await waitFor("document.querySelector('#confirmModal').hidden", 1500);
  }
}
if (!adjusted) throw new Error("Could not find any valid manual adjustment");

const afterAdjust = await evaluate(`({
  undoDisabled: document.querySelector('#undoAdjustButton').disabled,
  resetDisabled: document.querySelector('#resetAdjustButton').disabled,
  subtitle: document.querySelector('#resultSubtitle').textContent
})`);
if (afterAdjust.undoDisabled || afterAdjust.resetDisabled) {
  throw new Error(`Undo/reset were not enabled: ${JSON.stringify(afterAdjust)}`);
}
await screenshot("03-manual-adjustment.png");

await evaluate("document.querySelector('#undoAdjustButton').click()");
await waitFor("document.querySelector('#redoAdjustButton').disabled === false");
await evaluate("document.querySelector('#redoAdjustButton').click()");
await waitFor("document.querySelector('#undoAdjustButton').disabled === false");
await evaluate("document.querySelector('#resetAdjustButton').click()");
await waitFor("document.querySelector('#confirmTitle').textContent === '恢复自动排课结果？'");
await evaluate("document.querySelector('#confirmOkButton').click()");
await waitFor("document.querySelector('#undoAdjustButton').disabled === true");

// Teacher view and report tab should render populated content.
await evaluate("document.querySelector('[data-result-tab=\"teacher\"]').click()");
const teacherCells = await evaluate(
  "document.querySelectorAll('#teacherTimetable .timetable-grid td:not(.is-empty)').length",
);
if (teacherCells < 1) throw new Error("Teacher timetable is empty");
await evaluate("document.querySelector('[data-result-tab=\"report\"]').click()");
const reportCards = await evaluate("document.querySelectorAll('#reportContent .report-card').length");
if (reportCards !== 4) throw new Error(`Unexpected report card count: ${reportCards}`);
await screenshot("04-report.png");
await evaluate("document.querySelector('[data-result-tab=\"class\"]').click()");

// Export through the actual button and verify a non-empty .xlsx arrives.
for (const name of fs.readdirSync(DOWNLOAD_DIR)) {
  fs.rmSync(path.join(DOWNLOAD_DIR, name), { force: true });
}
await evaluate("document.querySelector('#downloadExcelButton').click()");
const downloadStart = Date.now();
let downloaded = null;
while (Date.now() - downloadStart < 8000) {
  const files = fs
    .readdirSync(DOWNLOAD_DIR)
    .filter((name) => name.endsWith(".xlsx") && !name.endsWith(".crdownload"));
  if (files.length) {
    downloaded = files[0];
    break;
  }
  await new Promise((resolve) => setTimeout(resolve, 150));
}
if (!downloaded) throw new Error("Excel file was not downloaded");
const downloadSize = fs.statSync(path.join(DOWNLOAD_DIR, downloaded)).size;
if (downloadSize < 3000) throw new Error(`Downloaded Excel is too small: ${downloadSize}`);

// Basic mobile layout check: no page-level horizontal overflow.
await send("Emulation.setDeviceMetricsOverride", {
  width: 390,
  height: 844,
  deviceScaleFactor: 1,
  mobile: true,
});
await new Promise((resolve) => setTimeout(resolve, 250));
const mobile = await evaluate(`({
  viewport: window.innerWidth,
  scrollWidth: document.documentElement.scrollWidth
})`);
if (mobile.scrollWidth > mobile.viewport + 2) {
  throw new Error(`Mobile page overflows horizontally: ${JSON.stringify(mobile)}`);
}
await screenshot("05-mobile-result.png");

if (errors.length) {
  throw new Error(`Browser reported errors:\n${errors.join("\n")}`);
}

console.log(
  JSON.stringify(
    {
      ok: true,
      initial,
      solved,
      adjusted: afterAdjust,
      teacherCells,
      reportCards,
      downloaded,
      downloadSize,
      mobile,
      screenshots: SHOT_DIR,
    },
    null,
    2,
  ),
);
ws.close();
await fetch(`${DEBUG_URL}/json/close/${target.id}`);

