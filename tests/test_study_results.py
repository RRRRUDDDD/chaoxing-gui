import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

import requests

import main
from api.base import Account, Chaoxing, StudyResult
from api.live_process import LiveProcessor
from tests.test_scheduler import COURSE, config, point


class StudyResultTests(unittest.TestCase):
    def setUp(self):
        self.client = Chaoxing(account=Account('offline', 'secret'), tiku=None)
        self.client.rate_limiter = Mock()
        self.addCleanup(self.client.close)

    def response(self, status, body=b'{}'):
        response = requests.Response()
        response.status_code = status
        response._content = body
        response.url = 'https://example.invalid/cards'
        return response

    def test_http_503_cannot_become_a_successful_empty_chapter(self):
        session = SimpleNamespace(get=Mock(return_value=self.response(503)))
        done = Mock()
        with patch.object(self.client.session_manager, 'get_session', return_value=session):
            with self.assertRaises(requests.HTTPError):
                main.process_chapter(self.client, COURSE, point(), 1, config(chapter_done_callback=done))
        done.assert_not_called()

    def test_empty_page_failure_is_propagated(self):
        session = SimpleNamespace(get=Mock(return_value=self.response(200)))
        with patch.object(self.client.session_manager, 'get_session', return_value=session), \
             patch('api.base.decode_course_card', return_value=([], {})), \
             patch.object(self.client, 'study_emptypage', return_value=StudyResult.ERROR):
            with self.assertRaises(requests.RequestException):
                self.client.get_job_list(COURSE, point())

    def test_confirmed_empty_page_has_an_explicit_empty_result(self):
        session = SimpleNamespace(get=Mock(return_value=self.response(200)))
        with patch.object(self.client.session_manager, 'get_session', return_value=session), \
             patch('api.base.decode_course_card', return_value=([], {})), \
             patch.object(self.client, 'study_emptypage', return_value=StudyResult.SUCCESS):
            result = main.process_chapter(self.client, COURSE, point(jobCount=0), 1, config())
        self.assertEqual(result, main.ChapterResult.EMPTY)

    def test_passed_jobs_across_cards_are_preserved_without_empty_page_request(self):
        session = SimpleNamespace(get=Mock(side_effect=[
            self.response(200, b'<script>mArg={};</script>'),
            self.response(200, b'<script>mArg={};</script>'),
            self.response(200, b'<div></div>'),
        ]))
        passed = [{'type': 'read', 'jobid': 'j1'}, {'type': 'read', 'jobid': 'j2'}]
        responses = [( [], {'passed_jobs': [job]}) for job in passed]
        with patch.object(self.client.session_manager, 'get_session', return_value=session), \
             patch('api.base.decode_course_card', side_effect=responses), \
             patch.object(self.client, 'study_emptypage') as empty:
            result = main.process_chapter(self.client, COURSE, point(jobCount=2), 1, config())
        self.assertEqual(result, main.ChapterResult.SUCCESS)
        empty.assert_not_called()

    def test_web_outcome_remains_partial_after_pending_list_shrinks(self):
        import app
        from api.task_state import TaskStore
        store = TaskStore()
        self.addCleanup(store.close)
        task_id = store.create('offline', app._initial_status(), {'courses': [], 'active_jobs': {}})
        progress = app._StudyProgress(store, task_id)
        progress.set_courses([COURSE])
        chapter = point(jobCount=2)
        snapshot = {'points': [chapter]}
        progress.add_chapters(COURSE, snapshot)
        first, second = ({'type': 'read', 'jobid': key} for key in ('j1', 'j2'))
        client = SimpleNamespace(rate_limiter=Mock(), get_job_list=Mock(side_effect=[
            ([first, second], {})] + [([second], {})] * 4))
        with patch('api.study_runner.process_job', side_effect=lambda _client, _course, job, *_a, **_k:
                   StudyResult.SUCCESS if job['jobid'] == 'j1' else StudyResult.ERROR):
            result = main.process_course(client, COURSE, config(chapter_result_callback=progress.chapter_result),
                                         point_list=snapshot)
        progress.finish_course(COURSE, result)
        self.assertEqual(progress.outcome(), 'partial')
        self.assertEqual(store.get_status(task_id)['stats']['completed_tasks'], 1)

    def test_disabled_question_provider_is_a_skip(self):
        self.assertEqual(self.client.study_work(COURSE, {}, {}), StudyResult.SKIPPED)

    def test_forbidden_recovery_feeds_refreshed_duration_into_later_reports(self):
        session = SimpleNamespace(get=Mock(return_value=Mock(status_code=200, json=Mock(return_value={
            'status': 'success', 'duration': 100, 'dtoken': 'old-token'}))), cookies=[])
        job = {'name': 'video', 'playTime': 91000, 'objectid': 'obj', 'jobid': 'j',
               'otherinfo': '{}', 'videoFaceCaptureEnc': '', 'attDuration': 60,
               'attDurationEnc': '', 'rt': '0.9'}
        with patch.object(self.client.session_manager, 'get_session', return_value=session), \
             patch.object(self.client, 'video_progress_log',
                          side_effect=[(False, 403), (True, 200)]) as log, \
             patch.object(self.client, '_recover_after_forbidden',
                          return_value={'dtoken': 'new-token', 'duration': 250}), \
             patch('api.base.time.sleep'), \
             patch('api.base._open_progress', return_value=Mock()):
            result = self.client.study_video(COURSE, job, {}, 1)
        self.assertEqual(result, StudyResult.SUCCESS)
        self.assertEqual(log.call_count, 2)
        # The report after recovery must use the refreshed duration/token;
        # replaying the stale ones kept failing with 403.
        self.assertEqual(log.call_args_list[1].args[5], 250)
        self.assertEqual(log.call_args_list[1].args[4], 'new-token')

    def test_forbidden_recovery_accepts_string_duration_from_platform(self):
        session = SimpleNamespace(get=Mock(return_value=Mock(status_code=200, json=Mock(return_value={
            'status': 'success', 'duration': 100, 'dtoken': 'old-token'}))), cookies=[])
        job = {'name': 'video', 'playTime': 91000, 'objectid': 'obj', 'jobid': 'j',
               'otherinfo': '{}', 'videoFaceCaptureEnc': '', 'attDuration': 60,
               'attDurationEnc': '', 'rt': '0.9'}
        with patch.object(self.client.session_manager, 'get_session', return_value=session), \
             patch.object(self.client, 'video_progress_log',
                          side_effect=[(False, 403), (True, 200)]) as log, \
             patch.object(self.client, '_recover_after_forbidden',
                          return_value={'dtoken': 'new-token', 'duration': '250'}), \
             patch('api.base.time.sleep'), \
             patch('api.base._open_progress', return_value=Mock()):
            result = self.client.study_video(COURSE, job, {}, 1)
        self.assertEqual(result, StudyResult.SUCCESS)
        # The string duration must be coerced to int before feeding enc/clipTime.
        self.assertEqual(log.call_args_list[1].args[5], 250)

    def test_forbidden_recovery_without_playtime_keeps_the_play_position(self):
        session = SimpleNamespace(get=Mock(return_value=Mock(status_code=200, json=Mock(return_value={
            'status': 'success', 'duration': 100, 'dtoken': 'old-token'}))), cookies=[])
        job = {'name': 'video', 'playTime': 91000, 'objectid': 'obj', 'jobid': 'j',
               'otherinfo': '{}', 'videoFaceCaptureEnc': '', 'attDuration': 60,
               'attDurationEnc': '', 'rt': '0.9'}
        with patch.object(self.client.session_manager, 'get_session', return_value=session), \
             patch.object(self.client, 'video_progress_log',
                          side_effect=[(False, 403), (True, 200)]) as log, \
             patch.object(self.client, '_recover_after_forbidden',
                          return_value={'dtoken': 'new-token', 'duration': 250}), \
             patch('api.base.time.sleep'), \
             patch('api.base._open_progress', return_value=Mock()):
            self.client.study_video(COURSE, job, {}, 1)
        # /ananas/status has no playTime field, so the in-flight position (91s)
        # must survive the refresh instead of being reset by a stale default.
        self.assertEqual(log.call_args_list[1].args[6], 91)

    def exercise_work(
        self,
        *,
        save_only=False,
        expired=False,
        query_error=False,
        undecodable=False,
        supplied_question=None,
        supplied_questions=None,
        answer="A",
        cover_rate=0,
    ):
        question = {'id': 'q1', 'title': 'Offline question', 'type': 'single',
                    'options': 'A. first\nB. second', 'answerField': {}}
        if supplied_questions is not None:
            q_list = supplied_questions
            question = q_list[0]
        else:
            if supplied_question is not None:
                question = supplied_question
            if undecodable:
                question['undecodable'] = True
            q_list = [question]
        questions = {'questions': q_list}
        provider = Mock()
        provider.DISABLE = False
        provider.COVER_RATE = cover_rate
        provider.get_submit_params = Mock(return_value='1' if save_only else '')
        if query_error:
            provider.query = Mock(side_effect=RuntimeError('query failed'))
        elif callable(answer):
            provider.query = Mock(side_effect=answer)
        else:
            provider.query = Mock(return_value=answer)
        self.client.tiku = provider
        session = Mock()
        session.get.return_value = Mock(text='<form>offline</form>', status_code=200)
        session.post.return_value = Mock(status_code=200)
        session.post.return_value.json.return_value = {
            'status': not expired, 'msg': '作业已过期' if expired else 'accepted'}
        job = {'jobid': 'work-1', 'enc': 'offline-token'}
        info = {'knowledgeid': 'chapter', 'ktoken': 'offline-token', 'cpi': 'cpi'}
        with patch.object(self.client.session_manager, 'get_session', return_value=session), \
             patch('api.base.decode_questions_info', return_value=questions):
            if query_error:
                with self.assertRaisesRegex(RuntimeError, 'query failed'):
                    self.client.study_work(COURSE, job, info)
                session.post.assert_not_called()
                return None
            result = self.client.study_work(COURSE, job, info)
        self.provider = provider
        self.question = question
        self.session = session
        self.posted_form = session.post.call_args.kwargs['data'] if session.post.called else None
        return result

    def test_ambiguous_answer_does_not_increase_coverage(self):
        q = {'id': 'q1', 'title': 'Q', 'type': 'single',
             'options': 'A. TCP/IP' + chr(10) + 'B. UDP', 'answerField': {}}
        res = self.exercise_work(save_only=True, supplied_question=q, answer='TCP')
        self.assertEqual(res, StudyResult.SKIPPED)
        self.assertEqual(q['answerSourceq1'], 'random')
        self.assertIsNone(self.posted_form)

        # When another question IS covered (50% coverage), saving posts only the covered answer.
        q1 = {'id': 'q1', 'title': 'Q1', 'type': 'single',
              'options': 'A. TCP/IP\nB. UDP', 'answerField': {}}
        q2 = {'id': 'q2', 'title': 'Q2', 'type': 'single',
              'options': 'A. HTTP\nB. FTP', 'answerField': {}}
        res_partial = self.exercise_work(
            save_only=True,
            supplied_questions=[q1, q2],
            answer=lambda item: 'TCP' if item['id'] == 'q1' else 'A',
        )
        self.assertEqual(res_partial, StudyResult.SKIPPED)
        self.assertIsNotNone(self.posted_form)
        self.assertEqual(q1['answerSourceq1'], 'random')
        self.assertEqual(self.posted_form['answerq1'], '')
        self.assertEqual(self.posted_form['answerq2'], 'A')

    def test_completion_answers_reach_individual_form_fields(self):
        q = {'id': 'q1', 'title': 'Q', 'type': 'completion', 'options': '',
             'answerField': {'answerq1_0': '', 'answerq1_1': '', 'answertypeq1': '2'}}
        self.exercise_work(save_only=True, supplied_question=q, answer='甲#乙')
        self.assertEqual(self.posted_form['answerq1_0'], '甲')
        self.assertEqual(self.posted_form['answerq1_1'], '乙')
        self.assertEqual(q['answerSourceq1'], 'cover')
        self.exercise_work(save_only=True, supplied_question=q, answer='甲')
        self.assertEqual(q['answerSourceq1'], 'random')
        self.assertIsNone(self.posted_form)

    def test_zero_coverage_auto_mode_skips_empty_save_post(self):
        q1 = {'id': 'q1', 'title': 'Q1', 'type': 'single', 'options': 'A. 1\nB. 2', 'answerField': {}}
        q2 = {'id': 'q2', 'title': 'Q2', 'type': 'single', 'options': 'A. 3\nB. 4', 'answerField': {}}
        with patch('api.base.logger') as mock_logger:
            result = self.exercise_work(
                save_only=False,
                cover_rate=0.8,
                supplied_questions=[q1, q2],
                answer=None,
            )
        self.assertEqual(result, StudyResult.SKIPPED)
        self.session.post.assert_not_called()
        info_msgs = [' '.join(str(a) for a in call.args) for call in mock_logger.info.call_args_list]
        self.assertTrue(any('题库覆盖率为 0%' in msg and '已跳过保存请求' in msg for msg in info_msgs))

    def test_partial_coverage_below_threshold_still_saves_draft(self):
        q1 = {'id': 'q1', 'title': 'Q1', 'type': 'single', 'options': 'A. 1\nB. 2', 'answerField': {}}
        q2 = {'id': 'q2', 'title': 'Q2', 'type': 'single', 'options': 'A. 3\nB. 4', 'answerField': {}}
        result = self.exercise_work(
            save_only=False,
            cover_rate=0.8,
            supplied_questions=[q1, q2],
            answer=lambda item: 'A' if item['id'] == 'q1' else None,
        )
        self.assertEqual(result, StudyResult.SKIPPED)
        self.session.post.assert_called_once()
        self.assertEqual(self.posted_form['pyFlag'], '1')
        self.assertEqual(self.posted_form['answerq1'], 'A')
        self.assertEqual(self.posted_form['answerq2'], '')

    def test_unfinished_teacher_quiz_returns_skipped_and_runner_does_not_retry_five_times(self):
        provider = Mock()
        provider.DISABLE = False
        self.client.tiku = provider
        session = Mock()
        session.get.return_value = self.response(200, '<div>教师未创建完成该测验</div>'.encode('utf-8'))
        job = {'type': 'workid', 'jobid': 'work-unfinished', 'enc': 'tok'}
        info = {'knowledgeid': 'k-1', 'ktoken': 'kt', 'cpi': 'cpi', 'chapter_title': '第3章'}

        with patch.object(self.client.session_manager, 'get_session', return_value=session), \
             patch('api.base.logger') as mock_logger:
            result = self.client.study_work(COURSE, job, info)
        self.assertEqual(result, StudyResult.SKIPPED)
        self.assertEqual(session.get.call_count, 1)
        warn_msgs = [' '.join(str(a) for a in call.args) for call in mock_logger.warning.call_args_list]
        self.assertTrue(any('work-unfinished' in msg and '教师未创建完成该测验' in msg for msg in warn_msgs))

        # End-to-end with StudyRunner (process_course / JobProcessor): must NOT retry 5 times.
        session.get.reset_mock()
        chapter = point(id='k-1', title='第3章')
        with patch.object(self.client.session_manager, 'get_session', return_value=session), \
             patch.object(self.client, 'get_job_list', return_value=([job], info)) as get_jobs, \
             patch('api.study_runner.verify_course', return_value={'status': 'unknown'}):
            outcome = main.process_course(
                self.client,
                COURSE,
                config(retry_interval=0),
                point_list={'points': [chapter]},
            )
        self.assertEqual(len(outcome.tasks), 1)
        self.assertEqual(outcome.tasks[0].result, main.ChapterResult.SKIPPED)
        self.assertEqual(outcome.tasks[0].tries, 0)
        self.assertEqual(get_jobs.call_count, 1)
        self.assertEqual(session.get.call_count, 1)

    def test_work_page_parse_exception_logs_jobid_and_type_and_returns_error(self):
        provider = Mock()
        provider.DISABLE = False
        self.client.tiku = provider
        session = Mock()
        session.get.return_value = self.response(200, b'<form>broken</form>')
        job = {'jobid': 'work-parse-err', 'enc': 'tok'}
        info = {'knowledgeid': 'k-2', 'ktoken': 'kt', 'cpi': 'cpi', 'chapter_title': '第4章'}

        with patch.object(self.client.session_manager, 'get_session', return_value=session), \
             patch('api.base.decode_questions_info', side_effect=AttributeError('unexpected attrs')), \
             patch('api.base.logger') as mock_logger:
            result = self.client.study_work(COURSE, job, info)

        self.assertEqual(result, StudyResult.ERROR)
        err_msgs = [' '.join(str(a) for a in call.args) for call in mock_logger.error.call_args_list]
        self.assertTrue(
            any('work-parse-err' in msg and 'AttributeError' in msg and 'unexpected attrs' in msg for msg in err_msgs)
        )

    def test_saved_but_unsubmitted_work_is_skipped(self):
        self.assertEqual(self.exercise_work(save_only=True), StudyResult.SKIPPED)

    def test_expired_work_is_skipped(self):
        self.assertEqual(self.exercise_work(expired=True), StudyResult.SKIPPED)

    def test_submitted_work_is_completed(self):
        self.assertEqual(self.exercise_work(), StudyResult.SUCCESS)

    def test_result_reader_never_checks_saved_or_failed_submissions(self):
        with patch('api.base.WorkResultReader') as reader:
            self.exercise_work(save_only=True)
            reader.assert_not_called()
            self.exercise_work(expired=True)
            reader.return_value.check.assert_not_called()

    def test_result_reader_is_informational_after_success(self):
        with patch('api.base.WorkResultReader') as reader:
            reader.return_value.check.return_value = {
                'result_status': 'unknown', 'score': None, 'reason': 'timeout',
            }
            self.assertEqual(self.exercise_work(), StudyResult.SUCCESS)
            reader.return_value.capture_baseline.assert_called_once()
            reader.return_value.check.assert_called_once()

    def test_undecodable_question_skips_the_question_bank(self):
        self.exercise_work(undecodable=True)
        self.provider.query.assert_not_called()
        self.assertEqual(self.question['answerSourceq1'], 'random')

    def test_ai_worker_failure_prevents_form_submission(self):
        self.exercise_work(query_error=True)

    def test_live_failure_is_reported_by_job(self):
        self.client.session_manager.set_cookies({'_uid': 'offline'})
        with patch('api.study_runner.LiveProcessor.run_live', return_value=False):
            result = main.process_job(self.client, COURSE, {'type': 'live', 'jobid': 'j'}, {}, 1)
        self.assertEqual(result, StudyResult.ERROR)

    def test_failed_live_retry_does_not_report_completion(self):
        live = Mock(name='offline-live')
        live.get_status.return_value = {'temp': {'data': {'duration': 59}}}
        live.do_finish.return_value = False
        with patch('api.base.time.sleep'):
            self.assertFalse(LiveProcessor.run_live(live))
        self.assertEqual(live.do_finish.call_count, 2)

    def test_cli_failure_does_not_send_success_notification_and_closes_client(self):
        client = Mock()
        client.login.return_value = {'status': True}
        client.get_course_list.return_value = [COURSE]
        notification = Mock()
        notification.get_notification_from_config.return_value = notification
        common = config(course_list=['course-1'])
        outcome = main.CourseResult((main.ChapterTask(0, point(), main.ChapterResult.ERROR),))
        with patch('main.init_config', return_value=(common, {}, {})), \
             patch('main.init_chaoxing', return_value=client), \
             patch('main.Notification', return_value=notification), \
             patch('main.process_course', return_value=outcome):
            self.assertEqual(main.main(), 1)
        self.assertNotIn('所有课程学习任务已完成', notification.send.call_args.args[0])
        client.close.assert_called_once()

    def test_study_video_caps_repeated_unpassed_finish_reports(self):
        session = SimpleNamespace(
            get=Mock(return_value=Mock(status_code=200, json=Mock(return_value={
                'status': 'success', 'duration': 100, 'dtoken': 'tok',
            }))),
            cookies=[],
        )
        job = {
            'name': 'stuck-video', 'playTime': 99000, 'objectid': 'obj', 'jobid': 'j-stuck',
            'otherinfo': '{}', 'videoFaceCaptureEnc': '', 'attDuration': 60,
            'attDurationEnc': '', 'rt': '0.9',
        }
        # Advance clock past duration after the initial report so subsequent reports are at play_time == duration.
        clock = iter([1000.0, 1000.0, 1010.0, 1010.0, 1015.0, 1020.0, 1025.0, 1030.0, 1035.0, 1040.0])
        with patch.object(self.client.session_manager, 'get_session', return_value=session), \
             patch.object(self.client, 'video_progress_log', return_value=(False, 200)) as log, \
             patch('api.base.time.time', side_effect=lambda: next(clock, 1050.0)), \
             patch('api.base.time.sleep') as sleep_mock, \
             patch('api.base._open_progress', return_value=Mock()):
            result = self.client.study_video(COURSE, job, {}, 1.0)
        self.assertEqual(result, StudyResult.ERROR)
        # 1 initial report at 99s + 5 consecutive finish reports at 100s (isdrag=4) -> aborted without infinite loop.
        finish_calls = [c for c in log.call_args_list if c.kwargs.get('_isdrag') == 4]
        self.assertEqual(len(finish_calls), 5)
        self.assertTrue(sleep_mock.called)

    def test_video_progress_log_aborts_immediately_on_200_login_html(self):
        login_html = self.response(200, b'<html><form action="https://passport2.chaoxing.com/fanyalogin"></form></html>')
        login_html.url = 'https://passport2.chaoxing.com/login'
        session = SimpleNamespace(get=Mock(return_value=login_html), headers={}, cookies=[])
        self.client.video_log_limiter = Mock()

        for rt_val in ('0.9', ''):
            with self.subTest(rt=rt_val):
                session.get.reset_mock()
                job = {
                    'name': 'login-video', 'playTime': 0, 'objectid': 'obj', 'jobid': 'j-login',
                    'otherinfo': '{}', 'videoFaceCaptureEnc': '', 'attDuration': 0,
                    'attDurationEnc': '', 'rt': rt_val,
                }
                with patch.object(self.client, 'get_uid', return_value='uid-1'):
                    passed, state = self.client.video_progress_log(
                        session, COURSE, job, {}, 'dtoken', 100, 100, headers={}, _isdrag=4,
                    )
                self.assertFalse(passed)
                self.assertEqual(state, 401)
                self.assertEqual(session.get.call_count, 1)

        # End-to-end study_video immediately exits with ERROR on first login-page report.
        status_resp = Mock(status_code=200, json=Mock(return_value={
            'status': 'success', 'duration': 100, 'dtoken': 'tok',
        }))
        study_session = SimpleNamespace(get=Mock(side_effect=[status_resp, login_html]), headers={}, cookies=[])
        job = {
            'name': 'login-video', 'playTime': 0, 'objectid': 'obj', 'jobid': 'j-login',
            'otherinfo': '{}', 'videoFaceCaptureEnc': '', 'attDuration': 0,
            'attDurationEnc': '', 'rt': '0.9',
        }
        with patch.object(self.client.session_manager, 'get_session', return_value=study_session), \
             patch.object(self.client, 'get_uid', return_value='uid-1'), \
             patch('api.base._open_progress', return_value=Mock()):
            res = self.client.study_video(COURSE, job, {}, 1.0)
        self.assertEqual(res, StudyResult.ERROR)
        self.assertEqual(study_session.get.call_count, 2)

    def test_login_post_work_form_and_study_read_handle_malformed_json_safely(self):
        # 1. login() handles non-JSON and non-dict JSON safely
        for payload_mode in ('invalid_json', 'list_json'):
            with self.subTest(endpoint='login', mode=payload_mode):
                resp = Mock(status_code=200, text='<html>waf</html>')
                resp.raise_for_status.return_value = None
                if payload_mode == 'invalid_json':
                    resp.json.side_effect = ValueError('not json')
                else:
                    resp.json.return_value = ['unexpected', 'list']
                sess = Mock()
                sess.post.return_value = resp
                with patch.object(self.client.session_manager, 'get_session', return_value=sess):
                    out = self.client.login(login_with_cookies=False)
                self.assertFalse(out['status'])

        # 2. _post_work_form() handles non-JSON and non-dict JSON safely
        for payload_mode in ('invalid_json', 'list_json'):
            with self.subTest(endpoint='_post_work_form', mode=payload_mode):
                resp = Mock(status_code=200, text='not json')
                if payload_mode == 'invalid_json':
                    resp.json.side_effect = ValueError('not json')
                else:
                    resp.json.return_value = 'scalar'
                sess = Mock()
                sess.post.return_value = resp
                ok, terminal = self.client._post_work_form(sess, {'pyFlag': ''})
                self.assertFalse(ok)
                self.assertEqual(terminal, StudyResult.ERROR)

        # 3. study_read() handles non-JSON and non-dict JSON safely
        for payload_mode in ('invalid_json', 'list_json'):
            with self.subTest(endpoint='study_read', mode=payload_mode):
                resp = Mock(status_code=200, text='not json')
                if payload_mode == 'invalid_json':
                    resp.json.side_effect = ValueError('not json')
                else:
                    resp.json.return_value = 123
                sess = Mock()
                with patch.object(self.client.session_manager, 'get_session', return_value=sess), \
                        patch.object(self.client, '_get_past_captcha', return_value=resp):
                    res = self.client.study_read(
                        COURSE,
                        {'jobid': 'r1', 'jtoken': 'jt'},
                        {'knowledgeid': 'k1'},
                    )
                self.assertEqual(res, StudyResult.ERROR)


if __name__ == '__main__':
    unittest.main()
