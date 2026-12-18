from __future__ import annotations

from io import BytesIO
from pathlib import Path
import unittest
from zipfile import ZIP_DEFLATED, ZipFile

from excel_export import build_workbook_bytes
from xlsx_import import (
    import_timetable_workbook,
    parse_class_label,
    split_combined_lesson,
)


REFERENCE_FILE = Path("/home/zlp01/文档/总课程表6.xlsx")


def _inline_cell(reference: str, value) -> str:
    from xml.sax.saxutils import escape

    if isinstance(value, (int, float)):
        return f'<c r="{reference}"><v>{value}</v></c>'
    return (
        f'<c r="{reference}" t="inlineStr"><is><t xml:space="preserve">'
        f"{escape(str(value))}</t></is></c>"
    )


def _row(index: int, values: dict[str, object]) -> str:
    return f'<row r="{index}">' + "".join(
        _inline_cell(f"{column}{index}", value) for column, value in values.items()
    ) + "</row>"


def make_combined_cell_workbook() -> bytes:
    sheet = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        "<sheetData>"
        + _row(1, {"A": "测试小学 总课程表"})
        + _row(2, {"A": "2027年春季学期"})
        + _row(3, {"B": "星期一", "D": "星期二"})
        + _row(4, {"B": 1, "C": 2, "D": 1, "E": 2})
        + _row(
            5,
            {
                "A": "一（1）",
                "B": "语文\n张老师",
                "C": "数学\n李老师",
                "D": "数学\n李老师",
                "E": "/",
            },
        )
        + _row(
            6,
            {
                "A": "一（2）",
                "B": "语文\n张老师",
                "C": "音乐\n王老师",
                "D": "语文\n张老师",
                "E": "数学\n李老师",
            },
        )
        + "</sheetData>"
        + '<mergeCells count="4">'
        + '<mergeCell ref="A1:E1"/>'
        + '<mergeCell ref="B3:C3"/>'
        + '<mergeCell ref="D3:E3"/>'
        + '<mergeCell ref="A2:E2"/>'
        + "</mergeCells>"
        + "</worksheet>"
    )
    workbook = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
        '<sheets><sheet name="总课表" sheetId="1" r:id="rId1"/></sheets>'
        "</workbook>"
    )
    rels = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" '
        'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" '
        'Target="worksheets/sheet1.xml"/>'
        "</Relationships>"
    )
    root_rels = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" '
        'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" '
        'Target="xl/workbook.xml"/>'
        "</Relationships>"
    )
    content_types = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="xml" ContentType="application/xml"/>'
        '<Override PartName="/xl/workbook.xml" '
        'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
        '<Override PartName="/xl/worksheets/sheet1.xml" '
        'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
        "</Types>"
    )
    output = BytesIO()
    with ZipFile(output, "w", ZIP_DEFLATED) as archive:
        archive.writestr("[Content_Types].xml", content_types)
        archive.writestr("_rels/.rels", root_rels)
        archive.writestr("xl/workbook.xml", workbook)
        archive.writestr("xl/_rels/workbook.xml.rels", rels)
        archive.writestr("xl/worksheets/sheet1.xml", sheet)
    return output.getvalue()


class XlsxImportTests(unittest.TestCase):
    def test_class_label_and_combined_cell_helpers(self):
        self.assertEqual(parse_class_label("五（1）"), (5, 1, "五（1）"))
        self.assertEqual(parse_class_label("五年级(2)班"), (5, 2, "五年级（2）班"))
        self.assertIsNone(parse_class_label("课程表"))
        self.assertEqual(split_combined_lesson("语文\n张老师"), ("语文", "张老师"))
        self.assertEqual(split_combined_lesson("数学｜李老师"), ("数学", "李老师"))
        self.assertEqual(split_combined_lesson("体育 王老师"), ("体育", "王老师"))

    @unittest.skipUnless(REFERENCE_FILE.exists(), "reference timetable is not present")
    def test_imports_reference_school_timetable(self):
        imported = import_timetable_workbook(
            REFERENCE_FILE.read_bytes(), REFERENCE_FILE.name
        )
        self.assertTrue(imported["success"], imported.get("errors"))
        state = imported["state"]
        result = imported["result"]
        self.assertEqual(state["meta"]["schoolName"], "澧县大堰垱镇中心小学")
        self.assertEqual(state["meta"]["termName"], "2026至2027学年度第一学期")
        self.assertEqual(state["meta"]["days"], ["周一", "周二", "周三", "周四", "周五"])
        self.assertEqual(state["meta"]["periodsPerDay"], 6)
        self.assertEqual(state["meta"]["afternoonStart"], 5)
        self.assertEqual(
            [(grade["name"], grade["classCount"]) for grade in state["grades"]],
            [("五年级", 4), ("四年级", 3), ("三年级", 3), ("二年级", 3), ("一年级", 2)],
        )
        self.assertEqual(len(state["subjects"]), 14)
        self.assertEqual(len(state["teachers"]), 47)
        self.assertEqual(result["stats"]["lessons"], 430)
        self.assertEqual(result["stats"]["classes"], 15)
        self.assertEqual(result["stats"]["hardConflicts"], 0)
        self.assertEqual(result["importInfo"]["warnings"], [])
        self.assertEqual(result["classes"][0]["name"], "五（1）")

        class_id = "g_import_5::c1"
        schedule = result["classSchedules"][class_id]
        self.assertEqual(schedule["0"]["subjectName"], "数学")
        self.assertEqual(schedule["0"]["teacherName"], "高超男")
        self.assertEqual(schedule["1"]["subjectName"], "语文")
        self.assertEqual(schedule["1"]["teacherName"], "沈中翱")
        self.assertEqual(schedule["29"]["subjectName"], "校本1")
        self.assertEqual(schedule["29"]["teacherName"], "高超男")

        # A slash marks a free period in the lower grades.
        lower_schedule = result["classSchedules"]["g_import_2::c1"]
        self.assertNotIn("3", lower_schedule)  # 周一第4节
        self.assertNotIn("9", lower_schedule)  # 周二第4节

        subject_by_name = {item["name"]: item["id"] for item in state["subjects"]}
        self.assertEqual(state["hours"]["g_import_5"][subject_by_name["语文"]], 6)
        self.assertEqual(state["hours"]["g_import_5"][subject_by_name["数学"]], 4)
        self.assertEqual(state["hours"]["g_import_1"][subject_by_name["语文"]], 8)

        # Imported results must also be valid for the existing Excel exporter.
        data = build_workbook_bytes(result)
        with ZipFile(BytesIO(data)) as archive:
            self.assertIn("xl/worksheets/sheet1.xml", archive.namelist())
            school_sheet = archive.read("xl/worksheets/sheet2.xml").decode("utf-8")
            self.assertIn("2026～2027学年第1学期", school_sheet)
            self.assertIn("全校总课表", school_sheet)
            self.assertIn('paperSize="8"', school_sheet)
            overview_and_sheets = "".join(
                archive.read(name).decode("utf-8")
                for name in archive.namelist()
                if name.startswith("xl/worksheets/")
            )
            self.assertIn("五（1）", overview_and_sheets)

    def test_imports_single_cell_subject_and_teacher_layout(self):
        imported = import_timetable_workbook(
            make_combined_cell_workbook(), "组合格课表.xlsx"
        )
        self.assertTrue(imported["success"], imported.get("errors"))
        state = imported["state"]
        result = imported["result"]
        self.assertEqual(state["meta"]["schoolName"], "测试小学")
        self.assertEqual(state["meta"]["termName"], "2027年春季学期")
        self.assertEqual(state["meta"]["days"], ["周一", "周二"])
        self.assertEqual(state["meta"]["periodsPerDay"], 2)
        self.assertEqual(len(state["grades"]), 1)
        self.assertEqual(state["grades"][0]["classCount"], 2)
        self.assertEqual(result["stats"]["lessons"], 7)
        # 张老师 is placed in both classes at Monday period 1 in the fixture.
        self.assertEqual(result["stats"]["hardConflicts"], 1)
        self.assertTrue(
            any("教师撞课" in warning for warning in result["importInfo"]["warnings"])
        )
        # The two classes have different Chinese hours; the max is used in the
        # editable table and the difference is reported.
        chinese_id = next(s["id"] for s in state["subjects"] if s["name"] == "语文")
        self.assertEqual(state["hours"][state["grades"][0]["id"]][chinese_id], 2)
        self.assertTrue(
            any("周课时不同" in warning for warning in result["importInfo"]["warnings"])
        )

    def test_rejects_unrelated_workbook_with_clear_message(self):
        data = make_combined_cell_workbook()
        # Replace the sheet with a worksheet containing unrelated cells only.
        with ZipFile(BytesIO(data)) as source:
            entries = {name: source.read(name) for name in source.namelist()}
        entries["xl/worksheets/sheet1.xml"] = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
            '<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>普通名单</t></is></c></row></sheetData>'
            "</worksheet>"
        ).encode("utf-8")
        output = BytesIO()
        with ZipFile(output, "w", ZIP_DEFLATED) as target:
            for name, content in entries.items():
                target.writestr(name, content)
        imported = import_timetable_workbook(output.getvalue(), "名单.xlsx")
        self.assertFalse(imported["success"])
        self.assertTrue(any("没有在这个 Excel 中找到" in error for error in imported["errors"]))
        self.assertTrue(any("星期" in error for error in imported["errors"]))


if __name__ == "__main__":
    unittest.main()

