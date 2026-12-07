import { expect, it } from 'vitest';
import { restoreCourseSelection, configSnapshot, updateTikuSettings } from './courseSelection';

const courses = [{ courseId: '1' }, { courseId: '2' }];

it('restores only the current account selection intersected with actual courses', () => {
  const config = { selectedCoursesByAccount: { alice: ['obsolete', 2, 2], bob: ['1'] } };
  expect(restoreCourseSelection(config, 'alice', courses)).toEqual({ ids: ['2'], saved: true });
  expect(restoreCourseSelection(config, 'bob', courses)).toEqual({ ids: ['1'], saved: true });
});

it('preserves an empty or fully stale saved selection', () => {
  expect(restoreCourseSelection({ selectedCoursesByAccount: { alice: ['gone'] } }, 'alice', courses).ids).toEqual([]);
  expect(restoreCourseSelection({ selectedCoursesByAccount: { alice: [] } }, 'alice', courses).ids).toEqual([]);
});

it('ignores old unscoped selections and leaves every course unchecked for new accounts', () => {
  expect(restoreCourseSelection({ selectedCourses: ['foreign'] }, 'new', courses)).toEqual({ ids: [], saved: false });
  expect(restoreCourseSelection({ selectedCoursesByAccount: { alice: ['1'] } }, 'new', courses).ids).toEqual([]);
});

it('compares selection as a set and settings by value', () => {
  const baseline = configSnapshot({ speed: 1, tiku_config: { config: '[]' } }, 'alice', ['1', '2']);
  expect(configSnapshot({ tiku_config: { config: '[]' }, speed: 1 }, 'alice', ['2', '1', '1'])).toBe(baseline);
  expect(configSnapshot({ speed: 2, tiku_config: { config: '[]' } }, 'alice', ['1', '2'])).not.toBe(baseline);
  expect(configSnapshot({ speed: 1, tiku_config: { config: '[]' } }, 'bob', ['1', '2'])).not.toBe(baseline);
});

it('keeps wrapper and subscription keys when saving edited tiku settings', () => {
  const wrappers = [{ name: 'bank', url: 'https://example.test/search', handler: 'return r => r.answer' }];
  const settings = {
    tiku_config: {
      wrappers,
      subscription: 'https://example.test/list.json',
      delay: 1,
      auto_retry_on_fail: true,
      max_retry_attempts: 2,
      batch_size: 8,
    },
  };
  const updated = updateTikuSettings(settings, 'delay', 2);
  expect(updated.tiku_config.wrappers).toBe(wrappers);
  expect(updated.tiku_config.subscription).toBe('https://example.test/list.json');
  expect(updated.tiku_config.delay).toBe(2);
  expect(updated.tiku_config.auto_retry_on_fail).toBe(true);
  expect(updated.tiku_config.max_retry_attempts).toBe(2);
  expect(updated.tiku_config.batch_size).toBe(8);
});
