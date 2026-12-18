#!/usr/bin/env python3
"""Build the standalone Windows executable with PyInstaller."""

from __future__ import annotations

import importlib.util
import os
from pathlib import Path
import shutil
import subprocess
import sys


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from version import APP_NAME, APP_VERSION  # noqa: E402


def main() -> None:
    if sys.platform != "win32":
        raise SystemExit("The Windows executable must be built on Windows.")
    if importlib.util.find_spec("PyInstaller") is None:
        raise SystemExit("PyInstaller is not installed. Run: python -m pip install pyinstaller")

    dist_dir = ROOT / "dist" / "windows"
    work_dir = ROOT / "build" / "pyinstaller"
    if dist_dir.exists():
        shutil.rmtree(dist_dir)
    if work_dir.exists():
        shutil.rmtree(work_dir)
    dist_dir.mkdir(parents=True, exist_ok=True)
    work_dir.mkdir(parents=True, exist_ok=True)

    command = [
        sys.executable,
        "-m",
        "PyInstaller",
        "--noconfirm",
        "--clean",
        "--onefile",
        "--console",
        "--noupx",
        "--name",
        "AutoSchedule",
        "--distpath",
        str(dist_dir),
        "--workpath",
        str(work_dir / "work"),
        "--specpath",
        str(work_dir),
        "--add-data",
        f"{ROOT / 'static'}{os.pathsep}static",
        str(ROOT / "app.py"),
    ]
    subprocess.run(command, cwd=ROOT, check=True)

    executable = dist_dir / "AutoSchedule.exe"
    if not executable.is_file():
        raise SystemExit(f"Expected build output was not created: {executable}")

    print(f"{APP_NAME} v{APP_VERSION}")
    print(executable)


if __name__ == "__main__":
    main()
