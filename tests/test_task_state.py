import threading
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from uuid import UUID

from api.privacy import sanitize_errors
from api.task_state import TaskAlreadyRunning, TaskNotFound, TaskStore


class TaskStoreTests(unittest.TestCase):
    def setUp(self):
        self.now = 100.0
        self.store = TaskStore(
            ttl_seconds=10,
            max_logs=3,
            max_message_chars=12,
            clock=lambda: self.now,
            wall_time=lambda: 1000 + self.now,
        )
        self.addCleanup(self.store.close)

    def create(self, account="alice"):
        return self.store.create(account, {"progress": 0}, {"courses": []})

    def test_account_reservation_is_atomic_and_ids_are_uuids(self):
        barrier = threading.Barrier(8)
        ids = []
        conflicts = []
        results_lock = threading.Lock()

        def reserve():
            barrier.wait(timeout=3)
            try:
                task_id = self.create()
                with results_lock:
                    ids.append(task_id)
            except TaskAlreadyRunning as exc:
                with results_lock:
                    conflicts.append(exc.task_id)

        threads = [threading.Thread(target=reserve) for _ in range(8)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=3)
            self.assertFalse(thread.is_alive())
        self.assertEqual(len(ids), 1)
        self.assertEqual(UUID(ids[0]).version, 4)
        self.assertEqual(conflicts, [ids[0]] * 7)
        self.assertNotEqual(self.create("bob"), ids[0])
        self.store.finish(ids[0], "partial")
        self.assertNotEqual(self.create(), ids[0])

    @patch("api.privacy._secrets", set())
    def test_logs_are_isolated_bounded_and_reads_do_not_consume(self):
        alice = self.create()
        bob = self.create("bob")
        for index in range(5):
            self.store.append_log(alice, f"alice-{index}", timestamp=index)
            self.store.append_log(bob, f"bob-{index}")
        result = self.store.read_logs(alice)
        self.assertEqual([item["seq"] for item in result["data"]], [3, 4, 5])
        self.assertEqual([item["message"] for item in result["data"]], ["alice-2", "alice-3", "alice-4"])
        self.assertEqual(result["data"][-1]["timestamp"], 4)
        self.assertEqual(result["next_cursor"], 5)
        self.assertTrue(result["truncated"])
        self.assertEqual(self.store.read_logs(alice), result)
        self.assertTrue(all(item["message"].startswith("bob-") for item in self.store.read_logs(bob)["data"]))

    def test_cursor_reports_gaps_and_only_new_records(self):
        task_id = self.create()
        for index in range(5):
            self.store.append_log(task_id, str(index))
        recovered = self.store.read_logs(task_id, after=2)
        self.assertFalse(recovered["truncated"])
        self.assertEqual([item["seq"] for item in recovered["data"]], [3, 4, 5])
        self.store.append_log(task_id, "new")
        result = self.store.read_logs(task_id, after=recovered["next_cursor"])
        self.assertEqual([item["message"] for item in result["data"]], ["new"])
        self.assertEqual(self.store.read_logs(task_id, after=6)["data"], [])
        self.assertEqual(self.store.read_logs(task_id, after=100)["next_cursor"], 100)
        for invalid in (-1, 1.1, True, "1", None):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                self.store.read_logs(task_id, after=invalid)

    def test_long_messages_are_truncated_and_blank_messages_are_ignored(self):
        task_id = self.create()
        self.store.append_log(task_id, " ")
        self.store.append_log(task_id, "x" * 100, level="error", timestamp=12.5)
        log = self.store.read_logs(task_id)["data"][0]
        self.assertEqual(len(log["message"]), 12)
        self.assertTrue(log["message"].endswith("…"))
        self.assertEqual(log["seq"], 1)
        self.assertEqual(log["level"], "error")
        self.assertEqual(log["timestamp"], 12.5)

    def test_snapshots_do_not_expose_mutable_store_state(self):
        details = {"courses": [{"chapters": []}]}
        task_id = self.store.create("alice", {"stats": {"count": 0}}, details)
        details["courses"].clear()
        snapshot = self.store.get_details(task_id)
        snapshot["courses"][0]["chapters"].append("outside mutation")
        self.assertEqual(self.store.get_details(task_id)["courses"], [{"chapters": []}])
        status = self.store.get_status(task_id)
        status["stats"]["count"] = 99
        self.assertEqual(self.store.get_status(task_id)["stats"]["count"], 0)

    def test_edit_serializes_concurrent_progress_updates(self):
        task_id = self.create()

        def update():
            for _ in range(100):
                with self.store.edit(task_id) as task:
                    task.status["progress"] += 1

        threads = [threading.Thread(target=update) for _ in range(6)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=3)
            self.assertFalse(thread.is_alive())
        self.assertEqual(self.store.get_status(task_id)["progress"], 600)

    @patch("api.privacy._secrets", set())
    def test_edit_can_narrow_error_scrubbing_to_the_changed_subtree(self):
        task_id = self.create()
        with self.store.edit(
            task_id, sanitize=lambda task: sanitize_errors(task.details["jobs"]),
        ) as task:
            task.details["jobs"] = {"j1": {"error": "13812345678"}}
            task.status["error"] = "13812345678"
        # 声明的子树在存储内的活状态已被擦洗（非出口快照补的）。
        self.assertEqual(self.store._tasks[task_id].details["jobs"]["j1"]["error"], "[redacted account]")
        # 窄域调用者对未声明子树自负其责：活状态不擦洗，出口快照仍兜底。
        self.assertEqual(self.store._tasks[task_id].status["error"], "13812345678")
        self.assertEqual(self.store.get_status(task_id)["error"], "[redacted account]")

    def test_terminal_ttl_removes_status_details_and_logs_together(self):
        task_id = self.create()
        other = self.create("bob")
        self.store.append_log(task_id, "before end")
        self.now += 100
        self.assertEqual(self.store.get_status(task_id)["status"], "running")
        self.store.finish(task_id, "error", error="failed")
        self.now += 9
        self.assertEqual(self.store.get_status(task_id)["error"], "failed")
        self.assertEqual(len(self.store.read_logs(task_id)["data"]), 1)
        self.store.finish(task_id, "completed")
        self.now += 1
        for read in (self.store.get_status, self.store.get_details, self.store.read_logs):
            with self.assertRaises(KeyError):
                read(task_id)
        self.assertIsNone(self.store.append_log(task_id, "late"))
        self.assertEqual(self.store.get_status(other)["status"], "running")

    def test_released_account_is_not_removed_when_old_record_expires(self):
        old = self.create()
        self.store.finish(old, "completed")
        current = self.create()
        self.now += 10
        self.assertEqual(self.store.cleanup(), 1)
        with self.assertRaises(TaskAlreadyRunning) as conflict:
            self.create()
        self.assertEqual(conflict.exception.task_id, current)

    def test_finish_freezes_log_tail_and_clears_active_jobs(self):
        task_id = self.create()
        with self.store.edit(task_id) as task:
            task.details["active_jobs"] = {"job": {"progress": 100}}
        self.store.append_log(task_id, "last log")
        self.store.finish(task_id, "completed")
        self.assertIsNone(self.store.append_log(task_id, "after finish"))
        self.assertEqual(self.store.read_logs(task_id)["next_cursor"], 1)
        self.assertEqual(self.store.get_details(task_id)["active_jobs"], {})

    def test_only_one_cleanup_thread_is_created_for_many_tasks(self):
        store = TaskStore(cleanup_interval=0.01)
        self.addCleanup(store.close)
        with patch("api.task_state.threading.Thread", wraps=threading.Thread) as threads:
            for index in range(12):
                task_id = store.create(str(index), {}, {})
                store.finish(task_id, "completed")
            self.assertEqual(threads.call_count, 1)
        store.close()
        self.assertFalse(store._cleaner.is_alive())

    def test_cleanup_thread_start_failure_does_not_reserve_account(self):
        store = TaskStore(cleanup_interval=0.01)
        self.addCleanup(store.close)
        with patch("api.task_state.threading.Thread.start", side_effect=RuntimeError("cannot start")):
            with self.assertRaises(RuntimeError):
                store.create("alice", {}, {})
        task_id = store.create("alice", {}, {})
        self.assertEqual(store.get_status(task_id)["status"], "running")

    def test_cancel_signals_a_running_task_and_keeps_it_running_until_finished(self):
        task_id = self.create()
        self.assertFalse(self.store.is_cancelled(task_id))
        self.assertEqual(self.store.request_cancel(task_id, "alice"), "stopping")
        self.assertTrue(self.store.is_cancelled(task_id))
        status = self.store.get_status(task_id)
        self.assertEqual(status["status"], "running")
        self.assertTrue(status["cancel_requested"])
        # The account stays reserved until the worker publishes the terminal state.
        with self.assertRaises(TaskAlreadyRunning):
            self.create()
        self.store.finish(task_id, "cancelled")
        self.assertEqual(self.store.get_status(task_id)["status"], "cancelled")
        self.assertNotEqual(self.create(), task_id)

    def test_cancel_rejects_another_account_and_reports_finished_tasks(self):
        task_id = self.create()
        with self.assertRaises(TaskNotFound):
            self.store.request_cancel(task_id, "bob")
        self.assertFalse(self.store.is_cancelled(task_id))
        with self.assertRaises(TaskNotFound):
            self.store.request_cancel("missing-task", "alice")
        self.store.finish(task_id, "completed")
        self.assertEqual(self.store.request_cancel(task_id, "alice"), "already_finished")
        self.assertEqual(self.store.get_status(task_id)["status"], "completed")

    def test_accepted_stop_wins_a_late_terminal_result(self):
        for outcome in ("completed", "partial", "error"):
            with self.subTest(outcome=outcome):
                task_id = self.create()
                self.store.request_cancel(task_id, "alice")
                self.store.finish(task_id, outcome, error="late execution error")
                status = self.store.get_status(task_id)
                self.assertEqual(status["status"], "cancelled")
                self.assertNotIn("error", status)

    def test_stop_during_failed_worker_launch_does_not_leave_account_interrupted(self):
        task_id = self.create()
        self.store.request_cancel(task_id, "alice")
        self.store.interrupt(task_id, "cannot start worker")
        self.assertEqual(self.store.get_status(task_id)["status"], "cancelled")
        self.assertNotEqual(self.create(), task_id)

    def test_restart_finishes_an_accepted_stop_instead_of_resuming_it(self):
        with tempfile.TemporaryDirectory() as directory:
            state_file = Path(directory) / "tasks.json"
            settings = {
                "course_list": ["offline-course"], "jobs": 1, "speed": 1,
                "retry_interval": 1, "notopen_action": "retry",
                "tiku_config": {}, "notification_config": {}, "ocr_config": {},
            }
            store = TaskStore(state_file=state_file, ttl_seconds=10, clock=lambda: self.now,
                              wall_time=lambda: self.now)
            self.addCleanup(store.close)
            task_id = store.create("alice", {}, {}, resume_config=settings)
            store.request_cancel(task_id, "alice")
            restarted = TaskStore(state_file=state_file, ttl_seconds=10, clock=lambda: self.now,
                                  wall_time=lambda: self.now)
            self.addCleanup(restarted.close)
            self.assertEqual(restarted.get_status(task_id)["status"], "cancelled")
            self.assertIsNone(restarted.get_resume_config(task_id, "alice"))
            self.assertNotEqual(restarted.create("alice", {}, {}), task_id)
            self.now += 11
            reloaded = TaskStore(state_file=state_file, ttl_seconds=10, clock=lambda: self.now,
                                 wall_time=lambda: self.now)
            self.addCleanup(reloaded.close)
            with self.assertRaises(TaskNotFound):
                reloaded.get_status(task_id)

    def test_missing_task_reads_as_cancelled_so_workers_stop(self):
        task_id = self.create()
        self.store.finish(task_id, "completed")
        self.now += 11
        self.assertTrue(self.store.is_cancelled(task_id))

    def test_cancelled_is_terminal_and_expires_like_other_end_states(self):
        task_id = self.create()
        with self.store.edit(task_id) as task:
            task.details["active_jobs"] = {"job": {"progress": 50}}
        self.store.finish(task_id, "cancelled")
        self.assertEqual(self.store.get_details(task_id)["active_jobs"], {})
        self.assertEqual(self.store.get_status(task_id)["end_time"], 1000 + self.now)
        self.now += 11
        with self.assertRaises(KeyError):
            self.store.get_status(task_id)

    def test_readonly_methods_bypass_edit_and_sanitize_outside_global_lock(self):
        task_id = self.create()
        self.store.append_log(task_id, "log line")
        with self.store.edit(task_id) as task:
            task.status["error"] = "13812345678"
            task.details["courses"] = [{"error": "13912345678"}]

        lock_held_during_sanitize = []

        def spy_sanitize(value):
            # Probe from another thread whether self._lock is held during sanitize_errors.
            acquired = []

            def probe():
                got = self.store._lock.acquire(blocking=False)
                acquired.append(got)
                if got:
                    self.store._lock.release()

            t = threading.Thread(target=probe)
            t.start()
            t.join(2)
            lock_held_during_sanitize.append(not acquired[0])
            return sanitize_errors(value)

        with patch.object(self.store, "edit", side_effect=AssertionError("read-only paths must not call edit()")), \
                patch("api.task_state.sanitize_errors", side_effect=spy_sanitize) as spy:
            logs = self.store.read_logs(task_id)
            self.assertEqual(len(logs["data"]), 1)
            self.assertEqual(spy.call_count, 0)

            status = self.store.get_status(task_id)
            details = self.store.get_details(task_id)

        self.assertEqual(status["error"], "[redacted account]")
        self.assertEqual(details["courses"][0]["error"], "[redacted account]")
        self.assertEqual(lock_held_during_sanitize, [False, False])

    def test_checkpoint_disk_write_runs_outside_global_lock_with_per_task_lock(self):
        with tempfile.TemporaryDirectory() as directory:
            state_file = Path(directory) / "tasks.json"
            settings = {
                "course_list": ["c1"], "jobs": 1, "speed": 1,
                "retry_interval": 1, "notopen_action": "retry",
                "tiku_config": {}, "notification_config": {},
            }
            store = TaskStore(state_file=state_file, clock=lambda: self.now, wall_time=lambda: self.now)
            self.addCleanup(store.close)
            task_id = store.create("alice", {"progress": 0}, {"courses": []}, resume_config=settings)
            store.append_log(task_id, "running")

            entered_disk = threading.Event()
            release_disk = threading.Event()
            orig_write = store._write_payload_to_disk

            def slow_disk_write(tid, payload):
                entered_disk.set()
                release_disk.wait(3)
                return orig_write(tid, payload)

            with patch.object(store, "_write_payload_to_disk", side_effect=slow_disk_write):
                writer = threading.Thread(target=store.checkpoint, args=(task_id,))
                writer.start()
                try:
                    self.assertTrue(entered_disk.wait(3))
                    # While disk fsync/replace is blocked, read_logs and get_status must NOT block on global lock.
                    logs = store.read_logs(task_id)
                    status = store.get_status(task_id)
                    self.assertEqual(len(logs["data"]), 1)
                    self.assertEqual(status["progress"], 0)
                finally:
                    release_disk.set()
                    writer.join(3)
            self.assertFalse(writer.is_alive())

    def test_resume_clears_stale_face_verify_state(self):
        settings = {
            "course_list": ["c1"], "jobs": 1, "speed": 1,
            "retry_interval": 1, "notopen_action": "retry",
            "tiku_config": {}, "notification_config": {},
        }
        task_id = self.store.create("alice", {"progress": 0}, {"courses": []}, resume_config=settings)
        # Simulate stale face-verification state left over before interruption.
        with self.store.edit(task_id) as task:
            task.face_event.set()
            task.face_action = "skip"
            task.active_face_verify_id = "stale-verify-id"
            task.status["status"] = "interrupted"

        resumed = self.store.resume(task_id, "alice", {"progress": 0}, {"courses": []})
        self.assertEqual(resumed, settings)

        task = self.store._tasks[task_id]
        self.assertFalse(task.face_event.is_set())
        self.assertIsNone(task.face_action)
        self.assertIsNone(task.active_face_verify_id)

        # Confirm a subsequent face-verify wait proceeds normally instead of inheriting 'skip'.
        result = self.store.wait_for_face_verify(
            task_id,
            {"course_id": "c1", "qr_base64": "ZmFrZQ=="},
            poll_interval=0.01,
            poller=lambda _s, _t: {"done": True},
        )
        self.assertEqual(result["status"], "verified")

    def test_completion_stats_and_manual_review_tasks_exposed_in_snapshots_and_persisted(self):
        with tempfile.TemporaryDirectory() as directory:
            state_file = Path(directory) / "tasks.json"
            settings = {
                "course_list": ["c1"], "jobs": 2, "speed": 1.0,
                "retry_interval": 1, "notopen_action": "retry",
                "tiku_config": {}, "notification_config": {},
                "parallel_media": True,
            }
            store = TaskStore(state_file=state_file, ttl_seconds=60, clock=lambda: self.now, wall_time=lambda: self.now)
            self.addCleanup(store.close)
            task_id = store.create("alice", {"progress": 0}, {"courses": []}, resume_config=settings)

            # Empty defaults present in status, details, and get_snapshot.
            self.assertEqual(store.get_status(task_id)["completion_stats"], [])
            self.assertEqual(store.get_details(task_id)["manual_review_tasks"], [])

            store.upsert_completion_stat(task_id, {
                "course_id": "c1", "clazz_id": "cls-1", "title": "高数",
                "done_chapters": 3, "total_chapters": 4, "percent": 75,
            })
            store.upsert_completion_stat(task_id, {
                "course_id": "c1", "clazz_id": "cls-1", "title": "高数",
                "done_chapters": 4, "total_chapters": 4, "percent": 100,
            })
            store.upsert_manual_review(task_id, {
                "course_id": "c1", "chapter_id": "ch1", "job_id": "j1", "type": "workid",
                "title": "随堂测验", "course_title": "高数",
                "reason": "HTTP 403 for 13812345678", "status": "pending_confirm",
            })
            store.upsert_manual_review(task_id, {
                "course_id": "c1", "chapter_id": "ch1", "job_id": "j2", "type": "workid",
                "title": "随堂测验", "course_title": "高数",
                "reason": "captcha", "status": "manual_required",
            })

            # 4-tuple resolution resolves ONLY j1, leaving same-title j2 untouched.
            self.assertTrue(store.resolve_manual_review(task_id, "c1", "ch1", "j1", "workid"))
            self.assertFalse(store.resolve_manual_review(task_id, "c1", "ch1", "j1", "workid"))

            snap = store.get_snapshot(task_id)
            self.assertEqual(snap["completion_stats"], [{
                "course_id": "c1", "clazz_id": "cls-1", "title": "高数",
                "done_chapters": 4, "total_chapters": 4, "percent": 100,
            }])
            self.assertEqual(len(snap["manual_review_tasks"]), 2)
            self.assertEqual(snap["manual_review_tasks"][0]["status"], "resolved")
            self.assertNotIn("13812345678", snap["manual_review_tasks"][0]["reason"])
            self.assertEqual(snap["manual_review_tasks"][1]["status"], "manual_required")
            self.assertEqual(
                [item["job_id"] for item in store.get_manual_review_tasks(task_id, include_resolved=False)],
                ["j2"],
            )

            # Mutating returned snapshot must not mutate store state.
            snap["completion_stats"][0]["percent"] = 0
            snap["manual_review_tasks"][1]["status"] = "resolved"
            self.assertEqual(store.get_status(task_id)["completion_stats"][0]["percent"], 100)
            self.assertEqual(store.get_details(task_id)["manual_review_tasks"][1]["status"], "manual_required")

            # Persist and reload across restart, including parallel_media resume_config.
            store.checkpoint(task_id)
            reloaded = TaskStore(state_file=state_file, ttl_seconds=60, clock=lambda: self.now, wall_time=lambda: self.now)
            self.addCleanup(reloaded.close)
            self.assertEqual(reloaded.get_status(task_id)["completion_stats"][0]["percent"], 100)
            self.assertEqual(reloaded.get_details(task_id)["manual_review_tasks"][1]["job_id"], "j2")
            self.assertTrue(reloaded.get_resume_config(task_id, "alice")["parallel_media"])

    def test_captcha_prompt_defaults_none_and_supports_refresh_and_submit(self):
        task_id = self.create()
        self.assertIsNone(self.store.get_captcha_prompt(task_id))
        self.assertIsNone(self.store.get_status(task_id)["captcha_prompt"])
        self.assertIsNone(self.store.get_details(task_id)["captcha_prompt"])
        self.assertIsNone(self.store.get_snapshot(task_id)["captcha_prompt"])

        with self.assertRaises(TaskNotFound):
            self.store.get_captcha_prompt("missing-task")

        result_box = []
        refreshed_calls = []

        def refresh_cb():
            refreshed_calls.append(1)
            return ("bmV3LWltZw==", "image/jpeg")

        def worker():
            result_box.append(
                self.store.request_captcha(
                    task_id,
                    image_base64="b2xkLWltZw==",
                    mime_type="image/png",
                    reason="OCR failed for 13812345678",
                    course_title="线性代数",
                    chapter_title="第 3 章",
                    attempt=1,
                    max_attempts=3,
                    timeout_seconds=120.0,
                    refresh_image_cb=refresh_cb,
                    wait_step=0.02,
                )
            )

        thread = threading.Thread(target=worker)
        thread.start()
        try:
            prompt = None
            for _ in range(100):
                prompt = self.store.get_captcha_prompt(task_id)
                if prompt is not None:
                    break
                threading.Event().wait(0.01)

            self.assertIsNotNone(prompt)
            self.assertEqual(prompt["image_data_url"], "data:image/png;base64,b2xkLWltZw==")
            self.assertEqual(prompt["mime_type"], "image/png")
            self.assertEqual(prompt["course_title"], "线性代数")
            self.assertEqual(prompt["chapter_title"], "第 3 章")
            self.assertEqual(prompt["status"], "waiting")
            self.assertNotIn("13812345678", prompt["reason"])
            self.assertEqual(self.store.get_status(task_id)["captcha_prompt"]["captcha_id"], prompt["captcha_id"])
            self.assertEqual(self.store.get_details(task_id)["captcha_prompt"]["captcha_id"], prompt["captcha_id"])
            self.assertEqual(self.store.get_snapshot(task_id)["captcha_prompt"]["captcha_id"], prompt["captcha_id"])

            # Validation errors: wrong owner, bad action, empty submit code, wrong captcha_id.
            with self.assertRaises(TaskNotFound):
                self.store.resolve_captcha(task_id, "bob", "skip")
            with self.assertRaises(TaskNotFound):
                self.store.resolve_captcha("unknown-task", "alice", "skip")
            with self.assertRaises(ValueError):
                self.store.resolve_captcha(task_id, "alice", "bogus")
            with self.assertRaises(ValueError):
                self.store.resolve_captcha(task_id, "alice", "submit", code="   ")
            with self.assertRaises(ValueError):
                self.store.resolve_captcha(task_id, "alice", "submit", code="1234", captcha_id="wrong-id")

            # Refresh updates image_data_url and mime_type in place while continuing to wait.
            refresh_res = self.store.resolve_captcha(
                task_id, "alice", "refresh", captcha_id=prompt["captcha_id"]
            )
            self.assertTrue(refresh_res["refreshed"])
            self.assertEqual(len(refreshed_calls), 1)
            self.assertEqual(
                refresh_res["captcha_prompt"]["image_data_url"],
                "data:image/jpeg;base64,bmV3LWltZw==",
            )
            self.assertEqual(self.store.get_captcha_prompt(task_id)["refresh_count"], 1)

            # Submit resumes worker with trimmed code.
            submit_res = self.store.resolve_captcha(
                task_id, "alice", "submit", code=" ab12 ", captcha_id=prompt["captcha_id"]
            )
            self.assertEqual(submit_res["action"], "submit")
            self.assertEqual(submit_res["captcha_id"], prompt["captcha_id"])
        finally:
            thread.join(timeout=3)

        self.assertFalse(thread.is_alive())
        self.assertEqual(result_box, [{"action": "submit", "code": "ab12", "captcha_id": prompt["captcha_id"]}])
        self.assertIsNone(self.store.get_captcha_prompt(task_id))
        self.assertIsNone(self.store.get_status(task_id)["captcha_prompt"])

    def test_captcha_prompt_skip_timeout_and_cancel_paths(self):
        # 1. Skip action
        task_skip = self.create("alice")
        skip_result = []
        t1 = threading.Thread(
            target=lambda: skip_result.append(
                self.store.request_captcha(task_skip, image_base64="aW1n", timeout_seconds=30.0, wait_step=0.02)
            )
        )
        t1.start()
        try:
            for _ in range(100):
                if self.store.get_captcha_prompt(task_skip) is not None:
                    break
                threading.Event().wait(0.01)
            self.store.resolve_captcha(task_skip, "alice", "skip")
        finally:
            t1.join(timeout=3)
        self.assertEqual(skip_result[0]["action"], "skip")
        self.assertIsNone(self.store.get_captcha_prompt(task_skip))

        # 2. Timeout path using controllable clock
        task_timeout = self.create("bob")
        timeout_result = []
        t2 = threading.Thread(
            target=lambda: timeout_result.append(
                self.store.request_captcha(task_timeout, image_base64="aW1n", timeout_seconds=5.0, wait_step=0.02)
            )
        )
        t2.start()
        try:
            for _ in range(100):
                if self.store.get_captcha_prompt(task_timeout) is not None:
                    break
                threading.Event().wait(0.01)
            self.now += 6.0
        finally:
            t2.join(timeout=3)
        self.assertEqual(timeout_result[0]["action"], "timeout")
        self.assertIsNone(self.store.get_captcha_prompt(task_timeout))

        # 3. Cancel via request_cancel wakes waiting worker immediately
        task_cancel = self.create("charlie")
        cancel_result = []
        t3 = threading.Thread(
            target=lambda: cancel_result.append(
                self.store.request_captcha(task_cancel, image_base64="aW1n", timeout_seconds=60.0, wait_step=0.02)
            )
        )
        t3.start()
        try:
            for _ in range(100):
                if self.store.get_captcha_prompt(task_cancel) is not None:
                    break
                threading.Event().wait(0.01)
            self.store.request_cancel(task_cancel, "charlie")
        finally:
            t3.join(timeout=3)
        self.assertEqual(cancel_result[0]["action"], "cancelled")
        self.assertIsNone(self.store.get_captcha_prompt(task_cancel))

        # Resolving when no captcha prompt is active raises ValueError
        with self.assertRaises(ValueError):
            self.store.resolve_captcha(task_skip, "alice", "skip")

    def test_resume_config_persists_and_normalizes_catchup_rounds(self):
        base_resume = {
            "course_list": ["101"],
            "jobs": 2,
            "speed": 1.0,
            "retry_interval": 1.0,
            "notopen_action": "retry",
            "tiku_config": {},
            "notification_config": {},
        }
        for idx, (raw, expected) in enumerate([(0, 0), (1, 1), (3, 1), ("0", 0), (None, 1)]):
            with self.subTest(raw=raw):
                account = f"u-{idx}"
                tid = self.store.create(
                    account,
                    {"progress": 0, "total": 1},
                    {"courses": [], "active_jobs": {}},
                    resume_config={**base_resume, "catchup_rounds": raw},
                )
                self.store.interrupt(tid, "interrupted")
                saved = self.store.get_resume_config(tid, account)
                self.assertEqual(saved["catchup_rounds"], expected)

        for invalid in (True, False, -1, "bad", 1.5):
            with self.subTest(invalid=invalid):
                with self.assertRaises(ValueError):
                    self.store.create(
                        f"bad-{invalid}",
                        {"progress": 0, "total": 1},
                        {"courses": [], "active_jobs": {}},
                        resume_config={**base_resume, "catchup_rounds": invalid},
                    )

    def test_live_preview_defaults_updates_pause_and_clear_semantics(self):
        task_id = self.create()
        expected_empty = {"video": None, "quiz": None}
        self.assertEqual(self.store.get_status(task_id)["live_preview"], expected_empty)
        self.assertEqual(self.store.get_details(task_id)["live_preview"], expected_empty)
        self.assertEqual(self.store.get_snapshot(task_id)["live_preview"], expected_empty)

        video = self.store.update_video_preview(
            task_id,
            video_id="obj-1",
            title="第一讲",
            stream_url="https://s1.ananas.chaoxing.com/video/1.mp4",
            mirrors=["https://s1.ananas.chaoxing.com/video/1.mp4", "https://s2.ananas.chaoxing.com/video/1.mp4"],
            position=12.5,
            duration=120.0,
            paused=False,
            updated_at=1001.0,
        )
        self.assertEqual(video["video_id"], "obj-1")
        self.assertEqual(video["mirrors"], ["https://s2.ananas.chaoxing.com/video/1.mp4"])
        self.assertFalse(video["paused"])

        quiz = self.store.update_quiz_preview(
            task_id,
            title="第一章测验",
            stage="filled",
            questions=[
                {"id": "q1", "stem": "题1", "type": "single", "answer": "A", "source": "ocs"},
                {"id": "q2", "stem": "题2", "type": "single", "answer": "B", "source": "ai_batch"},
                {"id": "q3", "stem": "题3", "type": "judgement", "answer": "true", "source": "cache"},
                {"id": "q4", "stem": "题4", "type": "completion", "answer": "x", "source": "manual"},
            ],
            updated_at=1002.0,
        )
        self.assertEqual(quiz["stage"], "filled")
        self.assertEqual([q["source"] for q in quiz["questions"]], ["tiku", "ai", "cache", "manual"])

        # Snapshot isolation
        snap = self.store.get_snapshot(task_id)
        snap["live_preview"]["video"]["title"] = "mutated"
        snap["live_preview"]["quiz"]["questions"][0]["answer"] = "Z"
        self.assertEqual(self.store.get_status(task_id)["live_preview"]["video"]["title"], "第一讲")
        self.assertEqual(self.store.get_details(task_id)["live_preview"]["quiz"]["questions"][0]["answer"], "A")

        # Invalid stage and invalid clear section raise ValueError
        with self.assertRaises(ValueError):
            self.store.update_quiz_preview(task_id, title="x", stage="unknown")
        with self.assertRaises(ValueError):
            self.store.clear_live_preview(task_id, section="audio")

        # Partial clear (quiz only) preserves video
        after_clear_quiz = self.store.clear_live_preview(task_id, section="quiz")
        self.assertIsNotNone(after_clear_quiz["video"])
        self.assertIsNone(after_clear_quiz["quiz"])

        # Requesting cancel marks active video paused
        self.store.request_cancel(task_id, "alice")
        self.assertTrue(self.store.get_status(task_id)["live_preview"]["video"]["paused"])

        # Finishing task clears live_preview completely
        self.store.finish(task_id, "cancelled")
        self.assertEqual(self.store.get_status(task_id)["live_preview"], expected_empty)
        self.assertEqual(self.store.get_details(task_id)["live_preview"], expected_empty)


if __name__ == "__main__":
    unittest.main()
