"""Import an existing horizontal school timetable from an .xlsx workbook.

The reference layout groups each class into two rows: a course row followed by
its teacher row, with merged weekday headings across period columns.  The
importer also accepts a one-row-per-class variant where each cell contains
"课程名称" and "教师姓名" on separate lines.
"""

from __future__ import annotations

from collections import Counter, defaultdict
from dataclasses import dataclass
from io import BytesIO
import posixpath
import re
from pathlib import PurePosixPath
from typing import Any
from xml.etree import ElementTree as ET
from zipfile import BadZipFile, ZipFile


MAIN_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
DOC_REL_NS = (
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
)
PKG_REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"

DAY_NAMES = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"]
DAY_NUMBER = {"一": 1, "二": 2, "三": 3, "四": 4, "五": 5, "六": 6, "日": 7, "天": 7}
CN_GRADE = {"一": 1, "二": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9}
GRADE_NAMES = {
    1: "一年级",
    2: "二年级",
    3: "三年级",
    4: "四年级",
    5: "五年级",
    6: "六年级",
    7: "七年级",
    8: "八年级",
    9: "九年级",
}
SUBJECT_COLORS = [
    "#cf5b43",
    "#3f78a8",
    "#7a66a8",
    "#b2783f",
    "#3d8774",
    "#2d8a91",
    "#c26b8a",
    "#d18d37",
    "#6d8b45",
    "#6c7d92",
    "#5967a5",
    "#9a6652",
    "#4f8d76",
    "#a35674",
]

CELL_REF_RE = re.compile(r"^([A-Z]+)(\d+)$")
CLASS_LABEL_RE = re.compile(
    r"^(?:([一二三四五六七八九])(?:年级)?|(\d{1,2})(?:年级)?)\s*[（(]?\s*(\d{1,2})\s*[）)]?\s*班?$"
)
FREE_CELL_VALUES = {"", "/", "／", "—", "–", "-", "无", "空"}


class TimetableImportError(ValueError):
    """The workbook does not contain a timetable in a supported layout."""


@dataclass(frozen=True)
class CellRange:
    row1: int
    col1: int
    row2: int
    col2: int

    @property
    def top_left(self) -> tuple[int, int]:
        return self.row1, self.col1


@dataclass
class ClassBlock:
    label: str
    grade_number: int
    grade_name: str
    class_number: int
    grade_id: str
    class_id: str
    course_row: int
    teacher_row: int | None


def _column_index(letters: str) -> int:
    number = 0
    for letter in letters.upper():
        number = number * 26 + ord(letter) - 64
    return number


def _parse_cell_ref(reference: str) -> tuple[int, int]:
    match = CELL_REF_RE.match(reference.upper())
    if not match:
        raise ValueError(f"无效的单元格地址：{reference}")
    return int(match.group(2)), _column_index(match.group(1))


def _parse_range(reference: str) -> CellRange:
    if ":" in reference:
        left, right = reference.split(":", 1)
        row1, col1 = _parse_cell_ref(left)
        row2, col2 = _parse_cell_ref(right)
        return CellRange(min(row1, row2), min(col1, col2), max(row1, row2), max(col1, col2))
    row, col = _parse_cell_ref(reference)
    return CellRange(row, col, row, col)


def _clean_text(value: Any) -> str:
    return str(value or "").replace("\r\n", "\n").replace("\r", "\n").strip()


def _compact_text(value: Any) -> str:
    return re.sub(r"\s+", "", _clean_text(value))


def _normalise_day(value: Any) -> str | None:
    compact = _compact_text(value)
    match = re.fullmatch(r"(?:星期|周|礼拜)([一二三四五六日天])", compact)
    if not match:
        return None
    return DAY_NAMES[DAY_NUMBER[match.group(1)] - 1]


def _parse_period(value: Any) -> int | None:
    compact = _compact_text(value)
    compact = compact.translate(str.maketrans("０１２３４５６７８９", "0123456789"))
    match = re.fullmatch(r"(\d{1,2})(?:节|课时)?", compact)
    if not match:
        return None
    number = int(match.group(1))
    return number if 1 <= number <= 20 else None


def parse_class_label(value: Any) -> tuple[int, int, str] | None:
    """Return ``(grade_number, class_number, display_label)``."""

    text = _compact_text(value)
    text = text.translate(str.maketrans("０１２３４５６７８９", "0123456789"))
    text = text.replace("（", "(").replace("）", ")")
    match = CLASS_LABEL_RE.fullmatch(text)
    if not match:
        return None
    grade_number = CN_GRADE[match.group(1)] if match.group(1) else int(match.group(2))
    class_number = int(match.group(3))
    if grade_number not in GRADE_NAMES or not 1 <= class_number <= 40:
        return None
    grade_name = GRADE_NAMES[grade_number]
    compact = re.sub(r"\s+", "", text).replace("(", "（").replace(")", "）")
    if "年级" in compact:
        display_label = compact if compact.endswith("班") else f"{compact}班"
    else:
        display_label = f"{grade_name[0]}（{class_number}）"
    return grade_number, class_number, display_label


def split_combined_lesson(value: Any) -> tuple[str, str]:
    """Split a single cell such as ``语文\\n张老师`` into subject and teacher."""

    text = _clean_text(value)
    lines = [line.strip() for line in text.split("\n") if line.strip()]
    if len(lines) >= 2:
        subject = re.sub(r"\s+", "", lines[0])
        teacher = re.sub(r"\s+", " ", " ".join(lines[1:])).strip()
        return subject, teacher
    compact = re.sub(r"\s+", " ", text).strip()
    for separator in ("｜", "|", "：", ":"):
        if separator in compact:
            left, right = compact.split(separator, 1)
            if left.strip() and right.strip():
                return re.sub(r"\s+", "", left), right.strip()
    match = re.fullmatch(r"(.+?)\s+([\u3400-\u9fff·]{2,10})", compact)
    if match and len(re.sub(r"\s+", "", match.group(1))) <= 12:
        return re.sub(r"\s+", "", match.group(1)), match.group(2).strip()
    return re.sub(r"\s+", "", compact), ""


class SheetGrid:
    def __init__(self, name: str) -> None:
        self.name = name
        self.cells: dict[tuple[int, int], str] = {}
        self.merges: list[CellRange] = []
        self.max_row = 0
        self.max_col = 0

    def value(self, row: int, col: int) -> str:
        return self.cells.get((row, col), "")

    def merge_covering(self, row: int, col: int) -> CellRange | None:
        for area in self.merges:
            if area.row1 <= row <= area.row2 and area.col1 <= col <= area.col2:
                return area
        return None

    def merged_value(self, row: int, col: int) -> str:
        area = self.merge_covering(row, col)
        if area is None:
            return self.value(row, col)
        return self.value(area.row1, area.col1)


def _read_shared_strings(archive: ZipFile) -> list[str]:
    if "xl/sharedStrings.xml" not in archive.namelist():
        return []
    root = ET.fromstring(archive.read("xl/sharedStrings.xml"))
    values: list[str] = []
    for item in root.findall(f"{{{MAIN_NS}}}si"):
        values.append(
            "".join(node.text or "" for node in item.findall(f".//{{{MAIN_NS}}}t"))
        )
    return values


def _parse_sheet(xml_bytes: bytes, name: str, shared_strings: list[str]) -> SheetGrid:
    root = ET.fromstring(xml_bytes)
    grid = SheetGrid(name)
    for cell in root.findall(f".//{{{MAIN_NS}}}sheetData/{{{MAIN_NS}}}row/{{{MAIN_NS}}}c"):
        reference = cell.attrib.get("r", "")
        if not reference:
            continue
        try:
            row, col = _parse_cell_ref(reference)
        except ValueError:
            continue
        cell_type = cell.attrib.get("t", "")
        value = ""
        if cell_type == "inlineStr":
            value = "".join(
                node.text or ""
                for node in cell.findall(f".//{{{MAIN_NS}}}t")
            )
        else:
            node = cell.find(f"{{{MAIN_NS}}}v")
            if node is not None and node.text is not None:
                if cell_type == "s":
                    try:
                        value = shared_strings[int(node.text)]
                    except (ValueError, IndexError):
                        value = ""
                elif cell_type == "b":
                    value = "TRUE" if node.text == "1" else "FALSE"
                else:
                    value = node.text
        if value != "":
            grid.cells[(row, col)] = value
        grid.max_row = max(grid.max_row, row)
        grid.max_col = max(grid.max_col, col)
    for node in root.findall(f".//{{{MAIN_NS}}}mergeCells/{{{MAIN_NS}}}mergeCell"):
        reference = node.attrib.get("ref")
        if reference:
            try:
                grid.merges.append(_parse_range(reference))
            except ValueError:
                continue
    return grid


def _load_workbook_grids(data: bytes) -> list[SheetGrid]:
    try:
        archive = ZipFile(BytesIO(data))
    except (BadZipFile, OSError) as exc:
        raise TimetableImportError("无法读取这个 Excel 文件，请确认它是未加密的 .xlsx 或 .xlsm 文件。") from exc
    with archive:
        if "xl/workbook.xml" not in archive.namelist():
            raise TimetableImportError("文件中没有 Excel 工作簿结构，无法导入。")
        shared_strings = _read_shared_strings(archive)
        workbook_root = ET.fromstring(archive.read("xl/workbook.xml"))
        rels_root = ET.fromstring(archive.read("xl/_rels/workbook.xml.rels"))
        targets: dict[str, str] = {}
        for rel in rels_root.findall(f"{{{PKG_REL_NS}}}Relationship"):
            target = rel.attrib.get("Target", "")
            if target.startswith("/"):
                target = target.lstrip("/")
            else:
                target = posixpath.normpath(posixpath.join("xl", target))
            targets[rel.attrib.get("Id", "")] = target

        grids: list[SheetGrid] = []
        for sheet_node in workbook_root.findall(f".//{{{MAIN_NS}}}sheet"):
            name = sheet_node.attrib.get("name", "Sheet")
            relation_id = sheet_node.attrib.get(f"{{{DOC_REL_NS}}}id", "")
            target = targets.get(relation_id)
            if not target or target not in archive.namelist():
                continue
            try:
                grids.append(_parse_sheet(archive.read(target), name, shared_strings))
            except ET.ParseError:
                continue
        if not grids:
            raise TimetableImportError("工作簿里没有可读取的工作表。")
        return grids


def _find_layout(grid: SheetGrid) -> dict[str, Any]:
    if not grid.cells:
        raise TimetableImportError(f"工作表“{grid.name}”是空的。")

    day_rows: list[tuple[int, dict[str, int], int]] = []
    scan_rows = min(grid.max_row, 60)
    for row in range(1, scan_rows + 1):
        found: dict[str, int] = {}
        for col in range(1, min(grid.max_col, 80) + 1):
            day = _normalise_day(grid.value(row, col))
            if day and day not in found:
                found[day] = col
        if len(found) >= 2:
            day_rows.append((row, found, sum(found.values())))
    if not day_rows:
        raise TimetableImportError(
            f"工作表“{grid.name}”中没有找到“星期一”至“星期日”的表头。"
        )
    day_header_row, day_columns, _ = max(
        day_rows, key=lambda item: (len(item[1]), -item[0])
    )
    ordered_days = sorted(day_columns.items(), key=lambda item: item[1])

    day_spans: list[tuple[str, int, int]] = []
    for day, col in ordered_days:
        merge = grid.merge_covering(day_header_row, col)
        if merge is not None and merge.col2 > merge.col1:
            start, end = merge.col1, merge.col2
        else:
            start = end = col
        day_spans.append((day, start, end))
    day_spans.sort(key=lambda item: item[1])

    period_header_row = 0
    best_numeric_count = 0
    provisional: dict[str, list[tuple[int, int]]] = {}
    for row in range(day_header_row + 1, min(day_header_row + 5, grid.max_row) + 1):
        by_day: dict[str, list[tuple[int, int]]] = {}
        numeric_count = 0
        for day, start, end in day_spans:
            periods: list[tuple[int, int]] = []
            seen_numbers: set[int] = set()
            for col in range(start, end + 1):
                number = _parse_period(grid.value(row, col))
                if number is not None and number not in seen_numbers:
                    periods.append((number, col))
                    seen_numbers.add(number)
            if periods:
                by_day[day] = periods
                numeric_count += len(periods)
        if len(by_day) == len(day_spans) and numeric_count > best_numeric_count:
            period_header_row = row
            provisional = by_day
            best_numeric_count = numeric_count
    if not period_header_row:
        raise TimetableImportError(
            f"工作表“{grid.name}”的星期表头下方没有找到节次编号（1、2、3…）。"
        )

    period_columns: dict[str, dict[int, int]] = {}
    periods_per_day = 0
    for day, _start, _end in day_spans:
        columns = provisional.get(day, [])
        if not columns:
            raise TimetableImportError(
                f"工作表“{grid.name}”的“{day}”下方没有节次列。"
            )
        by_number = {number: col for number, col in columns}
        max_period = max(by_number)
        if set(by_number) != set(range(1, max_period + 1)):
            raise TimetableImportError(
                f"工作表“{grid.name}”的“{day}”节次编号不连续，当前识别为"
                f" {sorted(by_number)}。"
            )
        if periods_per_day and max_period != periods_per_day:
            raise TimetableImportError(
                f"工作表“{grid.name}”各天的节次数不一致（{periods_per_day} 与 {max_period}）。"
            )
        periods_per_day = max_period
        period_columns[day] = by_number

    first_day = day_spans[0][0]
    first_periods = period_columns[first_day]
    afternoon_periods: list[int] = []
    for row in range(day_header_row + 1, period_header_row):
        for number, col in first_periods.items():
            label = _compact_text(grid.merged_value(row, col))
            if "下午" in label:
                afternoon_periods.append(number)
    afternoon_start = min(afternoon_periods) if afternoon_periods else periods_per_day + 1
    afternoon_start = max(1, min(periods_per_day + 1, afternoon_start))

    timetable_cols = sorted(
        {
            col
            for columns in period_columns.values()
            for col in columns.values()
        }
    )
    if not timetable_cols:
        raise TimetableImportError(f"工作表“{grid.name}”没有找到可读取的课程列。")
    timetable_start = min(timetable_cols)
    return {
        "header_row": day_header_row,
        "period_header_row": period_header_row,
        "days": [day for day, _start, _end in day_spans],
        "day_positions": day_columns,
        "period_columns": period_columns,
        "periods_per_day": periods_per_day,
        "afternoon_start": afternoon_start,
        "timetable_start": timetable_start,
        "timetable_cols": timetable_cols,
    }


def _find_class_blocks(grid: SheetGrid, layout: dict[str, Any]) -> list[ClassBlock]:
    blocks: list[ClassBlock] = []
    label_cols = range(1, layout["timetable_start"])
    seen_keys: set[tuple[int, int]] = set()
    candidate_rows: list[tuple[int, tuple[int, int, str], int]] = []
    for row in range(layout["period_header_row"] + 1, grid.max_row + 1):
        parsed: tuple[int, int, str] | None = None
        label_col = 1
        for col in label_cols:
            parsed = parse_class_label(grid.merged_value(row, col))
            if parsed is not None:
                label_col = col
                break
        if parsed is None:
            continue
        # A merged class cell is encountered on its first row only if it is
        # anchored there; later rows of the same merge are skipped.
        merge = grid.merge_covering(row, label_col)
        if merge is not None and row != merge.row1:
            continue
        candidate_rows.append((row, parsed, label_col))

    for index, (label_row, parsed, _label_col) in enumerate(candidate_rows):
        grade_number, class_number, label = parsed
        if (grade_number, class_number) in seen_keys:
            raise TimetableImportError(
                f"课表中“{label}”出现了两次，无法判断应以哪一份为准。"
            )
        seen_keys.add((grade_number, class_number))
        next_label_row = (
            candidate_rows[index + 1][0]
            if index + 1 < len(candidate_rows)
            else grid.max_row + 1
        )
        teacher_row: int | None = None
        next_row = label_row + 1
        if next_row < next_label_row:
            # In paired-row layouts the row below every course row contains
            # teacher names. A blank spacer row remains a single-row block.
            if any(_clean_text(grid.value(next_row, col)) for col in layout["timetable_cols"]):
                teacher_row = next_row
        grade_name = GRADE_NAMES[grade_number]
        blocks.append(
            ClassBlock(
                label=label,
                grade_number=grade_number,
                grade_name=grade_name,
                class_number=class_number,
                grade_id=f"g_import_{grade_number}",
                class_id=f"g_import_{grade_number}::c{class_number}",
                course_row=label_row,
                teacher_row=teacher_row,
            )
        )
    if not blocks:
        raise TimetableImportError(
            f"工作表“{grid.name}”的课表区域中没有识别到班级名称，"
            "请确认班级写成“五（1）”“五年级1班”等形式。"
        )
    return blocks


def _extract_school_and_term(
    grid: SheetGrid, header_row: int, filename: str
) -> tuple[str, str]:
    title_candidates: list[str] = []
    term = ""
    for row in range(1, header_row):
        for col in range(1, min(grid.max_col, 12) + 1):
            value = _clean_text(grid.value(row, col))
            if not value:
                continue
            title_candidates.append(value)
            if not term and ("学期" in value or "学年度" in value or "学年" in value):
                term = re.sub(r"\s+", " ", value).strip()
    school = ""
    for value in title_candidates:
        collapsed = re.sub(r"\s+", " ", value).strip()
        match = re.match(r"^(.+?)(?:总课程表|课程表|总课表|课表)\s*$", collapsed)
        if match:
            school = match.group(1).strip()
            break
    if not school:
        fallback = PurePosixPath(filename).stem
        school = re.sub(r"(?:总课程表|课程表|总课表)\d*$", "", fallback).strip()
    return school, term


def _calculate_quality(
    days: list[str],
    periods_per_day: int,
    classes: list[dict[str, Any]],
    class_schedules: dict[str, dict[str, dict[str, Any]]],
    teachers: list[dict[str, Any]],
    teacher_schedules: dict[str, dict[str, dict[str, Any]]],
) -> dict[str, int]:
    duplicate_subject_days = 0
    for class_info in classes:
        schedule = class_schedules[class_info["id"]]
        daily: Counter[tuple[int, str]] = Counter()
        for entry in schedule.values():
            daily[(entry["dayIndex"], entry["subjectId"])] += 1
        duplicate_subject_days += sum(max(0, count - 1) for count in daily.values())
        for day_index in range(len(days)):
            for period_index in range(periods_per_day - 1):
                left = schedule.get(str(day_index * periods_per_day + period_index))
                right = schedule.get(str(day_index * periods_per_day + period_index + 1))
                if left and right and left["subjectId"] == right["subjectId"]:
                    duplicate_subject_days += 1

    max_teacher_run = 0
    long_teacher_runs = 0
    for teacher in teachers:
        schedule = teacher_schedules.get(teacher["id"], {})
        teacher_max = 0
        for day_index in range(len(days)):
            run = 0
            for period_index in range(periods_per_day):
                if str(day_index * periods_per_day + period_index) in schedule:
                    run += 1
                    teacher_max = max(teacher_max, run)
                else:
                    run = 0
        max_teacher_run = max(max_teacher_run, teacher_max)
        long_teacher_runs += max(0, teacher_max - 3)
    return {
        "duplicateSubjectDays": duplicate_subject_days,
        "maxTeacherRun": max_teacher_run,
        "longTeacherRuns": long_teacher_runs,
    }


def _parse_sheet_timetable(
    grid: SheetGrid, filename: str
) -> tuple[dict[str, Any], dict[str, Any], list[str]]:
    layout = _find_layout(grid)
    blocks = _find_class_blocks(grid, layout)
    warnings: list[str] = []
    days: list[str] = layout["days"]
    periods_per_day: int = layout["periods_per_day"]
    period_columns: dict[str, dict[int, int]] = layout["period_columns"]

    # Normalise grade/class numbers and reject holes that the editor cannot
    # represent with its "number of classes per grade" model.
    by_grade: dict[int, list[int]] = defaultdict(list)
    for block in blocks:
        by_grade[block.grade_number].append(block.class_number)
    for grade_number, numbers in by_grade.items():
        maximum = max(numbers)
        if sorted(numbers) != list(range(1, maximum + 1)):
            raise TimetableImportError(
                f"{GRADE_NAMES[grade_number]}识别到的班级为"
                f" {sorted(numbers)}，班级编号不连续，暂时无法导入。"
            )

    subject_names_order: list[str] = []
    teacher_names_order: list[str] = []
    placeholder_notes: dict[str, str] = {}
    raw_entries: list[dict[str, Any]] = []
    class_counts: dict[str, Counter[str]] = defaultdict(Counter)

    for block in blocks:
        for day_index, day in enumerate(days):
            for period_number, col in sorted(period_columns[day].items()):
                raw_course = _clean_text(grid.value(block.course_row, col))
                if raw_course in FREE_CELL_VALUES:
                    continue
                if block.teacher_row is not None:
                    subject_name = re.sub(r"\s+", "", raw_course)
                    teacher_name = re.sub(
                        r"\s+",
                        " ",
                        _clean_text(grid.value(block.teacher_row, col)),
                    ).strip()
                else:
                    subject_name, teacher_name = split_combined_lesson(raw_course)
                subject_name = subject_name.strip()
                if not subject_name or subject_name in FREE_CELL_VALUES:
                    continue
                if not teacher_name or teacher_name in FREE_CELL_VALUES:
                    teacher_name = f"待定·{block.label}{subject_name}教师"
                    placeholder_notes.setdefault(
                        teacher_name,
                        f"{block.label}{day}第 {period_number} 节“{subject_name}”未填写教师，"
                        f"已使用“{teacher_name}”。",
                    )
                if subject_name not in subject_names_order:
                    subject_names_order.append(subject_name)
                if teacher_name not in teacher_names_order:
                    teacher_names_order.append(teacher_name)
                slot = day_index * periods_per_day + (period_number - 1)
                raw_entries.append(
                    {
                        "block": block,
                        "slot": slot,
                        "dayIndex": day_index,
                        "periodIndex": period_number - 1,
                        "subjectName": subject_name,
                        "teacherName": teacher_name,
                    }
                )
                class_counts[block.class_id][subject_name] += 1

    warnings.extend(list(placeholder_notes.values())[:8])
    if len(placeholder_notes) > 8:
        warnings.append(
            f"另有 {len(placeholder_notes) - 8} 个缺少教师姓名的课程格，已自动使用待定教师。"
        )

    subject_ids = {
        name: f"s_import_{index + 1}"
        for index, name in enumerate(subject_names_order)
    }
    subjects_state = [
        {
            "id": subject_ids[name],
            "name": name,
            "color": SUBJECT_COLORS[index % len(SUBJECT_COLORS)],
        }
        for index, name in enumerate(subject_names_order)
    ]
    teacher_ids = {
        name: f"t_import_{index + 1}"
        for index, name in enumerate(teacher_names_order)
    }

    blocks_by_grade: dict[int, list[ClassBlock]] = defaultdict(list)
    for block in blocks:
        blocks_by_grade[block.grade_number].append(block)
    grades_state: list[dict[str, Any]] = []
    hours_state: dict[str, dict[str, int]] = {}
    for grade_number in sorted(by_grade, key=lambda number: min(
        blocks.index(block) for block in blocks if block.grade_number == number
    )):
        grade_blocks = sorted(
            blocks_by_grade[grade_number], key=lambda block: block.class_number
        )
        class_count = max(block.class_number for block in grade_blocks)
        grade_id = grade_blocks[0].grade_id
        grades_state.append(
            {
                "id": grade_id,
                "name": GRADE_NAMES[grade_number],
                "classCount": class_count,
            }
        )
        hours_state[grade_id] = {subject["id"]: 0 for subject in subjects_state}
        for subject_name, subject_id in subject_ids.items():
            counts = [class_counts[block.class_id][subject_name] for block in grade_blocks]
            if len(set(counts)) > 1:
                warnings.append(
                    f"{GRADE_NAMES[grade_number]}各班的“{subject_name}”周课时不同"
                    f"（{('、'.join(map(str, counts)))}），填写页按最多 {max(counts)} 节显示；"
                    "导入的课表本身仍保留每班实际安排。"
                )
            hours_state[grade_id][subject_id] = max(counts, default=0)

    constraints_state = {
        subject["id"]: {"blockedPeriods": [], "blockedDays": [], "maxPerDay": 0}
        for subject in subjects_state
    }

    assignments_by_teacher: dict[str, dict[tuple[str, str], set[int]]] = {
        name: defaultdict(set) for name in teacher_names_order
    }
    for raw in raw_entries:
        block: ClassBlock = raw["block"]
        assignments_by_teacher[raw["teacherName"]][
            (subject_ids[raw["subjectName"]], block.grade_id)
        ].add(block.class_number)

    teachers_state: list[dict[str, Any]] = []
    for name in teacher_names_order:
        assignments = []
        for (subject_id, grade_id), class_numbers in sorted(
            assignments_by_teacher[name].items(),
            key=lambda item: (
                next(
                    index
                    for index, grade in enumerate(grades_state)
                    if grade["id"] == item[0][1]
                ),
                next(
                    index
                    for index, subject in enumerate(subjects_state)
                    if subject["id"] == item[0][0]
                ),
            ),
        ):
            assignments.append(
                {
                    "subjectId": subject_id,
                    "gradeId": grade_id,
                    "classNumbers": sorted(class_numbers),
                }
            )
        teachers_state.append(
            {
                "id": teacher_ids[name],
                "name": name,
                "unavailable": [],
                "assignments": assignments,
            }
        )

    classes_result = [
        {
            "id": block.class_id,
            "gradeId": block.grade_id,
            "gradeName": block.grade_name,
            "classNumber": block.class_number,
            "name": block.label,
        }
        for block in blocks
    ]
    class_schedules: dict[str, dict[str, dict[str, Any]]] = {
        block.class_id: {} for block in blocks
    }
    teacher_schedules: dict[str, dict[str, dict[str, Any]]] = {
        teacher_ids[name]: {} for name in teacher_names_order
    }
    flat_entries: list[dict[str, Any]] = []
    teacher_occupancy: dict[tuple[str, int], list[str]] = defaultdict(list)
    for raw in raw_entries:
        block: ClassBlock = raw["block"]
        subject_id = subject_ids[raw["subjectName"]]
        teacher_id = teacher_ids[raw["teacherName"]]
        entry = {
            "classId": block.class_id,
            "className": block.label,
            "gradeId": block.grade_id,
            "subjectId": subject_id,
            "subjectName": raw["subjectName"],
            "teacherId": teacher_id,
            "teacherName": raw["teacherName"],
            "slot": raw["slot"],
            "dayIndex": raw["dayIndex"],
            "periodIndex": raw["periodIndex"],
        }
        class_schedules[block.class_id][str(raw["slot"])] = entry
        teacher_schedules[teacher_id][str(raw["slot"])] = entry
        flat_entries.append(entry)
        teacher_occupancy[(teacher_id, raw["slot"])].append(block.label)

    teacher_conflicts = sum(
        1 for occurrences in teacher_occupancy.values() if len(occurrences) > 1
    )
    conflict_details = [
        f"{next(teacher['name'] for teacher in teachers_state if teacher['id'] == teacher_id)}"
        f" 在{days[slot // periods_per_day]}第 {slot % periods_per_day + 1} 节"
        f"同时出现在 {'、'.join(occurrences)}。"
        for (teacher_id, slot), occurrences in teacher_occupancy.items()
        if len(occurrences) > 1
    ]
    if conflict_details:
        warnings.append(
            f"导入的原课表中发现 {teacher_conflicts} 处教师撞课，可在结果页手动调课修正。"
        )

    school, term = _extract_school_and_term(grid, layout["header_row"], filename)
    state = {
        # Imported schedules carry no inferred limits. Version 2 prevents the
        # UI's legacy max-per-day migration from adding a default limit to an
        # existing timetable.
        "version": 2,
        "meta": {
            "schoolName": school,
            "termName": term,
            "days": days,
            "periodsPerDay": periods_per_day,
            "afternoonStart": layout["afternoon_start"],
        },
        "grades": grades_state,
        "subjects": subjects_state,
        "hours": hours_state,
        "constraints": constraints_state,
        "teachers": teachers_state,
    }
    quality = _calculate_quality(
        days,
        periods_per_day,
        classes_result,
        class_schedules,
        teachers_state,
        teacher_schedules,
    )
    result = {
        "success": True,
        "imported": True,
        "school": school,
        "term": term,
        "days": days,
        "periodsPerDay": periods_per_day,
        "afternoonStart": layout["afternoon_start"],
        "subjects": subjects_state,
        "teachers": teachers_state,
        "classes": classes_result,
        "classSchedules": class_schedules,
        "teacherSchedules": teacher_schedules,
        "entries": flat_entries,
        "quality": quality,
        "stats": {
            "lessons": len(flat_entries),
            "classes": len(classes_result),
            "teachers": len(teachers_state),
            "subjects": len(subjects_state),
            "solveMs": 0,
            "restarts": 0,
            "iterations": 0,
            "hardConflicts": teacher_conflicts,
            "manualEdits": 0,
        },
        "importInfo": {
            "filename": filename,
            "sheetName": grid.name,
            "warnings": warnings,
            "conflicts": {
                "teacherSlot": teacher_conflicts,
                "details": conflict_details[:20],
            },
        },
    }
    return state, result, warnings


def import_timetable_workbook(data: bytes, filename: str = "课表.xlsx") -> dict[str, Any]:
    """Parse one workbook and return ``{success, state, result}``."""

    if not data:
        return {"success": False, "errors": ["没有收到课表文件内容。"]}
    if len(data) > 15 * 1024 * 1024:
        return {"success": False, "errors": ["课表文件超过 15 MB，暂时无法导入。"]}
    try:
        grids = _load_workbook_grids(data)
        errors: list[str] = []
        for grid in grids:
            try:
                state, result, _warnings = _parse_sheet_timetable(grid, filename)
                return {"success": True, "state": state, "result": result}
            except TimetableImportError as exc:
                errors.append(str(exc))
        unique_errors: list[str] = []
        for error in errors:
            if error not in unique_errors:
                unique_errors.append(error)
        return {
            "success": False,
            "errors": [
                "没有在这个 Excel 中找到符合格式的课表。",
                *unique_errors[:4],
                "支持“星期×节次为横向表头、每班课程行+教师行”的格式，"
                "或每个格子内按“课程名称 / 换行 / 教师姓名”填写的格式。",
            ],
        }
    except (TimetableImportError, ET.ParseError, KeyError, ValueError) as exc:
        return {"success": False, "errors": [str(exc)]}


__all__ = [
    "TimetableImportError",
    "import_timetable_workbook",
    "parse_class_label",
    "split_combined_lesson",
]

