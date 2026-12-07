"""Contract tests against sanitized Chaoxing quiz HTML fixtures."""
from __future__ import annotations

from pathlib import Path
import unittest
from unittest.mock import patch

import api.cxsecret_font as cxfont
from api import decode
from api.ai.engine import build_question_prompt, normalize_question_type
from api.exceptions import FontDecodeError


FIXTURES_DIR = Path(__file__).resolve().parent / "fixtures" / "quiz"


def _read_fixture(name: str) -> str:
    return (FIXTURES_DIR / name).read_text(encoding="utf-8")


class _StubFontHashDAO:
    def __init__(self, hash_to_uni: dict[str, str]):
        self.hash_map = dict(hash_to_uni)

    def find_char(self, font_hash: str):
        return self.hash_map.get(font_hash)


class TestQuizHtmlFixtures(unittest.TestCase):
    def test_latex_and_shortanswer_fixture_contract(self):
        html = _read_fixture("latex_and_shortanswer.html")
        with patch.object(decode, "_ocr_image_to_text") as mock_ocr:
            parsed = decode.decode_questions_info(html)

        mock_ocr.assert_not_called()
        self.assertEqual(parsed["courseId"], "1000001")
        self.assertEqual(parsed["workId"], "3000001")
        self.assertEqual(parsed["answerwqbid"], "90001,90002,")
        self.assertEqual(len(parsed["questions"]), 2)

        q1, q2 = parsed["questions"]
        self.assertEqual(q1["id"], "90001")
        self.assertEqual(q1["type"], "single")
        self.assertIn(r"[公式: f(x)=\int_0^x t^2\,dt]", q1["title"])
        self.assertIn("[公式: f'(2)]", q1["title"])
        self.assertNotIn("_image_context", q1)
        self.assertEqual(
            q1["options"],
            "A. [公式: \\frac{8}{3}]\nB. [公式: 4]\nC. [公式: 2\\sqrt{2}]\nD. [公式: 0]",
        )

        self.assertEqual(q2["id"], "90002")
        self.assertEqual(q2["type"], "shortanswer")
        self.assertIn(r"[公式: O(n \log n)]", q2["title"])
        self.assertIn("[公式: O(n^2)]", q2["title"])
        self.assertEqual(q2["answerField"]["answertype90002"], "4")
        self.assertIn("answer90002", q2["answerField"])
        self.assertNotIn("_image_context", q2)

        # Ensure decoded shortanswer aligns with AI engine prompt normalization.
        norm_type = normalize_question_type(q2["type"])
        self.assertEqual(norm_type, "short")
        prompt = build_question_prompt(q2["title"], q2["options"], norm_type)
        self.assertIn("【题目类型：简答题】", prompt)

    def test_multi_blank_completion_and_core_types_fixture_contract(self):
        html = _read_fixture("multi_blank_completion.html")
        parsed = decode.decode_questions_info(html)

        self.assertEqual(parsed["pyFlag"], "1")
        self.assertEqual(parsed["answerwqbid"], "90003,90004,90005,")
        self.assertEqual(len(parsed["questions"]), 3)

        completion, multiple, judgement = parsed["questions"]

        self.assertEqual(completion["id"], "90003")
        self.assertEqual(completion["type"], "completion")
        self.assertEqual(completion["answerField"]["answertype90003"], "2")
        for blank_key in ("answer90003_0", "answer90003_1", "answer90003_2"):
            self.assertIn(blank_key, completion["answerField"])

        self.assertEqual(multiple["id"], "90004")
        self.assertEqual(multiple["type"], "multiple")
        self.assertEqual(multiple["options"], "A. TCP\nB. UDP\nC. HTTP\nD. ARP")

        self.assertEqual(judgement["id"], "90005")
        self.assertEqual(judgement["type"], "judgement")
        self.assertEqual(judgement["options"], "A. 对\nB. 错")

    def test_cxsecret_font_fixture_decodes_real_embedded_ttf_and_normalizes_radicals(self):
        html = _read_fixture("cxsecret_encrypted.html")
        # Map the synthetic embedded TTF's real glyph hashes to expected characters:
        # uni4E00 -> 计 (U+8BA1), uni4E01 -> 算 (U+7B97), uni4E02 -> 机 (U+673A),
        # uni4E03 -> ⼈ (U+2F08 Kangxi radical, normalized via KX_RADICALS_TAB to 人).
        stub_dao = _StubFontHashDAO(
            {
                "6a32f9b9a15fabadb5925c387aab3103": "uni8BA1",
                "dfc29a9a224aa2d5810152166bf2abe5": "uni7B97",
                "be52f79f421f5c7d1d8533223f899455": "uni673A",
                "c556db7d032fa17828b7cc3fab9d3c8a": "uni2F08",
            }
        )
        with patch.object(cxfont, "font_hash_dao", return_value=stub_dao):
            parsed = decode.decode_questions_info(html)

        self.assertEqual(len(parsed["questions"]), 1)
        q = parsed["questions"][0]
        self.assertEqual(q["id"], "90006")
        self.assertEqual(q["type"], "single")
        self.assertNotIn("undecodable", q)
        self.assertEqual(q["title"], "1. 现代计算机科学属于哪类学科？")
        self.assertEqual(q["options"], "A. 计算机与人工智能\nB. 古典文学")

    def test_cxsecret_font_fixture_marks_undecodable_when_font_table_unavailable(self):
        html = _read_fixture("cxsecret_encrypted.html")
        with patch.object(cxfont, "font_hash_dao", side_effect=FontDecodeError("table missing")):
            parsed = decode.decode_questions_info(html)

        self.assertEqual(len(parsed["questions"]), 1)
        q = parsed["questions"][0]
        self.assertTrue(q.get("undecodable"))
        self.assertIn("一丁丂", q["title"])


if __name__ == "__main__":
    unittest.main()
