// End-to-end check of the demo pages, blank reset, matrix editing, teacher
// modal, coverage updates, and a schedule built entirely through the UI.

import fs from "node:fs";
import path from "node:path";

const APP_URL = process.env.APP_URL || "http://127.0.0.1:8765";
const DEBUG_URL = process.env.CHROME_DEBUG_URL || "http://127.0.0.1:9222";
const SHOT_DIR = process.env.SCREENSHOT_DIR || "/tmp/kebiaojiang-shots";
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
    errors.push(message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text);
  } else if (
    message.method === "Runtime.consoleAPICalled" &&
    message.params.type === "error"
  ) {
    errors.push(message.params.args.map((item) => item.value || item.description).join(" "));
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
    throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text);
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
  const response = await send("Page.captureScreenshot", {
    format: "png",
    fromSurface: true,
    captureBeyondViewport: false,
  });
  fs.writeFileSync(path.join(SHOT_DIR, filename), Buffer.from(response.data, "base64"));
}

await send("Page.enable");
await send("Runtime.enable");
await send("Emulation.setDeviceMetricsOverride", {
  width: 1440,
  height: 1000,
  deviceScaleFactor: 1,
  mobile: false,
});
await waitFor("document.readyState === 'complete'", 10000, "page load");

// If a prior smoke test left localStorage populated, explicitly reload the demo.
if ((await evaluate("document.querySelectorAll('#gradeList .grade-item').length")) !== 2) {
  await evaluate("document.querySelector('#demoButton').click()");
  await waitFor("!document.querySelector('#confirmModal').hidden");
  await evaluate("document.querySelector('#confirmOkButton').click()");
  await waitFor("document.querySelectorAll('#gradeList .grade-item').length === 2");
}
await new Promise((resolve) => setTimeout(resolve, 400));

await evaluate("document.querySelector('#stepNav [data-step=\"2\"]').click()");
await waitFor("!document.querySelector('[data-step=\"2\"]').hidden");
await new Promise((resolve) => setTimeout(resolve, 350));
await screenshot("06-step2-courses.png");

await evaluate("document.querySelector('#stepNav [data-step=\"3\"]').click()");
await waitFor("!document.querySelector('[data-step=\"3\"]').hidden");
await new Promise((resolve) => setTimeout(resolve, 350));
await screenshot("07-step3-teachers.png");
await evaluate("document.querySelector('[data-edit-teacher]').click()");
await waitFor("!document.querySelector('#teacherModal').hidden");
await new Promise((resolve) => setTimeout(resolve, 250));
await screenshot("08-teacher-modal.png");
await evaluate("document.querySelector('#teacherModalClose').click()");
await waitFor("document.querySelector('#teacherModal').hidden");

await evaluate("document.querySelector('#stepNav [data-step=\"4\"]').click()");
await waitFor("!document.querySelector('[data-step=\"4\"]').hidden");
await new Promise((resolve) => setTimeout(resolve, 350));
await screenshot("09-step4-rules.png");

// Reset to a blank starter and build a tiny school entirely through controls.
await evaluate("document.querySelector('#resetButton').click()");
await waitFor("!document.querySelector('#confirmModal').hidden");
await evaluate("document.querySelector('#confirmOkButton').click()");
await waitFor(
  "document.querySelector('#schoolNameInput').value === '' && document.querySelectorAll('#gradeList .grade-item').length === 1 && document.querySelectorAll('#teacherList .teacher-card').length === 0",
  5000,
  "blank reset",
);
await evaluate("document.querySelector('#stepNav [data-step=\"2\"]').click()");
await waitFor("!document.querySelector('[data-step=\"2\"]').hidden");

for (const [name, value] of [["语文", "3"], ["数学", "2"]]) {
  await evaluate(`(() => {
    const row = [...document.querySelectorAll('#courseMatrixBody tr')].find(
      tr => tr.querySelector('[data-subject-name]')?.value === ${JSON.stringify(name)}
    );
    const input = row.querySelector('.matrix-input');
    input.value = ${JSON.stringify(value)};
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
}
const totals = await evaluate(`({
  values: [...document.querySelectorAll('#courseMatrixBody tr')]
    .map(tr => [tr.querySelector('[data-subject-name]')?.value, tr.querySelector('.matrix-input')?.value])
    .filter(([, value]) => Number(value) > 0),
  gradeTotal: document.querySelector('[data-grade-total]').textContent
})`);
if (totals.gradeTotal !== "5") throw new Error(`Matrix total did not update: ${JSON.stringify(totals)}`);

await evaluate("document.querySelector('#stepNav [data-step=\"3\"]').click()");
await waitFor("!document.querySelector('[data-step=\"3\"]').hidden");

async function addTeacher(name, subjectName, blockSlot = false) {
  await evaluate("document.querySelector('#addTeacherButton').click()");
  await waitFor("!document.querySelector('#teacherModal').hidden");
  const visibleCourses = await evaluate(
    "[...document.querySelectorAll('#teacherCoursePicker .course-pick-main strong')].map(el => el.textContent)",
  );
  const expectedVisible = subjectName === "语文" ? ["语文", "数学"] : ["数学"];
  if (JSON.stringify(visibleCourses) !== JSON.stringify(expectedVisible)) {
    throw new Error(
      `Picker should only show globally unassigned courses: ${JSON.stringify(visibleCourses)}`,
    );
  }
  await evaluate(`(() => {
    document.querySelector('#teacherNameInput').value = ${JSON.stringify(name)};
    const card = [...document.querySelectorAll('.course-pick-card')].find(
      item => item.querySelector('strong')?.textContent.trim() === ${JSON.stringify(subjectName)}
    );
    if (!card) throw new Error('Course picker item missing');
    const allButton = card.querySelector('[data-add-draft-course-all]');
    (allButton || card.querySelector('[data-add-draft-course]')).click();
  })()`);
  const expectedLoad = subjectName === "语文" ? "6" : "4";
  await waitFor(
    `document.querySelector('#teacherDraftLoad').textContent === '${expectedLoad}'`,
    2000,
    "teacher weekly load",
  );
  await evaluate(`(() => {
    if (${blockSlot}) {
      document.querySelector('.unavailable-cell[data-unavailable="0-0"]').click();
    }
    document.querySelector('#teacherForm button[type="submit"]').click();
  })()`);
  await waitFor("document.querySelector('#teacherModal').hidden", 3000);
}

await addTeacher("张老师", "语文", true);
await waitFor("document.querySelectorAll('#teacherList .teacher-card').length === 1");
await addTeacher("李老师", "数学");
await waitFor("document.querySelectorAll('#teacherList .teacher-card').length === 2");
await waitFor("document.querySelector('#coverageFraction').textContent.trim() === '10 / 10 节'");
await screenshot("10-filled-form.png");

await evaluate("document.querySelector('#sidebarRunButton').click()");
await waitFor(
  "document.querySelector('#solvingOverlay').hidden && !document.querySelector('[data-step=\"5\"]').hidden",
  15000,
  "blank-form schedule",
);
const solved = await evaluate(`({
  classes: document.querySelector('#classSelect').options.length,
  lessons: document.querySelectorAll('#classTimetable td[data-slot]:not(.is-empty)').length,
  conflict: document.querySelectorAll('#statsStrip .stat-card strong')[3].textContent,
  title: document.querySelector('#resultTitle').textContent
})`);
if (solved.classes !== 2 || solved.lessons !== 5 || solved.conflict !== "0") {
  throw new Error(`Unexpected blank-form result: ${JSON.stringify(solved)}`);
}
if (errors.length) throw new Error(`Browser errors:\n${errors.join("\n")}`);

console.log(JSON.stringify({ ok: true, totals, solved, shots: SHOT_DIR }, null, 2));
ws.close();
await fetch(`${DEBUG_URL}/json/close/${target.id}`);

