import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import api from '../../api/axios';
import { sessionStore } from '../../lib/sessionStore';
import {
  DEFAULT_TRANSIENT_NETWORK_HINT,
  getAuthErrorMessage,
  isTransientNetworkError,
  useSessionStore,
} from '../../stores/useSessionStore';

export const QR_POLL_INTERVAL_MS = 2000;
export const QR_SCANNED_POLL_INTERVAL_MS = 1500;
export const QR_RETRY_INTERVAL_MS = 2500;
export const QR_MAX_POLL_FAILURES = 3;

export type QrState =
  | 'idle'
  | 'loading'
  | 'waiting'
  | 'scanned'
  | 'confirmed'
  | 'expired'
  | 'cancelled'
  | 'error';

export interface AuthUser {
  username: string;
  password: string;
  use_cookies: boolean;
  display_name?: string;
}

export interface UseQrLoginOptions {
  onLoginSuccess?: (user: AuthUser, persistenceError: string) => void | Promise<void>;
}

export interface StopQrSessionOptions {
  resetState?: boolean;
}

export interface UseQrLoginReturn {
  qrState: QrState;
  qrImage: string;
  qrNickname: string;
  qrError: string;
  qrTransient: boolean;
  qrNotice: string;
  setQrNotice: Dispatch<SetStateAction<string>>;
  startQrLogin: () => Promise<void>;
  stopQrSession: (options?: StopQrSessionOptions) => void;
}

interface QrCreatePayload {
  qr_token?: string;
  qr_image?: string;
  expires_in?: number;
}

interface QrStatusPayload {
  state?: string;
  msg?: string;
  nickname?: string;
  display_name?: string;
  username?: string;
  uid?: string;
}

interface ApiEnvelope<T> {
  status?: boolean;
  msg?: string;
  transient?: boolean;
  error_kind?: string;
  data?: T;
}

export const isQrSavedAccount = (value: unknown): value is string => (
  typeof value === 'string' && value.startsWith('UID:')
);

/**
 * QR code login state machine:
 * - POST `/login/qr/create` -> waiting (2s poll) -> scanned (1.5s poll) -> confirmed
 * - Aborts and cleans up after 3 consecutive poll failures
 * - Calls `/login/qr/cancel` on tab switch, refresh, or unmount
 */
export function useQrLogin({ onLoginSuccess }: UseQrLoginOptions = {}): UseQrLoginReturn {
  const [qrState, setQrState] = useState<QrState>('idle');
  const [qrImage, setQrImage] = useState('');
  const [qrNickname, setQrNickname] = useState('');
  const [qrError, setQrError] = useState('');
  const [qrTransient, setQrTransient] = useState(false);
  const [qrNotice, setQrNotice] = useState('');

  const successRef = useRef(onLoginSuccess);
  const qrGenRef = useRef(0);
  const qrTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const qrControllerRef = useRef<AbortController | null>(null);
  const qrVisibilityCleanupRef = useRef<(() => void) | null>(null);
  const qrTokenRef = useRef<string | null>(null);

  useEffect(() => {
    successRef.current = onLoginSuccess;
  }, [onLoginSuccess]);

  const cancelQrToken = useCallback((token: string | null | undefined) => {
    if (!token) return;
    try {
      Promise.resolve(api.post('/login/qr/cancel', { qr_token: token })).catch(() => {});
    } catch {
      // Best-effort cleanup when closing or refreshing QR sessions.
    }
  }, []);

  const stopQrSession = useCallback(({ resetState = true }: StopQrSessionOptions = {}) => {
    qrGenRef.current += 1;
    if (qrTimerRef.current) {
      clearTimeout(qrTimerRef.current);
      qrTimerRef.current = null;
    }
    if (qrVisibilityCleanupRef.current) {
      qrVisibilityCleanupRef.current();
      qrVisibilityCleanupRef.current = null;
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
      setQrTransient(false);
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
    setQrTransient(false);

    let token = '';
    try {
      const response = await api.post<ApiEnvelope<QrCreatePayload>>('/login/qr/create', {}, { signal });
      const payload = response.data?.data;
      if (!isCurrent()) {
        cancelQrToken(payload?.qr_token);
        return;
      }
      if (!response.data?.status || !payload?.qr_token || !payload?.qr_image) {
        const transient = isTransientNetworkError(response);
        if (transient) {
          useSessionStore.getState().recordAuthError(response, DEFAULT_TRANSIENT_NETWORK_HINT);
        }
        setQrState('error');
        setQrTransient(transient);
        setQrError(
          getAuthErrorMessage(
            response,
            transient ? DEFAULT_TRANSIENT_NETWORK_HINT : '获取登录二维码失败，请稍后重试',
          ),
        );
        return;
      }
      token = payload.qr_token;
      qrTokenRef.current = token;
      setQrImage(payload.qr_image);
      setQrState('waiting');
    } catch (err: unknown) {
      if (!isCurrent()) return;
      const transient = isTransientNetworkError(err);
      if (transient) {
        useSessionStore.getState().recordAuthError(err, DEFAULT_TRANSIENT_NETWORK_HINT);
      }
      setQrState('error');
      setQrTransient(transient);
      setQrError(
        getAuthErrorMessage(
          err,
          transient ? DEFAULT_TRANSIENT_NETWORK_HINT : '无法获取登录二维码，请检查网络连接后重试',
        ),
      );
      return;
    }

    let consecutiveFailures = 0;
    let pollInFlight = false;

    const isPageHidden = () => (
      typeof document !== 'undefined' && document.visibilityState === 'hidden'
    );

    const scheduleNext = (delay: number) => {
      if (!isCurrent()) return;
      if (isPageHidden()) return;
      if (qrTimerRef.current !== null) {
        clearTimeout(qrTimerRef.current);
      }
      qrTimerRef.current = setTimeout(pollOnce, delay);
    };

    const pollOnce = async () => {
      qrTimerRef.current = null;
      if (!isCurrent() || pollInFlight || isPageHidden()) return;
      pollInFlight = true;
      try {
        const response = await api.post<ApiEnvelope<QrStatusPayload>>(
          '/login/qr/status',
          { qr_token: token },
          { signal, timeout: 10000 },
        );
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
          qrVisibilityCleanupRef.current?.();
          qrVisibilityCleanupRef.current = null;
          const loggedInUser = typeof data.username === 'string' ? data.username.trim() : '';
          if (!loggedInUser) {
            setQrState('error');
            setQrError('扫码登录未返回有效账号信息，请刷新二维码重试');
            return;
          }
          const displayName = [data.display_name, data.nickname]
            .find((value): value is string => typeof value === 'string' && value.trim().length > 0)?.trim() || '';
          setQrState('confirmed');
          setQrNotice('');
          setQrNickname(displayName);
          let persistenceError = '';
          try {
            await sessionStore.rememberLogin(loggedInUser);
          } catch {
            persistenceError = '账号记忆未能保存，刷新后可能需要重新登录';
          }
          const nextUser: AuthUser = { username: loggedInUser, password: '', use_cookies: true };
          if (displayName) nextUser.display_name = displayName;
          if (isCurrent()) {
            await successRef.current?.(nextUser, persistenceError);
          }
          return;
        }

        if (data.state === 'expired') {
          qrTokenRef.current = null;
          qrVisibilityCleanupRef.current?.();
          qrVisibilityCleanupRef.current = null;
          setQrState('expired');
          setQrError(data.msg || '二维码已失效，请点击刷新');
          return;
        }

        if (data.state === 'cancelled') {
          qrTokenRef.current = null;
          qrVisibilityCleanupRef.current?.();
          qrVisibilityCleanupRef.current = null;
          setQrState('cancelled');
          setQrError(data.msg || '已在手机端取消登录，请重新扫码');
          return;
        }

        qrTokenRef.current = null;
        qrVisibilityCleanupRef.current?.();
        qrVisibilityCleanupRef.current = null;
        setQrState('error');
        setQrError(data.msg || '扫码登录失败，请重新获取二维码');
      } catch (err: unknown) {
        if (!isCurrent()) return;
        // Single-device mobile QR flow: switching to Chaoxing APP pauses the page in the background.
        // Never count background network suspension as poll failures or destroy the active QR token.
        if (isPageHidden()) {
          return;
        }
        consecutiveFailures += 1;
        if (consecutiveFailures < QR_MAX_POLL_FAILURES) {
          scheduleNext(QR_RETRY_INTERVAL_MS);
          return;
        }
        const activeToken = qrTokenRef.current;
        qrTokenRef.current = null;
        qrVisibilityCleanupRef.current?.();
        qrVisibilityCleanupRef.current = null;
        cancelQrToken(activeToken);
        const transient = isTransientNetworkError(err);
        if (transient) {
          useSessionStore.getState().recordAuthError(err, DEFAULT_TRANSIENT_NETWORK_HINT);
        }
        setQrState('error');
        setQrTransient(transient);
        setQrError(
          getAuthErrorMessage(
            err,
            transient ? DEFAULT_TRANSIENT_NETWORK_HINT : '检查扫码状态失败，请刷新二维码重试',
          ),
        );
      } finally {
        pollInFlight = false;
      }
    };

    const handleResumePoll = () => {
      if (!isCurrent() || !qrTokenRef.current || isPageHidden()) return;
      consecutiveFailures = 0;
      if (qrTimerRef.current !== null) {
        clearTimeout(qrTimerRef.current);
        qrTimerRef.current = null;
      }
      if (!pollInFlight) {
        void pollOnce();
      }
    };

    const handleVisibilityChange = () => {
      if (isPageHidden()) {
        if (qrTimerRef.current !== null) {
          clearTimeout(qrTimerRef.current);
          qrTimerRef.current = null;
        }
        return;
      }
      handleResumePoll();
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', handleResumePoll);
    }
    qrVisibilityCleanupRef.current = () => {
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', handleResumePoll);
      }
    };

    scheduleNext(QR_POLL_INTERVAL_MS);
  }, [stopQrSession, cancelQrToken]);

  useEffect(() => () => {
    stopQrSession({ resetState: false });
  }, [stopQrSession]);

  return {
    qrState,
    qrImage,
    qrNickname,
    qrError,
    qrTransient,
    qrNotice,
    setQrNotice,
    startQrLogin,
    stopQrSession,
  };
}

export default useQrLogin;
