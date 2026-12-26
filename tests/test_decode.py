"""Tests for question decoding, inline LaTeX formulas, and fallback behavior."""
from __future__ import annotations

import unittest
from unittest.mock import patch

from bs4 import BeautifulSoup

from api import decode
from api.question_images import extract_image_text, extract_latex_formula


LATEX_IMG_URL = "https://p.ananas.chaoxing.com/latex-render.png"
REGULAR_IMG_URL = "https://p.ananas.chaoxing.com/figure.png"


class TestDecodeLatexFormulas(unittest.TestCase):
    def test_extract_latex_formula_decodes_uri_and_json_quoted_data(self):
        img = BeautifulSoup(
            '<img class="ans-latex-moudle" data="%5Cfrac%7B1%7D%7B2%7D" src="https://p.ananas.chaoxing.com/a.png">',
            "lxml",
        ).img
        self.assertEqual(extract_latex_formula(img), r"\frac{1}{2}")

        quoted = BeautifulSoup(
            '<span class="extra ans-latex-moudle" data="%22x%5E2%2By%5E2%3D1%22">ignored</span>',
            "lxml",
        ).span
        self.assertEqual(extract_latex_formula(quoted), "x^2+y^2=1")

        missing = BeautifulSoup(
            '<img class="ans-latex-moudle" src="https://p.ananas.chaoxing.com/a.png">',
            "lxml",
        ).img
        self.assertIsNone(extract_latex_formula(missing))

    def test_title_and_choices_inline_latex_without_ocr_or_image_download(self):
        html = f"""
        <div class="singleQuesId" data="101">
            <div class="TiMu" data="0"></div>
            <div class="Zy_TItle">求极限 <img class="ans-latex-moudle" data="%5Clim_%7Bx%5Cto%200%7D%5Cfrac%7B%5Csin%20x%7D%7Bx%7D" src="{LATEX_IMG_URL}"> 的值</div>
            <ul>
                <li aria-label="A. 选择"><img class="ans-latex-moudle" data="1" src="{LATEX_IMG_URL}"></li>
                <li aria-label="B. 选择"><span class="ans-latex-moudle" data="%5Cinfty">fallback</span></li>
            </ul>
        </div>
        """
        div = BeautifulSoup(html, "lxml").find("div", class_="singleQuesId")
        with patch.object(decode, "_ocr_image_to_text") as mock_ocr:
            q = decode._process_question(div)

        mock_ocr.assert_not_called()
        self.assertEqual(q["title"], r"求极限 [公式: \lim_{x\to 0}\frac{\sin x}{x}] 的值")
        self.assertEqual(q["options"], "A. [公式: 1]\nB. [公式: \\infty]")
        self.assertNotIn("_image_context", q)

    def test_latex_missing_data_falls_back_to_ocr_and_image_context(self):
        html = f"""
        <div class="singleQuesId" data="102">
            <div class="TiMu" data="0"></div>
            <div class="Zy_TItle">公式 <img class="ans-latex-moudle" data="" src="{REGULAR_IMG_URL}"></div>
            <ul>
                <li aria-label="A. 选择"><img class="ans-latex-moudle" src="{LATEX_IMG_URL}"></li>
            </ul>
        </div>
        """
        div = BeautifulSoup(html, "lxml").find("div", class_="singleQuesId")
        with patch.object(decode, "_ocr_image_to_text", return_value="E=mc^2") as mock_ocr:
            q = decode._process_question(div)

        mock_ocr.assert_called_once_with(REGULAR_IMG_URL)
        self.assertEqual(q["title"], "公式 [公式: E=mc^2]")
        self.assertEqual(q["options"], f"A. {LATEX_IMG_URL}")
        self.assertEqual(q["_image_context"]["urls"], [REGULAR_IMG_URL, LATEX_IMG_URL])

    def test_mixed_latex_and_regular_image_only_collects_regular_image(self):
        html = f"""
        <div class="Zy_TItle">
            由 <img class="ans-latex-moudle" data="a%2Bb" src="{LATEX_IMG_URL}"> 及图 <img src="{REGULAR_IMG_URL}"> 可知
        </div>
        """
        el = BeautifulSoup(html, "lxml").div
        text, urls = extract_image_text(el)
        self.assertIn("[公式: a+b]", text)
        self.assertEqual(urls, [REGULAR_IMG_URL])
        self.assertNotIn(LATEX_IMG_URL, text)

    def test_shortanswer_question_type_code(self):
        self.assertEqual(decode._get_question_type("4"), "shortanswer")

    def test_decode_extracts_shared_reading_material_for_subquestions(self):
        html = """
        <form>
            <div class="readComprehensionQues">
                <div class="reading_tit">阅读材料：人工智能的发展经历了三次浪潮。</div>
                <div class="singleQuesId" data="201">
                    <div class="TiMu" data="0"></div>
                    <div class="Zy_TItle">人工智能经历了多少次浪潮？</div>
                    <ul>
                        <li aria-label="A. 三次选择"></li>
                        <li aria-label="B. 五次选择"></li>
                    </ul>
                </div>
                <div class="singleQuesId" data="202">
                    <div class="TiMu" data="3"></div>
                    <div class="Zy_TItle">本文讨论的是人工智能。</div>
                </div>
            </div>
        </form>
        """
        parsed = decode.decode_questions_info(html)
        self.assertEqual(len(parsed["questions"]), 2)
        self.assertEqual(parsed["questions"][0]["material"], "阅读材料：人工智能的发展经历了三次浪潮。")
        self.assertEqual(parsed["questions"][1]["material"], "阅读材料：人工智能的发展经历了三次浪潮。")

    def test_decode_homework_page_supports_dowork_matching_reading_and_unsupported(self):
        html = """
        <form id="submitForm" action="/mooc-ans/work/addStudentWorkNewWeb?courseid=1" method="post">
          <input type="hidden" name="courseId" value="1">
          <div class="questionLi singleQuesId" data="301" typename="阅读理解">
            <h3 class="mark_name">1. <span class="colorShallow">(阅读理解)</span></h3>
            <p>共享材料正文</p>
            <div class="clear"></div>
            <input type="hidden" name="answertype301" value="15">
            <input type="hidden" name="answer301" value="">
            <div class="readComprehensionQues" data="301">
              <div class="reading_answer" data="301sub1" itemid="item-1" qtype="0">
                <div class="reader_answer_tit">(1) <span class="read_type">(单选题)</span>子题一？</div>
                <div class="stem_answer">
                  <div class="hoverDiv"><span class="num_option" data="A">A</span><div class="answer_p">甲</div></div>
                  <div class="hoverDiv"><span class="num_option" data="B">B</span><div class="answer_p">乙</div></div>
                </div>
              </div>
            </div>
          </div>
          <div class="questionLi singleQuesId" data="302" typename="连线题">
            <h3 class="mark_name">2. <span class="colorShallow">(连线题)</span>配对</h3>
            <input type="hidden" name="answertype302" value="11">
            <div class="stem_answer">
              <div class="line_wid_half fl">
                <div class="lineCt"><span class="fl" data="1">1.</span><div class="fl wid350">左一</div></div>
              </div>
              <div class="line_wid_half fr">
                <div class="lineCt"><span class="fl" data="A">A.</span><div class="fl wid350">右一</div></div>
              </div>
              <input type="hidden" name="answer302" value="[{&quot;name&quot;:1,&quot;content&quot;:&quot;&quot;}]">
            </div>
          </div>
          <div class="questionLi singleQuesId" data="303" typename="口语录音题">
            <h3 class="mark_name">3. <span class="colorShallow">(口语录音题)</span>请朗读</h3>
            <input type="hidden" name="answertype303" value="18">
          </div>
        </form>
        """
        parsed = decode.decode_homework_page(html)
        self.assertEqual(parsed["top_question_ids"], ["301", "302", "303"])
        self.assertEqual(len(parsed["questions"]), 3)
        self.assertEqual(parsed["questions"][0]["display_num"], "1.1")
        self.assertEqual(parsed["questions"][0]["material"], "共享材料正文")
        self.assertEqual(parsed["questions"][1]["type"], "matching")
        self.assertEqual(parsed["questions"][1]["options"], "第1组 1 左一\n第2组 A 右一")
        self.assertTrue(parsed["questions"][2]["unsupported"])

    def test_decode_homework_page_preserves_answer_id_and_outside_form_metadata(self):
        html = """
        <html><body>
          <input type="hidden" id="standardEnc" value="stdTokenOutside999">
          <input type="hidden" name="enc_work" value="encWorkOutside888">
          <form id="submitForm" method="post">
            <input type="hidden" name="courseId" value="266056935">
            <input type="hidden" name="answerId" value="0">
            <div class="questionLi singleQuesId" data="501" typename="单选题">
              <h3 class="mark_name">1. <span class="colorShallow">(单选题)</span>测试题</h3>
              <div class="stem_answer">
                <div class="answerBg"><span class="num_option" data="A">A</span><div class="answer_p">甲</div></div>
              </div>
              <input type="hidden" name="answertype501" value="0">
              <input type="hidden" name="answer501" value="">
            </div>
          </form>
          <script>var submitUrl = "/mooc-ans/work/addStudentWorkNewWeb";</script>
        </body></html>
        """
        parsed = decode.decode_homework_page(html)
        self.assertEqual(parsed["answerId"], "0")
        self.assertEqual(parsed["standardEnc"], "stdTokenOutside999")
        self.assertEqual(parsed["enc_work"], "encWorkOutside888")
        self.assertEqual(parsed["form_action"], "/mooc-ans/work/addStudentWorkNewWeb")
        self.assertEqual(len(parsed["questions"]), 1)

    def test_decorative_single_ques_container_without_timu_is_skipped_without_error(self):
        html = """
        <form id="submitForm">
          <div class="singleQuesId group_banner" data="group-1">
            <div class="group_header">一、单选题（共1题）</div>
          </div>
          <div class="singleQuesId" data="101">
            <div class="TiMu" data="0"></div>
            <div class="Zy_TItle">1 + 1 = ?</div>
            <ul>
              <li aria-label="A. 2选择"></li>
              <li aria-label="B. 3选择"></li>
            </ul>
            <input type="hidden" name="answer101" value="">
          </div>
        </form>
        """
        with patch.object(decode, "logger") as mock_logger:
            parsed = decode.decode_questions_info(html)

        self.assertEqual(len(parsed["questions"]), 1)
        self.assertEqual(parsed["questions"][0]["id"], "101")
        self.assertEqual(parsed["answerwqbid"], "101,")
        debug_calls = [" ".join(str(a) for a in call.args) for call in mock_logger.debug.call_args_list]
        self.assertTrue(any("跳过无效题目容器" in msg and "group-1" in msg for msg in debug_calls))

        only_decorative = """
        <form id="submitForm">
          <div class="singleQuesId" data="only-banner"><p>测验说明</p></div>
        </form>
        """
        parsed_empty = decode.decode_questions_info(only_decorative)
        self.assertEqual(parsed_empty["questions"], [])

    def test_variant_container_without_timu_uses_answertype_and_typename(self):
        html = """
        <form id="submitForm">
          <div class="singleQuesId" data="401" typename="单选题">
            <input type="hidden" name="answertype401" value="0">
            <div class="Zy_TItle">变体单选题？</div>
            <ul>
              <li aria-label="A. 甲选择"></li>
              <li aria-label="B. 乙选择"></li>
            </ul>
            <input type="hidden" name="answer401" value="">
          </div>
          <div class="singleQuesId" data="402">
            <input type="hidden" name="answertype402" value="3">
          </div>
          <div class="singleQuesId" data="403" typename="简答题">
            <div class="Zy_TItle">请简述原因</div>
            <textarea name="answer403"></textarea>
          </div>
        </form>
        """
        parsed = decode.decode_questions_info(html)
        self.assertEqual([q["id"] for q in parsed["questions"]], ["401", "402", "403"])
        self.assertEqual(parsed["questions"][0]["type"], "single")
        self.assertEqual(parsed["questions"][0]["title"], "变体单选题？")
        self.assertEqual(parsed["questions"][0]["options"], "A. 甲\nB. 乙")
        self.assertEqual(parsed["questions"][0]["answerField"]["answertype401"], "0")
        self.assertEqual(parsed["questions"][1]["type"], "judgement")
        self.assertEqual(parsed["questions"][1]["title"], "")
        self.assertEqual(parsed["questions"][1]["answerField"]["answertype402"], "3")
        self.assertEqual(parsed["questions"][2]["type"], "shortanswer")
        self.assertEqual(parsed["questions"][2]["title"], "请简述原因")

    def test_unencrypted_questions_log_missing_font_at_debug_not_warning(self):
        html = """
        <form id="submitForm">
          <div class="singleQuesId" data="501">
            <div class="TiMu" data="0"></div>
            <div class="Zy_TItle">普通未加密题目</div>
            <ul><li aria-label="A. 对选择"></li></ul>
          </div>
        </form>
        """
        with patch.object(decode, "logger") as mock_logger:
            parsed = decode.decode_questions_info(html)
        self.assertEqual(len(parsed["questions"]), 1)
        debug_messages = [" ".join(str(a) for a in call.args) for call in mock_logger.debug.call_args_list]
        warn_messages = [" ".join(str(a) for a in call.args) for call in mock_logger.warning.call_args_list]
        self.assertTrue(any("未找到字体文件" in msg for msg in debug_messages))
        self.assertFalse(any("未找到字体文件" in msg for msg in warn_messages))


if __name__ == "__main__":
    unittest.main()
