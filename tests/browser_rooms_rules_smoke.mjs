// Verify public-room capacity configuration, moved weekday rules, and
// same-column copy/paste behavior on the rules page.

import fs from "node:fs";
import path from "node:path";

const APP_URL = process.env.APP_URL || "http://127.0.0.1:8765";
const DEBUG_URL = process.env.CHROME_DEBUG_URL || "http://127.0.0.1:9222";
const SHOT_DIR = process.env.SCREENSHOT_DIR || "/tmp/kebiaojiang-shots-rooms";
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
await evaluate("document.querySelector('#demoButton').click()");
await waitFor("!document.querySelector('#confirmModal').hidden");
await evaluate("document.querySelector('#confirmOkButton').click()");
await waitFor("document.querySelectorAll('#gradeList .grade-item').length === 2");
await evaluate("document.querySelector('#stepNav [data-step=\"4\"]').click()");
await waitFor("!document.querySelector('[data-step=\"4\"]').hidden");

// The old weekday column is gone from subject rows.
if ((await evaluate("document.querySelectorAll('#constraintList [data-cycle-day]').length")) !== 0) {
  throw new Error("Old weekday column is still present");
}
const maxDaySetup = await evaluate(`({
  copyButtons: document.querySelectorAll('[data-copy-category="maxDay"]').length,
  labels: [...document.querySelectorAll('.rule-row .rule-control-head label')].map(el => el.textContent).filter(text => text.includes('同一天')),
  values: [...document.querySelectorAll('[data-max-day]')].map(el => el.value)
})`);
if (
  maxDaySetup.copyButtons !== 0 ||
  !maxDaySetup.labels.every((text) => text === "同一天一个班最多") ||
  !maxDaySetup.values.every((value) => value === "1")
) {
  throw new Error(`Max-per-day defaults are wrong: ${JSON.stringify(maxDaySetup)}`);
}

async function addRoom(name) {
  await evaluate("document.querySelector('#addRoomButton').click()");
  await waitFor(`document.querySelectorAll('#roomManagerList .room-manager-row').length > 0`);
  await evaluate(`(() => {
    const inputs = [...document.querySelectorAll('#roomManagerList [data-room-name]')];
    const input = inputs[inputs.length - 1];
    input.value = ${JSON.stringify(name)};
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await waitFor(
    `[...document.querySelectorAll('#roomManagerList [data-room-name]')].some(input => input.value === ${JSON.stringify(name)})`,
  );
}
await addRoom("计算机室1");
await addRoom("计算机室2");

// Select both rooms for 体育. The capacities add to 2 simultaneous classes.
const roomIds = await evaluate(
  "[...document.querySelectorAll('#roomManagerList .room-manager-row')].map(row => row.dataset.roomId)",
);
for (const roomId of roomIds) {
  await evaluate(`(() => {
    const row = [...document.querySelectorAll('.rule-row')].find(
      item => item.querySelector('.rule-subject strong')?.textContent.trim() === '体育'
    );
    row.querySelector('[data-toggle-subject-room="${roomId}"]').click();
  })()`);
}
const peRooms = await evaluate(`(() => {
  const row = [...document.querySelectorAll('.rule-row')].find(
    item => item.querySelector('.rule-subject strong')?.textContent.trim() === '体育'
  );
  return {
    selected: row.querySelectorAll('.room-pick-chip.is-selected').length,
    note: row.querySelector('.room-capacity-note')?.textContent || ''
  };
})()`);
if (peRooms.selected !== 2 || !peRooms.note.includes("2 个班")) {
  throw new Error(`Room capacity did not add up: ${JSON.stringify(peRooms)}`);
}

// Copy the room column and paste it to the next subject (音乐).
await evaluate(`(() => {
  const row = [...document.querySelectorAll('.rule-row')].find(
    item => item.querySelector('.rule-subject strong')?.textContent.trim() === '体育'
  );
  row.querySelector('[data-copy-category="room"]').click();
})()`);
await waitFor("!document.querySelector('#ruleClipboardBar').hidden");
const clipboardRoom = await evaluate(`({
  title: document.querySelector('#ruleClipboardTitle').textContent,
  hint: document.querySelector('#ruleClipboardHint').textContent,
  button: document.querySelector('#pasteRuleNextButton').textContent
})`);
if (!clipboardRoom.title.includes("体育·公共场室") || !clipboardRoom.hint.includes("音乐")) {
  throw new Error(`Wrong room clipboard target: ${JSON.stringify(clipboardRoom)}`);
}
const roomPasteTargets = await evaluate(
  "[...document.querySelectorAll('[data-paste-category=\"room\"]')].map(el => el.dataset.pasteId)",
);
if (roomPasteTargets.length < 1) {
  throw new Error("No direct paste button appeared below the copied room rule");
}
await evaluate(`(() => {
  const row = [...document.querySelectorAll('.rule-row')].find(
    item => item.querySelector('.rule-subject strong')?.textContent.trim() === '音乐'
  );
  row.querySelector('[data-paste-category="room"]').click();
})()`);
await waitFor(`(() => {
  const row = [...document.querySelectorAll('.rule-row')].find(
    item => item.querySelector('.rule-subject strong')?.textContent.trim() === '音乐'
  );
  return row?.querySelectorAll('.room-pick-chip.is-selected').length === 2;
})()`);

// Add a weekday rule, cycle a day through 禁排 → 尽量排, then paste it as a
// new same-category rule.
await evaluate("document.querySelector('#addWeekdayRule').click()");
await waitFor("document.querySelectorAll('#weekdayRuleList [data-rule-kind=\"weekday\"]').length === 1");
for (let i = 0; i < 2; i += 1) {
  await evaluate("document.querySelector('#weekdayRuleList [data-cycle-weekday-rule=\"0\"]').click()");
  await new Promise((resolve) => setTimeout(resolve, 80));
}
const weekdayChipClass = await evaluate(
  "document.querySelector('#weekdayRuleList [data-cycle-weekday-rule=\"0\"]').className",
);
if (!weekdayChipClass.includes("is-preferred")) {
  throw new Error(`Weekday state did not cycle to preferred: ${weekdayChipClass}`);
}
await evaluate("document.querySelector('#weekdayRuleList [data-copy-category=\"weekday\"]').click()");
await waitFor("document.querySelector('#pasteRuleNextButton').textContent === '粘贴为新规则'");
await evaluate("document.querySelector('#pasteRuleNextButton').click()");
await waitFor("document.querySelectorAll('#weekdayRuleList [data-rule-kind=\"weekday\"]').length === 2");

// The copied period rule can only target the next subject below its source.
await evaluate(`(() => {
  const row = [...document.querySelectorAll('.rule-row')].find(
    item => item.querySelector('.rule-subject strong')?.textContent.trim() === '语文'
  );
  row.querySelector('[data-copy-category="period"]').click();
})()`);
const clipboardPeriod = await evaluate(`({
  title: document.querySelector('#ruleClipboardTitle').textContent,
  hint: document.querySelector('#ruleClipboardHint').textContent
})`);
if (!clipboardPeriod.title.includes("语文·节次规则") || !clipboardPeriod.hint.includes("数学")) {
  throw new Error(`Wrong period clipboard target: ${JSON.stringify(clipboardPeriod)}`);
}
const periodPasteTargets = await evaluate(
  "[...document.querySelectorAll('[data-paste-category=\"period\"]')].map(el => el.dataset.pasteId)",
);
if (periodPasteTargets.length < 6) {
  throw new Error(`Direct paste buttons are missing below period row: ${periodPasteTargets.length}`);
}
await evaluate(`(() => {
  const row = [...document.querySelectorAll('.rule-row')].find(
    item => item.querySelector('.rule-subject strong')?.textContent.trim() === '数学'
  );
  row.querySelector('[data-paste-category="period"]').click();
})()`);
await waitFor("document.querySelector('#confirmModal').hidden");

await screenshot("40-rooms-weekday-copy.png");

// The room and weekday rules must survive a complete solve.
await evaluate("document.querySelector('#sidebarRunButton').click()");
await waitFor(
  "document.querySelector('#solvingOverlay').hidden && !document.querySelector('[data-step=\"5\"]').hidden",
  15000,
  "schedule with rooms",
);
const resultConflicts = await evaluate(
  "document.querySelectorAll('#statsStrip .stat-card strong')[3].textContent",
);
if (resultConflicts !== "0") throw new Error(`Room-aware solve has conflicts: ${resultConflicts}`);

if (errors.length) throw new Error(`Browser errors:\n${errors.join("\n")}`);
console.log(
  JSON.stringify(
    {
      ok: true,
      peRooms,
      clipboardRoom,
      weekdayRules: 2,
      clipboardPeriod,
      resultConflicts,
      screenshots: SHOT_DIR,
    },
    null,
    2,
  ),
);
ws.close();
await fetch(`${DEBUG_URL}/json/close/${target.id}`);

