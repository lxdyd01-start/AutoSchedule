// End-to-end browser check for the period stepper, hierarchical teacher
// assignment picker, advanced rule builders, fixed cells, and full solve.

import fs from "node:fs";
import path from "node:path";

const APP_URL = process.env.APP_URL || "http://127.0.0.1:8765";
const DEBUG_URL = process.env.CHROME_DEBUG_URL || "http://127.0.0.1:9222";
const SHOT_DIR = process.env.SCREENSHOT_DIR || "/tmp/kebiaojiang-shots-rules";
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
  } else if (
    message.method === "Runtime.consoleAPICalled" &&
    message.params.type === "error"
  ) {
    errors.push(
      message.params.args.map((item) => item.value || item.description).join(" "),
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
async function waitFor(expression, timeoutMs = 12000, label = expression) {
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
  fs.writeFileSync(
    path.join(SHOT_DIR, filename),
    Buffer.from(response.data, "base64"),
  );
}
async function setField(ruleKind, field, value) {
  await evaluate(`(() => {
    const row = document.querySelector('[data-rule-kind="${ruleKind}"]');
    const control = row.querySelector('[data-rule-field="${field}"]');
    control.value = ${JSON.stringify(value)};
    control.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await new Promise((resolve) => setTimeout(resolve, 100));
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

// Always start from the deterministic example school.
await evaluate("document.querySelector('#demoButton').click()");
await waitFor("!document.querySelector('#confirmModal').hidden");
await evaluate("document.querySelector('#confirmOkButton').click()");
await waitFor("document.querySelectorAll('#gradeList .grade-item').length === 2");
await new Promise((resolve) => setTimeout(resolve, 350));

// 1. The numeric period display must follow the stepper immediately.
await evaluate("document.querySelector('#periodsPlus').click()");
await waitFor("document.querySelector('#periodsValue').textContent === '8'");
const periodPreview = await evaluate(
  "document.querySelectorAll('#weekPreview .preview-slot').length",
);
if (periodPreview !== 40) throw new Error(`Preview did not update to 8 periods: ${periodPreview}`);
await evaluate("document.querySelector('#periodsMinus').click()");
await waitFor("document.querySelector('#periodsValue').textContent === '7'");

// 2. Teacher picker is grouped by grade/class/course, hides assigned courses,
//    and shows live total weekly periods.
await evaluate("document.querySelector('#stepNav [data-step=\"3\"]').click()");
await waitFor("!document.querySelector('[data-step=\"3\"]').hidden");
await evaluate("document.querySelector('[data-edit-teacher]').click()");
await waitFor("!document.querySelector('#teacherModal').hidden");
const pickerInitial = await evaluate(`({
  gradeTabs: [...document.querySelectorAll('#teacherGradeTabs .picker-tab')].map(el => el.textContent),
  classTabs: [...document.querySelectorAll('#teacherClassTabs .picker-tab')].map(el => el.textContent),
  courses: [...document.querySelectorAll('#teacherCoursePicker .course-pick-main strong')].map(el => el.textContent),
  pickerText: document.querySelector('#teacherCoursePicker').innerText,
  assigned: document.querySelector('#assignedCourseList').innerText,
  load: document.querySelector('#teacherDraftLoad').textContent
})`);
if (
  pickerInitial.gradeTabs.join(",") !== "一年级,二年级" ||
  pickerInitial.classTabs.join(",") !== "1班,2班" ||
  pickerInitial.courses.length !== 0 ||
  !pickerInitial.pickerText.includes("已经有任课教师") ||
  !pickerInitial.assigned.includes("语文") ||
  pickerInitial.load !== "10"
) {
  throw new Error(`Unexpected teacher picker: ${JSON.stringify(pickerInitial)}`);
}
await screenshot("20-teacher-picker.png");
await evaluate("document.querySelector('#teacherModalCancel').click()");
await waitFor("document.querySelector('#teacherModal').hidden");

// 3. Build a representative set of advanced rules through the real controls.
await evaluate("document.querySelector('#stepNav [data-step=\"4\"]').click()");
await waitFor("!document.querySelector('[data-step=\"4\"]').hidden");

// All subjects start at one per day. 连堂 requires two Chinese lessons on the
// same day, so raise only Chinese to two before adding the consecutive rule.
await evaluate(`(() => {
  const row = [...document.querySelectorAll('.rule-row')].find(
    item => item.querySelector('.rule-subject strong')?.textContent.trim() === '语文'
  );
  const select = row.querySelector('[data-max-day]');
  select.value = '2';
  select.dispatchEvent(new Event('change', { bubbles: true }));
})()`);

// A fixed art lesson for one class on Friday's last period.
await evaluate("document.querySelector('#addSlotRule').click()");
await waitFor("document.querySelector('[data-rule-kind=\"slot\"]')");
await evaluate(`(() => {
  const select = document.querySelector('[data-rule-kind="slot"] [data-rule-field="subjectId"]');
  const option = [...select.options].find(item => item.textContent === '美术');
  select.value = option.value;
  select.dispatchEvent(new Event('change', { bubbles: true }));
})()`);
await waitFor("Boolean(document.querySelector('[data-rule-kind=\"slot\"]'))");

await evaluate("document.querySelector('#addConsecutiveRule').click()");
await waitFor("document.querySelectorAll('[data-rule-kind=\"consecutive\"]').length === 1");
await evaluate("document.querySelector('#addParallelDayRule').click()");
await waitFor("document.querySelectorAll('[data-rule-kind=\"parallelDays\"]').length === 1");
await evaluate("document.querySelector('#addTeacherMutexRule').click()");
await waitFor("document.querySelectorAll('[data-rule-kind=\"teacherMutex\"]').length === 1");
await evaluate("document.querySelector('#addSubjectMutexRule').click()");
await waitFor("document.querySelectorAll('[data-rule-kind=\"subjectMutex\"]').length === 1");
await evaluate("document.querySelector('#addAdjacentRule').click()");
await waitFor("document.querySelectorAll('[data-rule-kind=\"forbiddenAdjacency\"]').length === 1");

// Limit teacher 孙 on Friday to at most one lesson in total.
await evaluate("document.querySelector('#addTimeLimitRule').click()");
await waitFor("document.querySelector('[data-rule-kind=\"timeLimit\"]')");
await setField("timeLimit", "scope", "teacher");
await evaluate(`(() => {
  const select = document.querySelector('[data-rule-kind="timeLimit"] [data-rule-field="targetId"]');
  const option = [...select.options].find(item => item.textContent === '孙老师');
  select.value = option.value;
  select.dispatchEvent(new Event('change', { bubbles: true }));
})()`);
await setField("timeLimit", "dayMode", "specific");
await setField("timeLimit", "dayIndex", "4");
await waitFor("document.querySelector('[data-rule-kind=\"timeLimit\"] [data-rule-field=\"scope\"]')?.value === 'teacher'");

const ruleCounts = await evaluate(`({
  slot: document.querySelectorAll('[data-rule-kind="slot"]').length,
  consecutive: document.querySelectorAll('[data-rule-kind="consecutive"]').length,
  parallel: document.querySelectorAll('[data-rule-kind="parallelDays"]').length,
  teacherMutex: document.querySelectorAll('[data-rule-kind="teacherMutex"]').length,
  subjectMutex: document.querySelectorAll('[data-rule-kind="subjectMutex"]').length,
  adjacency: document.querySelectorAll('[data-rule-kind="forbiddenAdjacency"]').length,
  timeLimit: document.querySelectorAll('[data-rule-kind="timeLimit"]').length,
  fixedSubject: document.querySelector('[data-rule-kind="slot"] [data-rule-field="subjectId"]')?.selectedOptions[0]?.textContent
})`);
if (
  ruleCounts.slot !== 1 ||
  ruleCounts.consecutive !== 1 ||
  ruleCounts.parallel !== 1 ||
  ruleCounts.teacherMutex !== 1 ||
  ruleCounts.subjectMutex !== 1 ||
  ruleCounts.adjacency !== 1 ||
  ruleCounts.timeLimit !== 1 ||
  ruleCounts.fixedSubject !== "美术"
) {
  throw new Error(`Advanced rule builders failed: ${JSON.stringify(ruleCounts)}`);
}
await new Promise((resolve) => setTimeout(resolve, 300));
await evaluate("document.querySelector('.advanced-rules-head').scrollIntoView({ block: 'start' })");
await new Promise((resolve) => setTimeout(resolve, 150));
await screenshot("21-advanced-rules.png");

// 4. Solve with all configured hard and soft rules.
await evaluate("document.querySelector('#sidebarRunButton').click()");
await waitFor(
  "(document.querySelector('#solvingOverlay').hidden && !document.querySelector('[data-step=\"5\"]').hidden) || !document.querySelector('#confirmModal').hidden",
  20000,
  "rule-aware schedule or diagnostic",
);
if (!(await evaluate("document.querySelector('[data-step=\"5\"]').hidden === false"))) {
  const diagnostic = await evaluate("document.querySelector('#confirmText').innerText");
  throw new Error(`Solver rejected configured rules: ${diagnostic}`);
}
await waitFor("document.querySelectorAll('#classTimetable td[data-slot]').length > 0");
const resultState = await evaluate(`({
  conflict: document.querySelectorAll('#statsStrip .stat-card strong')[3].textContent,
  fixedCell: document.querySelector('#classTimetable td[data-slot="34"]')?.innerText,
  hasBadge: Boolean(document.querySelector('#classTimetable td[data-slot="34"] .fixed-badge')),
  slots: [...document.querySelectorAll('#classTimetable td[data-slot]')].map(el => el.dataset.slot)
})`);
if (resultState.conflict !== "0" || !resultState.hasBadge || !resultState.fixedCell.includes("美术")) {
  throw new Error(`Fixed lesson was not preserved: ${JSON.stringify(resultState)}`);
}
await screenshot("22-rules-result.png");

// Fixed lessons cannot be moved by manual adjustment.
await evaluate("document.querySelector('#toggleAdjustButton').click()");
await waitFor("document.querySelector('#adjustBar').classList.contains('is-active')");
await evaluate("document.querySelector('#classTimetable td[data-slot=\"34\"]').click()");
await evaluate("document.querySelector('#classTimetable td[data-slot=\"0\"]').click()");
await waitFor("!document.querySelector('#confirmModal').hidden");
const fixedDiagnostic = await evaluate("document.querySelector('#confirmText').innerText");
if (!fixedDiagnostic.includes("已被") || !fixedDiagnostic.includes("锁定")) {
  throw new Error(`Fixed lesson adjustment was not blocked: ${fixedDiagnostic}`);
}
await evaluate("document.querySelector('#confirmOkButton').click()");
await waitFor("document.querySelector('#confirmModal').hidden");

// The report must include the advanced-rule audit card.
await evaluate("document.querySelector('[data-result-tab=\"report\"]').click()");
const reportText = await evaluate("document.querySelector('#reportContent').innerText");
if (!reportText.includes("进阶规则核对")) {
  throw new Error("Advanced rule audit missing from quality report");
}
await screenshot("23-rules-report.png");

if (errors.length) throw new Error(`Browser errors:\n${errors.join("\n")}`);
console.log(
  JSON.stringify(
    {
      ok: true,
      periodPreview,
      pickerInitial,
      ruleCounts,
      resultState,
      reportHasAdvancedAudit: reportText.includes("进阶规则核对"),
      screenshots: SHOT_DIR,
    },
    null,
    2,
  ),
);
ws.close();
await fetch(`${DEBUG_URL}/json/close/${target.id}`);

