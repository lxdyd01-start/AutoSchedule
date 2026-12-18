"""Create a formatted, dependency-free .xlsx workbook for a solved timetable."""

from __future__ import annotations

from io import BytesIO
import re
from typing import Any
from xml.sax.saxutils import escape
from zipfile import ZIP_DEFLATED, ZipFile


XML_DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
INVALID_XML_CHARS = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f]")


def _xml_text(value: Any) -> str:
    text = INVALID_XML_CHARS.sub("", str(value))
    return escape(text)


def _argb(hex_color: str, alpha: str = "FF") -> str:
    value = str(hex_color or "#4f7cac").strip().lstrip("#")
    if len(value) == 3:
        value = "".join(char * 2 for char in value)
    if not re.fullmatch(r"[0-9a-fA-F]{6}", value):
        value = "4F7CAC"
    return f"{alpha}{value.upper()}"


def _blend_with_white(hex_color: str, ratio: float = 0.8) -> str:
    value = str(hex_color or "#4f7cac").strip().lstrip("#")
    if len(value) == 3:
        value = "".join(char * 2 for char in value)
    if not re.fullmatch(r"[0-9a-fA-F]{6}", value):
        value = "4F7CAC"
    rgb = [int(value[i : i + 2], 16) for i in (0, 2, 4)]
    mixed = [round(channel * (1 - ratio) + 255 * ratio) for channel in rgb]
    return "".join(f"{channel:02X}" for channel in mixed)


def _normalise_term(term: str) -> str:
    raw = str(term or "").strip()
    if not raw:
        return ""
    cn_numbers = {
        "一": "1",
        "二": "2",
        "三": "3",
        "四": "4",
        "五": "5",
        "六": "6",
        "七": "7",
        "八": "8",
        "九": "9",
        "十": "10",
    }
    match = re.match(
        r"^(\d{4})\s*(?:至|～|~|-|—|–)\s*(\d{4})\s*学年度?\s*第?\s*([一二三四五六七八九十\d]+)\s*学期?$",
        raw,
    )
    if match:
        number = cn_numbers.get(match.group(3), match.group(3))
        return f"{match.group(1)}～{match.group(2)}学年第{number}学期"
    return re.sub(r"\s+", " ", raw)


def _normalise_day_label(day: str) -> str:
    mapping = {
        "周一": "星期一",
        "周二": "星期二",
        "周三": "星期三",
        "周四": "星期四",
        "周五": "星期五",
        "周六": "星期六",
        "周日": "星期日",
        "周天": "星期日",
    }
    return mapping.get(str(day).strip(), str(day).strip())


def _estimate_font_pt(
    *,
    cols: int,
    rows: int,
    width_mm: float,
    height_mm: float,
    max_main_chars: int,
    max_meta_chars: int,
    cap_main: float,
    min_main: float,
) -> tuple[float, float]:
    column_width = width_mm / max(1, cols)
    row_height = height_mm / max(1, rows)
    width_main = (column_width - 1.0) / (max(1, max_main_chars) * 0.3528)
    width_meta = (column_width - 0.8) / (max(1, max_meta_chars) * 0.36)
    height_main = (row_height - 0.8) / 0.3528
    main = max(min_main, min(cap_main, width_main, height_main * 0.82))
    meta = max(4.5, min(main * 0.78, width_meta, height_main * 0.62))
    return round(main, 1), round(meta, 1)


def _column_name(index: int) -> str:
    name = ""
    while index > 0:
        index, remainder = divmod(index - 1, 26)
        name = chr(65 + remainder) + name
    return name


def _sheet_name(raw: str, used: set[str]) -> str:
    cleaned = re.sub(r"[\[\]:*?/\\]", " ", raw).strip(" '") or "课表"
    cleaned = cleaned[:31]
    candidate = cleaned
    suffix = 2
    while candidate.casefold() in used:
        tail = f"({suffix})"
        candidate = f"{cleaned[: 31 - len(tail)]}{tail}"
        suffix += 1
    used.add(candidate.casefold())
    return candidate


def _cell(
    reference: str,
    value: Any = "",
    style: int = 0,
    *,
    numeric: bool = False,
) -> str:
    if value is None:
        value = ""
    if numeric:
        return f'<c r="{reference}" s="{style}"><v>{value}</v></c>'
    text = str(value)
    if not text:
        return f'<c r="{reference}" s="{style}"/>'
    return (
        f'<c r="{reference}" s="{style}" t="inlineStr"><is><t xml:space="preserve">'
        f"{_xml_text(text)}</t></is></c>"
    )


def _rich_cell(
    reference: str,
    main_text: Any,
    meta_text: Any,
    *,
    main_size: float,
    meta_size: float,
    style: int,
) -> str:
    main_xml = _xml_text(main_text)
    meta_xml = _xml_text(meta_text)
    return (
        f'<c r="{reference}" s="{style}" t="inlineStr"><is>'
        "<r><rPr><b/><sz val=\""
        f'{main_size:.1f}'
        '\"/><color rgb=\"FF243746\"/><rFont val=\"微软雅黑\"/></rPr>'
        f'<t xml:space="preserve">{main_xml}</t></r>'
        "<r><rPr><sz val=\""
        f'{meta_size:.1f}'
        '\"/><color rgb=\"FF5F7078\"/><rFont val=\"微软雅黑\"/></rPr>'
        f'<t xml:space="preserve">\n{meta_xml}</t></r>'
        "</is></c>"
    )


def _row(index: int, height: float, cells: list[str]) -> str:
    return (
        f'<row r="{index}" ht="{height:.1f}" customHeight="1">'
        + "".join(cells)
        + "</row>"
    )


def _worksheet(
    rows: list[str],
    *,
    last_col: int,
    widths: list[float],
    merges: list[str] | None = None,
    auto_filter: str | None = None,
    freeze_row: int = 3,
    paper_size: int = 9,
    fit_to_height: int = 0,
    margins_mm: tuple[float, float, float, float] = (15, 15, 12, 12),
) -> str:
    cols = "".join(
        f'<col min="{index}" max="{index}" width="{width:.1f}" customWidth="1"/>'
        for index, width in enumerate(widths, start=1)
    )
    merge_xml = ""
    if merges:
        merge_xml = (
            f'<mergeCells count="{len(merges)}">'
            + "".join(f'<mergeCell ref="{area}"/>' for area in merges)
            + "</mergeCells>"
        )
    pane = (
        f'<pane ySplit="{freeze_row}" topLeftCell="A{freeze_row + 1}" '
        'activePane="bottomLeft" state="frozen"/>'
        if freeze_row
        else ""
    )
    return (
        XML_DECL
        + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        + '<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>'
        + f'<dimension ref="A1:{_column_name(last_col)}{max(1, len(rows))}"/>'
        + '<sheetViews><sheetView workbookViewId="0">'
        + pane
        + "</sheetView></sheetViews>"
        + '<sheetFormatPr defaultRowHeight="22"/>'
        + f"<cols>{cols}</cols>"
        + "<sheetData>"
        + "".join(rows)
        + "</sheetData>"
        + (f'<autoFilter ref="{auto_filter}"/>' if auto_filter else "")
        + merge_xml
        + (
            f'<pageMargins left="{margins_mm[3] / 25.4:.6f}" '
            f'right="{margins_mm[2] / 25.4:.6f}" '
            f'top="{margins_mm[0] / 25.4:.6f}" '
            f'bottom="{margins_mm[1] / 25.4:.6f}" header="0" footer="0"/>'
        )
        + f'<pageSetup paperSize="{paper_size}" orientation="landscape" '
        + f'fitToWidth="1" fitToHeight="{fit_to_height}"/>'
        + "</worksheet>"
    )


def build_workbook_bytes(
    result: dict[str, Any],
    *,
    scope: str = "all",
    target_id: str | None = None,
) -> bytes:
    """Return an .xlsx workbook for a successful solver result.

    ``scope`` may be ``all``, ``school``, ``class`` or ``teacher``. The UI uses
    one of the three current-view scopes so the exported workbook contains
    exactly the timetable currently selected by the teacher.
    """

    if not result.get("success"):
        raise ValueError("只能导出排课成功的课表。")
    if scope not in {"all", "school", "class", "teacher"}:
        raise ValueError("不支持的导出范围。")

    school = str(result.get("school") or "").strip()
    term = str(result.get("term") or "").strip()
    heading = " · ".join(part for part in (school, term) if part) or "学校课表"
    days: list[str] = [
        _normalise_day_label(day) for day in (result.get("days") or [])
    ]
    periods = int(result.get("periodsPerDay") or 0)
    afternoon_start = int(result.get("afternoonStart") or periods + 1)
    subjects = list(result.get("subjects") or [])
    classes = list(result.get("classes") or [])
    teachers = list(result.get("teachers") or [])
    class_schedules = result.get("classSchedules") or {}
    teacher_schedules = result.get("teacherSchedules") or {}
    entries = list(result.get("entries") or [])

    subject_index = {subject["id"]: index for index, subject in enumerate(subjects)}
    subject_by_id = {subject["id"]: subject for subject in subjects}
    class_by_id = {item["id"]: item for item in classes}
    teacher_by_id = {item["id"]: item for item in teachers}
    if scope == "class" and target_id not in class_by_id:
        raise ValueError("没有找到当前选择的班级课表。")
    if scope == "teacher" and target_id not in teacher_by_id:
        raise ValueError("没有找到当前选择的教师课表。")
    display_school = school or "学校名称"
    display_term = _normalise_term(term)

    max_subject_chars = max(
        [len(str(subject.get("name", ""))) for subject in subjects]
        + [len(str(entry.get("subjectName", ""))) for entry in entries]
        + [1]
    )
    max_teacher_chars = max(
        [len(str(teacher.get("name", ""))) for teacher in teachers]
        + [len(str(entry.get("teacherName", ""))) for entry in entries]
        + [1]
    )
    max_class_chars = max(
        [len(str(class_info.get("name", ""))) for class_info in classes] + [1]
    )
    total_main_pt, total_meta_pt = _estimate_font_pt(
        cols=1 + len(days) * periods,
        rows=max(1, len(classes) * 2),
        width_mm=396,
        height_mm=220,
        max_main_chars=max_subject_chars,
        max_meta_chars=max_teacher_chars,
        cap_main=10.5,
        min_main=5.0,
    )
    individual_main_pt, individual_meta_pt = _estimate_font_pt(
        cols=max(1, periods),
        rows=max(1, len(days)),
        width_mm=273,
        height_mm=138,
        max_main_chars=max_subject_chars,
        max_meta_chars=max(max_teacher_chars, max_class_chars),
        cap_main=15.0,
        min_main=7.0,
    )

    # Style ids:
    # 0 default, 1 title, 2 meta, 3 table header, 4 day header,
    # 5 empty cell, 6 afternoon header, 7+ subject cells.
    subject_style_start = 7
    fonts = [
        '<font><sz val="11"/><color rgb="FF243746"/><name val="微软雅黑"/></font>',
        '<font><b/><sz val="18"/><color rgb="FF17324D"/><name val="微软雅黑"/></font>',
        '<font><sz val="10"/><color rgb="FF677782"/><name val="微软雅黑"/></font>',
        '<font><b/><sz val="11"/><color rgb="FF243746"/><name val="微软雅黑"/></font>',
        '<font><b/><sz val="11"/><color rgb="FF234431"/><name val="微软雅黑"/></font>',
    ]
    # Additional fit-to-page fonts: 5 total-course, 6 total-teacher,
    # 7 individual-course, 8 individual-meta.
    fonts.extend(
        [
            f'<font><b/><sz val="{total_main_pt:.1f}"/><color rgb="FF243746"/><name val="微软雅黑"/></font>',
            f'<font><sz val="{total_meta_pt:.1f}"/><color rgb="FF5F7078"/><name val="微软雅黑"/></font>',
            f'<font><b/><sz val="{individual_main_pt:.1f}"/><color rgb="FF243746"/><name val="微软雅黑"/></font>',
            f'<font><sz val="{individual_meta_pt:.1f}"/><color rgb="FF5F7078"/><name val="微软雅黑"/></font>',
            '<font><b/><sz val="12"/><color rgb="FF17324D"/><name val="微软雅黑"/></font>',
        ]
    )
    fills = [
        '<fill><patternFill patternType="none"/></fill>',
        '<fill><patternFill patternType="gray125"/></fill>',
        '<fill><patternFill patternType="solid"><fgColor rgb="FF17324D"/><bgColor indexed="64"/></patternFill></fill>',
        '<fill><patternFill patternType="solid"><fgColor rgb="FFE9F0EC"/><bgColor indexed="64"/></patternFill></fill>',
        '<fill><patternFill patternType="solid"><fgColor rgb="FFF5E5D8"/><bgColor indexed="64"/></patternFill></fill>',
        '<fill><patternFill patternType="solid"><fgColor rgb="FFF3F1EA"/><bgColor indexed="64"/></patternFill></fill>',
    ]
    for subject in subjects:
        fill_color = _blend_with_white(subject.get("color", "#4f7cac"), 0.78)
        fills.append(
            '<fill><patternFill patternType="solid">'
            f'<fgColor rgb="FF{fill_color}"/><bgColor indexed="64"/>'
            "</patternFill></fill>"
        )

    border = (
        '<border><left style="thin"><color rgb="FF8D969A"/></left>'
        '<right style="thin"><color rgb="FF8D969A"/></right>'
        '<top style="thin"><color rgb="FF8D969A"/></top>'
        '<bottom style="thin"><color rgb="FF8D969A"/></bottom>'
        "<diagonal/></border>"
    )
    borders = "<borders>" + '<border><left/><right/><top/><bottom/><diagonal/></border>' + border + "</borders>"

    cell_xfs = [
        '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>',
        '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>',
        '<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>',
        '<xf numFmtId="0" fontId="3" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>',
        '<xf numFmtId="0" fontId="4" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>',
        '<xf numFmtId="0" fontId="2" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>',
        '<xf numFmtId="0" fontId="3" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>',
    ]
    # Subject cells share one font and each use a light tint of its subject
    # colour. Their fills begin after the six base fills.
    for index in range(len(subjects)):
        fill_id = 6 + index
        cell_xfs.append(
            f'<xf numFmtId="0" fontId="4" fillId="0" borderId="1" xfId="0" '
            'applyFont="1" applyBorder="1" applyAlignment="1">'
            '<alignment horizontal="center" vertical="center" wrapText="1"/></xf>'
        )
    total_course_style_start = subject_style_start + len(subjects)
    total_teacher_style_start = total_course_style_start + len(subjects)
    individual_style_start = total_teacher_style_start + len(subjects)
    for index in range(len(subjects)):
        fill_id = 6 + index
        cell_xfs.append(
            f'<xf numFmtId="0" fontId="5" fillId="0" borderId="1" xfId="0" '
            'applyFont="1" applyBorder="1" applyAlignment="1">'
            '<alignment horizontal="center" vertical="center" wrapText="0"/></xf>'
        )
    for index in range(len(subjects)):
        fill_id = 6 + index
        cell_xfs.append(
            f'<xf numFmtId="0" fontId="6" fillId="0" borderId="1" xfId="0" '
            'applyFont="1" applyBorder="1" applyAlignment="1">'
            '<alignment horizontal="center" vertical="center" wrapText="0"/></xf>'
        )
    for index in range(len(subjects)):
        fill_id = 6 + index
        cell_xfs.append(
            f'<xf numFmtId="0" fontId="7" fillId="0" borderId="1" xfId="0" '
            'applyFont="1" applyBorder="1" applyAlignment="1">'
            '<alignment horizontal="center" vertical="center" wrapText="1"/></xf>'
        )
    owner_style = len(cell_xfs)
    cell_xfs.append(
        '<xf numFmtId="0" fontId="9" fillId="0" borderId="0" xfId="0" '
        'applyFont="1" applyAlignment="1">'
        '<alignment horizontal="left" vertical="center"/></xf>'
    )

    styles_xml = (
        XML_DECL
        + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        + f'<fonts count="{len(fonts)}">'
        + "".join(fonts)
        + "</fonts>"
        + f'<fills count="{len(fills)}">'
        + "".join(fills)
        + "</fills>"
        + borders
        + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
        + f'<cellXfs count="{len(cell_xfs)}">'
        + "".join(cell_xfs)
        + "</cellXfs>"
        + '<cellStyles count="1"><cellStyle name="常规" xfId="0" builtinId="0"/></cellStyles>'
        + "</styleSheet>"
    )

    sheets: list[tuple[str, str]] = []
    used_names: set[str] = set()

    # 1. Filterable master list.  This sheet is the easiest one for checking
    # or sorting a whole school on screen.
    overview_name = _sheet_name("课表总览", used_names)
    overview_headers = ["序号", "星期", "节次", "时段", "年级", "班级", "科目", "教师"]
    overview_widths = [7, 9, 9, 8, 12, 17, 16, 14]
    overview_rows = [
        _row(
            1,
            34,
            [
                _cell(
                    "A1",
                    f"{heading} · 全校课表总览",
                    1,
                )
            ],
        ),
        _row(
            2,
            24,
            [
                _cell(
                    "A2",
                    f"共 {len(entries)} 节课 ｜ {len(classes)} 个班级 ｜ {len(teachers)} 位教师",
                    2,
                )
            ],
        ),
        _row(
            3,
            28,
            [
                _cell(
                    f"{_column_name(col)}3",
                    header,
                    3,
                )
                for col, header in enumerate(overview_headers, start=1)
            ],
        ),
    ]
    sorted_entries = sorted(
        entries,
        key=lambda item: (
            int(item.get("dayIndex", 0)),
            int(item.get("periodIndex", 0)),
            int(item.get("classId", "").rsplit("c", 1)[-1])
            if str(item.get("classId", "")).rsplit("c", 1)[-1].isdigit()
            else 0,
            str(item.get("className", "")),
        ),
    )
    for row_number, entry in enumerate(sorted_entries, start=4):
        day_idx = int(entry["dayIndex"])
        period_idx = int(entry["periodIndex"])
        values = [
            row_number - 3,
            days[day_idx] if day_idx < len(days) else f"第{day_idx + 1}天",
            f"第{period_idx + 1}节",
            "上午" if period_idx + 1 < afternoon_start else "下午",
            entry.get("className", ""),
            class_by_id.get(entry.get("classId"), {}).get("name", entry.get("className", "")),
            entry.get("subjectName", ""),
            entry.get("teacherName", ""),
        ]
        cells: list[str] = []
        for col, value in enumerate(values, start=1):
            reference = f"{_column_name(col)}{row_number}"
            if col == 1:
                cells.append(_cell(reference, value, 5, numeric=True))
            elif col == 7:
                style = subject_style_start + subject_index.get(
                    entry.get("subjectId", ""), 0
                )
                cells.append(_cell(reference, value, style))
            else:
                cells.append(_cell(reference, value, 0 if col not in (2, 3, 4) else 5))
        overview_rows.append(_row(row_number, 25, cells))
    overview_xml = _worksheet(
        overview_rows,
        last_col=len(overview_headers),
        widths=overview_widths,
        auto_filter=f"A3:{_column_name(len(overview_headers))}{max(3, len(overview_rows))}",
        merges=[
            f"A1:{_column_name(len(overview_headers))}1",
            f"A2:{_column_name(len(overview_headers))}2",
        ],
    )
    if scope == "all":
        sheets.append((overview_name, overview_xml))

    # 2. Whole-school reference layout: every weekday/period runs horizontally,
    # each class occupies two rows (subject row + teacher row), and the entire
    # table is fitted to one A3 landscape page.
    school_sheet_name = _sheet_name("全校课表", used_names)
    school_last_col = 1 + len(days) * periods
    school_merges = [
        f"A1:{_column_name(school_last_col)}1",
        f"A2:{_column_name(school_last_col)}2",
        "A3:A5",
    ]
    school_rows: list[str] = [
        _row(1, 28, [_cell("A1", f"{display_school}  全校总课表", 1)]),
        _row(
            2,
            19,
            [
                _cell(
                    "A2",
                    display_term,
                    2,
                )
            ],
        ),
    ]
    day_header_cells = [_cell("A3", "班级", 3)]
    band_header_cells: list[str] = [_cell("A4", "", 3)]
    period_header_cells: list[str] = [_cell("A5", "", 3)]
    for day_index, day_name in enumerate(days):
        start_col = 2 + day_index * periods
        end_col = start_col + periods - 1
        for col in range(start_col, end_col + 1):
            day_header_cells.append(
                _cell(
                    f"{_column_name(col)}3",
                    day_name if col == start_col else "",
                    3,
                )
            )
        school_merges.append(
            f"{_column_name(start_col)}3:{_column_name(end_col)}3"
        )
        morning_count = max(0, min(periods, afternoon_start - 1))
        afternoon_count = periods - morning_count
        if morning_count:
            for col in range(start_col, start_col + morning_count):
                band_header_cells.append(
                    _cell(
                        f"{_column_name(col)}4",
                        "上午" if col == start_col else "",
                        4,
                    )
                )
            school_merges.append(
                f"{_column_name(start_col)}4:"
                f"{_column_name(start_col + morning_count - 1)}4"
            )
        if afternoon_count:
            afternoon_start_col = start_col + morning_count
            for col in range(afternoon_start_col, end_col + 1):
                band_header_cells.append(
                    _cell(
                        f"{_column_name(col)}4",
                        "下午" if col == afternoon_start_col else "",
                        6,
                    )
                )
            school_merges.append(
                f"{_column_name(afternoon_start_col)}4:"
                f"{_column_name(end_col)}4"
            )
        for period_index in range(periods):
            col = start_col + period_index
            band_style = 6 if period_index + 1 >= afternoon_start else 4
            period_header_cells.append(
                _cell(f"{_column_name(col)}5", str(period_index + 1), band_style)
            )
    school_rows.append(_row(3, 18, day_header_cells))
    school_rows.append(_row(4, 18, band_header_cells))
    school_rows.append(_row(5, 18, period_header_cells))

    school_row_number = 6
    course_row_height = 23 if len(classes) <= 20 else 18
    teacher_row_height = 17 if len(classes) <= 20 else 14
    for class_info in classes:
        class_id = class_info["id"]
        schedule = class_schedules.get(class_id, {})
        course_cells = [
            _cell(f"A{school_row_number}", class_info.get("name", "班级"), 4)
        ]
        teacher_cells: list[str] = [
            _cell(f"A{school_row_number + 1}", "", 4)
        ]
        for slot in range(len(days) * periods):
            col = slot + 2
            entry = schedule.get(str(slot))
            course_ref = f"{_column_name(col)}{school_row_number}"
            teacher_ref = f"{_column_name(col)}{school_row_number + 1}"
            if not entry:
                course_cells.append(_cell(course_ref, "／", 5))
                teacher_cells.append(_cell(teacher_ref, "", 5))
                continue
            sidx = subject_index.get(entry.get("subjectId", ""), 0)
            course_cells.append(
                _cell(
                    course_ref,
                    entry.get("subjectName", ""),
                    total_course_style_start + sidx,
                )
            )
            teacher_cells.append(
                _cell(
                    teacher_ref,
                    entry.get("teacherName", ""),
                    total_teacher_style_start + sidx,
                )
            )
        school_merges.append(f"A{school_row_number}:A{school_row_number + 1}")
        school_rows.append(_row(school_row_number, course_row_height, course_cells))
        school_rows.append(
            _row(school_row_number + 1, teacher_row_height, teacher_cells)
        )
        school_row_number += 2

    period_col_width = max(4.6, min(8.2, 190.0 / max(1, school_last_col - 1)))
    school_xml = _worksheet(
        school_rows,
        last_col=school_last_col,
        widths=[7.8] + [period_col_width] * (school_last_col - 1),
        merges=school_merges,
        freeze_row=5,
        paper_size=8,
        fit_to_height=1,
    )
    if scope in {"all", "school"}:
        sheets.append((school_sheet_name, school_xml))

    def schedule_sheet(
        *,
        schedule_label: str,
        schedule: dict[str, dict[str, Any]],
        show_class: bool,
    ) -> str:
        last_col = periods + 1
        widths = [9.0] + [max(12.0, min(22.0, 120.0 / max(1, periods)))] * periods
        subtitle_text = display_term
        rows: list[str] = [
            _row(
                1,
                28,
                [_cell("A1", f"{display_school}  {schedule_label}", 1)],
            ),
            _row(2, 19, [_cell("A2", subtitle_text, 2)]),
        ]
        merges = [
            f"A1:{_column_name(last_col)}1",
            f"A2:{_column_name(last_col)}2",
            "A3:A4",
        ]
        morning_count = max(0, min(periods, afternoon_start - 1))
        afternoon_count = periods - morning_count
        band_cells = [_cell("A3", "星期/节次", 3)]
        if morning_count:
            for col in range(2, 2 + morning_count):
                band_cells.append(
                    _cell(
                        f"{_column_name(col)}3",
                        "上午" if col == 2 else "",
                        4,
                    )
                )
            merges.append(
                f"B3:{_column_name(1 + morning_count)}3"
            )
        if afternoon_count:
            afternoon_col = 2 + morning_count
            for col in range(afternoon_col, last_col + 1):
                band_cells.append(
                    _cell(
                        f"{_column_name(col)}3",
                        "下午" if col == afternoon_col else "",
                        6,
                    )
                )
            merges.append(
                f"{_column_name(afternoon_col)}3:{_column_name(last_col)}3"
            )
        rows.append(_row(3, 18, band_cells))
        rows.append(
            _row(
                4,
                18,
                [_cell("A4", "", 3)]
                + [
                    _cell(
                        f"{_column_name(col)}4",
                        str(period_index + 1),
                        6 if period_index + 1 >= afternoon_start else 4,
                    )
                    for col, period_index in enumerate(range(periods), start=2)
                ],
            )
        )
        for day_index, day_name in enumerate(days):
            row_number = 5 + day_index
            cells = [_cell(f"A{row_number}", day_name, 4)]
            for period_index in range(periods):
                slot = day_index * periods + period_index
                entry = schedule.get(str(slot))
                reference = f"{_column_name(period_index + 2)}{row_number}"
                if not entry:
                    cells.append(_cell(reference, "", 5))
                    continue
                style = individual_style_start + subject_index.get(
                    entry.get("subjectId", ""), 0
                )
                meta_text = (
                    entry.get("className", "")
                    if show_class
                    else entry.get("teacherName", "")
                )
                cells.append(
                    _rich_cell(
                        reference,
                        entry.get("subjectName", ""),
                        meta_text,
                        main_size=individual_main_pt,
                        meta_size=individual_meta_pt,
                        style=style,
                    )
                )
            rows.append(_row(row_number, 52, cells))
        return _worksheet(
            rows,
            last_col=last_col,
            widths=widths,
            merges=merges,
            freeze_row=4,
            paper_size=9,
            fit_to_height=1,
        )

    # 3. One compact matrix per class.
    for class_info in classes:
        if scope not in {"all", "class"}:
            continue
        if scope == "class" and class_info["id"] != target_id:
            continue
        class_id = class_info["id"]
        schedule = class_schedules.get(class_id, {})
        lesson_count = len(schedule)
        class_name = class_info.get("name", "班级")
        sheet_name = _sheet_name(f"{class_name}课表", used_names)
        sheets.append(
            (
                sheet_name,
                schedule_sheet(
                    schedule_label=f"{class_name}课表",
                    schedule=schedule,
                    show_class=False,
                ),
            )
        )

    # 4. One matrix per teacher who has lessons.
    for teacher in teachers:
        if scope not in {"all", "teacher"}:
            continue
        if scope == "teacher" and teacher["id"] != target_id:
            continue
        teacher_id = teacher["id"]
        schedule = teacher_schedules.get(teacher_id, {})
        if not schedule:
            if scope == "teacher":
                raise ValueError("当前教师暂时没有排课，无法导出。")
            continue
        teacher_name = teacher.get("name", "教师")
        teaching_parts = []
        seen_pairs: set[tuple[str, str]] = set()
        for entry in schedule.values():
            pair = (entry.get("className", ""), entry.get("subjectName", ""))
            if pair not in seen_pairs:
                seen_pairs.add(pair)
                teaching_parts.append(f"{pair[0]}{pair[1]}")
        teaching_parts.sort()
        subtitle = f'任教：{"、".join(teaching_parts)} ｜ 每周 {len(schedule)} 节课'
        sheet_name = _sheet_name(f"{teacher_name}课表", used_names)
        sheets.append(
            (
                sheet_name,
                schedule_sheet(
                    schedule_label=f"{teacher_name}课表",
                    schedule=schedule,
                    show_class=True,
                ),
            )
        )

    workbook_xml = (
        XML_DECL
        + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
        + 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
        + '<bookViews><workbookView xWindow="0" yWindow="0" windowWidth="24000" windowHeight="14000"/></bookViews>'
        + "<sheets>"
        + "".join(
            f'<sheet name="{_xml_text(name)}" sheetId="{index}" r:id="rId{index}"/>'
            for index, (name, _xml) in enumerate(sheets, start=1)
        )
        + "</sheets>"
        + '<calcPr calcId="191029"/>'
        + "</workbook>"
    )
    workbook_rels = (
        XML_DECL
        + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        + "".join(
            f'<Relationship Id="rId{index}" '
            + 'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" '
            + f'Target="worksheets/sheet{index}.xml"/>'
            for index in range(1, len(sheets) + 1)
        )
        + f'<Relationship Id="rId{len(sheets) + 1}" '
        + 'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" '
        + 'Target="styles.xml"/>'
        + "</Relationships>"
    )
    root_rels = (
        XML_DECL
        + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
        + '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>'
        + '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>'
        + "</Relationships>"
    )
    content_types = (
        XML_DECL
        + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        + '<Default Extension="xml" ContentType="application/xml"/>'
        + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
        + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
        + "".join(
            f'<Override PartName="/xl/worksheets/sheet{index}.xml" '
            + 'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
            for index in range(1, len(sheets) + 1)
        )
        + '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>'
        + '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>'
        + "</Types>"
    )
    core_xml = (
        XML_DECL
        + '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" '
        + 'xmlns:dc="http://purl.org/dc/elements/1.1/" '
        + 'xmlns:dcterms="http://purl.org/dc/terms/" '
        + 'xmlns:dcmitype="http://purl.org/dc/dcmitype/" '
        + 'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">'
        + f"<dc:title>{_xml_text(heading)}课表</dc:title>"
        + "<dc:creator>星仔排课</dc:creator>"
        + "<cp:lastModifiedBy>星仔排课</cp:lastModifiedBy>"
        + "</cp:coreProperties>"
    )
    app_xml = (
        XML_DECL
        + '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" '
        + 'xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">'
        + "<Application>星仔排课</Application>"
        + "</Properties>"
    )

    output = BytesIO()
    with ZipFile(output, "w", ZIP_DEFLATED) as archive:
        archive.writestr("[Content_Types].xml", content_types)
        archive.writestr("_rels/.rels", root_rels)
        archive.writestr("docProps/core.xml", core_xml)
        archive.writestr("docProps/app.xml", app_xml)
        archive.writestr("xl/workbook.xml", workbook_xml)
        archive.writestr("xl/_rels/workbook.xml.rels", workbook_rels)
        archive.writestr("xl/styles.xml", styles_xml)
        for index, (_name, worksheet_xml) in enumerate(sheets, start=1):
            archive.writestr(f"xl/worksheets/sheet{index}.xml", worksheet_xml)
    return output.getvalue()

