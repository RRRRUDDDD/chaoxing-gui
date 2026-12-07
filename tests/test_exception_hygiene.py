"""Guardrails preventing broad silent `except Exception: pass` handlers."""

import ast
import io
from pathlib import Path
import unittest
from unittest.mock import patch

from api.ai.llm import _parse_tool_arguments
from api.ai.prompts import extract_answer_from_output, parse_same_question_result
from api.ai.repos import base as repo_base
from api.logger import logger
from api.review_sync import resolve_ai_db


ROOT = Path(__file__).resolve().parents[1]


def _find_broad_silent_pass_handlers(files: list[Path]) -> list[str]:
    offenders: list[str] = []
    for path in files:
        if not path.exists():
            continue
        source = path.read_text(encoding="utf-8")
        tree = ast.parse(source, filename=str(path))
        rel = path.relative_to(ROOT).as_posix()
        for node in ast.walk(tree):
            if not isinstance(node, ast.ExceptHandler):
                continue
            is_broad = node.type is None or (
                isinstance(node.type, ast.Name) and node.type.id in ("Exception", "BaseException")
            )
            if is_broad and len(node.body) == 1 and isinstance(node.body[0], ast.Pass):
                offenders.append(f"{rel}:{node.lineno}")
    return offenders


class ExceptionHygieneTests(unittest.TestCase):
    def test_no_broad_silent_except_pass_in_production_code(self):
        files = sorted((ROOT / "api").rglob("*.py")) + [ROOT / "app.py", ROOT / "main.py"]
        offenders = _find_broad_silent_pass_handlers(files)
        self.assertEqual(
            offenders,
            [],
            f"Broad silent `except Exception: pass` handlers detected: {offenders}",
        )

    def test_cleaned_handlers_log_redacted_debug_messages_and_keep_fallback(self):
        stream = io.StringIO()
        sink_id = logger.add(stream, level="DEBUG")
        try:
            self.assertEqual(_parse_tool_arguments("{bad json"), {})
            self.assertEqual(parse_same_question_result("{bad json}"), (False, None))
            self.assertEqual(extract_answer_from_output("{bad json}\n最终答案"), "最终答案")

            class _BrokenChaoxing:
                def _resolve_ai_db(self):
                    raise RuntimeError("boom api_key=sk-canary-secret-9999 Bearer canary-token-123")

            sentinel_db = object()
            with patch("api.ai.get_ai_db", return_value=sentinel_db):
                resolved = resolve_ai_db(chaoxing=_BrokenChaoxing(), log_prefix="测验")
            self.assertIs(resolved, sentinel_db)

            repo_base._log_cleanup_error(
                "关闭测试连接失败",
                RuntimeError("close error password=canary-password-777"),
            )
            with patch.object(repo_base.sys, "is_finalizing", return_value=True):
                repo_base._log_cleanup_error("不应在终结期输出", RuntimeError("ignored"))

            logger.complete()
        finally:
            logger.remove(sink_id)

        output = stream.getvalue()
        self.assertIn("解析模型工具调用参数 JSON 失败", output)
        self.assertIn("解析题目判重结果 JSON 失败", output)
        self.assertIn("解析模型整段 JSON 答案失败", output)
        self.assertIn("测验通过 chaoxing 解析 AI 题库失败", output)
        self.assertIn("关闭测试连接失败", output)
        self.assertNotIn("不应在终结期输出", output)
        self.assertNotIn("sk-canary-secret-9999", output)
        self.assertNotIn("canary-token-123", output)
        self.assertNotIn("canary-password-777", output)


if __name__ == "__main__":
    unittest.main()
