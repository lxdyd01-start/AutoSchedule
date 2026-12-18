from __future__ import annotations

import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

import runtime


class RuntimePathTests(unittest.TestCase):
    def test_source_db_path_is_relative_to_project(self):
        with (
            patch.dict(os.environ, {"XINGZAI_DB_PATH": "", "XINGZAI_DATA_DIR": ""}),
            patch.object(runtime.sys, "frozen", False, create=True),
        ):
            self.assertEqual(
                runtime.default_db_path(),
                Path(runtime.__file__).resolve().parent
                / "data"
                / "xingzai_schedule.db",
            )

    def test_explicit_db_path_override(self):
        with tempfile.TemporaryDirectory() as temp:
            expected = Path(temp) / "custom.db"
            with patch.dict(os.environ, {"XINGZAI_DB_PATH": str(expected)}):
                self.assertEqual(runtime.default_db_path(), expected)

    def test_packaged_db_path_uses_user_data_directory(self):
        with tempfile.TemporaryDirectory() as temp:
            env = {
                "XINGZAI_DB_PATH": "",
                "AUTOSCHEDULE_PACKAGED": "1",
                "XINGZAI_DATA_DIR": temp,
            }
            with patch.dict(os.environ, env):
                self.assertEqual(
                    runtime.default_db_path(),
                    Path(temp) / "xingzai_schedule.db",
                )

    def test_packaged_linux_uses_xdg_data_home(self):
        if sys.platform.startswith("win"):
            self.skipTest("Linux-specific path")
        with tempfile.TemporaryDirectory() as temp:
            env = {
                "XINGZAI_DB_PATH": "",
                "XINGZAI_DATA_DIR": "",
                "AUTOSCHEDULE_PACKAGED": "1",
                "XDG_DATA_HOME": temp,
            }
            with (
                patch.dict(os.environ, env),
                patch.object(runtime.sys, "platform", "linux"),
            ):
                self.assertEqual(
                    runtime.default_db_path(),
                    Path(temp) / "autoschedule" / "xingzai_schedule.db",
                )

    def test_packaged_windows_uses_local_app_data(self):
        if not sys.platform.startswith("win"):
            self.skipTest("Windows-specific path")
        with tempfile.TemporaryDirectory() as temp:
            env = {
                "XINGZAI_DB_PATH": "",
                "XINGZAI_DATA_DIR": "",
                "AUTOSCHEDULE_PACKAGED": "1",
                "LOCALAPPDATA": temp,
            }
            with (
                patch.dict(os.environ, env),
                patch.object(runtime.sys, "platform", "win32"),
            ):
                self.assertEqual(
                    runtime.default_db_path(),
                    Path(temp) / "AutoSchedule" / "xingzai_schedule.db",
                )

    def test_pyinstaller_resource_dir(self):
        with tempfile.TemporaryDirectory() as temp:
            with (
                patch.object(runtime.sys, "frozen", True, create=True),
                patch.object(runtime.sys, "_MEIPASS", temp, create=True),
            ):
                self.assertEqual(runtime.resource_dir(), Path(temp).resolve())


if __name__ == "__main__":
    unittest.main()
