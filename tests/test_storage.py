from __future__ import annotations

from pathlib import Path
import tempfile
import unittest

from storage import delete_archive, list_archives, load_archive, save_archive


class StorageTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.db_path = Path(self.temp.name) / "archives.db"
        self.state = {
            "version": 2,
            "meta": {
                "schoolName": "测试小学",
                "termName": "2026～2027学年第1学期",
                "days": ["周一", "周二", "周三", "周四", "周五"],
                "periodsPerDay": 7,
                "afternoonStart": 5,
            },
            "grades": [{"id": "g1", "name": "一年级", "classCount": 2}],
            "subjects": [{"id": "s1", "name": "语文", "color": "#cf5b43"}],
            "hours": {"g1": {"s1": 5}},
            "constraints": {},
            "teachers": [{"id": "t1", "name": "张老师", "assignments": []}],
            "rooms": [],
            "rules": {},
            "slotRules": [],
        }
        self.result = {"success": True, "stats": {"lessons": 10}}

    def tearDown(self):
        self.temp.cleanup()

    def test_create_update_load_list_and_delete_archive(self):
        created = save_archive(
            {
                "name": "上学期方案",
                "state": self.state,
                "result": self.result,
            },
            self.db_path,
        )
        self.assertEqual(created["name"], "上学期方案")
        self.assertEqual(created["schoolName"], "测试小学")
        self.assertEqual(created["classCount"], 2)
        self.assertEqual(created["teacherCount"], 1)
        self.assertTrue(created["hasResult"])

        loaded = load_archive(created["id"], self.db_path)
        self.assertIsNotNone(loaded)
        self.assertEqual(loaded["state"]["meta"]["schoolName"], "测试小学")
        self.assertEqual(loaded["result"], self.result)

        updated_state = {**self.state, "grades": [{"id": "g1", "name": "一年级", "classCount": 3}]}
        updated = save_archive(
            {
                "id": created["id"],
                "name": "修改后的方案",
                "state": updated_state,
                "result": None,
            },
            self.db_path,
        )
        self.assertEqual(updated["id"], created["id"])
        self.assertEqual(updated["name"], "修改后的方案")
        self.assertEqual(updated["classCount"], 3)
        self.assertFalse(updated["hasResult"])

        second = save_archive(
            {"name": "", "state": self.state, "result": None},
            self.db_path,
        )
        self.assertEqual(second["name"], "测试小学 2026～2027学年第1学期")
        listed = list_archives(self.db_path)
        self.assertEqual({item["id"] for item in listed}, {created["id"], second["id"]})

        self.assertTrue(delete_archive(created["id"], self.db_path))
        self.assertIsNone(load_archive(created["id"], self.db_path))
        self.assertFalse(delete_archive(created["id"], self.db_path))

    def test_rejects_invalid_payload_and_missing_update(self):
        with self.assertRaisesRegex(ValueError, "缺少要保存"):
            save_archive({}, self.db_path)
        with self.assertRaisesRegex(ValueError, "不存在"):
            save_archive(
                {"id": 999, "name": "不存在", "state": self.state},
                self.db_path,
            )


if __name__ == "__main__":
    unittest.main()

