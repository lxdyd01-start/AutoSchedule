"""SQLite persistence for 星仔排课 archives.

The database stores complete, versioned JSON snapshots.  This is deliberately
simple: a small school timetable has no need for dozens of relational tables,
and a full snapshot makes backup, restore and future schema changes reliable.
"""

from __future__ import annotations

from contextlib import contextmanager
from datetime import datetime
import json
import os
from pathlib import Path
import sqlite3
from typing import Any


BASE_DIR = Path(__file__).resolve().parent
DEFAULT_DB_PATH = Path(
    os.environ.get(
        "XINGZAI_DB_PATH",
        str(BASE_DIR / "data" / "xingzai_schedule.db"),
    )
)


def get_db_path(db_path: str | Path | None = None) -> Path:
    path = Path(db_path) if db_path is not None else DEFAULT_DB_PATH
    path.parent.mkdir(parents=True, exist_ok=True)
    return path


def _now() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def _connect(db_path: str | Path | None = None) -> sqlite3.Connection:
    path = get_db_path(db_path)
    connection = sqlite3.connect(path, timeout=10)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA foreign_keys = ON")
    connection.execute("PRAGMA journal_mode = WAL")
    return connection


@contextmanager
def _db(db_path: str | Path | None = None):
    connection = _connect(db_path)
    try:
        with connection:
            yield connection
    finally:
        connection.close()


def init_db(db_path: str | Path | None = None) -> Path:
    path = get_db_path(db_path)
    with _db(path) as connection:
        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS archives (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                school_name TEXT NOT NULL DEFAULT '',
                term_name TEXT NOT NULL DEFAULT '',
                teacher_count INTEGER NOT NULL DEFAULT 0,
                class_count INTEGER NOT NULL DEFAULT 0,
                has_result INTEGER NOT NULL DEFAULT 0,
                schema_version INTEGER NOT NULL DEFAULT 2,
                data_json TEXT NOT NULL,
                result_json TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )
            """
        )
        connection.execute(
            "CREATE INDEX IF NOT EXISTS idx_archives_updated "
            "ON archives(updated_at DESC, id DESC)"
        )
    return path


def _row_summary(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": int(row["id"]),
        "name": row["name"],
        "schoolName": row["school_name"],
        "termName": row["term_name"],
        "teacherCount": int(row["teacher_count"]),
        "classCount": int(row["class_count"]),
        "hasResult": bool(row["has_result"]),
        "schemaVersion": int(row["schema_version"]),
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
    }


def list_archives(db_path: str | Path | None = None) -> list[dict[str, Any]]:
    init_db(db_path)
    with _db(db_path) as connection:
        rows = connection.execute(
            "SELECT * FROM archives ORDER BY updated_at DESC, id DESC"
        ).fetchall()
    return [_row_summary(row) for row in rows]


def save_archive(
    payload: dict[str, Any], db_path: str | Path | None = None
) -> dict[str, Any]:
    init_db(db_path)
    state = payload.get("state")
    if not isinstance(state, dict):
        raise ValueError("缺少要保存的排课数据。")
    result = payload.get("result")
    if result is not None and not isinstance(result, dict):
        raise ValueError("排课结果格式不正确。")

    meta = state.get("meta") if isinstance(state.get("meta"), dict) else {}
    school_name = str(meta.get("schoolName") or "").strip()
    term_name = str(meta.get("termName") or "").strip()
    archive_name = str(payload.get("name") or "").strip()[:100]
    if not archive_name:
        archive_name = " ".join(
            part for part in (school_name, term_name) if part
        ) or "未命名存档"

    class_count = sum(
        max(0, int(grade.get("classCount") or 0))
        for grade in (state.get("grades") or [])
        if isinstance(grade, dict)
    )
    teacher_count = len(
        [item for item in (state.get("teachers") or []) if isinstance(item, dict)]
    )
    has_result = int(bool(isinstance(result, dict) and result.get("success")))
    schema_version = int(state.get("version") or 2)
    data_json = json.dumps(state, ensure_ascii=False, separators=(",", ":"))
    result_json = (
        json.dumps(result, ensure_ascii=False, separators=(",", ":"))
        if result is not None
        else None
    )
    timestamp = _now()

    raw_id = payload.get("id")
    try:
        archive_id = int(raw_id) if raw_id not in (None, "") else None
    except (TypeError, ValueError):
        archive_id = None

    with _db(db_path) as connection:
        if archive_id is not None:
            existing = connection.execute(
                "SELECT id, created_at FROM archives WHERE id = ?", (archive_id,)
            ).fetchone()
            if existing is None:
                raise ValueError("要更新的存档不存在，可能已被删除。")
            connection.execute(
                """
                UPDATE archives
                SET name = ?, school_name = ?, term_name = ?,
                    teacher_count = ?, class_count = ?, has_result = ?,
                    schema_version = ?, data_json = ?, result_json = ?,
                    updated_at = ?
                WHERE id = ?
                """,
                (
                    archive_name,
                    school_name,
                    term_name,
                    teacher_count,
                    class_count,
                    has_result,
                    schema_version,
                    data_json,
                    result_json,
                    timestamp,
                    archive_id,
                ),
            )
        else:
            cursor = connection.execute(
                """
                INSERT INTO archives (
                    name, school_name, term_name, teacher_count, class_count,
                    has_result, schema_version, data_json, result_json,
                    created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    archive_name,
                    school_name,
                    term_name,
                    teacher_count,
                    class_count,
                    has_result,
                    schema_version,
                    data_json,
                    result_json,
                    timestamp,
                    timestamp,
                ),
            )
            archive_id = int(cursor.lastrowid)
        row = connection.execute(
            "SELECT * FROM archives WHERE id = ?", (archive_id,)
        ).fetchone()
    assert row is not None
    return _row_summary(row)


def load_archive(
    archive_id: int, db_path: str | Path | None = None
) -> dict[str, Any] | None:
    init_db(db_path)
    with _db(db_path) as connection:
        row = connection.execute(
            "SELECT * FROM archives WHERE id = ?", (int(archive_id),)
        ).fetchone()
    if row is None:
        return None
    summary = _row_summary(row)
    summary["state"] = json.loads(row["data_json"])
    summary["result"] = (
        json.loads(row["result_json"]) if row["result_json"] else None
    )
    return summary


def delete_archive(
    archive_id: int, db_path: str | Path | None = None
) -> bool:
    init_db(db_path)
    with _db(db_path) as connection:
        cursor = connection.execute(
            "DELETE FROM archives WHERE id = ?", (int(archive_id),)
        )
        return cursor.rowcount > 0


__all__ = [
    "DEFAULT_DB_PATH",
    "delete_archive",
    "get_db_path",
    "init_db",
    "list_archives",
    "load_archive",
    "save_archive",
]

