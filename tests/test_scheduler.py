from __future__ import annotations

import copy
from collections import Counter
from io import BytesIO
import unittest
from xml.etree import ElementTree
from zipfile import ZipFile

from excel_export import build_workbook_bytes
from scheduler import prepare_problem, solve_timetable


def subject(subject_id: str, name: str, color: str = "#4f7cac") -> dict:
    return {"id": subject_id, "name": name, "color": color}


def starter_payload(**changes):
    payload = {
        "meta": {
            "schoolName": "测试小学",
            "termName": "春季学期",
            "days": ["周一", "周二", "周三", "周四", "周五"],
            "periodsPerDay": 7,
            "afternoonStart": 5,
        },
        "grades": [
            {"id": "g1", "name": "一年级", "classCount": 1},
            {"id": "g2", "name": "二年级", "classCount": 1},
        ],
        "subjects": [
            subject("chinese", "语文", "#cf5b43"),
            subject("math", "数学", "#3f78a8"),
            subject("pe", "体育", "#2d8a91"),
            subject("music", "音乐", "#c26b8a"),
            subject("art", "美术", "#d18d37"),
        ],
        "hours": {
            "g1": {"chinese": 5, "math": 4, "pe": 3, "music": 2, "art": 2},
            "g2": {"chinese": 5, "math": 4, "pe": 3, "music": 2, "art": 2},
        },
        "constraints": {
            "chinese": {"blockedPeriods": [4, 5, 6], "blockedDays": [], "maxPerDay": 2},
            "math": {"blockedPeriods": [4, 5, 6], "blockedDays": [], "maxPerDay": 2},
            "pe": {"blockedPeriods": [0, 1], "blockedDays": [], "maxPerDay": 1},
            "music": {"blockedPeriods": [0, 1], "blockedDays": [], "maxPerDay": 1},
            "art": {"blockedPeriods": [], "blockedDays": [], "maxPerDay": 1},
        },
        "teachers": [
            {
                "id": "t_ch1",
                "name": "张老师",
                "unavailable": [4 * 7 + 4],
                "assignments": [
                    {"subjectId": "chinese", "gradeId": "g1", "classNumbers": [1]}
                ],
            },
            {
                "id": "t_ch2",
                "name": "王老师",
                "unavailable": [],
                "assignments": [
                    {"subjectId": "chinese", "gradeId": "g2", "classNumbers": [1]}
                ],
            },
            {
                "id": "t_math",
                "name": "李老师",
                "unavailable": [],
                "assignments": [
                    {"subjectId": "math", "gradeId": "g1", "classNumbers": [1]},
                    {"subjectId": "math", "gradeId": "g2", "classNumbers": [1]},
                ],
            },
            {
                "id": "t_pe",
                "name": "刘老师",
                "unavailable": [],
                "assignments": [
                    {"subjectId": "pe", "gradeId": "g1", "classNumbers": [1]},
                    {"subjectId": "pe", "gradeId": "g2", "classNumbers": [1]},
                ],
            },
            {
                "id": "t_arts",
                "name": "孙老师",
                "unavailable": [0],
                "assignments": [
                    {"subjectId": "music", "gradeId": "g1", "classNumbers": [1]},
                    {"subjectId": "music", "gradeId": "g2", "classNumbers": [1]},
                    {"subjectId": "art", "gradeId": "g1", "classNumbers": [1]},
                    {"subjectId": "art", "gradeId": "g2", "classNumbers": [1]},
                ],
            },
        ],
    }
    payload.update(changes)
    return payload


class SchedulerTests(unittest.TestCase):
    def assert_valid_result(self, payload: dict, result: dict) -> None:
        self.assertTrue(result["success"], result.get("errors"))
        problem, errors = prepare_problem(payload)
        self.assertEqual(errors, [])
        assert problem is not None

        entries = result["entries"]
        self.assertEqual(len(entries), problem.total_lessons)
        self.assertEqual(result["stats"]["hardConflicts"], 0)

        class_slots = Counter()
        teacher_slots = Counter()
        weekly = Counter()
        daily = Counter()
        for entry in entries:
            slot = entry["slot"]
            day = slot // problem.periods_per_day
            period = slot % problem.periods_per_day
            class_id = entry["classId"]
            teacher_id = entry["teacherId"]
            subject_id = entry["subjectId"]
            class_slots[(class_id, slot)] += 1
            teacher_slots[(teacher_id, slot)] += 1
            weekly[(class_id, subject_id)] += 1
            daily[(class_id, day, subject_id)] += 1

            rule = payload["constraints"][subject_id]
            self.assertNotIn(period, rule["blockedPeriods"])
            self.assertNotIn(day, rule["blockedDays"])
            teacher = next(t for t in problem.teachers if t["id"] == teacher_id)
            self.assertNotIn(slot, teacher["unavailable"])
            if rule["maxPerDay"]:
                self.assertLessEqual(daily[(class_id, day, subject_id)], rule["maxPerDay"])

        self.assertTrue(all(count == 1 for count in class_slots.values()))
        self.assertTrue(all(count == 1 for count in teacher_slots.values()))
        for req in problem.requirements:
            self.assertEqual(
                weekly[(req.class_id, req.subject_id)], req.hours
            )

        # Every view exposed to the UI must agree with the flat entry list.
        for entry in entries:
            self.assertEqual(
                result["classSchedules"][entry["classId"]][str(entry["slot"])]["subjectId"],
                entry["subjectId"],
            )
            self.assertEqual(
                result["teacherSchedules"][entry["teacherId"]][str(entry["slot"])]["classId"],
                entry["classId"],
            )

    def test_solves_cross_class_teacher_and_time_rules(self):
        payload = starter_payload()
        result = solve_timetable(payload, seed=17, time_limit=4)
        self.assert_valid_result(payload, result)
        self.assertEqual(
            result["stats"]["lessons"],
            2 * (5 + 4 + 3 + 2 + 2),
        )
        self.assertIn("quality", result)
        self.assertEqual(len(result["quality"]), 3)

    def test_returns_clear_error_for_missing_teacher(self):
        payload = starter_payload()
        payload["teachers"] = [
            teacher
            for teacher in payload["teachers"]
            if teacher["id"] != "t_pe"
        ]
        result = solve_timetable(payload, seed=1, time_limit=1)
        self.assertFalse(result["success"])
        self.assertTrue(any("没有分配教师" in error for error in result["errors"]))

    def test_returns_clear_error_for_duplicate_teacher_assignment(self):
        payload = starter_payload()
        payload["teachers"][0]["assignments"].append(
            {"subjectId": "chinese", "gradeId": "g1", "classNumbers": [1]}
        )
        duplicate = copy.deepcopy(payload["teachers"][1])
        duplicate["id"] = "t_extra"
        duplicate["assignments"] = [
            {"subjectId": "chinese", "gradeId": "g1", "classNumbers": [1]}
        ]
        payload["teachers"].append(duplicate)
        result = solve_timetable(payload, time_limit=1)
        self.assertFalse(result["success"])
        self.assertTrue(any("不能同时安排多位教师" in error for error in result["errors"]))

    def test_detects_school_day_over_capacity(self):
        payload = starter_payload()
        payload["hours"]["g1"]["chinese"] = 15
        payload["hours"]["g1"]["math"] = 10
        payload["hours"]["g1"]["pe"] = 7
        result = solve_timetable(payload, time_limit=1)
        self.assertFalse(result["success"])
        self.assertTrue(any("超过每周可排" in error for error in result["errors"]))

    def test_detects_blocked_slot_capacity(self):
        payload = starter_payload()
        payload["constraints"]["chinese"]["blockedPeriods"] = list(range(7))
        result = solve_timetable(payload, time_limit=1)
        self.assertFalse(result["success"])
        self.assertTrue(any("扣除禁排时段后只剩" in error for error in result["errors"]))

    def test_detects_daily_limit_capacity(self):
        payload = starter_payload()
        payload["constraints"]["art"]["maxPerDay"] = 1
        payload["constraints"]["art"]["blockedDays"] = [1, 2, 3, 4]
        payload["hours"]["g1"]["art"] = 2
        result = solve_timetable(payload, time_limit=1)
        self.assertFalse(result["success"])
        self.assertTrue(any("最多只能排 1 节" in error for error in result["errors"]))

    def test_detects_teacher_capacity(self):
        payload = starter_payload()
        payload["grades"][0]["classCount"] = 4
        payload["teachers"][2]["assignments"] = [
            {
                "subjectId": "math",
                "gradeId": "g1",
                "classNumbers": [1, 2, 3, 4],
            },
            {"subjectId": "math", "gradeId": "g2", "classNumbers": [1]},
        ]
        payload["teachers"][2]["unavailable"] = list(range(20))
        result = solve_timetable(payload, time_limit=1)
        self.assertFalse(result["success"])
        self.assertTrue(any("扣除不可排时段后" in error for error in result["errors"]))

    def test_detects_teacher_subject_time_rule_capacity(self):
        payload = {
            "meta": {
                "schoolName": "测试小学",
                "termName": "春季学期",
                "days": ["周一", "周二", "周三", "周四", "周五"],
                "periodsPerDay": 7,
                "afternoonStart": 5,
            },
            "grades": [{"id": "g1", "name": "一年级", "classCount": 4}],
            "subjects": [subject("chinese", "语文")],
            "hours": {"g1": {"chinese": 6}},
            "constraints": {
                "chinese": {
                    "blockedPeriods": [4, 5, 6],
                    "blockedDays": [],
                    "maxPerDay": 2,
                }
            },
            "teachers": [
                {
                    "id": "t1",
                    "name": "张老师",
                    "unavailable": [],
                    "assignments": [
                        {
                            "subjectId": "chinese",
                            "gradeId": "g1",
                            "classNumbers": [1, 2, 3, 4],
                        }
                    ],
                }
            ],
        }
        result = solve_timetable(payload, time_limit=1)
        self.assertFalse(result["success"])
        self.assertTrue(
            any("该科允许且教师有空的时段只有 20 个" in error for error in result["errors"])
        )

    def test_larger_school_finishes_without_conflicts(self):
        payload = starter_payload()
        payload["grades"] = [
            {"id": f"g{i}", "name": f"{i}年级", "classCount": 4}
            for i in range(1, 5)
        ]
        payload["hours"] = {
            f"g{i}": {"chinese": 5, "math": 4, "pe": 3, "music": 2, "art": 2}
            for i in range(1, 5)
        }
        payload["teachers"] = []
        per_grade_subjects = [
            ("chinese", "chinese", [4, 5, 6], 2),
            ("math", "math", [4, 5, 6], 2),
            ("pe", "pe", [0, 1], 1),
            ("music", "music", [0, 1], 1),
            ("art", "art", [], 1),
        ]
        teacher_id = 0
        for grade_index in range(1, 5):
            for subject_id, _name, _blocked, _maxd in per_grade_subjects:
                teacher_id += 1
                payload["teachers"].append(
                    {
                        "id": f"t{teacher_id}",
                        "name": f"教师{teacher_id}",
                        "unavailable": [],
                        "assignments": [
                            {
                                "subjectId": subject_id,
                                "gradeId": f"g{grade_index}",
                                "classNumbers": [1, 2, 3, 4],
                            }
                        ],
                    }
                )
        result = solve_timetable(payload, seed=5, time_limit=8)
        self.assert_valid_result(payload, result)
        self.assertEqual(result["stats"]["classes"], 16)
        self.assertEqual(result["stats"]["lessons"], 16 * 16)

    def test_fixed_required_and_free_slot_rules(self):
        payload = starter_payload()
        payload["slotRules"] = [
            {
                "scope": "class",
                "gradeId": "g1",
                "classNumber": 1,
                "dayIndex": 4,
                "periodStart": 6,
                "periodEnd": 6,
                "action": "require",
                "subjectId": "art",
            }
        ]
        result = solve_timetable(payload, seed=11, time_limit=4)
        self.assert_valid_result(payload, result)
        fixed = result["classSchedules"]["g1::c1"]["34"]
        self.assertEqual(fixed["subjectId"], "art")
        self.assertTrue(fixed["fixed"])
        # Another class is not affected by a class-scoped rule.
        self.assertFalse(
            result["classSchedules"]["g2::c1"].get("34", {}).get("fixed", False)
        )

        payload["slotRules"] = [
            {
                "scope": "class",
                "gradeId": "g1",
                "classNumber": 1,
                "dayIndex": 4,
                "periodStart": 6,
                "periodEnd": 6,
                "action": "free",
            }
        ]
        result = solve_timetable(payload, seed=12, time_limit=4)
        self.assert_valid_result(payload, result)
        self.assertNotIn("34", result["classSchedules"]["g1::c1"])

    def test_detects_conflicting_fixed_lessons(self):
        payload = starter_payload()
        payload["slotRules"] = [
            {
                "scope": "school",
                "dayIndex": 0,
                "periodStart": 0,
                "periodEnd": 0,
                "action": "require",
                "subjectId": "art",
            }
        ]
        # 孙老师 teaches art in both classes, so a school-wide fixed art lesson
        # at the same slot is impossible.
        result = solve_timetable(payload, time_limit=2)
        self.assertFalse(result["success"])
        self.assertTrue(any("被同时固定给" in error for error in result["errors"]))

    def test_consecutive_block_rule_is_satisfied(self):
        payload = starter_payload()
        payload["rules"] = {
            "consecutiveBlocks": [
                {
                    "gradeId": "g1",
                    "classNumber": 1,
                    "subjectId": "chinese",
                    "count": 2,
                }
            ]
        }
        result = solve_timetable(payload, seed=4, time_limit=5)
        self.assert_valid_result(payload, result)
        schedule = result["classSchedules"]["g1::c1"]
        pairs = 0
        for day in range(5):
            row = [
                schedule.get(str(day * 7 + period), {}).get("subjectId")
                for period in range(7)
            ]
            for left, right in zip(row, row[1:]):
                if left == "chinese" and right == "chinese":
                    pairs += 1
        self.assertGreaterEqual(pairs, 2)

    def test_time_segment_limits_and_teacher_mutex(self):
        payload = starter_payload()
        payload["rules"] = {
            "timeLimits": [
                {
                    "scope": "subject",
                    "targetId": "art",
                    "dayMode": "daily",
                    "periodStart": 0,
                    "periodEnd": 3,
                    "mode": "max",
                    "count": 1,
                }
            ],
            "teacherMutexGroups": [{"teacherIds": ["t_art", "t_pe"]}],
        }
        result = solve_timetable(payload, seed=7, time_limit=5)
        self.assert_valid_result(payload, result)
        for class_id, schedule in result["classSchedules"].items():
            for day in range(5):
                morning_art = sum(
                    1
                    for period in range(4)
                    if schedule.get(str(day * 7 + period), {}).get("subjectId") == "art"
                )
                self.assertLessEqual(morning_art, 1)
        occupied_slots = set()
        for entry in result["entries"]:
            if entry["teacherId"] in {"t_art", "t_pe"}:
                self.assertNotIn(entry["slot"], occupied_slots)
                occupied_slots.add(entry["slot"])

    def test_daily_time_limit_applies_to_each_day(self):
        payload = {
            "meta": {
                "schoolName": "测试小学",
                "termName": "春季学期",
                "days": ["周一", "周二"],
                "periodsPerDay": 3,
                "afternoonStart": 4,
            },
            "grades": [{"id": "g1", "name": "一年级", "classCount": 1}],
            "subjects": [subject("math", "数学")],
            "hours": {"g1": {"math": 2}},
            "constraints": {"math": {"blockedPeriods": [], "blockedDays": [], "maxPerDay": 0}},
            "teachers": [
                {
                    "id": "t1",
                    "name": "李老师",
                    "unavailable": [],
                    "assignments": [
                        {"subjectId": "math", "gradeId": "g1", "classNumbers": [1]}
                    ],
                }
            ],
            "rules": {
                "timeLimits": [
                    {
                        "scope": "subject",
                        "targetId": "math",
                        "dayMode": "daily",
                        "periodStart": 0,
                        "periodEnd": 2,
                        "mode": "max",
                        "count": 1,
                    }
                ]
            },
        }
        result = solve_timetable(payload, seed=2, time_limit=3)
        self.assert_valid_result(payload, result)
        schedule = result["classSchedules"]["g1::c1"]
        for day in range(2):
            self.assertEqual(
                sum(str(day * 3 + period) in schedule for period in range(3)),
                1,
            )

    def test_parallel_classes_same_day_and_different_day(self):
        def parallel_payload(relationship: str, strength: str = "hard") -> dict:
            return {
                "meta": {
                    "schoolName": "测试小学",
                    "termName": "春季学期",
                    "days": ["周一", "周二", "周三", "周四", "周五"],
                    "periodsPerDay": 7,
                    "afternoonStart": 5,
                },
                "grades": [{"id": "g1", "name": "一年级", "classCount": 2}],
                "subjects": [subject("math", "数学")],
                "hours": {"g1": {"math": 2}},
                "constraints": {"math": {"blockedPeriods": [], "blockedDays": [], "maxPerDay": 0}},
                "teachers": [
                    {
                        "id": "t1",
                        "name": "李老师",
                        "unavailable": [],
                        "assignments": [
                            {"subjectId": "math", "gradeId": "g1", "classNumbers": [1, 2]}
                        ],
                    }
                ],
                "rules": {
                    "parallelDays": [
                        {
                            "gradeId": "g1",
                            "subjectId": "math",
                            "relationship": relationship,
                            "strength": strength,
                        }
                    ]
                },
            }

        same_payload = parallel_payload("same")
        same_result = solve_timetable(same_payload, seed=3, time_limit=5)
        self.assert_valid_result(same_payload, same_result)
        for day in range(5):
            present = [
                "math"
                == same_result["classSchedules"][f"g1::c{n}"]
                .get(str(day * 7), {})
                .get("subjectId")
                for n in (1, 2)
            ]
            # Presence for the whole day must match; the subject may be on a
            # later period, so inspect all periods of the day.
            day_presence = []
            for n in (1, 2):
                schedule = same_result["classSchedules"][f"g1::c{n}"]
                day_presence.append(
                    any(
                        schedule.get(str(day * 7 + p), {}).get("subjectId") == "math"
                        for p in range(7)
                    )
                )
            self.assertEqual(day_presence[0], day_presence[1])

        different_payload = parallel_payload("different")
        different_result = solve_timetable(different_payload, seed=3, time_limit=5)
        self.assert_valid_result(different_payload, different_result)
        for day in range(5):
            present_count = 0
            for n in (1, 2):
                schedule = different_result["classSchedules"][f"g1::c{n}"]
                present_count += int(
                    any(
                        schedule.get(str(day * 7 + p), {}).get("subjectId") == "math"
                        for p in range(7)
                    )
                )
            self.assertLessEqual(present_count, 1)

    def test_subject_mutex_and_forbidden_adjacency_soft_rules(self):
        def small_payload(periods: int, count: int) -> dict:
            return {
                "meta": {
                    "schoolName": "测试小学",
                    "termName": "春季学期",
                    "days": ["周一"],
                    "periodsPerDay": periods,
                    "afternoonStart": periods + 1,
                },
                "grades": [{"id": "g1", "name": "一年级", "classCount": 1}],
                "subjects": [subject("math", "数学"), subject("music", "音乐")],
                "hours": {"g1": {"math": count, "music": count}},
                "constraints": {
                    "math": {"blockedPeriods": [], "blockedDays": [], "maxPerDay": 0},
                    "music": {"blockedPeriods": [], "blockedDays": [], "maxPerDay": 0},
                },
                "teachers": [
                    {
                        "id": "tm",
                        "name": "李老师",
                        "unavailable": [],
                        "assignments": [
                            {"subjectId": "math", "gradeId": "g1", "classNumbers": [1]}
                        ],
                    },
                    {
                        "id": "ta",
                        "name": "王老师",
                        "unavailable": [],
                        "assignments": [
                            {"subjectId": "music", "gradeId": "g1", "classNumbers": [1]}
                        ],
                    },
                ],
            }

        mutex_payload = small_payload(periods=4, count=2)
        mutex_payload["rules"] = {
            "subjectMutex": [
                {
                    "subjectIds": ["math", "music"],
                    "strength": "soft",
                }
            ]
        }
        mutex_result = solve_timetable(mutex_payload, seed=1, time_limit=3)
        self.assert_valid_result(mutex_payload, mutex_result)
        self.assertTrue(
            any("同时安排了数学、音乐" in item for item in mutex_result["ruleReport"]["unmetSoft"])
        )

        adjacency_payload = small_payload(periods=2, count=1)
        adjacency_payload["rules"] = {
            "forbiddenAdjacency": [
                {
                    "beforeSubjectId": "math",
                    "afterSubjectId": "music",
                    "strength": "soft",
                }
            ]
        }
        adjacency_result = solve_timetable(adjacency_payload, seed=1, time_limit=3)
        self.assert_valid_result(adjacency_payload, adjacency_result)
        self.assertEqual(
            adjacency_result["classSchedules"]["g1::c1"]["0"]["subjectId"], "music"
        )
        self.assertEqual(
            adjacency_result["classSchedules"]["g1::c1"]["1"]["subjectId"], "math"
        )
        self.assertFalse(
            any("紧接着" in item for item in adjacency_result["ruleReport"]["unmetSoft"])
        )

    def test_teacher_max_consecutive_preference_is_reported(self):
        payload = {
            "meta": {
                "schoolName": "测试小学",
                "termName": "春季学期",
                "days": ["周一"],
                "periodsPerDay": 2,
                "afternoonStart": 3,
            },
            "grades": [{"id": "g1", "name": "一年级", "classCount": 2}],
            "subjects": [subject("math", "数学")],
            "hours": {"g1": {"math": 1}},
            "constraints": {"math": {"blockedPeriods": [], "blockedDays": [], "maxPerDay": 0}},
            "teachers": [
                {
                    "id": "t1",
                    "name": "李老师",
                    "unavailable": [],
                    "preferences": {"maxConsecutive": 1},
                    "assignments": [
                        {"subjectId": "math", "gradeId": "g1", "classNumbers": [1, 2]}
                    ],
                }
            ],
        }
        result = solve_timetable(payload, seed=1, time_limit=3)
        self.assert_valid_result(payload, result)
        self.assertTrue(
            any("超过其偏好上限 1 节" in item for item in result["ruleReport"]["unmetSoft"])
        )

    def test_public_room_capacity_combines_multiple_rooms(self):
        def room_payload(room_ids: list[str]) -> dict:
            return {
                "meta": {
                    "schoolName": "测试小学",
                    "termName": "春季学期",
                    "days": ["周一", "周二"],
                    "periodsPerDay": 1,
                    "afternoonStart": 2,
                },
                "grades": [{"id": "g1", "name": "一年级", "classCount": 3}],
                "subjects": [subject("info", "信息科技")],
                "hours": {"g1": {"info": 1}},
                "constraints": {
                    "info": {
                        "blockedPeriods": [],
                        "blockedDays": [],
                        "maxPerDay": 0,
                        "roomIds": room_ids,
                    }
                },
                "rooms": [
                    {"id": "r1", "name": "计算机室1", "capacity": 1},
                    {"id": "r2", "name": "计算机室2", "capacity": 1},
                ],
                "teachers": [
                    {
                        "id": f"t{i}",
                        "name": f"信息老师{i}",
                        "unavailable": [],
                        "assignments": [
                            {
                                "subjectId": "info",
                                "gradeId": "g1",
                                "classNumbers": [i],
                            }
                        ],
                    }
                    for i in (1, 2, 3)
                ],
            }

        payload = room_payload(["r1", "r2"])
        result = solve_timetable(payload, seed=1, time_limit=3)
        self.assert_valid_result(payload, result)
        counts = Counter(entry["slot"] for entry in result["entries"])
        self.assertEqual(sorted(counts.values(), reverse=True), [2, 1])

        impossible = room_payload(["r1"])
        result = solve_timetable(impossible, time_limit=1)
        self.assertFalse(result["success"])
        self.assertTrue(
            any("每周最多容纳 2 班次" in error for error in result["errors"])
        )

    def test_excel_workbook_is_valid_zip_and_contains_sheets(self):
        payload = starter_payload()
        result = solve_timetable(payload, seed=2, time_limit=4)
        self.assertTrue(result["success"])
        workbook = build_workbook_bytes(result)
        self.assertGreater(len(workbook), 5000)
        with ZipFile(BytesIO(workbook)) as archive:
            names = set(archive.namelist())
            self.assertIn("[Content_Types].xml", names)
            self.assertIn("xl/workbook.xml", names)
            self.assertIn("xl/styles.xml", names)
            self.assertIn("xl/worksheets/sheet1.xml", names)
            for name in names:
                if name.endswith(".xml") or name.endswith(".rels"):
                    ElementTree.fromstring(archive.read(name))
            workbook_xml = ElementTree.fromstring(archive.read("xl/workbook.xml"))
            namespace = {
                "m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
            }
            sheets = workbook_xml.findall(".//m:sheet", namespace)
            # Overview + whole-school matrix + two classes + five teachers.
            self.assertEqual(len(sheets), 9)
            all_xml = "".join(
                archive.read(name).decode("utf-8")
                for name in names
                if name.startswith("xl/worksheets/")
            )
            self.assertIn("课表总览", all_xml)
            self.assertIn("全校课表", all_xml)
            self.assertIn("一年级1班", all_xml)
            self.assertIn("张老师", all_xml)
            self.assertIn("星期一", all_xml)
            self.assertNotIn(">周一<", all_xml)
            styles_xml = ElementTree.fromstring(archive.read("xl/styles.xml"))
            cell_xfs = styles_xml.findall(".//m:cellXfs/m:xf", namespace)
            self.assertTrue(cell_xfs)
            self.assertTrue(all(xf.attrib.get("fillId") == "0" for xf in cell_xfs))
            school_xml = archive.read("xl/worksheets/sheet2.xml").decode("utf-8")
            class_xml = archive.read("xl/worksheets/sheet3.xml").decode("utf-8")
            self.assertIn('paperSize="8"', school_xml)
            self.assertIn('fitToWidth="1" fitToHeight="1"', school_xml)
            self.assertIn('left="0.472441" right="0.472441"', school_xml)
            self.assertIn('top="0.590551" bottom="0.590551"', school_xml)
            self.assertIn("测试小学", school_xml)
            self.assertIn("春季学期", school_xml)
            self.assertIn('<c r="C3" s="3"/>', school_xml)
            self.assertIn('<c r="A4" s="3"/>', school_xml)
            self.assertIn('<c r="A5" s="3"/>', school_xml)
            self.assertIn('paperSize="9"', class_xml)
            self.assertIn('fitToWidth="1" fitToHeight="1"', class_xml)
            self.assertIn("春季学期", class_xml)
            self.assertIn("一年级1班课表", class_xml)
            self.assertIn('<c r="A4" s="3"/>', class_xml)

    def test_export_current_view_contains_only_selected_timetable(self):
        payload = starter_payload()
        result = solve_timetable(payload, seed=2, time_limit=4)
        self.assertTrue(result["success"])

        def workbook_meta(data: bytes):
            buffer = BytesIO(data)
            with ZipFile(buffer) as archive:
                root = ElementTree.fromstring(archive.read("xl/workbook.xml"))
                namespace = {
                    "m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
                }
                names = [
                    item.attrib["name"]
                    for item in root.findall(".//m:sheet", namespace)
                ]
                sheet_xml = archive.read("xl/worksheets/sheet1.xml").decode("utf-8")
                return names, sheet_xml

        names, xml = workbook_meta(
            build_workbook_bytes(
                result,
                scope="class",
                target_id="g1::c1",
            )
        )
        self.assertEqual(names, ["一年级1班课表"])
        self.assertIn('paperSize="9"', xml)
        self.assertIn("星期一", xml)

        teacher_id = result["entries"][0]["teacherId"]
        teacher_name = result["entries"][0]["teacherName"]
        names, xml = workbook_meta(
            build_workbook_bytes(
                result,
                scope="teacher",
                target_id=teacher_id,
            )
        )
        self.assertEqual(names, [f"{teacher_name}课表"])
        self.assertIn('paperSize="9"', xml)
        self.assertIn("星期一", xml)
        self.assertNotIn("周一", xml)

        names, xml = workbook_meta(
            build_workbook_bytes(result, scope="school")
        )
        self.assertEqual(names, ["全校课表"])
        self.assertIn('paperSize="8"', xml)
        self.assertIn('fitToWidth="1" fitToHeight="1"', xml)
        self.assertIn("星期一", xml)
        self.assertIn("星期五", xml)


if __name__ == "__main__":
    unittest.main()

