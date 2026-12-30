import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import api from '../api/axios';
import { sessionStore } from '../lib/sessionStore';
import { expiredTaskMessage } from '../lib/uiText';
import {
  useTaskStore,
  selectFaceVerifyOpen,
  selectQuizReviewOpen,
  selectIsRunning,
  selectIsTerminal,
  selectPendingFaceVerify,
  selectPendingQuizReview,
  selectScheduledShutdown,
  type TaskData,
} from './useTaskStore';

vi.mock('../api/axios', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
  },
}));

const mockedApiGet = api.get as unknown as Mock;
const mockedApiPost = api.post as unknown as Mock;

const ok = (data: unknown) => ({ data: { status: true, data } });
const logPage = (data: Array<{ seq: number; message: string }> = [], cursor = 0, truncated = false) => ({
  data: { status: true, data, next_cursor: cursor, truncated },
});

const deferred = <T = unknown>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const setHidden = (hidden: boolean) => {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  document.dispatchEvent(new Event('visibilitychange'));
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.spyOn(sessionStore, 'rememberTask').mockResolvedValue({
    version: 1,
    login: { username: 'alice', use_cookies: true },
    activeTask: null,
  });
  vi.spyOn(sessionStore, 'read').mockResolvedValue({
    version: 1,
    login: { username: 'alice', use_cookies: true },
    activeTask: null,
  });
  useTaskStore.getState().resetForLogout();
});

afterEach(() => {
  useTaskStore.getState().resetForLogout();
  vi.restoreAllMocks();
  vi.useRealTimers();
  delete (document as unknown as { hidden?: boolean }).hidden;
});

describe('useTaskStore (singleton TaskEngine)', () => {
  it('switches detailSubscribed between 2s full polling and 3s cruise polling without losing buffered logs or cursor', async () => {
    let logCallCount = 0;
    mockedApiGet.mockImplementation((url: string) => {
      if (url === '/task/task-1') {
        return Promise.resolve(ok({
          status: 'running',
          task_type: 'study',
          current_course: '高等数学',
          progress: 1,
          total: 3,
        }));
      }
      if (url === '/task/task-1/details') {
        return Promise.resolve(ok({ courses: [{ id: 'c1', title: '高等数学' }] }));
      }
      if (url === '/logs/task-1') {
        logCallCount += 1;
        if (logCallCount === 1) {
          return Promise.resolve(logPage([
            { seq: 1, message: '开始学习' },
            { seq: 2, message: '完成第一章' },
          ], 2));
        }
        return Promise.resolve(logPage([
          { seq: 2, message: '完成第一章' },
          { seq: 3, message: '完成第二章' },
        ], 3));
      }
      return Promise.reject(new Error(`unexpected url ${url}`));
    });

    // Subscribe to details before attaching (on /monitor)
    useTaskStore.getState().setDetailSubscription(true);
    useTaskStore.getState().attachTask('task-1', { username: 'alice', taskType: 'study' });

    await vi.advanceTimersByTimeAsync(0);
    expect(useTaskStore.getState().logs.map((l) => l.seq)).toEqual([1, 2]);
    expect(useTaskStore.getState().logCursor).toBe(2);
    expect(useTaskStore.getState().lastActiveCourse).toBe('高等数学');
    expect(mockedApiGet).toHaveBeenCalledTimes(3);

    // Leave /monitor -> cruise mode (3s status only), logs & cursor remain intact
    useTaskStore.getState().setDetailSubscription(false);
    expect(useTaskStore.getState().logs.map((l) => l.seq)).toEqual([1, 2]);
    expect(useTaskStore.getState().logCursor).toBe(2);

    await vi.advanceTimersByTimeAsync(2999);
    expect(mockedApiGet).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    // Only /task/task-1 was called in cruise mode
    expect(mockedApiGet).toHaveBeenCalledTimes(4);
    expect(mockedApiGet.mock.calls[3][0]).toBe('/task/task-1');

    // Return to /monitor -> immediately fetches details + incremental logs starting after cursor 2
    useTaskStore.getState().setDetailSubscription(true);
    await vi.advanceTimersByTimeAsync(0);

    const logCalls = mockedApiGet.mock.calls.filter(([u]) => u === '/logs/task-1');
    expect(logCalls.map(([, opts]) => (opts as { params: { after: number } }).params.after)).toEqual([0, 2]);
    expect(useTaskStore.getState().logs.map((l) => l.seq)).toEqual([1, 2, 3]);
    expect(useTaskStore.getState().logCursor).toBe(3);

    // Hidden tab slows cadence down to 15s, becoming visible triggers immediate catch-up
    const callsBeforeHide = mockedApiGet.mock.calls.length;
    setHidden(true);
    await vi.advanceTimersByTimeAsync(14999);
    expect(mockedApiGet.mock.calls.length).toBe(callsBeforeHide);
    await vi.advanceTimersByTimeAsync(1);
    expect(mockedApiGet.mock.calls.length).toBe(callsBeforeHide + 3);

    setHidden(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(mockedApiGet.mock.calls.length).toBe(callsBeforeHide + 6);
  });

  it('derives pendingFaceVerify, pendingQuizReview, scheduledShutdown and handles minimize/restore + action endpoints', async () => {
    let statusPayload: TaskData = {
      status: 'running',
      pending_face_verify: { verify_id: 'fv-1', course_name: '大学英语' },
      pending_quiz_review: { review_id: 'qr-1', course_name: '大学英语', cover_rate: 80 },
      shutdown: { state: 'scheduled', remaining_seconds: 60 },
    };

    mockedApiGet.mockImplementation((url: string) => {
      if (url === '/task/task-int') return Promise.resolve(ok(statusPayload));
      if (url.endsWith('/details')) return Promise.resolve(ok({ courses: [] }));
      return Promise.resolve(logPage());
    });
    mockedApiPost.mockResolvedValue(ok({ state: 'cancelled' }));

    useTaskStore.getState().attachTask('task-int', { username: 'alice' });
    await vi.advanceTimersByTimeAsync(0);

    let state = useTaskStore.getState();
    expect(state.isRunning).toBe(true);
    expect(selectIsRunning(state)).toBe(true);
    expect(state.isTerminal).toBe(false);
    expect(selectPendingFaceVerify(state)).toEqual(statusPayload.pending_face_verify);
    expect(selectPendingQuizReview(state)).toEqual(statusPayload.pending_quiz_review);
    expect(state.scheduledShutdown).toBe(true);
    expect(selectScheduledShutdown(state)).toBe(true);
    expect(selectFaceVerifyOpen(state)).toBe(true);
    expect(selectQuizReviewOpen(state)).toBe(true);

    // Minimize & restore face verify
    useTaskStore.getState().minimizeFaceVerify();
    expect(selectFaceVerifyOpen(useTaskStore.getState())).toBe(false);
    useTaskStore.getState().restoreFaceVerify();
    expect(selectFaceVerifyOpen(useTaskStore.getState())).toBe(true);

    // Minimize & restore quiz review
    useTaskStore.getState().minimizeQuizReview();
    expect(selectQuizReviewOpen(useTaskStore.getState())).toBe(false);
    useTaskStore.getState().restoreQuizReview();
    expect(selectQuizReviewOpen(useTaskStore.getState())).toBe(true);

    // Submitting face verify action clears pending_face_verify
    await useTaskStore.getState().submitFaceVerifyAction('skip');
    expect(mockedApiPost).toHaveBeenCalledWith(
      '/task/task-int/face-verify',
      { username: 'alice', action: 'skip', verify_id: 'fv-1' },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(useTaskStore.getState().pendingFaceVerify).toBeNull();

    // Submitting quiz review decision clears pending_quiz_review
    await useTaskStore.getState().submitQuizReviewDecision({
      action: 'submit',
      editedAnswers: { q1: 'A' },
      saveCorrections: true,
    });
    expect(mockedApiPost).toHaveBeenCalledWith(
      '/task/task-int/quiz-review',
      {
        username: 'alice',
        action: 'submit',
        review_id: 'qr-1',
        editedAnswers: { q1: 'A' },
        saveCorrections: true,
      },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(useTaskStore.getState().pendingQuizReview).toBeNull();

    // Cancelling scheduled shutdown clears scheduledShutdown
    await useTaskStore.getState().cancelShutdown();
    expect(mockedApiPost).toHaveBeenCalledWith(
      '/task/task-int/cancel-shutdown',
      { username: 'alice' },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(useTaskStore.getState().scheduledShutdown).toBe(false);

    // Terminal status hides pending interrupts even if still in payload, while keeping scheduledShutdown
    statusPayload = {
      status: 'completed',
      pending_face_verify: { verify_id: 'fv-stale' },
      pending_quiz_review: { review_id: 'qr-stale' },
      shutdown: { state: 'scheduled', remaining_seconds: 55 },
    };
    await vi.advanceTimersByTimeAsync(3000);
    state = useTaskStore.getState();
    expect(selectIsTerminal(state)).toBe(true);
    expect(state.pendingFaceVerify).toBeNull();
    expect(state.pendingQuizReview).toBeNull();
    expect(state.scheduledShutdown).toBe(true);
  });

  it('enforces finalDetailsReady two-stage tool fence on terminal status and retries failed final details', async () => {
    let detailsAttempt = 0;
    mockedApiGet.mockImplementation((url: string) => {
      if (url === '/task/tool-1') {
        return Promise.resolve(ok({ status: 'completed', task_type: 'catalog' }));
      }
      if (url === '/task/tool-1/details') {
        detailsAttempt += 1;
        if (detailsAttempt === 1) {
          return Promise.reject(new Error('temporary 502'));
        }
        return Promise.resolve(ok({ tool: { resources: [{ id: 'r1' }] } }));
      }
      if (url === '/logs/tool-1') {
        return Promise.resolve(logPage([{ seq: 1, message: 'done' }], 1));
      }
      return Promise.reject(new Error(`unexpected ${url}`));
    });

    useTaskStore.getState().setDetailSubscription(true);
    useTaskStore.getState().attachTask('tool-1', { username: 'alice', taskType: 'catalog' });

    await vi.advanceTimersByTimeAsync(0);
    // First details attempt failed -> fence stays closed and retry is scheduled
    expect(useTaskStore.getState().status).toBe('completed');
    expect(useTaskStore.getState().finalDetailsReady).toBe(false);
    expect(useTaskStore.getState().isOfflineRetrying).toBe(true);

    // Backoff step 1 = 2000ms -> retries details and succeeds
    await vi.advanceTimersByTimeAsync(2000);
    expect(detailsAttempt).toBe(2);
    expect(useTaskStore.getState().finalDetailsReady).toBe(true);
    expect(useTaskStore.getState().details).toEqual({ tool: { resources: [{ id: 'r1' }] } });
    expect(useTaskStore.getState().isOfflineRetrying).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('retries terminal logs when final details succeed first but final logs fail once, then clears pollError and stops', async () => {
    let logsAttempt = 0;
    mockedApiGet.mockImplementation((url: string) => {
      if (url === '/task/tool-log-retry') {
        return Promise.resolve(ok({ status: 'completed', task_type: 'catalog' }));
      }
      if (url === '/task/tool-log-retry/details') {
        return Promise.resolve(ok({ tool: { resources: [{ id: 'r1' }] } }));
      }
      if (url === '/logs/tool-log-retry') {
        logsAttempt += 1;
        if (logsAttempt === 1) {
          return Promise.reject(new Error('transient 500 on logs'));
        }
        return Promise.resolve(logPage([{ seq: 10, message: 'final log line' }], 10));
      }
      return Promise.reject(new Error(`unexpected ${url}`));
    });

    useTaskStore.getState().setDetailSubscription(true);
    useTaskStore.getState().attachTask('tool-log-retry', { username: 'alice', taskType: 'catalog' });

    await vi.advanceTimersByTimeAsync(0);
    // Details succeeded immediately (two-stage fence open), but logs failed -> must schedule retry
    expect(useTaskStore.getState().finalDetailsReady).toBe(true);
    expect(useTaskStore.getState().finalLogsReady).toBe(false);
    expect(useTaskStore.getState().pollError).toBe('transient 500 on logs');
    expect(useTaskStore.getState().isOfflineRetrying).toBe(true);
    expect(vi.getTimerCount()).toBe(1);

    // Backoff step 1 = 2000ms -> retries logs and finishes cleanly
    await vi.advanceTimersByTimeAsync(2000);
    expect(logsAttempt).toBe(2);
    expect(useTaskStore.getState().finalDetailsReady).toBe(true);
    expect(useTaskStore.getState().finalLogsReady).toBe(true);
    expect(useTaskStore.getState().logs).toEqual([{ seq: 10, message: 'final log line' }]);
    expect(useTaskStore.getState().pollError).toBe('');
    expect(useTaskStore.getState().isOfflineRetrying).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('fetches final details when subscribing to details after task finished in background', async () => {
    mockedApiGet.mockImplementation((url: string) => {
      if (url === '/task/tool-bg') {
        return Promise.resolve(ok({ status: 'completed', task_type: 'homework_list' }));
      }
      if (url === '/task/tool-bg/details') {
        return Promise.resolve(ok({ tool: { resources: [{ id: 'hw-1' }] } }));
      }
      return Promise.resolve(logPage([{ seq: 5, message: 'list ready' }], 5));
    });

    // Attach in background (detailSubscribed = false)
    useTaskStore.getState().attachTask('tool-bg', { username: 'alice', taskType: 'homework_list' });
    await vi.advanceTimersByTimeAsync(0);
    expect(useTaskStore.getState().status).toBe('completed');
    expect(useTaskStore.getState().finalDetailsReady).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    // User opens /monitor -> final details pulled immediately
    useTaskStore.getState().setDetailSubscription(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(useTaskStore.getState().finalDetailsReady).toBe(true);
    expect(useTaskStore.getState().details).toEqual({ tool: { resources: [{ id: 'hw-1' }] } });
    expect(useTaskStore.getState().logs).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('adopts existing task on 409 conflict and starts polling after resume', async () => {
    mockedApiPost.mockResolvedValue(ok({ task_id: 'existing-409', status: 'running', task_type: 'study' }));
    mockedApiGet.mockResolvedValue(ok({ status: 'running', task_type: 'study', progress: 2, total: 5 }));

    const result = await useTaskStore.getState().adoptExistingTask('existing-409', 'alice');
    await vi.advanceTimersByTimeAsync(0);

    expect(result).toEqual({ recovered: true, taskId: 'existing-409', status: 'running' });
    expect(sessionStore.rememberTask).toHaveBeenCalledWith({ username: 'alice', taskId: 'existing-409' });
    expect(mockedApiPost).toHaveBeenCalledWith(
      '/task/existing-409/resume',
      { username: 'alice', password: '', use_cookies: true },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(useTaskStore.getState().taskId).toBe('existing-409');
    expect(useTaskStore.getState().status).toBe('running');
    expect(mockedApiGet).toHaveBeenCalledWith('/task/existing-409', expect.any(Object));
  });

  it('waits for monitor detail subscription before round 1 when waitForDetailSubscription is set, and falls back via ensurePolling', async () => {
    let statusCalls = 0;
    let logCalls = 0;
    const afterCursors: number[] = [];

    mockedApiPost.mockResolvedValue(ok({ task_id: 'p2-existing-task', status: 'running', task_type: 'study' }));
    mockedApiGet.mockImplementation((url: string, options?: { params?: { after?: number } }) => {
      if (url === '/task/p2-existing-task') {
        statusCalls += 1;
        return Promise.resolve(ok({ status: statusCalls > 1 ? 'completed' : 'running', progress: statusCalls > 1 ? 1 : 0, total: 1 }));
      }
      if (url === '/task/p2-existing-task/details') {
        return Promise.resolve(ok({ courses: [] }));
      }
      if (url === '/logs/p2-existing-task') {
        logCalls += 1;
        afterCursors.push(options?.params?.after ?? 0);
        if (logCalls === 2) {
          return Promise.reject({ response: { status: 500, data: { msg: 'P2 final logs retry' } } });
        }
        const rows = [{ seq: 1, message: 'P2 唯一日志一' }];
        if (logCalls >= 3) rows.push({ seq: 2, message: 'P2 终态日志二' });
        return Promise.resolve(logPage(rows, rows[rows.length - 1].seq));
      }
      return Promise.reject(new Error(`unexpected ${url}`));
    });

    // Adopt while still on /courses (detailSubscribed === false) -> must not burn status round 1 prematurely
    await useTaskStore.getState().adoptExistingTask('p2-existing-task', 'alice', {
      waitForDetailSubscription: true,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(mockedApiGet).not.toHaveBeenCalled();

    // Monitor mounts and subscribes -> round 1 includes status + details + logs(after=0)
    useTaskStore.getState().setDetailSubscription(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(statusCalls).toBe(1);
    expect(logCalls).toBe(1);
    expect(useTaskStore.getState().logs.map((l) => l.message)).toEqual(['P2 唯一日志一']);

    // Round 2 (2s): status becomes completed, logs(after=1) returns 500 -> stays open for retry
    await vi.advanceTimersByTimeAsync(2000);
    expect(statusCalls).toBe(2);
    expect(logCalls).toBe(2);
    expect(useTaskStore.getState().finalLogsReady).toBe(false);

    // Round 3 (2s backoff): logs(after=1) succeeds with seq 2 and stops cleanly
    await vi.advanceTimersByTimeAsync(2000);
    expect(logCalls).toBe(3);
    expect(afterCursors).toEqual([0, 1, 1]);
    expect(useTaskStore.getState().finalLogsReady).toBe(true);
    expect(useTaskStore.getState().logs.map((l) => l.message)).toEqual(['P2 唯一日志一', 'P2 终态日志二']);
    expect(vi.getTimerCount()).toBe(0);

    // Fallback: if caller navigated away before monitor mounted, ensurePolling kicks off cruise polling
    useTaskStore.getState().setDetailSubscription(false);
    mockedApiGet.mockClear();
    mockedApiGet.mockResolvedValue(ok({ status: 'running', progress: 0, total: 1 }));
    useTaskStore.getState().attachTask('fallback-task', {
      username: 'alice',
      waitForDetailSubscription: true,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(mockedApiGet).not.toHaveBeenCalled();
    useTaskStore.getState().ensurePolling();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockedApiGet).toHaveBeenCalledWith('/task/fallback-task', expect.any(Object));
  });

  it('recovers stored activeTask single-flight and cleans up storage on 404 with expiredTaskMessage', async () => {
    vi.mocked(sessionStore.read).mockResolvedValue({
      version: 1,
      login: { username: 'alice', use_cookies: true },
      activeTask: { username: 'alice', taskId: 'expired-404' },
    });
    const resumePending = deferred();
    mockedApiPost.mockReturnValue(resumePending.promise);

    // Trigger two concurrent recoverActiveTask calls -> single-flight dedup
    const p1 = useTaskStore.getState().recoverActiveTask('alice');
    const p2 = useTaskStore.getState().recoverActiveTask('alice');
    await vi.advanceTimersByTimeAsync(0);
    expect(mockedApiPost).toHaveBeenCalledTimes(1);

    resumePending.reject({ response: { status: 404 } });
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1).toEqual({ recovered: false, expired: true, message: expiredTaskMessage });
    expect(r2).toEqual(r1);
    expect(sessionStore.rememberTask).toHaveBeenCalledWith(null);
    expect(useTaskStore.getState().taskId).toBeNull();
    expect(useTaskStore.getState().expiredTaskMessage).toBe(expiredTaskMessage);
  });

  it('applies bounded exponential backoff (2s->4s->8s->15s), keeps last snapshot, and recovers immediately on online event', async () => {
    let call = 0;
    mockedApiGet.mockImplementation(() => {
      call += 1;
      if (call === 1) {
        return Promise.resolve(ok({ status: 'running', current_course: '数据结构', progress: 1, total: 4 }));
      }
      if (call <= 5) {
        return Promise.reject(new Error('network offline'));
      }
      return Promise.resolve(ok({ status: 'running', current_course: '数据结构', progress: 2, total: 4 }));
    });

    useTaskStore.getState().attachTask('net-1', { username: 'alice' });
    await vi.advanceTimersByTimeAsync(0);
    expect(useTaskStore.getState().taskData?.progress).toBe(1);

    // Cruise poll at 3s -> fail #1 -> schedules 2s backoff
    await vi.advanceTimersByTimeAsync(3000);
    expect(call).toBe(2);
    expect(useTaskStore.getState().isOfflineRetrying).toBe(true);
    expect(useTaskStore.getState().taskData?.progress).toBe(1); // snapshot preserved

    // 2s -> fail #2 -> schedules 4s backoff
    await vi.advanceTimersByTimeAsync(1999);
    expect(call).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(call).toBe(3);

    // 4s -> fail #3 -> schedules 8s backoff
    await vi.advanceTimersByTimeAsync(3999);
    expect(call).toBe(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(call).toBe(4);

    // 8s -> fail #4 -> schedules 15s backoff
    await vi.advanceTimersByTimeAsync(7999);
    expect(call).toBe(4);
    await vi.advanceTimersByTimeAsync(1);
    expect(call).toBe(5);

    // Wait 1s into 15s backoff, then fire browser 'online' -> polls immediately!
    await vi.advanceTimersByTimeAsync(1000);
    expect(call).toBe(5);
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    expect(call).toBe(6);
    expect(useTaskStore.getState().isOfflineRetrying).toBe(false);
    expect(useTaskStore.getState().pollError).toBe('');
    expect(useTaskStore.getState().taskData?.progress).toBe(2);
  });

  it('aborts all in-flight controllers and ignores late responses after resetForLogout', async () => {
    const pollDeferred = deferred();
    const readDeferred = deferred<{ version: 1; login: { username: string; use_cookies: true }; activeTask: { username: string; taskId: string } }>();
    mockedApiGet.mockReturnValue(pollDeferred.promise);

    useTaskStore.getState().attachTask('race-1', { username: 'alice' });
    const pollSignal = (mockedApiGet.mock.calls[0][1] as { signal: AbortSignal }).signal;
    expect(pollSignal.aborted).toBe(false);

    // Also test recovery mid-storage read race
    vi.mocked(sessionStore.read).mockReturnValue(readDeferred.promise);
    const recoverPromise = useTaskStore.getState().recoverActiveTask('alice');

    useTaskStore.getState().resetForLogout();
    expect(pollSignal.aborted).toBe(true);

    // Resolve stale promises after logout
    pollDeferred.resolve(ok({ status: 'completed', progress: 99, total: 99 }));
    readDeferred.resolve({
      version: 1,
      login: { username: 'alice', use_cookies: true },
      activeTask: { username: 'alice', taskId: 'race-2' },
    });

    const recoverResult = await recoverPromise;
    await vi.advanceTimersByTimeAsync(20000);

    expect(recoverResult).toEqual({ recovered: false, aborted: true });
    expect(useTaskStore.getState().taskId).toBeNull();
    expect(useTaskStore.getState().status).toBeNull();
    expect(mockedApiPost).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('preserves pendingFaceVerify and pendingQuizReview object identity across poll rounds when unchanged', async () => {
    let pollNum = 0;
    mockedApiGet.mockImplementation(() => {
      pollNum += 1;
      const pollCount = pollNum >= 3 ? 2 : 1;
      return Promise.resolve(ok({
        status: 'running',
        progress: pollNum,
        total: 10,
        pending_face_verify: {
          verify_id: 'fv-stable',
          course_name: '高等数学',
          chapter_name: '第一章',
          job_name: '1.1',
          qr_base64: 'AAA',
          poll_count: pollCount,
        },
        pending_quiz_review: {
          review_id: 'qr-stable',
          course_name: '高等数学',
          chapter_name: '第一章',
          title: '章节测验',
          status: 'pending',
          questions: [{ id: 1 }],
        },
      }));
    });

    useTaskStore.getState().attachTask('stable-1', { username: 'alice' });
    await vi.advanceTimersByTimeAsync(0);
    const firstFace = useTaskStore.getState().pendingFaceVerify;
    const firstQuiz = useTaskStore.getState().pendingQuizReview;
    expect(firstFace?.verify_id).toBe('fv-stable');
    expect(firstQuiz?.review_id).toBe('qr-stable');

    // Poll round 2: fresh JSON objects with identical fields -> exact same object references preserved
    await vi.advanceTimersByTimeAsync(3000);
    expect(pollNum).toBe(2);
    expect(useTaskStore.getState().pendingFaceVerify).toBe(firstFace);
    expect(useTaskStore.getState().pendingQuizReview).toBe(firstQuiz);

    // Poll round 3: face verify poll_count changed -> face verify updates while unchanged quiz keeps ref
    await vi.advanceTimersByTimeAsync(3000);
    expect(pollNum).toBe(3);
    expect(useTaskStore.getState().pendingFaceVerify).not.toBe(firstFace);
    expect(useTaskStore.getState().pendingFaceVerify?.poll_count).toBe(2);
    expect(useTaskStore.getState().pendingQuizReview).toBe(firstQuiz);
  });

  it('carries and normalizes completion_stats and manual_review_tasks from task snapshots and details', async () => {
    let round = 0;
    mockedApiGet.mockImplementation((url: string) => {
      if (url === '/task/task-stats') {
        round += 1;
        return Promise.resolve(ok({
          status: round >= 2 ? 'completed' : 'running',
          progress: round >= 2 ? 2 : 1,
          total: 2,
          completion_stats: [
            {
              course_id: 'c1',
              clazz_id: 'cl1',
              title: '高等数学',
              done_chapters: round >= 2 ? 10 : 5,
              total_chapters: 10,
              percent: round >= 2 ? 100 : 50,
            },
          ],
          manual_review_tasks: [
            {
              course_id: 'c1',
              chapter_id: 'ch1',
              job_id: 'job1',
              type: 'work',
              title: '第一章测验',
              course_title: '高等数学',
              reason: '题库覆盖率不足',
              status: 'pending_confirm',
            },
          ],
        }));
      }
      if (url === '/task/task-stats/details') {
        return Promise.resolve(ok({
          courses: [{ id: 'c1', title: '高等数学', status: round >= 2 ? 'completed' : 'running', chapters: [] }],
          completion_stats: [
            {
              course_id: 'c1',
              clazz_id: 'cl1',
              title: '高等数学',
              done_chapters: round >= 2 ? 10 : 6,
              total_chapters: 10,
              percent: round >= 2 ? 100 : 60,
            },
          ],
          manual_review_tasks: [
            {
              course_id: 'c1',
              chapter_id: 'ch1',
              job_id: 'job1',
              type: 'work',
              title: '第一章测验',
              course_title: '高等数学',
              reason: '题库覆盖率不足',
              status: round >= 2 ? 'resolved' : 'manual_required',
            },
          ],
        }));
      }
      if (url === '/logs/task-stats') {
        return Promise.resolve(logPage([{ seq: round, message: `round-${round}` }], round));
      }
      return Promise.reject(new Error(`unexpected ${url}`));
    });

    useTaskStore.getState().setDetailSubscription(true);
    useTaskStore.getState().attachTask('task-stats', { username: 'alice', taskType: 'study' });

    await vi.advanceTimersByTimeAsync(0);
    expect(useTaskStore.getState().details?.completion_stats).toEqual([
      {
        course_id: 'c1',
        clazz_id: 'cl1',
        title: '高等数学',
        done_chapters: 6,
        total_chapters: 10,
        percent: 60,
      },
    ]);
    expect(useTaskStore.getState().taskData?.completion_stats?.[0].percent).toBe(60);
    expect(useTaskStore.getState().details?.manual_review_tasks?.[0].status).toBe('manual_required');
    expect(useTaskStore.getState().taskData?.manual_review_tasks?.[0].status).toBe('manual_required');

    await vi.advanceTimersByTimeAsync(2000);
    expect(useTaskStore.getState().status).toBe('completed');
    expect(useTaskStore.getState().details?.completion_stats?.[0].percent).toBe(100);
    expect(useTaskStore.getState().details?.manual_review_tasks?.[0].status).toBe('resolved');
    expect(useTaskStore.getState().taskData?.manual_review_tasks?.[0].status).toBe('resolved');
  });
});
