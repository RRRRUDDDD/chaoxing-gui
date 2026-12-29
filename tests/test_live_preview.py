import threading
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from api import study_runner, web_tasks
from api.base import Account, Chaoxing, StudyResult
from api.task_state import TaskNotFound, TaskStore


class _FakeResponse:
    def __init__(self, status_code=200, json_data=None, text="", url="https://mooc1.chaoxing.com/"):
        self.status_code = status_code
        self._json_data = json_data
        self.text = text
        self.url = url
        self.headers = {}

    def json(self):
        if self._json_data is None:
            raise ValueError("not json")
        return self._json_data

    def close(self):
        return None


class _FakeBatchTiku:
    DISABLE = False
    SUPPORTS_BATCH_QUERY = True
    COVER_RATE = 0.5
    SUBMIT_MODE = "auto"
    true_list = ["正确", "对", "true", "√"]
    false_list = ["错误", "错", "false", "×"]

    def __init__(self, answers, meta, *, submit_mode="auto"):
        self._answers = answers
        self._meta = meta
        self.SUBMIT_MODE = submit_mode
        self.last_batch_meta = []

    def get_submit_mode(self):
        return self.SUBMIT_MODE

    def get_submit_params(self):
        return "1" if self.SUBMIT_MODE == "save" else ""

    def query_batch(self, questions, **kwargs):
        self.last_batch_meta = list(self._meta)
        return list(self._answers)

    def close(self):
        return True


def _sample_work_questions():
    return {
        "title": "第一章测验",
        "workId": "work-101",
        "pyFlag": "",
        "questions": [
            {
                "id": "q1",
                "title": "1+1等于几？",
                "type": "single",
                "options": "A. 1\nB. 2\nC. 3",
                "answerField": {"answerq1": "", "answertypeq1": "0"},
            },
            {
                "id": "q2",
                "title": "Python 是解释型语言？",
                "type": "judgement",
                "options": "正确\n错误",
                "answerField": {"answerq2": "", "answertypeq2": "3"},
            },
            {
                "id": "q3",
                "title": "HTTP 200 表示什么？",
                "type": "single",
                "options": "A. 成功\nB. 未找到",
                "answerField": {"answerq3": "", "answertypeq3": "0"},
            },
            {
                "id": "q4",
                "title": "请填写关键字",
                "type": "completion",
                "options": "",
                "answerField": {"answerq4": "", "answertypeq4": "2"},
            },
        ],
    }


class LivePreviewTaskStoreTests(unittest.TestCase):
    def setUp(self):
        self.now = 500.0
        self.store = TaskStore(
            ttl_seconds=60,
            clock=lambda: self.now,
            wall_time=lambda: 1000.0 + self.now,
        )
        self.addCleanup(self.store.close)
        self.task_id = self.store.create("alice", {"progress": 0}, {"courses": []})

    def test_video_and_quiz_preview_all_stages_and_sources_in_snapshots(self):
        # Video update
        updated_video = self.store.update_video_preview(
            self.task_id,
            video_id="vid-9",
            title="第 2 章 导数",
            stream_url="https://s1.ananas.chaoxing.com/v.mp4",
            mirrors=["https://s2.ananas.chaoxing.com/v.mp4", "https://s2.ananas.chaoxing.com/v.mp4"],
            position=42.5,
            duration=300.0,
            paused=False,
        )
        self.assertEqual(updated_video["position"], 42.5)
        self.assertEqual(updated_video["duration"], 300.0)
        self.assertEqual(updated_video["mirrors"], ["https://s2.ananas.chaoxing.com/v.mp4"])
        self.assertEqual(updated_video["updated_at"], 1500.0)

        # All 5 stage values across the 4-stage lifecycle
        for stage in ("questions", "filled", "saved", "submitted", "failed"):
            with self.subTest(stage=stage):
                res = self.store.update_quiz_preview(
                    self.task_id,
                    title="随堂测验",
                    stage=stage,
                    questions=[
                        {"id": 1, "stem": "S1", "type": "single", "answer": "A", "source": "tiku"},
                        {"id": 2, "stem": "S2", "type": "single", "answer": "B", "source": "ai"},
                        {"id": 3, "stem": "S3", "type": "judgement", "answer": "true", "source": "cache"},
                        {"id": 4, "stem": "S4", "type": "completion", "answer": "42", "source": "manual"},
                    ],
                )
                self.assertEqual(res["stage"], stage)
                self.assertEqual([q["source"] for q in res["questions"]], ["tiku", "ai", "cache", "manual"])
                self.assertEqual([q["id"] for q in res["questions"]], ["1", "2", "3", "4"])

                status = self.store.get_status(self.task_id)
                details = self.store.get_details(self.task_id)
                snap = self.store.get_snapshot(self.task_id)
                self.assertEqual(status["live_preview"]["quiz"]["stage"], stage)
                self.assertEqual(details["live_preview"]["quiz"]["stage"], stage)
                self.assertEqual(snap["live_preview"]["quiz"]["stage"], stage)
                self.assertEqual(snap["live_preview"]["video"]["video_id"], "vid-9")

    def test_clear_live_preview_and_missing_task_errors(self):
        self.store.update_video_preview(self.task_id, video_id="v1", title="V1")
        self.store.update_quiz_preview(self.task_id, title="Q1", stage="questions", questions=[])

        after_video = self.store.clear_live_preview(self.task_id, section="video")
        self.assertIsNone(after_video["video"])
        self.assertIsNotNone(after_video["quiz"])

        after_all = self.store.clear_live_preview(self.task_id)
        self.assertEqual(after_all, {"video": None, "quiz": None})

        with self.assertRaises(TaskNotFound):
            self.store.update_video_preview("missing", video_id="v", title="t")
        with self.assertRaises(TaskNotFound):
            self.store.update_quiz_preview("missing", title="t", stage="questions")
        with self.assertRaises(TaskNotFound):
            self.store.clear_live_preview("missing")

    def test_thread_safe_concurrent_preview_updates(self):
        errors = []

        def writer(idx):
            try:
                for step in range(40):
                    self.store.update_video_preview(
                        self.task_id,
                        video_id=f"v-{idx}",
                        title=f"Video {idx}",
                        position=float(step),
                        duration=100.0,
                    )
                    self.store.update_quiz_preview(
                        self.task_id,
                        title=f"Quiz {idx}",
                        stage="filled",
                        questions=[{"id": str(step), "stem": "stem", "type": "single", "answer": "A", "source": "ai"}],
                    )
            except Exception as exc:
                errors.append(exc)

        threads = [threading.Thread(target=writer, args=(i,)) for i in range(4)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=5)
            self.assertFalse(t.is_alive())
        self.assertEqual(errors, [])
        snap = self.store.get_snapshot(self.task_id)
        self.assertIsNotNone(snap["live_preview"]["video"])
        self.assertIsNotNone(snap["live_preview"]["quiz"])


class LivePreviewChaoxingEmitterTests(unittest.TestCase):
    def _make_chaoxing(self, *, tiku=None, **kwargs):
        cx = Chaoxing(account=Account("13800001111", "secret123"), tiku=tiku, **kwargs)
        self.addCleanup(cx.close)
        cx.rate_limiter = SimpleNamespace(limit_rate=lambda *a, **kw: None)
        cx.video_log_limiter = SimpleNamespace(limit_rate=lambda *a, **kw: None)
        return cx

    def test_study_video_emits_start_heartbeat_refresh_and_completion_paused(self):
        video_events = []
        generic_events = []
        cx = self._make_chaoxing(
            on_video_preview=lambda payload: video_events.append(payload),
            preview_callback=lambda kind, payload: generic_events.append((kind, payload)),
        )

        course = {"courseId": "c1", "clazzId": "cl1", "cpi": "cpi1", "title": "高数"}
        job = {"jobid": "j-video-1", "objectid": "obj-video-1", "name": "1.1 极限定义", "playTime": 0}
        job_info = {"reportTimeInterval": 60}

        status_payload = {
            "status": "success",
            "dtoken": "dtok-1",
            "duration": 100,
            "http": "https://s1.ananas.chaoxing.com/video/main.mp4",
            "httphd": "https://s1.ananas.chaoxing.com/video/hd.mp4",
            "mirrors": ["https://s2.ananas.chaoxing.com/video/main.mp4"],
        }
        refreshed_payload = {
            "status": "success",
            "dtoken": "dtok-2",
            "duration": 100,
            "http": "https://s3.ananas.chaoxing.com/video/refreshed.mp4",
            "mirrors": ["https://s4.ananas.chaoxing.com/video/refreshed.mp4"],
        }

        log_calls = {"count": 0}

        def fake_log(*args, **kwargs):
            log_calls["count"] += 1
            if log_calls["count"] == 1:
                return False, 403
            if log_calls["count"] == 2:
                return False, 200
            return True, 200

        fake_time = [1000.0]

        def fake_clock():
            fake_time[0] += 5.0
            return fake_time[0]

        with patch.object(cx, "_refresh_video_status", return_value=status_payload), \
                patch.object(cx, "_recover_after_forbidden", return_value=refreshed_payload), \
                patch.object(cx, "video_progress_log", side_effect=fake_log), \
                patch("api.base._wait_for_cancel", return_value=False), \
                patch("api.base.gc.THRESHOLD", 1), \
                patch("api.base.time.time", side_effect=fake_clock):
            result = cx.study_video(course, job, job_info, _speed=2.0)

        self.assertEqual(result, StudyResult.SUCCESS)
        self.assertGreaterEqual(len(video_events), 4)
        self.assertEqual(len(generic_events), len(video_events))
        self.assertTrue(all(kind == "video" for kind, _ in generic_events))

        # 1. Start event has primary stream_url and mirrors
        first = video_events[0]
        self.assertEqual(first["video_id"], "obj-video-1")
        self.assertEqual(first["title"], "1.1 极限定义")
        self.assertEqual(first["stream_url"], "https://s1.ananas.chaoxing.com/video/main.mp4")
        self.assertEqual(
            first["mirrors"],
            [
                "https://s1.ananas.chaoxing.com/video/hd.mp4",
                "https://s2.ananas.chaoxing.com/video/main.mp4",
            ],
        )
        self.assertEqual(first["position"], 0.0)
        self.assertEqual(first["duration"], 100.0)
        self.assertFalse(first["paused"])

        # 2. 403 refresh emitted updated stream_url
        self.assertTrue(
            any(ev["stream_url"] == "https://s3.ananas.chaoxing.com/video/refreshed.mp4" for ev in video_events)
        )

        # 3. Heartbeat advanced position while unpaused
        self.assertTrue(any(ev["position"] > 0.0 and not ev["paused"] for ev in video_events))

        # 4. Completion event marks paused=True at full duration
        last = video_events[-1]
        self.assertTrue(last["paused"])
        self.assertEqual(last["position"], 100.0)
        self.assertEqual(last["duration"], 100.0)

    def test_study_video_marks_paused_when_cancelled(self):
        video_events = []
        cx = self._make_chaoxing(on_video_preview=lambda payload: video_events.append(payload))
        course = {"courseId": "c1", "clazzId": "cl1", "cpi": "cpi1", "title": "高数"}
        job = {"jobid": "j-v2", "objectid": "obj-v2", "name": "1.2 连续", "playTime": 20000}
        status_payload = {
            "status": "success",
            "dtoken": "dtok",
            "duration": 120,
            "http": "https://s1.ananas.chaoxing.com/video/v2.mp4",
        }

        with patch.object(cx, "_refresh_video_status", return_value=status_payload), \
                patch.object(cx, "video_progress_log", return_value=(False, 200)), \
                patch("api.base._wait_for_cancel", return_value=True):
            result = cx.study_video(course, job, {}, _speed=1.0)

        self.assertEqual(result, StudyResult.SKIPPED)
        self.assertGreaterEqual(len(video_events), 2)
        self.assertFalse(video_events[0]["paused"])
        self.assertTrue(video_events[-1]["paused"])

    def test_study_work_emits_questions_filled_and_submitted_with_source_badges(self):
        quiz_events = []
        tiku = _FakeBatchTiku(
            answers=["B", "true", "A", None],
            meta=[
                {"source": "ocs", "modelName": "OCS"},
                {"source": "ai_batch", "modelName": "GPT"},
                {"source": "cache", "modelName": "本地缓存"},
                {"source": "none", "modelName": ""},
            ],
            submit_mode="review",
        )

        def review_handler(payload):
            return {
                "action": "submit",
                "editedAnswers": {"q4": "return"},
                "saveCorrections": False,
            }

        cx = self._make_chaoxing(
            tiku=tiku,
            on_quiz_preview=lambda payload: quiz_events.append(payload),
            quiz_review_handler=review_handler,
        )
        course = {"courseId": "c1", "clazzId": "cl1", "cpi": "cpi1", "title": "Python"}
        job = {"jobid": "work-101", "enc": "enc1", "title": "第一章测验"}
        job_info = {"knowledgeid": "k1", "ktoken": "kt1", "cpi": "cpi1", "chapter_title": "第一章"}
        questions = _sample_work_questions()

        fake_reader = MagicMock()
        fake_reader.check.return_value = {"result_status": "confirmed", "score": 100.0, "passed": True}

        with patch.object(cx, "_fetch_work_page", return_value=(_FakeResponse(text="<html></html>"), questions)), \
                patch.object(cx, "_post_work_form", return_value=(True, None)), \
                patch("api.base.WorkResultReader", return_value=fake_reader):
            result = cx.study_work(course, job, job_info)

        self.assertEqual(result, StudyResult.SUCCESS)
        stages = [ev["stage"] for ev in quiz_events]
        # questions -> filled -> filled (after manual review edit) -> submitted
        self.assertEqual(stages, ["questions", "filled", "filled", "submitted"])
        self.assertEqual(quiz_events[0]["questions"][0]["answer"], "")
        self.assertEqual(
            [q["source"] for q in quiz_events[1]["questions"]],
            ["tiku", "ai", "cache", "manual"],
        )
        final_event = quiz_events[-1]
        self.assertEqual(final_event["stage"], "submitted")
        self.assertEqual(final_event["questions"][3]["answer"], "return")
        self.assertEqual(final_event["questions"][3]["source"], "manual")

    def test_study_work_emits_saved_and_failed_stages(self):
        # 1. Save mode -> questions -> filled -> saved
        saved_events = []
        tiku_save = _FakeBatchTiku(
            answers=["B", "true", "A", "val"],
            meta=[
                {"source": "tiku"},
                {"source": "ai"},
                {"source": "cache"},
                {"source": "local"},
            ],
            submit_mode="save",
        )
        cx_save = self._make_chaoxing(tiku=tiku_save, on_quiz_preview=lambda p: saved_events.append(p))
        course = {"courseId": "c1", "clazzId": "cl1", "cpi": "cpi1", "title": "Python"}
        job = {"jobid": "work-102", "enc": "enc1", "title": "第二章测验"}
        job_info = {"knowledgeid": "k2", "ktoken": "kt2", "cpi": "cpi1"}

        with patch.object(cx_save, "_fetch_work_page", return_value=(_FakeResponse(text="<html></html>"), _sample_work_questions())), \
                patch.object(cx_save, "_post_work_form", return_value=(True, None)):
            res_save = cx_save.study_work(course, job, job_info)
        self.assertEqual(res_save, StudyResult.SKIPPED)
        self.assertEqual([ev["stage"] for ev in saved_events], ["questions", "filled", "saved"])

        # 2. Failed post -> questions -> filled -> failed
        failed_events = []
        tiku_fail = _FakeBatchTiku(
            answers=["B", "true", "A", "val"],
            meta=[{"source": "tiku"}] * 4,
            submit_mode="auto",
        )
        cx_fail = self._make_chaoxing(tiku=tiku_fail, on_quiz_preview=lambda p: failed_events.append(p))
        fake_reader = MagicMock()
        with patch.object(cx_fail, "_fetch_work_page", return_value=(_FakeResponse(text="<html></html>"), _sample_work_questions())), \
                patch.object(cx_fail, "_post_work_form", return_value=(False, StudyResult.ERROR)), \
                patch("api.base.WorkResultReader", return_value=fake_reader):
            res_fail = cx_fail.study_work(course, job, job_info)
        self.assertEqual(res_fail, StudyResult.ERROR)
        self.assertEqual([ev["stage"] for ev in failed_events], ["questions", "filled", "failed"])


class LivePreviewWiringTests(unittest.TestCase):
    def test_init_chaoxing_and_run_study_task_wire_preview_callbacks_to_task_store(self):
        store = TaskStore(ttl_seconds=60)
        self.addCleanup(store.close)
        task_id = store.create("alice", web_tasks.initial_study_status(), {"courses": [], "active_jobs": {}})

        captured_config = {}
        snapshots_during_run = []

        class _DummyChaoxing:
            def __init__(self, **kwargs):
                self.on_video_preview = kwargs.get("on_video_preview")
                self.on_quiz_preview = kwargs.get("on_quiz_preview")

            def login(self, login_with_cookies=False):
                return {"status": True, "msg": "ok"}

            def get_course_list(self, cancel_check=None):
                return [{"courseId": "c1", "clazzId": "cl1", "cpi": "cpi1", "title": "高数"}]

            def get_course_point(self, *_args):
                return {"points": []}

            def close(self):
                return None

        def fake_init_chaoxing(common_config, tiku_config):
            captured_config.update(common_config)
            return _DummyChaoxing(
                on_video_preview=common_config.get("on_video_preview"),
                on_quiz_preview=common_config.get("on_quiz_preview"),
            )

        def fake_process_course(cx, course, common_config, point_list=None):
            cx.on_video_preview({
                "video_id": "v-wired",
                "title": "接线测试视频",
                "stream_url": "https://s1.ananas.chaoxing.com/wired.mp4",
                "mirrors": ["https://s2.ananas.chaoxing.com/wired.mp4"],
                "position": 15.0,
                "duration": 90.0,
                "paused": False,
            })
            cx.on_quiz_preview({
                "title": "接线测验",
                "stage": "submitted",
                "questions": [{"id": "q1", "stem": "题干", "type": "single", "answer": "A", "source": "ai"}],
            })
            snapshots_during_run.append(store.get_snapshot(task_id)["live_preview"])
            return study_runner.CourseResult(
                tasks=(),
                verification={"status": "confirmed"},
            )

        common_config = {
            "username": "alice",
            "password": "pwd",
            "use_cookies": False,
            "course_list": ["c1"],
            "jobs": 1,
            "speed": 1.0,
            "retry_interval": 0.0,
            "notopen_action": "continue",
            "interactive": False,
            "shutdown_on_complete": False,
            "include_homework": False,
        }

        with patch.object(study_runner, "init_chaoxing", side_effect=fake_init_chaoxing), \
                patch.object(study_runner, "process_course", side_effect=fake_process_course):
            web_tasks.run_study_task(task_id, store, common_config, {}, {"provider": ""})

        self.assertTrue(callable(captured_config.get("on_video_preview")))
        self.assertTrue(callable(captured_config.get("on_quiz_preview")))
        self.assertEqual(len(snapshots_during_run), 1)
        self.assertEqual(snapshots_during_run[0]["video"]["video_id"], "v-wired")
        self.assertEqual(snapshots_during_run[0]["quiz"]["stage"], "submitted")
        self.assertEqual(snapshots_during_run[0]["quiz"]["questions"][0]["source"], "ai")
        # After task finishes, live_preview is cleared
        self.assertEqual(store.get_status(task_id)["live_preview"], {"video": None, "quiz": None})

    def test_init_chaoxing_forwards_preview_hooks(self):
        v_cb = lambda p: None  # noqa: E731
        q_cb = lambda p: None  # noqa: E731
        p_cb = lambda k, p: None  # noqa: E731
        fake_tiku = MagicMock()
        fake_tiku.get_tiku_from_config.return_value = fake_tiku
        with patch("api.study_runner.Tiku", return_value=fake_tiku):
            cx = study_runner.init_chaoxing(
                {
                    "username": "alice",
                    "password": "pwd",
                    "jobs": 1,
                    "interactive": False,
                    "preview_callback": p_cb,
                    "on_video_preview": v_cb,
                    "on_quiz_preview": q_cb,
                },
                {},
            )
            self.addCleanup(cx.close)
        self.assertIs(cx.preview_callback, p_cb)
        self.assertIs(cx.on_video_preview, v_cb)
        self.assertIs(cx.on_quiz_preview, q_cb)


if __name__ == "__main__":
    unittest.main()
