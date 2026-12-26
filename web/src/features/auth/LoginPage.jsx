import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useInRouterContext, useNavigate } from 'react-router-dom';
import { KeyRound, QrCode } from 'lucide-react';
import { Button, LinearProgress, SegmentedButton } from '../../components/ui';
import ThemeToggle from '../../components/ThemeToggle';
import api from '../../api/axios';
import { sessionStore } from '../../lib/sessionStore';
import { loginLabels } from '../../lib/uiText';
import { useSessionStore, useTaskStore } from '../../stores';
import { PasswordLoginForm } from './PasswordLoginForm';
import { QrLoginPanel } from './QrLoginPanel';
import { isQrSavedAccount, useQrLogin } from './useQrLogin';

function RouterNavBridge({ navRef }) {
  const navigate = useNavigate();
  useEffect(() => {
    navRef.current = navigate;
    return () => {
      navRef.current = null;
    };
  }, [navigate, navRef]);
  return null;
}

export function LoginPage({ onLoginSuccess }) {
  const inRouter = useInRouterContext();
  const navRef = useRef(null);

  const [loginMode, setLoginMode] = useState('password');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [restoring, setRestoring] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const userInputRef = useRef(null);
  const requestRef = useRef(null);
  const onLoginSuccessRef = useRef(onLoginSuccess);

  useEffect(() => {
    onLoginSuccessRef.current = onLoginSuccess;
  }, [onLoginSuccess]);

  const completeLogin = useCallback(async (nextUser, persistenceError = '') => {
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
    qrNotice,
    setQrNotice,
    startQrLogin,
    stopQrSession,
  } = useQrLogin({ onLoginSuccess: completeLogin });

  const doPasswordLogin = useCallback(async (u, p, { useCookies = false, signal }) => {
    setError('');
    if (!useCookies) setSubmitting(true);

    try {
      const response = await api.post(
        '/login',
        { username: u, password: p, use_cookies: useCookies },
        { signal },
      );
      if (signal.aborted) return false;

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
        const nextUser = { username: u, password: '', use_cookies: true };
        if (displayName) nextUser.display_name = displayName;
        if (!signal.aborted) {
          await completeLogin(nextUser, persistenceError);
        }
        return true;
      }
      setError(response.data?.msg || '登录失败，请检查账号信息后重试');
      return false;
    } catch (err) {
      if (!signal.aborted) {
        setError(
          useCookies
            ? '保存的登录会话不可用，请输入密码重新登录'
            : err.response?.data?.msg || '网络连接异常，请确认服务已启动后重试',
        );
      }
      return false;
    } finally {
      if (!signal.aborted && !useCookies) setSubmitting(false);
    }
  }, [completeLogin]);

  const handlePasswordSubmit = async (event) => {
    event.preventDefault();
    if (restoring || submitting) return;
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    await doPasswordLogin(username.trim(), password, { signal: controller.signal });
  };

  const handleCancelRestore = () => {
    requestRef.current?.abort();
    requestRef.current = null;
    setRestoring(false);
    setSubmitting(false);
    setError('');
    setQrNotice('');
    requestAnimationFrame(() => userInputRef.current?.focus());
  };

  const handleModeChange = (nextMode) => {
    if (nextMode === loginMode || restoring || submitting || qrState === 'confirmed') return;
    setError('');
    setQrNotice('');
    if (nextMode === 'qr') {
      setLoginMode('qr');
      void startQrLogin();
    } else {
      stopQrSession();
      setLoginMode('password');
      requestAnimationFrame(() => userInputRef.current?.focus());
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
          const ok = await doPasswordLogin(savedUser, '', {
            useCookies: true,
            signal: controller.signal,
          });
          if (!ok && !controller.signal.aborted && savedQr) {
            setError('');
            setQrNotice('保存的扫码登录会话已失效，请重新扫码或切换密码登录');
            setLoginMode('qr');
            void startQrLogin();
          }
        }
      } catch {
        if (!controller.signal.aborted) {
          setError('读取保存的账号失败，请手动登录');
        }
      } finally {
        if (!controller.signal.aborted) {
          setRestoring(false);
          requestAnimationFrame(() => userInputRef.current?.focus());
        }
      }
    };
    void restore();
    return () => {
      controller.abort();
      if (requestRef.current === controller) requestRef.current = null;
      stopQrSession({ resetState: false });
    };
  }, [doPasswordLogin, startQrLogin, stopQrSession, setQrNotice]);

  const modeOptions = useMemo(() => [
    {
      value: 'password',
      label: loginLabels.passwordTab,
      icon: <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />,
    },
    {
      value: 'qr',
      label: loginLabels.qrTab,
      icon: <QrCode className="h-3.5 w-3.5" aria-hidden="true" />,
    },
  ], []);

  return (
    <main className="relative flex min-h-dvh items-center justify-center bg-surface-container px-4 py-8 text-on-surface">
      {inRouter && <RouterNavBridge navRef={navRef} />}

      <div className="absolute right-4 top-4">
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
                  inputRef={userInputRef}
                />
              ) : (
                <QrLoginPanel
                  qrState={qrState}
                  qrImage={qrImage}
                  qrNickname={qrNickname}
                  qrError={qrError}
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
