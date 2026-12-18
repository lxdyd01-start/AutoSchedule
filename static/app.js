(() => {
  "use strict";

  const STORAGE_KEY = "kebiaojiang.state.v1";
  const CURRENT_ARCHIVE_KEY = "xingzai.current_archive.v1";
  const DAY_OPTIONS = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];
  const SUBJECT_LIBRARY = [
    { name: "语文", color: "#cf5b43" },
    { name: "数学", color: "#3f78a8" },
    { name: "英语", color: "#7a66a8" },
    { name: "道德与法治", color: "#b2783f" },
    { name: "科学", color: "#3d8774" },
    { name: "体育", color: "#2d8a91" },
    { name: "音乐", color: "#c26b8a" },
    { name: "美术", color: "#d18d37" },
    { name: "劳动", color: "#6d8b45" },
    { name: "班会", color: "#6c7d92" },
    { name: "信息科技", color: "#5967a5" },
  ];

  let isDemoLoaded = false;
  let state = loadState();
  let currentStep = 1;
  let result = null;
  let saveTimer = null;
  let teacherDraft = null;
  let editingTeacherId = null;
  let assignmentKey = 1;
  let teacherPickerState = { gradeId: null, classNumber: null };
  let teacherDraftDirty = false;
  let ruleClipboard = null;
  let teacherImportPreview = null;
  let archiveListCache = [];
  let archiveDbPath = "";
  let currentArchiveId = (() => {
    try {
      const raw = localStorage.getItem(CURRENT_ARCHIVE_KEY);
      const number = Number(raw);
      return Number.isInteger(number) && number > 0 ? number : null;
    } catch (_error) {
      return null;
    }
  })();
  let confirmAction = null;
  let activeResultTab = "class";
  let solvingStageTimer = null;
  let adjustMode = false;
  let adjustSelectedSlot = null;
  let adjustHistory = [];
  let adjustRedo = [];
  let automaticResult = null;
  let adjustDrag = null;
  let suppressAdjustClick = false;
  let importBaselineViolations = [];
  let adjustEligibility = new Map();

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

  function uid(prefix) {
    return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  }

  function esc(value) {
    return String(value ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#039;");
  }

  function safeColor(value) {
    return /^#[0-9a-f]{6}$/i.test(String(value || "")) ? value : "#4f7cac";
  }

  function formatDayLabel(day) {
    const map = {
      周一: "星期一",
      周二: "星期二",
      周三: "星期三",
      周四: "星期四",
      周五: "星期五",
      周六: "星期六",
      周日: "星期日",
      周天: "星期日",
    };
    return map[day] || day;
  }

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function defaultConstraints(subjects) {
    const constraints = {};
    for (const subject of subjects) {
      constraints[subject.id] = {
        blockedPeriods: [],
        blockedDays: [],
        maxPerDay: 1,
        preferredPeriods: [],
        avoidPeriods: [],
        preferredDays: [],
        avoidDays: [],
        roomIds: [],
      };
    }
    return constraints;
  }

  function emptyAdvancedRules() {
    return {
      weekdayRules: [],
      timeLimits: [],
      consecutiveBlocks: [],
      parallelDays: [],
      teacherMutexGroups: [],
      subjectMutex: [],
      forbiddenAdjacency: [],
    };
  }

  function syncWeekdayConstraints(rules, constraints) {
    for (const rule of Object.values(constraints)) {
      rule.blockedDays = [];
      rule.preferredDays = [];
      rule.avoidDays = [];
    }
    for (const weekdayRule of rules.weekdayRules || []) {
      const target = constraints[weekdayRule.subjectId];
      if (!target) continue;
      for (const day of weekdayRule.blockedDays || []) {
        if (!target.blockedDays.includes(day)) target.blockedDays.push(day);
      }
      for (const day of weekdayRule.preferredDays || []) {
        if (!target.blockedDays.includes(day) && !target.preferredDays.includes(day)) {
          target.preferredDays.push(day);
        }
      }
      for (const day of weekdayRule.avoidDays || []) {
        if (
          !target.blockedDays.includes(day) &&
          !target.preferredDays.includes(day) &&
          !target.avoidDays.includes(day)
        ) {
          target.avoidDays.push(day);
        }
      }
    }
    for (const target of Object.values(constraints)) {
      target.blockedDays.sort((a, b) => a - b);
      target.preferredDays.sort((a, b) => a - b);
      target.avoidDays.sort((a, b) => a - b);
    }
  }

  function subjectLibraryState() {
    const subjects = SUBJECT_LIBRARY.map((item) => ({
      id: uid("s"),
      name: item.name,
      color: item.color,
    }));
    return { subjects, constraints: defaultConstraints(subjects) };
  }

  function blankState({ withStarter = true } = {}) {
    const library = subjectLibraryState();
    const base = {
      version: 2,
      meta: {
        schoolName: "",
        termName: "",
        days: ["周一", "周二", "周三", "周四", "周五"],
        periodsPerDay: 7,
        afternoonStart: 5,
      },
      grades: withStarter
        ? [{ id: uid("g"), name: "一年级", classCount: 2 }]
        : [],
      subjects: withStarter ? library.subjects : [],
      hours: {},
      constraints: library.constraints,
      teachers: [],
      rooms: [],
      rules: emptyAdvancedRules(),
      slotRules: [],
    };
    if (withStarter) {
      for (const grade of base.grades) {
        base.hours[grade.id] = Object.fromEntries(
          base.subjects.map((subject) => [subject.id, 0]),
        );
      }
      applyCommonRulesToState(base, false);
    }
    return base;
  }

  function buildDemoState() {
    const base = blankState();
    base.meta = {
      schoolName: "阳光小学",
      termName: "2027 年春季学期",
      days: ["周一", "周二", "周三", "周四", "周五"],
      periodsPerDay: 7,
      afternoonStart: 5,
    };
    const g1 = { id: uid("g"), name: "一年级", classCount: 2 };
    const g2 = { id: uid("g"), name: "二年级", classCount: 2 };
    base.grades = [g1, g2];
    const hoursBySubject = {
      语文: 5,
      数学: 4,
      英语: 2,
      道德与法治: 2,
      科学: 2,
      体育: 4,
      音乐: 2,
      美术: 2,
      劳动: 1,
      班会: 1,
    };
    base.hours = {};
    for (const grade of base.grades) {
      base.hours[grade.id] = Object.fromEntries(
        base.subjects.map((subject) => [
          subject.id,
          hoursBySubject[subject.name] || 0,
        ]),
      );
    }
    applyCommonRulesToState(base, false);
    const byName = Object.fromEntries(
      base.subjects.map((subject) => [subject.name, subject.id]),
    );
    const addTeacher = (name, unavailable, assignments) => {
      base.teachers.push({
        id: uid("t"),
        name,
        unavailable,
        preferences: {
          maxConsecutive: 0,
          preferConsecutive: false,
          preferLunchBreak: false,
        },
        assignments: assignments.map(([subjectName, grade, classNumbers]) => ({
          subjectId: byName[subjectName],
          gradeId: grade.id,
          classNumbers,
        })),
      });
    };
    addTeacher("张老师", ["4-5"], [["语文", g1, [1, 2]]]);
    addTeacher("李老师", [], [["数学", g1, [1, 2]]]);
    addTeacher("王老师", [], [["语文", g2, [1, 2]]]);
    addTeacher("赵老师", [], [["数学", g2, [1, 2]]]);
    addTeacher("陈老师", [], [
      ["英语", g1, [1, 2]],
      ["英语", g2, [1, 2]],
    ]);
    addTeacher("刘老师", [], [
      ["体育", g1, [1, 2]],
      ["体育", g2, [1, 2]],
    ]);
    addTeacher("孙老师", [], [
      ["音乐", g1, [1, 2]],
      ["音乐", g2, [1, 2]],
      ["美术", g1, [1, 2]],
      ["美术", g2, [1, 2]],
    ]);
    addTeacher("周老师", ["4-6"], [
      ["道德与法治", g1, [1, 2]],
      ["道德与法治", g2, [1, 2]],
      ["科学", g1, [1, 2]],
      ["科学", g2, [1, 2]],
      ["劳动", g1, [1, 2]],
      ["劳动", g2, [1, 2]],
      ["班会", g1, [1, 2]],
      ["班会", g2, [1, 2]],
    ]);
    return base;
  }

  function normaliseState(raw) {
    if (!raw || typeof raw !== "object") return null;
    const rawVersion = Number(raw.version || 1);
    const metaRaw = raw.meta && typeof raw.meta === "object" ? raw.meta : {};
    const days = DAY_OPTIONS.filter((day) => (metaRaw.days || []).includes(day));
    const periods = Math.max(1, Math.min(15, Number(metaRaw.periodsPerDay) || 7));
    let afternoonStart = Number(metaRaw.afternoonStart) || Math.min(5, periods);
    afternoonStart = Math.max(1, Math.min(periods + 1, afternoonStart));
    const grades = Array.isArray(raw.grades)
      ? raw.grades
          .filter((grade) => grade && typeof grade === "object")
          .map((grade) => ({
            id: String(grade.id || uid("g")),
            name: String(grade.name || "未命名年级"),
            classCount: Math.max(1, Math.min(40, Number(grade.classCount) || 1)),
          }))
      : [];
    const subjects = Array.isArray(raw.subjects)
      ? raw.subjects
          .filter((subject) => subject && typeof subject === "object")
          .map((subject) => ({
            id: String(subject.id || uid("s")),
            name: String(subject.name || "未命名课程"),
            color: safeColor(subject.color),
          }))
      : [];
    const gradeIds = new Set(grades.map((grade) => grade.id));
    const subjectIds = new Set(subjects.map((subject) => subject.id));
    const indexList = (values, limit) =>
      Array.from(
        new Set(
          (Array.isArray(values) ? values : [])
            .map(Number)
            .filter((number) => Number.isInteger(number) && number >= 0 && number < limit),
        ),
      ).sort((a, b) => a - b);
    const rooms = (Array.isArray(raw.rooms) ? raw.rooms : [])
      .filter((room) => room && typeof room === "object")
      .map((room) => ({
        id: String(room.id || uid("room")),
        name: String(room.name || "未命名场室").slice(0, 30),
        capacity: Math.max(
          1,
          Math.min(40, Math.floor(Number(room.capacity) || 1)),
        ),
      }))
      .filter(
        (room, index, list) =>
          list.findIndex((item) => item.id === room.id) === index &&
          list.findIndex((item) => item.name === room.name) === index,
      );
    const roomIds = new Set(rooms.map((room) => room.id));
    const hours = {};
    for (const grade of grades) {
      hours[grade.id] = {};
      for (const subject of subjects) {
        const value = Number(raw.hours?.[grade.id]?.[subject.id]);
        hours[grade.id][subject.id] = Number.isFinite(value)
          ? Math.max(0, Math.min(periods * 7, Math.floor(value)))
          : 0;
      }
    }
    const constraints = {};
    for (const subject of subjects) {
      const rule = raw.constraints?.[subject.id] || {};
      const blockedPeriods = indexList(rule.blockedPeriods, periods);
      const blockedDays = indexList(rule.blockedDays, days.length);
      const preferredPeriods = indexList(rule.preferredPeriods, periods).filter(
        (number) => !blockedPeriods.includes(number),
      );
      const preferredDays = indexList(rule.preferredDays, days.length).filter(
        (number) => !blockedDays.includes(number),
      );
      constraints[subject.id] = {
        blockedPeriods,
        blockedDays,
        maxPerDay:
          rule.maxPerDay === undefined || (rawVersion < 2 && Number(rule.maxPerDay || 0) === 0)
            ? 1
            : Math.max(0, Math.min(periods, Math.floor(Number(rule.maxPerDay) || 0))),
        preferredPeriods,
        avoidPeriods: indexList(rule.avoidPeriods, periods).filter(
          (number) => !blockedPeriods.includes(number) && !preferredPeriods.includes(number),
        ),
        preferredDays,
        avoidDays: indexList(rule.avoidDays, days.length).filter(
          (number) => !blockedDays.includes(number) && !preferredDays.includes(number),
        ),
        roomIds: Array.from(
          new Set(
            (Array.isArray(rule.roomIds) ? rule.roomIds : [])
              .map(String)
              .filter((id) => roomIds.has(id)),
          ),
        ),
      };
    }
    const teachers = Array.isArray(raw.teachers)
      ? raw.teachers
          .filter((teacher) => teacher && typeof teacher === "object")
          .map((teacher) => {
            const preferences =
              teacher.preferences && typeof teacher.preferences === "object"
                ? teacher.preferences
                : {};
            return {
              id: String(teacher.id || uid("t")),
              name: String(teacher.name || "未命名教师"),
              unavailable: Array.from(
                new Set(
                  (teacher.unavailable || []).filter((value) => {
                    const match = /^(\d+)-(\d+)$/.exec(String(value));
                    return (
                      match &&
                      Number(match[1]) >= 0 &&
                      Number(match[1]) < 7 &&
                      Number(match[2]) >= 0 &&
                      Number(match[2]) < periods
                    );
                  }),
                ),
              ),
              preferences: {
                maxConsecutive: Math.max(
                  0,
                  Math.min(periods, Math.floor(Number(preferences.maxConsecutive) || 0)),
                ),
                preferConsecutive: Boolean(preferences.preferConsecutive),
                preferLunchBreak: Boolean(preferences.preferLunchBreak),
              },
              assignments: Array.isArray(teacher.assignments)
                ? teacher.assignments
                    .filter(
                      (item) =>
                        item &&
                        gradeIds.has(item.gradeId) &&
                        subjectIds.has(item.subjectId),
                    )
                    .map((item) => {
                      const grade = grades.find((entry) => entry.id === item.gradeId);
                      return {
                        subjectId: item.subjectId,
                        gradeId: item.gradeId,
                        classNumbers: Array.from(
                          new Set(
                            (item.classNumbers || [])
                              .map(Number)
                              .filter(
                                (number) =>
                                  Number.isInteger(number) &&
                                  number >= 1 &&
                                  number <= grade.classCount,
                              ),
                          ),
                        ).sort((a, b) => a - b),
                      };
                    })
                    .filter((item) => item.classNumbers.length > 0)
                : [],
            };
          })
      : [];
    const teacherIds = new Set(teachers.map((teacher) => teacher.id));
    const rawRules =
      raw.rules && typeof raw.rules === "object" ? raw.rules : {};
    const rules = emptyAdvancedRules();
    if (Array.isArray(rawRules.weekdayRules)) {
      for (const item of rawRules.weekdayRules) {
        if (!item || !subjectIds.has(item.subjectId)) continue;
        const blockedDays = indexList(item.blockedDays, days.length);
        const preferredDays = indexList(item.preferredDays, days.length).filter(
          (day) => !blockedDays.includes(day),
        );
        const avoidDays = indexList(item.avoidDays, days.length).filter(
          (day) => !blockedDays.includes(day) && !preferredDays.includes(day),
        );
        if (blockedDays.length || preferredDays.length || avoidDays.length) {
          rules.weekdayRules.push({
            id: String(item.id || uid("wd")),
            subjectId: item.subjectId,
            blockedDays,
            preferredDays,
            avoidDays,
          });
        }
      }
    } else {
      for (const subject of subjects) {
        const legacy = constraints[subject.id];
        if (
          legacy.blockedDays.length ||
          legacy.preferredDays.length ||
          legacy.avoidDays.length
        ) {
          rules.weekdayRules.push({
            id: uid("wd"),
            subjectId: subject.id,
            blockedDays: [...legacy.blockedDays],
            preferredDays: [...legacy.preferredDays],
            avoidDays: [...legacy.avoidDays],
          });
        }
      }
    }
    syncWeekdayConstraints(rules, constraints);
    for (const item of Array.isArray(rawRules.consecutiveBlocks) ? rawRules.consecutiveBlocks : []) {
      const grade = grades.find((entry) => entry.id === item?.gradeId);
      const subjectId = String(item?.subjectId || "");
      const classNumber = Math.max(0, Math.floor(Number(item?.classNumber) || 0));
      const count = Math.max(1, Math.min(6, Math.floor(Number(item?.count) || 1)));
      if (grade && subjectIds.has(subjectId) && classNumber <= grade.classCount) {
        rules.consecutiveBlocks.push({
          id: String(item.id || uid("con")),
          gradeId: grade.id,
          classNumber,
          subjectId,
          count,
        });
      }
    }
    for (const item of Array.isArray(rawRules.timeLimits) ? rawRules.timeLimits : []) {
      const scope = String(item?.scope || "subject");
      const targetId = String(item?.targetId || "");
      const classMatch = /^(.+)::c(\d+)$/.exec(targetId);
      const targetGrade = classMatch
        ? grades.find((grade) => grade.id === classMatch[1])
        : null;
      const targetValid =
        (scope === "class" &&
          targetGrade &&
          Number(classMatch[2]) >= 1 &&
          Number(classMatch[2]) <= targetGrade.classCount) ||
        (scope === "subject" && subjectIds.has(targetId)) ||
        (scope === "teacher" && teacherIds.has(targetId));
      if (!targetValid) continue;
      let periodStart = Math.max(0, Math.floor(Number(item.periodStart) || 0));
      let periodEnd = Math.max(periodStart, Math.floor(Number(item.periodEnd) || periods - 1));
      if (periodStart >= periods) continue;
      periodEnd = Math.min(periods - 1, periodEnd);
      const dayMode = ["daily", "specific", "weekly"].includes(item.dayMode)
        ? item.dayMode
        : "daily";
      const dayIndex =
        dayMode === "specific" ? Math.floor(Number(item.dayIndex)) : -1;
      if (dayMode === "specific" && (!Number.isInteger(dayIndex) || dayIndex < 0 || dayIndex >= days.length)) {
        continue;
      }
      rules.timeLimits.push({
        id: String(item.id || uid("lim")),
        scope,
        targetId,
        dayMode,
        dayIndex,
        periodStart,
        periodEnd,
        mode: ["max", "min", "exact"].includes(item.mode) ? item.mode : "max",
        count: Math.max(0, Math.min(periods * 40, Math.floor(Number(item.count) || 0))),
      });
    }
    for (const item of Array.isArray(rawRules.parallelDays) ? rawRules.parallelDays : []) {
      if (!gradeIds.has(item?.gradeId) || !subjectIds.has(item?.subjectId)) continue;
      rules.parallelDays.push({
        id: String(item.id || uid("par")),
        gradeId: item.gradeId,
        subjectId: item.subjectId,
        relationship: item.relationship === "different" ? "different" : "same",
        strength: item.strength === "hard" ? "hard" : "soft",
      });
    }
    for (const item of Array.isArray(rawRules.teacherMutexGroups) ? rawRules.teacherMutexGroups : []) {
      const ids = Array.from(new Set((item?.teacherIds || []).filter((id) => teacherIds.has(id))));
      if (ids.length >= 2) {
        rules.teacherMutexGroups.push({ id: String(item.id || uid("tmx")), teacherIds: ids });
      }
    }
    for (const item of Array.isArray(rawRules.subjectMutex) ? rawRules.subjectMutex : []) {
      const ids = Array.from(new Set((item?.subjectIds || []).filter((id) => subjectIds.has(id))));
      if (ids.length >= 2) {
        rules.subjectMutex.push({
          id: String(item.id || uid("smx")),
          subjectIds: ids,
          strength: item.strength === "hard" ? "hard" : "soft",
        });
      }
    }
    for (const item of Array.isArray(rawRules.forbiddenAdjacency) ? rawRules.forbiddenAdjacency : []) {
      if (
        subjectIds.has(item?.beforeSubjectId) &&
        subjectIds.has(item?.afterSubjectId) &&
        item.beforeSubjectId !== item.afterSubjectId
      ) {
        rules.forbiddenAdjacency.push({
          id: String(item.id || uid("adj")),
          beforeSubjectId: item.beforeSubjectId,
          afterSubjectId: item.afterSubjectId,
          strength: item.strength === "hard" ? "hard" : "soft",
        });
      }
    }
    const slotRules = [];
    for (const item of Array.isArray(raw.slotRules) ? raw.slotRules : []) {
      const scope = String(item?.scope || "school");
      const action = String(item?.action || "require");
      const dayIndex = Math.floor(Number(item?.dayIndex));
      let periodStart = Math.floor(Number(item?.periodStart));
      let periodEnd = Math.floor(Number(item?.periodEnd ?? periodStart));
      if (
        !["school", "grade", "class"].includes(scope) ||
        !["require", "forbid", "free"].includes(action) ||
        !Number.isInteger(dayIndex) ||
        dayIndex < 0 ||
        dayIndex >= days.length ||
        !Number.isInteger(periodStart) ||
        periodStart < 0 ||
        periodStart >= periods
      ) {
        continue;
      }
      periodEnd = Math.max(periodStart, Math.min(periods - 1, periodEnd));
      let gradeId = "";
      let classNumber = 0;
      if (scope !== "school") {
        const grade = grades.find((entry) => entry.id === item.gradeId);
        if (!grade) continue;
        gradeId = grade.id;
        if (scope === "class") {
          classNumber = Math.floor(Number(item.classNumber));
          if (!Number.isInteger(classNumber) || classNumber < 1 || classNumber > grade.classCount) {
            continue;
          }
        }
      }
      const subjectId = action === "free" ? "" : String(item.subjectId || "");
      if (action !== "free" && !subjectIds.has(subjectId)) continue;
      slotRules.push({
        id: String(item.id || uid("slot")),
        scope,
        gradeId,
        classNumber,
        dayIndex,
        periodStart,
        periodEnd,
        action,
        subjectId,
      });
    }
    return {
      version: 2,
      meta: {
        schoolName: String(metaRaw.schoolName || "").slice(0, 40),
        termName: String(metaRaw.termName || "").slice(0, 40),
        days: days.length ? days : ["周一", "周二", "周三", "周四", "周五"],
        periodsPerDay: periods,
        afternoonStart,
      },
      grades,
      subjects,
      hours,
      constraints,
      teachers,
      rooms,
      rules,
      slotRules,
    };
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const normalised = normaliseState(JSON.parse(raw));
        if (normalised) return normalised;
      }
    } catch (_error) {
      // Corrupted or unavailable local storage falls back to the demo.
    }
    isDemoLoaded = true;
    return buildDemoState();
  }

  function normaliseConstraintsAfterPeriodsChange() {
    for (const subject of state.subjects) {
      const rule = state.constraints[subject.id] || {
        blockedPeriods: [],
        blockedDays: [],
        maxPerDay: 1,
        preferredPeriods: [],
        avoidPeriods: [],
        preferredDays: [],
        avoidDays: [],
      };
      rule.blockedPeriods = (rule.blockedPeriods || []).filter(
        (number) => number < state.meta.periodsPerDay,
      );
      rule.blockedDays = (rule.blockedDays || []).filter(
        (number) => number < state.meta.days.length,
      );
      rule.preferredPeriods = (rule.preferredPeriods || []).filter(
        (number) =>
          number < state.meta.periodsPerDay && !rule.blockedPeriods.includes(number),
      );
      rule.avoidPeriods = (rule.avoidPeriods || []).filter(
        (number) =>
          number < state.meta.periodsPerDay &&
          !rule.blockedPeriods.includes(number) &&
          !rule.preferredPeriods.includes(number),
      );
      rule.preferredDays = (rule.preferredDays || []).filter(
        (number) =>
          number < state.meta.days.length && !rule.blockedDays.includes(number),
      );
      rule.avoidDays = (rule.avoidDays || []).filter(
        (number) =>
          number < state.meta.days.length &&
          !rule.blockedDays.includes(number) &&
          !rule.preferredDays.includes(number),
      );
      if (rule.maxPerDay > state.meta.periodsPerDay) {
        rule.maxPerDay = state.meta.periodsPerDay;
      }
      state.constraints[subject.id] = rule;
    }
    for (const teacher of state.teachers) {
      teacher.preferences ||= {
        maxConsecutive: 0,
        preferConsecutive: false,
        preferLunchBreak: false,
      };
      teacher.preferences.maxConsecutive = Math.min(
        state.meta.periodsPerDay,
        Math.max(0, Number(teacher.preferences.maxConsecutive) || 0),
      );
    }
    if (!state.rules) state.rules = emptyAdvancedRules();
    if (!Array.isArray(state.rules.weekdayRules)) state.rules.weekdayRules = [];
    for (const rule of state.rules.weekdayRules) {
      rule.blockedDays = (rule.blockedDays || []).filter(
        (day) => day < state.meta.days.length,
      );
      rule.preferredDays = (rule.preferredDays || []).filter(
        (day) =>
          day < state.meta.days.length && !rule.blockedDays.includes(day),
      );
      rule.avoidDays = (rule.avoidDays || []).filter(
        (day) =>
          day < state.meta.days.length &&
          !rule.blockedDays.includes(day) &&
          !rule.preferredDays.includes(day),
      );
    }
    state.rules.weekdayRules = state.rules.weekdayRules.filter(
      (rule) =>
        rule.blockedDays.length ||
        rule.preferredDays.length ||
        rule.avoidDays.length,
    );
    cleanupAdvancedRules();
    syncWeekdayConstraints(state.rules, state.constraints);
    state.rules.timeLimits = (state.rules.timeLimits || []).filter((rule) => {
      if (rule.periodStart >= state.meta.periodsPerDay) return false;
      rule.periodEnd = Math.min(state.meta.periodsPerDay - 1, rule.periodEnd);
      if (
        rule.dayMode === "specific" &&
        (rule.dayIndex < 0 || rule.dayIndex >= state.meta.days.length)
      ) {
        return false;
      }
      return true;
    });
    state.slotRules = (state.slotRules || []).filter((rule) => {
      if (
        rule.dayIndex < 0 ||
        rule.dayIndex >= state.meta.days.length ||
        rule.periodStart >= state.meta.periodsPerDay
      ) {
        return false;
      }
      rule.periodEnd = Math.min(state.meta.periodsPerDay - 1, rule.periodEnd);
      return true;
    });
  }

  function cleanupAdvancedRules() {
    if (!state.rules) state.rules = emptyAdvancedRules();
    const gradeIds = new Set(state.grades.map((grade) => grade.id));
    const subjectIds = new Set(state.subjects.map((subject) => subject.id));
    const teacherIds = new Set(state.teachers.map((teacher) => teacher.id));
    const classIds = new Set();
    const existingRoomIds = new Set((state.rooms || []).map((room) => room.id));
    for (const grade of state.grades) {
      for (let number = 1; number <= grade.classCount; number += 1) {
        classIds.add(`${grade.id}::c${number}`);
      }
    }
    for (const subject of state.subjects) {
      const constraint = state.constraints[subject.id];
      if (!constraint) continue;
      constraint.roomIds = (constraint.roomIds || []).filter((id) =>
        existingRoomIds.has(id),
      );
    }
    if (!Array.isArray(state.rules.weekdayRules)) state.rules.weekdayRules = [];
    state.rules.weekdayRules = state.rules.weekdayRules.filter(
      (rule) => subjectIds.has(rule.subjectId),
    );
    syncWeekdayConstraints(state.rules, state.constraints);
    state.rules.consecutiveBlocks = (state.rules.consecutiveBlocks || []).filter((rule) => {
      const grade = state.grades.find((item) => item.id === rule.gradeId);
      return (
        grade &&
        subjectIds.has(rule.subjectId) &&
        (rule.classNumber === 0 || rule.classNumber <= grade.classCount)
      );
    });
    state.rules.parallelDays = (state.rules.parallelDays || []).filter(
      (rule) => gradeIds.has(rule.gradeId) && subjectIds.has(rule.subjectId),
    );
    state.rules.timeLimits = (state.rules.timeLimits || []).filter((rule) => {
      if (rule.scope === "class") return classIds.has(rule.targetId);
      if (rule.scope === "subject") return subjectIds.has(rule.targetId);
      return teacherIds.has(rule.targetId);
    });
    state.rules.teacherMutexGroups = (state.rules.teacherMutexGroups || [])
      .map((group) => ({
        ...group,
        teacherIds: group.teacherIds.filter((id) => teacherIds.has(id)),
      }))
      .filter((group) => group.teacherIds.length >= 2);
    state.rules.subjectMutex = (state.rules.subjectMutex || [])
      .map((rule) => ({
        ...rule,
        subjectIds: rule.subjectIds.filter((id) => subjectIds.has(id)),
      }))
      .filter((rule) => rule.subjectIds.length >= 2);
    state.rules.forbiddenAdjacency = (state.rules.forbiddenAdjacency || []).filter(
      (rule) =>
        subjectIds.has(rule.beforeSubjectId) &&
        subjectIds.has(rule.afterSubjectId),
    );
    state.slotRules = (state.slotRules || []).filter((rule) => {
      if (rule.scope === "school") return true;
      const grade = state.grades.find((item) => item.id === rule.gradeId);
      if (!grade) return false;
      if (rule.scope === "class" && rule.classNumber > grade.classCount) return false;
      if (rule.action !== "free" && !subjectIds.has(rule.subjectId)) return false;
      return true;
    });
  }

  function applyCommonRulesToState(target, noise = true) {
    const startAfternoon = Math.max(0, target.meta.afternoonStart - 1);
    const allPeriods = Array.from({ length: target.meta.periodsPerDay }, (_, i) => i);
    for (const subject of target.subjects) {
      const existingRoomIds = target.constraints?.[subject.id]?.roomIds || [];
      target.constraints[subject.id] = {
        blockedPeriods: [],
        blockedDays: [],
        maxPerDay: 1,
        preferredPeriods: [],
        avoidPeriods: [],
        preferredDays: [],
        avoidDays: [],
        roomIds: [...existingRoomIds],
      };
      const name = subject.name.replace(/\s+/g, "");
      if (name === "语文" || name === "数学") {
        target.constraints[subject.id].blockedPeriods = allPeriods.filter(
          (period) => period >= startAfternoon,
        );
        target.constraints[subject.id].maxPerDay = 1;
      } else if (name === "音乐" || name === "体育") {
        target.constraints[subject.id].blockedPeriods = allPeriods
          .filter((period) => period < 2)
          .slice(0, 2);
        target.constraints[subject.id].maxPerDay = 1;
      } else if (name === "美术") {
        target.constraints[subject.id].maxPerDay = 1;
      }
    }
    return noise;
  }

  function setSaveIndicator(text, saving = false) {
    const element = $("#saveStatus");
    element.innerHTML = `<i></i>${esc(text)}`;
    element.classList.toggle("is-saving", saving);
  }

  function persistNow() {
    clearTimeout(saveTimer);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      setSaveIndicator("已自动保存");
    } catch (_error) {
      setSaveIndicator("浏览器无法保存");
    }
  }

  function persistSoon() {
    setSaveIndicator("正在保存…", true);
    clearTimeout(saveTimer);
    saveTimer = setTimeout(persistNow, 260);
  }

  function invalidateResult() {
    if (!result) return;
    result = null;
    automaticResult = null;
    adjustMode = false;
    adjustSelectedSlot = null;
    adjustEligibility.clear();
    adjustHistory = [];
    adjustRedo = [];
    importBaselineViolations = [];
    $("#resultNavItem").classList.add("is-locked");
  }

  function commit({ rerender = true, focus = null } = {}) {
    invalidateResult();
    persistSoon();
    if (rerender) {
      renderAll();
    } else {
      updateHeader();
      updateSidebar();
    }
    if (focus) {
      requestAnimationFrame(() => {
        const target = document.querySelector(focus);
        if (target) {
          target.focus();
          if (typeof target.setSelectionRange === "function" && target.type !== "number") {
            const length = target.value.length;
            target.setSelectionRange(length, length);
          }
        }
      });
    }
  }

  function updateHeader() {
    const school = state.meta.schoolName.trim() || "我的学校";
    const term = state.meta.termName.trim() || "新学期课表";
    $("#schoolEyebrow").textContent = school;
    $("#termHeading").textContent = term;
    document.title = `${term} · 星仔排课`;
  }

  function totalLessonsForState() {
    let total = 0;
    for (const grade of state.grades) {
      for (const subject of state.subjects) {
        total += Number(state.hours?.[grade.id]?.[subject.id] || 0) * grade.classCount;
      }
    }
    return total;
  }

  function getCoverage() {
    const required = [];
    const byPair = new Map();
    for (const grade of state.grades) {
      for (let number = 1; number <= grade.classCount; number += 1) {
        for (const subject of state.subjects) {
          const hours = Number(state.hours?.[grade.id]?.[subject.id] || 0);
          if (hours <= 0) continue;
          const key = `${grade.id}::${number}::${subject.id}`;
          required.push({ key, grade, number, subject, hours });
          byPair.set(key, []);
        }
      }
    }
    for (const teacher of state.teachers) {
      for (const assignment of teacher.assignments) {
        for (const number of assignment.classNumbers) {
          const key = `${assignment.gradeId}::${number}::${assignment.subjectId}`;
          if (byPair.has(key) && !byPair.get(key).includes(teacher.id)) {
            byPair.get(key).push(teacher.id);
          }
        }
      }
    }
    let covered = 0;
    let duplicates = 0;
    let totalHours = 0;
    let coveredHours = 0;
    const missing = [];
    for (const item of required) {
      const teachers = byPair.get(item.key);
      totalHours += item.hours;
      if (teachers.length === 1) {
        covered += 1;
        coveredHours += item.hours;
      }
      else if (teachers.length === 0) missing.push(item);
      else duplicates += 1;
    }
    return {
      required,
      byPair,
      covered,
      coveredHours,
      totalHours,
      missing,
      duplicates,
    };
  }

  function updateSidebar() {
    const slots = state.meta.days.length * state.meta.periodsPerDay;
    const coverage = getCoverage();
    const hasGrade = state.grades.length > 0;
    const hasSubject = state.subjects.length > 0;
    let lessonsPerClassValid = hasGrade;
    let totalClassHours = 0;
    for (const grade of state.grades) {
      let classHours = 0;
      for (const subject of state.subjects) {
        classHours += Number(state.hours?.[grade.id]?.[subject.id] || 0);
      }
      totalClassHours += classHours * grade.classCount;
      if (classHours <= 0 || classHours > slots) lessonsPerClassValid = false;
    }
    const step1Ready = state.meta.days.length > 0;
    const step2Ready = hasGrade && hasSubject && lessonsPerClassValid;
    const step3Ready =
      coverage.required.length > 0 &&
      coverage.missing.length === 0 &&
      coverage.duplicates === 0 &&
      state.teachers.length > 0;
    const percent = step1Ready
      ? step2Ready
        ? step3Ready
          ? 100
          : 72
        : 42
      : 12;
    $("#sideReadyPercent").textContent = `${percent}%`;
    $("#sideProgressBar").style.width = `${percent}%`;
    $("#sideLessonCount").textContent = String(totalClassHours);
    $("#sideCoverage").textContent = coverage.required.length
      ? `${coverage.coveredHours}/${coverage.totalHours}`
      : "0/0";
    let text = "等待填写";
    if (step3Ready) text = "已具备排课条件";
    else if (step2Ready) text = "还差教师任课";
    else if (step1Ready) text = "继续填写课程";
    $("#sideReadinessText").textContent = text;
  }

  function renderDayPicker() {
    $("#dayPicker").innerHTML = DAY_OPTIONS.map((day) => {
      const selected = state.meta.days.includes(day);
      return `<button class="choice-chip${selected ? " is-selected" : ""}" type="button" data-day="${day}" aria-pressed="${selected}">${day}</button>`;
    }).join("");
  }

  function renderAfternoonSelect() {
    const select = $("#afternoonStartSelect");
    const max = state.meta.periodsPerDay + 1;
    const options = [];
    for (let value = 1; value <= max; value += 1) {
      let label = `第 ${value} 节起`;
      if (value === state.meta.periodsPerDay + 1) {
        label = "没有下午（全部算上午）";
      } else if (value === 1) {
        label = "第 1 节起（全部算下午）";
      }
      options.push(
        `<option value="${value}"${value === state.meta.afternoonStart ? " selected" : ""}>${label}</option>`,
      );
    }
    select.innerHTML = options.join("");
  }

  function renderWeekPreview() {
    const { days, periodsPerDay, afternoonStart } = state.meta;
    const total = days.length * periodsPerDay;
    $("#periodsValue").textContent = String(periodsPerDay);
    $("#weekSummaryTitle").textContent =
      days.length === 5 && days[0] === "周一" && days[4] === "周五"
        ? `周一至周五 · 每天 ${periodsPerDay} 节`
        : `${days.join("、") || "未选择上课日"} · 每天 ${periodsPerDay} 节`;
    $("#weeklySlotTotal").textContent = `共 ${total} 个时段`;
    const preview = $("#weekPreview");
    preview.style.setProperty("--preview-days", Math.max(1, days.length));
    if (!days.length) {
      preview.innerHTML =
        '<div class="inline-empty" style="grid-column:1/-1">请至少选择一个上课日</div>';
      return;
    }
    preview.innerHTML = days
      .map((day) => {
        const slots = Array.from({ length: periodsPerDay }, (_, index) => {
          const afternoon = index + 1 >= afternoonStart;
          const isBreak = afternoon && index === afternoonStart - 1;
          return `<div class="preview-slot ${afternoon ? "afternoon" : "morning"}${isBreak ? " is-break" : ""}">${index + 1}</div>`;
        }).join("");
        return `<div class="preview-day"><div class="preview-day-name">${esc(day)}</div>${slots}</div>`;
      })
      .join("");
  }

  function renderGrades() {
    const container = $("#gradeList");
    if (!state.grades.length) {
      container.innerHTML =
        '<div class="inline-empty" style="grid-column:1/-1">还没有年级，点击“添加年级”开始设置。</div>';
    } else {
      container.innerHTML = state.grades
        .map(
          (grade, index) => `
          <div class="grade-item">
            <span class="grade-number">${String(index + 1).padStart(2, "0")}</span>
            <input class="grade-name-input" data-grade-name="${esc(grade.id)}" type="text" maxlength="20" value="${esc(grade.name)}" aria-label="年级名称">
            <div class="class-count-control">
              <button type="button" data-class-delta="-1" data-grade-id="${esc(grade.id)}" aria-label="减少班级">−</button>
              <span><b>${grade.classCount}</b> 个班</span>
              <button type="button" data-class-delta="1" data-grade-id="${esc(grade.id)}" aria-label="增加班级">+</button>
            </div>
            <button class="icon-button" type="button" data-delete-grade="${esc(grade.id)}" aria-label="删除年级">×</button>
          </div>`,
        )
        .join("");
    }
    const classCount = state.grades.reduce((sum, grade) => sum + grade.classCount, 0);
    $("#classCountStamp").textContent = `${classCount} 个班级`;
  }

  function gradeHoursTotal(gradeId) {
    return state.subjects.reduce(
      (sum, subject) => sum + Number(state.hours?.[gradeId]?.[subject.id] || 0),
      0,
    );
  }

  function renderCourseMatrix() {
    const head = $("#courseMatrixHead");
    const body = $("#courseMatrixBody");
    const foot = $("#courseMatrixFoot");
    if (!state.subjects.length || !state.grades.length) {
      head.innerHTML = "";
      body.innerHTML = `<tr><td colspan="${Math.max(2, state.grades.length + 1)}" style="padding:28px;color:var(--muted)">${
        !state.grades.length
          ? "请先添加年级"
          : "请添加至少一门课程"
      }</td></tr>`;
      foot.innerHTML = "";
      $("#matrixNote").textContent = "";
      return;
    }
    head.innerHTML = `<tr><th>课程</th>${state.grades
      .map((grade) => `<th>${esc(grade.name)}<br><span style="font-weight:400">每班 / 周</span></th>`)
      .join("")}</tr>`;
    body.innerHTML = state.subjects
      .map(
        (subject) => `
        <tr>
          <td>
            <div class="subject-cell">
              <span class="color-input-wrap" style="background:${safeColor(subject.color)}">
                <input type="color" data-subject-color="${esc(subject.id)}" value="${safeColor(subject.color)}" aria-label="${esc(subject.name)}颜色">
              </span>
              <input class="subject-name-input" data-subject-name="${esc(subject.id)}" type="text" maxlength="20" value="${esc(subject.name)}" aria-label="课程名称">
              <button class="icon-button" type="button" data-delete-subject="${esc(subject.id)}" aria-label="删除课程">×</button>
            </div>
          </td>
          ${state.grades
            .map(
              (grade) => `
              <td>
                <input class="matrix-input" data-hours-subject="${esc(subject.id)}" data-hours-grade="${esc(grade.id)}" type="number" min="0" max="${state.meta.days.length * state.meta.periodsPerDay}" step="1" value="${Number(state.hours?.[grade.id]?.[subject.id] || 0)}" aria-label="${esc(grade.name)}${esc(subject.name)}周课时">
              </td>`,
            )
            .join("")}
        </tr>`,
      )
      .join("");
    foot.innerHTML = `<tr><th>每班每周合计</th>${state.grades
      .map(
        (grade) =>
          `<td><span class="total-number" data-grade-total="${esc(grade.id)}">${gradeHoursTotal(grade.id)}</span></td>`,
      )
      .join("")}</tr>`;
    updateMatrixTotals();
  }

  function updateMatrixTotals() {
    if (!state.grades.length || !state.subjects.length) {
      $("#matrixNote").textContent = "";
      return;
    }
    const slots = state.meta.days.length * state.meta.periodsPerDay;
    const notes = [];
    for (const grade of state.grades) {
      const total = gradeHoursTotal(grade.id);
      const element = document.querySelector(`[data-grade-total="${CSS.escape(grade.id)}"]`);
      if (element) {
        element.textContent = String(total);
        element.classList.toggle("is-over", total > slots);
      }
      if (total > slots) {
        notes.push(`<strong>${esc(grade.name)}</strong>每班 ${total} 节，已超过每周 ${slots} 个时段`);
      }
    }
    if (notes.length) {
      $("#matrixNote").innerHTML = `<span style="color:var(--danger)">${notes.join("；")}。请减少课时或增加每天节次。</span>`;
    } else {
      const sample = state.grades[0];
      const used = gradeHoursTotal(sample.id);
      $("#matrixNote").innerHTML = `以<strong>${esc(sample.name)}</strong>为例：每班每周 ${used} 节，剩余 <strong>${slots - used}</strong> 个空课时。不同年级的课时可以不同。`;
    }
  }

  function renderCoverage() {
    const coverage = getCoverage();
    const total = coverage.totalHours;
    const fraction = `${coverage.coveredHours} / ${total} 节`;
    $("#coverageFraction").textContent = fraction;
    $("#coverageProgressBar").style.width = total
      ? `${Math.round((coverage.coveredHours / total) * 100)}%`
      : "0%";
    if (!coverage.required.length) {
      $("#coverageTitle").textContent = "还没有需要分配的课程";
      $("#coverageDetail").innerHTML =
        '<span>请先在第 2 步填写各年级的课程周课时。</span>';
      return;
    }
    if (coverage.missing.length === 0 && coverage.duplicates === 0) {
      $("#coverageTitle").textContent = "全部班级课程都已分配教师";
    } else {
      const parts = [];
      if (coverage.missing.length) parts.push(`${coverage.missing.length} 项未分配`);
      if (coverage.duplicates) parts.push(`${coverage.duplicates} 项重复分配`);
      $("#coverageTitle").textContent = `任课尚未完全配好：${parts.join("，")}`;
    }
    const summary = [];
    for (const grade of state.grades) {
      for (const subject of state.subjects) {
        const hours = Number(state.hours?.[grade.id]?.[subject.id] || 0);
        if (hours <= 0) continue;
        let coveredClasses = 0;
        let duplicateClasses = 0;
        for (let number = 1; number <= grade.classCount; number += 1) {
          const teachers = coverage.byPair.get(`${grade.id}::${number}::${subject.id}`) || [];
          if (teachers.length === 1) coveredClasses += 1;
          if (teachers.length > 1) duplicateClasses += 1;
        }
        const complete = coveredClasses === grade.classCount && duplicateClasses === 0;
        const suffix = duplicateClasses
          ? " · 有重复分配"
          : complete
            ? ""
            : ` · ${grade.classCount - coveredClasses}个班未配`;
        summary.push(
          `<span class="coverage-tag${complete ? "" : " is-missing"}">${complete ? "✓" : "!"} ${esc(grade.name)} · ${esc(subject.name)} ${hours} 节/周${suffix}</span>`,
        );
      }
    }
    $("#coverageDetail").innerHTML = summary.join("");
  }

  function teacherLoad(teacher) {
    let total = 0;
    for (const assignment of teacher.assignments) {
      const hours = Number(
        state.hours?.[assignment.gradeId]?.[assignment.subjectId] || 0,
      );
      total += hours * new Set(assignment.classNumbers).size;
    }
    return total;
  }

  function renderTeachers() {
    const list = $("#teacherList");
    const empty = $("#teacherEmptyState");
    empty.hidden = state.teachers.length > 0;
    list.hidden = state.teachers.length === 0;
    if (!state.teachers.length) {
      list.innerHTML = "";
      return;
    }
    list.innerHTML = state.teachers
      .map((teacher) => {
        const tags = [];
        for (const assignment of teacher.assignments) {
          const subject = state.subjects.find((item) => item.id === assignment.subjectId);
          const grade = state.grades.find((item) => item.id === assignment.gradeId);
          if (!subject || !grade) continue;
          const classText =
            assignment.classNumbers.length === grade.classCount
              ? `${grade.name}全部班级`
              : `${grade.name}${assignment.classNumbers.join("、")}班`;
          tags.push(
            `<span class="teacher-tag" style="--tag-color:${safeColor(subject.color)}"><i></i>${esc(subject.name)} · ${esc(classText)}</span>`,
          );
        }
        if (!tags.length) {
          tags.push('<span class="teacher-tag">尚未设置任课</span>');
        }
        const unavailableValid = teacher.unavailable.filter((key) => {
          const [day, period] = key.split("-").map(Number);
          return day < state.meta.days.length && period < state.meta.periodsPerDay;
        });
        if (unavailableValid.length) {
          tags.push(
            `<span class="teacher-tag is-unavailable">不可排 ${unavailableValid.length} 个时段</span>`,
          );
        }
        const prefs = teacher.preferences || {};
        if (Number(prefs.maxConsecutive) > 0) {
          tags.push(
            `<span class="teacher-tag is-unavailable">尽量连上不超过 ${Number(prefs.maxConsecutive)} 节</span>`,
          );
        }
        if (prefs.preferConsecutive) {
          tags.push('<span class="teacher-tag">尽量连排</span>');
        }
        if (prefs.preferLunchBreak) {
          tags.push('<span class="teacher-tag">尽量留午休</span>');
        }
        const initial = Array.from(teacher.name.trim())[0] || "师";
        return `
          <article class="teacher-card">
            <div class="teacher-avatar">${esc(initial)}</div>
            <div class="teacher-main">
              <h3 class="teacher-name">${esc(teacher.name)}</h3>
              <div class="teacher-load">本周总课时 ${teacherLoad(teacher)} 节</div>
              <div class="teacher-tags">${tags.join("")}</div>
            </div>
            <div class="teacher-card-actions">
              <button class="icon-button" type="button" data-edit-teacher="${esc(teacher.id)}" title="编辑教师" aria-label="编辑${esc(teacher.name)}">✎</button>
              <button class="icon-button" type="button" data-delete-teacher="${esc(teacher.id)}" title="删除教师" aria-label="删除${esc(teacher.name)}">×</button>
            </div>
          </article>`;
      })
      .join("");
  }

  function renderRoomManager() {
    const list = $("#roomManagerList");
    const rooms = state.rooms || [];
    list.innerHTML = rooms.length
      ? rooms
          .map(
            (room) => `
              <div class="room-manager-row" data-room-id="${esc(room.id)}">
                <input type="text" maxlength="30" value="${esc(room.name)}" data-room-name="${esc(room.id)}" placeholder="例如：计算机室" aria-label="场室名称">
                <label class="room-capacity-input">
                  同时最多
                  <input type="number" min="1" max="40" value="${room.capacity}" data-room-capacity="${esc(room.id)}" aria-label="${esc(room.name)}同时容纳班级数">
                  个班
                </label>
                <button type="button" class="icon-button" data-delete-room="${esc(room.id)}" aria-label="删除场室">×</button>
              </div>`,
          )
          .join("")
      : '<div class="inline-empty advanced-empty">还没有公共场室。语文、数学等在本班教室上课，无需添加；操场、音乐室、计算机室等可在这里添加。</div>';
  }

  function getRuleClipboardTarget() {
    if (!ruleClipboard) return null;
    if (["period", "room", "maxDay"].includes(ruleClipboard.category)) {
      const target = state.subjects[ruleClipboard.sourceIndex + 1];
      return target
        ? {
            exists: true,
            label: `下一科：${target.name}`,
            targetId: target.id,
          }
        : null;
    }
    const configs = {
      weekday: ["weekdayRules", "星期规则"],
      slotRules: [null, "固定与空课安排"],
      consecutiveBlocks: ["consecutiveBlocks", "固定连堂"],
      timeLimits: ["timeLimits", "时间段限制"],
      parallelDays: ["parallelDays", "平行班上课日"],
      teacherMutexGroups: ["teacherMutexGroups", "教师互斥"],
      subjectMutex: ["subjectMutex", "科目互斥"],
      forbiddenAdjacency: ["forbiddenAdjacency", "禁止相邻"],
    };
    const config = configs[ruleClipboard.category];
    if (!config) return null;
    const [key, label] = config;
    const list =
      ruleClipboard.category === "slotRules"
        ? state.slotRules || []
        : state.rules?.[key] || [];
    const next = list[ruleClipboard.sourceIndex + 1];
    return {
      exists: Boolean(next),
      label: next ? `下一条${label}` : `新增一条${label}`,
      targetId: next?.id || null,
    };
  }

  function renderRuleClipboard() {
    const bar = $("#ruleClipboardBar");
    if (!ruleClipboard) {
      bar.hidden = true;
      return;
    }
    bar.hidden = false;
    const target = getRuleClipboardTarget();
    $("#ruleClipboardTitle").textContent = `已复制：${ruleClipboard.label}`;
    $("#ruleClipboardHint").textContent = target
      ? `只能粘贴到同栏目的下方：${target.label}`
      : "当前规则下方没有同栏目的目标，可先在该栏目右侧添加规则";
    const paste = $("#pasteRuleNextButton");
    paste.disabled = !target;
    paste.textContent = target?.exists ? "粘贴到下一条" : "粘贴为新规则";
  }

  function renderConstraints() {
    const container = $("#constraintList");
    if (!state.subjects.length) {
      container.innerHTML = '<div class="inline-empty">请先在第 2 步添加课程。</div>';
      return;
    }
    const rooms = state.rooms || [];
    container.innerHTML = state.subjects
      .map((subject, subjectIndex) => {
        const rule = state.constraints[subject.id] || {
          blockedPeriods: [],
          maxPerDay: 1,
          preferredPeriods: [],
          avoidPeriods: [],
          roomIds: [],
        };
        const selectedRoomIds = rule.roomIds || [];
        const periodChips = Array.from({ length: state.meta.periodsPerDay }, (_, i) => {
          const blocked = rule.blockedPeriods.includes(i);
          const preferred = (rule.preferredPeriods || []).includes(i);
          const avoid = (rule.avoidPeriods || []).includes(i);
          const band = i + 1 >= state.meta.afternoonStart ? "下午" : "上午";
          const stateClass = blocked ? " is-blocked" : preferred ? " is-preferred" : avoid ? " is-avoid" : "";
          const stateText = blocked ? " 禁" : preferred ? " 排" : avoid ? " 避" : "";
          const nextText = blocked ? "改为尽量排" : preferred ? "改为尽量不排" : avoid ? "清除偏好" : "设为不排";
          return `<button type="button" class="rule-chip${stateClass}" data-cycle-period="${i}" data-subject-id="${esc(subject.id)}" title="${band}：${nextText}" aria-pressed="${blocked}">${i + 1}${stateText}</button>`;
        }).join("");
        const roomChips = rooms
          .map(
            (room) =>
              `<button type="button" class="room-pick-chip${selectedRoomIds.includes(room.id) ? " is-selected" : ""}" data-toggle-subject-room="${esc(room.id)}" data-subject-id="${esc(subject.id)}" aria-pressed="${selectedRoomIds.includes(room.id)}">${esc(room.name)} · ${room.capacity}班</button>`,
          )
          .join("");
        const roomCapacity = rooms
          .filter((room) => selectedRoomIds.includes(room.id))
          .reduce((sum, room) => sum + Number(room.capacity || 0), 0);
        const maxOptions = [0, 1, 2, 3, 4]
          .filter((number) => number <= state.meta.periodsPerDay)
          .map(
            (number) =>
              `<option value="${number}"${Number(rule.maxPerDay) === number ? " selected" : ""}>${number === 0 ? "不限制" : `最多 ${number} 节`}</option>`,
          )
          .join("");
        const ruleCount =
          rule.blockedPeriods.length +
          (rule.preferredPeriods || []).length +
          (rule.avoidPeriods || []).length +
          selectedRoomIds.length +
          (rule.maxPerDay ? 1 : 0);
        return `
          <div class="rule-row">
            <div class="rule-subject">
              <span class="subject-swatch" style="--swatch:${safeColor(subject.color)}"></span>
              <div><strong>${esc(subject.name)}</strong><small>${ruleCount ? `已设置 ${ruleCount} 项限制` : "当前无特殊限制"}</small></div>
            </div>
            <div class="rule-control">
              <div class="rule-control-head">
                <label>节次：无限制 → 禁排 → 尽量排 → 尽量不排</label>
                ${ruleActionButtons("period", subjectIndex, subject.id, `${subject.name}·节次规则`)}
              </div>
              <div class="rule-chips">${periodChips}</div>
            </div>
            <div class="rule-control">
              <div class="rule-control-head">
                <label>公共场室（未选＝本班教室）</label>
                ${ruleActionButtons("room", subjectIndex, subject.id, `${subject.name}·公共场室`)}
              </div>
              ${
                rooms.length
                  ? `<div class="room-chip-list">${roomChips}</div><small class="room-capacity-note">${selectedRoomIds.length ? `所选场室同一节合计最多容纳 ${roomCapacity} 个班` : "不选择表示在本班教室上课，不限制同时上课班级数"}</small>`
                  : '<span style="font-size:10.5px;color:var(--muted)">暂无公共场室，请先在上方添加</span>'
              }
            </div>
            <div class="rule-control">
              <div class="rule-control-head">
                <label>同一天一个班最多</label>
              </div>
              <select class="rule-max-select" data-max-day="${esc(subject.id)}" aria-label="${esc(subject.name)}同一天一个班最多节次">${maxOptions}</select>
            </div>
          </div>`;
      })
      .join("");
  }

  function optionMarkup(items, selected, labeler = (item) => item.label) {
    return items
      .map(
        (item) =>
          `<option value="${esc(item.value)}"${String(item.value) === String(selected) ? " selected" : ""}>${esc(labeler(item))}</option>`,
      )
      .join("");
  }

  function allClassOptions(includeAll = false) {
    const options = includeAll ? [{ value: "0", label: "全部班级" }] : [];
    for (const grade of state.grades) {
      for (let number = 1; number <= grade.classCount; number += 1) {
        options.push({
          value: `${grade.id}::c${number}`,
          label: `${grade.name}${number}班`,
        });
      }
    }
    return options;
  }

  function activeSubjectIds() {
    const active = new Set();
    for (const grade of state.grades) {
      for (const subject of state.subjects) {
        if (Number(state.hours?.[grade.id]?.[subject.id] || 0) > 0) {
          active.add(subject.id);
        }
      }
    }
    return active;
  }

  function emptyRuleMarkup(text) {
    return `<div class="inline-empty advanced-empty">${esc(text)}</div>`;
  }

  function ruleActionButtons(category, index, id, label) {
    const canPaste =
      ruleClipboard &&
      ruleClipboard.category === category &&
      Number(index) > ruleClipboard.sourceIndex;
    return `
      <span class="rule-action-group">
        <button class="rule-copy-button" type="button" data-copy-category="${esc(category)}" data-copy-id="${esc(id)}" data-copy-index="${index}" data-copy-label="${esc(label)}">复制</button>
        ${
          canPaste
            ? `<button class="rule-paste-button" type="button" data-paste-category="${esc(category)}" data-paste-id="${esc(id)}" data-paste-index="${index}">粘贴</button>`
            : ""
        }
      </span>`;
  }

  function renderAdvancedRules() {
    state.rules ||= emptyAdvancedRules();
    state.slotRules ||= [];
    const periodsOption = (selected) =>
      optionMarkup(
        Array.from({ length: state.meta.periodsPerDay }, (_, index) => ({
          value: index,
          label: `第 ${index + 1} 节`,
        })),
        selected,
      );
    const dayOption = (selected) =>
      optionMarkup(
        state.meta.days.map((day, index) => ({ value: index, label: day })),
        selected,
      );
    const subjectOption = (selected, ids = null) =>
      optionMarkup(
        state.subjects
          .filter((subject) => !ids || ids.has(subject.id))
          .map((subject) => ({ value: subject.id, label: subject.name })),
        selected,
      );
    const strengthOption = (selected) =>
      optionMarkup(
        [
          { value: "soft", label: "尽量（补充条件）" },
          { value: "hard", label: "必须（硬性）" },
        ],
        selected,
      );

    // User-added weekday rules (moved from the subject table).
    const weekdayRules = state.rules.weekdayRules || [];
    $("#weekdayRuleList").innerHTML = weekdayRules.length
      ? weekdayRules
          .map((rule, ruleIndex) => {
            const subject =
              state.subjects.find((item) => item.id === rule.subjectId) ||
              state.subjects[0];
            const dayChips = state.meta.days
              .map((day, dayIndex) => {
                const blocked = (rule.blockedDays || []).includes(dayIndex);
                const preferred = (rule.preferredDays || []).includes(dayIndex);
                const avoid = (rule.avoidDays || []).includes(dayIndex);
                const stateClass = blocked
                  ? " is-blocked"
                  : preferred
                    ? " is-preferred"
                    : avoid
                      ? " is-avoid"
                      : "";
                const stateText = blocked
                  ? " 禁"
                  : preferred
                    ? " 排"
                    : avoid
                      ? " 避"
                      : "";
                return `<button type="button" class="rule-chip${stateClass}" data-cycle-weekday-rule="${dayIndex}" data-rule-id="${esc(rule.id)}">${esc(day.replace("周", ""))}${stateText}</button>`;
              })
              .join("");
            return `
              <div class="builder-row" data-rule-kind="weekday" data-rule-id="${esc(rule.id)}">
                <select data-weekday-subject="${esc(rule.id)}" aria-label="星期规则科目">${subjectOption(rule.subjectId)}</select>
                <div class="rule-chips">${dayChips}</div>
                ${ruleActionButtons("weekday", ruleIndex, rule.id, `${subject?.name || "课程"}·星期规则`)}
                <button class="icon-button" type="button" data-remove-advanced="${esc(rule.id)}" aria-label="删除星期规则">×</button>
              </div>`;
          })
          .join("")
      : emptyRuleMarkup("需要时再添加。例如：某学科星期三尽量不排，或星期五尽量排。");

    // Fixed / required / forbidden / free slot arrangements.
    $("#slotRuleList").innerHTML = state.slotRules.length
      ? state.slotRules
          .map((rule) => {
            const grade =
              state.grades.find((item) => item.id === rule.gradeId) ||
              state.grades[0];
            const scopeOptions = optionMarkup(
              [
                { value: "school", label: "全校" },
                { value: "grade", label: "整个年级" },
                { value: "class", label: "某个班级" },
              ],
              rule.scope,
            );
            const gradeOptions = optionMarkup(
              state.grades.map((item) => ({ value: item.id, label: item.name })),
              rule.gradeId || grade?.id,
            );
            const classOptions = grade
              ? optionMarkup(
                  Array.from({ length: grade.classCount }, (_, index) => ({
                    value: index + 1,
                    label: `${index + 1}班`,
                  })),
                  rule.classNumber || 1,
                )
              : "";
            const actionOptions = optionMarkup(
              [
                { value: "require", label: "一定排课程" },
                { value: "forbid", label: "一定不排某课程" },
                { value: "free", label: "不排课（空课）" },
              ],
              rule.action,
            );
            return `
              <div class="builder-row slot-rule-row" data-rule-kind="slot" data-rule-id="${esc(rule.id)}">
                <select data-rule-field="scope" aria-label="安排范围">${scopeOptions}</select>
                ${
                  rule.scope !== "school"
                    ? `<select data-rule-field="gradeId" aria-label="年级">${gradeOptions}</select>`
                    : ""
                }
                ${
                  rule.scope === "class"
                    ? `<select data-rule-field="classNumber" aria-label="班级">${classOptions}</select>`
                    : ""
                }
                <select data-rule-field="dayIndex" aria-label="星期">${dayOption(rule.dayIndex)}</select>
                <select data-rule-field="periodStart" aria-label="开始节次">${periodsOption(rule.periodStart)}</select>
                <span class="range-separator">至</span>
                <select data-rule-field="periodEnd" aria-label="结束节次">${periodsOption(rule.periodEnd)}</select>
                <select data-rule-field="action" aria-label="安排方式">${actionOptions}</select>
                ${
                  rule.action !== "free"
                    ? `<select data-rule-field="subjectId" aria-label="课程">${subjectOption(rule.subjectId)}</select>`
                    : '<span class="builder-placeholder">不排任何课程</span>'
                }
                ${ruleActionButtons("slotRules", state.slotRules.indexOf(rule), rule.id, "固定与空课安排")}
                <button class="icon-button" type="button" data-remove-advanced="${esc(rule.id)}" aria-label="删除安排">×</button>
              </div>`;
          })
          .join("")
      : emptyRuleMarkup("还没有固定或空课安排。例如：全校周五最后一节固定上班会。");

    // Consecutive two-period blocks.
    $("#consecutiveRuleList").innerHTML = state.rules.consecutiveBlocks.length
      ? state.rules.consecutiveBlocks
          .map((rule) => {
            const grade =
              state.grades.find((item) => item.id === rule.gradeId) ||
              state.grades[0];
            const gradeOptions = optionMarkup(
              state.grades.map((item) => ({ value: item.id, label: item.name })),
              rule.gradeId,
            );
            const classOptions = optionMarkup(
              [
                { value: 0, label: "全部班级" },
                ...(grade
                  ? Array.from({ length: grade.classCount }, (_, index) => ({
                      value: index + 1,
                      label: `${index + 1}班`,
                    }))
                  : []),
              ],
              rule.classNumber || 0,
            );
            const countOptions = optionMarkup(
              [1, 2, 3, 4].map((number) => ({
                value: number,
                label: `${number} 次（每次两节）`,
              })),
              rule.count || 1,
            );
            return `
              <div class="builder-row" data-rule-kind="consecutive" data-rule-id="${esc(rule.id)}">
                <select data-rule-field="gradeId" aria-label="年级">${gradeOptions}</select>
                <select data-rule-field="classNumber" aria-label="班级范围">${classOptions}</select>
                <select data-rule-field="subjectId" aria-label="课程">${subjectOption(rule.subjectId)}</select>
                <select data-rule-field="count" aria-label="连堂次数">${countOptions}</select>
                ${ruleActionButtons("consecutiveBlocks", state.rules.consecutiveBlocks.indexOf(rule), rule.id, "固定连堂")}
                <button class="icon-button" type="button" data-remove-advanced="${esc(rule.id)}" aria-label="删除连堂">×</button>
              </div>`;
          })
          .join("")
      : emptyRuleMarkup("还没有连堂安排。例如：某班语文每周安排 1 次两节连排。");

    // Time-segment limits.
    $("#timeLimitRuleList").innerHTML = state.rules.timeLimits.length
      ? state.rules.timeLimits
          .map((rule) => {
            const scopeOptions = optionMarkup(
              [
                { value: "class", label: "班级" },
                { value: "subject", label: "课程" },
                { value: "teacher", label: "教师" },
              ],
              rule.scope,
            );
            let targets = [];
            if (rule.scope === "class") targets = allClassOptions();
            else if (rule.scope === "subject") {
              targets = state.subjects.map((item) => ({ value: item.id, label: item.name }));
            } else {
              targets = state.teachers.map((item) => ({ value: item.id, label: item.name }));
            }
            if (!targets.some((item) => item.value === rule.targetId) && targets[0]) {
              rule.targetId = targets[0].value;
            }
            const dayModeOptions = optionMarkup(
              [
                { value: "daily", label: "每天" },
                { value: "specific", label: "指定星期" },
                { value: "weekly", label: "整周合计" },
              ],
              rule.dayMode,
            );
            const modeOptions = optionMarkup(
              [
                { value: "max", label: "最多" },
                { value: "min", label: "最少" },
                { value: "exact", label: "正好" },
              ],
              rule.mode,
            );
            return `
              <div class="builder-row time-limit-row" data-rule-kind="timeLimit" data-rule-id="${esc(rule.id)}">
                <select data-rule-field="scope" aria-label="对象类型">${scopeOptions}</select>
                <select data-rule-field="targetId" aria-label="限制对象">${optionMarkup(targets, rule.targetId)}</select>
                <select data-rule-field="dayMode" aria-label="星期范围">${dayModeOptions}</select>
                ${
                  rule.dayMode === "specific"
                    ? `<select data-rule-field="dayIndex" aria-label="星期">${dayOption(rule.dayIndex)}</select>`
                    : ""
                }
                <select data-rule-field="periodStart" aria-label="开始节次">${periodsOption(rule.periodStart)}</select>
                <span class="range-separator">至</span>
                <select data-rule-field="periodEnd" aria-label="结束节次">${periodsOption(rule.periodEnd)}</select>
                <select data-rule-field="mode" aria-label="条件">${modeOptions}</select>
                <input class="advanced-number" data-rule-field="count" type="number" min="0" max="${state.meta.periodsPerDay * 40}" value="${Number(rule.count) || 0}" aria-label="节数">
                <span class="builder-unit">节</span>
                ${ruleActionButtons("timeLimits", state.rules.timeLimits.indexOf(rule), rule.id, "时间段限制")}
                <button class="icon-button" type="button" data-remove-advanced="${esc(rule.id)}" aria-label="删除时间段限制">×</button>
              </div>`;
          })
          .join("")
      : emptyRuleMarkup("例如：全校数学每天上午最多 1 节，或某教师整周下午至少 4 节。");

    // Parallel-class same-day / different-day rules.
    $("#parallelDayRuleList").innerHTML = state.rules.parallelDays.length
      ? state.rules.parallelDays
          .map((rule) => {
            const gradeOptions = optionMarkup(
              state.grades.map((item) => ({ value: item.id, label: item.name })),
              rule.gradeId,
            );
            const relationshipOptions = optionMarkup(
              [
                { value: "same", label: "同一天上" },
                { value: "different", label: "不同天上" },
              ],
              rule.relationship,
            );
            return `
              <div class="builder-row" data-rule-kind="parallelDays" data-rule-id="${esc(rule.id)}">
                <select data-rule-field="gradeId" aria-label="平行年级">${gradeOptions}</select>
                <select data-rule-field="subjectId" aria-label="课程">${subjectOption(rule.subjectId)}</select>
                <select data-rule-field="relationship" aria-label="上课日关系">${relationshipOptions}</select>
                <select data-rule-field="strength" aria-label="规则强度">${strengthOption(rule.strength)}</select>
                ${ruleActionButtons("parallelDays", state.rules.parallelDays.indexOf(rule), rule.id, "平行班上课日")}
                <button class="icon-button" type="button" data-remove-advanced="${esc(rule.id)}" aria-label="删除平行班规则">×</button>
              </div>`;
          })
          .join("")
      : emptyRuleMarkup("例如：三年级英语平行班尽量同一天上，或必须不同天。");

    // Teacher mutual exclusion.
    $("#teacherMutexRuleList").innerHTML = state.rules.teacherMutexGroups.length
      ? state.rules.teacherMutexGroups
          .map(
            (group) => `
              <div class="builder-row chip-builder-row" data-rule-kind="teacherMutex" data-rule-id="${esc(group.id)}">
                <div class="builder-chips">
                  ${state.teachers
                    .map(
                      (teacher) =>
                        `<button type="button" class="teacher-pick${group.teacherIds.includes(teacher.id) ? " is-selected" : ""}" data-toggle-mutex-teacher="${esc(teacher.id)}">${esc(teacher.name)}</button>`,
                    )
                    .join("")}
                </div>
                ${ruleActionButtons("teacherMutexGroups", state.rules.teacherMutexGroups.indexOf(group), group.id, "教师互斥")}
                <button class="icon-button" type="button" data-remove-advanced="${esc(group.id)}" aria-label="删除教师互斥组">×</button>
              </div>`,
          )
          .join("")
      : emptyRuleMarkup("选择两位或以上教师，他们不会在同一节同时上课。");

    // Subject mutual exclusion and forbidden adjacency.
    $("#subjectMutexRuleList").innerHTML = state.rules.subjectMutex.length
      ? state.rules.subjectMutex
          .map(
            (rule) => `
              <div class="builder-row chip-builder-row" data-rule-kind="subjectMutex" data-rule-id="${esc(rule.id)}">
                <div class="builder-chips">
                  ${state.subjects
                    .map(
                      (subject) =>
                        `<button type="button" class="teacher-pick${rule.subjectIds.includes(subject.id) ? " is-selected" : ""}" data-toggle-mutex-subject="${esc(subject.id)}">${esc(subject.name)}</button>`,
                    )
                    .join("")}
                </div>
                <select data-rule-field="strength" aria-label="规则强度">${strengthOption(rule.strength)}</select>
                ${ruleActionButtons("subjectMutex", state.rules.subjectMutex.indexOf(rule), rule.id, "科目互斥")}
                <button class="icon-button" type="button" data-remove-advanced="${esc(rule.id)}" aria-label="删除科目互斥">×</button>
              </div>`,
          )
          .join("")
      : emptyRuleMarkup("同一天尽量不安排所选的全部课程。");
    $("#adjacentRuleList").innerHTML = state.rules.forbiddenAdjacency.length
      ? state.rules.forbiddenAdjacency
          .map(
            (rule) => `
              <div class="builder-row" data-rule-kind="forbiddenAdjacency" data-rule-id="${esc(rule.id)}">
                <select data-rule-field="beforeSubjectId" aria-label="前一科">${subjectOption(rule.beforeSubjectId)}</select>
                <span class="builder-text">后面不紧接</span>
                <select data-rule-field="afterSubjectId" aria-label="后一科">${subjectOption(rule.afterSubjectId)}</select>
                <select data-rule-field="strength" aria-label="规则强度">${strengthOption(rule.strength)}</select>
                ${ruleActionButtons("forbiddenAdjacency", state.rules.forbiddenAdjacency.indexOf(rule), rule.id, "禁止相邻")}
                <button class="icon-button" type="button" data-remove-advanced="${esc(rule.id)}" aria-label="删除禁止相邻">×</button>
              </div>`,
          )
          .join("")
      : emptyRuleMarkup("例如：体育后面尽量不紧接数学。");
  }

  function renderAll() {
    updateHeader();
    $("#schoolNameInput").value = state.meta.schoolName;
    $("#termNameInput").value = state.meta.termName;
    renderDayPicker();
    renderAfternoonSelect();
    renderWeekPreview();
    renderGrades();
    renderCourseMatrix();
    renderCoverage();
    renderTeachers();
    renderRoomManager();
    renderConstraints();
    renderAdvancedRules();
    renderRuleClipboard();
    updateSidebar();
  }

  function validateStepOne(showMessage = true) {
    if (!state.meta.days.length) {
      if (showMessage) {
        toast("请至少选择一个上课日。", "error");
        goToStep(1);
      }
      return false;
    }
    return true;
  }

  function validateStepTwo(showMessage = true) {
    if (!state.grades.length) {
      if (showMessage) {
        toast("请至少添加一个年级。", "error");
        goToStep(2);
      }
      return false;
    }
    if (!state.subjects.length) {
      if (showMessage) {
        toast("请至少添加一门课程。", "error");
        goToStep(2);
      }
      return false;
    }
    const slots = state.meta.days.length * state.meta.periodsPerDay;
    let total = 0;
    for (const grade of state.grades) {
      const gradeTotal = gradeHoursTotal(grade.id);
      total += gradeTotal;
      if (gradeTotal > slots) {
        if (showMessage) {
          toast(`${grade.name}每班每周 ${gradeTotal} 节，超过可排的 ${slots} 节。`, "error");
          goToStep(2);
        }
        return false;
      }
    }
    if (total <= 0) {
      if (showMessage) {
        toast("请至少为一门课程填写每周节数。", "error");
        goToStep(2);
      }
      return false;
    }
    return true;
  }

  function validateStepThree(showMessage = true) {
    const coverage = getCoverage();
    if (!coverage.required.length) return validateStepTwo(showMessage);
    if (coverage.missing.length || coverage.duplicates) {
      if (showMessage) {
        const parts = [];
        if (coverage.missing.length) parts.push(`${coverage.missing.length} 项还没有教师`);
        if (coverage.duplicates) parts.push(`${coverage.duplicates} 项重复安排了教师`);
        toast(`任课还没有配好：${parts.join("，")}。`, "error");
        goToStep(3);
      }
      return false;
    }
    return true;
  }

  function goToStep(step, { skipValidation = false } = {}) {
    if (step === 5 && !result) {
      toast("请先完成“开始智能排课”，再查看课表结果。", "error");
      return;
    }
    if (!skipValidation) {
      if (step >= 2 && !validateStepOne(true)) return;
      if (step >= 3 && !validateStepTwo(true)) return;
      if (step >= 4 && !validateStepThree(true)) return;
    }
    if (step === 3) {
      // Recompute from the current teacher records whenever this page is
      // entered so the coverage banner can never show an old count.
      renderCoverage();
      renderTeachers();
      updateSidebar();
    }
    currentStep = step;
    $$(".step-panel").forEach((panel) => {
      const active = Number(panel.dataset.step) === step;
      panel.hidden = !active;
      panel.classList.toggle("is-active", active);
    });
    $$(".nav-item").forEach((item) => {
      item.classList.toggle("is-active", Number(item.dataset.step) === step);
    });
    const nav = $("#stepNav");
    const activeNav = $(`.nav-item[data-step="${step}"]`, nav);
    if (activeNav && nav.scrollWidth > nav.clientWidth) {
      nav.scrollTo({
        left: Math.max(0, activeNav.offsetLeft - (nav.clientWidth - activeNav.offsetWidth) / 2),
        behavior: "smooth",
      });
    }
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function buildPayload() {
    const periods = state.meta.periodsPerDay;
    const days = state.meta.days.length;
    return {
      meta: {
        schoolName: state.meta.schoolName.trim(),
        termName: state.meta.termName.trim(),
        days: [...state.meta.days],
        periodsPerDay: periods,
        afternoonStart: state.meta.afternoonStart,
      },
      grades: state.grades.map((grade) => ({
        id: grade.id,
        name: grade.name.trim(),
        classCount: grade.classCount,
      })),
      subjects: state.subjects.map((subject) => ({
        id: subject.id,
        name: subject.name.trim(),
        color: subject.color,
      })),
      hours: clone(state.hours),
      constraints: clone(state.constraints),
      rooms: clone(state.rooms || []),
      teachers: state.teachers.map((teacher) => ({
        id: teacher.id,
        name: teacher.name.trim(),
        preferences: clone(
          teacher.preferences || {
            maxConsecutive: 0,
            preferConsecutive: false,
            preferLunchBreak: false,
          },
        ),
        unavailable: teacher.unavailable
          .map((key) => {
            const [dayIndex, periodIndex] = key.split("-").map(Number);
            return dayIndex * periods + periodIndex;
          })
          .filter((slot) => Number.isInteger(slot) && slot >= 0 && slot < periods * days),
        assignments: teacher.assignments.map((assignment) => ({
          subjectId: assignment.subjectId,
          gradeId: assignment.gradeId,
          classNumbers: [...assignment.classNumbers],
        })),
      })),
      rules: clone(state.rules || emptyAdvancedRules()),
      slotRules: clone(state.slotRules || []),
    };
  }

  function toast(message, type = "info", duration = 3600) {
    const root = $("#toastRoot");
    const element = document.createElement("div");
    element.className = `toast${type === "error" ? " is-error" : type === "success" ? " is-success" : ""}`;
    element.textContent = message;
    while (root.children.length >= 3) root.firstElementChild.remove();
    root.appendChild(element);
    setTimeout(() => {
      element.style.opacity = "0";
      element.style.transform = "translateY(6px)";
      setTimeout(() => element.remove(), 220);
    }, duration);
  }

  function askConfirm({ title, text, okText = "确认", danger = true, onConfirm }) {
    confirmAction = onConfirm;
    $("#confirmTitle").textContent = title;
    $("#confirmText").textContent = text;
    const ok = $("#confirmOkButton");
    ok.textContent = okText;
    ok.classList.toggle("danger-button", danger);
    $("#confirmCancelButton").hidden = false;
    $("#confirmModal").hidden = false;
  }

  function showAlert(title, messages, onClose = null) {
    confirmAction = onClose;
    $("#confirmTitle").textContent = title;
    $("#confirmText").textContent = Array.isArray(messages) ? messages.join("\n") : messages;
    const ok = $("#confirmOkButton");
    ok.textContent = "知道了";
    ok.classList.remove("danger-button");
    $("#confirmCancelButton").hidden = true;
    $("#confirmModal").hidden = false;
  }

  function closeConfirm() {
    $("#confirmModal").hidden = true;
    confirmAction = null;
  }

  function findGrade(id) {
    return state.grades.find((grade) => grade.id === id);
  }

  function findSubject(id) {
    return state.subjects.find((subject) => subject.id === id);
  }

  function addGrade() {
    const baseNames = ["一年级", "二年级", "三年级", "四年级", "五年级", "六年级"];
    const used = new Set(state.grades.map((grade) => grade.name));
    let name = baseNames.find((candidate) => !used.has(candidate));
    if (!name) {
      let number = state.grades.length + 1;
      while (used.has(`年级${number}`)) number += 1;
      name = `年级${number}`;
    }
    const grade = { id: uid("g"), name, classCount: 2 };
    state.grades.push(grade);
    state.hours[grade.id] = Object.fromEntries(
      state.subjects.map((subject) => [subject.id, 0]),
    );
    commit();
  }

  function deleteGrade(gradeId) {
    const grade = findGrade(gradeId);
    if (!grade) return;
    askConfirm({
      title: `删除“${grade.name}”？`,
      text: `该年级的班级、课时以及教师在这几个班的任课安排都会一并删除。`,
      okText: "删除年级",
      onConfirm: () => {
        state.grades = state.grades.filter((item) => item.id !== gradeId);
        delete state.hours[gradeId];
        for (const teacher of state.teachers) {
          teacher.assignments = teacher.assignments.filter(
            (assignment) => assignment.gradeId !== gradeId,
          );
        }
        cleanupAdvancedRules();
        commit();
      },
    });
  }

  function changeClassCount(gradeId, delta) {
    const grade = findGrade(gradeId);
    if (!grade) return;
    const next = Math.max(1, Math.min(40, grade.classCount + delta));
    if (next === grade.classCount) return;
    grade.classCount = next;
    for (const teacher of state.teachers) {
      for (const assignment of teacher.assignments) {
        if (assignment.gradeId !== gradeId) continue;
        assignment.classNumbers = assignment.classNumbers
          .filter((number) => number <= next)
          .sort((a, b) => a - b);
      }
      teacher.assignments = teacher.assignments.filter(
        (assignment) => assignment.classNumbers.length > 0,
      );
    }
    cleanupAdvancedRules();
    commit();
  }

  function addSubject() {
    const used = new Set(state.subjects.map((subject) => subject.name));
    let name = "新课程";
    let number = 2;
    while (used.has(name)) {
      name = `新课程${number}`;
      number += 1;
    }
    const palette = SUBJECT_LIBRARY.map((item) => item.color);
    const subject = {
      id: uid("s"),
      name,
      color: palette[state.subjects.length % palette.length],
    };
    state.subjects.push(subject);
    state.constraints[subject.id] = {
      blockedPeriods: [],
      blockedDays: [],
      maxPerDay: 1,
      preferredPeriods: [],
      avoidPeriods: [],
      preferredDays: [],
      avoidDays: [],
      roomIds: [],
    };
    for (const grade of state.grades) {
      if (!state.hours[grade.id]) state.hours[grade.id] = {};
      state.hours[grade.id][subject.id] = 0;
    }
    commit({ focus: `[data-subject-name="${CSS.escape(subject.id)}"]` });
  }

  function deleteSubject(subjectId) {
    const subject = findSubject(subjectId);
    if (!subject) return;
    askConfirm({
      title: `删除“${subject.name}”？`,
      text: "各年级该课程的周课时、排课规则和教师任课安排都会一并删除。",
      okText: "删除课程",
      onConfirm: () => {
        state.subjects = state.subjects.filter((item) => item.id !== subjectId);
        delete state.constraints[subjectId];
        for (const grade of state.grades) {
          if (state.hours[grade.id]) delete state.hours[grade.id][subjectId];
        }
        for (const teacher of state.teachers) {
          teacher.assignments = teacher.assignments.filter(
            (assignment) => assignment.subjectId !== subjectId,
          );
        }
        cleanupAdvancedRules();
        commit();
      },
    });
  }

  function getMissingGroups() {
    const coverage = getCoverage();
    const groups = new Map();
    for (const item of coverage.missing) {
      const key = `${item.grade.id}::${item.subject.id}`;
      if (!groups.has(key)) {
        groups.set(key, {
          grade: item.grade,
          subject: item.subject,
          numbers: [],
        });
      }
      groups.get(key).numbers.push(item.number);
    }
    return groups;
  }

  function fillMissingTeachers() {
    const groups = getMissingGroups();
    if (!groups.size) {
      const coverage = getCoverage();
      toast(
        coverage.duplicates
          ? "未分配的课程已经没有了，但还有重复分配，请编辑对应教师。"
          : "所有课程都已经分配教师。",
        coverage.duplicates ? "error" : "success",
      );
      return;
    }
    const existingNames = new Set(state.teachers.map((teacher) => teacher.name));
    for (const group of groups.values()) {
      let name = `待定·${group.grade.name}${group.subject.name}教师`;
      let suffix = 2;
      while (existingNames.has(name)) {
        name = `待定·${group.grade.name}${group.subject.name}教师${suffix}`;
        suffix += 1;
      }
      existingNames.add(name);
      state.teachers.push({
        id: uid("t"),
        name,
        unavailable: [],
        assignments: [
          {
            subjectId: group.subject.id,
            gradeId: group.grade.id,
            classNumbers: Array.from(new Set(group.numbers)).sort((a, b) => a - b),
          },
        ],
      });
    }
    commit();
    toast(`已为 ${groups.size} 组未分配课程创建待定教师，可随时点编辑替换姓名。`, "success");
  }

  function openTeacherModal(teacherId = null) {
    editingTeacherId = teacherId;
    const existing = teacherId
      ? state.teachers.find((teacher) => teacher.id === teacherId)
      : null;
    const mergedAssignments = [];
    if (existing) {
      for (const assignment of existing.assignments) {
        const match = mergedAssignments.find(
          (item) =>
            item.subjectId === assignment.subjectId &&
            item.gradeId === assignment.gradeId,
        );
        if (match) {
          match.classNumbers = Array.from(
            new Set([...match.classNumbers, ...assignment.classNumbers]),
          ).sort((a, b) => a - b);
        } else {
          mergedAssignments.push({
            ...assignment,
            classNumbers: [...assignment.classNumbers],
          });
        }
      }
    }
    teacherDraft = existing
      ? {
          id: existing.id,
          name: existing.name,
          unavailable: [...existing.unavailable],
          preferences: {
            maxConsecutive: 0,
            preferConsecutive: false,
            preferLunchBreak: false,
            ...(existing.preferences || {}),
          },
          assignments: mergedAssignments.map((assignment) => ({
            ...assignment,
            _key: assignmentKey++,
          })),
        }
      : {
          id: null,
          name: "",
          unavailable: [],
          preferences: {
            maxConsecutive: 0,
            preferConsecutive: false,
            preferLunchBreak: false,
          },
          assignments: [],
        };
    $("#teacherModalTitle").textContent = existing ? "编辑教师" : "添加教师";
    $("#teacherNameInput").value = teacherDraft.name;
    $("#teacherMaxConsecutive").value = String(teacherDraft.preferences.maxConsecutive || 0);
    $("#teacherPreferConsecutive").checked = Boolean(
      teacherDraft.preferences.preferConsecutive,
    );
    $("#teacherPreferLunch").checked = Boolean(
      teacherDraft.preferences.preferLunchBreak,
    );
    const firstGradeWithCourses =
      state.grades.find((grade) =>
        state.subjects.some(
          (subject) => Number(state.hours?.[grade.id]?.[subject.id] || 0) > 0,
        ),
      ) || state.grades[0];
    teacherPickerState = {
      gradeId: firstGradeWithCourses?.id || null,
      classNumber: 1,
    };
    teacherDraftDirty = false;
    $("#teacherModalDiscard").disabled = true;
    renderAssignmentPicker();
    renderUnavailableGrid();
    $("#teacherModal").hidden = false;
    setTimeout(() => $("#teacherNameInput").focus(), 30);
  }

  function closeTeacherModal() {
    $("#teacherModal").hidden = true;
    teacherDraft = null;
    editingTeacherId = null;
    teacherDraftDirty = false;
    $("#teacherModalDiscard").disabled = true;
  }

  function markTeacherDraftDirty() {
    teacherDraftDirty = true;
    $("#teacherModalDiscard").disabled = false;
  }

  function closeTeacherModalWithSave() {
    if (!$("#teacherModal").hidden && teacherDraftDirty) {
      if (!persistTeacherDraft()) return;
    } else {
      closeTeacherModal();
    }
  }

  function discardTeacherDraft() {
    if (!teacherDraftDirty) {
      closeTeacherModal();
      return;
    }
    askConfirm({
      title: "放弃本次修改？",
      text: "刚填写的任课、排课偏好和不可排时段都不会保存，任课页面仍保持修改前的状态。",
      okText: "放弃修改",
      onConfirm: () => closeTeacherModal(),
    });
  }

  function isDraftCourseAssigned(subjectId, gradeId, classNumber) {
    if (!teacherDraft) return false;
    return teacherDraft.assignments.some(
      (assignment) =>
        assignment.subjectId === subjectId &&
        assignment.gradeId === gradeId &&
        assignment.classNumbers.includes(classNumber),
    );
  }

  function isCourseAssignedToOtherTeacher(subjectId, gradeId, classNumber) {
    return state.teachers.some(
      (teacher) =>
        teacher.id !== editingTeacherId &&
        teacher.assignments.some(
          (assignment) =>
            assignment.subjectId === subjectId &&
            assignment.gradeId === gradeId &&
            assignment.classNumbers.includes(classNumber),
        ),
    );
  }

  function addDraftCourse(subjectId, gradeId, classNumber, allClasses = false) {
    const grade = findGrade(gradeId);
    if (!teacherDraft || !grade) return;
    const numbers = allClasses
      ? Array.from({ length: grade.classCount }, (_, index) => index + 1)
      : [classNumber];
    let assignment = teacherDraft.assignments.find(
      (item) => item.subjectId === subjectId && item.gradeId === gradeId,
    );
    if (!assignment) {
      assignment = {
        subjectId,
        gradeId,
        classNumbers: [],
        _key: assignmentKey++,
      };
      teacherDraft.assignments.push(assignment);
    }
    for (const number of numbers) {
      if (!assignment.classNumbers.includes(number)) {
        assignment.classNumbers.push(number);
      }
    }
    assignment.classNumbers.sort((a, b) => a - b);
    markTeacherDraftDirty();
    renderAssignmentPicker();
  }

  function removeDraftCourse(subjectId, gradeId, classNumber) {
    if (!teacherDraft) return;
    teacherDraft.assignments = teacherDraft.assignments
      .map((assignment) => {
        if (
          assignment.subjectId !== subjectId ||
          assignment.gradeId !== gradeId
        ) {
          return assignment;
        }
        return {
          ...assignment,
          classNumbers: assignment.classNumbers.filter(
            (number) => number !== classNumber,
          ),
        };
      })
      .filter((assignment) => assignment.classNumbers.length > 0);
    markTeacherDraftDirty();
    renderAssignmentPicker();
  }

  function teacherDraftWeeklyLoad() {
    let total = 0;
    let pairs = 0;
    const classKeys = new Set();
    for (const assignment of teacherDraft?.assignments || []) {
      const hours = Number(
        state.hours?.[assignment.gradeId]?.[assignment.subjectId] || 0,
      );
      const numbers = Array.from(new Set(assignment.classNumbers));
      pairs += numbers.length;
      total += hours * numbers.length;
      for (const number of numbers) {
        classKeys.add(`${assignment.gradeId}::${number}`);
      }
    }
    return { total, pairs, classes: classKeys.size };
  }

  function renderAssignmentPicker() {
    if (!teacherDraft) return;
    const gradeTabs = $("#teacherGradeTabs");
    const classTabs = $("#teacherClassTabs");
    const coursePicker = $("#teacherCoursePicker");
    const assignedList = $("#assignedCourseList");

    const gradesWithCourses = state.grades.filter((grade) =>
      state.subjects.some(
        (subject) => Number(state.hours?.[grade.id]?.[subject.id] || 0) > 0,
      ),
    );
    if (
      !teacherPickerState.gradeId ||
      !gradesWithCourses.some((grade) => grade.id === teacherPickerState.gradeId)
    ) {
      teacherPickerState.gradeId = gradesWithCourses[0]?.id || null;
    }
    const grade = findGrade(teacherPickerState.gradeId);
    if (
      !grade ||
      !Number.isInteger(teacherPickerState.classNumber) ||
      teacherPickerState.classNumber < 1 ||
      teacherPickerState.classNumber > grade.classCount
    ) {
      teacherPickerState.classNumber = 1;
    }

    gradeTabs.innerHTML = gradesWithCourses.length
      ? gradesWithCourses
          .map(
            (item) =>
              `<button type="button" class="picker-tab${item.id === teacherPickerState.gradeId ? " is-selected" : ""}" data-pick-grade="${esc(item.id)}">${esc(item.name)}</button>`,
          )
          .join("")
      : '<span style="font-size:11px;color:var(--muted)">还没有填写课程周课时</span>';
    classTabs.innerHTML = grade
      ? Array.from({ length: grade.classCount }, (_, index) => index + 1)
          .map(
            (number) =>
              `<button type="button" class="picker-tab${number === teacherPickerState.classNumber ? " is-selected" : ""}" data-pick-class="${number}">${number}班</button>`,
          )
          .join("")
      : "";

    if (!grade) {
      coursePicker.innerHTML = emptyRuleMarkup("请先在第 2 步设置年级和课程课时。");
    } else {
      const offered = state.subjects.filter(
        (subject) => Number(state.hours?.[grade.id]?.[subject.id] || 0) > 0,
      );
      const unassigned = offered.filter(
        (subject) =>
          !isDraftCourseAssigned(
            subject.id,
            grade.id,
            teacherPickerState.classNumber,
          ) &&
          !isCourseAssignedToOtherTeacher(
            subject.id,
            grade.id,
            teacherPickerState.classNumber,
          ),
      );
      coursePicker.innerHTML = unassigned.length
        ? unassigned
            .map((subject) => {
              const hours = Number(state.hours?.[grade.id]?.[subject.id] || 0);
              const remainingClasses = Array.from(
                { length: grade.classCount },
                (_, index) => index + 1,
              ).filter(
                (number) =>
                  !isDraftCourseAssigned(subject.id, grade.id, number) &&
                  !isCourseAssignedToOtherTeacher(subject.id, grade.id, number),
              ).length;
              return `
                <div class="course-pick-card">
                  <button type="button" class="course-pick-main" data-add-draft-course="${esc(subject.id)}">
                    <strong>${esc(subject.name)}</strong>
                    <small>${hours} 节/周</small>
                  </button>
                  ${
                    remainingClasses > 1
                      ? `<button type="button" class="course-pick-all" data-add-draft-course-all="${esc(subject.id)}" title="添加到本年级所有未安排的班级">全部班级</button>`
                      : ""
                  }
                </div>`;
            })
            .join("")
        : emptyRuleMarkup(
            "这个班开设的课程都已经有任课教师，或已经安排给当前教师了。",
          );
    }

    const assignedGroups = [];
    for (const gradeItem of state.grades) {
      for (let number = 1; number <= gradeItem.classCount; number += 1) {
        const subjects = state.subjects.filter((subject) =>
          isDraftCourseAssigned(subject.id, gradeItem.id, number),
        );
        if (!subjects.length) continue;
        assignedGroups.push(`
          <div class="assigned-group">
            <strong>${esc(gradeItem.name)}${number}班</strong>
            ${subjects
              .map(
                (subject) =>
                  `<span class="assigned-chip">${esc(subject.name)} · ${Number(state.hours?.[gradeItem.id]?.[subject.id] || 0)}节 <button type="button" data-remove-draft-course="${esc(subject.id)}" data-grade-id="${esc(gradeItem.id)}" data-class-number="${number}" aria-label="移除${esc(gradeItem.name)}${number}班${esc(subject.name)}">×</button></span>`,
              )
              .join("")}
          </div>`);
      }
    }
    assignedList.innerHTML = assignedGroups.length
      ? assignedGroups.join("")
      : emptyRuleMarkup("还没有安排任课。请在上方依次选择年级、班级和课程。");
    const load = teacherDraftWeeklyLoad();
    $("#teacherDraftLoad").textContent = String(load.total);
    $("#teacherDraftLoadDetail").textContent =
      `${load.classes} 个班 · ${load.pairs} 项班级任课`;
  }

  function renderUnavailableGrid() {
    const grid = $("#teacherUnavailableGrid");
    const { days, periodsPerDay } = state.meta;
    const html = ['<div class="unavailable-head">星期</div>'];
    for (let period = 0; period < periodsPerDay; period += 1) {
      html.push(`<div class="unavailable-head">第${period + 1}节</div>`);
    }
    for (let day = 0; day < days.length; day += 1) {
      html.push(`<div class="unavailable-day">${esc(days[day])}</div>`);
      for (let period = 0; period < periodsPerDay; period += 1) {
        const key = `${day}-${period}`;
        const blocked = teacherDraft.unavailable.includes(key);
        html.push(
          `<button type="button" class="unavailable-cell${blocked ? " is-blocked" : ""}" data-unavailable="${key}" aria-pressed="${blocked}" aria-label="${esc(days[day])}第${period + 1}节${blocked ? "不可排" : "可排"}">${blocked ? "禁" : "可"}</button>`,
        );
      }
    }
    grid.innerHTML = `<div class="unavailable-grid" style="grid-template-columns:46px repeat(${periodsPerDay}, minmax(38px, 1fr))">${html.join("")}</div>`;
  }

  function persistTeacherDraft() {
    if (!teacherDraft) return false;
    const name = $("#teacherNameInput").value.trim();
    if (!name) {
      toast("请填写教师姓名。", "error");
      $("#teacherNameInput").focus();
      return false;
    }
    const mergedAssignments = [];
    for (const { subjectId, gradeId, classNumbers } of teacherDraft.assignments) {
      const grade = findGrade(gradeId);
      const allowed = grade
        ? Array.from({ length: grade.classCount }, (_, index) => index + 1)
        : [];
      const cleanNumbers = Array.from(new Set(classNumbers))
        .filter((number) => allowed.includes(number))
        .sort((a, b) => a - b);
      if (!cleanNumbers.length) continue;
      const existingRow = mergedAssignments.find(
        (item) => item.subjectId === subjectId && item.gradeId === gradeId,
      );
      if (existingRow) {
        existingRow.classNumbers = Array.from(
          new Set([...existingRow.classNumbers, ...cleanNumbers]),
        ).sort((a, b) => a - b);
      } else {
        mergedAssignments.push({ subjectId, gradeId, classNumbers: cleanNumbers });
      }
    }
    const assignments = mergedAssignments;
    teacherDraft.preferences = {
      maxConsecutive: Math.max(
        0,
        Number($("#teacherMaxConsecutive").value) || 0,
      ),
      preferConsecutive: $("#teacherPreferConsecutive").checked,
      preferLunchBreak: $("#teacherPreferLunch").checked,
    };
    const cleaned = {
      id: editingTeacherId || uid("t"),
      name,
      unavailable: Array.from(new Set(teacherDraft.unavailable)).sort((a, b) => {
        const [dayA, periodA] = a.split("-").map(Number);
        const [dayB, periodB] = b.split("-").map(Number);
        return dayA - dayB || periodA - periodB;
      }),
      preferences: {
        ...teacherDraft.preferences,
      },
      assignments,
    };
    if (editingTeacherId) {
      const index = state.teachers.findIndex((teacher) => teacher.id === editingTeacherId);
      if (index >= 0) state.teachers[index] = cleaned;
    } else {
      state.teachers.push(cleaned);
    }
    const wasEditing = Boolean(editingTeacherId);
    closeTeacherModal();
    commit();
    toast(wasEditing ? "教师信息已更新。" : "教师已添加。", "success");
    return true;
  }

  function saveTeacherDraft(event) {
    event.preventDefault();
    persistTeacherDraft();
  }

  function deleteTeacher(teacherId) {
    const teacher = state.teachers.find((item) => item.id === teacherId);
    if (!teacher) return;
    askConfirm({
      title: `删除“${teacher.name}”？`,
      text: "删除后，这位老师的任课范围需要重新分配给其他教师。",
      okText: "删除教师",
      onConfirm: () => {
        state.teachers = state.teachers.filter((item) => item.id !== teacherId);
        cleanupAdvancedRules();
        commit();
      },
    });
  }

  function showSolvingOverlay() {
    $("#solvingOverlay").hidden = false;
    $("#solvingTitle").textContent = "正在编排全校课表";
    $(".solving-steps").hidden = false;
    const stages = $$(".solving-steps span");
    let active = 0;
    const messages = [
      "正在检查各科周课时、任课覆盖和禁排规则……",
      "正在为每个班级搭建无冲突的课表框架……",
      "正在协调跨班教师，消除撞课与时段冲突……",
      "正在分散同科课程，优化老师与学生的节奏……",
    ];
    stages.forEach((stage, index) => stage.classList.toggle("is-active", index === 0));
    $("#solvingMessage").textContent = messages[0];
    clearInterval(solvingStageTimer);
    solvingStageTimer = setInterval(() => {
      active = Math.min(3, active + 1);
      stages.forEach((stage, index) => stage.classList.toggle("is-active", index <= active));
      $("#solvingMessage").textContent = messages[active];
    }, 950);
  }

  function hideSolvingOverlay() {
    clearInterval(solvingStageTimer);
    $("#solvingOverlay").hidden = true;
  }

  async function runSchedule() {
    if (!validateStepOne(true) || !validateStepTwo(true) || !validateStepThree(true)) {
      return;
    }
    persistNow();
    showSolvingOverlay();
    const minimumOverlay = new Promise((resolve) => setTimeout(resolve, 650));
    try {
      const payload = buildPayload();
      payload.timeLimit = 8;
      payload.seed = Date.now() % 2147483647;
      const [response] = await Promise.all([
        fetch("/api/schedule", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        }),
        minimumOverlay,
      ]);
      let data;
      try {
        data = await response.json();
      } catch (_error) {
        throw new Error("本地排课服务返回了无法识别的内容，请重新启动软件后再试。");
      }
      hideSolvingOverlay();
      if (!response.ok || !data.success) {
        const errors = Array.isArray(data.errors) && data.errors.length
          ? data.errors
          : ["没有找到满足全部条件的课表，请检查规则后重试。"];
        showAlert("暂时无法生成课表", errors);
        return;
      }
      result = data;
      automaticResult = clone(data);
      adjustMode = false;
      adjustSelectedSlot = null;
      adjustHistory = [];
      adjustRedo = [];
      importBaselineViolations = [];
      activeResultTab = "class";
      $("#resultNavItem").classList.remove("is-locked");
      renderResults();
      goToStep(5, { skipValidation: true });
      toast(
        `排课完成：共 ${data.stats.lessons} 节课，所有硬性条件均已满足。`,
        "success",
        4500,
      );
    } catch (error) {
      hideSolvingOverlay();
      showAlert("无法连接排课服务", [
        error.message || "请确认启动窗口仍在运行，然后刷新页面重试。",
      ]);
    }
  }

  async function fileToBase64(file) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = "";
    const chunkSize = 0x8000;
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
    }
    return btoa(binary);
  }

  function showImportOverlay(filename) {
    clearInterval(solvingStageTimer);
    $("#solvingTitle").textContent = "正在读取现有课表";
    $("#solvingMessage").textContent = `正在识别《${filename}》中的班级、课程、教师和节次……`;
    $(".solving-steps").hidden = true;
    $("#solvingOverlay").hidden = false;
  }

  async function importExistingTimetable(file) {
    if (!file) return;
    if (!/\.(xlsx|xlsm)$/i.test(file.name)) {
      showAlert("文件格式不支持", [
        "请选择 .xlsx 或 .xlsm 格式的 Excel 课表。",
        "旧版 .xls 文件可以在 Excel 或 WPS 中另存为 .xlsx 后再导入。",
      ]);
      return;
    }
    if (file.size > 15 * 1024 * 1024) {
      showAlert("文件过大", ["课表文件超过 15 MB，请检查是否选错了文件。"]);
      return;
    }
    showImportOverlay(file.name);
    const minimumOverlay = new Promise((resolve) => setTimeout(resolve, 420));
    try {
      const contentBase64 = await fileToBase64(file);
      const [response] = await Promise.all([
        fetch("/api/import-timetable", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ filename: file.name, contentBase64 }),
        }),
        minimumOverlay,
      ]);
      let data;
      try {
        data = await response.json();
      } catch (_error) {
        throw new Error("导入服务返回了无法识别的内容，请重新启动软件后再试。");
      }
      hideSolvingOverlay();
      if (!response.ok || !data.success) {
        showAlert(
          "无法导入这份课表",
          Array.isArray(data.errors) && data.errors.length
            ? data.errors
            : ["没有识别到符合格式的课表，请检查表格布局。"],
        );
        return;
      }
      const importedState = normaliseState(data.state);
      if (!importedState || !data.result?.classes?.length) {
        throw new Error("导入结果不完整，请检查文件后重试。");
      }
      state = importedState;
      setCurrentArchiveId(null);
      isDemoLoaded = false;
      result = data.result;
      automaticResult = clone(result);
      activeResultTab = "class";
      adjustMode = false;
      adjustSelectedSlot = null;
      adjustHistory = [];
      adjustRedo = [];
      $("#demoBanner").hidden = true;
      $("#resultNavItem").classList.remove("is-locked");
      refreshImportBaseline();
      persistNow();
      renderAll();
      renderResults();
      goToStep(5, { skipValidation: true });
      const warningCount = Number(result.importInfo?.warnings?.length || 0);
      toast(
        warningCount
          ? `课表已导入，并有 ${warningCount} 项需要核对，详见“排课质量报告”。`
          : `课表已导入：共 ${result.stats.classes} 个班级、${result.stats.lessons} 节课。`,
        "success",
        4800,
      );
    } catch (error) {
      hideSolvingOverlay();
      showAlert("无法导入课表", [
        error.message || "请确认启动窗口仍在运行，然后重新选择文件。",
      ]);
    } finally {
      $("#importTimetableInput").value = "";
    }
  }

  function renderStats() {
    const stats = result.stats;
    const conflictCount = Number(stats.hardConflicts || 0);
    const elapsed =
      stats.solveMs < 1000
        ? `${stats.solveMs} 毫秒`
        : `${(stats.solveMs / 1000).toFixed(1)} 秒`;
    if (result.imported) {
      const importedName = result.importInfo?.filename
        ? `《${result.importInfo.filename}》`
        : "Excel 课表";
      $("#resultTitle").textContent = `${result.term || "本学期"}课表已导入`;
      const conflictText = conflictCount
        ? `，原课表还有 ${conflictCount} 处冲突待手动调整`
        : "，未发现教师撞课";
      const manualText = stats.manualEdits
        ? `，已完成 ${stats.manualEdits} 次手动调课`
        : "";
      $("#resultSubtitle").textContent =
        `已从${importedName}读取 ${stats.classes} 个班级、${stats.teachers} 位教师、${stats.lessons} 节课${conflictText}${manualText}。可直接查看、调课或重新导出。`;
    } else {
      $("#resultTitle").textContent = `${result.term || "本学期"}课表已编排完成`;
      const manualText = stats.manualEdits
        ? `，其中 ${stats.manualEdits} 次手动调课已通过冲突检查`
        : "";
      $("#resultSubtitle").textContent =
        `${result.school || "全校"}共 ${stats.classes} 个班级、${stats.teachers} 位教师，所有硬性条件均已满足${manualText}，可以继续查看或导出。`;
    }
    $("#statsStrip").innerHTML = `
      <div class="stat-card"><strong>${stats.lessons}</strong><span>每周总课时</span></div>
      <div class="stat-card"><strong>${stats.classes}</strong><span>班级数量</span></div>
      <div class="stat-card"><strong>${stats.teachers}</strong><span>参与教师</span></div>
      <div class="stat-card ${conflictCount ? "is-bad" : "is-good"}"><strong>${conflictCount}</strong><span>硬性条件冲突</span></div>
      <div class="stat-card"><strong>${esc(result.imported ? "Excel 导入" : elapsed)}</strong><span>${result.imported ? "课表来源" : "本次排课用时"}</span></div>`;
  }

  function renderClassOptions() {
    const select = $("#classSelect");
    select.innerHTML = result.classes
      .map(
        (item) =>
          `<option value="${esc(item.id)}">${esc(item.name)}</option>`,
      )
      .join("");
    renderClassTimetable();
  }

  function renderTeacherOptions() {
    const select = $("#teacherSelect");
    const teachers = result.teachers.filter(
      (teacher) => Object.keys(result.teacherSchedules?.[teacher.id] || {}).length > 0,
    );
    select.innerHTML = teachers
      .map(
        (teacher) =>
          `<option value="${esc(teacher.id)}">${esc(teacher.name)}</option>`,
      )
      .join("");
    renderTeacherTimetable();
  }

  function normaliseEntryAtSlot(entry, slot) {
    return {
      ...entry,
      slot,
      dayIndex: Math.floor(slot / result.periodsPerDay),
      periodIndex: slot % result.periodsPerDay,
    };
  }

  function rebuildResultIndexes() {
    const teacherSchedules = {};
    for (const teacher of result.teachers) teacherSchedules[teacher.id] = {};
    const entries = [];
    for (const classInfo of result.classes) {
      const schedule = result.classSchedules[classInfo.id] || {};
      for (const key of Object.keys(schedule)) {
        const slot = Number(key);
        const entry = normaliseEntryAtSlot(schedule[key], slot);
        schedule[key] = entry;
        teacherSchedules[entry.teacherId] ||= {};
        teacherSchedules[entry.teacherId][key] = entry;
        entries.push(entry);
      }
    }
    result.teacherSchedules = teacherSchedules;
    result.entries = entries;
    result.quality = calculateResultQuality();
  }

  function calculateResultQuality() {
    const periods = result.periodsPerDay;
    let duplicateSubjectDays = 0;
    let maxTeacherRun = 0;
    let longTeacherRuns = 0;
    for (const classInfo of result.classes) {
      const schedule = result.classSchedules[classInfo.id] || {};
      const daily = new Map();
      for (const entry of Object.values(schedule)) {
        const key = `${entry.dayIndex}::${entry.subjectId}`;
        daily.set(key, (daily.get(key) || 0) + 1);
      }
      for (const count of daily.values()) duplicateSubjectDays += Math.max(0, count - 1);
      for (let day = 0; day < result.days.length; day += 1) {
        for (let period = 0; period < periods - 1; period += 1) {
          const left = schedule[String(day * periods + period)];
          const right = schedule[String(day * periods + period + 1)];
          if (left && right && left.subjectId === right.subjectId) duplicateSubjectDays += 1;
        }
      }
    }
    for (const teacher of result.teachers) {
      const schedule = result.teacherSchedules?.[teacher.id] || {};
      let teacherMax = 0;
      for (let day = 0; day < result.days.length; day += 1) {
        let run = 0;
        for (let period = 0; period < periods; period += 1) {
          if (schedule[String(day * periods + period)]) {
            run += 1;
            teacherMax = Math.max(teacherMax, run);
          } else {
            run = 0;
          }
        }
      }
      maxTeacherRun = Math.max(maxTeacherRun, teacherMax);
      longTeacherRuns += Math.max(0, teacherMax - 3);
    }
    return { duplicateSubjectDays, maxTeacherRun, longTeacherRuns };
  }

  function validateAdjustedSchedules(classSchedules) {
    const violations = [];
    const teacherOccupancy = new Map();
    const dailyCounts = new Map();
    const periods = result.periodsPerDay;
    const classById = Object.fromEntries(result.classes.map((item) => [item.id, item]));
    const teacherById = Object.fromEntries(result.teachers.map((item) => [item.id, item]));
    const subjectById = Object.fromEntries(result.subjects.map((item) => [item.id, item]));
    const allEntries = [];

    for (const [classId, schedule] of Object.entries(classSchedules)) {
      const classInfo = classById[classId];
      for (const [key, entry] of Object.entries(schedule)) {
        const slot = Number(key);
        const dayIndex = Math.floor(slot / periods);
        const periodIndex = slot % periods;
        const dayName = result.days[dayIndex] || `第${dayIndex + 1}天`;
        const teacher = teacherById[entry.teacherId];
        const rule = state.constraints?.[entry.subjectId];
        const className = classInfo?.name || entry.className;

        if (rule) {
          if (rule.blockedPeriods.includes(periodIndex)) {
            violations.push(`${className}的${entry.subjectName}不能排在第 ${periodIndex + 1} 节。`);
          }
          if (rule.blockedDays.includes(dayIndex)) {
            violations.push(`${className}的${entry.subjectName}不能排在${dayName}。`);
          }
        }
        if (teacher?.unavailable?.includes(slot)) {
          violations.push(`${entry.teacherName}在${dayName}第 ${periodIndex + 1} 节不可排课。`);
        }

        const lessonKey = `${dayIndex}::${classId}::${entry.subjectId}`;
        const count = (dailyCounts.get(lessonKey) || 0) + 1;
        dailyCounts.set(lessonKey, count);
        if (rule?.maxPerDay && count > rule.maxPerDay && count === rule.maxPerDay + 1) {
          violations.push(
            `${className}的${entry.subjectName}在${dayName}最多排 ${rule.maxPerDay} 节。`,
          );
        }

        const occupiedKey = `${entry.teacherId}::${slot}`;
        allEntries.push({
          classId,
          classInfo,
          entry,
          slot,
          dayIndex,
          periodIndex,
          dayName,
          className,
        });
        if (teacherOccupancy.has(occupiedKey)) {
          const other = teacherOccupancy.get(occupiedKey);
          violations.push(
            `${entry.teacherName}在${dayName}第 ${periodIndex + 1} 节同时有“${other}”和“${className}·${entry.subjectName}”。`,
          );
        } else {
          teacherOccupancy.set(occupiedKey, `${className}·${entry.subjectName}`);
        }
      }
    }

    // Fixed, required, forbidden and free-period rules.
    const ruleApplies = (rule, classInfo) => {
      if (!classInfo || rule.scope === "school") return true;
      if (rule.gradeId !== classInfo.gradeId) return false;
      return rule.scope !== "class" || rule.classNumber === classInfo.classNumber;
    };
    for (const slotRule of state.slotRules || []) {
      for (const classInfo of result.classes) {
        if (!ruleApplies(slotRule, classInfo)) continue;
        const schedule = classSchedules[classInfo.id] || {};
        for (
          let periodIndex = slotRule.periodStart;
          periodIndex <= slotRule.periodEnd;
          periodIndex += 1
        ) {
          const slot = slotRule.dayIndex * periods + periodIndex;
          const entry = schedule[String(slot)];
          const dayName = result.days[slotRule.dayIndex];
          const subject = subjectById[slotRule.subjectId];
          if (slotRule.action === "free" && entry) {
            violations.push(
              `${classInfo.name}在${dayName}第 ${periodIndex + 1} 节被设置为不排课。`,
            );
          } else if (
            slotRule.action === "forbid" &&
            entry?.subjectId === slotRule.subjectId
          ) {
            violations.push(
              `${classInfo.name}在${dayName}第 ${periodIndex + 1} 节被设置为不得排“${subject?.name || "该课程"}”。`,
            );
          } else if (
            slotRule.action === "require" &&
            entry?.subjectId !== slotRule.subjectId
          ) {
            violations.push(
              `${classInfo.name}在${dayName}第 ${periodIndex + 1} 节必须排“${subject?.name || "指定课程"}”。`,
            );
          }
        }
      }
    }

    // Hard time-segment limits.
    for (const limit of state.rules?.timeLimits || []) {
      const matchedEntries = allEntries.filter(
        ({ classInfo, entry, periodIndex }) => {
          if (limit.periodStart > periodIndex || periodIndex > limit.periodEnd) {
            return false;
          }
          if (limit.scope === "class") return classInfo?.id === limit.targetId;
          if (limit.scope === "subject") return entry.subjectId === limit.targetId;
          return entry.teacherId === limit.targetId;
        },
      );
      const checks =
        limit.dayMode === "daily"
          ? result.days.map((_, dayIndex) => ({
              label: `${result.days[dayIndex]} `,
              count: matchedEntries.filter((item) => item.dayIndex === dayIndex).length,
            }))
          : [
              {
                label:
                  limit.dayMode === "specific"
                    ? `${result.days[limit.dayIndex]} `
                    : "整周",
                count:
                  limit.dayMode === "specific"
                    ? matchedEntries.filter((item) => item.dayIndex === limit.dayIndex)
                        .length
                    : matchedEntries.length,
              },
            ];
      for (const check of checks) {
        const failed =
          limit.mode === "max"
            ? check.count > limit.count
            : limit.mode === "min"
              ? check.count < limit.count
              : check.count !== limit.count;
        if (!failed) continue;
        const label =
          limit.scope === "class"
            ? result.classes.find((item) => item.id === limit.targetId)?.name
            : limit.scope === "subject"
              ? subjectById[limit.targetId]?.name
              : teacherById[limit.targetId]?.name;
        violations.push(
          `${label || "限制对象"}在${check.label}未满足时间段“${limit.mode === "max" ? "最多" : limit.mode === "min" ? "最少" : "正好"} ${limit.count} 节”限制（当前 ${check.count} 节）。`,
        );
      }
    }

    // Required consecutive pairs.
    const roomById = Object.fromEntries(
      (state.rooms || []).map((room) => [room.id, room]),
    );
    for (const subject of result.subjects) {
      const selectedRooms = (state.constraints?.[subject.id]?.roomIds || [])
        .map((roomId) => roomById[roomId])
        .filter(Boolean);
      const capacity = selectedRooms.reduce(
        (sum, room) => sum + Number(room.capacity || 0),
        0,
      );
      if (!capacity) continue;
      const slotCounts = new Map();
      for (const item of allEntries) {
        if (item.entry.subjectId !== subject.id) continue;
        slotCounts.set(item.slot, (slotCounts.get(item.slot) || 0) + 1);
      }
      for (const [slot, count] of slotCounts.entries()) {
        if (count > capacity) {
          violations.push(
            `${subject.name}在${formatDayLabel(result.days[Math.floor(slot / periods)])}第 ${slot % periods + 1} 节同时有 ${count} 个班，超过公共场室“${selectedRooms.map((room) => room.name).join("、")}”合计容量 ${capacity}。`,
          );
        }
      }
    }

    // Required consecutive pairs.
    for (const rule of state.rules?.consecutiveBlocks || []) {
      const grade = state.grades.find((item) => item.id === rule.gradeId);
      if (!grade) continue;
      const classNumbers =
        rule.classNumber === 0
          ? Array.from({ length: grade.classCount }, (_, index) => index + 1)
          : [rule.classNumber];
      for (const classNumber of classNumbers) {
        const classId = `${rule.gradeId}::c${classNumber}`;
        const schedule = classSchedules[classId] || {};
        let pairs = 0;
        for (let day = 0; day < result.days.length; day += 1) {
          let run = 0;
          for (let period = 0; period < periods; period += 1) {
            const entry = schedule[String(day * periods + period)];
            if (entry?.subjectId === rule.subjectId) run += 1;
            else {
              pairs += Math.floor(run / 2);
              run = 0;
            }
          }
          pairs += Math.floor(run / 2);
        }
        if (pairs < rule.count) {
          violations.push(
            `${classById[classId]?.name || classId}的“${subjectById[rule.subjectId]?.name}”需要 ${rule.count} 次两节连堂，当前只有 ${pairs} 次。`,
          );
        }
      }
    }

    // Hard parallel-class day relationship.
    for (const rule of state.rules?.parallelDays || []) {
      if (rule.strength !== "hard") continue;
      const grade = state.grades.find((item) => item.id === rule.gradeId);
      if (!grade) continue;
      const classes = Array.from(
        { length: grade.classCount },
        (_, index) => `${rule.gradeId}::c${index + 1}`,
      );
      for (let day = 0; day < result.days.length; day += 1) {
        const present = classes.filter((classId) => {
          const schedule = classSchedules[classId] || {};
          return Array.from({ length: periods }, (_, period) => period).some(
            (period) =>
              schedule[String(day * periods + period)]?.subjectId === rule.subjectId,
          );
        }).length;
        if (
          rule.relationship === "same" &&
          present > 0 &&
          present < classes.length
        ) {
          violations.push(
            `${grade.name}平行班的“${subjectById[rule.subjectId]?.name}”被要求同一天上，但${result.days[day]}只有 ${present}/${classes.length} 个班上课。`,
          );
        }
        if (rule.relationship === "different" && present > 1) {
          violations.push(
            `${grade.name}平行班的“${subjectById[rule.subjectId]?.name}”被要求不同天上，但${result.days[day]}有 ${present} 个班同时上课。`,
          );
        }
      }
    }

    // Hard teacher / subject mutual exclusion and forbidden adjacency.
    for (const group of state.rules?.teacherMutexGroups || []) {
      if (group.teacherIds.length < 2) continue;
      const ids = new Set(group.teacherIds);
      for (let slot = 0; slot < result.days.length * periods; slot += 1) {
        const simultaneous = allEntries.filter(
          (item) => item.slot === slot && ids.has(item.entry.teacherId),
        );
        if (simultaneous.length > 1) {
          violations.push(
            `教师互斥组在${result.days[Math.floor(slot / periods)]}第 ${slot % periods + 1} 节同时有课。`,
          );
        }
      }
    }
    for (const rule of state.rules?.subjectMutex || []) {
      if (rule.strength !== "hard") continue;
      for (const classInfo of result.classes) {
        const schedule = classSchedules[classInfo.id] || {};
        for (let day = 0; day < result.days.length; day += 1) {
          const subjectsToday = new Set(
            Array.from({ length: periods }, (_, period) => period)
              .map((period) => schedule[String(day * periods + period)]?.subjectId)
              .filter(Boolean),
          );
          const present = rule.subjectIds.filter((id) => subjectsToday.has(id));
          if (present.length > 1) {
            violations.push(
              `${classInfo.name}在${result.days[day]}同时安排了互斥课程“${present.map((id) => subjectById[id]?.name).join("、")}”。`,
            );
          }
        }
      }
    }
    for (const rule of state.rules?.forbiddenAdjacency || []) {
      if (rule.strength !== "hard") continue;
      for (const classInfo of result.classes) {
        const schedule = classSchedules[classInfo.id] || {};
        for (let day = 0; day < result.days.length; day += 1) {
          for (let period = 0; period < periods - 1; period += 1) {
            const before = schedule[String(day * periods + period)];
            const after = schedule[String(day * periods + period + 1)];
            if (
              before?.subjectId === rule.beforeSubjectId &&
              after?.subjectId === rule.afterSubjectId
            ) {
              violations.push(
                `${classInfo.name}在${result.days[day]}第 ${period + 1} 节“${subjectById[rule.beforeSubjectId]?.name}”后紧接了“${subjectById[rule.afterSubjectId]?.name}”。`,
              );
            }
          }
        }
      }
    }
    return Array.from(new Set(violations));
  }

  function formatEntryAtSlot(entry, slot) {
    const dayName = result.days[Math.floor(slot / result.periodsPerDay)] || "";
    const period = (slot % result.periodsPerDay) + 1;
    return `${dayName}第 ${period} 节【${entry.subjectName} · ${entry.teacherName}】`;
  }

  function getNewAdjustmentViolations(violations) {
    if (!result?.imported) return violations;
    const allowedExisting = new Map();
    for (const violation of importBaselineViolations) {
      allowedExisting.set(violation, (allowedExisting.get(violation) || 0) + 1);
    }
    return violations.filter((violation) => {
      const remaining = allowedExisting.get(violation) || 0;
      if (remaining > 0) {
        allowedExisting.set(violation, remaining - 1);
        return false;
      }
      return true;
    });
  }

  function refreshImportBaseline() {
    if (!result?.imported) {
      importBaselineViolations = [];
      return;
    }
    importBaselineViolations = validateAdjustedSchedules(result.classSchedules);
    result.stats.hardConflicts = importBaselineViolations.length;
  }

  function buildAdjustmentProposal(sourceSlot, targetSlot) {
    const classId = $("#classSelect").value;
    const classInfo = result.classes.find((item) => item.id === classId);
    const current = result.classSchedules[classId] || {};
    const source = current[String(sourceSlot)];
    const target = current[String(targetSlot)];
    if (!classInfo || !source || sourceSlot === targetSlot) {
      return { valid: false, violations: ["请选择一个已经排有课程的格子开始调课。"] };
    }
    if (source.fixed || target?.fixed) {
      return {
        valid: false,
        violations: [
          "这节课程已被“固定与空课安排”锁定，不能手动移动或互换。请先在第 4 步修改对应安排。",
        ],
      };
    }
    const updatedClass = clone(current);
    if (target) {
      updatedClass[String(targetSlot)] = normaliseEntryAtSlot(source, targetSlot);
      updatedClass[String(sourceSlot)] = normaliseEntryAtSlot(target, sourceSlot);
    } else {
      updatedClass[String(targetSlot)] = normaliseEntryAtSlot(source, targetSlot);
      delete updatedClass[String(sourceSlot)];
    }
    const nextSchedules = clone(result.classSchedules);
    nextSchedules[classId] = updatedClass;
    const violations = getNewAdjustmentViolations(
      validateAdjustedSchedules(nextSchedules),
    );
    let message;
    if (target) {
      message =
        `将进行两节课互换：\n${formatEntryAtSlot(source, sourceSlot)}\n` +
        `↔ ${formatEntryAtSlot(target, targetSlot)}\n\n` +
        `两节课的教师和学生保持不变，只交换上课时段。`;
    } else {
      message =
        `将移动这节课：\n${formatEntryAtSlot(source, sourceSlot)}\n` +
        `→ ${formatEntryAtSlot(source, targetSlot)}\n\n原时段会变成空课。`;
    }
    return {
      valid: violations.length === 0,
      violations,
      classId,
      classSchedules: nextSchedules,
      message,
    };
  }

  function computeAdjustEligibility(sourceSlot) {
    const next = new Map();
    const totalSlots = result.days.length * result.periodsPerDay;
    for (let targetSlot = 0; targetSlot < totalSlots; targetSlot += 1) {
      if (targetSlot === sourceSlot) continue;
      const proposal = buildAdjustmentProposal(sourceSlot, targetSlot);
      next.set(targetSlot, {
        valid: proposal.valid,
        violations: proposal.violations || [],
      });
    }
    adjustEligibility = next;
  }

  function updateAdjustControls() {
    if (!result) return;
    $("#toggleAdjustButton").textContent = adjustMode
      ? "✓ 完成手动调课"
      : "✎ 开启手动调课";
    $("#toggleAdjustButton").classList.toggle("is-active", adjustMode);
    $("#adjustBar").classList.toggle("is-active", adjustMode);
    $("#adjustBarTitle").textContent = adjustMode
      ? "手动调课中：先点一节课，再点目标时段"
      : "想微调这份课表？";
    if (adjustMode && adjustSelectedSlot !== null) {
      let movable = 0;
      let blocked = 0;
      for (const item of adjustEligibility.values()) {
        if (item.valid) movable += 1;
        else blocked += 1;
      }
      const source = result.classSchedules[$("#classSelect").value]?.[
        String(adjustSelectedSlot)
      ];
      $("#adjustBarText").textContent = `已选中${formatEntryAtSlot(source, adjustSelectedSlot)}：绿色格可以移动或互换（${movable} 个），红色格不可调动（${blocked} 个）。`;
    } else {
      $("#adjustBarText").textContent = adjustMode
        ? "先点击一节课，查看它可调动的绿色时段与不可调动的红色时段；也可以直接拖动课程。"
        : "开启手动调课后，可拖动课程或依次点击两个格子进行移动、互换；每次调整都会自动检查冲突。";
    }
    $("#undoAdjustButton").disabled = adjustHistory.length === 0;
    $("#redoAdjustButton").disabled = adjustRedo.length === 0;
    $("#resetAdjustButton").disabled = adjustHistory.length === 0;
    $("#resetAdjustButton").textContent = result.imported
      ? "恢复导入课表"
      : "恢复自动排课";
  }

  function refreshResultAfterAdjustment() {
    if (adjustSelectedSlot === null) adjustEligibility.clear();
    refreshImportBaseline();
    renderStats();
    renderClassTimetable();
    renderTeacherTimetable();
    renderSchoolTimetable();
    renderReport();
  }

  function applyAdjustment(proposal) {
    adjustHistory.push(clone(result));
    if (adjustHistory.length > 20) adjustHistory.shift();
    adjustRedo = [];
    result.classSchedules = proposal.classSchedules;
    result.stats.manualEdits = Number(result.stats.manualEdits || 0) + 1;
    rebuildResultIndexes();
    adjustSelectedSlot = null;
    refreshResultAfterAdjustment();
    toast("调课成功，班级课表、教师课表和导出内容已同步更新。", "success");
  }

  function requestAdjustment(sourceSlot, targetSlot) {
    if (sourceSlot === targetSlot) {
      adjustSelectedSlot = null;
      adjustEligibility.clear();
      renderClassTimetable();
      return;
    }
    const proposal = buildAdjustmentProposal(sourceSlot, targetSlot);
    if (!proposal.valid) {
      adjustSelectedSlot = null;
      adjustEligibility.clear();
      renderClassTimetable();
      showAlert("这样调课会产生冲突", proposal.violations);
      return;
    }
    askConfirm({
      title: "确认这次手动调课",
      text: proposal.message,
      okText: "确认调课",
      danger: false,
      onConfirm: () => applyAdjustment(proposal),
    });
  }

  function undoAdjustment() {
    if (!result || !adjustHistory.length) return;
    adjustRedo.push(clone(result));
    result = adjustHistory.pop();
    adjustSelectedSlot = null;
    refreshResultAfterAdjustment();
    toast("已撤销上一次手动调课。");
  }

  function redoAdjustment() {
    if (!result || !adjustRedo.length) return;
    adjustHistory.push(clone(result));
    result = adjustRedo.pop();
    adjustSelectedSlot = null;
    refreshResultAfterAdjustment();
    toast("已重做手动调课。");
  }

  function resetAutomaticSchedule() {
    if (!result || !automaticResult || !adjustHistory.length) return;
    const imported = Boolean(result.imported);
    askConfirm({
      title: imported ? "恢复导入课表？" : "恢复自动排课结果？",
      text: imported
        ? "所有手动调课都会被撤销，课表恢复到刚从 Excel 导入时的状态。"
        : "所有手动调课都会被撤销，课表恢复到软件刚排完时的状态。",
      okText: imported ? "恢复导入课表" : "恢复自动排课",
      onConfirm: () => {
        result = clone(automaticResult);
        adjustHistory = [];
        adjustRedo = [];
        adjustSelectedSlot = null;
        refreshResultAfterAdjustment();
        toast(
          imported
            ? "已恢复为 Excel 刚导入时的课表。"
            : "已恢复为软件自动排课的结果。",
          "success",
        );
      },
    });
  }

  function renderTimetable(container, schedule, mode) {
    const periods = result.periodsPerDay;
    const morningCount = Math.max(
      0,
      Math.min(periods, result.afternoonStart - 1),
    );
    const afternoonCount = periods - morningCount;
    const bandHead = [];
    if (morningCount) {
      bandHead.push(
        `<th colspan="${morningCount}" class="band-head-cell">上午</th>`,
      );
    }
    if (afternoonCount) {
      bandHead.push(
        `<th colspan="${afternoonCount}" class="band-head-cell is-afternoon">下午</th>`,
      );
    }
    const periodHead = Array.from({ length: periods }, (_, period) => {
      const afternoon = period + 1 >= result.afternoonStart;
      return `<th class="period-head-cell${afternoon ? " is-afternoon" : ""}">${period + 1}</th>`;
    }).join("");
    const head = `
      <tr><th rowspan="2" class="weekday-corner">星期/节次</th>${bandHead.join("")}</tr>
      <tr>${periodHead}</tr>`;
    const rows = result.days
      .map((day, dayIndex) => {
        const cells = Array.from({ length: periods }, (_, periodIndex) => {
          const slot = dayIndex * periods + periodIndex;
          const entry = schedule[String(slot)];
          const cellAttributes =
            mode === "class"
              ? ` data-slot="${slot}" data-fixed="${entry?.fixed ? "true" : "false"}"`
              : "";
          const cellClasses = [];
          if (!entry) cellClasses.push("is-empty");
          if (mode === "class" && adjustSelectedSlot === slot) {
            cellClasses.push("is-selected-source");
          } else if (
            mode === "class" &&
            adjustMode &&
            adjustSelectedSlot !== null
          ) {
            const eligibility = adjustEligibility.get(slot);
            if (eligibility?.valid) cellClasses.push("is-adjustable-target");
            else cellClasses.push("is-unadjustable-target");
          }
          const classAttribute = cellClasses.length
            ? ` class="${cellClasses.join(" ")}"`
            : "";
          if (!entry) {
            return `<td${classAttribute}${cellAttributes}><span style="color:#b0aaa0">—</span></td>`;
          }
          const subject = result.subjects.find((item) => item.id === entry.subjectId);
          const color = safeColor(subject?.color);
          const primary = entry.subjectName;
          const secondary = mode === "class" ? entry.teacherName : entry.className;
          const draggable =
            mode === "class" && adjustMode && !entry.fixed
              ? ' draggable="true"'
              : "";
          const fixedBadge =
            mode === "class" && entry.fixed
              ? '<span class="fixed-badge" title="已由规则固定，不能手动移动">固定</span>'
              : "";
          return `<td${classAttribute}${cellAttributes}${draggable}><div class="timetable-cell" style="--cell-color:${color}"><strong>${esc(primary)}${fixedBadge}</strong><small>${esc(secondary)}</small></div></td>`;
        }).join("");
        return `<tr><th>${esc(formatDayLabel(day))}</th>${cells}</tr>`;
      })
      .join("");
    const adjusting = mode === "class" && adjustMode ? " is-adjusting" : "";
    container.innerHTML = `<table class="timetable-grid${adjusting}"><thead>${head}</thead><tbody>${rows}</tbody></table>`;
    applyIndividualPrintFit(container, schedule, mode);
  }

  function renderClassTimetable() {
    if (!result) return;
    const classId = $("#classSelect").value;
    const classInfo = result.classes.find((item) => item.id === classId);
    if (!classInfo) return;
    const schedule = result.classSchedules[classId] || {};
    const count = Object.keys(schedule).length;
    $("#classMetaText").textContent = `${result.days.length} 天 · 每周 ${count} 节课`;
    $("#classPrintTitle").innerHTML = buildPrintTitleHtml(
      result.school,
      result.term,
      `${classInfo.name}课表`,
    );
    renderTimetable($("#classTimetable"), schedule, "class");
    updateAdjustControls();
  }

  function renderTeacherTimetable() {
    if (!result) return;
    const teacherId = $("#teacherSelect").value;
    const teacher = result.teachers.find((item) => item.id === teacherId);
    if (!teacher) {
      $("#teacherTimetable").innerHTML =
        '<div class="inline-empty">这位教师暂时没有排课。</div>';
      $("#teacherMetaText").textContent = "0 节课";
      return;
    }
    const schedule = result.teacherSchedules[teacherId] || {};
    const count = Object.keys(schedule).length;
    const pairs = new Map();
    for (const entry of Object.values(schedule)) {
      pairs.set(`${entry.classId}::${entry.subjectId}`, `${entry.className}${entry.subjectName}`);
    }
    $("#teacherMetaText").textContent = `每周 ${count} 节课 · ${pairs.size} 项任课`;
    $("#teacherPrintTitle").innerHTML = buildPrintTitleHtml(
      result.school,
      result.term,
      `${teacher.name}课表`,
    );
    renderTimetable($("#teacherTimetable"), schedule, "teacher");
  }

  function normaliseTermForPrint(term) {
    const raw = String(term || "").trim();
    if (!raw) return "";
    const cn = {
      一: "1", 二: "2", 三: "3", 四: "4", 五: "5",
      六: "6", 七: "7", 八: "8", 九: "9", 十: "10",
    };
    const match = raw.match(
      /^(\d{4})\s*(?:至|～|~|-|—|–)\s*(\d{4})\s*学年度?\s*第?\s*([一二三四五六七八九十\d]+)\s*学期?$/,
    );
    if (match) {
      const number = cn[match[3]] || match[3];
      return `${match[1]}～${match[2]}学年第${number}学期`;
    }
    return raw.replace(/\s+/g, " ");
  }

  function buildPrintTitleHtml(school, term, label) {
    const termText = normaliseTermForPrint(term);
    const schoolText = String(school || "").trim() || "学校名称";
    return `<strong>${esc(`${schoolText}  ${label}`)}</strong><span>${esc(termText)}</span>`;
  }

  function estimatePrintFonts({
    cols,
    rows,
    widthMm,
    heightMm,
    maxMainChars,
    maxMetaChars,
    capMain,
    minMain,
  }) {
    const columnWidth = widthMm / Math.max(1, cols);
    const rowHeight = heightMm / Math.max(1, rows);
    const widthMain = (columnWidth - 1.0) / (Math.max(1, maxMainChars) * 0.3528);
    const widthMeta = (columnWidth - 0.8) / (Math.max(1, maxMetaChars) * 0.36);
    const heightMain = (rowHeight - 0.8) / 0.3528;
    const main = Math.max(
      minMain,
      Math.min(capMain, widthMain, heightMain * 0.82),
    );
    const meta = Math.max(
      4.5,
      Math.min(main * 0.78, widthMeta, heightMain * 0.62),
    );
    return { main, meta };
  }

  function tintColor(hex, ratio = 0.84) {
    const value = safeColor(hex).slice(1);
    const rgb = [0, 2, 4].map((offset) =>
      Math.round(parseInt(value.slice(offset, offset + 2), 16) * (1 - ratio) + 255 * ratio),
    );
    return `rgb(${rgb.join(",")})`;
  }

  function applyIndividualPrintFit(container, schedule, mode) {
    const entries = Object.values(schedule);
    const maxMainChars = Math.max(
      1,
      ...entries.map((entry) => Array.from(entry.subjectName || "").length),
    );
    const maxMetaChars = Math.max(
      1,
      ...entries.map((entry) =>
        Array.from(
          (mode === "teacher" ? entry.className : entry.teacherName) || "",
        ).length
      ),
    );
    const fonts = estimatePrintFonts({
      cols: result.periodsPerDay,
      rows: Math.max(1, result.days.length),
      widthMm: 273,
      heightMm: 138,
      maxMainChars,
      maxMetaChars,
      capMain: 15,
      minMain: 7,
    });
    container.style.setProperty("--print-main-size", `${fonts.main.toFixed(1)}pt`);
    container.style.setProperty("--print-meta-size", `${fonts.meta.toFixed(1)}pt`);
  }

  function renderSchoolTimetable() {
    if (!result) return;
    const periods = result.periodsPerDay;
    const daysCount = result.days.length;
    const subjectById = Object.fromEntries(
      result.subjects.map((subject) => [subject.id, subject]),
    );
    $("#schoolMetaText").textContent =
      `${result.classes.length} 个班级 · ${daysCount} 天 · 每天 ${periods} 节 · 每周 ${result.stats.lessons} 节课 · 打印规格 A3 横向单页`;
    $("#schoolPrintTitle").innerHTML = buildPrintTitleHtml(
      result.school,
      result.term,
      "全校总课表",
    );

    const morningCount = Math.max(
      0,
      Math.min(periods, result.afternoonStart - 1),
    );
    const afternoonCount = periods - morningCount;
    const dayHeader = [
      '<th rowspan="3" class="class-heading">班级</th>',
      ...result.days.map(
        (day) =>
          `<th colspan="${periods}" class="day-header">${esc(formatDayLabel(day))}</th>`,
      ),
    ].join("");
    const bandHeader = [];
    for (let day = 0; day < daysCount; day += 1) {
      if (morningCount > 0) {
        bandHeader.push(
          `<th colspan="${morningCount}" class="band-header">上午</th>`,
        );
      }
      if (afternoonCount > 0) {
        bandHeader.push(
          `<th colspan="${afternoonCount}" class="band-header is-afternoon">下午</th>`,
        );
      }
    }
    const periodHeader = [];
    for (let day = 0; day < daysCount; day += 1) {
      for (let period = 0; period < periods; period += 1) {
        periodHeader.push(
          `<th class="period-header${period + 1 >= result.afternoonStart ? " is-afternoon" : ""}">${period + 1}</th>`,
        );
      }
    }

    let maxSubjectChars = 1;
    let maxTeacherChars = 1;
    const classBlocks = result.classes
      .map((classInfo) => {
        const schedule = result.classSchedules[classInfo.id] || {};
        const courseCells = [];
        const teacherCells = [];
        for (let day = 0; day < daysCount; day += 1) {
          for (let period = 0; period < periods; period += 1) {
            const entry = schedule[String(day * periods + period)];
            if (!entry) {
              courseCells.push('<td class="course-cell empty-reference">／</td>');
              teacherCells.push('<td class="teacher-cell empty-reference"></td>');
              continue;
            }
            maxSubjectChars = Math.max(
              maxSubjectChars,
              Array.from(entry.subjectName || "").length,
            );
            maxTeacherChars = Math.max(
              maxTeacherChars,
              Array.from(entry.teacherName || "").length,
            );
            const color = tintColor(subjectById[entry.subjectId]?.color);
            courseCells.push(
              `<td class="course-cell" style="--cell-bg:${color}">${esc(entry.subjectName)}${entry.fixed ? ' <span class="reference-fixed">固定</span>' : ""}</td>`,
            );
            teacherCells.push(
              `<td class="teacher-cell" style="--cell-bg:${color}">${esc(entry.teacherName)}</td>`,
            );
          }
        }
        return `
          <tr>
            <th rowspan="2" class="class-cell">${esc(classInfo.name)}</th>
            ${courseCells.join("")}
          </tr>
          <tr>${teacherCells.join("")}</tr>`;
      })
      .join("");

    const fonts = estimatePrintFonts({
      cols: 1 + daysCount * periods,
      rows: Math.max(1, result.classes.length * 2),
      widthMm: 396,
      heightMm: 220,
      maxMainChars: maxSubjectChars,
      maxMetaChars: maxTeacherChars,
      capMain: 10.5,
      minMain: 5,
    });
    const container = $("#schoolTimetable");
    container.style.setProperty(
      "--ref-min-width",
      `${Math.max(1100, (1 + daysCount * periods) * 48)}px`,
    );
    container.style.setProperty("--print-main-size", `${fonts.main.toFixed(1)}pt`);
    container.style.setProperty("--print-meta-size", `${fonts.meta.toFixed(1)}pt`);
    container.style.setProperty(
      "--screen-main-size",
      `${Math.max(10, Math.min(13, fonts.main * 1.35)).toFixed(1)}px`,
    );
    container.style.setProperty(
      "--screen-meta-size",
      `${Math.max(8.5, Math.min(10.5, fonts.meta * 1.35)).toFixed(1)}px`,
    );
    container.innerHTML = `
      <table class="reference-grid">
        <thead>
          <tr>${dayHeader}</tr>
          <tr>${bandHeader.join("")}</tr>
          <tr>${periodHeader.join("")}</tr>
        </thead>
        <tbody>${classBlocks}</tbody>
      </table>`;
  }

  function renderReport() {
    const quality = result.quality || {};
    const stats = result.stats;
    const imported = Boolean(result.imported);
    const hardConflicts = Number(stats.hardConflicts || 0);
    const importWarnings = result.importInfo?.warnings || [];
    const ruleRows = result.subjects
      .map((subject) => ({ subject, rule: state.constraints[subject.id] }))
      .filter(
        ({ rule }) =>
          rule &&
          (rule.blockedPeriods?.length ||
            rule.blockedDays?.length ||
            rule.preferredPeriods?.length ||
            rule.avoidPeriods?.length ||
            rule.preferredDays?.length ||
            rule.avoidDays?.length ||
            rule.maxPerDay),
      )
      .map(({ subject, rule }) => {
        const parts = [];
        if (rule.blockedPeriods.length) {
          parts.push(`禁排第 ${rule.blockedPeriods.map((index) => index + 1).join("、")} 节`);
        }
        if (rule.blockedDays.length) {
          parts.push(`禁排 ${rule.blockedDays.map((index) => state.meta.days[index]).join("、")}`);
        }
        if (rule.preferredPeriods?.length) {
          parts.push(`尽量排第 ${rule.preferredPeriods.map((index) => index + 1).join("、")} 节`);
        }
        if (rule.avoidPeriods?.length) {
          parts.push(`尽量避开第 ${rule.avoidPeriods.map((index) => index + 1).join("、")} 节`);
        }
        if (rule.preferredDays?.length) {
          parts.push(`尽量排 ${rule.preferredDays.map((index) => state.meta.days[index]).join("、")}`);
        }
        if (rule.avoidDays?.length) {
          parts.push(`尽量避开 ${rule.avoidDays.map((index) => state.meta.days[index]).join("、")}`);
        }
        if (rule.maxPerDay) parts.push(`每天最多 ${rule.maxPerDay} 节`);
        return `<li><span>${esc(subject.name)}</span><b>${esc(parts.join("；"))}</b></li>`;
      });
    const advanced = state.rules || emptyAdvancedRules();
    const advancedCounts = [
      ["固定与空课", (state.slotRules || []).length],
      ["固定连堂", advanced.consecutiveBlocks?.length || 0],
      ["时间段限制", advanced.timeLimits?.length || 0],
      ["平行班上课日", advanced.parallelDays?.length || 0],
      ["教师互斥", advanced.teacherMutexGroups?.length || 0],
      ["科目互斥", advanced.subjectMutex?.length || 0],
      ["禁止相邻", advanced.forbiddenAdjacency?.length || 0],
    ].filter(([, count]) => count > 0);
    const unmetSoft = result.ruleReport?.unmetSoft || [];
    const unavailableTeacherCount = result.teachers.filter((teacher) => {
      return (teacher.unavailable || []).length > 0;
    }).length;
    const duplicateDays = Number(quality.duplicateSubjectDays || 0);
    const maxRun = Number(quality.maxTeacherRun || 0);
    $("#reportContent").innerHTML = `
      <div class="report-grid">
        <div class="report-card">
          <h3>${imported ? "导入课表核对" : "硬性条件核对"}</h3>
          <ul class="report-list">
            <li><span>同班同节撞课</span><b class="quality-good">0 处</b></li>
            <li><span>同师同节撞课</span><b class="${hardConflicts ? "quality-warn" : "quality-good"}">${hardConflicts} 处</b></li>
            <li><span>各科每周课时误差</span><b class="quality-good">0 节</b></li>
            <li><span>学科禁排 / 每日上限冲突</span><b class="quality-good">0 处</b></li>
            <li><span>教师不可排时段冲突</span><b class="quality-good">0 处</b></li>
          </ul>
        </div>
        <div class="report-card">
          <h3>${imported ? "原课表分布情况" : "自动优化结果"}</h3>
          <ul class="report-list">
            <li><span>同日重复或相邻连排同科</span><b class="${duplicateDays > 6 ? "quality-warn" : "quality-good"}">${duplicateDays} 处</b></li>
            <li><span>教师单日最长连续上课</span><b class="${maxRun > 4 ? "quality-warn" : "quality-good"}">${maxRun} 节</b></li>
            <li><span>教师连续 3 节以上的情况</span><b>${Number(quality.longTeacherRuns || 0)} 处</b></li>
            <li><span>${imported ? "来源工作表" : "排课搜索用时"}</span><b>${esc(imported ? (result.importInfo?.sheetName || "Excel") : `${stats.solveMs} 毫秒`)}</b></li>
            <li><span>手动调课次数</span><b>${Number(stats.manualEdits || 0)} 次</b></li>
          </ul>
          <p>${imported ? "导入课表按原表格保留课程分布，不会擅自重排；手动调课只会阻止新增冲突。" : "“分散课程”和“连续上课”属于优化目标，已尽量改善，但不作为硬性条件；硬性条件均严格满足。"}</p>
        </div>
        <div class="report-card">
          <h3>已生效的学科规则</h3>
          ${
            ruleRows.length
              ? `<ul class="report-list">${ruleRows.join("")}</ul>`
              : `<p>${imported ? "原 Excel 中没有可识别的禁排规则，因此未自动添加限制，避免阻止正常手动调课。" : "本次排课没有设置额外的学科禁排或每日上限。"}</p>`
          }
        </div>
        <div class="report-card">
          <h3>教师时段约束</h3>
          ${
            imported
              ? "<p>导入课表未包含教师不可排时段信息，因此没有额外限制；手动调课时仍会阻止新增教师撞课。</p><p>如需让软件按新的禁排规则重新编课，可返回第 4 步设置规则后点击“开始智能排课”。</p>"
              : `<p>共有 <b>${unavailableTeacherCount}</b> 位教师设置了不可排时段，排课结果已全部避开。其余教师没有额外的不可排限制。</p><p>如果需要调整老师、规则或课时，可返回对应步骤修改；任何修改后需要重新点击“开始智能排课”。</p>`
          }
        </div>
        ${
          imported && importWarnings.length
            ? `<div class="report-card full"><h3>导入时需要核对的内容</h3><ul class="report-list">${importWarnings.map((warning) => `<li><span>${esc(warning)}</span></li>`).join("")}</ul></div>`
            : ""
        }
        ${
          advancedCounts.length || unmetSoft.length
            ? `<div class="report-card full">
                <h3>进阶规则核对</h3>
                ${
                  advancedCounts.length
                    ? `<ul class="report-list">${advancedCounts.map(([label, count]) => `<li><span>${esc(label)}</span><b>已设置 ${count} 条</b></li>`).join("")}</ul>`
                    : ""
                }
                ${
                  unmetSoft.length
                    ? `<h4 style="margin:14px 0 5px;color:#8b6426">以下“尽量”类补充条件未完全满足</h4><ul class="report-list">${unmetSoft.map((item) => `<li><span>${esc(item)}</span></li>`).join("")}</ul>`
                    : '<p style="margin-top:10px" class="quality-good">所有可满足的补充条件与教师偏好均已满足。</p>'
                }
              </div>`
            : ""
        }
      </div>`;
  }

  function renderResults() {
    if (!result) return;
    renderStats();
    renderClassOptions();
    renderTeacherOptions();
    renderSchoolTimetable();
    renderReport();
    switchResultTab(activeResultTab);
  }

  function switchResultTab(tab) {
    activeResultTab = tab;
    $$(".result-tab").forEach((button) => {
      const active = button.dataset.resultTab === tab;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-selected", String(active));
    });
    $$(".result-view").forEach((view) => {
      const active = view.dataset.resultView === tab;
      view.hidden = !active;
      view.classList.toggle("is-active", active);
    });
  }

  async function downloadTeacherWorkbook(templateOnly = false) {
    const label = templateOnly ? "教师任课空白模板" : "教师任课表";
    try {
      const response = await fetch("/api/teachers/export", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...state, templateOnly }),
      });
      if (!response.ok) {
        let message = "导出失败，请重试。";
        try {
          const data = await response.json();
          if (data.errors?.length) message = data.errors[0];
        } catch (_error) {
          // Keep the fallback message.
        }
        throw new Error(message);
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download =
        `${state.meta.schoolName || "学校"}_${state.meta.termName || "学期"}_${label}.xlsx`.replace(
          /[\\/:*?"<>|]/g,
          "_",
        );
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1200);
      toast(`${label}已下载。`, "success");
    } catch (error) {
      showAlert(`无法下载${label}`, [error.message || "请稍后重试。"]);
    }
  }

  function renderTeacherImportPreview() {
    const preview = teacherImportPreview;
    if (!preview) return;
    const summary = preview.summary || {};
    const mergeCoverage = summary.mergeCoverage || {};
    $("#teacherImportSummary").innerHTML = `
      <div class="import-summary-card"><strong>${Number(summary.sourceRows || 0)}</strong><span>有效任课行</span></div>
      <div class="import-summary-card"><strong>${Number(summary.teachers || 0)}</strong><span>教师数量</span></div>
      <div class="import-summary-card"><strong>${Number(summary.newTeachers || 0)}</strong><span>新增教师</span></div>
      <div class="import-summary-card"><strong>${Number(summary.updatedTeachers || 0)}</strong><span>更新教师</span></div>`;
    const blocks = [];
    if (preview.errors?.length) {
      blocks.push(
        `<div class="import-message-card is-error"><h4>发现 ${preview.errors.length} 个错误，请修正 Excel 后再导入</h4><ul>${preview.errors.map((item) => `<li>${esc(item)}</li>`).join("")}</ul></div>`,
      );
    }
    if (preview.warnings?.length) {
      blocks.push(
        `<div class="import-message-card is-warning"><h4>提示（不影响导入）</h4><ul>${preview.warnings.map((item) => `<li>${esc(item)}</li>`).join("")}</ul></div>`,
      );
    }
    const overwriteCoverage = summary.overwriteCoverage || {};
    blocks.push(`
      <div class="import-message-card">
        <h4>导入后任课覆盖预览</h4>
        <ul>
          <li>合并更新：${Number(mergeCoverage.covered || 0)} / ${Number(mergeCoverage.total || 0)} 项已配齐，缺 ${Number(mergeCoverage.missing || 0)} 项${mergeCoverage.duplicates ? `，重复 ${mergeCoverage.duplicates} 项` : ""}。</li>
          <li>覆盖全部：${Number(overwriteCoverage.covered || 0)} / ${Number(overwriteCoverage.total || 0)} 项已配齐，缺 ${Number(overwriteCoverage.missing || 0)} 项。</li>
          <li>合并更新会保留文件中未出现的教师；覆盖全部会清空现有教师及任课后再导入。</li>
        </ul>
      </div>`);
    $("#teacherImportMessages").innerHTML = blocks.join("");
    const hasErrors = Boolean(preview.errors?.length);
    $("#teacherImportMergeButton").disabled = hasErrors;
    $("#teacherImportOverwriteButton").disabled = hasErrors;
  }

  async function previewTeachersImport(file) {
    if (!file) return;
    if (!/\.xlsx$/i.test(file.name)) {
      showAlert("文件格式不支持", ["请选择本软件导出或按模板填写的 .xlsx 教师任课表。"]);
      return;
    }
    if (file.size > 12 * 1024 * 1024) {
      showAlert("文件过大", ["教师任课表超过 12 MB，请检查是否选错文件。"]);
      return;
    }
    showImportOverlay(file.name);
    $("#solvingTitle").textContent = "正在校验教师任课表";
    $("#solvingMessage").textContent = "正在检查教师、年级、班级、课程和不可排时段……";
    try {
      const contentBase64 = await fileToBase64(file);
      const response = await fetch("/api/teachers/import-preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ filename: file.name, contentBase64, state }),
      });
      let data;
      try {
        data = await response.json();
      } catch (_error) {
        throw new Error("导入服务返回了无法识别的内容。");
      }
      hideSolvingOverlay();
      if (!response.ok || (!data.success && !data.summary)) {
        showAlert(
          "无法读取教师任课表",
          data.errors?.length ? data.errors : ["请检查文件是否完整。"],
        );
        return;
      }
      teacherImportPreview = data;
      $("#teacherImportTitle").textContent = `导入预览：${file.name}`;
      renderTeacherImportPreview();
      $("#teacherImportModal").hidden = false;
    } catch (error) {
      hideSolvingOverlay();
      showAlert("无法读取教师任课表", [
        error.message || "请确认本地服务仍在运行后重试。",
      ]);
    } finally {
      $("#importTeachersInput").value = "";
    }
  }

  function closeTeacherImportModal() {
    $("#teacherImportModal").hidden = true;
    teacherImportPreview = null;
  }

  function applyTeacherImport(mode) {
    if (!teacherImportPreview || teacherImportPreview.errors?.length) return;
    const imported =
      mode === "overwrite"
        ? teacherImportPreview.overwriteTeachers
        : teacherImportPreview.mergeTeachers;
    state.teachers = clone(imported || []);
    closeTeacherImportModal();
    cleanupAdvancedRules();
    invalidateResult();
    persistNow();
    renderAll();
    goToStep(3, { skipValidation: true });
    toast(
      mode === "overwrite"
        ? `已按 Excel 覆盖全部教师任课，共 ${state.teachers.length} 位教师。`
        : `已合并更新教师任课，共 ${state.teachers.length} 位教师，可继续手动修改或添加。`,
      "success",
      4800,
    );
  }

  async function downloadExcel() {
    if (!result) return;
    let scope = "school";
    let targetId = null;
    let label = "全校总课表";
    if (activeResultTab === "class") {
      scope = "class";
      targetId = $("#classSelect").value;
      const classInfo = result.classes.find((item) => item.id === targetId);
      label = `${classInfo?.name || "班级"}课表`;
    } else if (activeResultTab === "teacher") {
      scope = "teacher";
      targetId = $("#teacherSelect").value;
      const teacher = result.teachers.find((item) => item.id === targetId);
      label = `${teacher?.name || "教师"}课表`;
    } else if (activeResultTab === "report") {
      toast("当前是排课质量报告，请先切换到班级课表、教师课表或全校课表再导出。", "error", 4500);
      return;
    }
    const button = $("#downloadExcelButton");
    const original = button.innerHTML;
    button.disabled = true;
    button.textContent = "正在生成当前课表…";
    try {
      const response = await fetch("/api/export", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // The flat result fields keep the request compatible with an older
        // already-running backend; the latest backend uses the wrapped
        // scope/targetId fields to export only the current timetable.
        body: JSON.stringify({ ...result, result, scope, targetId }),
      });
      if (!response.ok) {
        let message = "导出失败，请稍后重试。";
        try {
          const data = await response.json();
          if (data.errors?.length) message = data.errors[0];
        } catch (_error) {
          // Keep the friendly fallback message.
        }
        throw new Error(message);
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      const base = `${result.school || "学校"}_${result.term || "学期"}_${label}.xlsx`;
      link.href = url;
      link.download = base.replace(/[\\/:*?"<>|]/g, "_");
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
      toast(`当前${label}已导出。`, "success");
    } catch (error) {
      toast(error.message || "导出失败，请重试。", "error", 4800);
    } finally {
      button.disabled = false;
      button.innerHTML = original;
    }
  }

  function printCurrentTimetable() {
    if (!result) return;
    if (adjustMode) {
      adjustMode = false;
      adjustSelectedSlot = null;
      renderClassTimetable();
    }
    if (activeResultTab === "report") {
      switchResultTab("class");
      setTimeout(() => window.print(), 80);
    } else {
      window.print();
    }
  }

  function exportConfig() {
    const blob = new Blob([JSON.stringify(state, null, 2)], {
      type: "application/json;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    const now = new Date();
    const date = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`;
    link.href = url;
    link.download = `星仔排课备份_${date}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast("配置备份已下载，可在另一台电脑上导入。", "success");
  }

  async function importConfig(file) {
    if (!file) return;
    try {
      const raw = JSON.parse(await file.text());
      const imported = normaliseState(raw);
      if (
        !imported ||
        !Array.isArray(raw.grades) ||
        !Array.isArray(raw.subjects) ||
        !raw.meta ||
        !Array.isArray(raw.meta.days)
      ) {
        throw new Error("这不是有效的星仔排课备份文件。");
      }
      state = imported;
      setCurrentArchiveId(null);
      result = null;
      isDemoLoaded = false;
      $("#demoBanner").hidden = true;
      $("#resultNavItem").classList.add("is-locked");
      currentStep = 1;
      persistNow();
      renderAll();
      goToStep(1, { skipValidation: true });
      toast("备份数据已导入。", "success");
    } catch (error) {
      toast(error.message || "导入失败，请确认文件没有损坏。", "error", 4800);
    } finally {
      $("#importConfigInput").value = "";
    }
  }

  function loadDemo() {
    askConfirm({
      title: "载入示例数据？",
      text: "当前填写的内容会被示例学校的数据替换，建议先点“备份数据”保存。",
      okText: "载入示例",
      danger: false,
      onConfirm: () => {
        state = buildDemoState();
        setCurrentArchiveId(null);
        result = null;
        isDemoLoaded = true;
        $("#demoBanner").hidden = false;
        $("#resultNavItem").classList.add("is-locked");
        currentStep = 1;
        persistNow();
        renderAll();
        goToStep(1, { skipValidation: true });
        toast("示例数据已载入，可以直接点击“开始智能排课”。", "success");
      },
    });
  }

  function resetAll() {
    askConfirm({
      title: "清空并重新填写？",
      text: "学校、年级、课时、教师和规则都会被清空（保留常用课程名称）。建议先备份当前数据。",
      okText: "清空重填",
      onConfirm: () => {
        state = blankState();
        setCurrentArchiveId(null);
        result = null;
        isDemoLoaded = false;
        $("#demoBanner").hidden = true;
        $("#resultNavItem").classList.add("is-locked");
        currentStep = 1;
        persistNow();
        renderAll();
        goToStep(1, { skipValidation: true });
        toast("已清空，可以从基础设置开始填写。", "success");
      },
    });
  }

  function cycleSubjectConstraint(subjectId, kind, index) {
    const rule = state.constraints[subjectId];
    if (!rule) return;
    const keys =
      kind === "period"
        ? ["blockedPeriods", "preferredPeriods", "avoidPeriods"]
        : ["blockedDays", "preferredDays", "avoidDays"];
    const [blockedKey, preferredKey, avoidKey] = keys;
    const wasBlocked = rule[blockedKey].includes(index);
    const wasPreferred = (rule[preferredKey] || []).includes(index);
    const wasAvoid = (rule[avoidKey] || []).includes(index);
    rule[blockedKey] = rule[blockedKey].filter((item) => item !== index);
    rule[preferredKey] = (rule[preferredKey] || []).filter((item) => item !== index);
    rule[avoidKey] = (rule[avoidKey] || []).filter((item) => item !== index);
    if (wasBlocked) {
      rule[preferredKey].push(index);
    } else if (wasPreferred) {
      rule[avoidKey].push(index);
    } else if (!wasAvoid) {
      rule[blockedKey].push(index);
    }
    rule[blockedKey].sort((a, b) => a - b);
    rule[preferredKey].sort((a, b) => a - b);
    rule[avoidKey].sort((a, b) => a - b);
    commit();
  }

  function getAdvancedRuleById(ruleId) {
    for (const kind of [
      "weekdayRules",
      "timeLimits",
      "consecutiveBlocks",
      "parallelDays",
      "teacherMutexGroups",
      "subjectMutex",
      "forbiddenAdjacency",
    ]) {
      const rule = (state.rules?.[kind] || []).find((item) => item.id === ruleId);
      if (rule) return { kind, rule };
    }
    const slotRule = (state.slotRules || []).find((item) => item.id === ruleId);
    return slotRule ? { kind: "slotRules", rule: slotRule } : null;
  }

  function addAdvancedRule(kind) {
    state.rules ||= emptyAdvancedRules();
    state.slotRules ||= [];
    const grade = state.grades[0];
    const active = activeSubjectIds();
    const activeSubjects = state.subjects.filter((subject) => active.has(subject.id));
    const subjectForGrade = (gradeId) =>
      state.subjects.find(
        (subject) => Number(state.hours?.[gradeId]?.[subject.id] || 0) > 0,
      ) || state.subjects[0];
    const requireBasics = () => {
      if (!grade || !state.subjects.length) {
        toast("请先在第 2 步添加年级和课程。", "error");
        return false;
      }
      return true;
    };
    if (kind === "weekday") {
      if (!requireBasics()) return;
      state.rules.weekdayRules.push({
        id: uid("wd"),
        subjectId: subjectForGrade(grade.id).id,
        blockedDays: [],
        preferredDays: [],
        avoidDays: [],
      });
    } else if (kind === "slotRule") {
      if (!requireBasics()) return;
      let dayIndex = state.meta.days.indexOf("周五");
      if (dayIndex < 0) dayIndex = Math.max(0, state.meta.days.length - 1);
      state.slotRules.push({
        id: uid("slot"),
        scope: "class",
        gradeId: grade.id,
        classNumber: 1,
        dayIndex,
        periodStart: state.meta.periodsPerDay - 1,
        periodEnd: state.meta.periodsPerDay - 1,
        action: "require",
        subjectId: subjectForGrade(grade.id).id,
      });
    } else if (kind === "commonClassMeeting") {
      if (!requireBasics()) return;
      const meeting = state.subjects.find((subject) => subject.name.includes("班会"));
      if (!meeting) {
        toast("当前课程中没有“班会”，请先在第 2 步添加后再使用此快捷安排。", "error", 4600);
        return;
      }
      let dayIndex = state.meta.days.indexOf("周五");
      if (dayIndex < 0) dayIndex = Math.max(0, state.meta.days.length - 1);
      state.slotRules.push({
        id: uid("slot"),
        scope: "school",
        gradeId: "",
        classNumber: 0,
        dayIndex,
        periodStart: state.meta.periodsPerDay - 1,
        periodEnd: state.meta.periodsPerDay - 1,
        action: "require",
        subjectId: meeting.id,
      });
    } else if (kind === "consecutive") {
      if (!requireBasics()) return;
      const subject = subjectForGrade(grade.id);
      if (Number(state.hours?.[grade.id]?.[subject.id] || 0) < 2) {
        toast("所选课程每周不足 2 节，无法安排两节连堂。", "error");
        return;
      }
      state.rules.consecutiveBlocks.push({
        id: uid("con"),
        gradeId: grade.id,
        classNumber: 0,
        subjectId: subject.id,
        count: 1,
      });
    } else if (kind === "timeLimit") {
      if (!requireBasics()) return;
      state.rules.timeLimits.push({
        id: uid("lim"),
        scope: "subject",
        targetId: subjectForGrade(grade.id).id,
        dayMode: "daily",
        dayIndex: -1,
        periodStart: 0,
        periodEnd: state.meta.periodsPerDay - 1,
        mode: "max",
        count: 1,
      });
    } else if (kind === "parallelDays") {
      if (!requireBasics()) return;
      state.rules.parallelDays.push({
        id: uid("par"),
        gradeId: grade.id,
        subjectId: subjectForGrade(grade.id).id,
        relationship: "same",
        strength: "soft",
      });
    } else if (kind === "teacherMutex") {
      if (state.teachers.length < 2) {
        toast("至少需要两位教师才能添加教师互斥。", "error");
        return;
      }
      state.rules.teacherMutexGroups.push({
        id: uid("tmx"),
        teacherIds: [state.teachers[0].id, state.teachers[1].id],
      });
    } else if (kind === "subjectMutex") {
      const pool = activeSubjects.length >= 2 ? activeSubjects : state.subjects;
      if (pool.length < 2) {
        toast("至少需要两门课程才能添加科目互斥。", "error");
        return;
      }
      state.rules.subjectMutex.push({
        id: uid("smx"),
        subjectIds: [pool[0].id, pool[1].id],
        strength: "soft",
      });
    } else if (kind === "adjacent") {
      const pool = activeSubjects.length >= 2 ? activeSubjects : state.subjects;
      if (pool.length < 2) {
        toast("至少需要两门课程才能添加禁止相邻。", "error");
        return;
      }
      state.rules.forbiddenAdjacency.push({
        id: uid("adj"),
        beforeSubjectId: pool[0].id,
        afterSubjectId: pool[1].id,
        strength: "soft",
      });
    }
    commit();
  }

  function removeAdvancedRule(ruleId) {
    state.slotRules = (state.slotRules || []).filter((rule) => rule.id !== ruleId);
    for (const kind of [
      "weekdayRules",
      "timeLimits",
      "consecutiveBlocks",
      "parallelDays",
      "teacherMutexGroups",
      "subjectMutex",
      "forbiddenAdjacency",
    ]) {
      state.rules[kind] = (state.rules[kind] || []).filter(
        (rule) => rule.id !== ruleId,
      );
    }
    syncWeekdayConstraints(state.rules, state.constraints);
    commit();
  }

  function toggleAdvancedGroupMember(ruleId, memberId, kind) {
    const group =
      kind === "teacherMutex"
        ? state.rules.teacherMutexGroups.find((item) => item.id === ruleId)
        : state.rules.subjectMutex.find((item) => item.id === ruleId);
    if (!group) return;
    const key = kind === "teacherMutex" ? "teacherIds" : "subjectIds";
    group[key] = group[key].includes(memberId)
      ? group[key].filter((id) => id !== memberId)
      : [...group[key], memberId];
    commit();
  }

  function changeAdvancedRuleField(ruleId, field, value) {
    const found = getAdvancedRuleById(ruleId);
    if (!found) return;
    const { kind, rule } = found;
    if (kind === "slotRules") {
      if (field === "scope") {
        rule.scope = value;
        if (value !== "school" && !findGrade(rule.gradeId)) {
          rule.gradeId = state.grades[0]?.id || "";
        }
        if (value === "class") {
          const grade = findGrade(rule.gradeId);
          rule.classNumber = Math.min(rule.classNumber || 1, grade?.classCount || 1);
        } else {
          rule.classNumber = 0;
        }
      } else if (field === "action") {
        rule.action = value;
        rule.subjectId =
          value === "free"
            ? ""
            : rule.subjectId || activeSubjectIds().values().next().value || state.subjects[0]?.id || "";
      } else if (field === "gradeId") {
        rule.gradeId = value;
        const grade = findGrade(value);
        rule.classNumber = Math.min(rule.classNumber || 1, grade?.classCount || 1);
      } else if (["dayIndex", "classNumber", "periodStart", "periodEnd"].includes(field)) {
        rule[field] = Number(value);
        if (field === "periodStart" && rule.periodEnd < rule.periodStart) {
          rule.periodEnd = rule.periodStart;
        }
        if (field === "periodEnd" && rule.periodEnd < rule.periodStart) {
          rule.periodStart = rule.periodEnd;
        }
      } else {
        rule[field] = value;
      }
    } else if (kind === "timeLimits") {
      if (field === "scope") {
        rule.scope = value;
        if (value === "class") rule.targetId = allClassOptions()[0]?.value || "";
        else if (value === "subject") rule.targetId = state.subjects[0]?.id || "";
        else rule.targetId = state.teachers[0]?.id || "";
      } else if (field === "dayMode") {
        rule.dayMode = value;
        rule.dayIndex =
          value === "specific"
            ? Math.max(0, state.meta.days.length - 1)
            : -1;
      } else if (
        ["dayIndex", "periodStart", "periodEnd", "count"].includes(field)
      ) {
        rule[field] = Math.max(0, Number(value) || 0);
        if (field === "periodStart" && rule.periodEnd < rule.periodStart) {
          rule.periodEnd = rule.periodStart;
        }
        if (field === "periodEnd" && rule.periodEnd < rule.periodStart) {
          rule.periodStart = rule.periodEnd;
        }
      } else if (field === "mode" || field === "targetId") {
        rule[field] = value;
      }
    } else if (kind === "consecutiveBlocks") {
      if (field === "gradeId") {
        rule.gradeId = value;
        rule.classNumber = 0;
        if (Number(state.hours?.[value]?.[rule.subjectId] || 0) <= 0) {
          rule.subjectId =
            state.subjects.find(
              (subject) => Number(state.hours?.[value]?.[subject.id] || 0) > 0,
            )?.id || state.subjects[0]?.id || "";
        }
      } else if (field === "classNumber" || field === "count") {
        rule[field] = Number(value);
      } else {
        rule[field] = value;
      }
    } else if (
      ["parallelDays", "subjectMutex", "forbiddenAdjacency"].includes(kind) &&
      field === "gradeId"
    ) {
      rule.gradeId = value;
      if (
        kind === "parallelDays" &&
        Number(state.hours?.[value]?.[rule.subjectId] || 0) <= 0
      ) {
        rule.subjectId =
          state.subjects.find(
            (subject) => Number(state.hours?.[value]?.[subject.id] || 0) > 0,
          )?.id || state.subjects[0]?.id || "";
      }
    } else {
      rule[field] = value;
    }
    commit();
  }

  function cycleWeekdayRule(ruleId, dayIndex) {
    const rule = (state.rules?.weekdayRules || []).find(
      (item) => item.id === ruleId,
    );
    if (!rule) return;
    rule.blockedDays ||= [];
    rule.preferredDays ||= [];
    rule.avoidDays ||= [];
    const wasBlocked = rule.blockedDays.includes(dayIndex);
    const wasPreferred = rule.preferredDays.includes(dayIndex);
    const wasAvoid = rule.avoidDays.includes(dayIndex);
    rule.blockedDays = rule.blockedDays.filter((day) => day !== dayIndex);
    rule.preferredDays = rule.preferredDays.filter((day) => day !== dayIndex);
    rule.avoidDays = rule.avoidDays.filter((day) => day !== dayIndex);
    if (wasBlocked) rule.preferredDays.push(dayIndex);
    else if (wasPreferred) rule.avoidDays.push(dayIndex);
    else if (!wasAvoid) rule.blockedDays.push(dayIndex);
    rule.blockedDays.sort((a, b) => a - b);
    rule.preferredDays = rule.preferredDays.filter(
      (day) => !rule.blockedDays.includes(day),
    );
    rule.avoidDays = rule.avoidDays.filter(
      (day) =>
        !rule.blockedDays.includes(day) && !rule.preferredDays.includes(day),
    );
    syncWeekdayConstraints(state.rules, state.constraints);
    commit();
  }

  function ruleListForCategory(category) {
    if (category === "slotRules") return state.slotRules || [];
    const map = {
      weekday: "weekdayRules",
      consecutiveBlocks: "consecutiveBlocks",
      timeLimits: "timeLimits",
      parallelDays: "parallelDays",
      teacherMutexGroups: "teacherMutexGroups",
      subjectMutex: "subjectMutex",
      forbiddenAdjacency: "forbiddenAdjacency",
    };
    const key = map[category];
    return key ? state.rules?.[key] || [] : [];
  }

  function copyRuleFromElement(target) {
    const category = target.dataset.copyCategory;
    const sourceId = target.dataset.copyId;
    const sourceIndex = Number(target.dataset.copyIndex);
    const label = target.dataset.copyLabel || "规则";
    let payload = null;
    if (category === "period") {
      const rule = state.constraints[sourceId];
      payload = {
        blockedPeriods: [...(rule?.blockedPeriods || [])],
        preferredPeriods: [...(rule?.preferredPeriods || [])],
        avoidPeriods: [...(rule?.avoidPeriods || [])],
      };
    } else if (category === "room") {
      payload = { roomIds: [...(state.constraints[sourceId]?.roomIds || [])] };
    } else if (category === "maxDay") {
      payload = { maxPerDay: Number(state.constraints[sourceId]?.maxPerDay || 0) };
    } else {
      const rule = ruleListForCategory(category).find((item) => item.id === sourceId);
      if (!rule) return;
      payload = clone(rule);
      delete payload.id;
    }
    ruleClipboard = {
      category,
      sourceId,
      sourceIndex,
      label,
      payload,
    };
    renderConstraints();
    renderAdvancedRules();
    renderRuleClipboard();
    toast(`已复制“${label}”，可粘贴到同栏目的下方规则。`, "info");
  }

  function subjectPayloadIsSame(category, rule, payload) {
    if (category === "period") {
      return JSON.stringify({
        blockedPeriods: rule.blockedPeriods || [],
        preferredPeriods: rule.preferredPeriods || [],
        avoidPeriods: rule.avoidPeriods || [],
      }) === JSON.stringify(payload);
    }
    if (category === "room") {
      return JSON.stringify(rule.roomIds || []) === JSON.stringify(payload.roomIds);
    }
    return Number(rule.maxPerDay || 0) === Number(payload.maxPerDay || 0);
  }

  function subjectRuleHasExisting(category, rule) {
    if (category === "period") {
      return Boolean(
        rule.blockedPeriods?.length ||
          rule.preferredPeriods?.length ||
          rule.avoidPeriods?.length,
      );
    }
    if (category === "room") return Boolean(rule.roomIds?.length);
    return Number(rule.maxPerDay || 0) > 0;
  }

  function applySubjectClipboard(category, targetId, payload) {
    const rule = state.constraints[targetId];
    if (!rule) return;
    if (category === "period") {
      rule.blockedPeriods = [...payload.blockedPeriods];
      rule.preferredPeriods = [...payload.preferredPeriods];
      rule.avoidPeriods = [...payload.avoidPeriods];
    } else if (category === "room") {
      rule.roomIds = [...payload.roomIds];
    } else {
      rule.maxPerDay = Number(payload.maxPerDay || 0);
    }
  }

  function pasteRuleToTarget(category, targetId, targetIndex) {
    if (!ruleClipboard || ruleClipboard.category !== category) return;
    const payload = clone(ruleClipboard.payload);
    if (["period", "room", "maxDay"].includes(category)) {
      applySubjectClipboard(category, targetId, payload);
      ruleClipboard.sourceId = targetId;
      ruleClipboard.sourceIndex = Number(targetIndex);
      commit();
      toast(`已粘贴并覆盖“${ruleClipboard.label}”。`, "success");
      return;
    }
    const list = ruleListForCategory(category);
    const index = Number(targetIndex);
    const existingRule = list[index];
    if (!existingRule || existingRule.id !== targetId) return;
    const pasted = { ...payload, id: existingRule.id };
    list[index] = pasted;
    if (category === "weekday") {
      syncWeekdayConstraints(state.rules, state.constraints);
    }
    ruleClipboard.sourceId = pasted.id;
    ruleClipboard.sourceIndex = index;
    commit();
    toast(`已粘贴并覆盖“${ruleClipboard.label}”。`, "success");
  }

  function pasteRuleNext() {
    const target = getRuleClipboardTarget();
    if (!ruleClipboard || !target) return;
    const category = ruleClipboard.category;
    if (["period", "room", "maxDay"].includes(category)) {
      pasteRuleToTarget(category, target.targetId, ruleClipboard.sourceIndex + 1);
      return;
    }
    if (target.exists) {
      pasteRuleToTarget(
        category,
        target.targetId,
        ruleClipboard.sourceIndex + 1,
      );
    } else {
      const list = ruleListForCategory(category);
      const payload = clone(ruleClipboard.payload);
      const prefixes = {
        weekday: "wd",
        slotRules: "slot",
        consecutiveBlocks: "con",
        timeLimits: "lim",
        parallelDays: "par",
        teacherMutexGroups: "tmx",
        subjectMutex: "smx",
        forbiddenAdjacency: "adj",
      };
      const pasted = { ...payload, id: uid(prefixes[category] || "rule") };
      list.push(pasted);
      if (category === "weekday") {
        syncWeekdayConstraints(state.rules, state.constraints);
      }
      ruleClipboard.sourceId = pasted.id;
      ruleClipboard.sourceIndex = list.length - 1;
      commit();
      toast(`已把“${ruleClipboard.label}”粘贴为新规则。`, "success");
    }
  }

  function setCurrentArchiveId(id) {
    const number = Number(id);
    currentArchiveId =
      Number.isInteger(number) && number > 0 ? number : null;
    try {
      if (currentArchiveId) {
        localStorage.setItem(CURRENT_ARCHIVE_KEY, String(currentArchiveId));
      } else {
        localStorage.removeItem(CURRENT_ARCHIVE_KEY);
      }
    } catch (_error) {
      // Archive association is non-critical if local storage is unavailable.
    }
  }

  function defaultArchiveName() {
    const name = [state.meta.schoolName.trim(), state.meta.termName.trim()]
      .filter(Boolean)
      .join(" ");
    return name || "未命名存档";
  }

  function closeArchiveSaveModal() {
    $("#archiveSaveModal").hidden = true;
  }

  function openArchiveSaveModal() {
    const current = archiveListCache.find(
      (item) => item.id === currentArchiveId,
    );
    $("#archiveNameInput").value = current?.name || defaultArchiveName();
    const info = $("#archiveCurrentInfo");
    if (currentArchiveId) {
      info.hidden = false;
      info.textContent = `当前关联存档 #${currentArchiveId}${current ? `：${current.name}` : ""}。保存会更新这个存档，也可以另存为新存档。`;
      $("#archiveSaveAsNewButton").hidden = false;
      $("#archiveSaveConfirmButton").textContent = "更新当前存档";
    } else {
      info.hidden = true;
      $("#archiveSaveAsNewButton").hidden = true;
      $("#archiveSaveConfirmButton").textContent = "保存到数据库";
    }
    $("#archiveSaveModal").hidden = false;
    setTimeout(() => {
      $("#archiveNameInput").focus();
      $("#archiveNameInput").select();
    }, 30);
  }

  async function saveArchiveToDb(asNew = false) {
    const name = $("#archiveNameInput").value.trim();
    if (!name) {
      toast("请填写存档名称。", "error");
      $("#archiveNameInput").focus();
      return;
    }
    const button = asNew
      ? $("#archiveSaveAsNewButton")
      : $("#archiveSaveConfirmButton");
    const original = button.textContent;
    button.disabled = true;
    button.textContent = "正在保存…";
    try {
      const response = await fetch("/api/archives/save", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: asNew ? null : currentArchiveId,
          name,
          state,
          result,
        }),
      });
      const data = await response.json();
      if (!response.ok || !data.success) {
        throw new Error(data.errors?.[0] || "保存到本地数据库失败。");
      }
      const archive = data.archive;
      setCurrentArchiveId(archive.id);
      const index = archiveListCache.findIndex((item) => item.id === archive.id);
      if (index >= 0) archiveListCache[index] = archive;
      else archiveListCache.unshift(archive);
      closeArchiveSaveModal();
      const status = $("#saveStatus");
      status.innerHTML = "<i></i>已保存到数据库";
      status.classList.remove("is-saving");
      toast(`已保存到本机数据库：${archive.name}`, "success", 4200);
    } catch (error) {
      showAlert("无法保存到本地数据库", [
        error.message || "请确认本地服务仍在运行后重试。",
      ]);
    } finally {
      button.disabled = false;
      button.textContent = original;
    }
  }

  function closeArchiveOpenModal() {
    $("#archiveOpenModal").hidden = true;
  }

  function formatArchiveTime(value) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value || "");
    return date.toLocaleString("zh-CN", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  }

  function renderArchiveList() {
    const list = $("#archiveList");
    if (!archiveListCache.length) {
      list.innerHTML =
        '<div class="inline-empty">本地数据库里还没有存档。点击右上角“保存”可以把当前数据正式保存到这里。</div>';
      return;
    }
    list.innerHTML = archiveListCache
      .map((archive) => {
        const isCurrent = archive.id === currentArchiveId;
        const context = [archive.schoolName, archive.termName]
          .filter(Boolean)
          .join(" · ");
        return `
          <article class="archive-card${isCurrent ? " is-current" : ""}">
            <div class="archive-card-copy">
              <strong>${esc(archive.name)}${isCurrent ? "（当前）" : ""}</strong>
              <span>${esc(context || "未填写学校与学期")} ｜ ${archive.classCount} 个班 · ${archive.teacherCount} 位教师 ｜ ${archive.hasResult ? "含课表结果" : "仅配置草稿"} ｜ 更新于 ${esc(formatArchiveTime(archive.updatedAt))}</span>
            </div>
            <div class="archive-card-actions">
              <button class="secondary-button small" type="button" data-load-archive="${archive.id}">打开</button>
              <button class="ghost-button small" type="button" data-delete-archive="${archive.id}">删除</button>
            </div>
          </article>`;
      })
      .join("");
  }

  async function openArchiveModal() {
    $("#archiveOpenModal").hidden = false;
    $("#archiveList").innerHTML =
      '<div class="inline-empty">正在读取本地数据库…</div>';
    try {
      const [archivesResponse, healthResponse] = await Promise.all([
        fetch("/api/archives", { cache: "no-store" }),
        fetch("/api/health", { cache: "no-store" }),
      ]);
      const archivesData = await archivesResponse.json();
      if (!archivesResponse.ok || !archivesData.success) {
        throw new Error(archivesData.errors?.[0] || "无法读取存档列表。");
      }
      archiveListCache = archivesData.archives || [];
      if (healthResponse.ok) {
        const health = await healthResponse.json();
        archiveDbPath = health.dbPath || "";
      }
      renderArchiveList();
      $("#archiveDbPath").textContent = archiveDbPath
        ? `数据库文件：${archiveDbPath}`
        : "";
    } catch (error) {
      $("#archiveList").innerHTML = `<div class="inline-empty">${esc(error.message || "无法读取本地存档。")}</div>`;
    }
  }

  async function loadArchiveById(archiveId) {
    try {
      const response = await fetch(
        `/api/archives/load?id=${encodeURIComponent(archiveId)}`,
        { cache: "no-store" },
      );
      const data = await response.json();
      if (!response.ok || !data.success) {
        throw new Error(data.errors?.[0] || "无法打开这个存档。");
      }
      const importedState = normaliseState(data.archive.state);
      if (!importedState) throw new Error("存档数据不完整。");
      state = importedState;
      isDemoLoaded = false;
      $("#demoBanner").hidden = true;
      setCurrentArchiveId(data.archive.id);
      result =
        data.archive.result && data.archive.result.success
          ? data.archive.result
          : null;
      automaticResult = result ? clone(result) : null;
      adjustMode = false;
      adjustSelectedSlot = null;
      adjustHistory = [];
      adjustRedo = [];
      importBaselineViolations = [];
      persistNow();
      renderAll();
      closeArchiveOpenModal();
      if (result) {
        activeResultTab = "class";
        $("#resultNavItem").classList.remove("is-locked");
        renderResults();
        goToStep(5, { skipValidation: true });
        toast(`已打开存档“${data.archive.name}”及保存的课表。`, "success");
      } else {
        $("#resultNavItem").classList.add("is-locked");
        goToStep(1, { skipValidation: true });
        toast(`已打开存档“${data.archive.name}”的配置草稿。`, "success");
      }
    } catch (error) {
      showAlert("无法打开存档", [error.message || "请稍后重试。"]);
    }
  }

  function deleteArchiveById(archiveId) {
    const archive = archiveListCache.find((item) => item.id === Number(archiveId));
    if (!archive) return;
    askConfirm({
      title: `删除存档“${archive.name}”？`,
      text: "该操作会从本地 SQLite 数据库中永久删除这个存档；当前页面中的草稿不会自动清空。",
      okText: "删除存档",
      onConfirm: async () => {
        try {
          const response = await fetch("/api/archives/delete", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id: archive.id }),
          });
          const data = await response.json();
          if (!response.ok || !data.success) {
            throw new Error(data.errors?.[0] || "删除存档失败。");
          }
          archiveListCache = archiveListCache.filter(
            (item) => item.id !== archive.id,
          );
          if (currentArchiveId === archive.id) setCurrentArchiveId(null);
          renderArchiveList();
          toast("存档已从本地数据库删除。", "success");
        } catch (error) {
          showAlert("无法删除存档", [error.message || "请稍后重试。"]);
        }
      },
    });
  }

  function bindEvents() {
    document.addEventListener("click", (event) => {
      const target = event.target.closest("button, [data-step-go]");
      if (!target) return;

      if (target.classList.contains("nav-item")) {
        const step = Number(target.dataset.step);
        if (step === currentStep) return;
        goToStep(step);
        return;
      }
      if (target.dataset.next) {
        goToStep(Number(target.dataset.next));
        return;
      }
      if (target.dataset.prev) {
        goToStep(Number(target.dataset.prev), { skipValidation: true });
        return;
      }
      if (target.dataset.stepGo) {
        goToStep(Number(target.dataset.stepGo), { skipValidation: true });
        return;
      }
      if (target.id === "periodsMinus" || target.id === "periodsPlus") {
        const delta = target.id === "periodsPlus" ? 1 : -1;
        const next = Math.max(1, Math.min(12, state.meta.periodsPerDay + delta));
        if (next === state.meta.periodsPerDay) return;
        const oldAfternoon = state.meta.afternoonStart;
        state.meta.periodsPerDay = next;
        if (oldAfternoon >= state.meta.periodsPerDay + 1) {
          state.meta.afternoonStart = state.meta.periodsPerDay + 1;
        } else {
          state.meta.afternoonStart = Math.min(state.meta.afternoonStart, next + 1);
        }
        normaliseConstraintsAfterPeriodsChange();
        commit();
        return;
      }
      if (target.dataset.day) {
        const day = target.dataset.day;
        if (state.meta.days.includes(day)) {
          state.meta.days = state.meta.days.filter((item) => item !== day);
        } else {
          state.meta.days = DAY_OPTIONS.filter(
            (item) => item === day || state.meta.days.includes(item),
          );
        }
        normaliseConstraintsAfterPeriodsChange();
        // Teacher unavailable slots are stored independently as "day-period",
        // so they remain correct when the order of teaching days changes.
        commit();
        return;
      }
      if (target.id === "addGradeButton") {
        addGrade();
        return;
      }
      if (target.dataset.classDelta) {
        changeClassCount(target.dataset.gradeId, Number(target.dataset.classDelta));
        return;
      }
      if (target.dataset.deleteGrade) {
        deleteGrade(target.dataset.deleteGrade);
        return;
      }
      if (target.id === "addSubjectButton") {
        addSubject();
        return;
      }
      if (target.dataset.deleteSubject) {
        deleteSubject(target.dataset.deleteSubject);
        return;
      }
      if (target.id === "addTeacherButton") {
        openTeacherModal();
        return;
      }
      if (target.id === "fillMissingButton") {
        fillMissingTeachers();
        return;
      }
      if (target.dataset.editTeacher) {
        openTeacherModal(target.dataset.editTeacher);
        return;
      }
      if (target.dataset.deleteTeacher) {
        deleteTeacher(target.dataset.deleteTeacher);
        return;
      }
      if (target.dataset.pickGrade) {
        teacherPickerState.gradeId = target.dataset.pickGrade;
        teacherPickerState.classNumber = 1;
        renderAssignmentPicker();
        return;
      }
      if (target.dataset.pickClass) {
        teacherPickerState.classNumber = Number(target.dataset.pickClass);
        renderAssignmentPicker();
        return;
      }
      if (
        target.dataset.addDraftCourse ||
        target.dataset.addDraftCourseAll
      ) {
        if (!teacherDraft) return;
        const subjectId =
          target.dataset.addDraftCourse || target.dataset.addDraftCourseAll;
        addDraftCourse(
          subjectId,
          teacherPickerState.gradeId,
          teacherPickerState.classNumber,
          Boolean(target.dataset.addDraftCourseAll),
        );
        return;
      }
      if (target.dataset.removeDraftCourse) {
        removeDraftCourse(
          target.dataset.removeDraftCourse,
          target.dataset.gradeId,
          Number(target.dataset.classNumber),
        );
        return;
      }
      if (target.dataset.unavailable) {
        const key = target.dataset.unavailable;
        if (teacherDraft.unavailable.includes(key)) {
          teacherDraft.unavailable = teacherDraft.unavailable.filter((item) => item !== key);
        } else {
          teacherDraft.unavailable.push(key);
        }
        target.classList.toggle("is-blocked");
        const blocked = teacherDraft.unavailable.includes(key);
        target.setAttribute("aria-pressed", String(blocked));
        target.textContent = blocked ? "禁" : "可";
        markTeacherDraftDirty();
        return;
      }
      if (target.id === "clearUnavailableButton") {
        teacherDraft.unavailable = [];
        markTeacherDraftDirty();
        renderUnavailableGrid();
        return;
      }
      if (target.dataset.cyclePeriod !== undefined) {
        cycleSubjectConstraint(
          target.dataset.subjectId,
          "period",
          Number(target.dataset.cyclePeriod),
        );
        return;
      }
      if (target.dataset.cycleDay !== undefined) {
        cycleSubjectConstraint(
          target.dataset.subjectId,
          "day",
          Number(target.dataset.cycleDay),
        );
        return;
      }
      if (target.dataset.cycleWeekdayRule !== undefined) {
        const row = target.closest("[data-rule-id]");
        if (!row) return;
        cycleWeekdayRule(
          row.dataset.ruleId,
          Number(target.dataset.cycleWeekdayRule),
        );
        return;
      }
      if (target.dataset.toggleSubjectRoom) {
        const subjectId = target.dataset.subjectId;
        const roomId = target.dataset.toggleSubjectRoom;
        const rule = state.constraints[subjectId];
        if (!rule) return;
        rule.roomIds ||= [];
        rule.roomIds = rule.roomIds.includes(roomId)
          ? rule.roomIds.filter((id) => id !== roomId)
          : [...rule.roomIds, roomId];
        commit();
        return;
      }
      if (target.id === "addRoomButton") {
        state.rooms ||= [];
        const usedNames = new Set(state.rooms.map((room) => room.name));
        let number = state.rooms.length + 1;
        let name = `场室${number}`;
        while (usedNames.has(name)) {
          number += 1;
          name = `场室${number}`;
        }
        state.rooms.push({ id: uid("room"), name, capacity: 1 });
        commit({ focus: `[data-room-name="${CSS.escape(state.rooms.at(-1).id)}"]` });
        return;
      }
      if (target.dataset.deleteRoom) {
        const room = (state.rooms || []).find(
          (item) => item.id === target.dataset.deleteRoom,
        );
        if (!room) return;
        askConfirm({
          title: `删除场室“${room.name}”？`,
          text: "使用这个场室的科目会恢复为“在本班教室上课”，公共场室容量限制也会一并取消。",
          okText: "删除场室",
          onConfirm: () => {
            state.rooms = (state.rooms || []).filter(
              (item) => item.id !== room.id,
            );
            cleanupAdvancedRules();
            commit();
          },
        });
        return;
      }
      if (target.dataset.copyCategory) {
        copyRuleFromElement(target);
        return;
      }
      if (target.dataset.pasteCategory) {
        pasteRuleToTarget(
          target.dataset.pasteCategory,
          target.dataset.pasteId,
          Number(target.dataset.pasteIndex),
        );
        return;
      }
      if (target.id === "pasteRuleNextButton") {
        pasteRuleNext();
        return;
      }
      if (target.id === "clearRuleClipboardButton") {
        ruleClipboard = null;
        renderRuleClipboard();
        return;
      }
      const advancedAddMap = {
        addWeekdayRule: "weekday",
        addSlotRule: "slotRule",
        addCommonClassMeetingRule: "commonClassMeeting",
        addConsecutiveRule: "consecutive",
        addTimeLimitRule: "timeLimit",
        addParallelDayRule: "parallelDays",
        addTeacherMutexRule: "teacherMutex",
        addSubjectMutexRule: "subjectMutex",
        addAdjacentRule: "adjacent",
      };
      if (advancedAddMap[target.id]) {
        addAdvancedRule(advancedAddMap[target.id]);
        return;
      }
      if (target.dataset.removeAdvanced) {
        removeAdvancedRule(target.dataset.removeAdvanced);
        return;
      }
      if (
        target.dataset.toggleMutexTeacher ||
        target.dataset.toggleMutexSubject
      ) {
        const row = target.closest("[data-rule-id]");
        if (!row) return;
        if (target.dataset.toggleMutexTeacher) {
          toggleAdvancedGroupMember(
            row.dataset.ruleId,
            target.dataset.toggleMutexTeacher,
            "teacherMutex",
          );
        } else {
          toggleAdvancedGroupMember(
            row.dataset.ruleId,
            target.dataset.toggleMutexSubject,
            "subjectMutex",
          );
        }
        return;
      }
      if (target.id === "applyCommonRulesButton") {
        applyCommonRulesToState(state);
        commit();
        toast("已应用语文、数学、音乐、体育、美术的常用规则，可继续微调。", "success");
        return;
      }
      if (target.id === "clearSubjectRulesButton") {
        askConfirm({
          title: "清空全部学科限制？",
          text: "这会取消所有课程的节次规则、星期规则、公共场室选择和每日上限；场室名称与容量定义、教师个人不可排时段不受影响。",
          okText: "清空学科限制",
          onConfirm: () => {
            for (const subject of state.subjects) {
              state.constraints[subject.id] = {
                blockedPeriods: [],
                blockedDays: [],
                maxPerDay: 1,
                preferredPeriods: [],
                avoidPeriods: [],
                preferredDays: [],
                avoidDays: [],
                roomIds: [],
              };
            }
            state.rules.weekdayRules = [];
            commit();
          },
        });
        return;
      }
      if (target.id === "runScheduleButton" || target.id === "sidebarRunButton") {
        runSchedule();
        return;
      }
      if (target.dataset.resultTab) {
        switchResultTab(target.dataset.resultTab);
        return;
      }
      if (target.id === "toggleAdjustButton") {
        if (!result) return;
        adjustMode = !adjustMode;
        adjustSelectedSlot = null;
        adjustEligibility.clear();
        renderClassTimetable();
        if (adjustMode) {
          toast("手动调课已开启：拖动课程，或依次点击两个格子进行移动、互换。", "info", 4600);
        }
        return;
      }
      if (target.id === "undoAdjustButton") {
        undoAdjustment();
        return;
      }
      if (target.id === "redoAdjustButton") {
        redoAdjustment();
        return;
      }
      if (target.id === "resetAdjustButton") {
        resetAutomaticSchedule();
        return;
      }
      if (target.id === "downloadExcelButton") {
        downloadExcel();
        return;
      }
      if (target.id === "printButton") {
        printCurrentTimetable();
        return;
      }
      if (
        target.id === "teacherModalClose" ||
        target.id === "teacherModalCancel"
      ) {
        closeTeacherModalWithSave();
        return;
      }
      if (target.id === "teacherModalDiscard") {
        discardTeacherDraft();
        return;
      }
      if (target.id === "confirmCancelButton") {
        closeConfirm();
        return;
      }
      if (target.id === "confirmOkButton") {
        const action = confirmAction;
        closeConfirm();
        if (action) action();
        return;
      }
      if (target.id === "demoButton") {
        loadDemo();
        return;
      }
      if (target.id === "resetButton") {
        resetAll();
        return;
      }
      if (target.id === "exportConfigButton") {
        exportConfig();
        return;
      }
      if (target.id === "saveArchiveButton") {
        openArchiveSaveModal();
        return;
      }
      if (target.id === "openArchiveButton") {
        openArchiveModal();
        return;
      }
      if (
        target.id === "archiveSaveClose" ||
        target.id === "archiveSaveCancel"
      ) {
        closeArchiveSaveModal();
        return;
      }
      if (target.id === "archiveSaveConfirmButton") {
        saveArchiveToDb(false);
        return;
      }
      if (target.id === "archiveSaveAsNewButton") {
        saveArchiveToDb(true);
        return;
      }
      if (
        target.id === "archiveOpenClose" ||
        target.id === "archiveOpenCancel"
      ) {
        closeArchiveOpenModal();
        return;
      }
      if (target.dataset.loadArchive) {
        loadArchiveById(target.dataset.loadArchive);
        return;
      }
      if (target.dataset.deleteArchive) {
        deleteArchiveById(target.dataset.deleteArchive);
        return;
      }
      if (target.id === "exportTeachersButton") {
        downloadTeacherWorkbook(false);
        return;
      }
      if (target.id === "downloadTeacherTemplateButton") {
        downloadTeacherWorkbook(true);
        return;
      }
      if (target.id === "teacherImportClose" || target.id === "teacherImportCancel") {
        closeTeacherImportModal();
        return;
      }
      if (target.id === "teacherImportMergeButton") {
        applyTeacherImport("merge");
        return;
      }
      if (target.id === "teacherImportOverwriteButton") {
        applyTeacherImport("overwrite");
        return;
      }
      if (target.id === "importTimetableCalloutButton") {
        $("#importTimetableInput").click();
        return;
      }
      if (target.id === "dismissDemoBanner") {
        $("#demoBanner").hidden = true;
        return;
      }
    });

    // The click handler above handles confirm buttons before this generic
    // modal backdrop handler; only clicks directly on the backdrop close it.
    $("#confirmModal").addEventListener("click", (event) => {
      if (event.target === $("#confirmModal")) closeConfirm();
    });
    $("#teacherModal").addEventListener("click", (event) => {
      if (event.target === $("#teacherModal")) closeTeacherModalWithSave();
    });
    $("#teacherImportModal").addEventListener("click", (event) => {
      if (event.target === $("#teacherImportModal")) closeTeacherImportModal();
    });
    $("#archiveSaveModal").addEventListener("click", (event) => {
      if (event.target === $("#archiveSaveModal")) closeArchiveSaveModal();
    });
    $("#archiveOpenModal").addEventListener("click", (event) => {
      if (event.target === $("#archiveOpenModal")) closeArchiveOpenModal();
    });

    $("#schoolNameInput").addEventListener("input", (event) => {
      state.meta.schoolName = event.target.value;
      invalidateResult();
      updateHeader();
      persistSoon();
    });
    $("#termNameInput").addEventListener("input", (event) => {
      state.meta.termName = event.target.value;
      invalidateResult();
      updateHeader();
      persistSoon();
    });
    $("#afternoonStartSelect").addEventListener("change", (event) => {
      state.meta.afternoonStart = Number(event.target.value);
      commit();
    });

    // Dynamic step 2 inputs.
    $("#gradeList").addEventListener("input", (event) => {
      const gradeId = event.target.dataset.gradeName;
      if (!gradeId) return;
      const grade = findGrade(gradeId);
      if (!grade) return;
      grade.name = event.target.value;
      invalidateResult();
      persistSoon();
      updateSidebar();
    });
    $("#gradeList").addEventListener("change", (event) => {
      if (!event.target.dataset.gradeName) return;
      renderCourseMatrix();
      renderCoverage();
      renderTeachers();
    });

    $("#courseMatrixBody").addEventListener("input", (event) => {
      const subjectId = event.target.dataset.hoursSubject;
      const gradeId = event.target.dataset.hoursGrade;
      if (subjectId && gradeId) {
        const max = state.meta.days.length * state.meta.periodsPerDay;
        const value = Math.max(0, Math.min(max, Math.floor(Number(event.target.value) || 0)));
        if (!state.hours[gradeId]) state.hours[gradeId] = {};
        state.hours[gradeId][subjectId] = value;
        invalidateResult();
        persistSoon();
        updateMatrixTotals();
        updateSidebar();
        return;
      }
      if (event.target.dataset.subjectName) {
        const subject = findSubject(event.target.dataset.subjectName);
        if (!subject) return;
        subject.name = event.target.value;
        invalidateResult();
        persistSoon();
        updateSidebar();
      }
    });
    $("#courseMatrixBody").addEventListener("change", (event) => {
      if (event.target.dataset.hoursSubject) {
        event.target.value = String(
          Number(state.hours[event.target.dataset.hoursGrade]?.[event.target.dataset.hoursSubject] || 0),
        );
        renderCoverage();
        renderTeachers();
        renderConstraints();
      } else if (event.target.dataset.subjectName) {
        renderCourseMatrix();
        renderCoverage();
        renderTeachers();
        renderConstraints();
      } else if (event.target.dataset.subjectColor) {
        const subject = findSubject(event.target.dataset.subjectColor);
        if (!subject) return;
        subject.color = safeColor(event.target.value);
        commit();
      }
    });

    $("#teacherForm").addEventListener("submit", saveTeacherDraft);
    $("#teacherNameInput").addEventListener("input", () => {
      if (teacherDraft) markTeacherDraftDirty();
    });
    for (const id of [
      "teacherMaxConsecutive",
      "teacherPreferConsecutive",
      "teacherPreferLunch",
    ]) {
      $(`#${id}`).addEventListener("change", () => {
        if (teacherDraft) markTeacherDraftDirty();
      });
    }

    document.addEventListener("change", (event) => {
      if (event.target.dataset.maxDay) {
        const rule = state.constraints[event.target.dataset.maxDay];
        if (rule) {
          rule.maxPerDay = Number(event.target.value) || 0;
          commit();
        }
        return;
      }
      if (event.target.dataset.weekdaySubject) {
        const rule = (state.rules?.weekdayRules || []).find(
          (item) => item.id === event.target.dataset.weekdaySubject,
        );
        if (rule) {
          rule.subjectId = event.target.value;
          syncWeekdayConstraints(state.rules, state.constraints);
          commit();
        }
        return;
      }
      if (event.target.dataset.roomName) {
        const room = (state.rooms || []).find(
          (item) => item.id === event.target.dataset.roomName,
        );
        if (room) {
          room.name = event.target.value.trim() || "未命名场室";
          invalidateResult();
          renderConstraints();
          persistSoon();
        }
        return;
      }
      if (event.target.dataset.roomCapacity) {
        const room = (state.rooms || []).find(
          (item) => item.id === event.target.dataset.roomCapacity,
        );
        if (room) {
          room.capacity = Math.max(
            1,
            Math.min(40, Math.floor(Number(event.target.value) || 1)),
          );
          invalidateResult();
          renderConstraints();
          renderRuleClipboard();
          persistSoon();
        }
        return;
      }
      const row = event.target.closest("[data-rule-kind][data-rule-id]");
      if (row && event.target.dataset.ruleField) {
        changeAdvancedRuleField(
          row.dataset.ruleId,
          event.target.dataset.ruleField,
          event.target.value,
        );
      }
    });

    $("#classSelect").addEventListener("change", () => {
      adjustSelectedSlot = null;
      adjustEligibility.clear();
      renderClassTimetable();
    });
    $("#teacherSelect").addEventListener("change", renderTeacherTimetable);

    // Manual adjustment on the class timetable: click-to-swap for mouse,
    // keyboard-supported buttons, and touch users; drag-and-drop for speed.
    $("#classTimetable").addEventListener("click", (event) => {
      if (!adjustMode || suppressAdjustClick) return;
      const cell = event.target.closest("td[data-slot]");
      if (!cell) return;
      const slot = Number(cell.dataset.slot);
      if (adjustSelectedSlot === null) {
        if (!result.classSchedules[$("#classSelect").value]?.[String(slot)]) {
          toast("请先点击一个已经排有课程的格子。", "error");
          return;
        }
        adjustSelectedSlot = slot;
        computeAdjustEligibility(slot);
        renderClassTimetable();
        return;
      }
      const sourceSlot = adjustSelectedSlot;
      requestAdjustment(sourceSlot, slot);
    });

    $("#classTimetable").addEventListener("dragstart", (event) => {
      if (!adjustMode) return;
      const cell = event.target.closest("td[data-slot]");
      if (!cell || cell.classList.contains("is-empty")) {
        event.preventDefault();
        return;
      }
      adjustDrag = { sourceSlot: Number(cell.dataset.slot) };
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", String(adjustDrag.sourceSlot));
      requestAnimationFrame(() => cell.classList.add("is-dragging"));
    });
    $("#classTimetable").addEventListener("dragover", (event) => {
      if (!adjustMode || !adjustDrag) return;
      const cell = event.target.closest("td[data-slot]");
      if (!cell) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      $$("#classTimetable td.is-drop-target").forEach((item) => {
        if (item !== cell) item.classList.remove("is-drop-target");
      });
      cell.classList.add("is-drop-target");
    });
    $("#classTimetable").addEventListener("dragleave", (event) => {
      const cell = event.target.closest("td[data-slot]");
      if (cell && !cell.contains(event.relatedTarget)) cell.classList.remove("is-drop-target");
    });
    $("#classTimetable").addEventListener("drop", (event) => {
      if (!adjustMode || !adjustDrag) return;
      const cell = event.target.closest("td[data-slot]");
      if (!cell) return;
      event.preventDefault();
      const sourceSlot = adjustDrag.sourceSlot;
      const targetSlot = Number(cell.dataset.slot);
      adjustDrag = null;
      suppressAdjustClick = true;
      setTimeout(() => { suppressAdjustClick = false; }, 150);
      $$("#classTimetable td").forEach((item) => {
        item.classList.remove("is-drop-target", "is-dragging");
      });
      if (sourceSlot !== targetSlot) requestAdjustment(sourceSlot, targetSlot);
    });
    $("#classTimetable").addEventListener("dragend", () => {
      adjustDrag = null;
      $$("#classTimetable td").forEach((item) => {
        item.classList.remove("is-drop-target", "is-dragging");
      });
    });

    $("#importConfigInput").addEventListener("change", (event) => {
      importConfig(event.target.files?.[0]);
    });
    $("#importTimetableInput").addEventListener("change", (event) => {
      importExistingTimetable(event.target.files?.[0]);
    });
    $("#importTeachersInput").addEventListener("change", (event) => {
      previewTeachersImport(event.target.files?.[0]);
    });

    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      if (!$("#confirmModal").hidden) closeConfirm();
      else if (!$("#archiveSaveModal").hidden) closeArchiveSaveModal();
      else if (!$("#archiveOpenModal").hidden) closeArchiveOpenModal();
      else if (!$("#teacherImportModal").hidden) closeTeacherImportModal();
      else if (!$("#teacherModal").hidden) closeTeacherModalWithSave();
    });
  }

  function init() {
    renderAll();
    bindEvents();
    $("#schoolNameInput").value = state.meta.schoolName;
    $("#termNameInput").value = state.meta.termName;
    $("#demoBanner").hidden = !isDemoLoaded;
    if (isDemoLoaded) {
      // Persist the generated demo quickly so a reload keeps the same data.
      persistNow();
    }
    goToStep(1, { skipValidation: true });
  }

  init();
})();
