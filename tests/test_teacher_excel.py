from __future__ import annotations

import copy
from io import BytesIO
import unittest
from xml.etree import ElementTree
from zipfile import ZipFile

from teacher_excel import build_teacher_workbook_bytes, preview_teacher_import


def teacher_state() -> dict:
    return {
        "meta": {
            "schoolName": "测试小学",
            "termName": "2026至2027学年度第一学期",
            "days": ["周一", "周二", "周三", "周四", "周五"],
            "periodsPerDay": 7,
            "afternoonStart": 5,
        },
        "grades": [
            {"id": "g1", "name": "一年级", "classCount": 2},
            {"id": "g2", "name": "二年级", "classCount": 2},
        ],
        "subjects": [
            {"id": "chinese", "name": "语文", "color": "#cf5b43"},
            {"id": "math", "name": "数学", "color": "#3f78a8"},
            {"id": "info", "name": "信息科技", "color": "#5967a5"},
        ],
        "hours": {
            "g1": {"chinese": 6, "math": 4, "info": 1},
            "g2": {"chinese": 6, "math": 4, "info": 1},
        },
        "teachers": [
            {
                "id": "t1",
                "name": "张老师",
                "unavailable": ["0-0", "0-1", "4-6"],
                "preferences": {
                    "maxConsecutive": 2,
                    "preferConsecutive": True,
                    "preferLunchBreak": True,
                },
                "assignments": [
                    {
                        "subjectId": "chinese",
                        "gradeId": "g1",
                        "classNumbers": [1, 2],
                    }
                ],
            },
            {
                "id": "t2",
                "name": "李老师",
                "unavailable": [],
                "preferences": {
                    "maxConsecutive": 0,
                    "preferConsecutive": False,
                    "preferLunchBreak": False,
                },
                "assignments": [
                    {
                        "subjectId": "math",
                        "gradeId": "g1",
                        "classNumbers": [1, 2],
                    }
                ],
            },
            {
                "id": "t3",
                "name": "陈老师",
                "unavailable": [],
                "preferences": {
                    "maxConsecutive": 0,
                    "preferConsecutive": False,
                    "preferLunchBreak": False,
                },
                "assignments": [
                    {
                        "subjectId": "chinese",
                        "gradeId": "g2",
                        "classNumbers": [1, 2],
                    },
                    {
                        "subjectId": "math",
                        "gradeId": "g2",
                        "classNumbers": [1, 2],
                    },
                    {
                        "subjectId": "info",
                        "gradeId": "g1",
                        "classNumbers": [1, 2],
                    },
                    {
                        "subjectId": "info",
                        "gradeId": "g2",
                        "classNumbers": [1, 2],
                    },
                ],
            },
        ],
    }


class TeacherExcelTests(unittest.TestCase):
    def test_three_sheet_workbook_round_trips_assignments_and_settings(self):
        state = teacher_state()
        workbook = build_teacher_workbook_bytes(state)
        with ZipFile(BytesIO(workbook)) as archive:
            self.assertIsNone(archive.testzip())
            for name in archive.namelist():
                if name.endswith(".xml") or name.endswith(".rels"):
                    ElementTree.fromstring(archive.read(name))
            wb = ElementTree.fromstring(archive.read("xl/workbook.xml"))
            ns = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
            names = [item.attrib["name"] for item in wb.findall(".//m:sheet", ns)]
            self.assertEqual(names, ["任课明细", "教师设置", "填写说明"])

        preview = preview_teacher_import(workbook, "教师任课表.xlsx", state)
        self.assertTrue(preview["success"], preview.get("errors"))
        self.assertEqual(preview["summary"]["teachers"], 3)
        self.assertEqual(preview["summary"]["unchangedTeachers"], 3)
        self.assertEqual(preview["summary"]["updatedTeachers"], 0)
        self.assertFalse(preview["summary"]["mergeCoverage"]["missing"])
        zhang = next(
            item for item in preview["incomingTeachers"] if item["name"] == "张老师"
        )
        self.assertEqual(zhang["unavailable"], ["0-0", "0-1", "4-6"])
        self.assertEqual(zhang["preferences"]["maxConsecutive"], 2)
        self.assertTrue(zhang["preferences"]["preferConsecutive"])
        self.assertTrue(zhang["preferences"]["preferLunchBreak"])
        self.assertEqual(
            zhang["assignments"],
            [
                {
                    "subjectId": "chinese",
                    "gradeId": "g1",
                    "classNumbers": [1, 2],
                }
            ],
        )

    def test_preview_merges_updates_and_new_teachers(self):
        original = teacher_state()
        modified = copy.deepcopy(original)
        # Modify 张老师's assignment and add a new teacher.
        modified["teachers"] = [
            teacher for teacher in modified["teachers"] if teacher["id"] != "t2"
        ]
        modified["teachers"][0]["assignments"] = [
            {
                "subjectId": "chinese",
                "gradeId": "g1",
                "classNumbers": [1, 2],
            },
            {"subjectId": "math", "gradeId": "g1", "classNumbers": [1]},
        ]
        modified["teachers"][0]["preferences"]["maxConsecutive"] = 3
        modified["teachers"].append(
            {
                "id": "t_new",
                "name": "新老师",
                "unavailable": ["1-2"],
                "preferences": {
                    "maxConsecutive": 1,
                    "preferConsecutive": False,
                    "preferLunchBreak": False,
                },
                "assignments": [
                    {"subjectId": "math", "gradeId": "g1", "classNumbers": [2]}
                ],
            }
        )
        workbook = build_teacher_workbook_bytes(modified)
        preview = preview_teacher_import(workbook, "修改后的任课表.xlsx", original)
        self.assertTrue(preview["success"], preview.get("errors"))
        self.assertEqual(preview["summary"]["newTeachers"], 1)
        self.assertEqual(preview["summary"]["updatedTeachers"], 1)
        # 李老师 is absent from the file and remains in merge mode.
        self.assertTrue(any(item["name"] == "李老师" for item in preview["mergeTeachers"]))
        self.assertFalse(
            any(item["name"] == "李老师" for item in preview["overwriteTeachers"])
        )
        merged_zhang = next(
            item for item in preview["mergeTeachers"] if item["name"] == "张老师"
        )
        self.assertEqual(merged_zhang["preferences"]["maxConsecutive"], 3)
        self.assertEqual(len(merged_zhang["assignments"]), 2)

    def test_template_is_empty_and_conflicts_are_reported(self):
        state = teacher_state()
        template = build_teacher_workbook_bytes(state, template_only=True)
        preview = preview_teacher_import(template, "空白模板.xlsx", state)
        self.assertFalse(preview["success"])
        self.assertIn("没有可导入的教师任课数据", preview["errors"][0])

        conflict_state = teacher_state()
        # Two teachers claim the same class+subject; the export captures that
        # inconsistent table and the importer must reject it with a clear row.
        conflict_state["teachers"][1]["assignments"].append(
            {
                "subjectId": "chinese",
                "gradeId": "g1",
                "classNumbers": [1],
            }
        )
        workbook = build_teacher_workbook_bytes(conflict_state)
        preview = preview_teacher_import(workbook, "冲突表.xlsx", state)
        self.assertFalse(preview["success"])
        self.assertTrue(
            any("已由 张老师 在第 4 行安排" in error for error in preview["errors"])
        )


if __name__ == "__main__":
    unittest.main()

