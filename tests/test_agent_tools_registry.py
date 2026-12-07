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
        self.assertEqual(len(registered_names), 19)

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


if __name__ == "__main__":
    unittest.main()
