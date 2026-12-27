from copy import deepcopy
from unittest.mock import Mock, patch

from api.course_tools import CARDS_URL, COURSE_URL, STUDY_URL
from api.decode import decode_job_progress
from api.verification import verify_course
from tests.test_course_tools import COURSE, VIDEO, OfflineToolsCase, Response, card_page, course_page


def overview(done=1, total=1):
    return f'已完成任务点: <span>{done}</span>/{total}' + course_page()


class VerificationTests(OfflineToolsCase):
    def setUp(self):
        super().setUp()
        self.client.rate_limiter = Mock()

    def verify(self, pages, cancelled=None):
        self.session.get.side_effect = [Response(page) for page in pages]
        result = verify_course(self.client, COURSE, cancelled)
        self.session.post.assert_not_called()
        self.client.get_job_list.assert_not_called()
        for call in self.session.get.call_args_list:
            self.assertIn(call.args[0], {COURSE_URL, STUDY_URL, CARDS_URL})
            self.assertFalse(call.kwargs['allow_redirects'])
        return result

    def test_confirms_all_raw_tasks_without_calling_study_methods(self):
        result = self.verify([overview(), '<input id="cardcount" value="1">', card_page([VIDEO]), overview()])
        self.assertEqual(result['status'], 'confirmed')
        self.assertEqual(result['tasks_checked'], 1)

    def test_pending_and_unsupported_tasks_are_not_completed(self):
        pending = {**VIDEO, 'isPassed': False}
        result = self.verify([overview(0), '<input id="cardcount" value="1">', card_page([pending]), overview(0)])
        self.assertEqual(result['status'], 'pending')
        unsupported = {**VIDEO, 'type': 'unsupported', 'job': True}
        result = self.verify([overview(), '<input id="cardcount" value="1">', card_page([unsupported])])
        self.assertEqual(result['status'], 'unknown')

    def test_missing_aggregate_locked_and_bad_html_fail_closed(self):
        for page in [course_page(), '已完成任务点: 1/1' + course_page(((101, 'locked', True),)), '<html>unknown</html>']:
            with self.subTest(page=page):
                result = self.verify([page])
                self.assertEqual(result['status'], 'unknown')

    def test_missing_pass_flag_and_conflicting_duplicates_are_unknown(self):
        missing = deepcopy(VIDEO)
        missing.pop('isPassed')
        for cards in [[missing], [VIDEO, {**VIDEO, 'isPassed': False}]]:
            result = self.verify([overview(), '<input id="cardcount" value="1">', card_page(cards)])
            self.assertEqual(result['status'], 'unknown')

    def test_duplicate_pages_do_not_inflate_task_counts(self):
        result = self.verify([overview(), '<input id="cardcount" value="2">',
                              card_page([VIDEO]), card_page([VIDEO]), overview()])
        self.assertEqual(result['status'], 'confirmed')
        self.assertEqual(result['tasks_checked'], 1)

    def test_probe_requires_an_explicit_end(self):
        with patch('api.course_tools.MAX_PROBED_CARD_PAGES', 2):
            result = self.verify([overview(), '<html>chapter</html>', card_page([VIDEO]), card_page([VIDEO])])
            self.assertEqual(result['status'], 'unknown')
            result = self.verify([overview(), '<html>chapter</html>', card_page([VIDEO]),
                                  '<script>mArg="";</script>', overview()])
            self.assertEqual(result['status'], 'confirmed')

    def test_aggregate_mismatch_or_changed_snapshot_is_unknown(self):
        for after in [overview(0), overview(2, 2)]:
            result = self.verify([overview(), '<input id="cardcount" value="1">', card_page([VIDEO]), after])
            self.assertEqual(result['status'], 'unknown')
        result = self.verify([overview(2, 2), '<input id="cardcount" value="1">', card_page([VIDEO]), overview(2, 2)])
        self.assertEqual(result['status'], 'unknown')

    def test_cancelled_and_captcha_do_not_invoke_side_effects(self):
        self.assertEqual(self.verify([], lambda: True)['status'], 'cancelled')
        self.client.solve_captcha = Mock()
        with patch('api.http_helpers.is_captcha_response', return_value=True):
            self.assertEqual(self.verify([overview()])['status'], 'unknown')
        self.client.solve_captcha.assert_not_called()

    def test_progress_parser_rejects_inconsistent_or_impossible_counts(self):
        self.assertEqual(decode_job_progress(overview()), {'done': 1, 'total': 1})
        for page in ['已完成任务点: 2/1', '已完成任务点: 1/1 已完成任务点: 0/1', '<script>已完成任务点: 1/1</script>']:
            self.assertIsNone(decode_job_progress(page))

    def test_workid_cards_are_verified_as_confirmed_or_pending(self):
        done_work = {
            'type': 'workid', 'jobid': 'work-1', 'isPassed': True,
            'property': {'_jobid': 'work-1', 'workid': '1001', 'module': 'work'},
        }
        result = self.verify([overview(1, 1), '<input id="cardcount" value="1">', card_page([done_work]), overview(1, 1)])
        self.assertEqual(result['status'], 'confirmed')
        self.assertEqual(result['tasks_checked'], 1)
        self.assertEqual(result['pending'], 0)

        pending_work = {
            'type': 'workid', 'job': True, 'isPassed': False,
            'property': {'workid': '1002', 'module': 'work'},
        }
        result = self.verify([overview(0, 1), '<input id="cardcount" value="1">', card_page([pending_work]), overview(0, 1)])
        self.assertEqual(result['status'], 'pending')
        self.assertEqual(result['tasks_checked'], 1)
        self.assertEqual(result['pending'], 1)

    def test_read_card_falls_back_to_property_read_when_is_passed_missing(self):
        done_read = {
            'type': 'read', 'jobid': 'read-1',
            'property': {'id': 'r-1', 'read': True, 'module': 'insertread'},
        }
        result = self.verify([overview(1, 1), '<input id="cardcount" value="1">', card_page([done_read]), overview(1, 1)])
        self.assertEqual(result['status'], 'confirmed')
        self.assertEqual(result['tasks_checked'], 1)

        pending_read = {
            'type': 'read', 'job': True, 'jobid': 'read-2',
            'property': {'id': 'r-2', 'read': False, 'module': 'insertread'},
        }
        result = self.verify([overview(0, 1), '<input id="cardcount" value="1">', card_page([pending_read]), overview(0, 1)])
        self.assertEqual(result['status'], 'pending')
        self.assertEqual(result['pending'], 1)

        # Explicit isPassed=False must not be overridden by property.read=True.
        explicit_false = {
            'type': 'read', 'job': True, 'jobid': 'read-3', 'isPassed': False,
            'property': {'id': 'r-3', 'read': True},
        }
        result = self.verify([overview(0, 1), '<input id="cardcount" value="1">', card_page([explicit_false]), overview(0, 1)])
        self.assertEqual(result['status'], 'pending')

        # Non-read cards must not fall back to property.read.
        video_without_passed = {
            'type': 'video', 'job': True, 'jobid': 'vid-read', 'objectId': 'obj-r',
            'property': {'read': True},
        }
        result = self.verify([overview(1, 1), '<input id="cardcount" value="1">', card_page([video_without_passed])])
        self.assertEqual(result['status'], 'unknown')
        self.assertIn('任务缺少明确完成状态', result['reason'])

    def test_unknown_kind_error_includes_kind_module_and_redacted_chapter(self):
        from unittest.mock import patch

        page = '已完成任务点: <span>1</span>/1' + course_page(((101, '第一章 13800138000', False),))
        unsupported = {
            'type': 'customWidget', 'job': True, 'jobid': 'unk-1', 'isPassed': True,
            'property': {'module': 'customMod'},
        }
        with patch.dict('api.privacy._secrets', {}, clear=True), \
                patch.dict('api.privacy._account_secrets', {}, clear=True):
            result = self.verify([page, '<input id="cardcount" value="1">', card_page([unsupported])])
        self.assertEqual(result['status'], 'unknown')
        self.assertIn('存在未支持的任务类型', result['reason'])
        self.assertIn('customwidget', result['reason'])
        self.assertIn('custommod', result['reason'])
        self.assertIn('第一章', result['reason'])
        self.assertIn('[redacted account]', result['reason'])
        self.assertNotIn('13800138000', result['reason'])

        empty_kind = {'type': '', 'job': True, 'jobid': 'empty-1', 'isPassed': True, 'property': {}}
        result = self.verify([overview(1, 1), '<input id="cardcount" value="1">', card_page([empty_kind])])
        self.assertEqual(result['status'], 'unknown')
        self.assertIn('<empty>', result['reason'])

    def test_ignored_non_task_cards_are_skipped_while_job_true_still_fails(self):
        non_task_ignored = [
            {'type': 'chaoxingClass', 'jobid': 'cls-1', 'property': {'module': 'insertclasstask'}},
            {'type': 'chaoxingClass', 'job': False, 'jobid': 'cls-2', 'property': {}},
            {'type': 'interactive', 'job': False, 'jobid': 'cls-3', 'property': {'module': 'insertclasstask'}},
        ]
        result = self.verify([
            overview(1, 1), '<input id="cardcount" value="1">',
            card_page([VIDEO, *non_task_ignored]), overview(1, 1),
        ])
        self.assertEqual(result['status'], 'confirmed')
        self.assertEqual(result['tasks_checked'], 1)

        for strict_card, expected_kind in [
            ({'type': 'chaoxingClass', 'job': True, 'jobid': 'cls-job', 'isPassed': True,
              'property': {'module': 'insertclasstask'}}, 'chaoxingclass'),
            ({'type': 'interactive', 'job': True, 'jobid': 'mod-job', 'isPassed': True,
              'property': {'module': 'insertclasstask'}}, 'interactive'),
        ]:
            with self.subTest(strict_card=strict_card):
                result = self.verify([overview(1, 1), '<input id="cardcount" value="1">', card_page([strict_card])])
                self.assertEqual(result['status'], 'unknown')
                self.assertIn('存在未支持的任务类型', result['reason'])
                self.assertIn(expected_kind, result['reason'])

    def test_non_task_attachment_without_is_passed_does_not_fail_and_keeps_count_check(self):
        non_task_doc = {
            'type': 'document', 'job': False, 'jobid': 'doc-optional',
            'property': {'objectid': 'obj-doc', 'module': 'insertdoc'},
        }
        non_task_read = {
            'type': 'read', 'job': False, 'jobid': 'read-optional',
            'property': {'id': 'r-opt'},
        }
        # When platform total matches real tasks only, non-task attachments do not block confirmation.
        result = self.verify([
            overview(1, 1), '<input id="cardcount" value="1">',
            card_page([VIDEO, non_task_doc, non_task_read]), overview(1, 1),
        ])
        self.assertEqual(result['status'], 'confirmed')
        self.assertEqual(result['tasks_checked'], 1)

        # If platform aggregate actually expects more tasks (e.g. total=2), strict reconciliation still fails closed.
        result = self.verify([
            overview(1, 2), '<input id="cardcount" value="1">',
            card_page([VIDEO, non_task_doc]), overview(1, 2),
        ])
        self.assertEqual(result['status'], 'unknown')
        self.assertIn('原始任务附件与平台总进度不一致', result['reason'])

        # If job=True and isPassed is missing, it must still fail immediately as unknown.
        task_missing_passed = {
            'type': 'document', 'job': True, 'jobid': 'doc-task',
            'property': {'objectid': 'obj-task'},
        }
        result = self.verify([overview(1, 1), '<input id="cardcount" value="1">', card_page([task_missing_passed])])
        self.assertEqual(result['status'], 'unknown')
        self.assertIn('任务缺少明确完成状态', result['reason'])
