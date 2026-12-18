"""Constraint-based primary-school timetable generator.

The solver is dependency-free and follows a three-layer rule model inspired by
mainstream school timetabling tools:

* hard rules — never silently violated;
* supplementary rules — enforced when possible and reported when not;
* preferences — soft scoring objectives.
"""

from __future__ import annotations

from dataclasses import dataclass
import math
import random
import time
from typing import Any


class ConfigError(ValueError):
    """Raised when input data is structurally invalid."""


@dataclass(frozen=True)
class SubjectRule:
    blocked_periods: tuple[int, ...]
    blocked_days: tuple[int, ...]
    max_per_day: int
    preferred_periods: tuple[int, ...] = ()
    avoid_periods: tuple[int, ...] = ()
    preferred_days: tuple[int, ...] = ()
    avoid_days: tuple[int, ...] = ()
    room_ids: tuple[str, ...] = ()


@dataclass(frozen=True)
class Requirement:
    class_index: int
    class_id: str
    class_name: str
    grade_id: str
    grade_name: str
    class_number: int
    subject_index: int
    subject_id: str
    subject_name: str
    teacher_index: int
    teacher_id: str
    teacher_name: str
    hours: int
    allowed: tuple[int, ...]
    max_per_day: int
    fixed_slots: tuple[int, ...] = ()


@dataclass
class PreparedProblem:
    meta: dict[str, Any]
    days: list[str]
    periods_per_day: int
    afternoon_start: int
    subjects: list[dict[str, Any]]
    teachers: list[dict[str, Any]]
    classes: list[dict[str, Any]]
    requirements: list[Requirement]
    total_lessons: int
    subject_rules: list[SubjectRule]
    time_limits: list[dict[str, Any]]
    consecutive_rules: list[dict[str, Any]]
    parallel_rules: list[dict[str, Any]]
    teacher_mutex: list[dict[str, Any]]
    subject_mutex: list[dict[str, Any]]
    forbidden_adjacency: list[dict[str, Any]]
    rooms: list[dict[str, Any]]
    subject_room_capacity: list[int]


def _as_nonnegative_int(value: Any, label: str) -> int:
    try:
        number = int(value)
    except (TypeError, ValueError) as exc:
        raise ConfigError(f"{label}必须是整数。") from exc
    if number < 0:
        raise ConfigError(f"{label}不能小于 0。")
    return number


def _normalise_id(value: Any, prefix: str) -> str:
    text = str(value or "").strip()
    return text or f"{prefix}_auto"


def prepare_problem(payload: dict[str, Any]) -> tuple[PreparedProblem | None, list[str]]:
    """Validate a frontend payload and turn it into a flat solver problem."""

    errors: list[str] = []
    if not isinstance(payload, dict):
        return None, ["提交的数据格式不正确。"]

    meta_in = payload.get("meta") if isinstance(payload.get("meta"), dict) else {}
    days = [
        str(day).strip()
        for day in (meta_in.get("days") or [])
        if str(day).strip()
    ]
    try:
        periods = int(meta_in.get("periodsPerDay", 0))
    except (TypeError, ValueError):
        periods = 0
    try:
        afternoon_start = int(meta_in.get("afternoonStart", periods + 1))
    except (TypeError, ValueError):
        afternoon_start = periods + 1

    if not days:
        errors.append("至少需要选择一个上课日。")
    if len(set(days)) != len(days):
        errors.append("上课日不能重复。")
    if not 1 <= periods <= 15:
        errors.append("每天节次需要在 1 到 15 之间。")
    if periods and not 1 <= afternoon_start <= periods + 1:
        errors.append("下午起始节次设置不正确。")

    grades_raw = payload.get("grades")
    subjects_raw = payload.get("subjects")
    teachers_raw = payload.get("teachers")
    hours_raw = payload.get("hours") if isinstance(payload.get("hours"), dict) else {}
    constraints_raw = (
        payload.get("constraints")
        if isinstance(payload.get("constraints"), dict)
        else {}
    )
    advanced_raw = (
        payload.get("rules") if isinstance(payload.get("rules"), dict) else {}
    )
    slot_rules_raw = (
        payload.get("slotRules")
        if isinstance(payload.get("slotRules"), list)
        else []
    )
    rooms_raw = payload.get("rooms") if isinstance(payload.get("rooms"), list) else []
    rooms: list[dict[str, Any]] = []
    seen_room_ids: set[str] = set()
    for index, raw in enumerate(rooms_raw):
        if not isinstance(raw, dict):
            continue
        room_id = _normalise_id(raw.get("id"), f"room{index + 1}")
        name = str(raw.get("name") or "").strip()
        try:
            capacity = int(raw.get("capacity") or 0)
        except (TypeError, ValueError):
            capacity = 0
        if room_id in seen_room_ids or not name or not 1 <= capacity <= 40:
            continue
        seen_room_ids.add(room_id)
        rooms.append({"id": room_id, "name": name, "capacity": capacity})

    if not isinstance(grades_raw, list) or not grades_raw:
        errors.append("至少需要添加一个年级。")
        grades_raw = []
    if not isinstance(subjects_raw, list) or not subjects_raw:
        errors.append("至少需要添加一门课程。")
        subjects_raw = []
    if not isinstance(teachers_raw, list):
        teachers_raw = []

    grades: list[dict[str, Any]] = []
    seen_grade_ids: set[str] = set()
    seen_grade_names: set[str] = set()
    for index, raw in enumerate(grades_raw):
        if not isinstance(raw, dict):
            errors.append(f"第 {index + 1} 个年级的数据格式不正确。")
            continue
        grade_id = _normalise_id(raw.get("id"), f"g{index + 1}")
        name = str(raw.get("name") or "").strip()
        try:
            class_count = int(raw.get("classCount", 0))
        except (TypeError, ValueError):
            class_count = 0
        if not name:
            errors.append(f"第 {index + 1} 个年级缺少名称。")
        elif name in seen_grade_names:
            errors.append(f"年级“{name}”重复了。")
        if grade_id in seen_grade_ids:
            errors.append(f"年级“{name or grade_id}”的编号重复，请删除后重新添加。")
        if not 1 <= class_count <= 40:
            errors.append(f"“{name or grade_id}”的班级数需要在 1 到 40 之间。")
        seen_grade_ids.add(grade_id)
        seen_grade_names.add(name)
        grades.append(
            {"id": grade_id, "name": name or f"年级{index + 1}", "classCount": class_count}
        )

    subjects: list[dict[str, Any]] = []
    seen_subject_ids: set[str] = set()
    seen_subject_names: set[str] = set()
    for index, raw in enumerate(subjects_raw):
        if not isinstance(raw, dict):
            errors.append(f"第 {index + 1} 门课程的数据格式不正确。")
            continue
        subject_id = _normalise_id(raw.get("id"), f"s{index + 1}")
        name = str(raw.get("name") or "").strip()
        if not name:
            errors.append(f"第 {index + 1} 门课程缺少名称。")
        elif name in seen_subject_names:
            errors.append(f"课程“{name}”重复了。")
        if subject_id in seen_subject_ids:
            errors.append(f"课程“{name or subject_id}”的编号重复，请删除后重新添加。")
        seen_subject_ids.add(subject_id)
        seen_subject_names.add(name)
        subjects.append(
            {
                "id": subject_id,
                "name": name or f"课程{index + 1}",
                "color": str(raw.get("color") or "#4f7cac"),
            }
        )

    teachers: list[dict[str, Any]] = []
    seen_teacher_ids: set[str] = set()
    for index, raw in enumerate(teachers_raw):
        if not isinstance(raw, dict):
            errors.append(f"第 {index + 1} 位教师的数据格式不正确。")
            continue
        teacher_id = _normalise_id(raw.get("id"), f"t{index + 1}")
        name = str(raw.get("name") or "").strip()
        if not name:
            errors.append(f"第 {index + 1} 位教师缺少姓名。")
        if teacher_id in seen_teacher_ids:
            errors.append(f"教师“{name or teacher_id}”的编号重复，请删除后重新添加。")
        seen_teacher_ids.add(teacher_id)
        unavailable: list[int] = []
        for value in raw.get("unavailable") or []:
            try:
                slot = int(value)
            except (TypeError, ValueError):
                continue
            if 0 <= slot < len(days) * periods:
                unavailable.append(slot)
        assignments: list[dict[str, Any]] = []
        for assignment in raw.get("assignments") or []:
            if not isinstance(assignment, dict):
                continue
            assignments.append(
                {
                    "subject_id": str(assignment.get("subjectId") or ""),
                    "grade_id": str(assignment.get("gradeId") or ""),
                    "class_numbers": [
                        int(number)
                        for number in (assignment.get("classNumbers") or [])
                        if str(number).isdigit() and int(number) > 0
                    ],
                }
            )
        pref_raw = raw.get("preferences") if isinstance(raw.get("preferences"), dict) else {}
        try:
            max_consecutive = int(pref_raw.get("maxConsecutive") or 0)
        except (TypeError, ValueError):
            max_consecutive = 0
        max_consecutive = max(0, min(periods or 15, max_consecutive))
        teachers.append(
            {
                "id": teacher_id,
                "name": name or f"教师{index + 1}",
                "unavailable": sorted(set(unavailable)),
                "assignments": assignments,
                "preferences": {
                    "maxConsecutive": max_consecutive,
                    "preferConsecutive": bool(pref_raw.get("preferConsecutive")),
                    "preferLunchBreak": bool(pref_raw.get("preferLunchBreak")),
                },
            }
        )

    if errors:
        return None, errors

    grade_by_id = {grade["id"]: grade for grade in grades}
    subject_by_id = {subject["id"]: subject for subject in subjects}
    teacher_by_id = {teacher["id"]: teacher for teacher in teachers}
    subject_index_by_id = {subject["id"]: i for i, subject in enumerate(subjects)}

    classes: list[dict[str, Any]] = []
    class_index_by_key: dict[tuple[str, int], int] = {}
    for grade in grades:
        for class_number in range(1, grade["classCount"] + 1):
            class_index_by_key[(grade["id"], class_number)] = len(classes)
            classes.append(
                {
                    "id": f'{grade["id"]}::c{class_number}',
                    "gradeId": grade["id"],
                    "gradeName": grade["name"],
                    "classNumber": class_number,
                    "name": f'{grade["name"]}{class_number}班',
                }
            )

    # Fixed lessons, forbidden subjects and free periods (school/grade/class
    # scope). These are folded into each requirement's allowed slots and into
    # locked solver variables before local search starts.
    slot_rules: list[dict[str, Any]] = []
    required_slots_by_class: dict[int, dict[int, str]] = {}
    forbidden_subject_slots: dict[tuple[int, str], set[int]] = {}
    free_slots_by_class: dict[int, set[int]] = {}
    for raw in slot_rules_raw:
        if not isinstance(raw, dict):
            continue
        scope = str(raw.get("scope") or "school")
        action = str(raw.get("action") or "require")
        if scope not in {"school", "grade", "class"} or action not in {
            "require",
            "forbid",
            "free",
        }:
            errors.append("“固定与空课安排”中存在不支持的规则类型。")
            continue
        try:
            day_index = int(raw.get("dayIndex", -1))
            period_start = int(raw.get("periodStart", raw.get("periodIndex", -1)))
            period_end = int(raw.get("periodEnd", period_start))
        except (TypeError, ValueError):
            errors.append("“固定与空课安排”中的星期或节次不正确。")
            continue
        if not 0 <= day_index < len(days):
            errors.append("“固定与空课安排”引用了不存在的上课日。")
            continue
        if not 0 <= period_start <= period_end < periods:
            errors.append("“固定与空课安排”中的节次范围不正确。")
            continue
        grade_id = str(raw.get("gradeId") or "")
        subject_id = str(raw.get("subjectId") or "")
        if action in {"require", "forbid"} and subject_id not in subject_by_id:
            errors.append("“固定与空课安排”引用了已删除的课程。")
            continue

        target_classes: list[int] = []
        if scope == "school":
            target_classes = list(range(len(classes)))
        elif scope == "grade":
            grade = grade_by_id.get(grade_id)
            if not grade:
                errors.append("“固定与空课安排”引用了不存在的年级。")
                continue
            target_classes = [
                class_index_by_key[(grade_id, number)]
                for number in range(1, grade["classCount"] + 1)
            ]
        else:
            try:
                class_number = int(raw.get("classNumber") or 0)
            except (TypeError, ValueError):
                class_number = 0
            class_index = class_index_by_key.get((grade_id, class_number))
            if class_index is None:
                errors.append("“固定与空课安排”引用了不存在的班级。")
                continue
            target_classes = [class_index]

        normalized_rule = {
            "scope": scope,
            "gradeId": grade_id,
            "classNumber": int(raw.get("classNumber") or 0),
            "dayIndex": day_index,
            "periodStart": period_start,
            "periodEnd": period_end,
            "action": action,
            "subjectId": subject_id if action in {"require", "forbid"} else "",
            "classIndices": tuple(target_classes),
        }
        slot_rules.append(normalized_rule)

        for class_index in target_classes:
            for slot in range(
                day_index * periods + period_start,
                day_index * periods + period_end + 1,
            ):
                if action == "require":
                    class_required = required_slots_by_class.setdefault(class_index, {})
                    existing = class_required.get(slot)
                    if existing and existing != subject_id:
                        errors.append(
                            f'{classes[class_index]["name"]}在{days[day_index]}第 '
                            f"{slot % periods + 1} 节被要求同时排两门不同课程。"
                        )
                    else:
                        class_required[slot] = subject_id
                elif action == "forbid":
                    forbidden_subject_slots.setdefault(
                        (class_index, subject_id), set()
                    ).add(slot)
                else:
                    free_slots_by_class.setdefault(class_index, set()).add(slot)

    for class_index, required in required_slots_by_class.items():
        for slot, subject_id in required.items():
            if slot in free_slots_by_class.get(class_index, set()):
                errors.append(
                    f'{classes[class_index]["name"]}在{days[slot // periods]}第 '
                    f"{slot % periods + 1} 节既被固定为"
                    f"“{subject_by_id[subject_id]['name']}”，又被设为不排课。"
                )

    # subject rules: blocked period/day values are zero-based.
    rules: dict[str, SubjectRule] = {}
    for subject in subjects:
        raw_rule = (
            constraints_raw.get(subject["id"])
            if isinstance(constraints_raw.get(subject["id"]), dict)
            else {}
        )
        blocked_periods = sorted(
            {
                int(value)
                for value in (raw_rule.get("blockedPeriods") or [])
                if str(value).isdigit() and 0 <= int(value) < periods
            }
        )
        blocked_days = sorted(
            {
                int(value)
                for value in (raw_rule.get("blockedDays") or [])
                if str(value).isdigit() and 0 <= int(value) < len(days)
            }
        )
        preferred_periods = sorted(
            {
                int(value)
                for value in (raw_rule.get("preferredPeriods") or [])
                if str(value).isdigit() and 0 <= int(value) < periods
            }
            - set(blocked_periods)
        )
        avoid_periods = sorted(
            {
                int(value)
                for value in (raw_rule.get("avoidPeriods") or [])
                if str(value).isdigit() and 0 <= int(value) < periods
            }
            - set(blocked_periods)
            - set(preferred_periods)
        )
        preferred_days = sorted(
            {
                int(value)
                for value in (raw_rule.get("preferredDays") or [])
                if str(value).isdigit() and 0 <= int(value) < len(days)
            }
            - set(blocked_days)
        )
        avoid_days = sorted(
            {
                int(value)
                for value in (raw_rule.get("avoidDays") or [])
                if str(value).isdigit() and 0 <= int(value) < len(days)
            }
            - set(blocked_days)
            - set(preferred_days)
        )
        room_ids = tuple(
            dict.fromkeys(
                str(room_id)
                for room_id in (raw_rule.get("roomIds") or [])
                if str(room_id) in seen_room_ids
            )
        )
        try:
            max_per_day = int(raw_rule.get("maxPerDay") or 0)
        except (TypeError, ValueError):
            max_per_day = 0
        if not 0 <= max_per_day <= periods:
            errors.append(f"“{subject['name']}”的每天最多节次设置不正确。")
        rules[subject["id"]] = SubjectRule(
            tuple(blocked_periods),
            tuple(blocked_days),
            max_per_day,
            tuple(preferred_periods),
            tuple(avoid_periods),
            tuple(preferred_days),
            tuple(avoid_days),
            room_ids,
        )
    room_capacity_by_id = {
        room["id"]: room["capacity"] for room in rooms
    }
    subject_room_capacity = [
        sum(
            room_capacity_by_id.get(room_id, 0)
            for room_id in rules[subject["id"]].room_ids
        )
        for subject in subjects
    ]

    # A class/subject pair may only have one teacher.  Zero-hour subjects do
    # not need coverage.
    coverage: dict[tuple[str, int, str], list[str]] = {}
    for teacher in teachers:
        for assignment in teacher["assignments"]:
            subject_id = assignment["subject_id"]
            grade_id = assignment["grade_id"]
            if subject_id not in subject_by_id or grade_id not in grade_by_id:
                # Ignore stale references left behind after a deletion.
                continue
            max_classes = grade_by_id[grade_id]["classCount"]
            for class_number in sorted(set(assignment["class_numbers"])):
                if 1 <= class_number <= max_classes:
                    coverage.setdefault(
                        (grade_id, class_number, subject_id), []
                    ).append(teacher["id"])

    missing: list[str] = []
    duplicates: list[str] = []
    requirements: list[Requirement] = []
    total_lessons = 0
    slots_per_week = len(days) * periods
    normalized_hours: dict[str, dict[str, int]] = {}

    for grade in grades:
        grade_hours = hours_raw.get(grade["id"])
        if not isinstance(grade_hours, dict):
            grade_hours = {}

        class_total = 0
        clean_grade_hours: dict[str, int] = {}
        for subject in subjects:
            label = f"{grade['name']}·{subject['name']}的周课时"
            try:
                hours = _as_nonnegative_int(grade_hours.get(subject["id"], 0), label)
            except ConfigError as exc:
                errors.append(str(exc))
                hours = 0
            clean_grade_hours[subject["id"]] = hours
            class_total += hours
        normalized_hours[grade["id"]] = clean_grade_hours
        if class_total > slots_per_week:
            errors.append(
                f"{grade['name']}每班每周共 {class_total} 节课，"
                f"超过每周可排的 {slots_per_week} 节。"
            )

        for class_number in range(1, grade["classCount"] + 1):
            class_index = class_index_by_key[(grade["id"], class_number)]
            class_name = f"{grade['name']}{class_number}班"
            for subject in subjects:
                hours = normalized_hours[grade["id"]][subject["id"]]
                if hours == 0:
                    continue
                teacher_ids = coverage.get(
                    (grade["id"], class_number, subject["id"]), []
                )
                unique_teacher_ids = list(dict.fromkeys(teacher_ids))
                if not unique_teacher_ids:
                    missing.append(f"{class_name}的{subject['name']}")
                    continue
                if len(unique_teacher_ids) > 1:
                    duplicates.append(f"{class_name}的{subject['name']}")
                    continue

                teacher = teacher_by_id[unique_teacher_ids[0]]
                unavailable = set(teacher["unavailable"])
                rule = rules[subject["id"]]
                blocked_period_set = set(rule.blocked_periods)
                blocked_day_set = set(rule.blocked_days)
                base_allowed = tuple(
                    slot
                    for slot in range(slots_per_week)
                    if slot not in unavailable
                    and slot % periods not in blocked_period_set
                    and slot // periods not in blocked_day_set
                )
                required_for_class = required_slots_by_class.get(class_index, {})
                fixed_slots = tuple(
                    slot
                    for slot, fixed_subject_id in required_for_class.items()
                    if fixed_subject_id == subject["id"]
                )
                for fixed_slot in fixed_slots:
                    if fixed_slot not in base_allowed:
                        fixed_day = fixed_slot // periods
                        fixed_period = fixed_slot % periods
                        errors.append(
                            f"{class_name}在{days[fixed_day]}第 {fixed_period + 1} 节"
                            f"被固定为“{subject['name']}”，但该时段与学科禁排或"
                            f"{teacher['name']}的不可排时段冲突。"
                        )
                if len(fixed_slots) > hours:
                    errors.append(
                        f"{class_name}的“{subject['name']}”被固定安排了 "
                        f"{len(fixed_slots)} 节，超过每周 {hours} 节。"
                    )
                free_slots = free_slots_by_class.get(class_index, set())
                forbidden_slots = forbidden_subject_slots.get(
                    (class_index, subject["id"]), set()
                )
                other_fixed_slots = {
                    slot
                    for slot, fixed_subject_id in required_for_class.items()
                    if fixed_subject_id != subject["id"]
                }
                allowed = tuple(
                    slot
                    for slot in base_allowed
                    if slot not in free_slots
                    and slot not in forbidden_slots
                    and slot not in other_fixed_slots
                )

                if len(allowed) < hours:
                    errors.append(
                        f"{class_name}的{subject['name']}每周 {hours} 节，"
                        f"但扣除禁排时段后只剩 {len(allowed)} 个可用时段。"
                    )
                if rule.max_per_day:
                    allowed_by_day: dict[int, int] = {}
                    for slot in allowed:
                        day_index = slot // periods
                        allowed_by_day[day_index] = allowed_by_day.get(day_index, 0) + 1
                    capacity = sum(
                        min(rule.max_per_day, available_count)
                        for available_count in allowed_by_day.values()
                    )
                    if capacity < hours:
                        errors.append(
                            f"{class_name}的{subject['name']}受“每天最多 "
                            f"{rule.max_per_day} 节”和禁排时段限制，最多只能排 "
                            f"{capacity} 节，少于需要的 {hours} 节。"
                        )

                requirements.append(
                    Requirement(
                        class_index=class_index,
                        class_id=f'{grade["id"]}::c{class_number}',
                        class_name=class_name,
                        grade_id=grade["id"],
                        grade_name=grade["name"],
                        class_number=class_number,
                        subject_index=subject_index_by_id[subject["id"]],
                        subject_id=subject["id"],
                        subject_name=subject["name"],
                        teacher_index=teachers.index(teacher),
                        teacher_id=teacher["id"],
                        teacher_name=teacher["name"],
                        hours=hours,
                        allowed=allowed,
                        max_per_day=rule.max_per_day,
                        fixed_slots=tuple(sorted(fixed_slots)),
                    )
                )
                total_lessons += hours

    requirement_keys = {
        (req.class_index, req.subject_id) for req in requirements
    }
    for class_index, required_for_class in required_slots_by_class.items():
        for slot, subject_id in required_for_class.items():
            if (class_index, subject_id) not in requirement_keys:
                errors.append(
                    f'{classes[class_index]["name"]}在{days[slot // periods]}第 '
                    f"{slot % periods + 1} 节被固定为“{subject_by_id[subject_id]['name']}”，"
                    "但该班这门课每周课时为 0。"
                )

    if missing:
        preview = "、".join(missing[:8])
        more = f" 等 {len(missing)} 项" if len(missing) > 8 else ""
        errors.append(f"还有课程没有分配教师：{preview}{more}。")
    if duplicates:
        preview = "、".join(duplicates[:8])
        more = f" 等 {len(duplicates)} 项" if len(duplicates) > 8 else ""
        errors.append(f"同一班级的同一门课不能同时安排多位教师：{preview}{more}。")

    fixed_teacher_slots: dict[tuple[int, int], list[str]] = {}
    fixed_daily_counts: dict[tuple[int, int, int], int] = {}
    fixed_room_counts: dict[tuple[int, int], int] = {}
    for req in requirements:
        for fixed_slot in req.fixed_slots:
            fixed_teacher_slots.setdefault(
                (req.teacher_index, fixed_slot), []
            ).append(req.class_name)
            day_key = (req.class_index, req.subject_index, fixed_slot // periods)
            fixed_daily_counts[day_key] = fixed_daily_counts.get(day_key, 0) + 1
            room_key = (req.subject_index, fixed_slot)
            fixed_room_counts[room_key] = fixed_room_counts.get(room_key, 0) + 1
            if req.max_per_day and fixed_daily_counts[day_key] > req.max_per_day:
                day_label = days[fixed_slot // periods]
                errors.append(
                    f"{req.class_name}的“{req.subject_name}”在{day_label}固定安排了 "
                    f"{fixed_daily_counts[day_key]} 节，超过每天最多 "
                    f"{req.max_per_day} 节。"
                )
    for (subject_index, fixed_slot), count in fixed_room_counts.items():
        capacity = subject_room_capacity[subject_index]
        if capacity and count > capacity:
            subject_name = subjects[subject_index]["name"]
            room_names = "、".join(
                room["name"]
                for room in rooms
                if room["id"]
                in rules[subjects[subject_index]["id"]].room_ids
            )
            errors.append(
                f"{subject_name}在{days[fixed_slot // periods]}第 "
                f"{fixed_slot % periods + 1} 节固定了 {count} 个班，"
                f"超过公共场室“{room_names}”合计容量 {capacity}。"
            )
    for (teacher_index, fixed_slot), class_names in fixed_teacher_slots.items():
        unique_classes = list(dict.fromkeys(class_names))
        if len(unique_classes) > 1:
            teacher = teachers[teacher_index]
            errors.append(
                f"{teacher['name']}在{days[fixed_slot // periods]}第 "
                f"{fixed_slot % periods + 1} 节被同时固定给"
                f"{'、'.join(unique_classes)}，请调整固定安排或任课教师。"
            )

    # Capacity checks for each teacher.  This catches the most common global
    # impossibility before local search starts.
    teacher_demand = [0] * len(teachers)
    teacher_subject_groups: dict[tuple[int, int], dict[str, Any]] = {}
    for req in requirements:
        teacher_demand[req.teacher_index] += req.hours
        group_key = (req.teacher_index, req.subject_index)
        group = teacher_subject_groups.setdefault(
            group_key,
            {
                "demand": 0,
                "classes": [],
                "allowed_count": len(req.allowed),
            },
        )
        group["demand"] += req.hours
        group["classes"].append(req.class_name)
    for (teacher_index, _subject_index), group in teacher_subject_groups.items():
        if group["demand"] > group["allowed_count"]:
            teacher = teachers[teacher_index]
            sample_req = next(
                req
                for req in requirements
                if req.teacher_index == teacher_index
                and req.subject_index == _subject_index
            )
            subject_name = sample_req.subject_name
            errors.append(
                f'{teacher["name"]}负责的{subject_name}课（'
                f'{len(group["classes"])} 个班）每周共 {group["demand"]} 节，'
                f"但该科允许且教师有空的时段只有 {group['allowed_count']} 个。"
            )
    for index, teacher in enumerate(teachers):
        demand = teacher_demand[index]
        if demand > slots_per_week - len(teacher["unavailable"]):
            errors.append(
                f'{teacher["name"]}每周需要上 {demand} 节课，但扣除不可排时段后'
                f"只有 {slots_per_week - len(teacher['unavailable'])} 个可用时段。"
            )

    for subject_index, capacity in enumerate(subject_room_capacity):
        if not capacity:
            continue
        demand = sum(
            req.hours for req in requirements if req.subject_index == subject_index
        )
        if demand > slots_per_week * capacity:
            subject = subjects[subject_index]
            room_names = "、".join(
                room["name"]
                for room in rooms
                if room["id"] in rules[subject["id"]].room_ids
            )
            errors.append(
                f"“{subject['name']}”整周共需 {demand} 班次，但公共场室"
                f"“{room_names}”合计容量为 {capacity} 班，每周最多容纳 "
                f"{slots_per_week * capacity} 班次。"
            )

    class_index_by_id = {item["id"]: i for i, item in enumerate(classes)}
    teacher_index_by_id = {item["id"]: i for i, item in enumerate(teachers)}

    # Advanced time-segment limits (class / subject / teacher; max/min/exact).
    time_limits: list[dict[str, Any]] = []
    for raw in advanced_raw.get("timeLimits") or []:
        if not isinstance(raw, dict):
            continue
        scope = str(raw.get("scope") or "subject")
        target_id = str(raw.get("targetId") or "")
        try:
            period_start = int(raw.get("periodStart", 0))
            period_end = int(raw.get("periodEnd", periods - 1))
            day_index = int(raw.get("dayIndex", -1))
            limit_count = int(raw.get("count", 0))
        except (TypeError, ValueError):
            errors.append("时间段限制中的节次或数量不正确。")
            continue
        day_mode = str(raw.get("dayMode") or "daily")
        mode = str(raw.get("mode") or "max")
        if (
            scope not in {"class", "subject", "teacher"}
            or day_mode not in {"daily", "specific", "weekly"}
            or mode not in {"max", "min", "exact"}
            or not 0 <= period_start <= period_end < periods
            or limit_count < 0
            or (day_mode == "specific" and not 0 <= day_index < len(days))
        ):
            errors.append("时间段限制的设置不完整或超出范围。")
            continue
        target_class_index = -1
        target_subject_index = -1
        target_teacher_index = -1
        if scope == "class":
            target_class_index = class_index_by_id.get(target_id, -1)
            if target_class_index < 0:
                errors.append("时间段限制引用了不存在的班级。")
                continue
            theoretical = sum(normalized_hours[classes[target_class_index]["gradeId"]].values())
        elif scope == "subject":
            target_subject_index = subject_index_by_id.get(target_id, -1)
            if target_subject_index < 0:
                errors.append("时间段限制引用了不存在的学科。")
                continue
            theoretical = sum(
                req.hours for req in requirements if req.subject_index == target_subject_index
            )
        else:
            target_teacher_index = teacher_index_by_id.get(target_id, -1)
            if target_teacher_index < 0:
                errors.append("时间段限制引用了不存在的教师。")
                continue
            theoretical = teacher_demand[target_teacher_index]
        if mode in {"min", "exact"} and limit_count > theoretical:
            errors.append(
                f"时间段限制要求至少 {limit_count} 节，但该对象整周总课时只有 "
                f"{theoretical} 节。"
            )
        normalized_limit = {
            "scope": scope,
            "targetId": target_id,
            "dayIndex": day_index,
            "periodStart": period_start,
            "periodEnd": period_end,
            "mode": mode,
            "count": limit_count,
            "classIndex": target_class_index,
            "subjectIndex": target_subject_index,
            "teacherIndex": target_teacher_index,
        }
        if day_mode == "daily":
            # "Every day" means one independent limit for each weekday,
            # rather than one pooled weekly count.
            for expanded_day in range(len(days)):
                time_limits.append(
                    {
                        **normalized_limit,
                        "dayMode": "specific",
                        "dayIndex": expanded_day,
                        "sourceDayMode": "daily",
                    }
                )
        else:
            time_limits.append(
                {
                    **normalized_limit,
                    "dayMode": day_mode,
                    "sourceDayMode": day_mode,
                }
            )

    # Required two-period consecutive blocks (one or more pairs per class/subject).
    consecutive_rules: list[dict[str, Any]] = []
    for raw in advanced_raw.get("consecutiveBlocks") or []:
        if not isinstance(raw, dict):
            continue
        grade_id = str(raw.get("gradeId") or "")
        subject_id = str(raw.get("subjectId") or "")
        grade = grade_by_id.get(grade_id)
        subject_index = subject_index_by_id.get(subject_id, -1)
        try:
            class_number = int(raw.get("classNumber") or 0)
            pair_count = int(raw.get("count") or 1)
        except (TypeError, ValueError):
            errors.append("连堂安排的班级或次数不正确。")
            continue
        if not grade or subject_index < 0 or pair_count < 1:
            errors.append("连堂安排引用了不存在的年级、课程或次数。")
            continue
        if class_number == 0:
            target_indices = [
                class_index_by_key[(grade_id, number)]
                for number in range(1, grade["classCount"] + 1)
            ]
        else:
            target_index = class_index_by_key.get((grade_id, class_number))
            if target_index is None:
                errors.append("连堂安排引用了不存在的班级。")
                continue
            target_indices = [target_index]
        hours = normalized_hours[grade_id].get(subject_id, 0)
        if hours < pair_count * 2:
            errors.append(
                f"{grade['name']}的“{subjects[subject_index]['name']}”每周只有 "
                f"{hours} 节，无法安排 {pair_count} 次两节连堂。"
            )
            continue
        consecutive_rules.append(
            {
                "gradeId": grade_id,
                "subjectIndex": subject_index,
                "classNumber": class_number,
                "classIndices": tuple(target_indices),
                "count": pair_count,
            }
        )

    # Parallel classes: same-day or different-day presence for a subject.
    parallel_rules: list[dict[str, Any]] = []
    for raw in advanced_raw.get("parallelDays") or []:
        if not isinstance(raw, dict):
            continue
        grade_id = str(raw.get("gradeId") or "")
        subject_id = str(raw.get("subjectId") or "")
        grade = grade_by_id.get(grade_id)
        subject_index = subject_index_by_id.get(subject_id, -1)
        relationship = str(raw.get("relationship") or "same")
        strength = str(raw.get("strength") or "soft")
        if (
            not grade
            or subject_index < 0
            or relationship not in {"same", "different"}
            or strength not in {"hard", "soft"}
        ):
            errors.append("平行班上课日规则引用了不存在的年级、课程或模式。")
            continue
        hours = normalized_hours[grade_id].get(subject_id, 0)
        if hours <= 0:
            errors.append(
                f"{grade['name']}没有开设“{subjects[subject_index]['name']}”，"
                "无法设置平行班上课日规则。"
            )
            continue
        target_indices = tuple(
            class_index_by_key[(grade_id, number)]
            for number in range(1, grade["classCount"] + 1)
        )
        if strength == "hard" and relationship == "different":
            rule_for_subject = rules[subject_id]
            classes_needing_days = (
                math.ceil(hours / rule_for_subject.max_per_day)
                if rule_for_subject.max_per_day
                else 1
            )
            if classes_needing_days * grade["classCount"] > len(days):
                errors.append(
                    f"{grade['name']}有 {grade['classCount']} 个平行班，"
                    f"“{subjects[subject_index]['name']}”每班每周 {hours} 节，"
                    "无法做到平行班必须不同天上课。"
                )
                continue
        parallel_rules.append(
            {
                "gradeId": grade_id,
                "subjectIndex": subject_index,
                "classIndices": target_indices,
                "relationship": relationship,
                "hard": strength == "hard",
            }
        )

    # Mutually exclusive teacher groups.
    teacher_mutex: list[dict[str, Any]] = []
    for raw in advanced_raw.get("teacherMutexGroups") or []:
        if not isinstance(raw, dict):
            continue
        indices = tuple(
            dict.fromkeys(
                teacher_index_by_id[teacher_id]
                for teacher_id in (raw.get("teacherIds") or [])
                if teacher_id in teacher_index_by_id
            )
        )
        if len(indices) >= 2:
            teacher_mutex.append({"teacherIndices": indices})

    # Subject exclusion on the same day and forbidden adjacency.
    subject_mutex: list[dict[str, Any]] = []
    for raw in advanced_raw.get("subjectMutex") or []:
        if not isinstance(raw, dict):
            continue
        indices = tuple(
            dict.fromkeys(
                subject_index_by_id[subject_id]
                for subject_id in (raw.get("subjectIds") or [])
                if subject_id in subject_index_by_id
            )
        )
        if len(indices) >= 2:
            subject_mutex.append(
                {
                    "subjectIndices": indices,
                    "hard": str(raw.get("strength") or "soft") == "hard",
                }
            )
    forbidden_adjacency: list[dict[str, Any]] = []
    for raw in advanced_raw.get("forbiddenAdjacency") or []:
        if not isinstance(raw, dict):
            continue
        before_index = subject_index_by_id.get(str(raw.get("beforeSubjectId") or ""), -1)
        after_index = subject_index_by_id.get(str(raw.get("afterSubjectId") or ""), -1)
        if before_index < 0 or after_index < 0 or before_index == after_index:
            continue
        forbidden_adjacency.append(
            {
                "beforeIndex": before_index,
                "afterIndex": after_index,
                "hard": str(raw.get("strength") or "soft") == "hard",
            }
        )

    if errors:
        return None, errors

    # Stable, readable teacher-index order (the loop above already follows
    # input order, but this assertion keeps the intent obvious).
    assert all(req.teacher_index < len(teachers) for req in requirements)

    problem = PreparedProblem(
        meta={
            "schoolName": str(meta_in.get("schoolName") or "").strip(),
            "termName": str(meta_in.get("termName") or "").strip(),
        },
        days=days,
        periods_per_day=periods,
        afternoon_start=afternoon_start,
        subjects=subjects,
        teachers=teachers,
        classes=classes,
        requirements=requirements,
        total_lessons=total_lessons,
        subject_rules=[rules[subject["id"]] for subject in subjects],
        time_limits=time_limits,
        consecutive_rules=consecutive_rules,
        parallel_rules=parallel_rules,
        teacher_mutex=teacher_mutex,
        subject_mutex=subject_mutex,
        forbidden_adjacency=forbidden_adjacency,
        rooms=rooms,
        subject_room_capacity=subject_room_capacity,
    )
    return problem, []


class TimetableSolver:
    """Min-conflicts solver for one prepared timetable problem."""

    HARD_WEIGHT = 1_000_000
    DAY_CONCENTRATION_WEIGHT = 5
    ADJACENT_SUBJECT_WEIGHT = 9
    LONG_RUN_WEIGHT = 3
    PREFERRED_SLOT_WEIGHT = 12
    PREFERRED_DAY_WEIGHT = 7
    PARALLEL_SOFT_WEIGHT = 22
    SUBJECT_MUTEX_WEIGHT = 24
    FORBIDDEN_ADJACENCY_WEIGHT = 20
    TEACHER_MAX_RUN_WEIGHT = 6
    PREFER_CONSECUTIVE_REWARD = 7
    LUNCH_BREAK_WEIGHT = 12

    def __init__(
        self,
        problem: PreparedProblem,
        seed: int | None = None,
        time_limit: float = 8.0,
    ) -> None:
        self.problem = problem
        self.rng = random.Random(seed)
        self.time_limit = max(0.2, min(float(time_limit), 30.0))
        self.days = problem.days
        self.day_count = len(problem.days)
        self.period_count = problem.periods_per_day
        self.slot_count = self.day_count * self.period_count
        self.class_count = len(problem.classes)
        self.teacher_count = len(problem.teachers)
        self.subject_count = len(problem.subjects)

        self.var_req: list[int] = []
        self.var_allowed: list[tuple[int, ...]] = []
        self.var_class: list[int] = []
        self.var_teacher: list[int] = []
        self.var_subject: list[int] = []
        self.var_max_day: list[int] = []
        self.var_fixed: list[int] = []
        for req_index, req in enumerate(problem.requirements):
            for offset in range(req.hours):
                self.var_req.append(req_index)
                self.var_allowed.append(req.allowed)
                self.var_class.append(req.class_index)
                self.var_teacher.append(req.teacher_index)
                self.var_subject.append(req.subject_index)
                self.var_max_day.append(req.max_per_day)
                self.var_fixed.append(
                    req.fixed_slots[offset] if offset < len(req.fixed_slots) else -1
                )
        self.var_count = len(self.var_req)

        self.cs_size = self.class_count * self.slot_count
        self.ts_size = self.teacher_count * self.slot_count
        self.cds_size = (
            self.class_count * self.day_count * self.subject_count
        )
        self.pair_counts_size = self.cds_size
        self.room_counts_size = self.subject_count * self.slot_count
        self.group_count = len(problem.teacher_mutex)
        self.limit_count = len(problem.time_limits)

        self.limit_slot_hits: list[tuple[bool, ...]] = []
        for limit in problem.time_limits:
            hits: list[bool] = []
            for slot in range(self.slot_count):
                day_index = slot // self.period_count
                period_index = slot % self.period_count
                if not limit["periodStart"] <= period_index <= limit["periodEnd"]:
                    hits.append(False)
                elif limit["dayMode"] == "specific":
                    hits.append(day_index == limit["dayIndex"])
                else:
                    hits.append(True)
            self.limit_slot_hits.append(tuple(hits))

        self.var_time_limits: list[tuple[tuple[int, tuple[bool, ...]], ...]] = []
        pair_requirement_by_key: dict[tuple[int, int], int] = {}
        for rule in problem.consecutive_rules:
            for class_index in rule["classIndices"]:
                key = (class_index, rule["subjectIndex"])
                pair_requirement_by_key[key] = (
                    pair_requirement_by_key.get(key, 0) + rule["count"]
                )
        parallel_by_key: dict[tuple[int, int], list[int]] = {}
        for rule_index, rule in enumerate(problem.parallel_rules):
            for class_index in rule["classIndices"]:
                parallel_by_key.setdefault(
                    (class_index, rule["subjectIndex"]), []
                ).append(rule_index)
        mutex_by_subject: dict[int, list[int]] = {}
        for rule_index, rule in enumerate(problem.subject_mutex):
            for subject_index in rule["subjectIndices"]:
                mutex_by_subject.setdefault(subject_index, []).append(rule_index)
        self.adjacency_before: dict[int, list[int]] = {}
        self.adjacency_after: dict[int, list[int]] = {}
        for rule_index, rule in enumerate(problem.forbidden_adjacency):
            self.adjacency_before.setdefault(rule["beforeIndex"], []).append(rule_index)
            self.adjacency_after.setdefault(rule["afterIndex"], []).append(rule_index)
        self.teacher_group_indices: list[tuple[int, ...]] = [[] for _ in range(self.teacher_count)]
        for group_index, group in enumerate(problem.teacher_mutex):
            for teacher_index in group["teacherIndices"]:
                self.teacher_group_indices[teacher_index].append(group_index)

        self.var_pair_rules: list[tuple[tuple[int, int], ...]] = []
        self.var_parallel_rules: list[tuple[int, ...]] = []
        self.var_mutex_rules: list[tuple[int, ...]] = []
        for var in range(self.var_count):
            class_index = self.var_class[var]
            subject_index = self.var_subject[var]
            teacher_index = self.var_teacher[var]
            applicable_limits: list[tuple[int, tuple[bool, ...]]] = []
            for limit_index, limit in enumerate(problem.time_limits):
                applies = (
                    (limit["scope"] == "class" and limit["classIndex"] == class_index)
                    or (
                        limit["scope"] == "subject"
                        and limit["subjectIndex"] == subject_index
                    )
                    or (
                        limit["scope"] == "teacher"
                        and limit["teacherIndex"] == teacher_index
                    )
                )
                if applies:
                    applicable_limits.append(
                        (limit_index, self.limit_slot_hits[limit_index])
                    )
            self.var_time_limits.append(tuple(applicable_limits))
            pair_requirement = pair_requirement_by_key.get(
                (class_index, subject_index)
            )
            self.var_pair_rules.append(
                ((class_index, subject_index, pair_requirement),)
                if pair_requirement
                else ()
            )
            self.var_parallel_rules.append(
                tuple(parallel_by_key.get((class_index, subject_index), ()))
            )
            self.var_mutex_rules.append(
                tuple(mutex_by_subject.get(subject_index, ()))
            )

    def _empty_state(self) -> None:
        self.var_slot = [-1] * self.var_count
        self.cs_count = [0] * self.cs_size
        self.ts_count = [0] * self.ts_size
        self.cds_count = [0] * self.cds_size
        self.pair_counts = [0] * self.pair_counts_size
        self.room_slot_counts = [0] * self.room_counts_size
        self.limit_counts = [0] * self.limit_count
        self.group_slot_counts = [0] * (self.group_count * self.slot_count)
        self.class_grid = [-1] * self.cs_size
        self.class_slot_subjects: list[dict[int, int]] = [
            {} for _ in range(self.cs_size)
        ]
        self.teacher_grid = [-1] * self.ts_size

    def _cs(self, class_index: int, slot: int) -> int:
        return class_index * self.slot_count + slot

    def _ts(self, teacher_index: int, slot: int) -> int:
        return teacher_index * self.slot_count + slot

    def _cds(self, class_index: int, day: int, subject_index: int) -> int:
        return (
            (class_index * self.day_count + day) * self.subject_count
            + subject_index
        )

    def _add_var(self, var: int, slot: int) -> None:
        class_index = self.var_class[var]
        teacher_index = self.var_teacher[var]
        subject_index = self.var_subject[var]
        day = slot // self.period_count
        cs = self._cs(class_index, slot)
        ts = self._ts(teacher_index, slot)
        cds = self._cds(class_index, day, subject_index)
        self.var_slot[var] = slot
        self.cs_count[cs] += 1
        self.ts_count[ts] += 1
        self.cds_count[cds] += 1
        subjects_here = self.class_slot_subjects[cs]
        subjects_here[subject_index] = subjects_here.get(subject_index, 0) + 1
        self.class_grid[cs] = subject_index
        self.teacher_grid[ts] = var
        if self.problem.subject_room_capacity[subject_index]:
            self.room_slot_counts[subject_index * self.slot_count + slot] += 1
        for group_index in self.teacher_group_indices[teacher_index]:
            self.group_slot_counts[group_index * self.slot_count + slot] += 1
        for limit_index, hits in self.var_time_limits[var]:
            if hits[slot]:
                self.limit_counts[limit_index] += 1
        self._recount_day_pairs(class_index, subject_index, day)

    def _remove_var(self, var: int) -> int:
        slot = self.var_slot[var]
        class_index = self.var_class[var]
        teacher_index = self.var_teacher[var]
        subject_index = self.var_subject[var]
        day = slot // self.period_count
        cs = self._cs(class_index, slot)
        ts = self._ts(teacher_index, slot)
        cds = self._cds(class_index, day, subject_index)
        self.cs_count[cs] -= 1
        self.ts_count[ts] -= 1
        self.cds_count[cds] -= 1
        subjects_here = self.class_slot_subjects[cs]
        remaining_subject = subjects_here.get(subject_index, 0) - 1
        if remaining_subject > 0:
            subjects_here[subject_index] = remaining_subject
        else:
            subjects_here.pop(subject_index, None)
        if self.cs_count[cs] == 0:
            self.class_grid[cs] = -1
        elif subjects_here:
            self.class_grid[cs] = next(iter(subjects_here))
        if self.ts_count[ts] == 0:
            self.teacher_grid[ts] = -1
        if self.problem.subject_room_capacity[subject_index]:
            self.room_slot_counts[subject_index * self.slot_count + slot] -= 1
        for group_index in self.teacher_group_indices[teacher_index]:
            self.group_slot_counts[group_index * self.slot_count + slot] -= 1
        for limit_index, hits in self.var_time_limits[var]:
            if hits[slot]:
                self.limit_counts[limit_index] -= 1
        self.var_slot[var] = -1
        self._recount_day_pairs(class_index, subject_index, day)
        return slot

    def _recount_day_pairs(self, class_index: int, subject_index: int, day: int) -> None:
        day_start = day * self.period_count
        class_start = class_index * self.slot_count + day_start
        run = 0
        pairs = 0
        for offset in range(self.period_count):
            if subject_index in self.class_slot_subjects[class_start + offset]:
                run += 1
            else:
                pairs += run // 2
                run = 0
        pairs += run // 2
        self.pair_counts[self._cds(class_index, day, subject_index)] = pairs

    def _pair_count_with_addition(
        self,
        class_index: int,
        subject_index: int,
        day: int,
        candidate_slot: int,
    ) -> int:
        day_start = day * self.period_count
        class_start = class_index * self.slot_count + day_start
        run = 0
        pairs = 0
        for offset in range(self.period_count):
            slot = day_start + offset
            occupied = (
                slot == candidate_slot
                or subject_index in self.class_slot_subjects[class_start + offset]
            )
            if occupied:
                run += 1
            else:
                pairs += run // 2
                run = 0
        pairs += run // 2
        return pairs

    @staticmethod
    def _limit_violation(count: int, limit: dict[str, Any]) -> int:
        target = limit["count"]
        if limit["mode"] == "max":
            return max(0, count - target)
        if limit["mode"] == "min":
            return max(0, target - count)
        return abs(count - target)

    def _teacher_segment_bounds(self, slot: int) -> tuple[int, int]:
        day_start = (slot // self.period_count) * self.period_count
        period = slot % self.period_count
        afternoon_cut = self.problem.afternoon_start - 1
        if afternoon_cut <= 0:
            return day_start, day_start + self.period_count - 1
        if afternoon_cut >= self.period_count:
            return day_start, day_start + self.period_count - 1
        if period < afternoon_cut:
            return day_start, day_start + afternoon_cut - 1
        return day_start + afternoon_cut, day_start + self.period_count - 1

    def _teacher_run_soft_delta(self, var: int, slot: int) -> int:
        teacher_index = self.var_teacher[var]
        preferences = self.problem.teachers[teacher_index].get("preferences", {})
        max_consecutive = int(preferences.get("maxConsecutive") or 0)
        prefer_consecutive = bool(preferences.get("preferConsecutive"))
        prefer_lunch_break = bool(preferences.get("preferLunchBreak"))
        teacher_base = teacher_index * self.slot_count
        lower, upper = self._teacher_segment_bounds(slot)

        left = 0
        cursor = slot - 1
        while cursor >= lower and self.ts_count[teacher_base + cursor]:
            left += 1
            cursor -= 1
        right = 0
        cursor = slot + 1
        while cursor <= upper and self.ts_count[teacher_base + cursor]:
            right += 1
            cursor += 1
        total_run = left + 1 + right

        if max_consecutive:
            penalty = lambda length: max(0, length - max_consecutive) ** 2
            weight = self.TEACHER_MAX_RUN_WEIGHT
        else:
            penalty = lambda length: max(0, length - 3) ** 2
            weight = self.LONG_RUN_WEIGHT
        soft = (penalty(total_run) - penalty(left) - penalty(right)) * weight

        if prefer_consecutive:
            day_lessons = sum(
                self.ts_count[teacher_base + index] for index in range(lower, upper + 1)
            )
            if total_run >= 2 and (left or right):
                soft -= self.PREFER_CONSECUTIVE_REWARD
            elif total_run == 1 and day_lessons > 0:
                soft += 3

        if prefer_lunch_break:
            afternoon_cut = self.problem.afternoon_start - 1
            if 0 < afternoon_cut < self.period_count:
                day_start = (slot // self.period_count) * self.period_count
                before_slot = day_start + afternoon_cut - 1
                after_slot = day_start + afternoon_cut
                before_occupied = bool(self.ts_count[teacher_base + before_slot])
                after_occupied = bool(self.ts_count[teacher_base + after_slot])
                penalty_before = (
                    self.LUNCH_BREAK_WEIGHT if before_occupied and after_occupied else 0
                )
                candidate_before = before_occupied or slot == before_slot
                candidate_after = after_occupied or slot == after_slot
                penalty_after = (
                    self.LUNCH_BREAK_WEIGHT
                    if candidate_before and candidate_after
                    else 0
                )
                soft += penalty_after - penalty_before
        return soft

    def _local_score(self, var: int, slot: int) -> int:
        """Cost of placing a currently-removed lesson at ``slot``."""

        class_index = self.var_class[var]
        teacher_index = self.var_teacher[var]
        subject_index = self.var_subject[var]
        max_per_day = self.var_max_day[var]
        day = slot // self.period_count
        period = slot % self.period_count

        cs = self._cs(class_index, slot)
        ts = self._ts(teacher_index, slot)
        cds = self._cds(class_index, day, subject_index)

        class_clash = 1 if self.cs_count[cs] else 0
        teacher_clash = 1 if self.ts_count[ts] else 0
        day_cap = self.cds_count[cds]
        day_cap_clash = 1 if max_per_day and day_cap >= max_per_day else 0
        group_clash = 0
        for group_index in self.teacher_group_indices[teacher_index]:
            if self.group_slot_counts[group_index * self.slot_count + slot]:
                group_clash += 1
        room_capacity = self.problem.subject_room_capacity[subject_index]
        room_clash = (
            1
            if room_capacity
            and self.room_slot_counts[subject_index * self.slot_count + slot]
            >= room_capacity
            else 0
        )
        hard = (
            class_clash
            + teacher_clash
            + day_cap_clash
            + group_clash
            + room_clash
        )

        # Time-segment limits are hard. The temporary removal already updated
        # limit_counts, so adding at the candidate slot gives an exact delta.
        for limit_index, hits in self.var_time_limits[var]:
            limit = self.problem.time_limits[limit_index]
            before_count = self.limit_counts[limit_index]
            after_count = before_count + (1 if hits[slot] else 0)
            hard += self._limit_violation(
                after_count, limit
            ) - self._limit_violation(before_count, limit)

        # Required two-period consecutive blocks.
        for class_index, subject_index, required_pairs in self.var_pair_rules[var]:
            base_total = sum(
                self.pair_counts[self._cds(class_index, day_index, subject_index)]
                for day_index in range(self.day_count)
            )
            new_total = (
                base_total
                - self.pair_counts[self._cds(class_index, day, subject_index)]
                + self._pair_count_with_addition(
                    class_index, subject_index, day, slot
                )
            )
            hard += max(0, required_pairs - new_total) - max(
                0, required_pairs - base_total
            )

        soft = (2 * day_cap + 1) * self.DAY_CONCENTRATION_WEIGHT

        # Same subject in directly adjacent periods for a class.
        neighbor_count = 0
        if (
            period > 0
            and subject_index in self.class_slot_subjects[cs - 1]
        ):
            neighbor_count += 1
        if (
            period + 1 < self.period_count
            and subject_index in self.class_slot_subjects[cs + 1]
        ):
            neighbor_count += 1
        soft += neighbor_count * self.ADJACENT_SUBJECT_WEIGHT

        # Subject period/day preferences are soft.
        subject_rule = self.problem.subject_rules[subject_index]
        if period in subject_rule.preferred_periods:
            soft -= self.PREFERRED_SLOT_WEIGHT
        elif period in subject_rule.avoid_periods:
            soft += self.PREFERRED_SLOT_WEIGHT
        if day in subject_rule.preferred_days:
            soft -= self.PREFERRED_DAY_WEIGHT
        elif day in subject_rule.avoid_days:
            soft += self.PREFERRED_DAY_WEIGHT

        # Parallel-class same-day / different-day relationship.
        for rule_index in self.var_parallel_rules[var]:
            rule = self.problem.parallel_rules[rule_index]
            before_present = sum(
                1
                for other_class in rule["classIndices"]
                if self.cds_count[
                    self._cds(other_class, day, rule["subjectIndex"])
                ]
                > 0
            )
            after_present = before_present + (
                0 if self.cds_count[cds] > 0 else 1
            )

            def parallel_penalty(present: int) -> int:
                if rule["relationship"] == "same":
                    return min(present, len(rule["classIndices"]) - present)
                return max(0, present - 1)

            delta = parallel_penalty(after_present) - parallel_penalty(before_present)
            if rule["hard"]:
                hard += delta
            else:
                soft += delta * self.PARALLEL_SOFT_WEIGHT

        # Subject exclusion on the same day (supplementary or hard).
        for rule_index in self.var_mutex_rules[var]:
            if self.cds_count[cds] > 0:
                continue
            rule = self.problem.subject_mutex[rule_index]
            other_present = sum(
                1
                for other_subject in rule["subjectIndices"]
                if other_subject != subject_index
                and self.cds_count[
                    self._cds(class_index, day, other_subject)
                ]
                > 0
            )
            if other_present:
                if rule["hard"]:
                    hard += other_present
                else:
                    soft += other_present * self.SUBJECT_MUTEX_WEIGHT

        # Forbidden adjacency: A must not be immediately followed by B.
        for rule_index in self.adjacency_before.get(subject_index, ()):
            rule = self.problem.forbidden_adjacency[rule_index]
            if (
                period + 1 < self.period_count
                and rule["afterIndex"] in self.class_slot_subjects[cs + 1]
            ):
                if rule["hard"]:
                    hard += 1
                else:
                    soft += self.FORBIDDEN_ADJACENCY_WEIGHT
        for rule_index in self.adjacency_after.get(subject_index, ()):
            rule = self.problem.forbidden_adjacency[rule_index]
            if (
                period > 0
                and rule["beforeIndex"] in self.class_slot_subjects[cs - 1]
            ):
                if rule["hard"]:
                    hard += 1
                else:
                    soft += self.FORBIDDEN_ADJACENCY_WEIGHT

        soft += self._teacher_run_soft_delta(var, slot)

        return hard * self.HARD_WEIGHT + soft

    def _construct_initial(self) -> None:
        self._empty_state()
        for var, fixed_slot in enumerate(self.var_fixed):
            if fixed_slot >= 0:
                self._add_var(var, fixed_slot)
        req_indices = list(range(len(self.problem.requirements)))
        req_indices.sort(
            key=lambda i: (
                len(self.problem.requirements[i].allowed)
                - self.problem.requirements[i].hours,
                len(self.problem.requirements[i].allowed)
                / max(1, self.problem.requirements[i].hours),
                -self.problem.requirements[i].hours,
                self.rng.random(),
            )
        )

        # Keep lessons of each requirement together, but shuffle within equal
        # tightness bands to obtain genuinely different restarts.
        for req_index in req_indices:
            req = self.problem.requirements[req_index]
            vars_for_req = [
                var
                for var in range(self.var_count)
                if self.var_req[var] == req_index and self.var_fixed[var] < 0
            ]
            for var in vars_for_req:
                best_slot = req.allowed[0]
                best_score = math.inf
                for slot in req.allowed:
                    if self.cs_count[self._cs(req.class_index, slot)]:
                        # Construction should leave a class with one lesson per
                        # slot whenever the time rules allow it.
                        continue
                    score = self._local_score(var, slot) + self.rng.random() * 2.5
                    if score < best_score:
                        best_score = score
                        best_slot = slot
                if best_score is math.inf:
                    # It is still worth creating a complete assignment; the
                    # repair phase will resolve this as a conflict.
                    best_slot = min(
                        req.allowed,
                        key=lambda s: self._local_score(var, s)
                        + self.rng.random() * 2.5,
                    )
                self._add_var(var, best_slot)

    def _is_conflicting(self, var: int) -> bool:
        if self.var_fixed[var] >= 0:
            return False
        slot = self.var_slot[var]
        class_index = self.var_class[var]
        teacher_index = self.var_teacher[var]
        subject_index = self.var_subject[var]
        day = slot // self.period_count
        if self.cs_count[self._cs(class_index, slot)] > 1:
            return True
        if self.ts_count[self._ts(teacher_index, slot)] > 1:
            return True
        room_capacity = self.problem.subject_room_capacity[subject_index]
        if (
            room_capacity
            and self.room_slot_counts[
                subject_index * self.slot_count + slot
            ]
            > room_capacity
        ):
            return True
        max_per_day = self.var_max_day[var]
        if (
            max_per_day
            and self.cds_count[self._cds(class_index, day, subject_index)]
            > max_per_day
        ):
            return True
        for group_index in self.teacher_group_indices[teacher_index]:
            if self.group_slot_counts[group_index * self.slot_count + slot] > 1:
                return True
        for limit_index, _hits in self.var_time_limits[var]:
            if self._limit_violation(
                self.limit_counts[limit_index],
                self.problem.time_limits[limit_index],
            ):
                return True
        for pair_class, pair_subject, required_pairs in self.var_pair_rules[var]:
            current_pairs = sum(
                self.pair_counts[self._cds(pair_class, day_index, pair_subject)]
                for day_index in range(self.day_count)
            )
            if current_pairs < required_pairs:
                return True
        for rule_index in self.var_parallel_rules[var]:
            rule = self.problem.parallel_rules[rule_index]
            if not rule["hard"]:
                continue
            for day_index in range(self.day_count):
                present = sum(
                    1
                    for other_class in rule["classIndices"]
                    if self.cds_count[
                        self._cds(other_class, day_index, rule["subjectIndex"])
                    ]
                    > 0
                )
                penalty = (
                    min(present, len(rule["classIndices"]) - present)
                    if rule["relationship"] == "same"
                    else max(0, present - 1)
                )
                if penalty:
                    return True
        for rule_index in self.var_mutex_rules[var]:
            rule = self.problem.subject_mutex[rule_index]
            if not rule["hard"]:
                continue
            present = sum(
                1
                for other_subject in rule["subjectIndices"]
                if self.cds_count[
                    self._cds(class_index, day, other_subject)
                ]
                > 0
            )
            if present > 1:
                return True
        cs = self._cs(class_index, slot)
        period = slot % self.period_count
        for rule_index in self.adjacency_before.get(subject_index, ()):
            rule = self.problem.forbidden_adjacency[rule_index]
            if (
                rule["hard"]
                and period + 1 < self.period_count
                and rule["afterIndex"] in self.class_slot_subjects[cs + 1]
            ):
                return True
        for rule_index in self.adjacency_after.get(subject_index, ()):
            rule = self.problem.forbidden_adjacency[rule_index]
            if (
                rule["hard"]
                and period > 0
                and rule["beforeIndex"] in self.class_slot_subjects[cs - 1]
            ):
                return True
        return False

    def _all_conflicts(self) -> list[int]:
        return [var for var in range(self.var_count) if self._is_conflicting(var)]

    def _hard_conflict_summary(self) -> dict[str, int]:
        class_conflicts = sum(1 for n in self.cs_count if n > 1)
        teacher_conflicts = sum(1 for n in self.ts_count if n > 1)
        day_cap_conflicts = 0
        if any(self.var_max_day):
            # Group variables by requirement so each cap has its own limit.
            # The count vector is laid out class/day/subject, so walk it
            # directly and use a per-(class,subject) maximum lookup.
            max_by_cs_key: dict[tuple[int, int], int] = {}
            for req in self.problem.requirements:
                if req.max_per_day:
                    max_by_cs_key[
                        (req.class_index, req.subject_index)
                    ] = req.max_per_day
            for index, number in enumerate(self.cds_count):
                if not number:
                    continue
                subject_index = index % self.subject_count
                pair = index // self.subject_count
                class_index = pair // self.day_count
                limit = max_by_cs_key.get((class_index, subject_index), 0)
                if limit and number > limit:
                    day_cap_conflicts += 1
        group_conflicts = sum(
            1 for count in self.group_slot_counts if count > 1
        )
        room_conflicts = 0
        for subject_index, capacity in enumerate(
            self.problem.subject_room_capacity
        ):
            if not capacity:
                continue
            start = subject_index * self.slot_count
            room_conflicts += sum(
                1
                for count in self.room_slot_counts[start : start + self.slot_count]
                if count > capacity
            )
        time_limit_conflicts = sum(
            self._limit_violation(self.limit_counts[index], limit)
            for index, limit in enumerate(self.problem.time_limits)
        )
        consecutive_conflicts = 0
        for (class_index, subject_index), required_pairs in {
            (class_index, rule["subjectIndex"]): sum(
                other["count"]
                for other in self.problem.consecutive_rules
                if other["subjectIndex"] == rule["subjectIndex"]
                and class_index in other["classIndices"]
            )
            for rule in self.problem.consecutive_rules
            for class_index in rule["classIndices"]
        }.items():
            actual_pairs = sum(
                self.pair_counts[
                    self._cds(class_index, day_index, subject_index)
                ]
                for day_index in range(self.day_count)
            )
            consecutive_conflicts += max(0, required_pairs - actual_pairs)
        parallel_conflicts = 0
        for rule in self.problem.parallel_rules:
            if not rule["hard"]:
                continue
            for day_index in range(self.day_count):
                present = sum(
                    1
                    for class_index in rule["classIndices"]
                    if self.cds_count[
                        self._cds(class_index, day_index, rule["subjectIndex"])
                    ]
                    > 0
                )
                parallel_conflicts += (
                    min(present, len(rule["classIndices"]) - present)
                    if rule["relationship"] == "same"
                    else max(0, present - 1)
                )
        subject_mutex_conflicts = 0
        for rule in self.problem.subject_mutex:
            if not rule["hard"]:
                continue
            for class_index in range(self.class_count):
                for day_index in range(self.day_count):
                    present = sum(
                        1
                        for subject_index in rule["subjectIndices"]
                        if self.cds_count[
                            self._cds(class_index, day_index, subject_index)
                        ]
                        > 0
                    )
                    subject_mutex_conflicts += max(0, present - 1)
        adjacency_conflicts = 0
        for class_index in range(self.class_count):
            for day_index in range(self.day_count):
                day_start = day_index * self.period_count
                for period_index in range(self.period_count - 1):
                    left_slot = self._cs(
                        class_index, day_start + period_index
                    )
                    right_slot = left_slot + 1
                    for rule in self.problem.forbidden_adjacency:
                        if (
                            rule["hard"]
                            and rule["beforeIndex"]
                            in self.class_slot_subjects[left_slot]
                            and rule["afterIndex"]
                            in self.class_slot_subjects[right_slot]
                        ):
                            adjacency_conflicts += 1
        total = (
            class_conflicts
            + teacher_conflicts
            + day_cap_conflicts
            + group_conflicts
            + room_conflicts
            + time_limit_conflicts
            + consecutive_conflicts
            + parallel_conflicts
            + subject_mutex_conflicts
            + adjacency_conflicts
        )
        return {
            "classSlot": class_conflicts,
            "teacherSlot": teacher_conflicts,
            "dailySubjectLimit": day_cap_conflicts,
            "teacherMutex": group_conflicts,
            "roomCapacity": room_conflicts,
            "timeLimit": time_limit_conflicts,
            "consecutiveBlocks": consecutive_conflicts,
            "parallelDays": parallel_conflicts,
            "subjectMutex": subject_mutex_conflicts,
            "forbiddenAdjacency": adjacency_conflicts,
            "total": total,
        }

    def _pick_move(
        self, conflicting: list[int], random_walk_probability: float = 0.035
    ) -> None:
        var = self.rng.choice(conflicting)
        old_slot = self._remove_var(var)
        allowed = self.var_allowed[var]
        current_score = self._local_score(var, old_slot)
        scored: list[tuple[int, int]] = []
        best_score = math.inf
        for slot in allowed:
            score = self._local_score(var, slot)
            scored.append((score, slot))
            if score < best_score:
                best_score = score

        if self.rng.random() < random_walk_probability:
            chosen = self.rng.choice(allowed)
        else:
            near_best = [
                slot
                for score, slot in scored
                if score <= best_score + self.ADJACENT_SUBJECT_WEIGHT
            ]
            chosen = self.rng.choice(near_best)

        # If a move would make the global cost worse and is not an intentional
        # escape, keep the original slot.
        if chosen != old_slot and best_score > current_score:
            if self.rng.random() > random_walk_probability:
                chosen = old_slot
        self._add_var(var, chosen)

    def _improve_quality(self, stop_at: float) -> None:
        """Greedy soft-objective improvements while hard conflicts stay zero."""

        order = [
            var for var in range(self.var_count) if self.var_fixed[var] < 0
        ]
        if not order:
            return
        attempts = min(max(self.var_count * 4, 1200), 9000)
        for _ in range(attempts):
            if time.monotonic() >= stop_at:
                break
            var = self.rng.choice(order)
            old_slot = self._remove_var(var)
            current_score = self._local_score(var, old_slot)
            best_slot = old_slot
            best_score = current_score
            for slot in self.var_allowed[var]:
                if slot == old_slot:
                    continue
                score = self._local_score(var, slot)
                if score < best_score:
                    best_score = score
                    best_slot = slot
            self._add_var(var, best_slot)

    def solve(self) -> dict[str, Any]:
        started = time.monotonic()
        deadline = started + self.time_limit
        best_slots: list[int] | None = None
        best_hard = math.inf
        restarts = 0
        iterations = 0

        if self.var_count == 0:
            return self._result(
                [], started=started, restarts=0, iterations=0, conflicts=None
            )

        for restart in range(24):
            if time.monotonic() >= deadline:
                break
            restarts += 1
            self._construct_initial()
            conflicts = self._all_conflicts()
            summary = self._hard_conflict_summary()
            if summary["total"] < best_hard:
                best_hard = summary["total"]
                best_slots = self.var_slot.copy()
            if not conflicts and summary["total"] == 0:
                self._improve_quality(deadline)
                return self._result(
                    self.var_slot,
                    started=started,
                    restarts=restarts,
                    iterations=iterations,
                    conflicts=None,
                )

            max_iterations = max(5000, self.var_count * 50)
            stagnant = 0
            last_best = summary["total"]
            restart_deadline = min(
                deadline,
                time.monotonic() + max(0.45, self.time_limit / 3.0),
            )
            for step in range(max_iterations):
                if step % 250 == 0 and time.monotonic() >= restart_deadline:
                    break
                iterations += 1

                # Rebuild the conflict list periodically; it is much cheaper
                # than maintaining sets for every affected group on tiny
                # instances, and remains fast for normal school sizes.
                if not conflicts or step % 128 == 0:
                    conflicts = self._all_conflicts()
                    if not conflicts:
                        break

                self._pick_move(
                    conflicts,
                    random_walk_probability=0.11 if stagnant > 180 else 0.025,
                )
                # The chosen variable can become non-conflicting, while its
                # old/new neighbours may change.  Refresh cheaply in chunks.
                if step % 16 == 0:
                    conflicts = self._all_conflicts()

                if step % 64 == 0:
                    summary = self._hard_conflict_summary()
                    total_conflicts = summary["total"]
                    if total_conflicts < best_hard:
                        best_hard = total_conflicts
                        best_slots = self.var_slot.copy()
                    if total_conflicts == 0:
                        self._improve_quality(deadline)
                        return self._result(
                            self.var_slot,
                            started=started,
                            restarts=restarts,
                            iterations=iterations,
                            conflicts=None,
                        )
                    if total_conflicts < last_best:
                        last_best = total_conflicts
                        stagnant = 0
                    else:
                        stagnant += 64

            conflicts = self._all_conflicts()
            summary = self._hard_conflict_summary()
            if summary["total"] < best_hard:
                best_hard = summary["total"]
                best_slots = self.var_slot.copy()
            if not conflicts and summary["total"] == 0:
                self._improve_quality(deadline)
                return self._result(
                    self.var_slot,
                    started=started,
                    restarts=restarts,
                    iterations=iterations,
                    conflicts=None,
                )
            if stagnant > 1800 and self.var_count > 250:
                # Keep short failed starts cheap; successful starts on real
                # configurations typically converge well before this point.
                restart_deadline = min(restart_deadline, time.monotonic() + 0.05)

        if best_slots is not None:
            self._empty_state()
            for var, slot in enumerate(best_slots):
                self._add_var(var, slot)
        summary = self._hard_conflict_summary()
        return self._result(
            self.var_slot,
            started=started,
            restarts=restarts,
            iterations=iterations,
            conflicts=summary,
        )

    def _result(
        self,
        slots: list[int],
        *,
        started: float,
        restarts: int,
        iterations: int,
        conflicts: dict[str, int] | None,
    ) -> dict[str, Any]:
        success = conflicts is None or conflicts["total"] == 0
        class_entries: dict[str, dict[str, dict[str, Any]]] = {
            class_info["id"]: {} for class_info in self.problem.classes
        }
        teacher_entries: dict[str, dict[str, dict[str, Any]]] = {
            teacher["id"]: {} for teacher in self.problem.teachers
        }
        flat_entries: list[dict[str, Any]] = []

        day_subject_counts: dict[tuple[str, int, str], int] = {}
        teacher_day_max_run = 0
        teacher_consecutive_blocks = 0
        adjacent_subject_pairs = 0

        if success:
            for var, slot in enumerate(slots):
                req = self.problem.requirements[self.var_req[var]]
                day_index = slot // self.period_count
                period_index = slot % self.period_count
                key = str(slot)
                entry = {
                    "classId": req.class_id,
                    "className": req.class_name,
                    "gradeId": req.grade_id,
                    "subjectId": req.subject_id,
                    "subjectName": req.subject_name,
                    "teacherId": req.teacher_id,
                    "teacherName": req.teacher_name,
                    "slot": slot,
                    "dayIndex": day_index,
                    "periodIndex": period_index,
                    "fixed": self.var_fixed[var] >= 0,
                }
                class_entries[req.class_id][key] = entry
                teacher_entries[req.teacher_id][key] = entry
                flat_entries.append(entry)
                pair = (req.class_id, day_index, req.subject_id)
                day_subject_counts[pair] = day_subject_counts.get(pair, 0) + 1

            # Quality metrics for the report tab.
            for (class_id, _day_index, _subject_id), number in day_subject_counts.items():
                adjacent_subject_pairs += max(0, number - 1)

            for class_info in self.problem.classes:
                class_id = class_info["id"]
                for day_index in range(self.day_count):
                    row: list[str] = []
                    for period_index in range(self.period_count):
                        slot = day_index * self.period_count + period_index
                        entry = class_entries[class_id].get(str(slot))
                        row.append(entry["subjectId"] if entry else "")
                    for left, right in zip(row, row[1:]):
                        if left and left == right:
                            adjacent_subject_pairs += 1

            for teacher in self.problem.teachers:
                teacher_id = teacher["id"]
                best_for_teacher = 0
                afternoon_cut = self.problem.afternoon_start - 1
                for day_index in range(self.day_count):
                    current_run = 0
                    for period_index in range(self.period_count):
                        if period_index == afternoon_cut:
                            current_run = 0
                        slot = day_index * self.period_count + period_index
                        if str(slot) in teacher_entries[teacher_id]:
                            current_run += 1
                            best_for_teacher = max(best_for_teacher, current_run)
                        else:
                            current_run = 0
                teacher_day_max_run = max(teacher_day_max_run, best_for_teacher)
                teacher_consecutive_blocks += max(0, best_for_teacher - 3)

        unmet_soft_rules: list[str] = []
        if success:
            grade_names = {
                class_info["gradeId"]: class_info["gradeName"]
                for class_info in self.problem.classes
            }
            subject_names = [
                subject["name"] for subject in self.problem.subjects
            ]
            for rule in self.problem.parallel_rules:
                if rule["hard"]:
                    continue
                for day_index in range(self.day_count):
                    classes_with_subject = [
                        class_info["name"]
                        for class_index in rule["classIndices"]
                        for class_info in (self.problem.classes[class_index],)
                        if self.cds_count[
                            self._cds(class_index, day_index, rule["subjectIndex"])
                        ]
                        > 0
                    ]
                    present = len(classes_with_subject)
                    total_classes = len(rule["classIndices"])
                    if (
                        rule["relationship"] == "same"
                        and 0 < present < total_classes
                    ):
                        unmet_soft_rules.append(
                            f"{grade_names[rule['gradeId']]}“"
                            f"{subject_names[rule['subjectIndex']]}”在"
                            f"{self.days[day_index]}只有 {present}/{total_classes} 个班上课。"
                        )
                    elif (
                        rule["relationship"] == "different"
                        and present > 1
                    ):
                        unmet_soft_rules.append(
                            f"{grade_names[rule['gradeId']]}有 {present} 个平行班在"
                            f"{self.days[day_index]}同时安排了"
                            f"“{subject_names[rule['subjectIndex']]}”。"
                        )
            for rule in self.problem.subject_mutex:
                if rule["hard"]:
                    continue
                for class_index, class_info in enumerate(self.problem.classes):
                    for day_index in range(self.day_count):
                        present_names = [
                            subject_names[subject_index]
                            for subject_index in rule["subjectIndices"]
                            if self.cds_count[
                                self._cds(
                                    class_index, day_index, subject_index
                                )
                            ]
                            > 0
                        ]
                        if len(present_names) > 1:
                            unmet_soft_rules.append(
                                f"{class_info['name']}在{self.days[day_index]}"
                                f"同时安排了{'、'.join(present_names)}。"
                            )
            for rule in self.problem.forbidden_adjacency:
                if rule["hard"]:
                    continue
                for class_index, class_info in enumerate(self.problem.classes):
                    for day_index in range(self.day_count):
                        day_start = day_index * self.period_count
                        for period_index in range(self.period_count - 1):
                            left_slot = self._cs(
                                class_index, day_start + period_index
                            )
                            right_slot = left_slot + 1
                            if (
                                rule["beforeIndex"]
                                in self.class_slot_subjects[left_slot]
                                and rule["afterIndex"]
                                in self.class_slot_subjects[right_slot]
                            ):
                                unmet_soft_rules.append(
                                    f"{class_info['name']}在{self.days[day_index]}"
                                    f"第 {period_index + 1} 节安排了"
                                    f"“{subject_names[rule['beforeIndex']]}”，"
                                    f"紧接着第 {period_index + 2} 节是"
                                    f"“{subject_names[rule['afterIndex']]}”。"
                                )
            afternoon_cut = self.problem.afternoon_start - 1
            for teacher in self.problem.teachers:
                preferences = teacher.get("preferences", {})
                max_consecutive = int(preferences.get("maxConsecutive") or 0)
                prefer_lunch = bool(preferences.get("preferLunchBreak"))
                prefer_consecutive = bool(preferences.get("preferConsecutive"))
                if not (max_consecutive or prefer_lunch or prefer_consecutive):
                    continue
                schedule = teacher_entries[teacher["id"]]
                for day_index in range(self.day_count):
                    segments = []
                    current_segment = 0
                    current_start = 0
                    for period_index in range(self.period_count):
                        if period_index == afternoon_cut and current_segment:
                            segments.append((current_start, current_segment))
                            current_segment = 0
                        if str(day_index * self.period_count + period_index) in schedule:
                            if not current_segment:
                                current_start = period_index
                            current_segment += 1
                        elif current_segment:
                            segments.append((current_start, current_segment))
                            current_segment = 0
                    if current_segment:
                        segments.append((current_start, current_segment))
                    if max_consecutive:
                        longest = max((length for _, length in segments), default=0)
                        if longest > max_consecutive:
                            unmet_soft_rules.append(
                                f"{teacher['name']}在{self.days[day_index]}连续上课 "
                                f"{longest} 节，超过其偏好上限 {max_consecutive} 节。"
                            )
                    if prefer_consecutive and len(segments) > 1:
                        unmet_soft_rules.append(
                            f"{teacher['name']}在{self.days[day_index]}的课程分成 "
                            f"{len(segments)} 段，未完全连排。"
                        )
                    if (
                        prefer_lunch
                        and 0 < afternoon_cut < self.period_count
                        and str(day_index * self.period_count + afternoon_cut - 1)
                        in schedule
                        and str(day_index * self.period_count + afternoon_cut)
                        in schedule
                    ):
                        unmet_soft_rules.append(
                            f"{teacher['name']}在{self.days[day_index]}上午末节"
                            "和下午首节都有课，未留出午休间隔。"
                        )

        stats = {
            "lessons": self.var_count,
            "classes": self.class_count,
            "teachers": self.teacher_count,
            "subjects": self.subject_count,
            "solveMs": round((time.monotonic() - started) * 1000),
            "restarts": restarts,
            "iterations": iterations,
            "hardConflicts": 0 if success else conflicts["total"],
        }
        quality = {
            "duplicateSubjectDays": adjacent_subject_pairs,
            "maxTeacherRun": teacher_day_max_run,
            "longTeacherRuns": teacher_consecutive_blocks,
        }

        result: dict[str, Any] = {
            "success": success,
            "stats": stats,
            "quality": quality,
            "days": self.days,
            "periodsPerDay": self.period_count,
            "afternoonStart": self.problem.afternoon_start,
            "subjects": self.problem.subjects,
            "teachers": self.problem.teachers,
            "classes": self.problem.classes,
            "classSchedules": class_entries if success else {},
            "teacherSchedules": teacher_entries if success else {},
            "entries": flat_entries if success else [],
            "ruleReport": {
                "unmetSoft": unmet_soft_rules if success else [],
                "softViolationCount": len(unmet_soft_rules) if success else 0,
            },
        }
        if not success and conflicts is not None:
            breakdown = [
                ("班级撞课", conflicts["classSlot"]),
                ("教师撞课", conflicts["teacherSlot"]),
                ("每日节次上限冲突", conflicts["dailySubjectLimit"]),
                ("教师互斥冲突", conflicts.get("teacherMutex", 0)),
                ("公共场室容量冲突", conflicts.get("roomCapacity", 0)),
                ("时间段限制冲突", conflicts.get("timeLimit", 0)),
                ("连堂未满足", conflicts.get("consecutiveBlocks", 0)),
                ("平行班规则冲突", conflicts.get("parallelDays", 0)),
                ("科目互斥冲突", conflicts.get("subjectMutex", 0)),
                ("禁止相邻冲突", conflicts.get("forbiddenAdjacency", 0)),
            ]
            breakdown_text = "、".join(
                f"{label} {count} 处" for label, count in breakdown if count
            )
            result["errors"] = [
                "在限定时间内没有找到完全满足全部硬性条件的方案。"
                f"仍有{breakdown_text or '未归类的硬性冲突'}。"
                "请适当放宽禁排时段、固定安排或进阶规则，再重新排课。"
            ]
            result["conflicts"] = conflicts
        return result


def solve_timetable(
    payload: dict[str, Any],
    *,
    seed: int | None = None,
    time_limit: float = 8.0,
) -> dict[str, Any]:
    """Validate and solve a timetable request."""

    problem, errors = prepare_problem(payload)
    if problem is None:
        return {
            "success": False,
            "errors": errors,
            "stats": {"hardConflicts": None, "solveMs": 0},
        }
    solver = TimetableSolver(problem, seed=seed, time_limit=time_limit)
    result = solver.solve()
    result["school"] = problem.meta.get("schoolName", "")
    result["term"] = problem.meta.get("termName", "")
    return result

