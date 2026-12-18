"""Excel import/export for the teacher-assignment page.

The workbook follows the agreed three-sheet layout:
1. 任课明细 — one row per teacher/grade/subject/class-group
2. 教师设置 — unavailable periods and soft preferences
3. 填写说明 — valid grade/course names and examples
"""

from __future__ import annotations

from collections import defaultdict
from io import BytesIO
import re
import uuid
from typing import Any
from xml.sax.saxutils import escape
from zipfile import ZIP_DEFLATED, ZipFile

from excel_export import (
    XML_DECL,
    _cell,
    _column_name,
    _normalise_term,
    _row,
    _sheet_name,
    _xml_text,
)
from xlsx_import import SheetGrid, _load_workbook_grids


DAY_CHARS = ["一", "二", "三", "四", "五", "六", "日"]
DAY_PREFIX_TO_INDEX = {
    "一": 0,
    "二": 1,
    "三": 2,
    "四": 3,
    "五": 4,
    "六": 5,
    "日": 6,
    "天": 6,
}
BOOL_TEXT = {"是": True, "否": False, "√": True, "×": False, "1": True, "0": False}


def _clean(value: Any) -> str:
    return re.sub(r"\s+", " ", str(value or "")).strip()


def _compact(value: Any) -> str:
    return re.sub(r"\s+", "", str(value or ""))


def _format_classes(class_numbers: list[int], class_count: int) -> str:
    numbers = sorted(set(int(number) for number in class_numbers))
    if class_count > 0 and numbers == list(range(1, class_count + 1)):
        return "全部"
    return "、".join(str(number) for number in numbers)


def _format_unavailable(keys: list[str]) -> str:
    by_day: dict[int, list[int]] = defaultdict(list)
    for key in keys:
        match = re.fullmatch(r"(\d+)-(\d+)", str(key))
        if not match:
            continue
        day, period = int(match.group(1)), int(match.group(2))
        if 0 <= day < 7 and period >= 0:
            by_day[day].append(period + 1)
    parts: list[str] = []
    for day in sorted(by_day):
        periods = sorted(set(by_day[day]))
        ranges: list[str] = []
        start = previous = periods[0]
        for number in periods[1:] + [None]:
            if number is not None and number == previous + 1:
                previous = number
                continue
            ranges.append(
                str(start) if start == previous else f"{start}-{previous}"
            )
            if number is not None:
                start = previous = number
        parts.append(f"星期{DAY_CHARS[day]}第{'、'.join(ranges)}节")
    return "、".join(parts)


def _parse_unavailable(text: str, day_count: int, period_count: int) -> tuple[list[str], list[str]]:
    compact = _compact(text)
    if not compact:
        return [], []
    compact = compact.replace("，", "、").replace("；", "、").replace(";", "、")
    compact = compact.replace("/", "、").replace("－", "-").replace("—", "-").replace("~", "-").replace("～", "-")
    errors: list[str] = []
    keys: set[str] = set()
    for token in [part for part in compact.split("、") if part]:
        match = re.fullmatch(
            r"(?:星期|周|礼拜)?([一二三四五六日天])(?:第)?(\d+)(?:-(\d+))?(?:节)?",
            token,
        )
        if not match:
            errors.append(f"无法识别不可排时段“{token}”")
            continue
        day = DAY_PREFIX_TO_INDEX[match.group(1)]
        start = int(match.group(2))
        end = int(match.group(3) or start)
        if day >= day_count or not 1 <= start <= end <= period_count:
            errors.append(f"不可排时段“{token}”超出当前上课日或节次范围")
            continue
        for period in range(start, end + 1):
            keys.add(f"{day}-{period - 1}")
    return sorted(keys), errors


def _parse_class_numbers(text: str, class_count: int) -> tuple[list[int], str | None]:
    compact = _compact(text).replace("班级", "").replace("班", "")
    if compact in {"全部", "所有", "全年级"}:
        return list(range(1, class_count + 1)), None
    compact = (
        compact.replace("，", "、")
        .replace(",", "、")
        .replace("；", "、")
        .replace(";", "、")
        .replace("/", "、")
        .replace("～", "-")
        .replace("~", "-")
        .replace("至", "-")
    )
    numbers: set[int] = set()
    for token in [part for part in compact.split("、") if part]:
        range_match = re.fullmatch(r"(\d+)-(\d+)", token)
        if range_match:
            start, end = map(int, range_match.groups())
            if not 1 <= start <= end <= class_count:
                return [], f"班级“{text}”超出 1—{class_count} 班范围"
            numbers.update(range(start, end + 1))
            continue
        if not token.isdigit():
            return [], f"无法识别班级“{text}”"
        number = int(token)
        if not 1 <= number <= class_count:
            return [], f"班级“{text}”超出 1—{class_count} 班范围"
        numbers.add(number)
    if not numbers:
        return [], "班级不能为空"
    return sorted(numbers), None


class _TeacherBookWriter:
    def __init__(self) -> None:
        self.sheets: list[tuple[str, str]] = []
        self.used_names: set[str] = set()

    @staticmethod
    def _styles_xml() -> str:
        border = (
            '<border><left style="thin"><color rgb="FF8D969A"/></left>'
            '<right style="thin"><color rgb="FF8D969A"/></right>'
            '<top style="thin"><color rgb="FF8D969A"/></top>'
            '<bottom style="thin"><color rgb="FF8D969A"/></bottom>'
            "<diagonal/></border>"
        )
        fonts = [
            '<font><sz val="10"/><color rgb="FF243746"/><name val="微软雅黑"/></font>',
            '<font><b/><sz val="17"/><color rgb="FF17324D"/><name val="微软雅黑"/></font>',
            '<font><sz val="10"/><color rgb="FF677782"/><name val="微软雅黑"/></font>',
            '<font><b/><sz val="10.5"/><color rgb="FF243746"/><name val="微软雅黑"/></font>',
        ]
        xfs = [
            '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>',
            '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>',
            '<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>',
            '<xf numFmtId="0" fontId="3" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>',
            '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>',
            '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>',
            '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>',
        ]
        return (
            XML_DECL
            + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
            + f'<fonts count="{len(fonts)}">{"".join(fonts)}</fonts>'
            + '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>'
            + f"<borders><border><left/><right/><top/><bottom/><diagonal/></border>{border}</borders>"
            + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
            + f'<cellXfs count="{len(xfs)}">{"".join(xfs)}</cellXfs>'
            + '<cellStyles count="1"><cellStyle name="常规" xfId="0" builtinId="0"/></cellStyles>'
            + "</styleSheet>"
        )

    @staticmethod
    def _worksheet(
        rows: list[str],
        *,
        last_col: int,
        widths: list[float],
        merges: list[str],
        freeze_row: int,
    ) -> str:
        cols = "".join(
            f'<col min="{i}" max="{i}" width="{width:.1f}" customWidth="1"/>'
            for i, width in enumerate(widths, start=1)
        )
        pane = (
            f'<pane ySplit="{freeze_row}" topLeftCell="A{freeze_row + 1}" '
            'activePane="bottomLeft" state="frozen"/>'
            if freeze_row
            else ""
        )
        merge_xml = (
            f'<mergeCells count="{len(merges)}">'
            + "".join(f'<mergeCell ref="{area}"/>' for area in merges)
            + "</mergeCells>"
        )
        return (
            XML_DECL
            + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
            + '<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>'
            + f'<dimension ref="A1:{_column_name(last_col)}{max(1, len(rows))}"/>'
            + '<sheetViews><sheetView workbookViewId="0">'
            + pane
            + "</sheetView></sheetViews>"
            + '<sheetFormatPr defaultRowHeight="21"/>'
            + f"<cols>{cols}</cols><sheetData>"
            + "".join(rows)
            + "</sheetData>"
            + merge_xml
            + '<pageMargins left="0.472441" right="0.472441" top="0.590551" bottom="0.590551" header="0" footer="0"/>'
            + '<pageSetup paperSize="9" orientation="landscape" fitToWidth="1" fitToHeight="0"/>'
            + "</worksheet>"
        )

    def add_sheet(
        self,
        name: str,
        *,
        title: str,
        subtitle: str,
        headers: list[str],
        rows_values: list[list[Any]],
        widths: list[float],
        alignments: list[str] | None = None,
    ) -> None:
        last_col = len(headers)
        rows = [
            _row(1, 29, [_cell("A1", title, 1)]),
            _row(2, 19, [_cell("A2", subtitle, 2)]),
            _row(
                3,
                28,
                [
                    _cell(f"{_column_name(col)}3", header, 3)
                    for col, header in enumerate(headers, start=1)
                ],
            ),
        ]
        for row_index, values in enumerate(rows_values, start=4):
            cells = []
            for col, value in enumerate(values, start=1):
                style = (
                    5
                    if alignments and alignments[col - 1] == "left"
                    else 4
                )
                cells.append(_cell(f"{_column_name(col)}{row_index}", value, style))
            rows.append(_row(row_index, 27, cells))
        xml = self._worksheet(
            rows,
            last_col=last_col,
            widths=widths,
            merges=[
                f"A1:{_column_name(last_col)}1",
                f"A2:{_column_name(last_col)}2",
            ],
            freeze_row=3,
        )
        self.sheets.append((_sheet_name(name, self.used_names), xml))

    def add_instructions(
        self,
        *,
        title: str,
        subtitle: str,
        grades: list[dict[str, Any]],
        subjects: list[dict[str, Any]],
    ) -> None:
        lines: list[list[Any]] = [
            ["工作表", "用途"],
            ["任课明细", "一行填一位教师在一个年级教一门课的一个或多个班级。"],
            ["教师设置", "填写每位教师的不可排时段和连续上课偏好。"],
            ["填写说明", "本页仅作填写参考，不参与导入。"],
            [],
            ["字段", "填写方式"],
            ["年级", "必须与下面已有年级完全一致：" + "、".join(item["name"] for item in grades)],
            ["课程", "必须与下面已有课程完全一致：" + "、".join(item["name"] for item in subjects)],
            ["班级", "可填“全部”“1、2”“1-4”；例如 1、2 表示同时教 1 班和 2 班。"],
            ["每周课时", "由系统按每班周课时自动计算，导入时忽略本列。"],
            ["不可排时段", "例如：星期一第1-2节、星期五第7节；也可写 周一1-2、周五7。"],
            ["最多连续上课", "填“不限制”或 1—12 的整数。"],
            ["尽量一天连排 / 尽量留午休", "填“是”或“否”。"],
            [],
            ["任课明细示例", "教师姓名 / 年级 / 班级 / 课程"],
            ["示例1", "张老师 / 一年级 / 1、2 / 语文"],
            ["示例2", "陈老师 / 一年级 / 全部 / 英语"],
        ]
        last_col = 2
        rows = [
            _row(1, 29, [_cell("A1", title, 1)]),
            _row(2, 19, [_cell("A2", subtitle, 2)]),
        ]
        for row_index, values in enumerate(lines, start=4):
            if not values:
                rows.append(_row(row_index, 9, []))
                continue
            height = 42 if row_index >= 10 else 25
            cells = [
                _cell(f"A{row_index}", values[0], 3 if row_index in {4, 5, 15} else 5),
                _cell(
                    f"B{row_index}",
                    values[1] if len(values) > 1 else "",
                    5,
                ),
            ]
            rows.append(_row(row_index, height, cells))
        xml = self._worksheet(
            rows,
            last_col=last_col,
            widths=[24, 92],
            merges=["A1:B1", "A2:B2"],
            freeze_row=0,
        )
        self.sheets.append((_sheet_name("填写说明", self.used_names), xml))

    def to_bytes(self) -> bytes:
        content_types = (
            XML_DECL
            + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
            + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            + '<Default Extension="xml" ContentType="application/xml"/>'
            + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
            + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
            + "".join(
                f'<Override PartName="/xl/worksheets/sheet{i}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
                for i in range(1, len(self.sheets) + 1)
            )
            + "</Types>"
        )
        root_rels = (
            XML_DECL
            + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
            + "</Relationships>"
        )
        workbook = (
            XML_DECL
            + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
            + 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
            + "<sheets>"
            + "".join(
                f'<sheet name="{_xml_text(name)}" sheetId="{i}" r:id="rId{i}"/>'
                for i, (name, _xml) in enumerate(self.sheets, start=1)
            )
            + "</sheets></workbook>"
        )
        rels = (
            XML_DECL
            + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            + "".join(
                f'<Relationship Id="rId{i}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet{i}.xml"/>'
                for i in range(1, len(self.sheets) + 1)
            )
            + f'<Relationship Id="rId{len(self.sheets) + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
            + "</Relationships>"
        )
        output = BytesIO()
        with ZipFile(output, "w", ZIP_DEFLATED) as archive:
            archive.writestr("[Content_Types].xml", content_types)
            archive.writestr("_rels/.rels", root_rels)
            archive.writestr("xl/workbook.xml", workbook)
            archive.writestr("xl/_rels/workbook.xml.rels", rels)
            archive.writestr("xl/styles.xml", self._styles_xml())
            for i, (_name, xml) in enumerate(self.sheets, start=1):
                archive.writestr(f"xl/worksheets/sheet{i}.xml", xml)
        return output.getvalue()


def build_teacher_workbook_bytes(
    state: dict[str, Any], *, template_only: bool = False
) -> bytes:
    school = str(state.get("meta", {}).get("schoolName") or "").strip() or "学校名称"
    term = _normalise_term(str(state.get("meta", {}).get("termName") or ""))
    grades = sorted(
        list(state.get("grades") or []),
        key=lambda item: str(item.get("name") or ""),
    )
    subjects = list(state.get("subjects") or [])
    grade_by_id = {item["id"]: item for item in grades}
    subject_by_id = {item["id"]: item for item in subjects}
    hours = state.get("hours") or {}
    teachers = [] if template_only else list(state.get("teachers") or [])

    assignment_rows: list[list[Any]] = []
    for teacher in teachers:
        for assignment in teacher.get("assignments") or []:
            grade = grade_by_id.get(assignment.get("gradeId"))
            subject = subject_by_id.get(assignment.get("subjectId"))
            if not grade or not subject:
                continue
            class_numbers = sorted(
                set(int(number) for number in assignment.get("classNumbers") or [])
            )
            per_class = int(
                (hours.get(grade["id"]) or {}).get(subject["id"]) or 0
            )
            assignment_rows.append(
                [
                    teacher.get("name", ""),
                    grade["name"],
                    _format_classes(class_numbers, int(grade.get("classCount") or 0)),
                    subject["name"],
                    per_class * len(class_numbers),
                    "",
                ]
            )
    preference_rows: list[list[Any]] = []
    for teacher in teachers:
        prefs = teacher.get("preferences") or {}
        max_consecutive = int(prefs.get("maxConsecutive") or 0)
        preference_rows.append(
            [
                teacher.get("name", ""),
                _format_unavailable(teacher.get("unavailable") or []),
                "不限制" if max_consecutive == 0 else max_consecutive,
                "是" if prefs.get("preferConsecutive") else "否",
                "是" if prefs.get("preferLunchBreak") else "否",
                "",
            ]
        )

    writer = _TeacherBookWriter()
    writer.add_sheet(
        "任课明细",
        title=school,
        subtitle=term,
        headers=["教师姓名", "年级", "班级", "课程", "每周课时（自动）", "备注"],
        rows_values=assignment_rows,
        widths=[16, 14, 16, 18, 17, 24],
    )
    writer.add_sheet(
        "教师设置",
        title=school,
        subtitle=term,
        headers=[
            "教师姓名",
            "不可排时段",
            "最多连续上课",
            "尽量一天连排",
            "尽量留午休",
            "备注",
        ],
        rows_values=preference_rows,
        widths=[16, 38, 18, 18, 18, 24],
        alignments=["center", "left", "center", "center", "center", "left"],
    )
    writer.add_instructions(
        title=school,
        subtitle=term,
        grades=grades,
        subjects=subjects,
    )
    return writer.to_bytes()


def _find_header(
    grid: SheetGrid, aliases: dict[str, tuple[str, ...]]
) -> tuple[int, dict[str, int]] | None:
    for row in range(1, min(grid.max_row, 40) + 1):
        columns: dict[str, int] = {}
        for col in range(1, min(grid.max_col, 30) + 1):
            header = _compact(grid.value(row, col)).replace("（", "(").replace("）", ")")
            for field, names in aliases.items():
                if any(header == name or header.startswith(name + "(") for name in names):
                    columns[field] = col
                    break
        if all(field in columns for field in aliases):
            return row, columns
    return None


def _coverage_for_teachers(
    state: dict[str, Any], teachers: list[dict[str, Any]]
) -> dict[str, Any]:
    pairs: dict[tuple[str, int, str], list[str]] = {}
    for grade in state.get("grades") or []:
        for number in range(1, int(grade.get("classCount") or 0) + 1):
            for subject in state.get("subjects") or []:
                hours_value = int(
                    ((state.get("hours") or {}).get(grade["id"]) or {}).get(
                        subject["id"]
                    )
                    or 0
                )
                if hours_value > 0:
                    pairs[(grade["id"], number, subject["id"])] = []
    for teacher in teachers:
        for assignment in teacher.get("assignments") or []:
            for number in assignment.get("classNumbers") or []:
                key = (
                    assignment.get("gradeId", ""),
                    int(number),
                    assignment.get("subjectId", ""),
                )
                if key in pairs and teacher["id"] not in pairs[key]:
                    pairs[key].append(teacher["id"])
    covered = sum(1 for ids in pairs.values() if len(ids) == 1)
    missing = sum(1 for ids in pairs.values() if not ids)
    duplicates = sum(1 for ids in pairs.values() if len(ids) > 1)
    return {
        "covered": covered,
        "total": len(pairs),
        "missing": missing,
        "duplicates": duplicates,
    }


def _assignment_signature(teacher: dict[str, Any]) -> str:
    items = []
    for assignment in teacher.get("assignments") or []:
        items.append(
            (
                assignment.get("gradeId", ""),
                assignment.get("subjectId", ""),
                tuple(sorted(assignment.get("classNumbers") or [])),
            )
        )
    return repr(sorted(items))


def preview_teacher_import(
    data: bytes, filename: str, state: dict[str, Any]
) -> dict[str, Any]:
    if not data:
        return {"success": False, "errors": ["没有收到教师任课 Excel 文件。"]}
    if len(data) > 12 * 1024 * 1024:
        return {"success": False, "errors": ["文件超过 12 MB，请检查是否选错文件。"]}
    try:
        grids = _load_workbook_grids(data)
    except Exception as exc:
        return {"success": False, "errors": [str(exc)]}

    detail_grid = next((g for g in grids if "任课明细" in g.name), None)
    settings_grid = next((g for g in grids if "教师设置" in g.name), None)
    errors: list[tuple[str, int | None, str]] = []
    warnings: list[str] = []
    if detail_grid is None:
        return {
            "success": False,
            "errors": ["工作簿中缺少“任课明细”工作表。"],
        }

    days = list((state.get("meta") or {}).get("days") or [])
    periods = int((state.get("meta") or {}).get("periodsPerDay") or 0)
    grades = list(state.get("grades") or [])
    subjects = list(state.get("subjects") or [])
    grade_by_name = {str(item.get("name") or "").strip(): item for item in grades}
    subject_by_name = {str(item.get("name") or "").strip(): item for item in subjects}
    hours = state.get("hours") or {}
    existing_teachers = list(state.get("teachers") or [])
    existing_by_name = {
        str(teacher.get("name") or "").strip(): teacher
        for teacher in existing_teachers
    }

    header = _find_header(
        detail_grid,
        {
            "teacher": ("教师姓名", "老师姓名", "姓名"),
            "grade": ("年级",),
            "classes": ("班级",),
            "subject": ("课程", "学科"),
        },
    )
    if header is None:
        return {
            "success": False,
            "errors": ["“任课明细”中没有找到教师姓名、年级、班级、课程表头。"],
        }
    header_row, columns = header
    optional_columns: dict[str, int] = {}
    for col in range(1, detail_grid.max_col + 1):
        label = _compact(detail_grid.value(header_row, col))
        if label.startswith("每周课时"):
            optional_columns["hours"] = col

    teacher_rows: dict[str, dict[str, Any]] = {}
    assignment_owner: dict[tuple[str, int, str], tuple[str, int]] = {}
    row_count = 0
    for row in range(header_row + 1, detail_grid.max_row + 1):
        name = _clean(detail_grid.value(row, columns["teacher"]))
        grade_text = _clean(detail_grid.value(row, columns["grade"]))
        class_text = _clean(detail_grid.value(row, columns["classes"]))
        subject_text = _clean(detail_grid.value(row, columns["subject"]))
        if not any((name, grade_text, class_text, subject_text)):
            continue
        row_count += 1
        row_errors: list[str] = []
        if not name:
            row_errors.append("教师姓名不能为空")
        if not grade_text:
            row_errors.append("年级不能为空")
        if not class_text:
            row_errors.append("班级不能为空")
        if not subject_text:
            row_errors.append("课程不能为空")
        grade = grade_by_name.get(grade_text)
        subject = subject_by_name.get(subject_text)
        if grade_text and grade is None:
            row_errors.append(f"系统中没有年级“{grade_text}”")
        if subject_text and subject is None:
            row_errors.append(f"系统中没有课程“{subject_text}”")
        class_numbers: list[int] = []
        if grade and class_text:
            class_numbers, class_error = _parse_class_numbers(
                class_text, int(grade.get("classCount") or 0)
            )
            if class_error:
                row_errors.append(class_error)
        if grade and subject:
            per_class = int(
                (hours.get(grade["id"]) or {}).get(subject["id"]) or 0
            )
            if per_class <= 0:
                row_errors.append(
                    f"{grade['name']}没有开设“{subject['name']}”或周课时为 0"
                )
            if "hours" in optional_columns:
                raw_hours = _compact(detail_grid.value(row, optional_columns["hours"]))
                if raw_hours:
                    try:
                        provided = int(float(raw_hours))
                        calculated = per_class * len(class_numbers)
                        if provided != calculated:
                            warnings.append(
                                f"任课明细第 {row} 行每周课时填 {provided}，系统按周课时计算为 {calculated}，已以系统设置为准。"
                            )
                    except ValueError:
                        warnings.append(
                            f"任课明细第 {row} 行“每周课时”不是数字，已忽略。"
                        )
        if row_errors:
            errors.append(("任课明细", row, "；".join(row_errors)))
            continue
        assert grade and subject
        teacher = teacher_rows.setdefault(
            name,
            {
                "name": name,
                "assignments": {},
                "source_rows": [],
                "settings_seen": False,
            },
        )
        teacher["source_rows"].append(row)
        for number in class_numbers:
            owner_key = (grade["id"], number, subject["id"])
            if owner_key in assignment_owner:
                owner, owner_row = assignment_owner[owner_key]
                if owner != name:
                    errors.append(
                        (
                            "任课明细",
                            row,
                            f"{grade['name']}{number}班“{subject['name']}”已由 {owner} 在第 {owner_row} 行安排，不能再分配给 {name}",
                        )
                    )
                continue
            assignment_owner[owner_key] = (name, row)
            pair_key = (grade["id"], subject["id"])
            teacher["assignments"].setdefault(pair_key, set()).add(number)

    # Sheet 2: settings.
    settings_by_name: dict[str, dict[str, Any]] = {}
    if settings_grid is not None:
        setting_header = _find_header(
            settings_grid,
            {
                "teacher": ("教师姓名", "老师姓名", "姓名"),
                "unavailable": ("不可排时段",),
            },
        )
        if setting_header is None:
            warnings.append("“教师设置”中没有找到教师姓名、不可排时段表头，已使用默认设置。")
        else:
            s_header_row, s_columns = setting_header
            s_optional: dict[str, int] = {}
            for col in range(1, settings_grid.max_col + 1):
                label = _compact(settings_grid.value(s_header_row, col))
                if label.startswith("最多连续上课"):
                    s_optional["max"] = col
                elif label.startswith("尽量一天连排") or label.startswith("尽量连排"):
                    s_optional["consecutive"] = col
                elif label.startswith("尽量留午休"):
                    s_optional["lunch"] = col
            for row in range(s_header_row + 1, settings_grid.max_row + 1):
                name = _clean(settings_grid.value(row, s_columns["teacher"]))
                unavailable_text = _clean(
                    settings_grid.value(row, s_columns["unavailable"])
                )
                if not name and not unavailable_text:
                    continue
                if not name:
                    errors.append(("教师设置", row, "教师姓名不能为空"))
                    continue
                unavailable, unavailable_errors = _parse_unavailable(
                    unavailable_text, len(days), periods
                )
                if unavailable_errors:
                    errors.append(
                        ("教师设置", row, "；".join(unavailable_errors))
                    )
                max_value = 0
                if "max" in s_optional:
                    raw_max = _compact(
                        settings_grid.value(row, s_optional["max"])
                    )
                    if raw_max and raw_max not in {"不限制", "无", "不限"}:
                        try:
                            max_value = int(float(raw_max))
                            if not 0 <= max_value <= periods:
                                raise ValueError
                        except ValueError:
                            errors.append(
                                (
                                    "教师设置",
                                    row,
                                    f"最多连续上课“{raw_max}”应为“不限制”或 0—{periods} 的数字",
                                )
                            )
                            max_value = 0
                bool_values: dict[str, bool] = {}
                for field, col_key, label in [
                    ("consecutive", "consecutive", "尽量一天连排"),
                    ("lunch", "lunch", "尽量留午休"),
                ]:
                    value = False
                    if col_key in s_optional:
                        raw_value = _compact(
                            settings_grid.value(row, s_optional[col_key])
                        )
                        if raw_value:
                            if raw_value in BOOL_TEXT:
                                value = BOOL_TEXT[raw_value]
                            else:
                                errors.append(
                                    (
                                        "教师设置",
                                        row,
                                        f"“{label}”请填写“是”或“否”",
                                    )
                                )
                    bool_values[field] = value
                settings_by_name[name] = {
                    "unavailable": unavailable,
                    "preferences": {
                        "maxConsecutive": max_value,
                        "preferConsecutive": bool_values["consecutive"],
                        "preferLunchBreak": bool_values["lunch"],
                    },
                }
                if name not in teacher_rows:
                    teacher_rows[name] = {
                        "name": name,
                        "assignments": {},
                        "source_rows": [],
                        "settings_seen": True,
                    }

    if not teacher_rows and not errors:
        errors.append(("任课明细", None, "没有可导入的教师任课数据"))

    incoming: list[dict[str, Any]] = []
    for index, (name, bundle) in enumerate(teacher_rows.items(), start=1):
        existing = existing_by_name.get(name)
        teacher_id = existing.get("id") if existing else f"t_excel_{uuid.uuid4().hex[:8]}"
        if bundle["assignments"]:
            assignments = [
                {
                    "subjectId": subject_id,
                    "gradeId": grade_id,
                    "classNumbers": sorted(numbers),
                }
                for (grade_id, subject_id), numbers in sorted(
                    bundle["assignments"].items(),
                    key=lambda item: (
                        next(
                            (
                                i
                                for i, grade in enumerate(grades)
                                if grade["id"] == item[0][0]
                            ),
                            999,
                        ),
                        next(
                            (
                                i
                                for i, subject in enumerate(subjects)
                                if subject["id"] == item[0][1]
                            ),
                            999,
                        ),
                    ),
                )
            ]
        elif existing:
            assignments = [
                {
                    "subjectId": item["subjectId"],
                    "gradeId": item["gradeId"],
                    "classNumbers": sorted(item["classNumbers"]),
                }
                for item in existing.get("assignments") or []
            ]
        else:
            assignments = []
        settings = settings_by_name.get(name)
        if settings is None:
            if existing:
                settings = {
                    "unavailable": list(existing.get("unavailable") or []),
                    "preferences": dict(
                        existing.get("preferences")
                        or {
                            "maxConsecutive": 0,
                            "preferConsecutive": False,
                            "preferLunchBreak": False,
                        }
                    ),
                }
            else:
                settings = {
                    "unavailable": [],
                    "preferences": {
                        "maxConsecutive": 0,
                        "preferConsecutive": False,
                        "preferLunchBreak": False,
                    },
                }
        incoming.append(
            {
                "id": teacher_id,
                "name": name,
                "unavailable": settings["unavailable"],
                "preferences": settings["preferences"],
                "assignments": assignments,
            }
        )

    incoming_by_name = {teacher["name"]: teacher for teacher in incoming}
    merged: list[dict[str, Any]] = []
    used_names: set[str] = set()
    for existing in existing_teachers:
        name = existing["name"]
        replacement = incoming_by_name.get(name)
        if replacement:
            merged.append(replacement)
            used_names.add(name)
        else:
            merged.append(existing)
    for teacher in incoming:
        if teacher["name"] not in used_names:
            merged.append(teacher)

    new_count = sum(1 for teacher in incoming if teacher["name"] not in existing_by_name)
    updated_count = 0
    unchanged_count = 0
    for teacher in incoming:
        existing = existing_by_name.get(teacher["name"])
        if not existing:
            continue
        same_assignments = _assignment_signature(existing) == _assignment_signature(
            teacher
        )
        same_settings = (
            sorted(existing.get("unavailable") or [])
            == sorted(teacher.get("unavailable") or [])
            and (existing.get("preferences") or {})
            == (teacher.get("preferences") or {})
        )
        if same_assignments and same_settings:
            unchanged_count += 1
        else:
            updated_count += 1

    error_messages = [
        f"{sheet}{f'第 {row} 行' if row else ''}：{message}"
        for sheet, row, message in errors
    ]
    return {
        "success": not errors,
        "filename": filename,
        "incomingTeachers": incoming,
        "mergeTeachers": merged,
        "overwriteTeachers": incoming,
        "summary": {
            "sourceRows": row_count,
            "teachers": len(incoming),
            "newTeachers": new_count,
            "updatedTeachers": updated_count,
            "unchangedTeachers": unchanged_count,
            "mergeCoverage": _coverage_for_teachers(state, merged),
            "overwriteCoverage": _coverage_for_teachers(state, incoming),
        },
        "warnings": warnings,
        "errors": error_messages,
    }


__all__ = ["build_teacher_workbook_bytes", "preview_teacher_import"]

