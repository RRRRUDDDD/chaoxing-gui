import { useState, useEffect, useRef, useCallback } from 'react';
import Button from './ui/Button';
import Input from './ui/Input';
import Label from './ui/Label';
import ThemeToggle from './ThemeToggle';
import {
  LogIn,
  Loader2,
  KeyRound,
  AlertCircle,
  Eye,
  EyeOff,
  QrCode,
  RefreshCw,
  CheckCircle2,
  Smartphone,
} from 'lucide-react';
import api from '../api/axios';
import { sessionStore } from '../lib/sessionStore';
import { loginLabels } from '../lib/uiText';

const QR_POLL_INTERVAL_MS = 2000;
const QR_SCANNED_POLL_INTERVAL_MS = 1500;
const QR_RETRY_INTERVAL_MS = 2500;
const QR_MAX_POLL_FAILURES = 3;

const isQrSavedAccount = (value) => typeof value === 'string' && value.startsWith('UID:');

const Login = ({ onLoginSuccess }) => {
  const [loginMode, setLoginMode] = useState('password');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  const [qrState, setQrState] = useState('idle');
  const [qrImage, setQrImage] = useState('');
  const [qrNickname, setQrNickname] = useState('');
  const [qrError, setQrError] = useState('');
  const [qrNotice, setQrNotice] = useState('');

  const userRef = useRef(null);
  const requestRef = useRef(null);
  const successRef = useRef(onLoginSuccess);
  const qrGenRef = useRef(0);
  const qrTimerRef = useRef(null);
  const qrControllerRef = useRef(null);
  const qrTokenRef = useRef(null);

  useEffect(() => {
    successRef.current = onLoginSuccess;
  });

  const cancelQrToken = useCallback((token) => {
    if (!token) return;
    try {
      Promise.resolve(api.post('/login/qr/cancel', { qr_token: token })).catch(() => {});
    } catch {
      // Best-effort cleanup when closing or refreshing QR sessions.
    }
  }, []);

  const stopQrSession = useCallback(({ resetState = true } = {}) => {
    qrGenRef.current += 1;
    if (qrTimerRef.current) {
      clearTimeout(qrTimerRef.current);
      qrTimerRef.current = null;
    }
    qrControllerRef.current?.abort();
    qrControllerRef.current = null;
    const activeToken = qrTokenRef.current;
    qrTokenRef.current = null;
    cancelQrToken(activeToken);
    if (resetState) {
      setQrState('idle');
      setQrImage('');
      setQrNickname('');
      setQrError('');
    }
  }, [cancelQrToken]);

  const startQrLogin = useCallback(async () => {
    stopQrSession({ resetState: false });
    const gen = qrGenRef.current;
    const controller = new AbortController();
    qrControllerRef.current = controller;
    const { signal } = controller;
    const isCurrent = () => gen === qrGenRef.current && !signal.aborted;

    setQrState('loading');
    setQrNickname('');
    setQrError('');

    let token = '';
    try {
      const response = await api.post('/login/qr/create', {}, { signal });
      const payload = response.data?.data;
      if (!isCurrent()) {
        cancelQrToken(payload?.qr_token);
        return;
      }
      if (!response.data?.status || !payload?.qr_token || !payload?.qr_image) {
        setQrState('error');
        setQrError(response.data?.msg || '获取登录二维码失败，请稍后重试');
        return;
      }
      token = payload.qr_token;
      qrTokenRef.current = token;
      setQrImage(payload.qr_image);
      setQrState('waiting');
    } catch (err) {
      if (!isCurrent()) return;
      setQrState('error');
      setQrError(err.response?.data?.msg || '无法获取登录二维码，请检查网络连接后重试');
      return;
    }

    let consecutiveFailures = 0;

    const scheduleNext = (delay) => {
      if (!isCurrent()) return;
      qrTimerRef.current = setTimeout(pollOnce, delay);
    };

    const pollOnce = async () => {
      qrTimerRef.current = null;
      if (!isCurrent()) return;
      try {
        const response = await api.post('/login/qr/status', { qr_token: token }, { signal });
        if (!isCurrent()) return;
        const body = response.data;
        const data = body?.data;
        if (!body?.status || !data?.state) {
          throw new Error(body?.msg || '检查扫码状态失败');
        }
        consecutiveFailures = 0;

        if (data.state === 'waiting') {
          setQrState('waiting');
          scheduleNext(QR_POLL_INTERVAL_MS);
          return;
        }

        if (data.state === 'scanned') {
          setQrState('scanned');
          setQrNotice('');
          setQrNickname(data.nickname || '');
          scheduleNext(QR_SCANNED_POLL_INTERVAL_MS);
          return;
        }

        if (data.state === 'confirmed') {
          qrTokenRef.current = null;
          const loggedInUser = typeof data.username === 'string' ? data.username.trim() : '';
          if (!loggedInUser) {
            setQrState('error');
            setQrError('扫码登录未返回有效账号信息，请刷新二维码重试');
            return;
          }
          const displayName = [data.display_name, data.nickname]
            .find((value) => typeof value === 'string' && value.trim())?.trim() || '';
          setQrState('confirmed');
          setQrNotice('');
          setQrNickname(displayName);
          let persistenceError = '';
          try {
            await sessionStore.rememberLogin(loggedInUser);
          } catch {
            persistenceError = '账号记忆未能保存，刷新后可能需要重新登录';
          }
          const nextUser = { username: loggedInUser, password: '', use_cookies: true };
          if (displayName) nextUser.display_name = displayName;
          if (isCurrent()) {
            await successRef.current(nextUser, persistenceError);
          }
          return;
        }

        if (data.state === 'expired') {
          qrTokenRef.current = null;
          setQrState('expired');
          setQrError(data.msg || '二维码已失效，请点击刷新');
          return;
        }

        if (data.state === 'cancelled') {
          qrTokenRef.current = null;
          setQrState('cancelled');
          setQrError(data.msg || '已在手机端取消登录，请重新扫码');
          return;
        }

        qrTokenRef.current = null;
        setQrState('error');
        setQrError(data.msg || '扫码登录失败，请重新获取二维码');
      } catch (err) {
        if (!isCurrent()) return;
        consecutiveFailures += 1;
        if (consecutiveFailures < QR_MAX_POLL_FAILURES) {
          scheduleNext(QR_RETRY_INTERVAL_MS);
          return;
        }
        const activeToken = qrTokenRef.current;
        qrTokenRef.current = null;
        cancelQrToken(activeToken);
        setQrState('error');
        setQrError(err.response?.data?.msg || '检查扫码状态失败，请刷新二维码重试');
      }
    };

    scheduleNext(QR_POLL_INTERVAL_MS);
  }, [stopQrSession, cancelQrToken]);

  const doLogin = useCallback(async (u, p, { useCookies = false, signal }) => {
    setError('');
    setLoading(true);

    try {
      const response = await api.post('/login', {
        username: u,
        password: p,
        use_cookies: useCookies,
      }, { signal });
      if (signal.aborted) return false;

      if (response.data.status) {
        setPassword('');
        const displayName = typeof response.data.data?.display_name === 'string'
          ? response.data.data.display_name.trim()
          : '';
        let persistenceError = '';
        try { await sessionStore.rememberLogin(u); } catch {
          persistenceError = '账号记忆未能保存，刷新后可能需要重新登录';
        }
        const nextUser = { username: u, password: '', use_cookies: true };
        if (displayName) nextUser.display_name = displayName;
        if (!signal.aborted) await successRef.current(nextUser, persistenceError);
        return true;
      }
      setError(response.data.msg || '登录失败，请检查账号信息后重试');
      return false;
    } catch (err) {
      if (!signal.aborted) {
        setError(useCookies ? '保存的登录会话不可用，请输入密码重新登录' : err.response?.data?.msg || '网络连接异常，请确认服务已启动后重试');
      }
      return false;
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }, []);

  const handleLogin = async (e) => {
    e.preventDefault();
    if (loading) return;
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    await doLogin(username.trim(), password, { signal: controller.signal });
  };

  const handleModeChange = (nextMode) => {
    if (nextMode === loginMode || loading || qrState === 'confirmed') return;
    setError('');
    setQrNotice('');
    if (nextMode === 'qr') {
      setLoginMode('qr');
      void startQrLogin();
    } else {
      stopQrSession();
      setLoginMode('password');
      requestAnimationFrame(() => userRef.current?.focus());
    }
  };

  // The desktop bridge persists across random backend ports; only cookies are reused.
  useEffect(() => {
    const controller = new AbortController();
    requestRef.current = controller;
    const restore = async () => {
      try {
        const saved = await sessionStore.read();
        if (controller.signal.aborted) return;
        if (saved.login) {
          const savedUser = saved.login.username;
          const savedQr = isQrSavedAccount(savedUser);
          if (!savedQr) setUsername(savedUser);
          const ok = await doLogin(savedUser, '', { useCookies: true, signal: controller.signal });
          if (!ok && !controller.signal.aborted && savedQr) {
            setError('');
            setQrNotice('保存的扫码登录会话已失效，请重新扫码或切换密码登录');
            setLoginMode('qr');
            void startQrLogin();
          }
        }
      } catch {
        if (!controller.signal.aborted) setError('读取保存的账号失败，请手动登录');
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
          userRef.current?.focus();
        }
      }
    };
    restore();
    return () => {
      controller.abort();
      requestRef.current?.abort();
      stopQrSession({ resetState: false });
    };
  }, [doLogin, startQrLogin, stopQrSession]);

  const errId = 'login-error';
  const qrErrId = 'qr-login-error';
  const showQrOverlay = qrState === 'expired' || qrState === 'cancelled';

  return (
    <main className="relative flex min-h-screen items-center justify-center bg-canvas px-[clamp(1rem,4vw,4rem)] py-[clamp(2.5rem,7vh,5rem)]">
      <div className="absolute right-4 top-4">
        <ThemeToggle />
      </div>
      <div className="w-full max-w-[clamp(400px,32vw,520px)] animate-pop-in">
        {/* 品牌区 */}
        <div className="mb-8 flex flex-col items-center text-center">
          <img
            src="/logo.png"
            alt="超星学习通"
            className="mb-4 h-20 w-20"
          />
          <h1 className="text-xl font-semibold tracking-tight">超星学习通 · 自动化学习助手</h1>
          <p className="mt-1.5 text-sm text-faint">登录以继续</p>
        </div>

        {/* 登录卡片 */}
        <div className="rounded-2xl border border-line bg-surface p-[clamp(1.5rem,2vw,2.25rem)] shadow-lift">
          {/* 登录方式切换 */}
          <div
            role="tablist"
            aria-label="登录方式"
            className="mb-6 grid grid-cols-2 gap-1 rounded-xl border border-line/70 bg-soft/80 p-1"
          >
            <button
              type="button"
              role="tab"
              aria-selected={loginMode === 'password'}
              disabled={loading || qrState === 'confirmed'}
              onClick={() => handleModeChange('password')}
              className={`flex items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-brand/20 disabled:pointer-events-none disabled:opacity-50 ${
                loginMode === 'password'
                  ? 'bg-surface text-ink shadow-xs'
                  : 'text-faint hover:text-ink'
              }`}
            >
              <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
              {loginLabels.passwordTab}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={loginMode === 'qr'}
              disabled={loading || qrState === 'confirmed'}
              onClick={() => handleModeChange('qr')}
              className={`flex items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-brand/20 disabled:pointer-events-none disabled:opacity-50 ${
                loginMode === 'qr'
                  ? 'bg-surface text-ink shadow-xs'
                  : 'text-faint hover:text-ink'
              }`}
            >
              <QrCode className="h-3.5 w-3.5" aria-hidden="true" />
              {loginLabels.qrTab}
            </button>
          </div>

          {loginMode === 'password' ? (
            <form onSubmit={handleLogin} aria-describedby={error ? errId : undefined} className="space-y-5">
              <div className="space-y-1.5">
                <Label htmlFor="username">{loginLabels.phone}</Label>
                <Input
                  id="username"
                  ref={userRef}
                  type="text"
                  inputMode="tel"
                  autoComplete="username"
                  placeholder="请输入手机号"
                  value={username}
                  disabled={loading}
                  onChange={(e) => setUsername(e.target.value)}
                  required
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="password">{loginLabels.password}</Label>
                <div className="relative">
                  <Input
                    id="password"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="current-password"
                    placeholder="请输入密码"
                    value={password}
                    disabled={loading}
                    onChange={(e) => setPassword(e.target.value)}
                    className="pr-10"
                    required
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((shown) => !shown)}
                    disabled={loading}
                    aria-label={showPassword ? '隐藏密码' : '显示密码'}
                    aria-pressed={showPassword}
                    title={showPassword ? '隐藏密码' : '显示密码'}
                    className="absolute inset-y-0 right-0 flex w-10 items-center justify-center rounded-r-lg text-faint transition-colors hover:text-ink focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-brand/20 disabled:pointer-events-none disabled:opacity-45"
                  >
                    {showPassword
                      ? <EyeOff className="h-4 w-4" aria-hidden="true" />
                      : <Eye className="h-4 w-4" aria-hidden="true" />}
                  </button>
                </div>
              </div>

              {error && (
                <div
                  id={errId}
                  role="alert"
                  className="flex items-start gap-2 rounded-lg bg-danger/5 px-3 py-2.5 text-[13px] leading-relaxed text-danger animate-fade-in"
                >
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{error}</span>
                </div>
              )}

              <Button type="submit" size="lg" className="w-full" disabled={loading}>
                {loading ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                    登录中
                  </>
                ) : (
                  <>
                    <LogIn className="h-4 w-4" aria-hidden="true" />
                    {loginLabels.submit}
                  </>
                )}
              </Button>
            </form>
          ) : (
            <div className="flex flex-col items-center space-y-4 py-1" aria-describedby={qrError ? qrErrId : undefined}>
              {qrNotice && (
                <div
                  role="status"
                  className="flex w-full items-start gap-2 rounded-lg bg-soft px-3 py-2 text-[13px] leading-relaxed text-body"
                >
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-brand" aria-hidden="true" />
                  <span>{qrNotice}</span>
                </div>
              )}

              {/* 二维码画布：暗色模式下保持纯白底色静区以确保手机可正常识别 */}
              <div className="relative flex h-52 w-52 items-center justify-center overflow-hidden rounded-xl border border-line bg-[#ffffff] p-3 shadow-card">
                {qrState === 'loading' && (
                  <div className="flex flex-col items-center gap-2 text-faint">
                    <Loader2 className="h-7 w-7 animate-spin text-brand" aria-hidden="true" />
                    <span className="text-xs">正在获取二维码…</span>
                  </div>
                )}

                {qrState === 'scanned' && (
                  <div className="flex flex-col items-center gap-2 px-3 text-center animate-fade-in">
                    <CheckCircle2 className="h-10 w-10 text-success" aria-hidden="true" />
                    <p className="text-sm font-medium text-[#171C26]">已扫描</p>
                    {qrNickname && (
                      <p className="max-w-full truncate rounded-full bg-[#F1F5F9] px-2.5 py-0.5 text-xs font-medium text-[#334155]">
                        {qrNickname}
                      </p>
                    )}
                    <p className="text-xs leading-relaxed text-[#64748B]">请在学习通 APP 上点击确认登录</p>
                  </div>
                )}

                {qrState === 'confirmed' && (
                  <div className="flex flex-col items-center gap-2 px-3 text-center animate-fade-in">
                    <Loader2 className="h-8 w-8 animate-spin text-success" aria-hidden="true" />
                    <p className="text-sm font-medium text-[#171C26]">
                      {qrNickname ? `欢迎回来，${qrNickname}` : '登录成功'}
                    </p>
                    <p className="text-xs text-[#64748B]">正在加载课程…</p>
                  </div>
                )}

                {qrImage && (qrState === 'waiting' || showQrOverlay) && (
                  <img
                    src={qrImage}
                    alt="学习通扫码登录二维码"
                    className={`h-full w-full object-contain transition-opacity ${showQrOverlay ? 'opacity-20' : 'opacity-100'}`}
                  />
                )}

                {showQrOverlay && (
                  <div className="absolute inset-0 flex flex-col items-center justify-center gap-2.5 bg-[#ffffff]/80 px-4 text-center backdrop-blur-[1px]">
                    <p className="text-xs font-medium text-[#171C26]">
                      {qrState === 'cancelled' ? '已在手机端取消' : '二维码已失效'}
                    </p>
                    <Button type="button" size="sm" onClick={() => void startQrLogin()}>
                      <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                      {loginLabels.qrRefresh}
                    </Button>
                  </div>
                )}

                {qrState === 'error' && (
                  <div className="flex flex-col items-center gap-2 text-center text-[#64748B]">
                    <QrCode className="h-10 w-10 opacity-30" aria-hidden="true" />
                    <span className="text-xs">二维码暂不可用</span>
                  </div>
                )}
              </div>

              {qrState === 'waiting' && (
                <p className="flex items-center gap-1.5 text-center text-sm text-body">
                  <Smartphone className="h-4 w-4 shrink-0 text-brand" aria-hidden="true" />
                  请使用学习通 APP 扫一扫登录
                </p>
              )}

              {qrError && (
                <div
                  id={qrErrId}
                  role="alert"
                  className="flex w-full items-start gap-2 rounded-lg bg-danger/5 px-3 py-2.5 text-[13px] leading-relaxed text-danger animate-fade-in"
                >
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{qrError}</span>
                </div>
              )}

              {(qrState === 'waiting' || qrState === 'error') && (
                <Button
                  type="button"
                  variant={qrState === 'error' ? 'default' : 'ghost'}
                  size="sm"
                  onClick={() => void startQrLogin()}
                >
                  <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                  {loginLabels.qrRefresh}
                </Button>
              )}
            </div>
          )}
        </div>

        <p className="mt-6 text-center text-xs leading-relaxed text-faint">
          <KeyRound className="mr-1 inline h-3 w-3 -translate-y-px" aria-hidden="true" />
          本机记忆账号并使用登录会话，密码不写入本地存储
        </p>
        <p className="mt-1.5 text-center text-xs leading-relaxed text-faint">
          本程序仅供学习和研究使用，请勿用于商业或非法用途。
          <br />
          使用本程序产生的一切后果由使用者自行承担，本程序不提供任何明示或暗示的适配性、安全性或合法性担保。
        </p>
      </div>
    </main>
  );
};

export default Login;
