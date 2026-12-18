#!/usr/bin/env python3
"""Local web server for 星仔排课 (primary-school timetable scheduler)."""

from __future__ import annotations

import argparse
import base64
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import mimetypes
from pathlib import Path
import sys
import threading
import time
from typing import Any
from urllib.parse import parse_qs, quote, unquote, urlparse
import webbrowser

from excel_export import build_workbook_bytes
from scheduler import solve_timetable
from storage import (
    DEFAULT_DB_PATH,
    delete_archive,
    init_db,
    list_archives,
    load_archive,
    save_archive,
)
from teacher_excel import build_teacher_workbook_bytes, preview_teacher_import
from runtime import resource_dir
from version import APP_NAME, APP_VERSION
from xlsx_import import import_timetable_workbook


STATIC_DIR = resource_dir() / "static"
MAX_BODY_BYTES = 22 * 1024 * 1024


class TimetableHandler(BaseHTTPRequestHandler):
    server_version = f"XingzaiPaiKe/{APP_VERSION}"

    def log_message(self, format: str, *args: Any) -> None:
        # Keep the teacher-facing console calm and useful.
        if self.path.startswith("/api/"):
            sys.stdout.write(
                f"[{time.strftime('%H:%M:%S')}] {self.command} {self.path} -> {args[1]}\n"
            )

    def _send_bytes(
        self,
        data: bytes,
        *,
        status: int = HTTPStatus.OK,
        content_type: str = "application/octet-stream",
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "same-origin")
        if extra_headers:
            for key, value in extra_headers.items():
                self.send_header(key, value)
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _send_json(
        self, payload: dict[str, Any], status: int = HTTPStatus.OK
    ) -> None:
        data = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode(
            "utf-8"
        )
        self._send_bytes(
            data,
            status=status,
            content_type="application/json; charset=utf-8",
            extra_headers={"Cache-Control": "no-store"},
        )

    def _read_json(self) -> dict[str, Any] | None:
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if length <= 0 or length > MAX_BODY_BYTES:
            self._send_json(
                {"success": False, "errors": ["请求内容为空或文件过大。"]},
                status=HTTPStatus.BAD_REQUEST,
            )
            return None
        try:
            raw = self.rfile.read(length)
            payload = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self._send_json(
                {"success": False, "errors": ["无法读取提交的数据，请刷新后重试。"]},
                status=HTTPStatus.BAD_REQUEST,
            )
            return None
        if not isinstance(payload, dict):
            self._send_json(
                {"success": False, "errors": ["提交的数据格式不正确。"]},
                status=HTTPStatus.BAD_REQUEST,
            )
            return None
        return payload

    def do_GET(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        path = unquote(parsed.path)
        if path == "/api/health":
            self._send_json(
                {
                    "ok": True,
                    "name": APP_NAME,
                    "version": APP_VERSION,
                    "dbPath": str(DEFAULT_DB_PATH),
                }
            )
            return
        if path == "/api/archives":
            try:
                self._send_json(
                    {"success": True, "archives": list_archives()}
                )
            except Exception as exc:
                self._send_json(
                    {"success": False, "errors": [f"读取存档列表失败：{exc}"]},
                    status=HTTPStatus.INTERNAL_SERVER_ERROR,
                )
            return
        if path == "/api/archives/load":
            try:
                raw_id = (parse_qs(parsed.query).get("id") or [""])[0]
                archive = load_archive(int(raw_id))
            except (TypeError, ValueError):
                archive = None
            if archive is None:
                self._send_json(
                    {"success": False, "errors": ["没有找到这个存档。"]},
                    status=HTTPStatus.NOT_FOUND,
                )
            else:
                self._send_json({"success": True, "archive": archive})
            return
        if path == "/favicon.ico":
            self._send_bytes(b"", status=HTTPStatus.NO_CONTENT)
            return
        if path == "/":
            path = "/index.html"
        relative = path.lstrip("/")
        target = (STATIC_DIR / relative).resolve()
        try:
            target.relative_to(STATIC_DIR)
        except ValueError:
            self._send_bytes(b"Not found", status=HTTPStatus.NOT_FOUND)
            return
        if not target.is_file():
            self._send_bytes(b"Not found", status=HTTPStatus.NOT_FOUND)
            return
        mime, _encoding = mimetypes.guess_type(target.name)
        content_type = mime or "application/octet-stream"
        if target.suffix in {".html", ".css", ".js", ".svg", ".json"}:
            content_type += "; charset=utf-8"
        try:
            data = target.read_bytes()
        except OSError:
            self._send_bytes(b"Not found", status=HTTPStatus.NOT_FOUND)
            return
        self._send_bytes(
            data,
            content_type=content_type,
            extra_headers={"Cache-Control": "no-cache"},
        )

    def do_POST(self) -> None:  # noqa: N802
        path = urlparse(self.path).path
        payload = self._read_json()
        if payload is None:
            return

        if path == "/api/schedule":
            try:
                time_limit = float(payload.pop("timeLimit", 8.0))
            except (TypeError, ValueError):
                time_limit = 8.0
            seed_value = payload.get("seed")
            if seed_value is None or seed_value == "":
                payload.pop("seed", None)
                seed = None
            else:
                try:
                    seed = int(seed_value)
                except (TypeError, ValueError):
                    seed = None
                payload.pop("seed", None)
            try:
                result = solve_timetable(
                    payload, seed=seed, time_limit=time_limit
                )
            except Exception as exc:  # keep the UI usable on unexpected input
                result = {
                    "success": False,
                    "errors": [f"排课过程中遇到意外问题：{exc}"],
                    "stats": {"hardConflicts": None, "solveMs": 0},
                }
            self._send_json(result)
            return

        if path == "/api/import-timetable":
            try:
                encoded = str(payload.get("contentBase64") or "")
                file_bytes = base64.b64decode(encoded, validate=True)
            except (ValueError, TypeError):
                self._send_json(
                    {"success": False, "errors": ["课表文件内容编码不正确，请重新选择文件。"]},
                    status=HTTPStatus.BAD_REQUEST,
                )
                return
            filename = Path(str(payload.get("filename") or "课表.xlsx")).name
            result = import_timetable_workbook(file_bytes, filename)
            self._send_json(result)
            return

        if path == "/api/teachers/export":
            template_only = bool(payload.get("templateOnly"))
            try:
                workbook = build_teacher_workbook_bytes(
                    payload, template_only=template_only
                )
            except Exception as exc:
                self._send_json(
                    {"success": False, "errors": [f"生成教师任课表失败：{exc}"]},
                    status=HTTPStatus.BAD_REQUEST,
                )
                return
            meta = payload.get("meta") if isinstance(payload.get("meta"), dict) else {}
            school = str(meta.get("schoolName") or "学校").strip() or "学校"
            term = str(meta.get("termName") or "学期").strip() or "学期"
            suffix = "教师任课空白模板" if template_only else "教师任课表"
            safe_name = "".join(
                char if char not in '\\/:*?"<>|\r\n' else "_"
                for char in f"{school}_{term}_{suffix}.xlsx"
            )
            encoded = quote(safe_name)
            self._send_bytes(
                workbook,
                content_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                extra_headers={
                    "Content-Disposition": (
                        f"attachment; filename=teacher-assignments.xlsx; filename*=UTF-8''{encoded}"
                    ),
                    "Cache-Control": "no-store",
                },
            )
            return

        if path == "/api/teachers/import-preview":
            try:
                encoded = str(payload.get("contentBase64") or "")
                file_bytes = base64.b64decode(encoded, validate=True)
            except (ValueError, TypeError):
                self._send_json(
                    {"success": False, "errors": ["教师任课表文件编码不正确，请重新选择。"]},
                    status=HTTPStatus.BAD_REQUEST,
                )
                return
            state = payload.get("state")
            if not isinstance(state, dict):
                self._send_json(
                    {"success": False, "errors": ["缺少当前排课数据，无法校验导入文件。"]},
                    status=HTTPStatus.BAD_REQUEST,
                )
                return
            filename = Path(str(payload.get("filename") or "教师任课表.xlsx")).name
            preview = preview_teacher_import(file_bytes, filename, state)
            self._send_json(preview)
            return

        if path == "/api/archives/save":
            try:
                archive = save_archive(payload)
            except ValueError as exc:
                self._send_json(
                    {"success": False, "errors": [str(exc)]},
                    status=HTTPStatus.BAD_REQUEST,
                )
                return
            except Exception as exc:
                self._send_json(
                    {"success": False, "errors": [f"保存到本地数据库失败：{exc}"]},
                    status=HTTPStatus.INTERNAL_SERVER_ERROR,
                )
                return
            self._send_json({"success": True, "archive": archive})
            return

        if path == "/api/archives/delete":
            try:
                archive_id = int(payload.get("id"))
            except (TypeError, ValueError):
                self._send_json(
                    {"success": False, "errors": ["存档编号不正确。"]},
                    status=HTTPStatus.BAD_REQUEST,
                )
                return
            deleted = delete_archive(archive_id)
            self._send_json(
                {
                    "success": deleted,
                    "deleted": deleted,
                    **({} if deleted else {"errors": ["没有找到这个存档。"]}),
                },
                status=HTTPStatus.OK if deleted else HTTPStatus.NOT_FOUND,
            )
            return

        if path == "/api/export":
            wrapped = isinstance(payload.get("result"), dict)
            result_payload = payload["result"] if wrapped else payload
            scope = str(payload.get("scope") or "all") if wrapped else "all"
            target_id = (
                str(payload.get("targetId") or "") or None if wrapped else None
            )
            try:
                workbook = build_workbook_bytes(
                    result_payload,
                    scope=scope,
                    target_id=target_id,
                )
            except Exception as exc:
                self._send_json(
                    {"success": False, "errors": [f"生成 Excel 文件失败：{exc}"]},
                    status=HTTPStatus.BAD_REQUEST,
                )
                return
            school = str(result_payload.get("school") or "学校").strip() or "学校"
            term = str(result_payload.get("term") or "学期").strip() or "学期"
            if scope == "class":
                target_name = next(
                    (
                        str(item.get("name") or "")
                        for item in (result_payload.get("classes") or [])
                        if item.get("id") == target_id
                    ),
                    "班级",
                )
                suffix = f"{target_name}课表"
            elif scope == "teacher":
                target_name = next(
                    (
                        str(item.get("name") or "")
                        for item in (result_payload.get("teachers") or [])
                        if item.get("id") == target_id
                    ),
                    "教师",
                )
                suffix = f"{target_name}课表"
            elif scope == "school":
                suffix = "全校总课表"
            else:
                suffix = "总课表"
            safe_name = "".join(
                char if char not in '\\/:*?"<>|\r\n' else "_"
                for char in f"{school}_{term}_{suffix}.xlsx"
            )
            encoded = quote(safe_name)
            self._send_bytes(
                workbook,
                content_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                extra_headers={
                    "Content-Disposition": (
                        f"attachment; filename=timetable.xlsx; filename*=UTF-8''{encoded}"
                    ),
                    "Cache-Control": "no-store",
                },
            )
            return

        self._send_json(
            {"success": False, "errors": ["未找到这个接口。"]},
            status=HTTPStatus.NOT_FOUND,
        )


class TimetableServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def _find_server(host: str, port: int) -> TimetableServer:
    last_error: OSError | None = None
    candidates = [port] if port == 0 else list(range(port, port + 12))
    for candidate in candidates:
        try:
            return TimetableServer((host, candidate), TimetableHandler)
        except OSError as exc:
            last_error = exc
            if port == 0:
                break
    raise RuntimeError(f"无法启动本地服务：{last_error}")


def _configure_stdio() -> None:
    """Avoid UnicodeEncodeError on legacy/redirected Windows consoles."""
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            try:
                reconfigure(encoding="utf-8", errors="replace")
            except (AttributeError, OSError, ValueError):
                pass


def main() -> None:
    _configure_stdio()
    parser = argparse.ArgumentParser(description="星仔排课——小学排课软件")
    parser.add_argument("--host", default="127.0.0.1", help="监听地址")
    parser.add_argument("--port", type=int, default=8765, help="起始端口")
    parser.add_argument(
        "--no-browser", action="store_true", help="启动后不自动打开浏览器"
    )
    args = parser.parse_args()

    init_db()
    server = _find_server(args.host, args.port)
    actual_port = server.server_address[1]
    url = f"http://127.0.0.1:{actual_port}"
    print("")
    print(f"  {APP_NAME} v{APP_VERSION} · 小学智能排课软件")
    print(f"  已启动：{url}")
    print(f"  本地数据库：{DEFAULT_DB_PATH}")
    print("  使用期间请保持这个窗口打开；按 Ctrl+C 可退出。")
    print("")

    if not args.no_browser:
        threading.Timer(0.65, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever(poll_interval=0.25)
    except KeyboardInterrupt:
        print("\n正在关闭星仔排课……")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()

