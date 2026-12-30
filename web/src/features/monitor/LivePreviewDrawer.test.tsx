import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import api from '../../api/axios';
import { sessionStore } from '../../lib/sessionStore';
import { useTaskStore } from '../../stores/useTaskStore';
import {
  LivePreviewDrawer,
  type LivePreviewData,
  type LivePreviewVideo,
  type VideoProxyRefreshEvent,
} from './LivePreviewDrawer';

vi.mock('../../api/axios', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
  },
}));

const mockedApi = api as unknown as {
  get: ReturnType<typeof vi.fn>;
  post: ReturnType<typeof vi.fn>;
};

function setVisibilityState(state: DocumentVisibilityState) {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => state,
  });
  Object.defineProperty(document, 'hidden', {
    configurable: true,
    get: () => state === 'hidden',
  });
  document.dispatchEvent(new Event('visibilitychange'));
}

beforeEach(() => {
  setVisibilityState('visible');
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve());
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  Reflect.deleteProperty(document, 'visibilityState');
  Reflect.deleteProperty(document, 'hidden');
});

const baseVideo: LivePreviewVideo = {
  video_id: 'obj-101',
  title: '第 1 讲 导数与微分',
  stream_url: 'https://s1.ananas.chaoxing.com/video/lecture1.mp4',
  mirrors: ['https://s2.ananas.chaoxing.com/video/lecture1.mp4'],
  position: 30,
  duration: 180,
  paused: false,
  updated_at: null,
};

describe('LivePreviewDrawer', () => {
  it('stays collapsed by default, mounts muted read-only <video> on expand, updates URL, and unmounts + revokes token immediately on collapse', async () => {
    const invokeMock = vi.fn(async (cmd: string) => {
      if (cmd === 'video_proxy_register') {
        return { token: 'tok-abc-123', proxy_url: 'http://127.0.0.1:41234/stream/tok-abc-123' };
      }
      if (cmd === 'video_proxy_update') {
        return null;
      }
      if (cmd === 'video_proxy_revoke') {
        return null;
      }
      return null;
    });
    const listenMock = vi.fn(async () => () => {});

    const { rerender } = render(
      <LivePreviewDrawer
        livePreview={{ video: baseVideo, quiz: null }}
        taskStatus="running"
        invokeTauri={invokeMock}
        listenTauri={listenMock}
        isTauri={() => true}
      />,
    );

    // Collapsed by default: no <video> in DOM and no proxy registration
    expect(screen.queryByTestId('live-preview-video')).toBeNull();
    expect(invokeMock).not.toHaveBeenCalled();

    // Expand drawer -> registers proxy and mounts muted read-only <video>
    fireEvent.click(screen.getByRole('button', { name: /实时只读预览/ }));

    const videoEl = await screen.findByTestId<HTMLVideoElement>('live-preview-video');
    expect(videoEl.tagName).toBe('VIDEO');
    expect(videoEl.muted).toBe(true);
    expect(videoEl.hasAttribute('controls')).toBe(false);
    expect(videoEl.getAttribute('src')).toBe('http://127.0.0.1:41234/stream/tok-abc-123');
    expect(invokeMock).toHaveBeenCalledWith('video_proxy_register', {
      url: baseVideo.stream_url,
      mirrors: baseVideo.mirrors,
      videoId: baseVideo.video_id,
      referer: 'https://mooc1.chaoxing.com/',
    });

    // Updating stream_url for the same video_id calls video_proxy_update
    rerender(
      <LivePreviewDrawer
        livePreview={{
          video: { ...baseVideo, stream_url: 'https://s3.ananas.chaoxing.com/video/lecture1-new.mp4' },
          quiz: null,
        }}
        taskStatus="running"
        invokeTauri={invokeMock}
        listenTauri={listenMock}
        isTauri={() => true}
      />,
    );
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith('video_proxy_update', {
        token: 'tok-abc-123',
        url: 'https://s3.ananas.chaoxing.com/video/lecture1-new.mp4',
        mirrors: baseVideo.mirrors,
      });
    });

    // Collapse drawer -> <video> is IMMEDIATELY unmounted (NOT hidden with display:none) and token is revoked
    fireEvent.click(screen.getByRole('button', { name: /实时只读预览/ }));
    expect(screen.queryByTestId('live-preview-video')).toBeNull();
    expect(document.querySelector('video')).toBeNull();
    expect(invokeMock).toHaveBeenCalledWith('video_proxy_revoke', { token: 'tok-abc-123' });
  });

  it('unmounts <video> immediately and revokes proxy token when visibilitychange transitions to hidden', async () => {
    const resolveStreamUrl = vi.fn(async () => ({
      token: 'tok-vis-999',
      proxy_url: 'http://127.0.0.1:41234/stream/tok-vis-999',
    }));
    const revokeStreamToken = vi.fn(async () => {});

    render(
      <LivePreviewDrawer
        livePreview={{ video: baseVideo, quiz: null }}
        taskStatus="running"
        defaultExpanded
        resolveStreamUrl={resolveStreamUrl}
        revokeStreamToken={revokeStreamToken}
        isTauri={() => false}
      />,
    );

    const videoEl = await screen.findByTestId('live-preview-video');
    expect(videoEl).toBeTruthy();
    expect(resolveStreamUrl).toHaveBeenCalledTimes(1);

    // Hide page/window to tray -> <video> must unmount immediately and token must be revoked
    act(() => {
      setVisibilityState('hidden');
    });

    expect(screen.queryByTestId('live-preview-video')).toBeNull();
    expect(document.querySelector('video')).toBeNull();
    expect(screen.getByTestId('video-preview-hidden-placeholder')).toBeTruthy();
    expect(revokeStreamToken).toHaveBeenCalledWith('tok-vis-999');

    // Return to visible -> remounts and registers again cleanly
    act(() => {
      setVisibilityState('visible');
    });
    await screen.findByTestId('live-preview-video');
    expect(resolveStreamUrl).toHaveBeenCalledTimes(2);
  });

  it('soft-syncs video currentTime ONLY when drift > 3s and pauses <video> immediately when task or video is paused', async () => {
    const resolveStreamUrl = vi.fn(async () => ({
      token: 'tok-sync-1',
      proxy_url: 'http://127.0.0.1:41234/stream/tok-sync-1',
    }));
    const revokeStreamToken = vi.fn(async () => {});

    const { rerender } = render(
      <LivePreviewDrawer
        livePreview={{ video: { ...baseVideo, position: 40, paused: false }, quiz: null }}
        taskStatus="running"
        defaultExpanded
        resolveStreamUrl={resolveStreamUrl}
        revokeStreamToken={revokeStreamToken}
        isTauri={() => false}
      />,
    );

    const videoEl = await screen.findByTestId<HTMLVideoElement>('live-preview-video');
    const playSpy = vi.spyOn(videoEl, 'play').mockResolvedValue(undefined);
    const pauseSpy = vi.spyOn(videoEl, 'pause').mockImplementation(() => {});

    let currentTimeValue = 40;
    const currentTimeSetter = vi.fn((val: number) => {
      currentTimeValue = val;
    });
    Object.defineProperty(videoEl, 'currentTime', {
      configurable: true,
      get: () => currentTimeValue,
      set: currentTimeSetter,
    });

    // Drift = 2.5s (<= 3s) -> must NOT seek
    rerender(
      <LivePreviewDrawer
        livePreview={{ video: { ...baseVideo, position: 42.5, paused: false }, quiz: null }}
        taskStatus="running"
        defaultExpanded
        resolveStreamUrl={resolveStreamUrl}
        revokeStreamToken={revokeStreamToken}
        isTauri={() => false}
      />,
    );
    expect(currentTimeSetter).not.toHaveBeenCalled();

    // Drift = 3.0s (exactly 3s, <= 3s) -> must NOT seek
    rerender(
      <LivePreviewDrawer
        livePreview={{ video: { ...baseVideo, position: 43.0, paused: false }, quiz: null }}
        taskStatus="running"
        defaultExpanded
        resolveStreamUrl={resolveStreamUrl}
        revokeStreamToken={revokeStreamToken}
        isTauri={() => false}
      />,
    );
    expect(currentTimeSetter).not.toHaveBeenCalled();

    // Drift = 3.5s (> 3s) -> MUST seek to 43.5
    rerender(
      <LivePreviewDrawer
        livePreview={{ video: { ...baseVideo, position: 43.5, paused: false }, quiz: null }}
        taskStatus="running"
        defaultExpanded
        resolveStreamUrl={resolveStreamUrl}
        revokeStreamToken={revokeStreamToken}
        isTauri={() => false}
      />,
    );
    expect(currentTimeSetter).toHaveBeenCalledWith(43.5);
    expect(playSpy).toHaveBeenCalled();

    // Task paused -> pauses <video> immediately
    pauseSpy.mockClear();
    rerender(
      <LivePreviewDrawer
        livePreview={{ video: { ...baseVideo, position: 43.5, paused: false }, quiz: null }}
        taskStatus="paused"
        defaultExpanded
        resolveStreamUrl={resolveStreamUrl}
        revokeStreamToken={revokeStreamToken}
        isTauri={() => false}
      />,
    );
    expect(pauseSpy).toHaveBeenCalled();

    // Task resumes -> resumes playback, then video.paused = true -> pauses <video> immediately
    playSpy.mockClear();
    rerender(
      <LivePreviewDrawer
        livePreview={{ video: { ...baseVideo, position: 43.5, paused: false }, quiz: null }}
        taskStatus="running"
        defaultExpanded
        resolveStreamUrl={resolveStreamUrl}
        revokeStreamToken={revokeStreamToken}
        isTauri={() => false}
      />,
    );
    expect(playSpy).toHaveBeenCalled();

    pauseSpy.mockClear();
    rerender(
      <LivePreviewDrawer
        livePreview={{ video: { ...baseVideo, position: 43.5, paused: true }, quiz: null }}
        taskStatus="running"
        defaultExpanded
        resolveStreamUrl={resolveStreamUrl}
        revokeStreamToken={revokeStreamToken}
        isTauri={() => false}
      />,
    );
    expect(pauseSpy).toHaveBeenCalled();
  });

  it('renders graceful read-only telemetry fallback outside Tauri and handles video-proxy-refresh-needed event', async () => {
    render(
      <LivePreviewDrawer
        livePreview={{ video: baseVideo, quiz: null }}
        taskStatus="running"
        defaultExpanded
        isTauri={() => false}
      />,
    );

    expect(screen.queryByTestId('live-preview-video')).toBeNull();
    expect(screen.getByTestId('video-preview-fallback')).toBeTruthy();
    expect(screen.getByText('00:30 / 03:00')).toBeTruthy();

    cleanup();

    let refreshListener: ((event: VideoProxyRefreshEvent) => void) | null = null;
    const invokeMock = vi.fn(async (cmd: string) => {
      if (cmd === 'video_proxy_register') {
        return { token: 'tok-evt-1', proxy_url: 'http://127.0.0.1:41234/stream/tok-evt-1' };
      }
      return null;
    });
    const listenMock = vi.fn(async (eventName: string, cb: (event: VideoProxyRefreshEvent) => void) => {
      if (eventName === 'video-proxy-refresh-needed') {
        refreshListener = cb;
      }
      return () => {};
    });

    render(
      <LivePreviewDrawer
        livePreview={{ video: baseVideo, quiz: null }}
        taskStatus="running"
        defaultExpanded
        invokeTauri={invokeMock}
        listenTauri={listenMock}
        isTauri={() => true}
      />,
    );

    await screen.findByTestId('live-preview-video');
    expect(typeof refreshListener).toBe('function');

    act(() => {
      refreshListener?.({
        payload: { token: 'tok-evt-1', video_id: baseVideo.video_id, consecutive_failures: 3 },
      });
    });

    expect(screen.getByText(/连续失败 3 次/)).toBeTruthy();
  });

  it('renders all quiz preview stages and distinct source badges (tiku / ai / cache / manual)', () => {
    const questions = [
      { id: 'q1', stem: '题库题干', type: 'single', answer: 'A', source: 'tiku' },
      { id: 'q2', stem: 'AI 题干', type: 'multiple', answer: 'AC', source: 'ai' },
      { id: 'q3', stem: '缓存题干', type: 'judgement', answer: 'true', source: 'cache' },
      { id: 'q4', stem: '人工题干', type: 'completion', answer: '手工答案', source: 'manual' },
    ];

    const stageExpectations: [string, string][] = [
      ['questions', '题目已解析'],
      ['filled', '答案已填充'],
      ['saved', '已暂存草稿'],
      ['submitted', '已提交测验'],
      ['failed', '提交失败'],
    ];

    const { rerender } = render(
      <LivePreviewDrawer
        livePreview={{
          video: null,
          quiz: { title: '第一章随堂测验', stage: 'questions', questions },
        }}
        taskStatus="running"
        defaultExpanded
      />,
    );

    for (const [stage, expectedLabel] of stageExpectations) {
      rerender(
        <LivePreviewDrawer
          livePreview={{
            video: null,
            quiz: { title: '第一章随堂测验', stage, questions },
          }}
          taskStatus="running"
          defaultExpanded
        />,
      );

      const badge = screen.getByTestId('quiz-stage-badge');
      expect(badge.getAttribute('data-quiz-stage')).toBe(stage);
      expect(badge.textContent).toContain(expectedLabel);
    }

    const list = screen.getByRole('list', { name: '实时答题预览列表' });
    const items = within(list).getAllByRole('listitem');
    expect(items).toHaveLength(4);
    expect(within(items[0]).getByText('题库').getAttribute('data-quiz-source')).toBe('tiku');
    expect(within(items[1]).getByText('AI').getAttribute('data-quiz-source')).toBe('ai');
    expect(within(items[2]).getByText('缓存').getAttribute('data-quiz-source')).toBe('cache');
    expect(within(items[3]).getByText('人工').getAttribute('data-quiz-source')).toBe('manual');
    expect(within(items[3]).getByText('手工答案')).toBeTruthy();
  });

  it('propagates live_preview through useTaskStore polling and clears it when task becomes terminal', async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(sessionStore, 'rememberTask').mockResolvedValue({ version: 1, login: null, activeTask: null });
      useTaskStore.getState().resetForLogout();

      let round = 0;
      mockedApi.get.mockImplementation((url: string) => {
        if (url === '/task/task-preview') {
          round += 1;
          return Promise.resolve({
            data: {
              status: true,
              data: {
                status: round >= 2 ? 'completed' : 'running',
                progress: 1,
                total: 2,
                live_preview: round >= 2
                  ? { video: null, quiz: null }
                  : {
                    video: {
                      video_id: 'v-poll-1',
                      title: '轮询视频',
                      stream_url: 'https://s1.ananas.chaoxing.com/poll.mp4',
                      mirrors: [],
                      position: 22,
                      duration: 100,
                      paused: false,
                      updated_at: 1700000000,
                    },
                    quiz: {
                      title: '轮询测验',
                      stage: 'filled',
                      questions: [
                        { id: 'q1', stem: '测试题', type: 'single', answer: 'B', source: 'ai' },
                      ],
                      updated_at: 1700000001,
                    },
                  },
              },
            },
          });
        }
        if (url === '/task/task-preview/details') {
          return Promise.resolve({ data: { status: true, data: { courses: [] } } });
        }
        return Promise.resolve({ data: { status: true, data: [], next_cursor: 0, truncated: false } });
      });

      useTaskStore.getState().setDetailSubscription(true);
      useTaskStore.getState().attachTask('task-preview', { username: 'alice', taskType: 'study' });

      await vi.advanceTimersByTimeAsync(0);
      const previewState = useTaskStore.getState().livePreview as LivePreviewData | null;
      expect(previewState?.video?.video_id).toBe('v-poll-1');
      expect(previewState?.quiz?.stage).toBe('filled');
      expect(previewState?.quiz?.questions?.[0]?.source).toBe('ai');

      await vi.advanceTimersByTimeAsync(2000);
      expect(useTaskStore.getState().status).toBe('completed');
      expect(useTaskStore.getState().livePreview).toBeNull();
    } finally {
      useTaskStore.getState().resetForLogout();
      vi.useRealTimers();
    }
  });
});
