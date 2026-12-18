// Verify that coverage and teacher cards refresh immediately after assignment
// edits and remain correct after navigating away and back.

import fs from "node:fs";
import path from "node:path";

const APP_URL = process.env.APP_URL || "http://127.0.0.1:8765";
const DEBUG_URL = process.env.CHROME_DEBUG_URL || "http://127.0.0.1:9222";
const SHOT_DIR = process.env.SCREENSHOT_DIR || "/tmp/kebiaojiang-shots-realtime";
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
async function waitFor(expression, timeoutMs = 8000, label = expression) {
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
await evaluate("document.querySelector('#demoButton').click()");
await waitFor("!document.querySelector('#confirmModal').hidden");
await evaluate("document.querySelector('#confirmOkButton').click()");
await waitFor("document.querySelector('#coverageFraction').textContent.trim() === '100 / 100 节'");

await evaluate("document.querySelector('#stepNav [data-step=\"3\"]').click()");
await waitFor("!document.querySelector('[data-step=\"3\"]').hidden");

// Remove Chinese from 张老师's first class and confirm immediate recalculation.
await evaluate("document.querySelector('[data-edit-teacher]').click()");
await waitFor("!document.querySelector('#teacherModal').hidden");
await evaluate(`(() => {
  const group = [...document.querySelectorAll('.assigned-group')].find(
    item => item.querySelector('strong')?.textContent === '一年级1班'
  );
  group.querySelector('.assigned-chip button').click();
})()`);
await waitFor("document.querySelector('#teacherDraftLoad').textContent === '5'");
await evaluate("document.querySelector('#teacherForm button[type=\"submit\"]').click()");
await waitFor("document.querySelector('#teacherModal').hidden");
await waitFor("document.querySelector('#coverageFraction').textContent.trim() === '95 / 100 节'");
const afterRemove = await evaluate(`({
  fraction: document.querySelector('#coverageFraction').textContent.trim(),
  title: document.querySelector('#coverageTitle').textContent.trim(),
  detail: document.querySelector('#coverageDetail').innerText,
  load: [...document.querySelectorAll('.teacher-card')][0].innerText
})`);
if (!afterRemove.title.includes("1 项未分配") || !afterRemove.detail.includes("一年级 · 语文 5 节/周") || !afterRemove.detail.includes("1个班未配")) {
  throw new Error(`Coverage did not update after removal: ${JSON.stringify(afterRemove)}`);
}
await screenshot("30-coverage-one-missing.png");

// A new teacher for grade 1 must see only the genuinely unassigned Chinese
// lesson for class 1 (all other courses/classes already have a teacher).
await evaluate("document.querySelector('#addTeacherButton').click()");
await waitFor("!document.querySelector('#teacherModal').hidden");
const available = await evaluate(
  "[...document.querySelectorAll('#teacherCoursePicker .course-pick-main strong')].map(el => el.textContent)",
);
if (JSON.stringify(available) !== JSON.stringify(["语文"])) {
  throw new Error(`Expected only unassigned Chinese, got ${JSON.stringify(available)}`);
}
await evaluate(`(() => {
  document.querySelector('#teacherNameInput').value = '补位老师';
  document.querySelector('.course-pick-main').click();
})()`);
await waitFor("document.querySelector('#teacherDraftLoad').textContent === '5'");
// Closing with the X must save pending changes and refresh the page behind it.
await evaluate("document.querySelector('#teacherModalClose').click()");
await waitFor("document.querySelector('#teacherModal').hidden");
await waitFor("document.querySelector('#coverageFraction').textContent.trim() === '100 / 100 节'");
const afterSave = await evaluate(`({
  fraction: document.querySelector('#coverageFraction').textContent.trim(),
  title: document.querySelector('#coverageTitle').textContent.trim(),
  cards: document.querySelectorAll('.teacher-card').length,
  addedCard: [...document.querySelectorAll('.teacher-card')].some(card => card.innerText.includes('补位老师') && card.innerText.includes('本周总课时 5 节'))
})`);
if (!afterSave.title.includes("全部班级课程都已分配教师") || !afterSave.addedCard) {
  throw new Error(`Coverage did not update immediately after save: ${JSON.stringify(afterSave)}`);
}
await screenshot("31-coverage-complete.png");

// Navigate away and return; coverage must still be freshly recomputed.
await evaluate("document.querySelector('#stepNav [data-step=\"1\"]').click()");
await waitFor("!document.querySelector('[data-step=\"1\"]').hidden");
await evaluate("document.querySelector('#stepNav [data-step=\"3\"]').click()");
await waitFor("!document.querySelector('[data-step=\"3\"]').hidden");
const afterReturn = await evaluate(`({
  fraction: document.querySelector('#coverageFraction').textContent.trim(),
  title: document.querySelector('#coverageTitle').textContent.trim(),
  side: document.querySelector('#sideCoverage').textContent.trim()
})`);
if (
  afterReturn.fraction !== "100 / 100 节" ||
  !afterReturn.title.includes("全部班级课程都已分配教师") ||
  afterReturn.side !== "100/100"
) {
  throw new Error(`Coverage became stale after navigation: ${JSON.stringify(afterReturn)}`);
}

// Recreate the 44-required-course scenario: add a course to both grades and
// return to step 3. The four new class lessons must be reported immediately.
await evaluate("document.querySelector('#stepNav [data-step=\"2\"]').click()");
await waitFor("!document.querySelector('[data-step=\"2\"]').hidden");
await evaluate("document.querySelector('#addSubjectButton').click()");
const newSubjectId = await evaluate(`(() => {
  const inputs = [...document.querySelectorAll('#courseMatrixBody [data-hours-subject]')];
  const subjectId = inputs[inputs.length - 1].dataset.hoursSubject;
  const rowInputs = inputs.filter(input => input.dataset.hoursSubject === subjectId);
  for (const input of rowInputs) {
    input.value = '1';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }
  return subjectId;
})()`);
if (!newSubjectId) throw new Error("New subject was not created");
await evaluate("document.querySelector('#stepNav [data-step=\"3\"]').click()");
await waitFor("!document.querySelector('[data-step=\"3\"]').hidden");
await waitFor("document.querySelector('#coverageFraction').textContent.trim() === '100 / 104 节'");
const fourMissing = await evaluate(`({
  fraction: document.querySelector('#coverageFraction').textContent.trim(),
  title: document.querySelector('#coverageTitle').textContent.trim()
})`);
if (!fourMissing.title.includes("4 项未分配")) {
  throw new Error(`Four missing lessons were not recalculated: ${JSON.stringify(fourMissing)}`);
}
await screenshot("32-coverage-four-missing.png");

// Fill all four lessons for the new course. Switching between grade tabs must
// show only that grade's still-unassigned lessons.
await evaluate("document.querySelector('#addTeacherButton').click()");
await waitFor("!document.querySelector('#teacherModal').hidden");
const newCourseNames = await evaluate(
  "[...document.querySelectorAll('#teacherCoursePicker .course-pick-main strong')].map(el => el.textContent)",
);
if (JSON.stringify(newCourseNames) !== JSON.stringify(["新课程"])) {
  throw new Error(`Expected only the new unassigned course: ${JSON.stringify(newCourseNames)}`);
}
await evaluate(`(() => {
  document.querySelector('#teacherNameInput').value = '新课程老师';
  document.querySelector('.course-pick-all').click();
})()`);

// The grade id is generated; pick grade 2 through the visible tab text.
await evaluate(`(() => {
  const grade2 = [...document.querySelectorAll('#teacherGradeTabs .picker-tab')].find(
    tab => tab.textContent.trim() === '二年级'
  );
  grade2.click();
  document.querySelector('.course-pick-all').click();
})()`);
await waitFor("document.querySelector('#teacherDraftLoad').textContent === '4'");
await evaluate("document.querySelector('#teacherModalClose').click()");
await waitFor("document.querySelector('#teacherModal').hidden");
await waitFor("document.querySelector('#coverageFraction').textContent.trim() === '104 / 104 节'");
const fortyFour = await evaluate(`({
  fraction: document.querySelector('#coverageFraction').textContent.trim(),
  title: document.querySelector('#coverageTitle').textContent.trim()
})`);
if (!fortyFour.title.includes("全部班级课程都已分配教师")) {
  throw new Error(`44-lesson coverage did not refresh: ${JSON.stringify(fortyFour)}`);
}
await evaluate("document.querySelector('#stepNav [data-step=\"1\"]').click()");
await waitFor("document.querySelector('#stepNav [data-step=\"3\"]')");
await evaluate("document.querySelector('#stepNav [data-step=\"3\"]').click()");
await waitFor("document.querySelector('#coverageFraction').textContent.trim() === '104 / 104 节'");

if (errors.length) throw new Error(`Browser errors:\n${errors.join("\n")}`);
console.log(
  JSON.stringify(
    {
      ok: true,
      afterRemove,
      afterSave,
      afterReturn,
      fourMissing,
      fortyFour,
    },
    null,
    2,
  ),
);
ws.close();
await fetch(`${DEBUG_URL}/json/close/${target.id}`);

