import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ClipboardList,
  Eye,
  Film,
  PauseCircle,
  PlayCircle,
  VolumeX,
} from 'lucide-react';
import { Badge, Progress } from '../../components/ui';
import { isTauriDesktop } from '../../lib/desktopBridge';
import { isTerminalStatus } from '../../lib/taskPolling';
import { cn } from '../../lib/utils';
import { formatTime } from './ActiveJobsCard';
import { TYPE_LABELS } from './QuizQuestionCard';

export interface LivePreviewVideo {
  video_id?: string;
  title?: string;
  stream_url?: string;
  mirrors?: string[];
  position?: number;
  duration?: number;
  paused?: boolean;
  updated_at?: number | null;
}

export type LivePreviewQuizStage = 'questions' | 'filled' | 'saved' | 'submitted' | 'failed';
export type LivePreviewQuizSource = 'tiku' | 'ai' | 'cache' | 'manual';

export interface LivePreviewQuizQuestion {
  id?: string;
  stem?: string;
  type?: string;
  answer?: string;
  source?: string;
}

export interface LivePreviewQuiz {
  title?: string;
  stage?: string;
  questions?: LivePreviewQuizQuestion[];
  updated_at?: number | null;
}

export interface LivePreviewData {
  video?: LivePreviewVideo | null;
  quiz?: LivePreviewQuiz | null;
}

export interface StreamResolveParams {
  url: string;
  mirrors: string[];
  videoId: string;
  referer: string;
}

export type ResolvedStreamResult =
  | string
  | {
    proxy_url?: string;
    proxyUrl?: string;
    url?: string;
    token?: string;
  }
  | null
  | undefined;

export interface VideoProxyRefreshEvent {
  payload?: {
    token?: string;
    video_id?: string;
    consecutive_failures?: number;
  };
}

export type InvokeTauriFn = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
export type ListenTauriFn = (
  eventName: string,
  handler: (event: VideoProxyRefreshEvent) => void,
) => Promise<() => void>;

export interface LivePreviewDrawerProps {
  livePreview?: LivePreviewData | null;
  taskStatus?: string | { status?: string } | null;
  defaultExpanded?: boolean;
  resolveStreamUrl?: (params: StreamResolveParams) => ResolvedStreamResult | Promise<ResolvedStreamResult>;
  revokeStreamToken?: (token: string) => void | Promise<void>;
  invokeTauri?: InvokeTauriFn;
  listenTauri?: ListenTauriFn;
  isTauri?: boolean | (() => boolean);
}

interface QuizStageMeta {
  label: string;
  step: number;
  variant: 'neutral' | 'primary' | 'warning' | 'success' | 'error';
}

interface QuizSourceMeta {
  label: string;
  variant: 'primary' | 'warning' | 'neutral' | 'success';
}

interface ProxyRegistration {
  token: string;
  videoId: string;
  url: string;
  mirrorsKey: string;
}

interface StreamState {
  proxyUrl: string;
  token: string;
  loading: boolean;
  error: string;
  refreshNotice: string;
}

const DEFAULT_VIDEO_REFERER = 'https://mooc1.chaoxing.com/';
export const VIDEO_SYNC_DRIFT_THRESHOLD_SECONDS = 3;

export const QUIZ_STAGE_META: Readonly<Record<LivePreviewQuizStage, QuizStageMeta>> = Object.freeze({
  questions: { label: '题目已解析', step: 1, variant: 'neutral' },
  filled: { label: '答案已填充', step: 2, variant: 'primary' },
  saved: { label: '已暂存草稿', step: 3, variant: 'warning' },
  submitted: { label: '已提交测验', step: 3, variant: 'success' },
  failed: { label: '提交失败', step: 3, variant: 'error' },
});

export const QUIZ_SOURCE_META: Readonly<Record<LivePreviewQuizSource, QuizSourceMeta>> = Object.freeze({
  tiku: { label: '题库', variant: 'primary' },
  ai: { label: 'AI', variant: 'warning' },
  cache: { label: '缓存', variant: 'neutral' },
  manual: { label: '人工', variant: 'success' },
});

const quizStageMetaMap: Readonly<Record<string, QuizStageMeta>> = QUIZ_STAGE_META;
const quizSourceMetaMap: Readonly<Record<string, QuizSourceMeta>> = QUIZ_SOURCE_META;

export function computeTargetVideoPosition(
  video: LivePreviewVideo | null | undefined,
  effectivePaused: boolean,
  nowMs = Date.now(),
): number {
  const basePos = Math.max(0, Number(video?.position) || 0);
  const duration = Math.max(0, Number(video?.duration) || 0);
  let target = basePos;
  if (!effectivePaused && Number.isFinite(Number(video?.updated_at)) && Number(video?.updated_at) > 0) {
    const rawTs = Number(video?.updated_at);
    const updatedAtMs = rawTs > 1e11 ? rawTs : rawTs * 1000;
    const elapsedSec = Math.max(0, (nowMs - updatedAtMs) / 1000);
    if (elapsedSec <= 45) {
      target = basePos + elapsedSec;
    }
  }
  return duration > 0 ? Math.min(duration, target) : target;
}

function isTaskPausedStatus(taskStatus?: string | { status?: string } | null): boolean {
  if (!taskStatus) return false;
  const normalized = typeof taskStatus === 'string'
    ? taskStatus.trim().toLowerCase()
    : String(taskStatus?.status || '').trim().toLowerCase();
  if (!normalized) return false;
  return normalized === 'paused' || normalized === 'interrupted' || isTerminalStatus(normalized);
}

function normalizeResolvedStream(result: unknown): { proxyUrl: string; token: string } {
  if (!result) return { proxyUrl: '', token: '' };
  if (typeof result === 'string') {
    return { proxyUrl: result.trim(), token: '' };
  }
  if (typeof result === 'object') {
    const record = result as Record<string, unknown>;
    const proxyUrl = String(record.proxy_url || record.proxyUrl || record.url || '').trim();
    const token = String(record.token || '').trim();
    return { proxyUrl, token };
  }
  return { proxyUrl: '', token: '' };
}

interface ReadOnlyVideoStreamSurfaceProps {
  video: LivePreviewVideo;
  effectivePaused: boolean;
  resolveStreamUrl?: LivePreviewDrawerProps['resolveStreamUrl'];
  revokeStreamToken?: LivePreviewDrawerProps['revokeStreamToken'];
  invokeTauri?: InvokeTauriFn;
  listenTauri?: ListenTauriFn;
  isTauri?: boolean | (() => boolean);
}

function ReadOnlyVideoStreamSurface({
  video,
  effectivePaused,
  resolveStreamUrl,
  revokeStreamToken,
  invokeTauri,
  listenTauri,
  isTauri,
}: ReadOnlyVideoStreamSurfaceProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const proxyRef = useRef<ProxyRegistration>({ token: '', videoId: '', url: '', mirrorsKey: '' });
  const latestVideoRef = useRef(video);
  const latestPausedRef = useRef(effectivePaused);

  useEffect(() => {
    latestVideoRef.current = video;
    latestPausedRef.current = effectivePaused;
  }, [video, effectivePaused]);

  const [streamState, setStreamState] = useState<StreamState>({
    proxyUrl: '',
    token: '',
    loading: false,
    error: '',
    refreshNotice: '',
  });

  const videoId = String(video?.video_id || '');
  const streamUrl = String(video?.stream_url || '').trim();
  const mirrorsKey = Array.isArray(video?.mirrors)
    ? video.mirrors.filter((u) => typeof u === 'string' && u.trim()).join('\n')
    : '';
  const mirrors = useMemo(() => (mirrorsKey ? mirrorsKey.split('\n') : []), [mirrorsKey]);

  const invokeFn: InvokeTauriFn = invokeTauri || invoke;
  const listenFn: ListenTauriFn = listenTauri || (listen as unknown as ListenTauriFn);
  const tauriMode = typeof isTauri === 'function' ? Boolean(isTauri()) : Boolean(isTauri ?? isTauriDesktop());

  const revokeToken = useMemo(() => (token: string) => {
    if (!token) return;
    if (typeof revokeStreamToken === 'function') {
      Promise.resolve(revokeStreamToken(token)).catch(() => {});
      return;
    }
    if (tauriMode || typeof invokeTauri === 'function') {
      Promise.resolve(invokeFn('video_proxy_revoke', { token })).catch(() => {});
    }
  }, [revokeStreamToken, tauriMode, invokeTauri, invokeFn]);

  // Revoke any active proxy token immediately on unmount.
  useEffect(() => () => {
    const activeToken = proxyRef.current.token;
    proxyRef.current = { token: '', videoId: '', url: '', mirrorsKey: '' };
    if (activeToken) {
      revokeToken(activeToken);
    }
  }, [revokeToken]);

  // Release media element decoder resources whenever the active stream unmounts or changes.
  useEffect(() => {
    const el = videoRef.current;
    if (!el || !streamState.proxyUrl) return undefined;
    return () => {
      try {
        if (typeof el.pause === 'function') el.pause();
        el.removeAttribute?.('src');
        if (typeof el.load === 'function') el.load();
      } catch {
        // Ignore jsdom / media teardown errors.
      }
    };
  }, [streamState.proxyUrl]);

  // Register or update proxy URL when video / stream_url / mirrors change.
  useEffect(() => {
    let cancelled = false;
    const canResolveCustom = typeof resolveStreamUrl === 'function';
    const canResolveTauri = tauriMode && Boolean(streamUrl);

    if (!streamUrl || (!canResolveCustom && !canResolveTauri)) {
      const oldToken = proxyRef.current.token;
      proxyRef.current = { token: '', videoId: '', url: '', mirrorsKey: '' };
      if (oldToken) {
        revokeToken(oldToken);
      }
      return undefined;
    }

    const run = async () => {
      const prev = proxyRef.current;
      // Same video + active Tauri token: update upstream URL/mirrors in place.
      if (!canResolveCustom && prev.token && prev.videoId === videoId) {
        if (prev.url === streamUrl && prev.mirrorsKey === mirrorsKey) {
          return;
        }
        try {
          await invokeFn('video_proxy_update', {
            token: prev.token,
            url: streamUrl,
            mirrors,
          });
          if (cancelled) return;
          proxyRef.current = { ...prev, url: streamUrl, mirrorsKey };
          setStreamState((cur) => ({ ...cur, error: '', refreshNotice: '' }));
          return;
        } catch {
          // Fall through to fresh registration if update failed.
          revokeToken(prev.token);
          proxyRef.current = { token: '', videoId: '', url: '', mirrorsKey: '' };
        }
      } else if (prev.token && (prev.videoId !== videoId || prev.url !== streamUrl || prev.mirrorsKey !== mirrorsKey)) {
        revokeToken(prev.token);
        proxyRef.current = { token: '', videoId: '', url: '', mirrorsKey: '' };
      }

      setStreamState((cur) => ({ ...cur, loading: true, error: '', refreshNotice: '' }));
      try {
        const rawResult = canResolveCustom
          ? await resolveStreamUrl({
            url: streamUrl,
            mirrors,
            videoId,
            referer: DEFAULT_VIDEO_REFERER,
          })
          : await invokeFn('video_proxy_register', {
            url: streamUrl,
            mirrors,
            videoId,
            referer: DEFAULT_VIDEO_REFERER,
          });
        const { proxyUrl, token } = normalizeResolvedStream(rawResult);
        if (cancelled) {
          if (token) revokeToken(token);
          return;
        }
        proxyRef.current = { token, videoId, url: streamUrl, mirrorsKey };
        setStreamState({
          proxyUrl,
          token,
          loading: false,
          error: proxyUrl ? '' : '未获取到可播放的预览流地址',
          refreshNotice: '',
        });
      } catch (err: unknown) {
        if (cancelled) return;
        const message = err instanceof Error ? err.message : '';
        setStreamState({
          proxyUrl: '',
          token: '',
          loading: false,
          error: message || '视频预览流注册失败，已回退为只读进度遥测',
          refreshNotice: '',
        });
      }
    };

    void run();
    return () => {
      cancelled = true;
    };
  }, [videoId, streamUrl, mirrors, mirrorsKey, resolveStreamUrl, tauriMode, invokeFn, revokeToken]);

  // Listen to Tauri proxy refresh-needed notifications while mounted.
  useEffect(() => {
    if (!tauriMode && typeof listenTauri !== 'function') return undefined;
    let active = true;
    let unlistenFn: (() => void) | null = null;
    Promise.resolve(
      listenFn('video-proxy-refresh-needed', (event) => {
        if (!active) return;
        const payload = event?.payload || {};
        const matchesToken = payload.token && proxyRef.current.token && payload.token === proxyRef.current.token;
        const matchesVideo = payload.video_id && videoId && String(payload.video_id) === videoId;
        if (!matchesToken && !matchesVideo) return;
        const fails = Number(payload.consecutive_failures) || 1;
        setStreamState((cur) => ({
          ...cur,
          refreshNotice: `视频流连接波动（连续失败 ${fails} 次），正在等待刷新流地址…`,
        }));
      }),
    )
      .then((fn) => {
        if (!active) {
          if (typeof fn === 'function') fn();
        } else {
          unlistenFn = fn;
        }
      })
      .catch(() => {});

    return () => {
      active = false;
      if (typeof unlistenFn === 'function') {
        try {
          unlistenFn();
        } catch {
          // Ignore unlisten errors on teardown.
        }
      }
    };
  }, [tauriMode, listenTauri, listenFn, videoId]);

  const syncVideoPlayback = useMemo(() => () => {
    const el = videoRef.current;
    if (!el) return;
    const curVideo = latestVideoRef.current;
    const paused = latestPausedRef.current;
    const target = computeTargetVideoPosition(curVideo, paused);
    const current = Number(el.currentTime);
    if (Number.isFinite(current) && Math.abs(current - target) > VIDEO_SYNC_DRIFT_THRESHOLD_SECONDS) {
      el.currentTime = target;
    }
    if (paused) {
      if (typeof el.pause === 'function') {
        el.pause();
      }
    } else if (typeof el.play === 'function') {
      Promise.resolve(el.play()).catch(() => {});
    }
  }, []);

  // Soft-sync position and pause state whenever backend telemetry or proxy URL updates.
  useEffect(() => {
    if (!streamState.proxyUrl) return undefined;
    syncVideoPlayback();
    if (effectivePaused) return undefined;
    const timer = setInterval(syncVideoPlayback, 1000);
    return () => clearInterval(timer);
  }, [
    streamState.proxyUrl,
    video?.position,
    video?.duration,
    video?.updated_at,
    effectivePaused,
    syncVideoPlayback,
  ]);

  const hasCustomResolver = typeof resolveStreamUrl === 'function';
  const showTelemetryFallback = !streamUrl || (!tauriMode && !hasCustomResolver) || (!streamState.proxyUrl && !streamState.loading);

  if (showTelemetryFallback) {
    return (
      <div
        data-testid="video-preview-fallback"
        className="flex flex-col items-center justify-center gap-1.5 rounded-[14px] border border-outline-variant/50 bg-surface-container px-4 py-5 text-center"
      >
        <Film className="h-5 w-5 text-on-surface-variant" aria-hidden="true" />
        <p className="text-xs font-medium text-on-surface">
          {streamState.error || (!streamUrl
            ? '当前任务暂未提供视频流地址，仅显示只读进度遥测'
            : (typeof window !== 'undefined' && Boolean((window as { ChaoxingAndroid?: unknown }).ChaoxingAndroid)
              ? '当前为 Android 端环境，已切换为只读进度遥测（桌面端支持静音画面预览）'
              : '当前为浏览器模式，已切换为只读进度遥测（桌面端支持静音画面预览）'))}
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <div className="relative overflow-hidden rounded-[14px] bg-black/90">
        {streamState.proxyUrl ? (
          <video
            ref={videoRef}
            data-testid="live-preview-video"
            src={streamState.proxyUrl}
            muted
            playsInline
            autoPlay={!effectivePaused}
            controls={false}
            disablePictureInPicture
            controlsList="nodownload noplaybackrate noremoteplayback"
            tabIndex={-1}
            onLoadedMetadata={syncVideoPlayback}
            className="pointer-events-none aspect-video w-full object-contain"
          />
        ) : (
          <div className="flex aspect-video w-full items-center justify-center text-xs text-white/80">
            正在建立本地只读视频代理…
          </div>
        )}
        <div className="pointer-events-none absolute left-2.5 top-2.5 flex items-center gap-1.5">
          <span className="inline-flex items-center gap-1 rounded-full bg-black/65 px-2 py-0.5 text-[11px] font-medium text-white">
            <VolumeX className="h-3 w-3" aria-hidden="true" />
            只读静音预览
          </span>
        </div>
      </div>

      {streamState.refreshNotice && (
        <p role="status" className="flex items-center gap-1.5 text-xs text-on-warning-container">
          <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{streamState.refreshNotice}</span>
        </p>
      )}
    </div>
  );
}

function QuizStagePipeline({ stage }: { stage?: string }) {
  const stageMeta = (stage && quizStageMetaMap[stage]) || QUIZ_STAGE_META.questions;
  const finalLabel = stage === 'saved'
    ? '已暂存'
    : stage === 'failed'
      ? '提交失败'
      : '已提交';
  const steps = [
    { key: 'questions', label: '题目解析', active: stageMeta.step >= 1 },
    { key: 'filled', label: '答案填充', active: stageMeta.step >= 2 },
    { key: 'final', label: finalLabel, active: stageMeta.step >= 3 },
  ];

  return (
    <ol className="flex flex-wrap items-center gap-1.5 text-[11px]" aria-label="答题阶段进度">
      {steps.map((step, idx) => (
        <li key={step.key} className="flex items-center gap-1.5">
          <span
            className={cn(
              'rounded-full px-2 py-0.5 font-medium',
              step.active
                ? 'bg-secondary-container text-on-secondary-container'
                : 'bg-surface-container-high text-on-surface-variant opacity-70',
            )}
          >
            {step.label}
          </span>
          {idx < steps.length - 1 && (
            <span className="text-on-surface-variant/60" aria-hidden="true">→</span>
          )}
        </li>
      ))}
    </ol>
  );
}

export const LivePreviewDrawer = memo(function LivePreviewDrawer({
  livePreview = null,
  taskStatus = 'running',
  defaultExpanded = false,
  resolveStreamUrl,
  revokeStreamToken,
  invokeTauri,
  listenTauri,
  isTauri,
}: LivePreviewDrawerProps) {
  const [expanded, setExpanded] = useState(Boolean(defaultExpanded));
  const [isPageVisible, setIsPageVisible] = useState(() => (
    typeof document === 'undefined' ? true : document.visibilityState !== 'hidden'
  ));

  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const handleVisibilityChange = () => {
      setIsPageVisible(document.visibilityState !== 'hidden');
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, []);

  const video = livePreview?.video || null;
  const quiz = livePreview?.quiz || null;
  const hasAnyPreview = Boolean(video || quiz);
  const taskPaused = isTaskPausedStatus(taskStatus);
  const effectiveVideoPaused = Boolean(video?.paused) || taskPaused;

  const videoDuration = Math.max(0, Number(video?.duration) || 0);
  const videoPosition = Math.max(0, Number(video?.position) || 0);
  const videoPercent = videoDuration > 0
    ? Math.max(0, Math.min(100, (videoPosition / videoDuration) * 100))
    : 0;

  const quizStageMeta = quiz
    ? ((quiz.stage && quizStageMetaMap[quiz.stage]) || QUIZ_STAGE_META.questions)
    : null;
  const quizQuestions = Array.isArray(quiz?.questions) ? quiz.questions : [];

  // CRITICAL: Unmount video surface immediately when collapsed or window/tab is hidden to tray.
  const canMountVideoSurface = expanded && isPageVisible && Boolean(video);

  return (
    <section
      aria-label="实时只读预览"
      className="rounded-[20px] bg-app-card-tonal p-4 sm:p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls="live-preview-drawer-body"
          onClick={() => setExpanded((prev) => !prev)}
          className="flex min-w-0 flex-1 items-center justify-between gap-3 rounded-[12px] text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
        >
          <div className="flex min-w-0 items-center gap-2">
            <Eye className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
            <span className="text-[15px] font-semibold text-on-surface">实时只读预览</span>
            {video && (
              <Badge variant={effectiveVideoPaused ? 'neutral' : 'primary'} size="sm" className="tnum">
                {effectiveVideoPaused ? '视频已暂停' : `视频 ${Math.round(videoPercent)}%`}
              </Badge>
            )}
            {quiz && quizStageMeta && (
              <Badge variant={quizStageMeta.variant} size="sm">
                {quizStageMeta.label}
              </Badge>
            )}
            {!hasAnyPreview && (
              <Badge variant="neutral" size="sm">等待画面 / 测验</Badge>
            )}
          </div>

          <span className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-on-surface-variant">
            {expanded ? '收起预览' : '展开预览'}
            {expanded
              ? <ChevronUp className="h-4 w-4" aria-hidden="true" />
              : <ChevronDown className="h-4 w-4" aria-hidden="true" />}
          </span>
        </button>
      </div>

      {expanded && (
        <div id="live-preview-drawer-body" className="mt-4 space-y-4">
          {!hasAnyPreview && (
            <p className="rounded-[14px] bg-app-canvas px-4 py-3 text-xs text-on-surface-variant">
              当前暂无活跃视频或章节测验预览数据；开始播放视频或进入章节测验后将在此实时只读同步。
            </p>
          )}

          {video && (
            <div className="space-y-3 rounded-[16px] bg-app-canvas p-4" data-testid="live-video-preview-section">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  {effectiveVideoPaused
                    ? <PauseCircle className="h-4 w-4 shrink-0 text-on-surface-variant" aria-hidden="true" />
                    : <PlayCircle className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />}
                  <h3 className="truncate text-sm font-semibold text-on-surface" title={video.title || video.video_id}>
                    {video.title || '正在播放视频'}
                  </h3>
                </div>
                <Badge variant={effectiveVideoPaused ? 'neutral' : 'primary'} size="sm">
                  {effectiveVideoPaused ? '已暂停' : '同步中'}
                </Badge>
              </div>

              {canMountVideoSurface ? (
                <ReadOnlyVideoStreamSurface
                  video={video}
                  effectivePaused={effectiveVideoPaused}
                  resolveStreamUrl={resolveStreamUrl}
                  revokeStreamToken={revokeStreamToken}
                  invokeTauri={invokeTauri}
                  listenTauri={listenTauri}
                  isTauri={isTauri}
                />
              ) : (
                <div
                  data-testid="video-preview-hidden-placeholder"
                  className="rounded-[14px] bg-surface-container px-4 py-3 text-xs text-on-surface-variant"
                >
                  窗口处于后台隐藏状态，已释放视频解码器资源。
                </div>
              )}

              <div className="space-y-1.5">
                <div className="flex items-center justify-between font-mono text-[11px] text-on-surface-variant tnum">
                  <span>{formatTime(videoPosition)} / {formatTime(videoDuration)}</span>
                  <span>{Math.round(videoPercent)}% · 只读进度</span>
                </div>
                <Progress
                  value={videoPercent}
                  max={100}
                  size="md"
                  ariaLabel={`${video.title || '视频'}只读预览进度`}
                />
              </div>
            </div>
          )}

          {quiz && quizStageMeta && (
            <div className="space-y-3 rounded-[16px] bg-app-canvas p-4" data-testid="live-quiz-preview-section">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <ClipboardList className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
                  <h3 className="truncate text-sm font-semibold text-on-surface" title={quiz.title || '章节测验'}>
                    {quiz.title || '章节测验'}
                  </h3>
                </div>
                <div className="flex items-center gap-2">
                  <Badge
                    variant={quizStageMeta.variant}
                    size="sm"
                    data-testid="quiz-stage-badge"
                    data-quiz-stage={quiz.stage}
                  >
                    {quiz.stage === 'submitted' && <CheckCircle2 className="h-3 w-3" aria-hidden="true" />}
                    {quiz.stage === 'failed' && <AlertCircle className="h-3 w-3" aria-hidden="true" />}
                    {quizStageMeta.label}
                  </Badge>
                  <Badge variant="neutral" size="sm" className="tnum">
                    {quizQuestions.length} 题
                  </Badge>
                </div>
              </div>

              <QuizStagePipeline stage={quiz.stage} />

              {quizQuestions.length === 0 ? (
                <p className="text-xs text-on-surface-variant">暂无可展示的测验题目。</p>
              ) : (
                <ul className="max-h-72 space-y-2 overflow-y-auto pr-1" aria-label="实时答题预览列表">
                  {quizQuestions.map((q, idx) => {
                    const sourceMeta = (q.source && quizSourceMetaMap[q.source]) || QUIZ_SOURCE_META.manual;
                    const typeLabel = (q.type && TYPE_LABELS[q.type]) || q.type || '题目';
                    return (
                      <li
                        key={q.id || `q-${idx}`}
                        data-question-id={q.id || String(idx)}
                        className="space-y-1.5 rounded-[12px] bg-surface-container px-3 py-2.5"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5">
                            <span className="text-[11px] font-semibold text-on-surface-variant tnum">#{idx + 1}</span>
                            <Badge variant="neutral" size="sm">{typeLabel}</Badge>
                          </div>
                          <Badge
                            variant={sourceMeta.variant}
                            size="sm"
                            data-quiz-source={q.source}
                          >
                            {sourceMeta.label}
                          </Badge>
                        </div>
                        <p className="line-clamp-2 text-xs text-on-surface">{q.stem || '（无题干）'}</p>
                        <p className="text-xs text-on-surface-variant">
                          <span className="font-medium text-on-surface">答案：</span>
                          <span>{q.answer || (quiz.stage === 'questions' ? '等待查题填充…' : '未匹配')}</span>
                        </p>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
});

export default LivePreviewDrawer;
