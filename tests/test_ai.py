"""Comprehensive tests for the integrated AI subsystem."""
from __future__ import annotations

import json
import os
import tempfile
import unittest
from unittest.mock import patch

from api.answer import Tiku
from api.ai.config import AIConfigStore
from api.ai.db import AIDB
from api.ai.engine import (
    AIEngine,
    extract_answer_from_output,
    get_most_frequent_answer,
)
from api.ai.forgetting import (
    effective_mastery,
    lapse_forgetting,
    next_forgetting_stage,
    parse_study_quality,
    reviewed_at_for_quality,
)
from api.ai.llm import ModelCallError, ModelCallResult
from api.ai.ocs_server import LocalOcsServer
from api.ai.routes import create_ai_blueprint
from api.ai.study_ai import (
    _format_tool_memory_note,
    chat_with_tutor,
    check_practice_answer,
    generate_study_graph_with_ai,
)
from api.ai.tiku_adapter import TikuHybrid
from api.ai.tools.loop import _NATIVE_TOOL_UNSUPPORTED, clear_native_tool_capability_cache
from flask import Flask


class TestAISubsystem(unittest.TestCase):
    def setUp(self):
        clear_native_tool_capability_cache()
        self.tmpdir = tempfile.TemporaryDirectory()
        self.db_path = os.path.join(self.tmpdir.name, "ai.db")
        self.cfg_path = os.path.join(self.tmpdir.name, "ai_config.json")
        self.db = AIDB(self.db_path)
        self.cfg = AIConfigStore(self.cfg_path)
        self.engine = AIEngine(self.db, self.cfg)
        self.server = LocalOcsServer(self.engine, self.cfg)

    def tearDown(self):
        clear_native_tool_capability_cache()
        self.server.stop()
        self.db.close()
        self.tmpdir.cleanup()

    def test_forgetting_curve_parity(self):
        self.assertEqual(parse_study_quality("差"), "poor")
        self.assertEqual(parse_study_quality("一般"), "fair")
        self.assertEqual(parse_study_quality("good"), "good")
        stage, _days, ret = lapse_forgetting(2, 0.0)
        self.assertEqual(stage, 2)
        self.assertAlmostEqual(ret, 1.0, places=4)
        now_iso = reviewed_at_for_quality(1, "good")
        self.assertEqual(next_forgetting_stage(0, None, True, now_iso), 0)
        self.assertEqual(next_forgetting_stage(1, "2025-01-01T00:00:00Z", True, "2025-01-02T00:00:00Z"), 2)
        self.assertEqual(next_forgetting_stage(2, "2025-01-01T00:00:00Z", False, "2025-01-02T00:00:00Z"), 1)
        self.assertEqual(effective_mastery(0, 0, None), 0)
        self.assertGreaterEqual(effective_mastery(1, 4, now_iso), 3)

    def test_folders_cycle_guard_and_questions_crud_import_export(self):
        f1 = self.db.create_folder("高等数学", 0)
        f2 = self.db.create_folder("微积分", f1["id"])
        with self.assertRaises(ValueError):
            self.db.move_folder(f1["id"], f2["id"])
        self.db.rename_folder(f2["id"], "一元微积分")

        saved = self.db.save_question(
            {
                "question": "1. sin(x) 的导数是？",
                "options": "A. cos(x)\nB. -cos(x)",
                "questionType": "single",
                "answer": "cos(x)",
                "folderId": f2["id"],
                "isAi": True,
            }
        )
        self.assertEqual(saved["folderName"], "一元微积分")

        hit = self.db.find_exact_local_match("sin(x) 的导数是？", "A. cos(x)\nB. -cos(x)", "single")
        self.assertIsNotNone(hit)
        self.assertEqual(hit["answer"], "cos(x)")

        # Pending correction hides from exact local match until fixed
        self.db.set_pending_correction(saved["id"], True)
        self.assertIsNone(self.db.find_exact_local_match("sin(x) 的导数是？"))
        self.db.set_pending_correction(saved["id"], False, corrected_answer="cos(x)")
        self.assertIsNotNone(self.db.find_exact_local_match("sin(x) 的导数是？"))

        # Export & import JSON + CSV
        exported = self.db.export_questions(fmt="json")
        self.assertEqual(exported["count"], 1)
        csv_text = "question,options,questionType,answer,explanation\n地球是圆的吗,,judgement,正确,常识\n"
        imp = self.db.import_questions(fmt="csv", content=csv_text, folder_id=0)
        self.assertEqual(imp["imported"], 1)
        self.assertEqual(self.db.list_questions()["total"], 2)

        # Delete folder moves questions back to default folder
        self.db.delete_folder(f1["id"], delete_questions=False)
        reloaded = self.db.get_question(saved["id"])
        self.assertEqual(reloaded["folderId"], 0)

    def test_answer_extraction_and_majority_vote(self):
        self.assertEqual(extract_answer_from_output('```json\n{"answer":"传动角"}\n```'), "传动角")
        self.assertEqual(extract_answer_from_output('思考完毕\n{"answer":"键盘###鼠标"}'), "键盘###鼠标")
        self.assertEqual(get_most_frequent_answer(["B", "A", "A"]), "A")

    def test_engine_layered_models_summary_and_same_question_dedup(self):
        cfg = self.cfg.load()
        cfg["platforms"][0]["apiKey"] = "sk-test-deepseek"
        cfg["selectedTextModels"] = ["deepseek/deepseek-flash", "deepseek/deepseek-v4-pro"]
        cfg["selectedSummaryModels"] = ["deepseek/deepseek-flash"]
        cfg["engine"]["enabled"] = True
        cfg["engine"]["autoSaveToBank"] = True
        cfg["engine"]["enableSameQuestionCheck"] = True
        self.cfg.save(cfg)

        def fake_call_model(platform, model, messages, **kwargs):
            last_text = messages[-1]["content"]
            if "题目判重助手" in last_text:
                return ModelCallResult(content='{"same":true,"matched_id":1}', model_name=model["displayName"])
            if "答题总结复核专家" in last_text:
                return ModelCallResult(content='{"answer":"北京###上海"}', reasoning="复核确认", model_name=model["displayName"])
            return ModelCallResult(content='{"answer":"北京###上海"}', reasoning="推理过程", model_name=model["displayName"])

        with patch("api.ai.engine.call_model", side_effect=fake_call_model):
            res = self.engine.answer_question(
                {"title": "中国的首都是____，最大的城市是____。", "type": "completion"}
            )
            self.assertTrue(res["ok"])
            self.assertEqual(res["answer"], "北京###上海")
            self.assertIn("总结复核", res["modelName"])
            # Auto-saved into SQLite
            self.assertEqual(self.db.list_questions()["total"], 1)

            # Exact local hit without calling model
            res2 = self.engine.answer_question(
                {"title": "中国的首都是____，最大的城市是____。", "type": "completion"}
            )
            self.assertEqual(res2["source"], "local")

            # Slightly reworded question triggers AI same-question dedup!
            res3 = self.engine.answer_question(
                {"title": "我国的首都是____，最大的城市是____？", "type": "completion"}
            )
            self.assertEqual(res3["source"], "local_same")
            self.assertEqual(res3["answer"], "北京###上海")

    def test_hybrid_tiku_cooperation_priorities(self):
        cfg = self.cfg.load()
        cfg["platforms"][0]["apiKey"] = "sk-test-key"
        cfg["selectedTextModels"] = ["deepseek/deepseek-flash"]
        cfg["engine"]["enabled"] = True
        cfg["engine"]["priority"] = "local_ocs_ai"
        self.cfg.save(cfg)

        tiku = TikuHybrid(ai_engine=self.engine, config_store=self.cfg)
        tiku.config_set({"ai_enabled": True, "ai_priority": "local_ai_only"})
        tiku.init_tiku()
        self.assertFalse(tiku.DISABLE)

        fake_res = ModelCallResult(content='{"answer":"正确"}', model_name="DeepSeek Chat")
        with patch("api.ai.engine.call_model", return_value=fake_res):
            ans = tiku._query({"title": "地球绕太阳转", "type": "judgement", "options": ""})
            self.assertEqual(ans, "正确")
            # Cached in local SQLite now
            self.assertIsNotNone(self.db.find_exact_local_match("地球绕太阳转"))

        # Verify Tiku factory respects explicit ai_enabled=False for backward compatibility
        base_tiku = Tiku()
        base_tiku.config_set({"ai_enabled": False})
        resolved = base_tiku.get_tiku_from_config()
        self.assertTrue(resolved.DISABLE)

    def test_practice_study_graph_and_agent_chat(self):
        cfg = self.cfg.load()
        cfg["platforms"][0]["apiKey"] = "sk-test-key"
        cfg["selectedTextModels"] = ["deepseek/deepseek-flash"]
        self.cfg.save(cfg)

        q = self.db.save_question(
            {
                "question": "下列属于输入设备的是？",
                "options": "A. 键盘\nB. 显示器",
                "questionType": "single",
                "answer": "键盘",
            }
        )
        self.assertTrue(check_practice_answer(q, "键盘"))
        self.assertTrue(check_practice_answer(q, "A"))
        self.assertFalse(check_practice_answer(q, "显示器"))

        subj = self.db.save_subject(name="计算机基础", description="硬件与软件")
        graph_json = json.dumps(
            {
                "nodes": [
                    {"key": "k1", "name": "计算机硬件", "summary": "组成部件", "parentKey": None, "linkedQuestionIds": [q["id"]]},
                    {"key": "k2", "name": "输入输出设备", "summary": "外设", "parentKey": "k1", "linkedQuestionIds": [q["id"]]},
                ],
                "edges": [{"fromKey": "k1", "toKey": "k2", "relation": "包含"}],
            },
            ensure_ascii=False,
        )
        with patch("api.ai.study_ai.call_model", return_value=ModelCallResult(content=graph_json, model_name="DeepSeek")):
            gen = generate_study_graph_with_ai(self.db, self.cfg, subject_id=subj["id"], folder_id=0)
            self.assertEqual(gen["createdNodeCount"], 2)
            self.assertEqual(len(gen["graph"]["nodes"]), 2)
            self.assertGreaterEqual(len(gen["graph"]["edges"]), 1)

        # Practice updates mastery and linked knowledge graph forgetting stage
        rec = self.db.record_practice(question_id=q["id"], user_answer="键盘", is_correct=True)
        self.assertEqual(rec["mastery"], 1)
        node_id = gen["graph"]["nodes"][0]["id"]
        rev = self.db.review_graph_node(node_id, "good")
        self.assertGreaterEqual(rev["mastery"], 1)

        # Agent chat persists messages
        sess = self.db.create_agent_session("复习计划")
        with patch("api.ai.study_ai.call_model", return_value=ModelCallResult(content="建议先复习输入输出设备。", model_name="DeepSeek")):
            reply = chat_with_tutor(
                self.db,
                self.cfg,
                session_id=sess["id"],
                message="帮我制定复习计划",
                subject_id=subj["id"],
            )
            self.assertEqual(len(reply["session"]["messages"]), 2)
            self.assertIn("输入输出设备", reply["reply"]["content"])

    def test_rpc_blueprint_end_to_end(self):
        test_app = Flask(__name__)
        test_app.register_blueprint(
            create_ai_blueprint(lambda: self.db, lambda: self.cfg, lambda: self.engine, lambda: self.server)
        )
        client = test_app.test_client()

        resp = client.post("/api/ai/rpc", json={"action": "config.get", "params": {}})
        self.assertEqual(resp.status_code, 200)
        body = resp.get_json()
        self.assertTrue(body["status"])
        self.assertGreaterEqual(len(body["data"]["config"]["platforms"]), 5)

        resp2 = client.post(
            "/api/ai/rpc",
            json={
                "action": "questions.save",
                "params": {"question": "测试题目", "answer": "测试答案", "questionType": "single"},
            },
        )
        self.assertEqual(resp2.status_code, 200)
        self.assertTrue(resp2.get_json()["status"])

        resp3 = client.post("/api/ai/rpc", json={"action": "unknown.action", "params": {}})
        self.assertEqual(resp3.status_code, 400)

    def test_ollama_disabled_by_default(self):
        cfg = self.cfg.load()
        ollama = next((p for p in cfg["platforms"] if p["id"] == "ollama"), None)
        self.assertIsNotNone(ollama)
        self.assertFalse(ollama["enabled"])
        summary = self.cfg.summary_stats()
        self.assertEqual(summary["configuredPlatforms"], 0)

    def test_agent_chaoxing_tools_and_react_fallback(self):
        cfg = self.cfg.load()
        cfg["platforms"][0]["apiKey"] = "sk-test-key"
        cfg["selectedTextModels"] = ["deepseek/deepseek-flash"]
        self.cfg.save(cfg)

        class FakeChaoxingBridge:
            def __init__(self):
                self.started = []
                self.stopped = []
                self.web_settings = {"speed": 1.0, "jobs": 1, "notopen_action": "retry"}

            def list_courses(self, creds):
                return [
                    {"courseId": "c-101", "title": "高等数学", "teacherfactor": "张老师", "clazzId": "cl-1", "cpi": "1"},
                    {"courseId": "c-102", "title": "大学英语", "teacherfactor": "李老师", "clazzId": "cl-2", "cpi": "2"},
                ]

            def get_course_chapters(self, creds, course_id, course_obj=None):
                return {"totalChapters": 10, "completedChapters": 7, "pendingChapters": 3, "pendingSample": []}

            def start_study(self, creds, *, course_ids, speed=None, jobs=None, notopen_action=None, shutdown_on_complete=False):
                rec = {"task_id": "task-agent-1", "course_ids": course_ids, "speed": speed or 1.0, "jobs": jobs or 1}
                self.started.append(rec)
                return rec

            def get_task_status(self, username, task_id=None, log_limit=15):
                return {"hasTask": True, "taskId": task_id or "task-agent-1", "status": {"status": "running", "progress": 1, "total": 2}}

            def stop_task(self, username, task_id=None):
                self.stopped.append(task_id or "task-agent-1")
                return {"task_id": task_id or "task-agent-1", "state": "stopping"}

            def get_web_settings(self, username=None):
                return dict(self.web_settings)

            def update_web_settings(self, patch):
                self.web_settings.update(patch)
                return dict(self.web_settings)

        bridge = FakeChaoxingBridge()
        test_app = Flask(__name__)
        test_app.register_blueprint(
            create_ai_blueprint(
                lambda: self.db,
                lambda: self.cfg,
                lambda: self.engine,
                lambda: self.server,
                get_chaoxing_bridge=lambda: bridge,
            )
        )
        client = test_app.test_client()

        # 1) Native multi-step tool calling: list courses -> start study by fuzzy name -> final reply
        native_responses = iter([
            ModelCallResult(
                content="",
                model_name="DeepSeek Chat",
                tool_calls=[{"id": "call_1", "name": "chaoxing_list_courses", "arguments": {}}],
            ),
            ModelCallResult(
                content="",
                model_name="DeepSeek Chat",
                tool_calls=[{
                    "id": "call_2",
                    "name": "chaoxing_start_study",
                    "arguments": {"course_ids": ["高等数学"], "speed": 1.5},
                }],
            ),
            ModelCallResult(
                content="已为您启动《高等数学》1.5倍速刷课任务（task-agent-1）。",
                model_name="DeepSeek Chat",
            ),
        ])
        with patch("api.ai.study_ai.call_model", side_effect=lambda *a, **kw: next(native_responses)):
            resp = client.post(
                "/api/ai/rpc",
                json={
                    "action": "agent.chat",
                    "params": {
                        "message": "帮我以 1.5 倍速刷高等数学",
                        "enableTools": True,
                        "autoApproveLowRisk": True,
                        "chaoxing": {"username": "13800138000", "password": "", "use_cookies": True},
                    },
                },
            )
            self.assertEqual(resp.status_code, 200)
            payload = resp.get_json()
            self.assertTrue(payload["status"])
            data = payload["data"]
            self.assertEqual(len(data["toolCalls"]), 2)
            self.assertEqual(data["toolCalls"][1]["name"], "chaoxing_start_study")
            self.assertTrue(data["toolCalls"][1]["ok"])
            self.assertEqual(bridge.started[0]["course_ids"], ["c-101"])
            self.assertEqual(bridge.started[0]["speed"], 1.5)
            self.assertTrue(any(e["type"] == "task_started" and e["taskId"] == "task-agent-1" for e in data["uiEffects"]))

        # 2) Automatic ReAct fallback when model/gateway rejects native tools with HTTP 400
        react_calls = []

        def fake_react_caller(*args, **kwargs):
            react_calls.append(kwargs.get("tools"))
            if kwargs.get("tools"):
                raise ModelCallError("HTTP 400: tools parameter unsupported", status_code=400, retryable=False)
            if len(react_calls) == 2:
                return ModelCallResult(
                    content='<tool_call>{"name":"chaoxing_update_settings","arguments":{"ai_enabled":true,"speed":2.0}}</tool_call>',
                    model_name="Reasoner",
                )
            return ModelCallResult(content="已将刷课倍速设为 2.0 并开启 AI 协同。", model_name="Reasoner")

        with patch("api.ai.study_ai.call_model", side_effect=fake_react_caller):
            res = chat_with_tutor(
                self.db,
                self.cfg,
                session_id="",
                message="打开 AI 协同并把默认倍速改成 2 倍",
                enable_tools=True,
                engine=self.engine,
                chaoxing_bridge=bridge,
                chaoxing_ctx={"username": "13800138000", "use_cookies": True},
            )
            self.assertEqual(bridge.web_settings["speed"], 2.0)
            self.assertTrue(self.cfg.load()["engine"]["enabled"])
            self.assertEqual(len(res["toolCalls"]), 1)
            self.assertEqual(res["toolCalls"][0]["name"], "chaoxing_update_settings")
            self.assertTrue(any(e["type"] == "config_changed" for e in res["uiEffects"]))

        # 3) Unauthenticated Chaoxing tool call fails gracefully without crashing
        unauth_responses = iter([
            ModelCallResult(
                content="",
                model_name="DeepSeek Chat",
                tool_calls=[{"id": "c_u1", "name": "chaoxing_list_courses", "arguments": {}}],
            ),
            ModelCallResult(content="请先登录超星学习通账号。", model_name="DeepSeek Chat"),
        ])
        with patch("api.ai.study_ai.call_model", side_effect=lambda *a, **kw: next(unauth_responses)):
            res_unauth = chat_with_tutor(
                self.db,
                self.cfg,
                session_id="",
                message="看看我的课程",
                enable_tools=True,
                chaoxing_bridge=bridge,
                chaoxing_ctx=None,
            )
            self.assertFalse(res_unauth["toolCalls"][0]["ok"])
            self.assertIn("尚未登录", res_unauth["toolCalls"][0]["summary"])

    def test_agent_study_tools_dedup_parallel_coercion_and_anthropic_merge(self):
        from api.ai.agent_tools import _extract_react_tool_calls, execute_agent_tool, run_agent_loop
        from api.ai.llm import _to_anthropic_payload

        cfg = self.cfg.load()
        cfg["platforms"][0]["apiKey"] = "sk-test-key"
        cfg["selectedTextModels"] = ["deepseek/deepseek-flash"]
        self.cfg.save(cfg)

        # Seed question, pending correction, practice history, and knowledge graph
        q1 = self.db.save_question({
            "question": "OSI 模型共有多少层？",
            "options": "A. 5层\nB. 7层",
            "questionType": "single",
            "answer": "6层",
            "isPendingCorrection": True,
        })
        self.db.record_practice(question_id=q1["id"], user_answer="5层", is_correct=False)
        subj = self.db.save_subject(name="计算机网络", description="网络协议栈")
        node = self.db.save_graph_node({"subjectId": subj["id"], "name": "OSI七层模型", "summary": "物理层到应用层"})
        self.db.link_question_node(q1["id"], node["id"])

        # 1) Direct execution of new AI study/bank/graph tools
        ov, _ = execute_agent_tool("ai_get_study_overview", {}, db=self.db, config_store=self.cfg)
        self.assertTrue(ov["ok"])
        self.assertEqual(len(ov["subjects"]), 1)
        self.assertGreaterEqual(len(ov["dueNodes"]), 1)

        kg, _ = execute_agent_tool("ai_get_knowledge_graph", {"subject_name": "网络"}, db=self.db, config_store=self.cfg)
        self.assertTrue(kg["ok"])
        self.assertEqual(kg["subject"]["name"], "计算机网络")
        self.assertEqual(kg["nodeCount"], 1)

        rev, rev_eff = execute_agent_tool(
            "ai_review_knowledge_node", {"node_id": str(node["id"]), "quality": "good"}, db=self.db, config_store=self.cfg
        )
        self.assertTrue(rev["ok"])
        self.assertGreaterEqual(rev["mastery"], 1)
        self.assertTrue(any(e["type"] == "graph_changed" for e in rev_eff))

        corr, corr_eff = execute_agent_tool(
            "ai_correct_question",
            {"question_id": str(q1["id"]), "answer": "7层", "explanation": "物理层至应用层共7层", "pending": "false"},
            db=self.db,
            config_store=self.cfg,
        )
        self.assertTrue(corr["ok"])
        self.assertEqual(corr["answer"], "7层")
        self.assertFalse(corr["pendingCorrection"])
        self.assertTrue(any(e["type"] == "bank_changed" for e in corr_eff))

        pstats, _ = execute_agent_tool("ai_practice_stats", {"mode": "wrong", "limit": "5"}, db=self.db, config_store=self.cfg)
        self.assertTrue(pstats["ok"])
        self.assertEqual(pstats["total"], 1)
        self.assertEqual(len(pstats["weakQuestions"]), 1)

        # 2) Nested JSON & fenced tool_call parsing + Anthropic consecutive user message merging
        nested_text = '<tool_call>{"name":"chaoxing_start_study","arguments":{"course_ids":["c1"],"meta":{"k":1}}}</tool_call>'
        parsed_nested = _extract_react_tool_calls(nested_text)
        self.assertEqual(len(parsed_nested), 1)
        self.assertEqual(parsed_nested[0]["arguments"]["meta"]["k"], 1)

        fenced_text = '```tool_call\n{"name":"ai_get_study_overview","arguments":{}}\n```'
        parsed_fenced = _extract_react_tool_calls(fenced_text)
        self.assertEqual(len(parsed_fenced), 1)
        self.assertEqual(parsed_fenced[0]["name"], "ai_get_study_overview")

        _, anth_msgs = _to_anthropic_payload([
            {"role": "system", "content": "sys"},
            {"role": "user", "content": "first"},
            {"role": "user", "content": "second"},
        ])
        self.assertEqual(len(anth_msgs), 1)
        self.assertEqual(anth_msgs[0]["role"], "user")
        self.assertEqual(len(anth_msgs[0]["content"]), 2)

        # 3) Parallel read-only execution + deduplication cache + empty-content fallback synthesis
        list_calls = {"count": 0}

        class CountingBridge:
            def __init__(self):
                self.web_settings = {"speed": 1.0, "jobs": 1, "notopen_action": "retry", "selectedCourseIds": ["c-1"]}

            def list_courses(self, creds):
                list_calls["count"] += 1
                return [{"courseId": "c-1", "title": "高等数学", "clazzId": "cl-1", "cpi": "1"}]

            def get_web_settings(self, username=None):
                return dict(self.web_settings)

            def update_web_settings(self, patch):
                self.web_settings.update(patch)
                return dict(self.web_settings)

            def resume_task(self, creds, task_id=None):
                return {"task_id": task_id or "task-resumed-1", "status": "running"}

        cbridge = CountingBridge()
        # Verify string coercion in chaoxing_update_settings
        upd, _ = execute_agent_tool(
            "chaoxing_update_settings",
            {"speed": "1.5", "jobs": "4", "ai_enabled": "true"},
            db=self.db,
            config_store=self.cfg,
            chaoxing_bridge=cbridge,
        )
        self.assertTrue(upd["ok"])
        self.assertEqual(cbridge.web_settings["speed"], 1.5)
        self.assertEqual(cbridge.web_settings["jobs"], 4)
        self.assertTrue(self.cfg.load()["engine"]["enabled"])

        # Verify resume_task tool
        resumed, res_eff = execute_agent_tool(
            "chaoxing_resume_task",
            {},
            db=self.db,
            config_store=self.cfg,
            chaoxing_bridge=cbridge,
            chaoxing_ctx={"username": "13800138000", "use_cookies": True},
        )
        self.assertTrue(resumed["ok"])
        self.assertTrue(any(e["type"] == "task_started" and e["taskId"] == "task-resumed-1" for e in res_eff))

        # Parallel read-only calls + repeated read-only dedup + empty final text fallback
        seq = iter([
            ModelCallResult(
                content="",
                model_name="DeepSeek",
                tool_calls=[
                    {"id": "p1", "name": "chaoxing_list_courses", "arguments": {}},
                    {"id": "p2", "name": "ai_get_study_overview", "arguments": {}},
                ],
            ),
            ModelCallResult(
                content="",
                model_name="DeepSeek",
                tool_calls=[
                    {"id": "p3", "name": "chaoxing_list_courses", "arguments": {}},
                ],
            ),
            ModelCallResult(content="", model_name="DeepSeek"),
        ])
        plat, mod = self.cfg.resolve_agent_model()
        final_res, trace, _ = run_agent_loop(
            plat,
            mod,
            [{"role": "user", "content": "查一下"}],
            db=self.db,
            config_store=self.cfg,
            chaoxing_bridge=cbridge,
            chaoxing_ctx={"username": "13800138000", "use_cookies": True},
            llm_caller=lambda *a, **kw: next(seq),
        )
        # list_courses was requested twice, executed only ONCE thanks to read-only dedup cache
        self.assertEqual(list_calls["count"], 1)
        self.assertEqual(len(trace), 3)
        self.assertIn("已完成以下工具操作", final_res.content)

    def test_agent_memory_regenerate_rename_and_async_runs(self):
        import time

        cfg = self.cfg.load()
        cfg["platforms"][0]["apiKey"] = "sk-test-key"
        cfg["selectedTextModels"] = ["deepseek/deepseek-flash"]
        self.cfg.save(cfg)

        test_app = Flask(__name__)
        test_app.register_blueprint(
            create_ai_blueprint(lambda: self.db, lambda: self.cfg, lambda: self.engine, lambda: self.server)
        )
        client = test_app.test_client()

        seen_prompts = []

        def fake_llm(platform, model, messages, **kwargs):
            seen_prompts.append(messages)
            if len(seen_prompts) == 1:
                return ModelCallResult(
                    content="",
                    model_name="DeepSeek",
                    tool_calls=[{"id": "t1", "name": "ai_get_study_overview", "arguments": {}}],
                )
            if len(seen_prompts) == 2:
                return ModelCallResult(content="第一版回复内容", model_name="DeepSeek")
            return ModelCallResult(content="第二版重新生成回复", model_name="DeepSeek")

        with patch("api.ai.study_ai.call_model", side_effect=fake_llm):
            # Start async run & poll to completion
            r_start = client.post(
                "/api/ai/rpc",
                json={"action": "agent.chat.start", "params": {"message": "看看我的学习总览", "enableTools": True}},
            )
            self.assertEqual(r_start.status_code, 200)
            run_id = r_start.get_json()["data"]["runId"]

            final_snap = None
            for _ in range(50):
                r_poll = client.post("/api/ai/rpc", json={"action": "agent.chat.poll", "params": {"runId": run_id}})
                snap = r_poll.get_json()["data"]
                if snap["status"] != "running":
                    final_snap = snap
                    break
                time.sleep(0.02)
            self.assertIsNotNone(final_snap)
            self.assertEqual(final_snap["status"], "completed")
            sess_id = final_snap["result"]["session"]["id"]
            self.assertEqual(final_snap["result"]["reply"]["content"], "第一版回复内容")

            # Follow-up turn includes tool memory in history
            r_turn2 = client.post(
                "/api/ai/rpc",
                json={"action": "agent.chat", "params": {"sessionId": sess_id, "message": "再总结一下", "enableTools": False}},
            )
            self.assertEqual(r_turn2.status_code, 200)
            history_joined = "\n".join(m["content"] for m in seen_prompts[-1] if m["role"] == "assistant")
            self.assertIn("ai_get_study_overview", history_joined)

            # Regenerate replaces trailing assistant message without duplicating user message
            before_count = len(self.db.get_agent_session(sess_id)["messages"])
            r_regen = client.post(
                "/api/ai/rpc",
                json={"action": "agent.chat", "params": {"sessionId": sess_id, "regenerate": True, "enableTools": False}},
            )
            self.assertEqual(r_regen.status_code, 200)
            after_msgs = r_regen.get_json()["data"]["session"]["messages"]
            self.assertEqual(len(after_msgs), before_count)
            self.assertEqual(after_msgs[-1]["content"], "第二版重新生成回复")

        # Session rename & clear
        r_ren = client.post(
            "/api/ai/rpc",
            json={"action": "agent.sessions.rename", "params": {"id": sess_id, "title": "期中复习总览"}},
        )
        self.assertEqual(r_ren.status_code, 200)
        self.assertEqual(r_ren.get_json()["data"]["title"], "期中复习总览")

        r_clr = client.post(
            "/api/ai/rpc",
            json={"action": "agent.sessions.clear", "params": {"id": sess_id}},
        )
        self.assertEqual(r_clr.status_code, 200)
        self.assertEqual(r_clr.get_json()["data"]["messages"], [])

    def test_web_config_and_ai_engine_single_source_of_truth(self):
        import app as web_app
        from api import web_tasks

        web_cfg_path = os.path.join(self.tmpdir.name, "web_config.json")
        with (
            patch.object(web_app, "CONFIG_FILE", web_cfg_path),
            patch.object(web_app, "get_ai_config", return_value=self.cfg),
            patch("api.ai.get_ai_config", return_value=self.cfg),
        ):
            client = web_app.app.test_client()

            # 0) Legacy one-time migration when ai_config.json does not yet exist
            web_app.save_web_config({
                "settings": {
                    "speed": 1.25,
                    "tiku_config": {
                        "submit": "save",
                        "ai_enabled": True,
                        "ai_priority": "local_ai_ocs",
                    },
                }
            })
            self.assertFalse(os.path.isfile(self.cfg_path))
            migrated_res = client.get("/api/config").get_json()["data"]
            self.assertTrue(os.path.isfile(self.cfg_path))
            self.assertEqual(migrated_res["aiEngine"], {"enabled": True, "priority": "local_ai_ocs"})
            self.assertTrue(migrated_res["settings"]["tiku_config"]["ai_enabled"])
            self.assertEqual(migrated_res["settings"]["tiku_config"]["ai_priority"], "local_ai_ocs")
            self.assertTrue(self.cfg.load()["engine"]["enabled"])
            self.assertEqual(self.cfg.load()["engine"]["priority"], "local_ai_ocs")

            # 1) Outer POST /api/config delegates ai_enabled & ai_priority to ai_config.json
            #    and does NOT persist duplicate copies in web_config.json
            resp = client.post(
                "/api/config",
                json={
                    "settings": {
                        "speed": 1.5,
                        "tiku_config": {
                            "submit": "review",
                            "ai_enabled": True,
                            "ai_priority": "local_ai_only",
                        },
                    }
                },
            )
            self.assertEqual(resp.status_code, 200)
            ai_cfg = self.cfg.load()
            self.assertTrue(ai_cfg["engine"]["enabled"])
            self.assertEqual(ai_cfg["engine"]["priority"], "local_ai_only")
            stored_web = web_app.load_web_config()
            self.assertEqual(stored_web["settings"]["tiku_config"].get("submit"), "review")
            self.assertNotIn("ai_enabled", stored_web["settings"]["tiku_config"])
            self.assertNotIn("ai_priority", stored_web["settings"]["tiku_config"])

            # 2) Inner AI RPC config.save writes ai_config.json only; GET /api/config dynamically merges it
            test_ai_app = Flask(__name__)
            test_ai_app.register_blueprint(
                create_ai_blueprint(
                    lambda: self.db,
                    lambda: self.cfg,
                    lambda: self.engine,
                    lambda: self.server,
                    get_chaoxing_bridge=lambda: web_app.chaoxing_agent_bridge,
                )
            )
            ai_client = test_ai_app.test_client()
            ai_cfg["engine"]["enabled"] = False
            ai_cfg["engine"]["priority"] = "local_ai_ocs"
            resp_save = ai_client.post(
                "/api/ai/rpc",
                json={"action": "config.save", "params": {"config": ai_cfg}},
            )
            self.assertEqual(resp_save.status_code, 200)

            saved_web = web_app.load_web_config()
            self.assertNotIn("ai_enabled", saved_web["settings"]["tiku_config"])
            self.assertNotIn("ai_priority", saved_web["settings"]["tiku_config"])
            get_after_save = client.get("/api/config").get_json()["data"]
            self.assertEqual(get_after_save["aiEngine"], {"enabled": False, "priority": "local_ai_ocs"})
            self.assertFalse(get_after_save["settings"]["tiku_config"]["ai_enabled"])
            self.assertEqual(get_after_save["settings"]["tiku_config"]["ai_priority"], "local_ai_ocs")

            # 3) Outer GET /api/config reflects ai_config.json even if web_config.json has stale legacy fields
            web_app.save_web_config({
                "settings": {
                    "speed": 1.5,
                    "tiku_config": {"submit": "review", "ai_enabled": False, "ai_priority": "local_ai_only"},
                }
            })
            self.cfg.update({"engine": {"enabled": True, "priority": "ocs_only"}})
            get_res = client.get("/api/config").get_json()["data"]
            self.assertEqual(get_res["aiEngine"], {"enabled": True, "priority": "ocs_only"})
            self.assertTrue(get_res["settings"]["tiku_config"]["ai_enabled"])
            self.assertEqual(get_res["settings"]["tiku_config"]["ai_priority"], "ocs_only")

            # 4) Homework tiku resolution ignores stale legacy AI fields from web_config.json
            hw_tiku = web_tasks.resolve_homework_tiku_config({}, load_web_config_fn=web_app.load_web_config)
            self.assertEqual(hw_tiku.get("submit"), "review")
            self.assertNotIn("ai_enabled", hw_tiku)
            self.assertNotIn("ai_priority", hw_tiku)
            hw_override = web_tasks.resolve_homework_tiku_config(
                {"tiku_config": {"ai_enabled": True}},
                load_web_config_fn=web_app.load_web_config,
            )
            self.assertTrue(hw_override["ai_enabled"])

    def test_phase1_usage_accumulation_cancel_memory_and_adaptive_native_tools(self):
        import threading
        import time
        from api.ai.agent_runs import AgentRunManager
        from api.ai.agent_tools import run_agent_loop

        cfg = self.cfg.load()
        cfg["platforms"][0]["apiKey"] = "sk-test-key"
        cfg["selectedTextModels"] = ["deepseek/deepseek-flash"]
        self.cfg.save(cfg)

        # 1) Multi-step token usage accumulation across OpenAI / Anthropic / Responses schemas
        usage_seq = iter([
            ModelCallResult(
                content="",
                model_name="DeepSeek",
                tool_calls=[{"id": "u1", "name": "ai_get_study_overview", "arguments": {}}],
                usage={"prompt_tokens": 120, "completion_tokens": 30, "total_tokens": 150},
            ),
            ModelCallResult(
                content="学习总览已汇总完毕。",
                model_name="DeepSeek",
                usage={"input_tokens": 200, "output_tokens": 80},
            ),
        ])
        with patch("api.ai.study_ai.call_model", side_effect=lambda *a, **kw: next(usage_seq)):
            reply = chat_with_tutor(
                self.db,
                self.cfg,
                session_id="",
                message="看看学习总览",
                enable_tools=True,
            )
            self.assertEqual(
                reply["reply"]["usage"],
                {"promptTokens": 320, "completionTokens": 110, "totalTokens": 430},
            )

        # 2) Cancel propagation interrupts in-flight llm_caller cleanly via AgentRunManager
        manager = AgentRunManager()
        started_ev = threading.Event()

        def blocking_llm(platform, model, messages, **kwargs):
            cancel_check = kwargs.get("cancel_check")
            self.assertIsNotNone(cancel_check)
            started_ev.set()
            for _ in range(100):
                if cancel_check():
                    raise ModelCallError("任务已取消", retryable=False)
                time.sleep(0.01)
            return ModelCallResult(content="should not finish", model_name="DeepSeek")

        with patch("api.ai.study_ai.call_model", side_effect=blocking_llm):
            run_info = manager.start_run(
                lambda on_event=None, cancel_event=None: chat_with_tutor(
                    self.db,
                    self.cfg,
                    session_id="",
                    message="长耗时请求",
                    enable_tools=True,
                    on_event=on_event,
                    cancel_event=cancel_event,
                )
            )
            self.assertTrue(started_ev.wait(timeout=2.0))
            cancelled_snap = manager.cancel_run(run_info["runId"])
            self.assertEqual(cancelled_snap["status"], "cancelled")
            time.sleep(0.05)
            polled = manager.poll_run(run_info["runId"])
            self.assertEqual(polled["status"], "cancelled")

        # 3) Rich multi-turn tool memory note extracts courses, questionId, subjectId, nodeId
        memory = _format_tool_memory_note([
            {
                "name": "chaoxing_list_courses",
                "ok": True,
                "summary": "获取到 2 门课程",
                "resultPreview": json.dumps({
                    "ok": True,
                    "courses": [
                        {"courseId": "c-101", "title": "高等数学"},
                        {"courseId": "c-102", "title": "大学英语"},
                    ],
                }, ensure_ascii=False),
            },
            {
                "name": "ai_save_question",
                "ok": True,
                "summary": "已入库（ID #42）",
                "resultPreview": json.dumps({"ok": True, "id": 42}, ensure_ascii=False),
            },
            {
                "name": "ai_get_knowledge_graph",
                "ok": True,
                "summary": "《计网》共 1 个知识点",
                "resultPreview": json.dumps({
                    "ok": True,
                    "subject": {"id": 7, "name": "计算机网络"},
                    "nodes": [{"id": 99, "name": "TCP三次握手"}],
                }, ensure_ascii=False),
            },
        ])
        self.assertIn("高等数学(c-101)", memory)
        self.assertIn("大学英语(c-102)", memory)
        self.assertIn("questionId=42", memory)
        self.assertIn("subjectId=7", memory)
        self.assertIn("nodeId=99", memory)

        # 4) Adaptive native tool probing for reasoner models: tries native first, caches failure
        clear_native_tool_capability_cache()
        plat = cfg["platforms"][0]
        reasoner_model = next(m for m in plat["models"] if m["modelId"] == "deepseek-v4-pro")
        probe_log = []

        def probe_caller(p, m, msgs, **kwargs):
            has_tools = bool(kwargs.get("tools"))
            probe_log.append(has_tools)
            if has_tools:
                raise ModelCallError("HTTP 400: tool calling unsupported", status_code=400, retryable=False)
            return ModelCallResult(content="直接回复", model_name="DeepSeek V4 Pro")

        run_agent_loop(
            plat,
            reasoner_model,
            [{"role": "user", "content": "第一轮"}],
            db=self.db,
            config_store=self.cfg,
            llm_caller=probe_caller,
        )
        # First turn probed native (True), then fell back to ReAct (False)
        self.assertEqual(probe_log, [True, False])
        self.assertIn(("deepseek", "deepseek-v4-pro"), _NATIVE_TOOL_UNSUPPORTED)

        # Second turn skips native probe directly
        probe_log.clear()
        run_agent_loop(
            plat,
            reasoner_model,
            [{"role": "user", "content": "第二轮"}],
            db=self.db,
            config_store=self.cfg,
            llm_caller=probe_caller,
        )
        self.assertEqual(probe_log, [False])

    def test_phase2_streaming_poll_multimodal_images_and_approval_gate(self):
        import threading
        import time
        from api.ai.agent_runs import AgentRunManager

        cfg = self.cfg.load()
        cfg["platforms"][0]["apiKey"] = "sk-deepseek"
        cfg["platforms"][1]["apiKey"] = "sk-openai"
        cfg["selectedTextModels"] = ["deepseek/deepseek-v4-pro"]
        cfg["selectedVisionModel"] = "openai/gpt-6.2-sol"
        self.cfg.save(cfg)

        class ApprovalBridge:
            def __init__(self):
                self.started = []
                self.stopped = []

            def list_courses(self, creds):
                return [{"courseId": "c-1", "title": "高等数学", "clazzId": "cl-1", "cpi": "1"}]

            def start_study(self, creds, **kwargs):
                self.started.append(kwargs)
                return {"task_id": "task-approved-1", "speed": kwargs.get("speed") or 1.0, "jobs": 1}

            def stop_task(self, username, task_id=None):
                self.stopped.append(task_id or "active")
                return {"task_id": task_id or "active", "state": "stopping"}

        bridge = ApprovalBridge()
        test_app = Flask(__name__)
        test_app.register_blueprint(
            create_ai_blueprint(
                lambda: self.db,
                lambda: self.cfg,
                lambda: self.engine,
                lambda: self.server,
                get_chaoxing_bridge=lambda: bridge,
            )
        )
        client = test_app.test_client()

        # 1) Live streaming deltas observed via agent.chat.poll
        chunk_gate = threading.Event()
        finish_gate = threading.Event()

        def streaming_llm(platform, model, messages, **kwargs):
            on_delta = kwargs.get("on_delta")
            if on_delta:
                on_delta("reasoning", "正在推导...")
                on_delta("text", "第一句。")
                chunk_gate.set()
                finish_gate.wait(timeout=2.0)
                on_delta("text", "第二句。")
            return ModelCallResult(content="第一句。第二句。", reasoning="正在推导...", model_name="DeepSeek")

        with patch("api.ai.study_ai.call_model", side_effect=streaming_llm):
            r_start = client.post(
                "/api/ai/rpc",
                json={"action": "agent.chat.start", "params": {"message": "流式测试", "enableTools": False}},
            )
            run_id = r_start.get_json()["data"]["runId"]
            self.assertTrue(chunk_gate.wait(timeout=2.0))

            poll1 = client.post(
                "/api/ai/rpc",
                json={"action": "agent.chat.poll", "params": {"runId": run_id, "contentOffset": 0, "reasoningOffset": 0}},
            ).get_json()["data"]
            self.assertEqual(poll1["streamContentDelta"], "第一句。")
            self.assertEqual(poll1["streamReasoningDelta"], "正在推导...")
            self.assertEqual(poll1["phase"], "streaming")

            finish_gate.set()
            final_snap = None
            for _ in range(50):
                p = client.post(
                    "/api/ai/rpc",
                    json={"action": "agent.chat.poll", "params": {"runId": run_id, "contentOffset": poll1["streamContentLength"]}},
                ).get_json()["data"]
                if p["status"] != "running":
                    final_snap = p
                    break
                time.sleep(0.02)
            self.assertIsNotNone(final_snap)
            self.assertEqual(final_snap["status"], "completed")
            self.assertEqual(final_snap["streamContentDelta"], "第二句。")

        # 2) Multimodal images: valid data URL accepted, non-vision routes via vision model, SQLite stores no base64
        tiny_png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
        seen_calls = []

        def vision_aware_llm(platform, model, messages, **kwargs):
            seen_calls.append((model["modelId"], messages))
            if model["modelId"] == "gpt-6.2-sol":
                return ModelCallResult(content="图片题目：求 sin(x) 的导数", model_name="GPT-6.2 Sol")
            return ModelCallResult(content="sin(x) 的导数是 cos(x)。", model_name="DeepSeek V4 Pro")

        with patch("api.ai.study_ai.call_model", side_effect=vision_aware_llm):
            r_img = client.post(
                "/api/ai/rpc",
                json={
                    "action": "agent.chat",
                    "params": {
                        "message": "帮我讲解这道截图题",
                        "images": [tiny_png],
                        "enableTools": True,
                    },
                },
            )
            self.assertEqual(r_img.status_code, 200)
            body = r_img.get_json()
            self.assertTrue(body["status"])
            # First call extracted image via configured vision model GPT-6.2 Sol, second answered with DeepSeek
            self.assertEqual(seen_calls[0][0], "gpt-6.2-sol")
            self.assertEqual(seen_calls[0][1][0]["images"], [tiny_png])
            self.assertEqual(seen_calls[1][0], "deepseek-v4-pro")
            self.assertIn("图片内容识别结果", seen_calls[1][1][-1]["content"])
            # Session persisted in SQLite contains imageCount=1 and NO raw base64 data URL
            saved_sess = self.db.get_agent_session(body["data"]["session"]["id"])
            user_msg = saved_sess["messages"][0]
            self.assertEqual(user_msg["imageCount"], 1)
            self.assertNotIn("base64,", json.dumps(saved_sess, ensure_ascii=False))

        # Invalid image URL & >3 images rejected with HTTP 400
        r_bad_url = client.post(
            "/api/ai/rpc",
            json={"action": "agent.chat", "params": {"message": "图", "images": ["https://evil.example/a.png"]}},
        )
        self.assertEqual(r_bad_url.status_code, 400)
        r_too_many = client.post(
            "/api/ai/rpc",
            json={"action": "agent.chat", "params": {"message": "图", "images": [tiny_png] * 4}},
        )
        self.assertEqual(r_too_many.status_code, 400)

        # 3) High-risk tool approval gate: approve & reject over RPC + timeout fail-closed
        approval_seq = iter([
            ModelCallResult(
                content="",
                model_name="DeepSeek",
                tool_calls=[{
                    "id": "hi_1",
                    "name": "chaoxing_start_study",
                    "arguments": {"course_ids": ["高等数学"], "shutdown_on_complete": True},
                }],
            ),
            ModelCallResult(content="已按您的确认拒绝，未启动自动关机刷课。", model_name="DeepSeek"),
        ])
        with patch("api.ai.study_ai.call_model", side_effect=lambda *a, **kw: next(approval_seq)):
            r_start_ap = client.post(
                "/api/ai/rpc",
                json={
                    "action": "agent.chat.start",
                    "params": {
                        "message": "刷高数并自动关机",
                        "enableTools": True,
                        "autoApproveLowRisk": True,  # shutdown_on_complete=True MUST STILL require confirmation!
                        "chaoxing": {"username": "13800138000", "use_cookies": True},
                    },
                },
            )
            ap_run_id = r_start_ap.get_json()["data"]["runId"]
            waiting_snap = None
            for _ in range(80):
                snap = client.post("/api/ai/rpc", json={"action": "agent.chat.poll", "params": {"runId": ap_run_id}}).get_json()["data"]
                if snap.get("phase") == "waiting_approval":
                    waiting_snap = snap
                    break
                time.sleep(0.02)
            self.assertIsNotNone(waiting_snap)
            approval_id = waiting_snap["pendingApproval"]["approvalId"]
            self.assertEqual(waiting_snap["pendingApproval"]["risk"], "high")

            # Reject it via RPC
            r_rej = client.post(
                "/api/ai/rpc",
                json={"action": "agent.chat.approve", "params": {"runId": ap_run_id, "approvalId": approval_id, "approved": False}},
            )
            self.assertEqual(r_rej.status_code, 200)
            done_snap = None
            for _ in range(80):
                snap = client.post("/api/ai/rpc", json={"action": "agent.chat.poll", "params": {"runId": ap_run_id}}).get_json()["data"]
                if snap["status"] != "running":
                    done_snap = snap
                    break
                time.sleep(0.02)
            self.assertEqual(done_snap["status"], "completed")
            self.assertEqual(len(bridge.started), 0)
            self.assertTrue(done_snap["result"]["toolCalls"][0]["rejected"])

        # Timeout fails closed (never executes tool)
        fast_mgr = AgentRunManager(approval_timeout=0.08)
        timeout_seq = iter([
            ModelCallResult(
                content="",
                model_name="DeepSeek",
                tool_calls=[{"id": "st_1", "name": "chaoxing_stop_task", "arguments": {}}],
            ),
            ModelCallResult(content="超时未确认，已取消停止操作。", model_name="DeepSeek"),
        ])
        with patch("api.ai.study_ai.call_model", side_effect=lambda *a, **kw: next(timeout_seq)):
            trun = fast_mgr.start_run(
                lambda on_event=None, cancel_event=None, approval_gate=None: chat_with_tutor(
                    self.db,
                    self.cfg,
                    session_id="",
                    message="停止刷课",
                    enable_tools=True,
                    chaoxing_bridge=bridge,
                    chaoxing_ctx={"username": "13800138000", "use_cookies": True},
                    on_event=on_event,
                    cancel_event=cancel_event,
                    approval_gate=approval_gate,
                )
            )
            t_done = None
            for _ in range(80):
                snap = fast_mgr.poll_run(trun["runId"])
                if snap["status"] != "running":
                    t_done = snap
                    break
                time.sleep(0.02)
            self.assertEqual(t_done["status"], "completed")
            self.assertEqual(len(bridge.stopped), 0)
            self.assertTrue(t_done["result"]["toolCalls"][0]["rejected"])

    def test_phase4_long_session_summary_compression_truncate_edit_and_delete_rpc(self):
        cfg = self.cfg.load()
        cfg["platforms"][0]["apiKey"] = "sk-test-key"
        cfg["selectedTextModels"] = ["deepseek/deepseek-flash"]
        self.cfg.save(cfg)

        test_app = Flask(__name__)
        test_app.register_blueprint(
            create_ai_blueprint(lambda: self.db, lambda: self.cfg, lambda: self.engine, lambda: self.server)
        )
        client = test_app.test_client()

        # 1) Long session (>16000 chars) compresses dropped early turns into summary & injects into system prompt
        sess = self.db.create_agent_session("长复习会话")
        long_history = [
            {"role": "user", "content": "早期问题：高等数学极限定义 " + ("A" * 5000)},
            {"role": "assistant", "content": "早期解答：ε-δ 语言定义 " + ("B" * 5000)},
            {"role": "user", "content": "中期问题：洛必达法则 " + ("C" * 5000)},
            {"role": "assistant", "content": "中期解答：0/0 与 ∞/∞ 型 " + ("D" * 5000)},
            {"role": "user", "content": "最近问题：泰勒展开"},
            {"role": "assistant", "content": "最近解答：麦克劳林公式"},
            {"role": "user", "content": "继续追问"},
            {"role": "assistant", "content": "好的，我们继续看余项。"},
        ]
        self.db.update_agent_session(sess["id"], long_history)

        captured_prompts = []

        def fake_summary_and_chat(platform, model, messages, **kwargs):
            captured_prompts.append(messages)
            if len(messages) == 1 and "学习背景摘要" in messages[0]["content"]:
                return ModelCallResult(content="学生正在复习高等数学，已完成极限定义与洛必达法则。", model_name="DeepSeek")
            return ModelCallResult(content="接下来学习拉格朗日余项。", model_name="DeepSeek")

        with patch("api.ai.study_ai.call_model", side_effect=fake_summary_and_chat):
            r_long = client.post(
                "/api/ai/rpc",
                json={
                    "action": "agent.chat",
                    "params": {"sessionId": sess["id"], "message": "讲一下余项", "enableTools": False},
                },
            )
            self.assertEqual(r_long.status_code, 200)
            data = r_long.get_json()["data"]
            self.assertIn("高等数学", data["session"]["summary"])
            # Second call is main chat; its system prompt must include the compressed summary
            self.assertEqual(len(captured_prompts), 2)
            self.assertIn("早期对话学习背景摘要", captured_prompts[1][0]["content"])
            self.assertIn("洛必达法则", captured_prompts[1][0]["content"])

        # 2) Edit & resend historical message via truncateFromIndex
        with patch("api.ai.study_ai.call_model", return_value=ModelCallResult(content="已按修改后的问题重新解答。", model_name="DeepSeek")):
            r_edit = client.post(
                "/api/ai/rpc",
                json={
                    "action": "agent.chat",
                    "params": {
                        "sessionId": sess["id"],
                        "message": "改问：先讲微积分基本定理",
                        "truncateFromIndex": 2,
                        "enableTools": False,
                    },
                },
            )
            self.assertEqual(r_edit.status_code, 200)
            edited_msgs = r_edit.get_json()["data"]["session"]["messages"]
            self.assertEqual(len(edited_msgs), 4)
            self.assertEqual(edited_msgs[2]["content"], "改问：先讲微积分基本定理")
            self.assertEqual(edited_msgs[3]["content"], "已按修改后的问题重新解答。")

        # 3) Delete single Q&A pair via agent.sessions.deleteMessage RPC
        r_del = client.post(
            "/api/ai/rpc",
            json={"action": "agent.sessions.deleteMessage", "params": {"id": sess["id"], "index": 0}},
        )
        self.assertEqual(r_del.status_code, 200)
        remaining = r_del.get_json()["data"]["messages"]
        self.assertEqual(len(remaining), 2)
        self.assertEqual(remaining[0]["content"], "改问：先讲微积分基本定理")

    def test_rpc_input_limits_ssrf_guard_and_sync_fail_closed(self):
        test_app = Flask(__name__)
        test_app.register_blueprint(
            create_ai_blueprint(lambda: self.db, lambda: self.cfg, lambda: self.engine, lambda: self.server)
        )
        client = test_app.test_client()

        # 1) agent.chat & agent.chat.start reject oversized messages (>64K chars) with HTTP 400
        too_long = "A" * 65_537
        for action in ("agent.chat", "agent.chat.start"):
            with self.subTest(action=action):
                resp = client.post(
                    "/api/ai/rpc",
                    json={"action": action, "params": {"message": too_long}},
                )
                self.assertEqual(resp.status_code, 400)
                self.assertFalse(resp.get_json()["status"])
                self.assertIn("消息内容过长", resp.get_json()["msg"])

        # 2) questions.import rejects oversized content and excessive item counts (JSON & CSV) with HTTP 400
        big_content = "x" * (4 * 1024 * 1024 + 1)
        resp_big = client.post(
            "/api/ai/rpc",
            json={"action": "questions.import", "params": {"format": "json", "content": big_content}},
        )
        self.assertEqual(resp_big.status_code, 400)
        self.assertIn("导入内容过大", resp_big.get_json()["msg"])

        too_many_json = json.dumps([{"question": f"q{i}", "answer": "A"} for i in range(5001)])
        resp_many_json = client.post(
            "/api/ai/rpc",
            json={"action": "questions.import", "params": {"format": "json", "content": too_many_json}},
        )
        self.assertEqual(resp_many_json.status_code, 400)
        self.assertIn("5000", resp_many_json.get_json()["msg"])

        too_many_csv = "question,answer\n" + "".join(f"q{i},A\n" for i in range(5001))
        resp_many_csv = client.post(
            "/api/ai/rpc",
            json={"action": "questions.import", "params": {"format": "csv", "content": too_many_csv}},
        )
        self.assertEqual(resp_many_csv.status_code, 400)
        self.assertIn("5000", resp_many_csv.get_json()["msg"])

        # 3) models.test & config.save reject unsafe schemes, cloud metadata, and non-local internal IPs
        unsafe_urls = [
            "file:///etc/passwd",
            "ftp://api.openai.com/v1",
            "http://169.254.169.254/latest/meta-data",
            "http://100.100.100.200/latest/meta-data",
            "http://[::ffff:169.254.169.254]/v1",
            "http://metadata.google.internal/computeMetadata/v1",
            "http://2852039166/latest/meta-data",
            "http://127.0.0.1:5000/v1",
            "http://localhost:8080/v1",
            "http://10.0.0.1/v1",
            "http://192.168.1.1/v1",
            "http://0.0.0.0:11434/v1",
        ]
        for bad_url in unsafe_urls:
            with self.subTest(bad_url=bad_url):
                r_test = client.post(
                    "/api/ai/rpc",
                    json={
                        "action": "models.test",
                        "params": {
                            "platform": {"id": "custom", "baseUrl": bad_url, "apiKey": "sk-test"},
                            "model": {"id": "custom/m1", "modelId": "m1"},
                        },
                    },
                )
                self.assertEqual(r_test.status_code, 400)
                self.assertFalse(r_test.get_json()["status"])

        # Explicit local mode allows localhost/127.0.0.1, but STILL blocks cloud metadata 169.254.169.254
        r_local_meta = client.post(
            "/api/ai/rpc",
            json={
                "action": "models.test",
                "params": {
                    "allowLocal": True,
                    "platform": {"id": "ollama", "baseUrl": "http://169.254.169.254/v1", "apiKey": ""},
                    "model": {"id": "ollama/qwen3:8b", "modelId": "qwen3:8b"},
                },
            },
        )
        self.assertEqual(r_local_meta.status_code, 400)

        with patch("api.ai.routes.test_model_connection", return_value={"ok": True, "latencyMs": 10, "reply": "OK"}) as mock_test:
            r_local_ok = client.post(
                "/api/ai/rpc",
                json={
                    "action": "models.test",
                    "params": {
                        "platform": {"id": "ollama", "baseUrl": "http://127.0.0.1:11434/v1", "apiKey": "ollama"},
                        "model": {"id": "ollama/qwen3:8b", "modelId": "qwen3:8b"},
                    },
                },
            )
            self.assertEqual(r_local_ok.status_code, 200)
            self.assertTrue(r_local_ok.get_json()["data"]["ok"])
            mock_test.assert_called_once()

        # config.save also blocks dangerous baseUrl
        cfg = self.cfg.load()
        cfg["platforms"][0]["baseUrl"] = "http://169.254.169.254/latest/meta-data"
        r_save = client.post("/api/ai/rpc", json={"action": "config.save", "params": {"config": cfg}})
        self.assertEqual(r_save.status_code, 400)

    def test_config_save_resets_rate_limiter_and_incremental_summary_cursor(self):
        from api.ai.rate_limit import default_rate_limiters

        cfg = self.cfg.load()
        cfg["platforms"][0]["apiKey"] = "sk-test-key"
        cfg["selectedTextModels"] = ["deepseek/deepseek-flash"]
        self.cfg.save(cfg)

        test_app = Flask(__name__)
        test_app.register_blueprint(
            create_ai_blueprint(lambda: self.db, lambda: self.cfg, lambda: self.engine, lambda: self.server)
        )
        client = test_app.test_client()

        # 1) config.save resets degraded rate limiters
        limiter = default_rate_limiters.get_for_platform(cfg["platforms"][0])
        limiter.record_rate_limit("5", attempt=0)
        self.assertTrue(limiter.degraded_serial)
        r_save = client.post("/api/ai/rpc", json={"action": "config.save", "params": {"config": cfg}})
        self.assertEqual(r_save.status_code, 200)
        self.assertFalse(limiter.degraded_serial)
        self.assertIsNone(limiter.cooldown_until)

        # 2) Incremental SummaryCursor prevents re-compressing on every turn after turn 10
        sess = self.db.create_agent_session("增量摘要测试")
        # 22 messages -> 20 kept, 2 dropped on turn 11
        msgs = []
        for idx in range(11):
            msgs.append({"role": "user", "content": f"第{idx + 1}问"})
            msgs.append({"role": "assistant", "content": f"第{idx + 1}答"})
        self.db.update_agent_session(sess["id"], msgs)

        summary_calls = []

        def fake_inc_llm(platform, model, messages, **kwargs):
            if len(messages) == 1 and "学习背景摘要" in messages[0]["content"]:
                summary_calls.append(messages[0]["content"])
                return ModelCallResult(content=f"摘要第{len(summary_calls)}版", model_name="DeepSeek")
            return ModelCallResult(content="收到。", model_name="DeepSeek")

        with patch("api.ai.study_ai.call_model", side_effect=fake_inc_llm):
            # Turn 12: first overflow (2 dropped, summary empty) -> compresses once, cursor=2
            res1 = chat_with_tutor(self.db, self.cfg, session_id=sess["id"], message="第12问", enable_tools=False)
            self.assertEqual(len(summary_calls), 1)
            self.assertEqual(res1["session"]["summaryCursor"], 2)

            # Turn 13 (4 dropped, new=2 < 6) & Turn 14 (6 dropped, new=4 < 6) -> NO summary calls!
            res2 = chat_with_tutor(self.db, self.cfg, session_id=sess["id"], message="第13问", enable_tools=False)
            res3 = chat_with_tutor(self.db, self.cfg, session_id=sess["id"], message="第14问", enable_tools=False)
            self.assertEqual(len(summary_calls), 1)
            self.assertEqual(res2["session"]["summaryCursor"], 2)
            self.assertEqual(res3["session"]["summaryCursor"], 2)

            # Turn 15 (8 dropped, new=6 >= 6) -> incrementally compresses ONLY new slice, advances cursor to 8
            res4 = chat_with_tutor(self.db, self.cfg, session_id=sess["id"], message="第15问", enable_tools=False)
            self.assertEqual(len(summary_calls), 2)
            self.assertEqual(res4["session"]["summaryCursor"], 8)
            self.assertNotIn("第1问", summary_calls[-1])
            self.assertIn("第2问", summary_calls[-1])

        # Clear resets summaryCursor to 0
        cleared = self.db.clear_agent_session(sess["id"])
        self.assertEqual(cleared["summaryCursor"], 0)
        self.assertEqual(cleared["summary"], "")

        # agent.sessions.list supports lightweight metadata mode & agent.sessions.get lazy-loads full session
        r_meta = client.post("/api/ai/rpc", json={"action": "agent.sessions.list", "params": {"includeMessages": False}})
        self.assertEqual(r_meta.status_code, 200)
        meta_items = r_meta.get_json()["data"]["items"]
        self.assertEqual(len(meta_items), 1)
        self.assertNotIn("messages", meta_items[0])
        self.assertEqual(meta_items[0]["messageCount"], 0)

        r_full = client.post("/api/ai/rpc", json={"action": "agent.sessions.list", "params": {}})
        self.assertEqual(r_full.status_code, 200)
        self.assertIn("messages", r_full.get_json()["data"]["items"][0])

        r_get = client.post("/api/ai/rpc", json={"action": "agent.sessions.get", "params": {"id": sess["id"]}})
        self.assertEqual(r_get.status_code, 200)
        self.assertEqual(r_get.get_json()["data"]["id"], sess["id"])
        self.assertIn("messages", r_get.get_json()["data"])

    def test_generate_study_graph_rolls_back_atomically_on_persistence_failure(self):
        cfg = self.cfg.load()
        cfg["platforms"][0]["apiKey"] = "sk-test-key"
        cfg["selectedTextModels"] = ["deepseek/deepseek-flash"]
        self.cfg.save(cfg)

        subj = self.db.save_subject(name="原子图谱测试")
        graph_json = json.dumps(
            {
                "nodes": [
                    {"key": "k1", "name": "节点一", "summary": "一", "parentKey": None},
                    {"key": "k2", "name": "节点二", "summary": "二", "parentKey": "k1"},
                ],
                "edges": [{"fromKey": "k1", "toKey": "k2", "relation": "包含"}],
            },
            ensure_ascii=False,
        )
        with (
            patch("api.ai.study_ai.call_model", return_value=ModelCallResult(content=graph_json, model_name="DeepSeek")),
            patch.object(self.db, "save_graph_edge", side_effect=RuntimeError("simulated edge failure")),
        ):
            with self.assertRaises(RuntimeError):
                generate_study_graph_with_ai(self.db, self.cfg, subject_id=subj["id"])

        # Entire graph write rolled back: zero partial orphan nodes left behind
        after = self.db.get_study_graph(subj["id"])
        self.assertEqual(after["nodes"], [])
        self.assertEqual(after["edges"], [])


if __name__ == "__main__":
    unittest.main()
