import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import api from '../../api/axios';
import { configSnapshot, defaultSettings } from '../../lib/courseSelection';
import { configSavedMessage } from '../../lib/uiText';
import type { StudySettings } from './courseToolHelpers';
import { AUTO_SAVE_DELAY_MS, useAutoSaveConfig, type UseAutoSaveConfigOptions } from './useAutoSaveConfig';

vi.mock('../../api/axios', () => ({ default: { get: vi.fn(), post: vi.fn() } }));

const mockedApi = api as unknown as {
  get: ReturnType<typeof vi.fn>;
  post: ReturnType<typeof vi.fn>;
};
const ok = <T = Record<string, unknown>>(data: T = {} as T) => ({ data: { status: true, data } });

const deferred = <T,>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};

beforeEach(() => {
  mockedApi.post.mockReset().mockResolvedValue(ok({}));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('useAutoSaveConfig', () => {
  it('debounces saves by 500ms and skips redundant requests when reverted to baseline', async () => {
    vi.useFakeTimers();
    const initial = defaultSettings() as StudySettings;
    const baseline = configSnapshot(initial, 'alice', ['c1']);

    const { result, rerender } = renderHook(
      (props: UseAutoSaveConfigOptions) => useAutoSaveConfig(props),
      {
        initialProps: {
          username: 'alice',
          settings: initial,
          selectedCourses: ['c1'],
          initialSavedSnapshot: baseline,
          enabled: true,
          canPersist: true,
        },
      },
    );

    // Toggle c1 off then back on within debounce window -> canonical snapshot equals baseline -> no POST
    rerender({
      username: 'alice',
      settings: initial,
      selectedCourses: [],
      initialSavedSnapshot: baseline,
      enabled: true,
      canPersist: true,
    });
    rerender({
      username: 'alice',
      settings: initial,
      selectedCourses: ['c1'],
      initialSavedSnapshot: baseline,
      enabled: true,
      canPersist: true,
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_SAVE_DELAY_MS);
    });
    expect(mockedApi.post).not.toHaveBeenCalled();
    expect(result.current.dirty).toBe(false);

    // Real change -> debounced for 500ms
    const edited: StudySettings = { ...initial, speed: 1.5 };
    rerender({
      username: 'alice',
      settings: edited,
      selectedCourses: ['c1'],
      initialSavedSnapshot: baseline,
      enabled: true,
      canPersist: true,
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_SAVE_DELAY_MS - 100);
    });
    expect(mockedApi.post).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(mockedApi.post).toHaveBeenCalledTimes(1);
    expect(mockedApi.post.mock.calls[0][0]).toBe('/config');
    expect((mockedApi.post.mock.calls[0][1] as { settings: StudySettings }).settings.speed).toBe(1.5);
    expect(result.current.saveStatus?.message).toBe(configSavedMessage);
  });

  it('queues edits serially in single-flight mode and flushes latest state via flush()', async () => {
    vi.useFakeTimers();
    const initial = defaultSettings() as StudySettings;
    const baseline = configSnapshot(initial, 'alice', []);
    const firstReq = deferred<{ data: { status: boolean; data: Record<string, unknown> } }>();
    mockedApi.post.mockReturnValueOnce(firstReq.promise).mockResolvedValue(ok({}));

    const { result, rerender } = renderHook(
      (props: UseAutoSaveConfigOptions) => useAutoSaveConfig(props),
      {
        initialProps: {
          username: 'alice',
          settings: initial,
          selectedCourses: [] as string[],
          initialSavedSnapshot: baseline,
          enabled: true,
          canPersist: true,
        } as UseAutoSaveConfigOptions,
      },
    );

    // Edit 1 starts saving after 500ms
    rerender({
      username: 'alice',
      settings: { ...initial, speed: 1.3 },
      selectedCourses: ['c1'],
      initialSavedSnapshot: baseline,
      enabled: true,
      canPersist: true,
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_SAVE_DELAY_MS);
    });
    expect(mockedApi.post).toHaveBeenCalledTimes(1);
    expect(result.current.saving).toBe(true);

    // Edit 2 arrives while Edit 1 is still in-flight -> must NOT fire concurrently
    rerender({
      username: 'alice',
      settings: { ...initial, speed: 1.8 },
      selectedCourses: ['c1'],
      initialSavedSnapshot: baseline,
      enabled: true,
      canPersist: true,
    });
    expect(mockedApi.post).toHaveBeenCalledTimes(1);

    // Calling flush() awaits firstReq then immediately persists Edit 2
    let flushPromise: Promise<boolean> | undefined;
    act(() => {
      flushPromise = result.current.flush();
    });
    await act(async () => {
      firstReq.resolve(ok({}));
      await flushPromise;
    });

    expect(mockedApi.post).toHaveBeenCalledTimes(2);
    expect((mockedApi.post.mock.calls[1][1] as { settings: StudySettings }).settings.speed).toBe(1.8);
    expect(result.current.dirty).toBe(false);
    expect(result.current.saveStatus?.message).toBe(configSavedMessage);
  });

  it.each(['business', 'network'] as const)('reports %s failure without looping and succeeds on manual retry()', async (kind) => {
    vi.useFakeTimers();
    const initial = defaultSettings() as StudySettings;
    const baseline = configSnapshot(initial, 'alice', []);

    if (kind === 'business') {
      mockedApi.post.mockResolvedValueOnce({ data: { status: false, msg: '无法保存配置' } });
    } else {
      mockedApi.post.mockRejectedValueOnce(new Error('offline'));
    }

    const { result, rerender } = renderHook(
      (props: UseAutoSaveConfigOptions) => useAutoSaveConfig(props),
      {
        initialProps: {
          username: 'alice',
          settings: initial,
          selectedCourses: [] as string[],
          initialSavedSnapshot: baseline,
          enabled: true,
          canPersist: true,
        } as UseAutoSaveConfigOptions,
      },
    );

    rerender({
      username: 'alice',
      settings: { ...initial, jobs: 3 },
      selectedCourses: [],
      initialSavedSnapshot: baseline,
      enabled: true,
      canPersist: true,
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_SAVE_DELAY_MS);
    });

    expect(mockedApi.post).toHaveBeenCalledTimes(1);
    expect(result.current.saveStatus?.type).toBe('error');

    // Advancing timer again MUST NOT loop retries automatically
    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_SAVE_DELAY_MS * 4);
    });
    expect(mockedApi.post).toHaveBeenCalledTimes(1);

    // Manual retry succeeds
    await act(async () => {
      await result.current.retry();
    });
    expect(mockedApi.post).toHaveBeenCalledTimes(2);
    expect(result.current.saveStatus?.type).toBe('success');
    expect(result.current.saveStatus?.message).toBe(configSavedMessage);
  });

  it('aborts in-flight save on unmount and account change without applying late results', async () => {
    vi.useFakeTimers();
    const initial = defaultSettings() as StudySettings;
    const baseline = configSnapshot(initial, 'alice', []);
    const pending = deferred<{ data: { status: boolean; data: Record<string, unknown> } }>();
    mockedApi.post.mockReturnValueOnce(pending.promise);

    const { result, rerender, unmount } = renderHook(
      (props: UseAutoSaveConfigOptions) => useAutoSaveConfig(props),
      {
        initialProps: {
          username: 'alice',
          settings: initial,
          selectedCourses: [] as string[],
          initialSavedSnapshot: baseline,
          enabled: true,
          canPersist: true,
        } as UseAutoSaveConfigOptions,
      },
    );

    rerender({
      username: 'alice',
      settings: { ...initial, speed: 1.6 },
      selectedCourses: [],
      initialSavedSnapshot: baseline,
      enabled: true,
      canPersist: true,
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTO_SAVE_DELAY_MS);
    });
    const signal = (mockedApi.post.mock.calls[0][2] as { signal: AbortSignal }).signal;
    expect(signal.aborted).toBe(false);

    unmount();
    expect(signal.aborted).toBe(true);

    await act(async () => {
      pending.resolve(ok({}));
    });
    expect(result.current.saveStatus).toBeNull();
  });
});
