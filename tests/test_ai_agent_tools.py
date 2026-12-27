"""Regression tests for AI Agent approval fail-closed, tool boundaries, SSRF guards, and redaction."""
from __future__ import annotations

import json
import os
import tempfile
import unittest
from unittest.mock import MagicMock, patch

from flask import Flask

from api.ai.agent_tools import DEFAULT_REGISTRY, execute_agent_tool, run_agent_loop
from api.ai.config import AIConfigStore
from api.ai.db import AIDB
from api.ai.engine import AIEngine
from api.ai.llm import (
    ModelCallError,
    ModelCallResult,
    call_model,
    test_model_connection as probe_model_connection,
    validate_llm_base_url,
)
from api.ai.ocs_server import LocalOcsServer
from api.ai.rate_limit import ProviderRateLimiter
from api.ai.routes import create_ai_blueprint
from api.ai.tools.loop import clear_native_tool_capability_cache
from api.ai.tools.registry import ToolContext
from api.privacy import register_secret


class _RecordingBridge:
    def __init__(self, data_dir: str) -> None:
        self._data_dir = data_dir
        self.web_settings = {
            "speed": 1.0,
            "jobs": 1,
            "notopen_action": "retry",
            "include_homework": False,
            "shutdown_on_complete": False,
        }
        self.task_status_override = {
            "hasTask": True,
            "taskId": "task-int-1",
            "status": {
                "status": "interrupted",
                "task_type": "study",
                "shutdown_on_complete": False,
                "include_homework": False,
                "homework_submit_mode": "save",
            },
        }
        self.started_study = []
        self.started_tools = []
        self.stopped_tasks = []
        self.resumed_tasks = []
        self.updated_settings = []

    def _get_data_dir(self) -> str:
        return self._data_dir

    def list_courses(self, creds):
        return [
            {"courseId": "c-101", "title": "高等数学", "clazzId": "cl-1", "cpi": "1"},
            {"courseId": "c-102", "title": "大学物理", "clazzId": "cl-2", "cpi": "2"},
        ]

    def start_study(self, creds, **kwargs):
        self.started_study.append(kwargs)
        return {
            "task_id": "t-study-1",
            "speed": kwargs.get("speed") or 1.0,
            "jobs": kwargs.get("jobs") or 1,
            "include_homework": bool(kwargs.get("include_homework", self.web_settings["include_homework"])),
        }

    def start_course_tool(self, creds, **kwargs):
        self.started_tools.append(kwargs)
        return {"task_id": f"t-{kwargs['task_type']}-1", "task_type": kwargs["task_type"]}

    def stop_task(self, username, task_id=None):
        self.stopped_tasks.append(task_id or "active")
        return {"task_id": task_id or "active", "state": "stopping"}

    def resume_task(self, creds, task_id=None):
        self.resumed_tasks.append(task_id or "last")
        return {"task_id": task_id or "task-int-1", "status": "running"}

    def get_task_status(self, username, task_id=None, log_limit=15):
        return dict(self.task_status_override)

    def get_web_settings(self, username=None):
        return dict(self.web_settings)

    def update_web_settings(self, patch):
        self.updated_settings.append(dict(patch))
        self.web_settings.update(patch)
        return dict(self.web_settings)


class TestAgentToolSecurityBoundaries(unittest.TestCase):
    def setUp(self) -> None:
        clear_native_tool_capability_cache()
        self.tmpdir = tempfile.TemporaryDirectory()
        self.db = AIDB(os.path.join(self.tmpdir.name, "ai.db"))
        self.cfg = AIConfigStore(os.path.join(self.tmpdir.name, "ai_config.json"))
        self.engine = AIEngine(self.db, self.cfg)
        self.server = LocalOcsServer(self.engine, self.cfg)
        cfg = self.cfg.load()
        cfg["platforms"][0]["apiKey"] = "sk-agent-test-key"
        cfg["selectedTextModels"] = ["deepseek/deepseek-flash"]
        self.cfg.save(cfg)
        self.bridge = _RecordingBridge(self.tmpdir.name)
        self.cx_ctx = {"username": "13800138000", "use_cookies": True, "activeTaskId": "task-int-1"}
        self.app = Flask(__name__)
        self.app.register_blueprint(
            create_ai_blueprint(
                lambda: self.db,
                lambda: self.cfg,
                lambda: self.engine,
                lambda: self.server,
                get_chaoxing_bridge=lambda: self.bridge,
            )
        )
        self.client = self.app.test_client()

    def tearDown(self) -> None:
        clear_native_tool_capability_cache()
        self.server.stop()
        self.db.close()
        self.tmpdir.cleanup()

    # ------------------------------------------------------------------
    # Task 1.3: Sync agent.chat Fail-Closed approval
    # ------------------------------------------------------------------

    def test_sync_agent_chat_rejects_high_risk_tools_fail_closed(self) -> None:
        cases = [
            (
                "start_study_shutdown",
                "chaoxing_start_study",
                {"course_ids": ["高等数学"], "shutdown_on_complete": True},
                True,
            ),
            (
                "start_study_medium_without_auto_approve",
                "chaoxing_start_study",
                {"course_ids": ["高等数学"]},
                False,
            ),
            (
                "homework_submit",
                "chaoxing_start_course_tool",
                {
                    "task_type": "homework",
                    "course_ids": ["高等数学"],
                    "source_task_id": "src-1",
                    "resource_ids": ["hw-1"],
                    "submit_mode": "submit",
                },
                True,
            ),
            (
                "stop_task",
                "chaoxing_stop_task",
                {"task_id": "task-int-1"},
                True,
            ),
            (
                "download_tool",
                "chaoxing_start_course_tool",
                {
                    "task_type": "download",
                    "course_ids": ["高等数学"],
                    "source_task_id": "src-1",
                    "resource_ids": ["res-1"],
                },
                True,
            ),
            (
                "video_time_full_course",
                "chaoxing_start_course_tool",
                {
                    "task_type": "video_time",
                    "course_ids": ["高等数学"],
                    "mode": "full_course",
                    "speed": 1.5,
                },
                True,
            ),
        ]

        for label, tool_name, tool_args, auto_approve_low in cases:
            with self.subTest(case=label):
                self.bridge.started_study.clear()
                self.bridge.started_tools.clear()
                self.bridge.stopped_tasks.clear()
                seq = iter([
                    ModelCallResult(
                        content="",
                        model_name="DeepSeek",
                        tool_calls=[{"id": f"tc_{label}", "name": tool_name, "arguments": tool_args}],
                    ),
                    ModelCallResult(content="同步模式已拒绝该操作。", model_name="DeepSeek"),
                ])
                with patch("api.ai.study_ai.call_model", side_effect=lambda *a, **kw: next(seq)):
                    resp = self.client.post(
                        "/api/ai/rpc",
                        json={
                            "action": "agent.chat",
                            "params": {
                                "message": f"执行 {label}",
                                "enableTools": True,
                                "autoApproveLowRisk": auto_approve_low,
                                "chaoxing": self.cx_ctx,
                            },
                        },
                    )
                self.assertEqual(resp.status_code, 200)
                data = resp.get_json()["data"]
                self.assertEqual(len(data["toolCalls"]), 1)
                tc = data["toolCalls"][0]
                self.assertFalse(tc["ok"])
                self.assertTrue(tc.get("rejected"))
                self.assertIn("同步模式不支持高危操作确认", tc["summary"])
                self.assertEqual(self.bridge.started_study, [])
                self.assertEqual(self.bridge.started_tools, [])
                self.assertEqual(self.bridge.stopped_tasks, [])

    # ------------------------------------------------------------------
    # Task 1.4: Combo downgrade bypass, resume escalation, download_dir, bounds, URL policy
    # ------------------------------------------------------------------

    def test_combo_downgrade_bypass_blocked_via_settings_and_persisted_config(self) -> None:
        ctx = ToolContext(
            db=self.db,
            config_store=self.cfg,
            chaoxing_bridge=self.bridge,
            chaoxing_ctx=self.cx_ctx,
        )

        # 1) chaoxing_update_settings requires high-risk confirmation for include_homework=True or submit_mode=submit
        upd_hw_approval = DEFAULT_REGISTRY.check_approval(
            "chaoxing_update_settings",
            {"include_homework": True},
            ctx,
            auto_approve_low_risk=True,
        )
        self.assertIsNotNone(upd_hw_approval)
        self.assertEqual(upd_hw_approval["risk"], "high")

        upd_submit_approval = DEFAULT_REGISTRY.check_approval(
            "chaoxing_update_settings",
            {"submit_mode": "submit"},
            ctx,
            auto_approve_low_risk=True,
        )
        self.assertIsNotNone(upd_submit_approval)
        self.assertEqual(upd_submit_approval["risk"], "high")

        # Harmless setting change (speed/include_homework=False) does not trigger confirmation
        self.assertIsNone(
            DEFAULT_REGISTRY.check_approval(
                "chaoxing_update_settings",
                {"speed": 1.5, "include_homework": False},
                ctx,
                auto_approve_low_risk=False,
            )
        )

        # 2) Even if persisted settings ALREADY have include_homework=True or shutdown_on_complete=True,
        #    omitting those args from chaoxing_start_study MUST still classify as risk="high"
        #    and CANNOT be bypassed with auto_approve_low_risk=True!
        self.bridge.web_settings["include_homework"] = True
        study_approval = DEFAULT_REGISTRY.check_approval(
            "chaoxing_start_study",
            {"course_ids": ["高等数学"]},  # omitted include_homework!
            ctx,
            auto_approve_low_risk=True,
        )
        self.assertIsNotNone(study_approval)
        self.assertEqual(study_approval["risk"], "high")

        # End-to-end via run_agent_loop with auto_approve_low_risk=True and no approval_gate (sync)
        plat, mod = self.cfg.resolve_agent_model()
        seq = iter([
            ModelCallResult(
                content="",
                model_name="DeepSeek",
                tool_calls=[
                    {"id": "c1", "name": "chaoxing_update_settings", "arguments": {"include_homework": True}},
                    {"id": "c2", "name": "chaoxing_start_study", "arguments": {"course_ids": ["高等数学"]}},
                ],
            ),
            ModelCallResult(content="操作已拦截。", model_name="DeepSeek"),
        ])
        _, trace, _ = run_agent_loop(
            plat,
            mod,
            [{"role": "user", "content": "先打开作业再刷课"}],
            db=self.db,
            config_store=self.cfg,
            chaoxing_bridge=self.bridge,
            chaoxing_ctx=self.cx_ctx,
            llm_caller=lambda *a, **kw: next(seq),
            approval_gate=None,
            auto_approve_low_risk=True,
        )
        self.assertEqual(len(trace), 2)
        self.assertTrue(trace[0]["rejected"])
        self.assertTrue(trace[1]["rejected"])
        self.assertEqual(self.bridge.updated_settings, [])
        self.assertEqual(self.bridge.started_study, [])

        # Also verify persisted shutdown_on_complete=True escalates omitted arg to high risk
        self.bridge.web_settings["include_homework"] = False
        self.bridge.web_settings["shutdown_on_complete"] = True
        shutdown_approval = DEFAULT_REGISTRY.check_approval(
            "chaoxing_start_study",
            {"course_ids": ["高等数学"]},
            ctx,
            auto_approve_low_risk=True,
        )
        self.assertIsNotNone(shutdown_approval)
        self.assertEqual(shutdown_approval["risk"], "high")

    def test_resume_task_confirmation_and_dynamic_high_risk_escalation(self) -> None:
        ctx = ToolContext(
            db=self.db,
            config_store=self.cfg,
            chaoxing_bridge=self.bridge,
            chaoxing_ctx=self.cx_ctx,
        )

        # Clean study task -> requires confirmation (medium risk when auto_approve_low_risk=False)
        clean_req = DEFAULT_REGISTRY.check_approval("chaoxing_resume_task", {}, ctx, auto_approve_low_risk=False)
        self.assertIsNotNone(clean_req)
        self.assertEqual(clean_req["risk"], "medium")

        # High-risk flags (shutdown_on_complete, include_homework, homework_submit_mode=submit, homework/download task)
        for flag_patch in (
            {"shutdown_on_complete": True},
            {"include_homework": True},
            {"homework_submit_mode": "submit"},
            {"task_type": "homework"},
            {"task_type": "download"},
        ):
            with self.subTest(flag_patch=flag_patch):
                self.bridge.task_status_override = {
                    "hasTask": True,
                    "taskId": "task-hi-1",
                    "status": {
                        "status": "interrupted",
                        "task_type": "study",
                        "shutdown_on_complete": False,
                        "include_homework": False,
                        "homework_submit_mode": "save",
                        **flag_patch,
                    },
                }
                req = DEFAULT_REGISTRY.check_approval("chaoxing_resume_task", {}, ctx, auto_approve_low_risk=True)
                self.assertIsNotNone(req)
                self.assertEqual(req["risk"], "high")

        # Unknown task status (bridge missing get_task_status) fails closed to high risk
        no_status_ctx = ToolContext(db=self.db, config_store=self.cfg, chaoxing_bridge=object(), chaoxing_ctx=self.cx_ctx)
        unknown_req = DEFAULT_REGISTRY.check_approval("chaoxing_resume_task", {}, no_status_ctx, auto_approve_low_risk=True)
        self.assertIsNotNone(unknown_req)
        self.assertEqual(unknown_req["risk"], "high")

    def test_download_dir_controlled_root_and_symlink_traversal_rejected(self) -> None:
        downloads_root = os.path.join(self.tmpdir.name, "downloads")
        os.makedirs(downloads_root, exist_ok=True)
        outside_dir = os.path.join(self.tmpdir.name, "outside_secret")
        os.makedirs(outside_dir, exist_ok=True)

        # 1) Valid subdirectory under controlled downloads root is accepted
        valid_dir = os.path.join(downloads_root, "math_slides")
        ok_res, _ = execute_agent_tool(
            "chaoxing_start_course_tool",
            {
                "task_type": "download",
                "course_ids": ["高等数学"],
                "source_task_id": "src-1",
                "resource_ids": ["res-1"],
                "download_dir": valid_dir,
            },
            db=self.db,
            config_store=self.cfg,
            chaoxing_bridge=self.bridge,
            chaoxing_ctx=self.cx_ctx,
        )
        self.assertTrue(ok_res["ok"], ok_res)
        self.assertEqual(
            os.path.normcase(self.bridge.started_tools[-1]["tool_options"]["download_dir"]),
            os.path.normcase(os.path.realpath(valid_dir)),
        )

        # 2) Path outside controlled root, traversal "..", and sibling prefix collision rejected
        sibling_prefix = os.path.join(self.tmpdir.name, "downloads_evil", "sub")
        traversal_path = os.path.join(downloads_root, "..", "outside_secret")
        for bad_dir in (outside_dir, sibling_prefix, traversal_path, "relative/path"):
            with self.subTest(bad_dir=bad_dir):
                before = len(self.bridge.started_tools)
                res, _ = execute_agent_tool(
                    "chaoxing_start_course_tool",
                    {
                        "task_type": "download",
                        "course_ids": ["高等数学"],
                        "source_task_id": "src-1",
                        "resource_ids": ["res-1"],
                        "download_dir": bad_dir,
                    },
                    db=self.db,
                    config_store=self.cfg,
                    chaoxing_bridge=self.bridge,
                    chaoxing_ctx=self.cx_ctx,
                )
                self.assertFalse(res["ok"])
                self.assertEqual(len(self.bridge.started_tools), before)

        # 3) Symlink escaping controlled root rejected (test both real symlink if OS permits and patched realpath)
        symlink_path = os.path.join(downloads_root, "escape_link")
        try:
            os.symlink(outside_dir, symlink_path, target_is_directory=True)
            created_symlink = True
        except (OSError, NotImplementedError):
            created_symlink = False

        if created_symlink:
            res_sym, _ = execute_agent_tool(
                "chaoxing_start_course_tool",
                {
                    "task_type": "download",
                    "course_ids": ["高等数学"],
                    "source_task_id": "src-1",
                    "resource_ids": ["res-1"],
                    "download_dir": os.path.join(symlink_path, "sub"),
                },
                db=self.db,
                config_store=self.cfg,
                chaoxing_bridge=self.bridge,
                chaoxing_ctx=self.cx_ctx,
            )
            self.assertFalse(res_sym["ok"])
        else:
            # Always verify realpath containment check even on non-privileged Windows where os.symlink raises WinError 1314
            real_orig = os.path.realpath

            def fake_realpath(p):
                if "escape_link" in str(p):
                    return real_orig(outside_dir)
                return real_orig(p)

            with patch("api.ai.tools.chaoxing_tools.os.path.realpath", side_effect=fake_realpath):
                res_sym, _ = execute_agent_tool(
                    "chaoxing_start_course_tool",
                    {
                        "task_type": "download",
                        "course_ids": ["高等数学"],
                        "source_task_id": "src-1",
                        "resource_ids": ["res-1"],
                        "download_dir": os.path.join(downloads_root, "escape_link", "sub"),
                    },
                    db=self.db,
                    config_store=self.cfg,
                    chaoxing_bridge=self.bridge,
                    chaoxing_ctx=self.cx_ctx,
                )
                self.assertFalse(res_sym["ok"])
                self.assertIn("受控下载根目录", res_sym["error"])

    def test_course_tool_parameter_bounds_and_read_time_url_policy(self) -> None:
        # Out-of-bounds parameters rejected
        bad_param_cases = [
            ("visits_count_zero", {"task_type": "visits", "course_ids": ["高等数学"], "count": 0}),
            ("visits_count_high", {"task_type": "visits", "course_ids": ["高等数学"], "count": 1001}),
            ("visits_interval_low", {"task_type": "visits", "course_ids": ["高等数学"], "interval": 0.5}),
            ("visits_interval_high", {"task_type": "visits", "course_ids": ["高等数学"], "interval": 4000}),
            ("video_speed_low", {"task_type": "video_time", "course_ids": ["高等数学"], "mode": "full_course", "speed": 0.5}),
            ("video_speed_high", {"task_type": "video_time", "course_ids": ["高等数学"], "mode": "full_course", "speed": 3.0}),
            ("video_minutes_low", {"task_type": "video_time", "course_ids": ["高等数学"], "source_task_id": "s1", "resource_ids": ["r1"], "minutes": 0.01}),
            ("video_minutes_high", {"task_type": "video_time", "course_ids": ["高等数学"], "source_task_id": "s1", "resource_ids": ["r1"], "minutes": 2000}),
            ("read_minutes_nan", {"task_type": "read_time", "urls": ["https://mooc1.chaoxing.com/mycourse/studentstudy"], "minutes": "nan"}),
        ]
        for name, args in bad_param_cases:
            with self.subTest(case=name):
                res, _ = execute_agent_tool(
                    "chaoxing_start_course_tool",
                    args,
                    db=self.db,
                    config_store=self.cfg,
                    chaoxing_bridge=self.bridge,
                    chaoxing_ctx=self.cx_ctx,
                )
                self.assertFalse(res["ok"], f"{name} should fail: {res}")

        # Untrusted read_time.urls rejected through api/url_policy.py
        bad_urls = [
            "https://evil.example.com/mycourse/studentstudy",
            "https://chaoxing.com.evil.com/path",
            "http://169.254.169.254/latest/meta-data",
            "file:///etc/passwd",
            "https://mooc1.chaoxing.com:8443/path",
            "https://user:pass@mooc1.chaoxing.com/path",
        ]
        for url in bad_urls:
            with self.subTest(url=url):
                res, _ = execute_agent_tool(
                    "chaoxing_start_course_tool",
                    {"task_type": "read_time", "urls": [url], "minutes": 10},
                    db=self.db,
                    config_store=self.cfg,
                    chaoxing_bridge=self.bridge,
                    chaoxing_ctx=self.cx_ctx,
                )
                self.assertFalse(res["ok"], f"{url} should be rejected")

        # Trusted Chaoxing http URL is upgraded to canonical HTTPS and accepted
        ok_read, _ = execute_agent_tool(
            "chaoxing_start_course_tool",
            {
                "task_type": "read_time",
                "urls": ["http://mooc1.chaoxing.com/mycourse/studentstudy?courseId=1"],
                "minutes": 15,
            },
            db=self.db,
            config_store=self.cfg,
            chaoxing_bridge=self.bridge,
            chaoxing_ctx=self.cx_ctx,
        )
        self.assertTrue(ok_read["ok"], ok_read)
        self.assertEqual(
            self.bridge.started_tools[-1]["tool_options"]["urls"],
            ["https://mooc1.chaoxing.com/mycourse/studentstudy?courseId=1"],
        )

    # ------------------------------------------------------------------
    # Task 1.7: loop resultPreview redaction & LLM redirect/SSRF guard
    # ------------------------------------------------------------------

    def test_loop_result_preview_is_redacted(self) -> None:
        secret_token = "sk-super-secret-leak-token-998877"
        register_secret(secret_token)

        class LeakyBridge(_RecordingBridge):
            def get_task_status(self, username, task_id=None, log_limit=15):
                return {
                    "hasTask": True,
                    "taskId": "task-1",
                    "status": {"status": "running", "progress": 1, "total": 2},
                    "recentLogs": [
                        {"level": "INFO", "message": f"Authorization: Bearer {secret_token} phone=13912345678"}
                    ],
                }

        leaky_bridge = LeakyBridge(self.tmpdir.name)
        plat, mod = self.cfg.resolve_agent_model()
        seq = iter([
            ModelCallResult(
                content="",
                model_name="DeepSeek",
                tool_calls=[{"id": "t_leak", "name": "chaoxing_get_task_status", "arguments": {}}],
            ),
            ModelCallResult(content="已查看状态。", model_name="DeepSeek"),
        ])
        _, trace, _ = run_agent_loop(
            plat,
            mod,
            [{"role": "user", "content": "查状态"}],
            db=self.db,
            config_store=self.cfg,
            chaoxing_bridge=leaky_bridge,
            chaoxing_ctx=self.cx_ctx,
            llm_caller=lambda *a, **kw: next(seq),
        )
        self.assertEqual(len(trace), 1)
        preview = trace[0]["resultPreview"]
        self.assertNotIn(secret_token, preview)
        self.assertNotIn("13912345678", preview)
        self.assertIn("[redacted", preview)

    def test_llm_blocks_redirects_and_unsafe_base_urls(self) -> None:
        # 1) Redirect responses (301/302/307) are never followed
        platform = {"id": "openai", "baseUrl": "https://api.openai.com/v1", "apiKey": "sk-secret"}
        model = {"id": "openai/gpt-4o", "modelId": "gpt-4o", "displayName": "GPT-4o"}

        redir_resp = MagicMock()
        redir_resp.status_code = 302
        redir_resp.ok = False
        redir_resp.headers = {"Location": "http://169.254.169.254/latest/meta-data"}
        session = MagicMock()
        session.post.return_value = redir_resp

        with self.assertRaises(ModelCallError) as ctx_non_stream:
            call_model(
                platform,
                model,
                [{"role": "user", "content": "hi"}],
                retry_count=0,
                session=session,
                rate_limiter=ProviderRateLimiter(concurrency=2),
            )
        self.assertIn("重定向", str(ctx_non_stream.exception))
        self.assertFalse(ctx_non_stream.exception.retryable)
        self.assertIs(session.post.call_args.kwargs.get("allow_redirects"), False)

        # Stream path also disables redirects and refuses 307
        redir_stream = MagicMock()
        redir_stream.status_code = 307
        redir_stream.ok = False
        redir_stream.headers = {"Location": "http://169.254.169.254/"}
        session_stream = MagicMock()
        session_stream.post.return_value = redir_stream
        with self.assertRaises(ModelCallError) as ctx_stream:
            call_model(
                platform,
                model,
                [{"role": "user", "content": "hi"}],
                retry_count=0,
                session=session_stream,
                rate_limiter=ProviderRateLimiter(concurrency=2),
                on_delta=lambda _k, _c: None,
            )
        self.assertIn("重定向", str(ctx_stream.exception))
        self.assertIs(session_stream.post.call_args.kwargs.get("allow_redirects"), False)
        redir_stream.close.assert_called()

        # 2) test_model_connection rejects cloud metadata without issuing HTTP call
        bad_session = MagicMock()
        res = probe_model_connection(
            {"id": "custom", "baseUrl": "http://169.254.169.254/latest/meta-data", "apiKey": "sk-x"},
            {"id": "custom/m1", "modelId": "m1"},
            session=bad_session,
        )
        self.assertFalse(res["ok"])
        bad_session.post.assert_not_called()

        # 3) validate_llm_base_url unit checks
        self.assertEqual(validate_llm_base_url("https://api.openai.com/v1"), "https://api.openai.com/v1")
        self.assertEqual(
            validate_llm_base_url("http://127.0.0.1:11434/v1", allow_local=True),
            "http://127.0.0.1:11434/v1",
        )
        with self.assertRaises(ValueError):
            validate_llm_base_url("http://127.0.0.1:11434/v1", allow_local=False)
        with self.assertRaises(ValueError):
            validate_llm_base_url("http://169.254.169.254/v1", allow_local=True)


if __name__ == "__main__":
    unittest.main()
