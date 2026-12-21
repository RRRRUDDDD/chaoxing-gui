import contextvars
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

import main
from api.base import StudyResult
from api.exceptions import InputFormatError


COURSE = {'courseId': 'course-1', 'clazzId': 'class-1', 'cpi': 'cpi', 'title': 'Course'}


def point(index=1, **values):
    return {'id': str(index), 'title': f'Chapter {index}', 'has_finished': False,
            'jobCount': 1, **values}


def config(**values):
    return {'jobs': 2, 'speed': 1.0, 'retry_interval': 0,
            'notopen_action': 'retry', **values}


class SchedulerTests(unittest.TestCase):
    def test_cancel_wakes_long_retry_without_failing_completed_jobs(self):
        cancel = threading.Event()
        retry_waiting = threading.Event()
        callback = Mock()
        chapter = point(jobCount=2)
        client = SimpleNamespace(rate_limiter=Mock(), get_job_list=Mock(return_value=(
            [{'type': 'read', 'jobid': 'done'}, {'type': 'read', 'jobid': 'pending'}], {})))
        processor = main.JobProcessor(client, COURSE, [main.ChapterTask(0, chapter)],
                                      config(retry_interval=300, cancel_check=cancel.is_set,
                                             chapter_result_callback=callback))
        wait = processor._stop.wait

        def wait_for_retry(timeout):
            retry_waiting.set()
            return wait(timeout)

        results = []
        runner = threading.Thread(target=lambda: results.append(processor.run()), daemon=True)
        with patch.object(processor._stop, 'wait', side_effect=wait_for_retry), \
             patch('api.study_runner.process_job', side_effect=lambda _client, _course, job, *_args, **_kwargs:
                   StudyResult.SUCCESS if job['jobid'] == 'done' else StudyResult.ERROR) as jobs:
            runner.start()
            try:
                self.assertTrue(retry_waiting.wait(3))
                cancel.set()
                runner.join(3)
            finally:
                processor._stop.set()
                runner.join(3)
        self.assertFalse(runner.is_alive())
        self.assertEqual(len(results), 1)
        self.assertEqual(len(results[0].skipped), 1)
        self.assertEqual(results[0].failed, [])
        self.assertEqual(chapter['_task_stats'], {'total': 2, 'completed': 1, 'failed': 0, 'skipped': 1})
        callback.assert_called_once_with(COURSE, chapter, main.ChapterResult.SKIPPED)
        self.assertEqual(jobs.call_count, 2)
        self.assertTrue(all(not thread.is_alive() for thread in processor.threads))
        self.assertFalse(any(thread.name == 'chaoxing-cancel' for thread in threading.enumerate()))

    def test_stop_during_job_discovery_does_not_report_an_empty_chapter_done(self):
        cancel = threading.Event()
        done = Mock()

        def jobs(*args, **kwargs):
            cancel.set()
            return [], {}

        client = SimpleNamespace(rate_limiter=Mock(), get_job_list=Mock(side_effect=jobs))
        result = main.process_chapter(client, COURSE, point(), 1,
                                      config(cancel_check=cancel.is_set, chapter_done_callback=done))
        self.assertEqual(result, main.ChapterResult.SKIPPED)
        done.assert_not_called()

    def test_cancel_skips_pending_chapters_and_preserves_platform_completed_ones(self):
        tasks = [main.ChapterTask(0, point(1, has_finished=True)), main.ChapterTask(1, point(2))]
        processor = main.JobProcessor(Mock(session_manager=None), COURSE, tasks, config(cancel_check=lambda: True))
        with patch('api.study_runner.process_chapter') as process:
            result = processor.run()
        process.assert_not_called()
        self.assertEqual(result.completed, [tasks[0]])
        self.assertEqual(result.skipped, [tasks[1]])
        self.assertEqual(tasks[0].point['_task_stats']['completed'], 1)

    def test_exhausted_retry_propagates_failure_and_closes_threads(self):
        callback = Mock()
        task = main.ChapterTask(0, point())
        processor = main.JobProcessor(Mock(session_manager=None), COURSE, [task], config(chapter_result_callback=callback))
        with patch('api.study_runner.process_chapter', return_value=main.ChapterResult.ERROR) as run:
            result = processor.run()
        self.assertFalse(result.success)
        self.assertEqual(result.failed, [task])
        self.assertEqual(run.call_count, processor.max_tries)
        callback.assert_called_once_with(COURSE, task.point, main.ChapterResult.ERROR)
        self.assertTrue(all(not thread.is_alive() for thread in processor.threads))

    def test_successive_courses_leave_no_scheduler_threads(self):
        for _ in range(3):
            processor = main.JobProcessor(Mock(session_manager=None), COURSE, [main.ChapterTask(0, point())], config())
            with patch('api.study_runner.process_chapter', return_value=main.ChapterResult.SUCCESS):
                self.assertTrue(processor.run().success)
            self.assertTrue(all(not thread.is_alive() for thread in processor.threads))

    def test_unopened_chapter_is_skipped_or_failed(self):
        for action in ('continue', 'retry'):
            with self.subTest(action=action):
                processor = main.JobProcessor(Mock(session_manager=None), COURSE, [main.ChapterTask(0, point())],
                                              config(notopen_action=action))
                with patch('api.study_runner.process_chapter', return_value=main.ChapterResult.NOT_OPEN):
                    result = processor.run()
                self.assertFalse(result.success)
                self.assertEqual(len(result.skipped if action == 'continue' else result.failed), 1)

    def test_worker_exceptions_are_reported_and_joined(self):
        processor = main.JobProcessor(Mock(session_manager=None), COURSE, [main.ChapterTask(0, point())], config())
        with patch('api.study_runner.process_chapter', side_effect=RuntimeError('offline failure')):
            result = processor.run()
        self.assertEqual(len(result.failed), 1)
        self.assertTrue(all(not thread.is_alive() for thread in processor.threads))

    def test_partial_thread_start_failure_joins_already_started_retry_worker(self):
        original_start = threading.Thread.start
        def start(thread):
            if thread.name.startswith('chaoxing-worker-'):
                raise RuntimeError('cannot start worker')
            return original_start(thread)
        processor = main.JobProcessor(Mock(session_manager=None), COURSE,
                                      [main.ChapterTask(0, point())], config())
        with patch.object(threading.Thread, 'start', start):
            with self.assertRaisesRegex(RuntimeError, 'cannot start worker'):
                processor.run()
        self.assertTrue(all(not thread.is_alive() for thread in processor.threads))

    def test_task_context_reaches_workers_and_job_pool(self):
        marker = contextvars.ContextVar('scheduler_test_marker', default=None)
        token = marker.set('task-a')
        seen = []
        chaoxing = SimpleNamespace(rate_limiter=Mock(), get_job_list=Mock(return_value=(
            [{'type': 'read', 'jobid': 'j1'}, {'type': 'read', 'jobid': 'j2'}], {})))
        try:
            def run_job(*args, **kwargs):
                seen.append(marker.get())
                return StudyResult.SUCCESS
            with patch('api.study_runner.process_job', side_effect=run_job):
                result = main.JobProcessor(chaoxing, COURSE, [main.ChapterTask(0, point())], config()).run()
            self.assertTrue(result.success)
            self.assertEqual(seen, ['task-a', 'task-a'])
        finally:
            marker.reset(token)

    def test_partial_job_failure_does_not_call_done(self):
        done = Mock()
        chapter = point(jobCount=2)
        chaoxing = SimpleNamespace(rate_limiter=Mock(), get_job_list=Mock(return_value=(
            [{'type': 'read', 'jobid': 'j1'}, {'type': 'read', 'jobid': 'j2'}], {})))
        with patch('api.study_runner.process_job', side_effect=[StudyResult.SUCCESS, StudyResult.ERROR]):
            result = main.process_chapter(chaoxing, COURSE, chapter, 1, config(chapter_done_callback=done))
        self.assertEqual(result, main.ChapterResult.ERROR)
        self.assertEqual(chapter['_task_stats'], {'total': 2, 'completed': 1, 'failed': 1, 'skipped': 0})
        done.assert_not_called()

    def test_shrinking_retry_list_keeps_completed_job_counts(self):
        first = {'type': 'read', 'jobid': 'j1'}
        second = {'type': 'read', 'jobid': 'j2'}
        chapter = point(jobCount=2)
        client = SimpleNamespace(rate_limiter=Mock(), get_job_list=Mock(side_effect=[
            ([first, second], {}), ([second], {}), ([second], {})]))
        processor = main.JobProcessor(client, COURSE, [main.ChapterTask(0, chapter)], config())
        processor.max_tries = 3
        with patch('api.study_runner.process_job', side_effect=lambda _client, _course, job, *_args, **_kw:
                   StudyResult.SUCCESS if job['jobid'] == 'j1' else StudyResult.ERROR) as run:
            result = processor.run()
        self.assertFalse(result.success)
        self.assertEqual(chapter['_task_stats'], {'total': 2, 'completed': 1, 'failed': 1, 'skipped': 0})
        self.assertEqual(run.call_count, 4)

    def test_passed_metadata_finishes_retry_without_losing_prior_jobs(self):
        first = {'type': 'read', 'jobid': 'j1'}
        second = {'type': 'read', 'jobid': 'j2'}
        chapter = point(jobCount=2)
        client = SimpleNamespace(rate_limiter=Mock(), get_job_list=Mock(side_effect=[
            ([first, second], {}), ([], {'passed_jobs': [first, second]})]))
        with patch('api.study_runner.process_job', side_effect=[StudyResult.SUCCESS, StudyResult.ERROR]):
            result = main.JobProcessor(client, COURSE, [main.ChapterTask(0, chapter)], config()).run()
        self.assertTrue(result.success)
        self.assertEqual(result.tasks[0].result, main.ChapterResult.SUCCESS)
        self.assertEqual(chapter['_task_stats'], {'total': 2, 'completed': 2, 'failed': 0, 'skipped': 0})

    def test_missing_failed_job_without_passed_evidence_stays_failed(self):
        job = {'type': 'read', 'jobid': 'j1'}
        chapter = point()
        client = SimpleNamespace(rate_limiter=Mock(), get_job_list=Mock(side_effect=[
            ([job], {}), ([], {})]))
        processor = main.JobProcessor(client, COURSE, [main.ChapterTask(0, chapter)], config())
        processor.max_tries = 2
        with patch('api.study_runner.process_job', return_value=StudyResult.ERROR):
            result = processor.run()
        self.assertFalse(result.success)
        self.assertEqual(chapter['_task_stats']['failed'], 1)

    def test_skipped_jobs_are_not_completed(self):
        done = Mock()
        chaoxing = SimpleNamespace(rate_limiter=Mock(), get_job_list=Mock(return_value=(
            [{'type': 'workid', 'jobid': 'j1'}], {})))
        with patch('api.study_runner.process_job', return_value=StudyResult.SKIPPED):
            result = main.process_chapter(chaoxing, COURSE, point(), 1, config(chapter_done_callback=done))
        self.assertEqual(result, main.ChapterResult.SKIPPED)
        done.assert_not_called()

    def test_course_uses_provided_chapter_snapshot(self):
        chaoxing = Mock(session_manager=None)
        with patch('api.study_runner.process_chapter', return_value=main.ChapterResult.SUCCESS):
            result = main.process_course(chaoxing, COURSE, config(), point_list={'points': [point()]})
        self.assertTrue(result.success)
        chaoxing.get_course_point.assert_not_called()

    def test_invalid_concurrency_never_starts_threads(self):
        for value in (0, -1, 17, 1.5, True, None, 'bad'):
            with self.subTest(value=value), self.assertRaises((ValueError, InputFormatError)):
                main.JobProcessor(Mock(session_manager=None), COURSE, [main.ChapterTask(0, point())], config(jobs=value))

    def test_api_selection_rejects_empty_or_any_unknown_id(self):
        with patch('builtins.input', side_effect=AssertionError('API must not prompt')):
            for ids in ([], None, ['unknown'], ['course-1', 'unknown']):
                with self.subTest(ids=ids), self.assertRaises(InputFormatError):
                    main.filter_courses([COURSE], ids, interactive=False)
        self.assertEqual(main.filter_courses([COURSE], ['course-1', 'course-1']), [COURSE])

    def test_cli_blank_selection_explicitly_selects_all(self):
        with patch('builtins.input', return_value=''), patch('builtins.print'):
            self.assertEqual(main.filter_courses([COURSE], None, interactive=True), [COURSE])

    def test_locked_course_runs_serially_and_refreshes_lock_state(self):
        ch1 = point(1, need_unlock=False)
        ch2 = point(2, need_unlock=True)
        ch3 = point(3, need_unlock=True)
        tasks = [main.ChapterTask(0, ch1), main.ChapterTask(1, ch2), main.ChapterTask(2, ch3)]
        order = []
        active = 0
        max_active = 0
        active_lock = threading.Lock()
        client = Mock(session_manager=None)

        def refresh_points(course_id, clazz_id, cpi):
            if len(order) == 1:
                return {'points': [
                    {**ch1, 'has_finished': True, 'need_unlock': False},
                    {**ch2, 'need_unlock': False},
                    {**ch3, 'need_unlock': True},
                ]}
            return {'points': [
                {**ch1, 'has_finished': True, 'need_unlock': False},
                {**ch2, 'has_finished': True, 'need_unlock': False},
                {**ch3, 'need_unlock': False},
            ]}

        client.get_course_point.side_effect = refresh_points

        def process(_client, _course, pt, _speed, _cfg, **_kwargs):
            nonlocal active, max_active
            with active_lock:
                active += 1
                max_active = max(max_active, active)
                order.append(pt['id'])
            try:
                self.assertFalse(pt.get('need_unlock'))
                return main.ChapterResult.SUCCESS
            finally:
                with active_lock:
                    active -= 1

        processor = main.JobProcessor(client, COURSE, tasks, config(jobs=4))
        self.assertTrue(processor.serial_mode)
        with patch('api.study_runner.process_chapter', side_effect=process):
            result = processor.run()
        self.assertTrue(result.success)
        self.assertEqual(order, ['1', '2', '3'])
        self.assertEqual(max_active, 1)
        self.assertEqual(client.get_course_point.call_count, 2)
        client.get_course_point.assert_called_with('course-1', 'class-1', 'cpi')
        self.assertFalse(processor.blocked_tasks)

    def test_locked_course_still_checks_has_finished_chapters(self):
        # 保留 #657 防线：即使章节有 has_finished=True，也必须进入 process_chapter 检查待办任务
        ch1 = point(1, has_finished=True, need_unlock=False)
        ch2 = point(2, need_unlock=True)
        tasks = [main.ChapterTask(0, ch1), main.ChapterTask(1, ch2)]
        client = Mock(session_manager=None)
        client.get_course_point.return_value = {'points': [ch1, {**ch2, 'need_unlock': False}]}
        visited = []

        def process(_client, _course, pt, _speed, _cfg, **_kwargs):
            visited.append(pt['id'])
            return main.ChapterResult.SUCCESS

        processor = main.JobProcessor(client, COURSE, tasks, config(jobs=3))
        with patch('api.study_runner.process_chapter', side_effect=process):
            result = processor.run()
        self.assertTrue(result.success)
        self.assertEqual(visited, ['1', '2'])

    def test_locked_course_converges_when_prerequisite_fails_according_to_notopen_action(self):
        for action in ('continue', 'retry'):
            with self.subTest(action=action):
                ch1 = point(1, need_unlock=False)
                ch2 = point(2, need_unlock=True)
                tasks = [main.ChapterTask(0, ch1), main.ChapterTask(1, ch2)]
                callback = Mock()
                client = Mock(session_manager=None)
                client.get_course_point.return_value = {'points': [ch1, {**ch2, 'need_unlock': True}]}

                processor = main.JobProcessor(
                    client, COURSE, tasks,
                    config(jobs=3, notopen_action=action, chapter_result_callback=callback),
                )
                processor.max_tries = 1
                with patch('api.study_runner.process_chapter', return_value=main.ChapterResult.ERROR) as run:
                    result = processor.run()

                # 只执行了前置章，未对持续锁定的第 2 章做无效重试
                self.assertEqual(run.call_count, 1)
                self.assertEqual(client.get_course_point.call_count, 1)
                self.assertFalse(result.success)
                self.assertEqual(processor.blocked_tasks, [tasks[1]])
                if action == 'continue':
                    self.assertEqual(tasks[1].result, main.ChapterResult.SKIPPED)
                    self.assertEqual(result.skipped, [tasks[1]])
                    self.assertEqual(result.failed, [tasks[0]])
                else:
                    self.assertEqual(tasks[1].result, main.ChapterResult.ERROR)
                    self.assertEqual(result.failed, [tasks[0], tasks[1]])
                    self.assertIn('锁定', tasks[1].point.get('_error', ''))

    def test_unlocked_course_keeps_concurrent_workers(self):
        tasks = [main.ChapterTask(i, point(i + 1, need_unlock=False)) for i in range(2)]
        both_started = threading.Barrier(2, timeout=2)
        client = Mock(session_manager=None)

        def process(*_args, **_kwargs):
            both_started.wait()
            return main.ChapterResult.SUCCESS

        processor = main.JobProcessor(client, COURSE, tasks, config(jobs=2))
        self.assertFalse(processor.serial_mode)
        processor.max_tries = 1
        with patch('api.study_runner.process_chapter', side_effect=process):
            result = processor.run()
        self.assertTrue(result.success)
        client.get_course_point.assert_not_called()

    def test_locked_course_cancel_skips_remaining_without_refresh(self):
        cancel = threading.Event()
        ch1 = point(1, need_unlock=False)
        ch2 = point(2, need_unlock=True)
        tasks = [main.ChapterTask(0, ch1), main.ChapterTask(1, ch2)]
        client = Mock(session_manager=None)

        def process(_client, _course, pt, _speed, _cfg, **_kwargs):
            cancel.set()
            return main.ChapterResult.SKIPPED

        processor = main.JobProcessor(client, COURSE, tasks, config(jobs=3, cancel_check=cancel.is_set))
        with patch('api.study_runner.process_chapter', side_effect=process):
            result = processor.run()
        self.assertEqual(result.skipped, [tasks[0], tasks[1]])
        self.assertEqual(result.failed, [])
        client.get_course_point.assert_not_called()

    def test_locked_course_refresh_failure_still_converges_cleanly(self):
        ch1 = point(1, need_unlock=False)
        ch2 = point(2, need_unlock=True)
        tasks = [main.ChapterTask(0, ch1), main.ChapterTask(1, ch2)]
        client = Mock(session_manager=None)
        client.get_course_point.side_effect = RuntimeError('network error')

        processor = main.JobProcessor(client, COURSE, tasks, config(jobs=3, notopen_action='continue'))
        with patch('api.study_runner.process_chapter', return_value=main.ChapterResult.SUCCESS):
            result = processor.run()
        self.assertEqual(result.completed, [tasks[0]])
        self.assertEqual(result.skipped, [tasks[1]])
        self.assertEqual(processor.blocked_tasks, [tasks[1]])


if __name__ == '__main__':
    unittest.main()
