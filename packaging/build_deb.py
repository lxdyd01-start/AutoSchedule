#!/usr/bin/env python3
"""Build an installable Debian package for AutoSchedule."""

from __future__ import annotations

import hashlib
from pathlib import Path
import shutil
import subprocess
import sys


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from version import APP_NAME, APP_VERSION  # noqa: E402


PACKAGE_NAME = "autoschedule"
DEB_VERSION = f"{APP_VERSION}-1"
ARCHITECTURE = "all"
MAINTAINER = "lxdyd <266407990+lxdyd01-start@users.noreply.github.com>"
HOMEPAGE = "https://github.com/lxdyd01-start/AutoSchedule"

APP_FILES = (
    "app.py",
    "excel_export.py",
    "runtime.py",
    "scheduler.py",
    "storage.py",
    "teacher_excel.py",
    "version.py",
    "xlsx_import.py",
)


def _write(path: Path, text: str, mode: int = 0o644) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    path.chmod(mode)


def _build_md5sums(staging: Path) -> None:
    checksums = []
    for file_path in sorted(staging.rglob("*")):
        if not file_path.is_file() or "DEBIAN" in file_path.parts:
            continue
        digest = hashlib.md5(file_path.read_bytes()).hexdigest()
        relative = file_path.relative_to(staging).as_posix()
        checksums.append(f"{digest}  {relative}")
    _write(staging / "DEBIAN" / "md5sums", "\n".join(checksums) + "\n")


def main() -> None:
    if shutil.which("dpkg-deb") is None:
        raise SystemExit("dpkg-deb is required to build the Debian package.")

    build_root = ROOT / "build" / "deb"
    staging = build_root / PACKAGE_NAME
    dist_dir = ROOT / "dist" / "linux"
    output = dist_dir / f"{PACKAGE_NAME}_{DEB_VERSION}_{ARCHITECTURE}.deb"

    if build_root.exists():
        shutil.rmtree(build_root)
    for directory in (
        staging / "DEBIAN",
        staging / "usr" / "bin",
        staging / "usr" / "share" / "autoschedule",
        staging / "usr" / "share" / "applications",
        staging / "usr" / "share" / "icons" / "hicolor" / "scalable" / "apps",
        staging / "usr" / "share" / "doc" / PACKAGE_NAME,
    ):
        directory.mkdir(parents=True, exist_ok=True)

    app_root = staging / "usr" / "share" / "autoschedule"
    for name in APP_FILES:
        target = app_root / name
        shutil.copy2(ROOT / name, target)
        target.chmod(0o644)
    shutil.copytree(ROOT / "static", app_root / "static")
    for item in app_root.rglob("*"):
        item.chmod(0o755 if item.is_dir() else 0o644)

    launcher_target = staging / "usr" / "bin" / PACKAGE_NAME
    shutil.copy2(ROOT / "packaging" / "linux" / "autoschedule-launcher", launcher_target)
    launcher_target.chmod(0o755)

    desktop_target = (
        staging / "usr" / "share" / "applications" / f"{PACKAGE_NAME}.desktop"
    )
    shutil.copy2(
        ROOT / "packaging" / "linux" / "autoschedule.desktop",
        desktop_target,
    )
    desktop_target.chmod(0o644)

    icon_target = (
        staging
        / "usr"
        / "share"
        / "icons"
        / "hicolor"
        / "scalable"
        / "apps"
        / f"{PACKAGE_NAME}.svg"
    )
    shutil.copy2(
        ROOT / "packaging" / "linux" / "autoschedule.svg",
        icon_target,
    )
    icon_target.chmod(0o644)

    doc_target = staging / "usr" / "share" / "doc" / PACKAGE_NAME / "README.md"
    shutil.copy2(ROOT / "README.md", doc_target)
    doc_target.chmod(0o644)

    staging.chmod(0o755)
    for item in staging.rglob("*"):
        if item.is_dir():
            item.chmod(0o755)

    installed_bytes = sum(
        item.stat().st_size for item in staging.rglob("*") if item.is_file()
    )
    installed_kib = max(1, installed_bytes // 1024)
    control = (
        f"Package: {PACKAGE_NAME}\n"
        f"Version: {DEB_VERSION}\n"
        "Section: education\n"
        "Priority: optional\n"
        f"Architecture: {ARCHITECTURE}\n"
        "Depends: python3 (>= 3.10), xdg-utils\n"
        f"Installed-Size: {installed_kib}\n"
        f"Maintainer: {MAINTAINER}\n"
        f"Homepage: {HOMEPAGE}\n"
        f"Description: {APP_NAME} - 小学智能排课软件\n"
        " 星仔排课是一款本地离线的小学智能排课软件，通过浏览器提供排课、\n"
        " 手动调课、课表查看、打印以及 Excel 导入导出功能。\n"
    )
    _write(staging / "DEBIAN" / "control", control)
    _build_md5sums(staging)

    dist_dir.mkdir(parents=True, exist_ok=True)
    if output.exists():
        output.unlink()
    subprocess.run(
        [
            "dpkg-deb",
            "--root-owner-group",
            "--build",
            str(staging),
            str(output),
        ],
        cwd=ROOT,
        check=True,
    )
    print(output)


if __name__ == "__main__":
    main()
