import type React from 'react';
import { Suspense, lazy, useCallback, useEffect, useRef } from 'react';
import { useInRouterContext, useNavigate, type NavigateFunction } from 'react-router-dom';
import { Loader2, Power } from 'lucide-react';
import { Button } from '../components/ui/Button';
import { CaptchaModal, type CaptchaPrompt } from '../components/CaptchaModal';
import { ShutdownCountdown } from '../components/ShutdownBanner';
import { isAndroidShell } from '../lib/androidBridge';
import {
  useTaskStore,
  selectCaptchaModalOpen,
  selectCaptchaPrompt,
  selectFaceVerifyOpen,
  selectQuizReviewOpen,
  selectShutdownInfo,
} from '../stores/useTaskStore';

import type { QuizReview } from '@/features/monitor/QuizReviewSheet';

const FaceVerifyModal = lazy(() => import('@/features/monitor/FaceVerifyModal'));
const QuizReviewSheet = lazy(() => import('@/features/monitor/QuizReviewSheet'));

export interface CaptchaRenderProps {
  prompt: CaptchaPrompt;
  submitting: boolean;
  refreshing: boolean;
  error: string;
  onSubmit: (code: string) => void;
  onRefresh: () => void;
  onSkip: () => void;
  onMinimize: () => void;
}

export interface FaceVerifyRenderProps {
  challenge: Record<string, unknown>;
  skipping: boolean;
  error: string;
  onSkip: () => void;
  onMinimize: () => void;
}

export interface QuizReviewRenderProps {
  review: Record<string, unknown>;
  submitting: boolean;
  error: string;
  onSubmitDecision: (decision: Record<string, unknown>) => void;
  onMinimize: () => void;
}

export interface TaskInterruptHostProps {
  renderCaptcha?: (props: CaptchaRenderProps) => React.ReactNode;
  renderFaceVerify?: (props: FaceVerifyRenderProps) => React.ReactNode;
  renderQuizReview?: (props: QuizReviewRenderProps) => React.ReactNode;
}

const formatGlobalShutdownCountdown = (remaining: number) => (
  remaining === 0 ? '正在执行自动关机…' : `系统将在 ${remaining} 秒后自动关机`
);

function RouterNavBridge({ navRef }: { navRef: React.MutableRefObject<NavigateFunction | null> }) {
  const navigate = useNavigate();
  useEffect(() => {
    navRef.current = navigate;
    return () => {
      navRef.current = null;
    };
  }, [navigate, navRef]);
  return null;
}

/**
 * Highest-priority site-wide interrupt host penetrating every route (`/courses`, `/monitor`,
 * `/companion/*`, legacy `/tutor`, `/practice`, `/graph`, `/bank`, `/ai/hub`, `/settings/*`):
 * - `z-[60]`: 60s auto-shutdown countdown MD3 Error Banner + one-click cancel + `shutdown /a` fallback hint
 * - `z-[56]`: Real MD3 `CaptchaModal` (interactive image captcha fallback with refresh/submit/skip)
 * - `z-[55]`: Real MD3 `FaceVerifyModal` (pure `#FFFFFF` QR quiet zone, `.qr-safe-img`, Blob + long-press)
 * - `z-[50]`: Real MD3 `QuizReviewSheet` (multi-blank split, per-question AI re-answer, minimize/restore)
 */
export function TaskInterruptHost({
  renderCaptcha,
  renderFaceVerify,
  renderQuizReview,
}: TaskInterruptHostProps) {
  const inRouter = useInRouterContext();
  const navRef = useRef<NavigateFunction | null>(null);

  const captchaPrompt = useTaskStore(selectCaptchaPrompt);
  const captchaModalOpen = useTaskStore(selectCaptchaModalOpen);
  const submittingCaptcha = useTaskStore((s) => s.submittingCaptcha);
  const refreshingCaptcha = useTaskStore((s) => s.refreshingCaptcha);
  const captchaError = useTaskStore((s) => s.captchaError);
  const submitCaptchaAction = useTaskStore((s) => s.submitCaptchaAction);
  const minimizeCaptcha = useTaskStore((s) => s.minimizeCaptcha);

  const pendingFaceVerify = useTaskStore((s) => s.pendingFaceVerify);
  const faceVerifyOpen = useTaskStore(selectFaceVerifyOpen);
  const submittingFaceVerify = useTaskStore((s) => s.submittingFaceVerify);
  const faceVerifyError = useTaskStore((s) => s.faceVerifyError);
  const submitFaceVerifyAction = useTaskStore((s) => s.submitFaceVerifyAction);
  const minimizeFaceVerify = useTaskStore((s) => s.minimizeFaceVerify);

  const pendingQuizReview = useTaskStore((s) => s.pendingQuizReview);
  const quizReviewOpen = useTaskStore(selectQuizReviewOpen);
  const submittingQuizReview = useTaskStore((s) => s.submittingQuizReview);
  const quizReviewError = useTaskStore((s) => s.quizReviewError);
  const submitQuizReviewDecision = useTaskStore((s) => s.submitQuizReviewDecision);
  const minimizeQuizReview = useTaskStore((s) => s.minimizeQuizReview);

  const shutdownInfo = useTaskStore(selectShutdownInfo);
  const scheduledShutdown = useTaskStore((s) => s.scheduledShutdown);
  const cancellingShutdown = useTaskStore((s) => s.cancellingShutdown);
  const cancelShutdownError = useTaskStore((s) => s.cancelShutdownError);
  const cancelShutdown = useTaskStore((s) => s.cancelShutdown);

  const handleNavigateSettings = useCallback((path: string) => {
    if (navRef.current) {
      navRef.current(path);
    } else if (typeof window !== 'undefined') {
      window.location.hash = `#${path}`;
    }
  }, []);

  return (
    <>
      {inRouter && <RouterNavBridge navRef={navRef} />}

      {/* z-[60]: 60s Auto-Shutdown Countdown MD3 Error Banner */}
      {scheduledShutdown && !isAndroidShell() && (
        <div
          data-testid="global-shutdown-banner"
          role="alert"
          className="fixed inset-x-0 top-0 z-[60] border-b border-error/25 bg-error-container text-on-error-container shadow-md-2 pt-safe"
        >
          <div className="mx-auto flex max-w-[1480px] flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
            <div className="flex min-w-0 items-start gap-2.5">
              <Power className="mt-0.5 h-5 w-5 shrink-0 text-error" aria-hidden="true" />
              <div className="min-w-0">
                <p className="text-sm font-semibold leading-snug tnum">
                  <ShutdownCountdown
                    shutdownAt={typeof shutdownInfo?.shutdown_at === 'number' ? shutdownInfo.shutdown_at : undefined}
                    delaySeconds={typeof shutdownInfo?.delay_seconds === 'number' ? shutdownInfo.delay_seconds : undefined}
                    format={formatGlobalShutdownCountdown}
                  />
                </p>
                <p className="mt-0.5 text-xs text-on-error-container/90">
                  任务完成后已触发自动关机倒计时，如仍需使用电脑请立即取消。
                </p>
                {cancelShutdownError && (
                  <p className="mt-1 text-xs font-medium text-error">
                    {cancelShutdownError.includes('shutdown /a')
                      ? cancelShutdownError
                      : `${cancelShutdownError}（可在命令提示符运行 shutdown /a 手动取消）`}
                  </p>
                )}
              </div>
            </div>
            <Button
              type="button"
              variant="error"
              size="sm"
              disabled={cancellingShutdown}
              onClick={() => { void cancelShutdown(); }}
            >
              {cancellingShutdown && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
              {cancellingShutdown ? '正在取消…' : '立即取消关机'}
            </Button>
          </div>
        </div>
      )}

      {/* z-[56]: Global Image Captcha Fallback Host */}
      {captchaModalOpen && captchaPrompt && (
        typeof renderCaptcha === 'function' ? (
          <div data-testid="global-captcha-host" className="fixed inset-0 z-[56]">
            {renderCaptcha({
              prompt: captchaPrompt,
              submitting: submittingCaptcha,
              refreshing: refreshingCaptcha,
              error: captchaError,
              onSubmit: (code) => { void submitCaptchaAction({ action: 'submit', code }); },
              onRefresh: () => { void submitCaptchaAction({ action: 'refresh' }); },
              onSkip: () => { void submitCaptchaAction({ action: 'skip' }); },
              onMinimize: minimizeCaptcha,
            })}
          </div>
        ) : (
          <CaptchaModal
            key={captchaPrompt.captcha_id || 'captcha'}
            open
            prompt={captchaPrompt}
            submitting={submittingCaptcha}
            refreshing={refreshingCaptcha}
            error={captchaError}
            onSubmit={(code) => { void submitCaptchaAction({ action: 'submit', code }); }}
            onRefresh={() => { void submitCaptchaAction({ action: 'refresh' }); }}
            onSkip={() => { void submitCaptchaAction({ action: 'skip' }); }}
            onMinimize={minimizeCaptcha}
          />
        )
      )}

      {/* z-[55]: Global Face Verification Host */}
      {faceVerifyOpen && pendingFaceVerify && (
        typeof renderFaceVerify === 'function' ? (
          <div data-testid="global-face-verify-host" className="fixed inset-0 z-[55]">
            {renderFaceVerify({
              challenge: pendingFaceVerify as Record<string, unknown>,
              skipping: submittingFaceVerify,
              error: faceVerifyError,
              onSkip: () => { void submitFaceVerifyAction('skip'); },
              onMinimize: minimizeFaceVerify,
            })}
          </div>
        ) : (
          <Suspense fallback={null}>
            <FaceVerifyModal
              key={pendingFaceVerify.verify_id || 'face-verify'}
              open
              challenge={pendingFaceVerify}
              skipping={submittingFaceVerify}
              error={faceVerifyError}
              onSkip={() => { void submitFaceVerifyAction('skip'); }}
              onMinimize={minimizeFaceVerify}
            />
          </Suspense>
        )
      )}

      {/* z-[50]: Global Quiz Review Host */}
      {quizReviewOpen && pendingQuizReview && (
        typeof renderQuizReview === 'function' ? (
          <div data-testid="global-quiz-review-host" className="fixed inset-0 z-[50]">
            {renderQuizReview({
              review: pendingQuizReview as Record<string, unknown>,
              submitting: submittingQuizReview,
              error: quizReviewError,
              onSubmitDecision: (decision) => { void submitQuizReviewDecision(decision); },
              onMinimize: minimizeQuizReview,
            })}
          </div>
        ) : (
          <Suspense fallback={null}>
            <QuizReviewSheet
              key={pendingQuizReview.review_id || 'quiz-review'}
              open
              review={pendingQuizReview as unknown as QuizReview}
              submitting={submittingQuizReview}
              error={quizReviewError}
              onSubmitDecision={(decision) => {
                void submitQuizReviewDecision(decision as unknown as Parameters<typeof submitQuizReviewDecision>[0]);
              }}
              onMinimize={minimizeQuizReview}
              onNavigateSettings={handleNavigateSettings}
            />
          </Suspense>
        )
      )}
    </>
  );
}

export default TaskInterruptHost;
