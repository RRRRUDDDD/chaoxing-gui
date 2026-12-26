from types import SimpleNamespace
import unittest

from api.answer_check import check_answer, check_single, match_answer, split_answers
from api.base import _random_answer


class AnswerMatchingTests(unittest.TestCase):
    def test_choice_matching(self):
        options = 'A. C++\nB. TCP/IP\nC. 3.14\nD. Because'
        for answer, expected in [('A', 'A'), ('AC', 'AC'), ('A,C', 'AC'),
                                 ('C++', 'A'), ('TCP/IP', 'B'), ('Because', 'D'),
                                 ('3.14', 'C'), ('TCP', None), ('Because A', None)]:
            kind = 'multiple' if answer in ('AC', 'A,C') else 'single'
            with self.subTest(answer=answer):
                self.assertEqual(match_answer(answer, {'type': kind, 'options': options}).answer, expected)

    def test_single_option_with_enumeration_comma_is_not_split(self):
        answer = '坚持独立负责、不参与国际组织的活动'
        question = {'type': 'single', 'options': 'A. ' + answer + chr(10) + 'B. 其他'}
        self.assertEqual(match_answer(answer, question).answer, 'A')
        self.assertIsNone(match_answer('A、B', question).answer)
        self.assertEqual(match_answer('A、B', {**question, 'type': 'multiple'}).answer, 'AB')
        question['options'] = 'A. ' + answer + chr(10) + 'B. ' + answer
        self.assertIsNone(match_answer(answer, question).answer)

    def test_duplicate_or_partial_matches_are_not_answers(self):
        for options, answer in [('A. 相同\nB. 相同', '相同'), ('A. 苹果\nB. 香蕉', '苹果#西瓜')]:
            self.assertIsNone(match_answer(answer, {'type': 'multiple', 'options': options}).answer)

    def test_preserves_formula_and_code(self):
        for answer in ['a-b', 'a+b', '3.14', 'TCP/IP', 'int main() { return a | b; }']:
            self.assertEqual(split_answers(answer, 'shortanswer'), [answer])
        self.assertEqual(split_answers('["甲", "乙"]', 'multiple'), ['甲', '乙'])

    def test_completion_field_count(self):
        q = {'id': '12', 'type': 'completion', 'answerField': {'answer12_0': '', 'answer12_1': ''}}
        self.assertEqual(match_answer('甲#乙', q).fields, {'answer12_0': '甲', 'answer12_1': '乙'})
        self.assertIsNone(match_answer('甲', q).answer)




class MatchingBoundaryTests(unittest.TestCase):
    def test_multiple_separators_and_missing_labels(self):
        q = {'type': 'multiple', 'options': 'C. 苹果\nA. 香蕉'}
        for text in ['苹果|香蕉', '苹果,香蕉', '苹果###香蕉', '苹果===香蕉', '["苹果", "香蕉"]']:
            with self.subTest(text=text):
                self.assertEqual(match_answer(text, q).answer, 'CA')
        self.assertIsNone(match_answer('AB', q).answer)
        self.assertEqual(match_answer('["C", "A"]', q).answer, 'CA')
        self.assertEqual(split_answers('["甲"]', 'completion', 1), ['甲'])

    def test_formula_negation_and_duplicate_labels(self):
        for q, text in [({'type': 'single', 'options': 'A. a-b\nB. a+b'}, 'a*b'),
                        ({'type': 'single', 'options': 'A. 网络协议不可以进行这样的操作\nB. 其他选项'}, '网络协议可以进行这样的操作'),
                        ({'type': 'single', 'options': 'A. 苹果\nA. 香蕉'}, '苹果')]:
            with self.subTest(text=text):
                self.assertIsNone(match_answer(text, q).answer)

    def test_shortanswer_is_not_split_or_normalized(self):
        code = 'int main() {\n  return a | b;\n}'
        self.assertEqual(match_answer(code, {'type': 'shortanswer'}).answer, code)
        self.assertEqual(split_answers('a-b#c+d', 'completion', 2), ['a-b', 'c+d'])

    def test_judgement_matching_hits_true_false_and_unknown(self):
        question = {'type': 'judgement'}
        true_list = ['正确', '✓']
        false_list = ['错误', '✗']
        self.assertEqual(match_answer('正确', question, true_list, false_list).answer, 'true')
        self.assertEqual(match_answer('错误', question, true_list, false_list).answer, 'false')
        unknown = match_answer('意见反馈', question, true_list, false_list)
        self.assertIsNone(unknown.answer)
        self.assertEqual(unknown.reason, 'unknown_judgement')


class AnswerCheckValidationTests(unittest.TestCase):
    """#631 & #653: single-choice punctuation tolerance and 0/1 choice answers."""

    def setUp(self):
        self.tiku = SimpleNamespace(
            true_list=['正确', '对', 'True', '1'],
            false_list=['错误', '错', 'False', '0'],
        )

    def test_single_choice_allows_inline_punctuation_like_enumeration_and_comma(self):
        for ans in (
            '坚持独立自主、和平发展',
            '高内聚，低耦合',
            'read, write',
            'UTF-8 encoding',
            '3.14',
        ):
            with self.subTest(ans=ans):
                self.assertTrue(check_single(ans))
                self.assertTrue(check_answer(ans, 'single', self.tiku))

    def test_single_choice_rejects_explicit_multi_segment_delimiters_and_blank(self):
        for ans in (None, '', '   ', 'A#B', 'A###B', '选项A\n选项B', '选项A|选项B', 'A\tB', 'A\rB'):
            with self.subTest(ans=ans):
                self.assertFalse(check_single(ans))
                self.assertFalse(check_answer(ans, 'single', self.tiku))

    def test_choice_allows_zero_and_one_while_blocking_judgement_words(self):
        for qtype in ('single', 'multiple'):
            for valid in ('0', '1'):
                with self.subTest(qtype=qtype, answer=valid):
                    self.assertTrue(check_answer(valid, qtype, self.tiku))
            for judgement_word in ('正确', '错误', 'True', 'False'):
                with self.subTest(qtype=qtype, answer=judgement_word):
                    self.assertFalse(check_answer(judgement_word, qtype, self.tiku))
        self.assertTrue(check_answer('0', 'judgement', self.tiku))
        self.assertTrue(check_answer('1', 'judgement', self.tiku))


class MultipleChoiceSplitAndRandomTests(unittest.TestCase):
    def test_strong_delimiter_preserves_commas_and_semicolons_inside_options(self):
        options = (
            'A. 坚持系统观念，统筹发展和安全；提高治理能力\n'
            'B. 高内聚, 低耦合，模块化设计\n'
            'C. 数据隔离|权限最小化；审计可追溯\n'
            'D. 仅靠人工巡检，不做自动化测试'
        )
        question = {'type': 'multiple', 'options': options}
        ans_abc = (
            '坚持系统观念，统筹发展和安全；提高治理能力'
            '###高内聚, 低耦合，模块化设计'
            '###数据隔离|权限最小化；审计可追溯'
        )
        self.assertEqual(match_answer(ans_abc, question).answer, 'ABC')
        ans_abcd = ans_abc + '###仅靠人工巡检，不做自动化测试'
        self.assertEqual(match_answer(ans_abcd, question).answer, 'ABCD')
        self.assertEqual(
            split_answers(ans_abc, 'multiple'),
            [
                '坚持系统观念，统筹发展和安全；提高治理能力',
                '高内聚, 低耦合，模块化设计',
                '数据隔离|权限最小化；审计可追溯',
            ],
        )

    def test_multiple_without_strong_delimiter_handles_letters_semicolons_and_single_comma_option(self):
        options = (
            'A. 推进依法治国，建设法治政府\n'
            'B. 深化改革开放，激发市场活力\n'
            'C. 坚持绿色发展，促进人与自然和谐共生'
        )
        question = {'type': 'multiple', 'options': options}
        self.assertEqual(match_answer('A,B,C', question).answer, 'ABC')
        self.assertEqual(match_answer('A；C', question).answer, 'AC')
        self.assertEqual(match_answer('A、B、C', question).answer, 'ABC')
        # Single option containing commas (exact and minor fuzzy punctuation difference)
        self.assertEqual(match_answer('推进依法治国，建设法治政府', question).answer, 'A')
        self.assertEqual(match_answer('坚持绿色发展，促进人与自然和谐共生。', question).answer, 'C')
        # Semicolon separates options while preserving internal commas
        self.assertEqual(
            match_answer('推进依法治国，建设法治政府；深化改革开放，激发市场活力', question).answer,
            'AB',
        )

    def test_random_answer_multiple_never_emits_chinese_or_non_option_chars(self):
        options = (
            'A. 下发通知，要求各地按期整改；并形成台账\n'
            'B. 发起专题调研，摸清底数，完善方案\n'
            'C. 造册登记，建立长效机制；定期复核\n'
            'D. 加强监督问责，防止形式主义'
        )
        q = {'type': 'multiple', 'options': options}
        valid_labels = {'A', 'B', 'C', 'D'}
        for _ in range(100):
            picked = _random_answer(q, options)
            self.assertGreaterEqual(len(picked), 2)
            self.assertLessEqual(len(picked), 4)
            self.assertEqual(picked, ''.join(sorted(set(picked))))
            self.assertTrue(set(picked) <= valid_labels, f'unexpected random answer: {picked!r}')

        # Fallback when parse_options cannot parse (e.g., blank body on one line or stray text line)
        malformed = 'A. 下发通知，按期整改\n无前缀干扰行，含逗号\nB. \nC. 造册登记，建立机制'
        for _ in range(30):
            picked = _random_answer(q, malformed)
            self.assertTrue(picked)
            self.assertTrue(set(picked) <= {'A', 'B', 'C'}, f'unexpected fallback random answer: {picked!r}')


class MatchingQuestionFormatTests(unittest.TestCase):
    def setUp(self):
        self.question = {
            'id': '901',
            'type': 'matching',
            'options': '第1组 1 苹果\n第1组 2 书\n第2组 A book\n第2组 B apple',
        }
        self.tiku = SimpleNamespace(true_list=['正确'], false_list=['错误'])

    def test_matching_accepts_common_separator_and_arrow_variants(self):
        variants = [
            '1:B;2:A',
            '1：B；2：A',
            '1->B\n2->A',
            '1 -> B\r\n2 -> A',
            '1-B; 2-A',
            '1—B; 2—A',
            '1——B；2——A',
            '1–B；2–A',
            '1－B；2－A',
            '1=>B, 2=>A',
            '1→B | 2→A',
            '1:B###2:A',
            '1:B 2:A',
            '- 1->B\n- 2->A',
            '答案：1：B；2：A。',
            '（1）-> B；（2）-> A',
            '１：Ｂ；２：Ａ',
        ]
        for raw in variants:
            with self.subTest(raw=raw):
                self.assertTrue(check_answer(raw, 'matching', self.tiku))
                matched = match_answer(raw, self.question)
                self.assertEqual(matched.answer, '1:B;2:A')
                self.assertEqual(matched.reason, 'matching')
                self.assertEqual(
                    matched.fields.get('answer901'),
                    '[{"name":1,"content":"B"},{"name":2,"content":"A"}]',
                )

    def test_matching_preserves_hyphenated_option_text_with_strong_connector(self):
        q = {
            'id': '902',
            'type': 'matching',
            'options': '第1组 1 编码\n第1组 2 协议\n第2组 A HTTP/2\n第2组 B UTF-8',
        }
        matched = match_answer('1:UTF-8; 2:HTTP/2', q)
        self.assertEqual(matched.answer, '1:B;2:A')

    def test_matching_rejects_malformed_incomplete_or_unknown_pairs(self):
        for bad in (
            '',
            '1:B:C',
            '1->',
            '1 B; 2 A',
            '1:B',
            '1:B;1:A',
            '1:Z;2:A',
            '1:B; invalid',
        ):
            with self.subTest(bad=bad):
                self.assertIsNone(match_answer(bad, self.question).answer)


if __name__ == "__main__":
    unittest.main()
