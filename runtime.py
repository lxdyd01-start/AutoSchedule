"""Filesystem locations for source, PyInstaller and Debian package runs."""

from __future__ import annotations

import os
from pathlib import Path
import sys


def is_packaged() -> bool:
    """Return whether the application is running from an installable package."""
    return bool(getattr(sys, "frozen", False)) or (
        os.environ.get("AUTOSCHEDULE_PACKAGED") == "1"
    )


def resource_dir() -> Path:
    """Return the directory containing bundled static resources."""
    if getattr(sys, "frozen", False):
        bundle_dir = getattr(sys, "_MEIPASS", "")
        if bundle_dir:
            return Path(bundle_dir).resolve()
        return Path(sys.executable).resolve().parent
    return Path(__file__).resolve().parent


def user_data_dir() -> Path:
    """Return the per-user directory used by packaged builds."""
    configured = os.environ.get("XINGZAI_DATA_DIR", "").strip()
    if configured:
        return Path(configured).expanduser()

    if sys.platform.startswith("win"):
        local_app_data = os.environ.get("LOCALAPPDATA", "").strip()
        if local_app_data:
            return Path(local_app_data) / "AutoSchedule"
        app_data = os.environ.get("APPDATA", "").strip()
        if app_data:
            return Path(app_data) / "AutoSchedule"
        return Path.home() / "AppData" / "Local" / "AutoSchedule"

    xdg_data_home = os.environ.get("XDG_DATA_HOME", "").strip()
    if xdg_data_home:
        return Path(xdg_data_home).expanduser() / "autoschedule"
    return Path.home() / ".local" / "share" / "autoschedule"


def default_db_path() -> Path:
    """Return the database path for source or packaged execution."""
    configured = os.environ.get("XINGZAI_DB_PATH", "").strip()
    if configured:
        return Path(configured).expanduser()

    if is_packaged():
        return user_data_dir() / "xingzai_schedule.db"

    return Path(__file__).resolve().parent / "data" / "xingzai_schedule.db"
