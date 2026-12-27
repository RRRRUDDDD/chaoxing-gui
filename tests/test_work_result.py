import io
import unittest
from unittest.mock import Mock

import requests

from api.logger import logger
from api.work_result import WorkResultReader, parse_records, parse_records_meta, parse_detail


def records(*rows):
    return '<ul>' + ''.join('<li><span class="viewNum">第' + str(n) + '次</span>' +
                           ('' if s is None else '<span class="viewScore">' + str(s) + '分</span>') +
                           '</li>' for n, s in rows) + '</ul>'


class WorkResultTests(unittest.TestCase):
    def reader(self, pages):
        session = Mock()
        replies = []
        for text in pages:
            reply = requests.Response()
            reply.status_code = 200
            reply._content = text.encode('utf8')
            reply.encoding = 'utf8'
            replies.append(reply)
        session.get.side_effect = replies
        reader = WorkResultReader(session, {'courseId': '1', 'clazzId': '2', 'cpi': '3'},
                                  {'workId': '4', 'workAnswerId': '5'},
                                  cancelled=Mock(return_value=False), wait=Mock(return_value=False),
                                  rate_limit=Mock())
        return reader

    def test_records_are_paired_per_row_and_missing_score_is_unknown(self):
        self.assertEqual(parse_records(records((1, None), (2, 80))), {1: None, 2: 80})
        with self.assertRaises(ValueError):
            parse_records('<html>登录</html>')
        with self.assertRaises(ValueError):
            parse_records(records((1, 80), (1, 90)))

    def test_new_record_is_checked_without_posting_or_assuming_full_marks(self):
        detail = '<div class="TiMu singleQuesId" data="1"><span>我的答案：</span><div>A</div></div>'
        reader = self.reader([records((1, 50)), records((1, 50), (2, 60)), detail])
        reader.capture_baseline()
        result = reader.check()
        self.assertEqual(result['score'], 60)
        self.assertEqual(result['unknown'], 1)
        self.assertEqual(result['result_status'], 'confirmed')
        reader.session.post.assert_not_called()
        self.assertTrue(all(call.kwargs['allow_redirects'] is False for call in reader.session.get.call_args_list))

    def test_score_appearing_on_a_later_attempt_is_still_confirmed(self):
        detail = '<div class="TiMu singleQuesId" data="1"><span>我的答案：</span><div>A</div></div>'
        reader = self.reader([records((1, 50)), records((1, 50)),
                              records((1, 50), (2, None)), records((1, 50), (2, 75)), detail])
        reader.capture_baseline()
        result = reader.check()
        self.assertEqual(result['result_status'], 'confirmed')
        self.assertEqual(result['score'], 75)
        self.assertEqual(reader.wait.call_count, 2)

    def test_in_place_score_update_on_the_same_attempt_is_confirmed(self):
        # 平台对章节测验不新增序号，而是把提交前 0 分占位的同一条记录原地更新为成绩。
        detail = '<div class="TiMu singleQuesId" data="1"><span>我的答案：</span><div>A</div></div>'
        reader = self.reader([records((1, 0)), records((1, 100)), detail])
        reader.capture_baseline()
        result = reader.check()
        self.assertEqual(result['result_status'], 'confirmed')
        self.assertEqual(result['score'], 100)
        self.assertEqual(result['reason'], '已读取本次提交更新的作答记录成绩')
        self.assertEqual(reader.wait.call_count, 0)
        reader.session.post.assert_not_called()

    def test_stale_records_are_never_reported_as_current(self):
        reader = self.reader([records((1, 100))] * 4)
        reader.capture_baseline()
        result = reader.check()
        self.assertEqual(result['result_status'], 'unknown')
        self.assertEqual(result['reason'], '未见本次提交引起的作答记录变化')
        self.assertEqual(reader.session.get.call_count, 4)
        self.assertEqual(reader.wait.call_count, 2)

    def test_unknown_baseline_does_not_attribute_a_record(self):
        reader = self.reader(['<html>unrecognized</html>'])
        reader.capture_baseline()
        result = reader.check()
        self.assertEqual(result['result_status'], 'unknown')
        self.assertEqual(result['reason'], '无法确认本次提交对应的作答记录')
        self.assertEqual(reader.session.get.call_count, 1)

    def test_missing_score_and_concurrent_records_are_not_confirmed(self):
        cases = [
            (((1, 80), (2, None)), '已定位本次提交对应的作答记录，成绩尚未生成'),
            (((1, 80), (2, 90), (3, 100)), '发现2条与本次提交相关的作答记录，无法确认对应关系'),
            (((1, 90), (2, 95)), '发现2条与本次提交相关的作答记录，无法确认对应关系'),
        ]
        for rows, reason in cases:
            reader = self.reader([records((1, 80))] + [records(*rows)] * 3)
            reader.capture_baseline()
            result = reader.check()
            self.assertEqual(result['result_status'], 'unknown')
            self.assertIsNone(result['score'])
            self.assertEqual(result['reason'], reason)

    def test_timeout_and_cancellation_do_not_resubmit(self):
        reader = self.reader([records((1, 80))])
        reader.capture_baseline()
        reader.session.get.side_effect = requests.Timeout('private detail')
        result = reader.check()
        self.assertEqual(result['result_status'], 'unknown')
        self.assertNotIn('private detail', result['reason'])
        reader.cancelled.return_value = True
        self.assertEqual(reader.check()['result_status'], 'cancelled')
        reader.session.post.assert_not_called()

    def test_cancellation_during_detail_read_is_preserved(self):
        reader = self.reader([records((1, 50))])
        reader.capture_baseline()
        reader._read = Mock(side_effect=[records((1, 50), (2, 60)), InterruptedError()])
        self.assertEqual(reader.check()['result_status'], 'cancelled')
        reader.session.post.assert_not_called()

    def test_detail_missing_answer_is_unknown_not_equal_empty(self):
        rows = parse_detail('<div class="TiMu singleQuesId" data="1"></div>')
        self.assertFalse(rows[0]['parse_ok'])
        self.assertIsNone(rows[0]['same_text'])
        self.assertEqual(rows[0]['status'], 'unknown')

    def test_parse_detail_extracts_right_wrong_half_grading_marks(self):
        html = """
        <div class="TiMu singleQuesId" data="101">
            <div class="newAnswerBx"><span class="marking_dui"></span><div class="answerCon">我的答案：A</div></div>
        </div>
        <div class="TiMu singleQuesId" data="102">
            <div class="newAnswerBx"><span class="marking_cuo"></span><div class="answerCon">我的答案：B</div></div>
        </div>
        <div class="TiMu singleQuesId" data="103">
            <div class="newAnswerBx"><span class="marking_bandui"></span><div class="answerCon">我的答案：AB</div></div>
        </div>
        """
        rows = parse_detail(html)
        self.assertEqual([r['id'] for r in rows], ['101', '102', '103'])
        self.assertEqual([r['status'] for r in rows], ['right', 'wrong', 'half'])
        self.assertEqual([r['my_answer'] for r in rows], ['A', 'B', 'AB'])

    def test_parse_detail_meta_detects_pass_fail_and_redo_entry(self):
        from api.work_result import parse_detail_meta

        failed_html = """
        <div class="testTit_status">未达到及格线，剩余重做次数：2次</div>
        <a class="jb_btn_bg" onclick="reediter('/mooc-ans/work/doHomeWorkNew?redo=1')">重做</a>
        """
        meta = parse_detail_meta(failed_html, score=40)
        self.assertFalse(meta['passed'])
        self.assertTrue(meta['can_redo'])
        self.assertEqual(meta['remaining_redos'], 2)
        self.assertEqual(meta['redo_url'], 'https://mooc1.chaoxing.com/mooc-ans/work/doHomeWorkNew?redo=1')

        exhausted_html = """
        <div class="testTit_status">未达到及格线，剩余重做次数：0次</div>
        <a class="jb_btn_bg" onclick="reediter()">重做</a>
        """
        meta_zero = parse_detail_meta(exhausted_html, score=40)
        self.assertFalse(meta_zero['passed'])
        self.assertFalse(meta_zero['can_redo'])
        self.assertEqual(meta_zero['remaining_redos'], 0)

        passed_html = '<div class="testTit_status">已通过</div>'
        meta_pass = parse_detail_meta(passed_html, score=85)
        self.assertTrue(meta_pass['passed'])
        self.assertFalse(meta_pass['can_redo'])

    def test_parse_detail_meta_enforces_url_policy_on_redo_url(self):
        from api.work_result import parse_detail_meta

        http_trusted = (
            '<div class="testTit_status">未达到及格线</div>'
            '<a class="jb_btn_bg" href="http://mooc1.chaoxing.com/mooc-ans/work/doHomeWorkNew?redo=1">重做</a>'
        )
        meta_http = parse_detail_meta(http_trusted, score=40)
        self.assertTrue(meta_http['can_redo'])
        self.assertEqual(
            meta_http['redo_url'],
            'https://mooc1.chaoxing.com/mooc-ans/work/doHomeWorkNew?redo=1',
        )

        for bad_href in (
            'http://evil.example/mooc-ans/work/doHomeWorkNew?redo=1',
            'https://evil.example/mooc-ans/work/doHomeWorkNew?redo=1',
            'https://mooc1.chaoxing.com.evil.example/mooc-ans/work/doHomeWorkNew?redo=1',
            '//evil.example/mooc-ans/work/doHomeWorkNew?redo=1',
            'https://mooc1.chaoxing.com/other/evil?redo=1',
            'https://mooc1.chaoxing.com:8443/mooc-ans/work/doHomeWorkNew?redo=1',
        ):
            with self.subTest(bad_href=bad_href):
                bad_html = (
                    '<div class="testTit_status">未达到及格线</div>'
                    f'<a class="jb_btn_bg" href="{bad_href}">重做</a>'
                )
                meta_bad = parse_detail_meta(bad_html, score=40)
                self.assertIsNone(meta_bad['redo_url'])
                self.assertFalse(meta_bad['can_redo'])

    def test_check_returns_question_feedback_and_redo_metadata(self):
        detail = """
        <div class="testTit_status">未达到及格线，还可重做 1 次</div>
        <a class="jb_btn_bg" href="/mooc-ans/work/redo?id=4">重做</a>
        <div class="TiMu singleQuesId" data="q1">
            <div class="newAnswerBx"><span class="marking_dui"></span><div class="answerCon">我的答案：A</div></div>
        </div>
        <div class="TiMu singleQuesId" data="q2">
            <div class="newAnswerBx"><span class="marking_cuo"></span><div class="answerCon">我的答案：B</div></div>
        </div>
        """
        reader = self.reader([records((1, 0)), records((1, 50)), detail])
        reader.capture_baseline()
        result = reader.check()
        self.assertEqual(result['result_status'], 'confirmed')
        self.assertEqual(result['score'], 50)
        self.assertFalse(result['passed'])
        self.assertTrue(result['can_redo'])
        self.assertEqual(result['remaining_redos'], 1)
        self.assertEqual(result['redo_url'], 'https://mooc1.chaoxing.com/mooc-ans/work/redo?id=4')
        self.assertTrue(result['has_question_feedback'])
        self.assertEqual([(q['id'], q['status']) for q in result['questions']], [('q1', 'right'), ('q2', 'wrong')])

    def test_parse_detail_meta_supports_redo_test_remaining_tag_and_retest_params(self):
        from api.work_result import parse_detail_meta

        html = """
        <div class="testTit_status">未达到及格线</div>
        <a class="jb_btn_bg" onclick="redoTest()">重做 <i>(剩余 2 次)</i></a>
        <input type="hidden" id="courseId" name="courseId" value="200001">
        <input type="hidden" id="classId" value="300001">
        <input type="hidden" name="workId" value="500001">
        <input type="hidden" name="jobid" value="work-500001">
        <script>
            var workAnswerId = "600001";
            let knowledgeid = '700001';
            const originJobId = "work-500001";
            var enc = "secretEncValue";
            var cpi = 400001;
        </script>
        """
        meta = parse_detail_meta(html, score=45)
        self.assertFalse(meta['passed'])
        self.assertTrue(meta['can_redo'])
        self.assertEqual(meta['remaining_redos'], 2)
        self.assertIsNone(meta['redo_url'])
        self.assertTrue(meta['uses_retest'])
        self.assertEqual(
            meta['retest_params'],
            {
                'courseId': '200001',
                'classId': '300001',
                'workId': '500001',
                'workAnswerId': '600001',
                'knowledgeid': '700001',
                'jobid': 'work-500001',
                'originJobId': 'work-500001',
                'enc': 'secretEncValue',
                'cpi': '400001',
            },
        )

    def test_check_merges_detail_retest_params_with_reader_fallback(self):
        detail = """
        <div class="testTit_status">未及格</div>
        <a class="jb_btn_bg" onclick="redoTest()">重做 <i>(剩余 1 次)</i></a>
        <input type="hidden" id="knowledgeid" value="99">
        <script>var enc = "pageEnc";</script>
        <div class="TiMu singleQuesId" data="q1">
            <div class="newAnswerBx"><span class="marking_cuo"></span><div class="answerCon">我的答案：A</div></div>
        </div>
        """
        reader = self.reader([records((1, 0)), records((1, 40)), detail])
        reader.capture_baseline()
        result = reader.check()
        self.assertTrue(result['can_redo'])
        self.assertEqual(result['remaining_redos'], 1)
        self.assertIsNone(result['redo_url'])
        self.assertTrue(result['uses_retest'])
        self.assertEqual(
            result['retest_params'],
            {
                'courseId': '1',
                'classId': '2',
                'cpi': '3',
                'workId': '4',
                'workAnswerId': '5',
                'knowledgeid': '99',
                'enc': 'pageEnc',
            },
        )

    def test_pending_grade_status_change_converges_immediately_without_waiting(self):
        before = (
            '<ul><li><span class="viewNum">第1次</span>'
            '<span class="viewStatus">未提交</span></li></ul>'
        )
        after = (
            '<ul><li><span class="viewNum">第1次</span>'
            '<span class="viewScore">待批阅</span></li></ul>'
        )
        reader = self.reader([before, after])
        reader.capture_baseline()
        result = reader.check()
        self.assertEqual(result['result_status'], 'pending_grade')
        self.assertIsNone(result['score'])
        self.assertEqual(result['reason'], '已提交，等待教师批阅')
        self.assertEqual(reader.wait.call_count, 0)
        self.assertEqual(reader.session.get.call_count, 2)

    def test_submit_time_change_with_none_score_converges_immediately(self):
        before = (
            '<ul><li><span class="viewNum">第1次</span>'
            '<span class="viewTime">2026-12-20 10:00:00</span></li></ul>'
        )
        after = (
            '<ul><li><span class="viewNum">第1次</span>'
            '<span class="viewTime">2026-12-20 10:05:12</span></li></ul>'
        )
        reader = self.reader([before, after])
        reader.capture_baseline()
        result = reader.check()
        self.assertEqual(result['result_status'], 'pending_grade')
        self.assertIsNone(result['score'])
        self.assertEqual(result['reason'], '已提交，等待教师批阅')
        self.assertEqual(reader.wait.call_count, 0)

    def test_subjective_quiz_uses_shorter_recheck_and_converges_to_pending_grade(self):
        session = Mock()
        pages = [records((1, None))] * 4
        replies = []
        for text in pages:
            reply = requests.Response()
            reply.status_code = 200
            reply._content = text.encode('utf8')
            reply.encoding = 'utf8'
            replies.append(reply)
        session.get.side_effect = replies
        wait = Mock(return_value=False)
        reader = WorkResultReader(
            session,
            {'courseId': '1', 'clazzId': '2', 'cpi': '3'},
            {'workId': '4', 'workAnswerId': '5'},
            cancelled=Mock(return_value=False),
            wait=wait,
            rate_limit=Mock(),
            has_subjective=True,
        )
        reader.capture_baseline()
        result = reader.check()
        self.assertEqual(result['result_status'], 'pending_grade')
        self.assertIsNone(result['score'])
        self.assertIn('主观题', result['reason'])
        self.assertEqual([call.args[0] for call in wait.call_args_list], [3.0, 5.0])
        self.assertEqual(session.get.call_count, 4)

    def _subjective_reader(self, pages):
        session = Mock()
        replies = []
        for text in pages:
            reply = requests.Response()
            reply.status_code = 200
            reply._content = text.encode('utf8')
            reply.encoding = 'utf8'
            replies.append(reply)
        session.get.side_effect = replies
        wait = Mock(return_value=False)
        reader = WorkResultReader(
            session,
            {'courseId': '1', 'clazzId': '2', 'cpi': '3'},
            {'workId': '4', 'workAnswerId': '5'},
            cancelled=Mock(return_value=False),
            wait=wait,
            rate_limit=Mock(),
            has_subjective=True,
        )
        return reader, wait

    def test_subjective_quiz_zero_baseline_converges_to_pending_grade_on_third_attempt(self):
        baseline_html = (
            '<ul><li><span class="viewNum">第1次</span>'
            '<span class="viewScore">0.0分</span>'
            '<span class="viewTime">2026-12-22 10:00:00</span></li></ul>'
        )
        pending_html = (
            '<ul><li data-status="pending_grade"><span class="viewNum">第1次</span>'
            '<span class="viewScore">0.0分</span>'
            '<span class="viewTime">2026-12-22 10:00:00</span></li></ul>'
        )
        time_updated_html = (
            '<ul><li><span class="viewNum">第1次</span>'
            '<span class="viewScore">0.0分</span>'
            '<span class="viewTime">2026-12-22 10:05:12</span></li></ul>'
        )

        # 第 1、2 次仍为 0.0 基线，第 3 次更新为 pending_grade
        reader, wait = self._subjective_reader([baseline_html, baseline_html, baseline_html, pending_html])
        reader.capture_baseline()
        result = reader.check()
        self.assertEqual(result['result_status'], 'pending_grade')
        self.assertEqual(result['score'], 0.0)
        self.assertEqual([call.args[0] for call in wait.call_args_list], [3.0, 5.0])

        # 第 1、2 次仍为 0.0 基线，第 3 次仅 submit_time 变化
        reader_time, wait_time = self._subjective_reader([baseline_html, baseline_html, baseline_html, time_updated_html])
        reader_time.capture_baseline()
        result_time = reader_time.check()
        self.assertEqual(result_time['result_status'], 'pending_grade')
        self.assertEqual([call.args[0] for call in wait_time.call_args_list], [3.0, 5.0])

        # 第 1 次即命中 pending_grade 时提前返回，不等待
        reader_fast, wait_fast = self._subjective_reader([baseline_html, pending_html])
        reader_fast.capture_baseline()
        result_fast = reader_fast.check()
        self.assertEqual(result_fast['result_status'], 'pending_grade')
        self.assertEqual(wait_fast.call_count, 0)

    def test_parse_records_meta_extracts_extended_status_and_submit_time_fields(self):
        html = """
        <ul>
            <li data-status="pending_grade" data-submit-time="1766397912000">
                <span class="viewNum">第1次</span>
                <span class="viewScore">0.0分</span>
            </li>
            <li>
                <span class="viewNum">第2次</span>
                <span class="viewScore">0.0分</span>
                <span class="viewStatus">已提交</span>
                <span class="tag" title="等待老师批改"></span>
                <time datetime="2026-12-22T10:05:12">刚刚</time>
            </li>
            <li>
                <span class="viewNum">第3次</span>
                <span class="viewScore">0.0分</span>
                <input type="hidden" name="recordStatus" value="ungraded">
                <input type="hidden" id="submitTime" value="2026年12月22日 10:08:30">
            </li>
            <li>
                <span class="viewNum">第4次</span>
                <span class="viewScore">85分</span>
                <span class="workStatus">已评阅</span>
                <span title="提交时间：12-22 10:15">详情</span>
            </li>
            <li>
                <span class="viewNum">第5次</span>
                <span class="viewScore">0分</span>
                <span>草稿</span>
            </li>
        </ul>
        """
        meta = parse_records_meta(html)
        self.assertEqual(meta[1], {'score': 0.0, 'status': 'pending_grade', 'submit_time': '1766397912000'})
        self.assertEqual(meta[2], {'score': 0.0, 'status': 'pending_grade', 'submit_time': '2026-12-22T10:05:12'})
        self.assertEqual(meta[3], {'score': 0.0, 'status': 'pending_grade', 'submit_time': '2026年12月22日 10:08:30'})
        self.assertEqual(meta[4], {'score': 85.0, 'status': 'completed', 'submit_time': '12-22 10:15'})
        self.assertEqual(meta[5], {'score': 0.0, 'status': 'unsubmitted', 'submit_time': None})

    def test_subjective_quiz_logs_debug_snapshot_when_unchanged(self):
        unchanged_html = (
            '<ul><li data-extra="raw-html-marker">'
            '<span class="viewNum">第1次</span>'
            '<span class="viewScore">0.0分</span>'
            '<span class="viewStatus">未提交</span>'
            '<span class="viewTime">2026-12-22 10:00:00</span>'
            '</li></ul>'
        )
        reader, wait = self._subjective_reader([unchanged_html] * 4)
        reader.capture_baseline()

        stream = io.StringIO()
        sink_id = logger.add(stream, level='DEBUG')
        try:
            result = reader.check()
            logger.complete()
        finally:
            logger.remove(sink_id)

        self.assertEqual(result['result_status'], 'unknown')
        self.assertEqual(result['reason'], '未见本次提交引起的作答记录变化')
        self.assertEqual([call.args[0] for call in wait.call_args_list], [3.0, 5.0])
        debug_output = stream.getvalue()
        self.assertIn('主观题成绩回查未检测到作答记录变化', debug_output)
        self.assertIn("'status': 'unsubmitted'", debug_output)
        self.assertIn("'submit_time': '2026-12-22 10:00:00'", debug_output)
        self.assertNotIn('raw-html-marker', debug_output)
