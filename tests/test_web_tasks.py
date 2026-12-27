"""Regression tests for multi-class same-courseId isolation in StudyProgress and course tools (Task 2.4)."""

from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
import tempfile
import threading
import unittest
from unittest.mock import MagicMock, patch

from api import course_tool_tasks as tool_tasks
from api.task_state import TaskStore
from api.web_tasks import StudyProgress, initial_study_status


COURSE_A = {"courseId": "1001", "clazzId": "class-A", "cpi": "cpi-A", "title": "高数(1班)"}
COURSE_B = {"courseId": "1001", "clazzId": "class-B", "cpi": "cpi-B", "title": "高数(2班)"}


class MultiClassStudyProgressTests(unittest.TestCase):
    def setUp(self):
        self.store = TaskStore()
        self.addCleanup(self.store.close)
        self.task_id = self.store.create(
            "alice", initial_study_status(), {"courses": [], "active_jobs": {}},
        )
        self.progress = StudyProgress(self.store, self.task_id)

    def test_same_course_id_different_clazz_id_keep_separate_status_chapters_and_active_jobs(self):
        self.progress.set_courses([COURSE_A, COURSE_B])

        details = self.store.get_details(self.task_id)
        self.assertEqual(
            [(c["id"], c["clazz_id"], c["title"]) for c in details["courses"]],
            [("1001", "class-A", "高数(1班)"), ("1001", "class-B", "高数(2班)")],
        )

        # Add distinct chapters (including matching chapter ids) to both classes.
        point_a1 = {"id": "ch-1", "title": "第一章(1班)", "jobCount": 2, "has_finished": False}
        point_b1 = {"id": "ch-1", "title": "第一章(2班)", "jobCount": 1, "has_finished": False}
        point_b2 = {"id": "ch-2", "title": "第二章(2班)", "jobCount": 1, "has_finished": False}

        self.progress.begin_course(COURSE_A, 0)
        self.progress.add_chapters(COURSE_A, {"points": [point_a1]})
        self.progress.begin_course(COURSE_B, 1)
        self.progress.add_chapters(COURSE_B, {"points": [point_b1, point_b2]})

        # Concurrent video progress heartbeats for same courseId & jobid in different classes must not collide.
        barrier = threading.Barrier(2)

        def report(course, secs):
            barrier.wait(5)
            self.progress.video_progress(course, {"jobid": "job-1", "name": "视频1", "type": "video"}, secs, 100)

        t1 = threading.Thread(target=report, args=(COURSE_A, 30))
        t2 = threading.Thread(target=report, args=(COURSE_B, 70))
        t1.start()
        t2.start()
        t1.join(5)
        t2.join(5)

        active = self.store.get_details(self.task_id)["active_jobs"]
        self.assertIn("1001:class-A:job-1", active)
        self.assertIn("1001:class-B:job-1", active)
        self.assertEqual(active["1001:class-A:job-1"]["current_time"], 30)
        self.assertEqual(active["1001:class-B:job-1"]["current_time"], 70)

        # Fail COURSE_A while succeeding COURSE_B: statuses, chapters, and stats must remain completely isolated.
        self.progress.fail_course(COURSE_A, RuntimeError("class A failed"))

        res_ok = SimpleNamespace(name="SUCCESS")
        self.progress.chapter_start(COURSE_B, point_b1)
        self.progress.chapter_result(COURSE_B, point_b1, res_ok)
        self.progress.chapter_start(COURSE_B, point_b2)
        self.progress.chapter_result(COURSE_B, point_b2, res_ok)
        course_b_result = SimpleNamespace(
            tasks=[],
            failed=False,
            skipped=False,
            success=True,
            verification={"status": "confirmed"},
        )
        self.progress.finish_course(COURSE_B, course_b_result)

        final_details = self.store.get_details(self.task_id)
        by_clazz = {c["clazz_id"]: c for c in final_details["courses"]}
        self.assertEqual(by_clazz["class-A"]["status"], "error")
        self.assertEqual(by_clazz["class-A"]["error"], "class A failed")
        self.assertEqual(len(by_clazz["class-A"]["chapters"]), 1)
        self.assertEqual(by_clazz["class-A"]["chapters"][0]["status"], "error")

        self.assertEqual(by_clazz["class-B"]["status"], "completed")
        self.assertEqual(len(by_clazz["class-B"]["chapters"]), 2)
        self.assertTrue(all(ch["status"] == "completed" for ch in by_clazz["class-B"]["chapters"]))

        stats = self.store.get_status(self.task_id)["stats"]
        self.assertEqual(stats["total_courses"], 2)
        self.assertEqual(stats["completed_courses"], 1)
        self.assertEqual(stats["failed_courses"], 1)
        self.assertEqual(stats["total_chapters"], 3)
        self.assertEqual(stats["completed_chapters"], 2)
        self.assertEqual(stats["failed_chapters"], 1)
        self.assertEqual(stats["completed_tasks"], 2)
        self.assertEqual(stats["failed_tasks"], 2)


class MultiClassCourseToolEnrolledTests(unittest.TestCase):
    def test_course_tool_tasks_preserves_multi_class_enrolled_entries(self):
        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp)
            store = TaskStore(state_file=data_dir / "tasks.json")
            self.addCleanup(store.close)
            client = MagicMock()
            client.login.return_value = {"status": True}
            client.get_course_list.return_value = [COURSE_A, COURSE_B]
            service = MagicMock()
            visited_classes = []

            def add_visits(course, count, interval, on_progress=None):
                visited_classes.append((course["courseId"], course["clazzId"]))
                if course["clazzId"] == "class-A":
                    raise RuntimeError("class A error")
                return {"before": 1, "after": 2, "submitted": 1}

            service.add_visits.side_effect = add_visits

            @contextmanager
            def factory(u, p):
                try:
                    yield client
                finally:
                    client.close()

            config = {
                "username": "alice", "password": "secret", "use_cookies": False,
                "course_list": ["1001"], "task_type": "visits", "tool_options": {"count": 1, "interval": 1},
            }
            task_id = store.create(
                "alice", tool_tasks.initial_status(config), tool_tasks.initial_details(config, []),
            )
            with patch("api.course_tool_tasks.create_service", return_value=service):
                tool_tasks.run_tool_task(task_id, store, config, data_dir, factory)

            self.assertEqual(visited_classes, [("1001", "class-A"), ("1001", "class-B")])
            courses = store.get_details(task_id)["courses"]
            self.assertEqual(
                [(c["id"], c["clazz_id"], c["status"]) for c in courses],
                [("1001", "class-A", "error"), ("1001", "class-B", "completed")],
            )

    def test_select_enrolled_courses_supports_explicit_tuple_and_legacy_course_id(self):
        by_key, by_id = tool_tasks._index_enrolled_courses([COURSE_A, COURSE_B])
        only_b = tool_tasks._select_enrolled_courses(by_key, by_id, [("1001", "class-B")])
        self.assertEqual([(c["courseId"], c["clazzId"]) for c in only_b], [("1001", "class-B")])

        both = tool_tasks._select_enrolled_courses(by_key, by_id, ["1001"])
        self.assertEqual([(c["courseId"], c["clazzId"]) for c in both], [("1001", "class-A"), ("1001", "class-B")])

        resolved_url = tool_tasks._course_from_homework_url(
            {"courseId": "1001", "clazzId": "class-B", "cpi": ""}, by_key,
        )
        self.assertEqual(resolved_url["title"], "高数(2班)")
        self.assertEqual(resolved_url["cpi"], "cpi-B")


if __name__ == "__main__":
    unittest.main()
