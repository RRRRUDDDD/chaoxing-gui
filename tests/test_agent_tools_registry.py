"""Completeness and contract tests for the modular AI Agent tool registry."""
from __future__ import annotations

import os
import tempfile
import unittest

from api.ai.agent_tools import (
    DEFAULT_REGISTRY,
    READ_ONLY_TOOLS,
    TOOL_LABELS,
    ToolRegistry,
    ToolSpec,
    build_agent_tools,
    execute_agent_tool,
)
from api.ai.config import AIConfigStore
from api.ai.db import AIDB


class AgentToolRegistryTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmpdir = tempfile.TemporaryDirectory()
        self.db = AIDB(os.path.join(self.tmpdir.name, "ai.db"))
        self.cfg = AIConfigStore(os.path.join(self.tmpdir.name, "ai_config.json"))

    def tearDown(self) -> None:
        self.db.close()
        self.tmpdir.cleanup()

    def test_every_schema_has_handler_label_and_no_orphan_entries(self) -> None:
        schemas_all = build_agent_tools(search_enabled=True)
        schema_names = [item["function"]["name"] for item in schemas_all]
        registered_names = DEFAULT_REGISTRY.names()

        self.assertEqual(len(schema_names), len(set(schema_names)), "Duplicate tool names in schemas")
        self.assertEqual(set(schema_names), set(registered_names))
        self.assertEqual(set(TOOL_LABELS.keys()), set(registered_names))
        self.assertTrue(READ_ONLY_TOOLS.issubset(set(registered_names)))
        self.assertEqual(len(registered_names), 28)

        for schema in schemas_all:
            self.assertEqual(schema.get("type"), "function")
            fn = schema.get("function") or {}
            name = fn.get("name")
            self.assertTrue(isinstance(name, str) and name.strip())
            self.assertTrue(isinstance(fn.get("description"), str) and fn["description"].strip())
            params = fn.get("parameters") or {}
            self.assertEqual(params.get("type"), "object")
            self.assertIsInstance(params.get("properties"), dict)
            self.assertIsInstance(params.get("required"), list)

            spec = DEFAULT_REGISTRY.get(name)
            self.assertIsNotNone(spec)
            assert spec is not None
            self.assertTrue(callable(spec.handler))
            self.assertTrue(spec.label.strip())
            self.assertTrue(isinstance(DEFAULT_REGISTRY.summarize(name, {"ok": True}), str))
            self.assertEqual(DEFAULT_REGISTRY.summarize(name, {"ok": False, "error": "boom"}), "boom")

    def test_search_enabled_flag_gates_web_search_schema(self) -> None:
        with_search = {t["function"]["name"] for t in build_agent_tools(search_enabled=True)}
        without_search = {t["function"]["name"] for t in build_agent_tools(search_enabled=False)}
        self.assertIn("ai_web_search", with_search)
        self.assertNotIn("ai_web_search", without_search)
        self.assertEqual(with_search - without_search, {"ai_web_search"})

    def test_duplicate_registration_rejected_and_unknown_tool_handled(self) -> None:
        reg = ToolRegistry()
        spec = ToolSpec(
            name="demo_tool",
            label="示例工具",
            description="demo",
            parameters={"type": "object", "properties": {}, "required": []},
            handler=lambda _args, _ctx: ({"ok": True}, []),
        )
        reg.register(spec)
        with self.assertRaises(ValueError):
            reg.register(spec)

        res, effects = execute_agent_tool(
            "nonexistent_tool",
            {},
            db=self.db,
            config_store=self.cfg,
        )
        self.assertFalse(res["ok"])
        self.assertIn("未知工具", res["error"])
        self.assertEqual(effects, [])

    def test_readonly_cache_invalidated_after_write_tool(self) -> None:
        from api.ai.agent_tools import run_agent_loop
        from api.ai.llm import ModelCallResult

        cfg = self.cfg.load()
        cfg["platforms"][0]["apiKey"] = "sk-test"
        cfg["selectedTextModels"] = ["deepseek/deepseek-flash"]
        self.cfg.save(cfg)
        plat, mod = self.cfg.resolve_agent_model()

        class SettingsBridge:
            def __init__(self) -> None:
                self.settings = {"speed": 1.0, "jobs": 1, "notopen_action": "retry"}
                self.get_calls = 0

            def get_web_settings(self, username=None):
                self.get_calls += 1
                return dict(self.settings)

            def update_web_settings(self, patch):
                self.settings.update(patch)
                return dict(self.settings)

        bridge = SettingsBridge()
        seq = iter([
            ModelCallResult(
                content="",
                model_name="DeepSeek",
                tool_calls=[
                    {"id": "c1", "name": "chaoxing_get_settings", "arguments": {}},
                    {"id": "c2", "name": "chaoxing_update_settings", "arguments": {"speed": 1.5}},
                ],
            ),
            ModelCallResult(
                content="",
                model_name="DeepSeek",
                tool_calls=[
                    {"id": "c3", "name": "chaoxing_get_settings", "arguments": {}},
                ],
            ),
            ModelCallResult(content="倍速已更新为 1.5。", model_name="DeepSeek"),
        ])

        final_res, trace, _ = run_agent_loop(
            plat,
            mod,
            [{"role": "user", "content": "把倍速改成 1.5 并确认"}],
            db=self.db,
            config_store=self.cfg,
            chaoxing_bridge=bridge,
            llm_caller=lambda *a, **kw: next(seq),
        )
        self.assertIn("1.5", final_res.content)
        # First read + update_web_settings returns fresh settings + second read MUST NOT hit stale cache
        self.assertGreaterEqual(bridge.get_calls, 2)
        self.assertEqual(len(trace), 3)
        self.assertIn('"speed": 1.5', trace[2]["resultPreview"])
        self.assertNotIn("复用缓存", trace[2]["resultPreview"])

    def test_start_study_settings_alignment_and_graph_edges(self) -> None:
        class AlignBridge:
            def __init__(self) -> None:
                self.web_settings = {
                    "speed": 1.0,
                    "jobs": 1,
                    "notopen_action": "retry",
                    "include_homework": False,
                }
                self.last_start = None
                self.last_tool = None

            def list_courses(self, creds):
                return [{"courseId": "c-201", "title": "线性代数", "clazzId": "cl-1", "cpi": "1"}]

            def start_study(self, creds, **kwargs):
                self.last_start = kwargs
                return {
                    "task_id": "t-align-1",
                    "speed": kwargs.get("speed") or 1.0,
                    "jobs": kwargs.get("jobs") or 1,
                    "include_homework": bool(kwargs.get("include_homework", False)),
                }

            def start_course_tool(self, creds, **kwargs):
                self.last_tool = kwargs
                return {"task_id": "t-video-full-1", "task_type": kwargs["task_type"]}

            def get_web_settings(self, username=None):
                return dict(self.web_settings)

            def update_web_settings(self, patch):
                self.web_settings.update(patch)
                return dict(self.web_settings)

        bridge = AlignBridge()
        started, _ = execute_agent_tool(
            "chaoxing_start_study",
            {"course_ids": ["线性代数"], "include_homework": True},
            db=self.db,
            config_store=self.cfg,
            chaoxing_bridge=bridge,
            chaoxing_ctx={"username": "13800138000", "use_cookies": True},
        )
        self.assertTrue(started["ok"])
        self.assertTrue(bridge.last_start["include_homework"])

        vt_started, _ = execute_agent_tool(
            "chaoxing_start_course_tool",
            {"task_type": "video_time", "course_ids": ["线性代数"], "mode": "full_course", "speed": 1.5},
            db=self.db,
            config_store=self.cfg,
            chaoxing_bridge=bridge,
            chaoxing_ctx={"username": "13800138000", "use_cookies": True},
        )
        self.assertTrue(vt_started["ok"])
        self.assertEqual(bridge.last_tool["task_type"], "video_time")
        self.assertEqual(bridge.last_tool["tool_options"], {"mode": "full_course", "speed": 1.5})

        upd, _ = execute_agent_tool(
            "chaoxing_update_settings",
            {
                "include_homework": True,
                "enable_same_question_check": False,
                "enable_vision_for_images": False,
                "batch_size": 12,
            },
            db=self.db,
            config_store=self.cfg,
            chaoxing_bridge=bridge,
        )
        self.assertTrue(upd["ok"])
        self.assertTrue(bridge.web_settings["include_homework"])
        ai_engine = self.cfg.load()["engine"]
        self.assertFalse(ai_engine["enableSameQuestionCheck"])
        self.assertFalse(ai_engine["enableVisionForImages"])
        self.assertEqual(ai_engine["batchSize"], 12)

        bad_bs, _ = execute_agent_tool(
            "chaoxing_update_settings",
            {"batch_size": 99},
            db=self.db,
            config_store=self.cfg,
            chaoxing_bridge=bridge,
        )
        self.assertFalse(bad_bs["ok"])
        self.assertIn("1 到 20", bad_bs["error"])

        subj = self.db.save_subject(name="概率论", description="随机变量")
        n1 = self.db.save_graph_node({"subjectId": subj["id"], "name": "随机变量", "summary": "定义"})
        n2 = self.db.save_graph_node({"subjectId": subj["id"], "name": "正态分布", "summary": "高斯分布"})
        self.db.save_graph_edge(subj["id"], n1["id"], n2["id"], "包含")

        kg, _ = execute_agent_tool("ai_get_knowledge_graph", {"subject_id": subj["id"]}, db=self.db, config_store=self.cfg)
        self.assertTrue(kg["ok"])
        self.assertEqual(kg["edgeCount"], 1)
        self.assertEqual(len(kg["edges"]), 1)
        edge = kg["edges"][0]
        self.assertEqual(edge["fromId"], n1["id"])
        self.assertEqual(edge["toId"], n2["id"])
        self.assertEqual(edge["fromName"], "随机变量")
        self.assertEqual(edge["toName"], "正态分布")
        self.assertEqual(edge["relation"], "包含")

    def test_phase3_homework_resources_flow_and_query_logs(self) -> None:
        from api.ai.tools.registry import ToolContext

        class ToolFlowBridge:
            def __init__(self) -> None:
                self.tool_calls = []

            def list_courses(self, creds):
                return [{"courseId": "c-301", "title": "数据结构", "clazzId": "cl-1", "cpi": "1"}]

            def start_course_tool(self, creds, **kwargs):
                self.tool_calls.append(kwargs)
                return {"task_id": f"task-{kwargs['task_type']}-1", "task_type": kwargs["task_type"]}

            def get_task_resources(self, username, task_id=None, limit=30):
                return {
                    "taskId": task_id or "task-homework_list-1",
                    "taskType": "homework_list",
                    "taskStatus": "completed",
                    "purpose": "homework",
                    "totalCount": 2,
                    "resources": [
                        {"id": "hw-1", "courseId": "c-301", "title": "第一次作业", "status": "未交", "doable": True},
                        {"id": "hw-2", "courseId": "c-301", "title": "已截止作业", "status": "已过期", "doable": False, "expired": True},
                    ],
                }

        bridge = ToolFlowBridge()
        cx_ctx = {"username": "13800138000", "use_cookies": True}

        # Step 1: scan homework list
        hw_list_res, _ = execute_agent_tool(
            "chaoxing_start_course_tool",
            {"task_type": "homework_list", "course_ids": ["数据结构"]},
            db=self.db,
            config_store=self.cfg,
            chaoxing_bridge=bridge,
            chaoxing_ctx=cx_ctx,
        )
        self.assertTrue(hw_list_res["ok"])
        self.assertEqual(hw_list_res["taskId"], "task-homework_list-1")

        # Step 2: read scanned resources with only_actionable=True
        res_list, _ = execute_agent_tool(
            "chaoxing_get_task_resources",
            {"task_id": "task-homework_list-1", "only_actionable": True},
            db=self.db,
            config_store=self.cfg,
            chaoxing_bridge=bridge,
            chaoxing_ctx=cx_ctx,
        )
        self.assertTrue(res_list["ok"])
        self.assertEqual(res_list["returnedCount"], 1)
        self.assertEqual(res_list["resources"][0]["id"], "hw-1")

        # Step 3: verify homework requires high-risk confirmation & runs cleanly
        ctx = ToolContext(db=self.db, config_store=self.cfg, chaoxing_bridge=bridge, chaoxing_ctx=cx_ctx)
        approval = DEFAULT_REGISTRY.check_approval(
            "chaoxing_start_course_tool",
            {
                "task_type": "homework",
                "course_ids": ["c-301"],
                "source_task_id": "task-homework_list-1",
                "resource_ids": ["hw-1"],
                "submit_mode": "submit",
            },
            ctx,
            auto_approve_low_risk=True,
        )
        self.assertIsNotNone(approval)
        self.assertEqual(approval["risk"], "high")
        self.assertTrue(any("submit" in line for line in approval["details"]))

        hw_run, _ = execute_agent_tool(
            "chaoxing_start_course_tool",
            {
                "task_type": "homework",
                "course_ids": ["c-301"],
                "source_task_id": "task-homework_list-1",
                "resource_ids": ["hw-1"],
                "submit_mode": "save",
            },
            db=self.db,
            config_store=self.cfg,
            chaoxing_bridge=bridge,
            chaoxing_ctx=cx_ctx,
        )
        self.assertTrue(hw_run["ok"])
        self.assertEqual(bridge.tool_calls[-1]["tool_options"]["homework_ids"], ["hw-1"])
        self.assertEqual(bridge.tool_calls[-1]["tiku_config"], {"submit": "save"})

        # video_time & download validation
        vt_bad, _ = execute_agent_tool(
            "chaoxing_start_course_tool",
            {"task_type": "video_time", "course_ids": ["c-301"]},
            db=self.db,
            config_store=self.cfg,
            chaoxing_bridge=bridge,
            chaoxing_ctx=cx_ctx,
        )
        self.assertFalse(vt_bad["ok"])
        self.assertIn("source_task_id", vt_bad["error"])

        # ai_get_query_logs filtering
        self.db.record_request_log(
            request_id="req-ok",
            method="POST",
            path="/query",
            status=200,
            response_time_ms=120,
            request_body={"title": "正常题目"},
            response_body={"ok": True, "answer": "A"},
            stage="completed",
            model_name="DeepSeek",
        )
        self.db.record_request_log(
            request_id="req-fail",
            method="POST",
            path="/query",
            status=500,
            response_time_ms=450,
            request_body={"title": "失败题目"},
            response_body={"ok": False, "error": "模型超时"},
            stage="failed",
            model_name="DeepSeek",
        )
        all_logs, _ = execute_agent_tool("ai_get_query_logs", {"limit": 10}, db=self.db, config_store=self.cfg)
        self.assertTrue(all_logs["ok"])
        self.assertEqual(all_logs["count"], 2)

        fail_logs, _ = execute_agent_tool(
            "ai_get_query_logs",
            {"limit": 10, "only_failed": True},
            db=self.db,
            config_store=self.cfg,
        )
        self.assertTrue(fail_logs["ok"])
        self.assertEqual(fail_logs["count"], 1)
        self.assertEqual(fail_logs["logs"][0]["title"], "失败题目")
        self.assertTrue(fail_logs["logs"][0]["failed"])

    def test_phase3_folder_move_practice_and_graph_closure(self) -> None:
        import json
        from unittest.mock import patch
        from api.ai.llm import ModelCallResult

        cfg = self.cfg.load()
        cfg["platforms"][0]["apiKey"] = "sk-test"
        cfg["selectedTextModels"] = ["deepseek/deepseek-flash"]
        self.cfg.save(cfg)

        # Folder management (create / rename / list / reject delete)
        f_create, f_eff = execute_agent_tool(
            "ai_manage_folder",
            {"action": "create", "name": "操作系统"},
            db=self.db,
            config_store=self.cfg,
        )
        self.assertTrue(f_create["ok"])
        self.assertTrue(any(e["type"] == "bank_changed" for e in f_eff))
        fid = f_create["id"]

        f_ren, _ = execute_agent_tool(
            "ai_manage_folder",
            {"action": "rename", "folder_id": fid, "name": "操作系统真题"},
            db=self.db,
            config_store=self.cfg,
        )
        self.assertTrue(f_ren["ok"])
        self.assertEqual(f_ren["name"], "操作系统真题")

        f_del, _ = execute_agent_tool(
            "ai_manage_folder",
            {"action": "delete", "folder_id": fid},
            db=self.db,
            config_store=self.cfg,
        )
        self.assertFalse(f_del["ok"])

        # Save + move question + record practice
        q = self.db.save_question({
            "question": "进程和线程的本质区别在于？",
            "options": "A. 进程是资源分配基本单位\nB. 线程是资源分配基本单位",
            "questionType": "single",
            "answer": "进程是资源分配基本单位",
        })
        mv, mv_eff = execute_agent_tool(
            "ai_move_questions",
            {"question_ids": [q["id"]], "target_folder_id": fid},
            db=self.db,
            config_store=self.cfg,
        )
        self.assertTrue(mv["ok"])
        self.assertEqual(mv["moved"], 1)
        self.assertEqual(self.db.get_question(q["id"])["folderId"], fid)
        self.assertTrue(any(e["type"] == "bank_changed" for e in mv_eff))

        prac, prac_eff = execute_agent_tool(
            "ai_record_practice",
            {"question_id": q["id"], "user_answer": "A", "note": "回答准确"},
            db=self.db,
            config_store=self.cfg,
        )
        self.assertTrue(prac["ok"])
        self.assertTrue(prac["isCorrect"])
        self.assertGreaterEqual(prac["mastery"], 1)
        self.assertTrue(any(e["type"] == "bank_changed" for e in prac_eff))

        # Subject + AI graph generate + upsert node + link/unlink question
        subj_res, subj_eff = execute_agent_tool(
            "ai_create_subject",
            {"name": "操作系统", "description": "进程、内存与文件系统"},
            db=self.db,
            config_store=self.cfg,
        )
        self.assertTrue(subj_res["ok"])
        self.assertTrue(any(e["type"] == "graph_changed" for e in subj_eff))
        sid = subj_res["id"]

        graph_payload = json.dumps({
            "nodes": [
                {"key": "p1", "name": "进程管理", "summary": "进程调度与同步", "parentKey": None, "linkedQuestionIds": [q["id"]]},
                {"key": "p2", "name": "死锁", "summary": "四个必要条件", "parentKey": "p1", "linkedQuestionIds": []},
            ],
            "edges": [{"fromKey": "p1", "toKey": "p2", "relation": "包含"}],
        }, ensure_ascii=False)
        with patch("api.ai.study_services.call_model", return_value=ModelCallResult(content=graph_payload, model_name="DeepSeek")):
            gen_res, gen_eff = execute_agent_tool(
                "ai_generate_knowledge_graph",
                {"subject_id": sid, "topic": "进程与死锁", "folder_id": fid},
                db=self.db,
                config_store=self.cfg,
            )
            self.assertTrue(gen_res["ok"])
            self.assertEqual(gen_res["createdNodeCount"], 2)
            self.assertGreaterEqual(gen_res["edgeCount"], 1)
            self.assertTrue(any(e["type"] == "graph_changed" for e in gen_eff))

        parent_node_id = gen_res["nodes"][0]["id"]
        up_res, up_eff = execute_agent_tool(
            "ai_upsert_graph_node",
            {"subject_id": sid, "name": "银行家算法", "summary": "死锁避免算法", "parent_id": parent_node_id, "relation": "推导"},
            db=self.db,
            config_store=self.cfg,
        )
        self.assertTrue(up_res["ok"])
        self.assertTrue(any(e["type"] == "graph_changed" for e in up_eff))

        link_res, link_eff = execute_agent_tool(
            "ai_link_question_node",
            {"question_id": q["id"], "node_id": up_res["id"]},
            db=self.db,
            config_store=self.cfg,
        )
        self.assertTrue(link_res["ok"])
        self.assertFalse(link_res["unlinked"])
        self.assertTrue(any(e["type"] == "graph_changed" for e in link_eff))


if __name__ == "__main__":
    unittest.main()
