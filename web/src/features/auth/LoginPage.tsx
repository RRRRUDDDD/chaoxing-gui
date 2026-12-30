import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type MutableRefObject } from 'react';
import { useInRouterContext, useNavigate, type NavigateFunction } from 'react-router-dom';
import { AlertTriangle, KeyRound, QrCode, RefreshCw } from 'lucide-react';
import { Button, LinearProgress, SegmentedButton } from '../../components/ui';
import ThemeToggle from '../../components/ThemeToggle';
import api from '../../api/axios';
import { isAndroidShell } from '../../lib/androidBridge';
import { useCapabilities } from '../../lib/capabilities';
import { sessionStore } from '../../lib/sessionStore';
import { loginLabels } from '../../lib/uiText';
import { useSessionStore, useTaskStore } from '../../stores';
import {
  DEFAULT_TRANSIENT_NETWORK_HINT,
  getAuthErrorMessage,
  isTransientNetworkError,
} from '../../stores/useSessionStore';
import { PasswordLoginForm } from './PasswordLoginForm';
import { QrLoginPanel } from './QrLoginPanel';
import { isQrSavedAccount, useQrLogin, type AuthUser } from './useQrLogin';

export type LoginMode = 'password' | 'qr';

export interface LoginPageProps {
  onLoginSuccess?: (user: AuthUser, persistenceError: string) => void | Promise<void>;
}

interface TransientRestoreState {
  username: string;
  isQr: boolean;
  message: string;
}

type PasswordLoginResult =
  | { ok: true; transient: false; aborted?: false }
  | { ok: false; aborted: true }
  | { ok: false; transient: boolean; message: string; aborted?: false };

interface LoginResponsePayload {
  status?: boolean;
  msg?: string;
  transient?: boolean;
  error_kind?: string;
  data?: {
    username?: string;
    display_name?: string;
  };
}

interface ErrorWithResponse {
  response?: {
    data?: {
      msg?: string;
    };
  };
}

function RouterNavBridge({ navRef }: { navRef: MutableRefObject<NavigateFunction | null> }) {
  const navigate = useNavigate();
  useEffect(() => {
    navRef.current = navigate;
    return () => {
      navRef.current = null;
    };
  }, [navigate, navRef]);
  return null;
}

export function LoginPage({ onLoginSuccess }: LoginPageProps) {
  const inRouter = useInRouterContext();
  const navRef = useRef<NavigateFunction | null>(null);

  const [loginMode, setLoginMode] = useState<LoginMode>('password');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [restoring, setRestoring] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [errorTransient, setErrorTransient] = useState(false);
  const [transientRestore, setTransientRestore] = useState<TransientRestoreState | null>(null);

  const userInputRef = useRef<HTMLInputElement | null>(null);
  const requestRef = useRef<AbortController | null>(null);
  const onLoginSuccessRef = useRef(onLoginSuccess);

  useEffect(() => {
    onLoginSuccessRef.current = onLoginSuccess;
  }, [onLoginSuccess]);

  const completeLogin = useCallback(async (nextUser: AuthUser, persistenceError = '') => {
    if (typeof onLoginSuccessRef.current === 'function') {
      await onLoginSuccessRef.current(nextUser, persistenceError);
      return;
    }
    const result = await useSessionStore.getState().setAuthenticatedUser(nextUser, { persist: false });
    if (!result) return;
    const willNavigate = Boolean(navRef.current);
    const recovered = await useTaskStore.getState().recoverActiveTask(nextUser, {
      waitForDetailSubscription: willNavigate,
    });
    if (recovered?.recovered && recovered.taskId) {
      if (navRef.current) {
        navRef.current(`/monitor/${encodeURIComponent(recovered.taskId)}`, { replace: true });
      } else if (willNavigate) {
        useTaskStore.getState().ensurePolling();
      }
    } else {
      navRef.current?.('/courses', { replace: true });
    }
  }, []);

  const {
    qrState,
    qrImage,
    qrNickname,
    qrError,
    qrTransient,
    qrNotice,
    setQrNotice,
    startQrLogin,
    stopQrSession,
  } = useQrLogin({ onLoginSuccess: completeLogin });

  const doPasswordLogin = useCallback(async (
    u: string,
    p: string,
    { useCookies = false, signal }: { useCookies?: boolean; signal: AbortSignal },
  ): Promise<PasswordLoginResult> => {
    setError('');
    setErrorTransient(false);
    setTransientRestore(null);
    useSessionStore.getState().clearTransientError();
    if (!useCookies) setSubmitting(true);

    try {
      const response = await api.post<LoginResponsePayload>(
        '/login',
        { username: u, password: p, use_cookies: useCookies },
        { signal },
      );
      if (signal.aborted) return { ok: false, aborted: true };

      if (response.data?.status) {
        setPassword('');
        const displayName = typeof response.data.data?.display_name === 'string'
          ? response.data.data.display_name.trim()
          : '';
        let persistenceError = '';
        try {
          await sessionStore.rememberLogin(u);
        } catch {
          persistenceError = '账号记忆未能保存，刷新后可能需要重新登录';
        }
        const nextUser: AuthUser = { username: u, password: '', use_cookies: true };
        if (displayName) nextUser.display_name = displayName;
        if (!signal.aborted) {
          await completeLogin(nextUser, persistenceError);
        }
        return { ok: true, transient: false };
      }

      const transient = isTransientNetworkError(response);
      const message = getAuthErrorMessage(
        response,
        transient ? DEFAULT_TRANSIENT_NETWORK_HINT : '登录失败，请检查账号信息后重试',
      );
      if (transient) {
        useSessionStore.getState().recordAuthError(response, DEFAULT_TRANSIENT_NETWORK_HINT);
        if (!useCookies) {
          setError(message);
          setErrorTransient(true);
        }
        return { ok: false, transient: true, message };
      }
      setError(message);
      setErrorTransient(false);
      return { ok: false, transient: false, message };
    } catch (err: unknown) {
      if (signal.aborted) return { ok: false, aborted: true };
      const transient = isTransientNetworkError(err);
      if (transient) {
        const message = getAuthErrorMessage(err, DEFAULT_TRANSIENT_NETWORK_HINT);
        useSessionStore.getState().recordAuthError(err, DEFAULT_TRANSIENT_NETWORK_HINT);
        if (!useCookies) {
          setError(message);
          setErrorTransient(true);
        }
        return { ok: false, transient: true, message };
      }
      const responseMsg = (err as ErrorWithResponse | null | undefined)?.response?.data?.msg;
      const message = useCookies
        ? '保存的登录会话不可用，请输入密码重新登录'
        : responseMsg || '网络连接异常，请确认服务已启动后重试';
      setError(message);
      setErrorTransient(false);
      return { ok: false, transient: false, message };
    } finally {
      if (!signal.aborted && !useCookies) setSubmitting(false);
    }
  }, [completeLogin]);

  const attemptSavedSessionRestore = useCallback(async (
    savedUser: string,
    savedQr: boolean,
    signal: AbortSignal,
  ): Promise<PasswordLoginResult> => {
    const result = await doPasswordLogin(savedUser, '', {
      useCookies: true,
      signal,
    });
    if (result.ok || result.aborted || signal.aborted) {
      return result;
    }
    if (result.transient) {
      setError('');
      setErrorTransient(false);
      setQrNotice('');
      setTransientRestore({
        username: savedUser,
        isQr: savedQr,
        message: result.message || DEFAULT_TRANSIENT_NETWORK_HINT,
      });
      return result;
    }
    if (savedQr) {
      setError('');
      setErrorTransient(false);
      setQrNotice('保存的扫码登录会话已失效，请重新扫码或切换密码登录');
      setLoginMode('qr');
      void startQrLogin();
    }
    return result;
  }, [doPasswordLogin, setQrNotice, startQrLogin]);

  const handlePasswordSubmit = async (event?: FormEvent<HTMLFormElement>) => {
    event?.preventDefault?.();
    if (restoring || submitting) return;
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    await doPasswordLogin(username.trim(), password, { signal: controller.signal });
  };

  const handleRetryRestore = async () => {
    if (!transientRestore || restoring || submitting) return;
    const { username: savedUser, isQr: savedQr } = transientRestore;
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    setRestoring(true);
    try {
      await attemptSavedSessionRestore(savedUser, savedQr, controller.signal);
    } finally {
      if (!controller.signal.aborted) {
        setRestoring(false);
      }
    }
  };

  const focusUserInputIfFinePointer = useCallback(() => {
    if (typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches) {
      return;
    }
    requestAnimationFrame(() => userInputRef.current?.focus());
  }, []);

  const handleCancelRestore = () => {
    requestRef.current?.abort();
    requestRef.current = null;
    setRestoring(false);
    setSubmitting(false);
    setError('');
    setErrorTransient(false);
    setTransientRestore(null);
    setQrNotice('');
    focusUserInputIfFinePointer();
  };

  const handleModeChange = (nextMode: string | string[]) => {
    if (nextMode !== 'password' && nextMode !== 'qr') return;
    if (nextMode === loginMode || restoring || submitting || qrState === 'confirmed') return;
    setError('');
    setErrorTransient(false);
    setQrNotice('');
    if (nextMode === 'qr') {
      setLoginMode('qr');
      void startQrLogin();
    } else {
      stopQrSession();
      setLoginMode('password');
      focusUserInputIfFinePointer();
    }
  };

  useEffect(() => {
    const controller = new AbortController();
    requestRef.current = controller;
    const restore = async () => {
      try {
        const saved = await sessionStore.read();
        if (controller.signal.aborted) return;
        if (saved?.login) {
          const savedUser = saved.login.username;
          const savedQr = isQrSavedAccount(savedUser);
          if (!savedQr) setUsername(savedUser);
          await attemptSavedSessionRestore(savedUser, savedQr, controller.signal);
        }
      } catch {
        if (!controller.signal.aborted) {
          setError('读取保存的账号失败，请手动登录');
          setErrorTransient(false);
        }
      } finally {
        if (!controller.signal.aborted) {
          setRestoring(false);
          focusUserInputIfFinePointer();
        }
      }
    };
    void restore();
    return () => {
      controller.abort();
      if (requestRef.current === controller) requestRef.current = null;
      stopQrSession({ resetState: false });
    };
  }, [attemptSavedSessionRestore, focusUserInputIfFinePointer, stopQrSession]);

  const modeOptions = useMemo(() => [
    {
      value: 'password' as const,
      label: loginLabels.passwordTab,
      icon: <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />,
    },
    {
      value: 'qr' as const,
      label: loginLabels.qrTab,
      icon: <QrCode className="h-3.5 w-3.5" aria-hidden="true" />,
    },
  ], []);

  const { is_android: isAndroid } = useCapabilities();
  const isTouchMobile = isAndroid || isAndroidShell() || (typeof window !== 'undefined' && Boolean(window.matchMedia?.('(pointer: coarse)').matches));

  return (
    <main className="pt-safe pb-safe px-safe relative flex min-h-dvh flex-col items-center justify-center bg-surface-container px-4 py-6 text-on-surface">
      {inRouter && <RouterNavBridge navRef={navRef} />}

      <div className="mb-3 flex w-full max-w-[420px] justify-end sm:fixed sm:right-4 sm:top-4 sm:mb-0 sm:w-auto">
        <ThemeToggle />
      </div>

      <div className="w-full max-w-[420px]">
        <section
          aria-label="账号登录"
          className="rounded-[28px] bg-app-canvas p-6 shadow-md-1 sm:p-8"
        >
          {/* 顶部品牌区 */}
          <div className="mb-6 flex flex-col items-center text-center">
            <img
              src="/logo.png"
              alt="超星学习通"
              className="mb-3.5 h-14 w-14 rounded-[14px]"
            />
            <h1 className="text-[19px] font-semibold tracking-tight text-on-surface">
              超星学习通 · 自动化学习助手
            </h1>
            <p className="mt-1 text-[13.5px] text-on-surface-variant">
              登录以管理课程与学习任务
            </p>
          </div>

          {restoring ? (
            <div
              role="status"
              className="flex flex-col items-center gap-4 py-8 text-center"
            >
              <div className="w-full max-w-[260px]">
                <LinearProgress indeterminate ariaLabel="正在恢复账号登录状态" />
              </div>
              <p className="text-sm text-on-surface-variant">
                正在恢复账号登录状态…
              </p>
              <Button
                type="button"
                variant="text"
                size="sm"
                onClick={handleCancelRestore}
              >
                切换其他账号
              </Button>
            </div>
          ) : (
            <>
              {transientRestore && (
                <div
                  role="alert"
                  className="mb-5 space-y-2.5 rounded-[16px] bg-warning-container px-4 py-3.5 text-[13px] leading-relaxed text-on-warning-container"
                >
                  <div className="flex items-start gap-2.5">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                    <div className="min-w-0 flex-1 space-y-1">
                      <p className="font-medium">网络或加密连接暂时异常</p>
                      <p className="break-words">{transientRestore.message}</p>
                      <p className="text-xs opacity-90">
                        {isTouchMobile
                          ? '已保留本地登录状态，请检查手机网络、代理或 VPN 设置后点击重试。'
                          : '已保留本地登录状态，排查代理、Watt Toolkit 或杀软 HTTPS 扫描后可点击重试。'}
                      </p>
                    </div>
                  </div>
                  <div className="flex justify-end">
                    <Button
                      type="button"
                      variant="tonal"
                      size="sm"
                      onClick={() => void handleRetryRestore()}
                      disabled={submitting}
                    >
                      <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>重试</span>
                    </Button>
                  </div>
                </div>
              )}

              <div className="mb-6">
                <SegmentedButton
                  options={modeOptions}
                  value={loginMode}
                  onChange={handleModeChange}
                  fullWidth
                  disabled={submitting || qrState === 'confirmed'}
                  ariaLabel="登录方式"
                />
              </div>

              {loginMode === 'password' ? (
                <PasswordLoginForm
                  username={username}
                  password={password}
                  onUsernameChange={setUsername}
                  onPasswordChange={setPassword}
                  onSubmit={handlePasswordSubmit}
                  loading={submitting}
                  error={error}
                  isTransientError={errorTransient}
                  onRetry={errorTransient ? () => void handlePasswordSubmit() : undefined}
                  inputRef={userInputRef}
                />
              ) : (
                <QrLoginPanel
                  qrState={qrState}
                  qrImage={qrImage}
                  qrNickname={qrNickname}
                  qrError={qrError}
                  qrTransient={qrTransient}
                  qrNotice={qrNotice}
                  onRefresh={() => void startQrLogin()}
                />
              )}
            </>
          )}
        </section>

        <footer className="mt-5 space-y-1.5 px-2 text-center text-xs leading-relaxed text-on-surface-variant">
          <p>仅在本机保存登录会话，密码不写入本地存储</p>
          <p>
            本程序仅供学习和研究使用，请勿用于商业或非法用途；使用产生的一切后果由使用者自行承担。
          </p>
        </footer>
      </div>
    </main>
  );
}

export default LoginPage;
