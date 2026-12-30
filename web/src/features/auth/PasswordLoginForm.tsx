import { useState, type FormEvent, type Ref } from 'react';
import { AlertCircle, Eye, EyeOff, Loader2, LogIn, RefreshCw } from 'lucide-react';
import { Button, Input, Label } from '../../components/ui';
import { isAndroidShell } from '../../lib/androidBridge';
import { useCapabilities } from '../../lib/capabilities';
import { loginLabels } from '../../lib/uiText';

export interface PasswordLoginFormProps {
  username: string;
  password: string;
  onUsernameChange: (value: string) => void;
  onPasswordChange: (value: string) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  loading?: boolean;
  error?: string;
  isTransientError?: boolean;
  onRetry?: () => void;
  inputRef?: Ref<HTMLInputElement>;
}

export function PasswordLoginForm({
  username,
  password,
  onUsernameChange,
  onPasswordChange,
  onSubmit,
  loading = false,
  error = '',
  isTransientError = false,
  onRetry,
  inputRef,
}: PasswordLoginFormProps) {
  const [showPassword, setShowPassword] = useState(false);
  const { is_android: isAndroid } = useCapabilities();
  const isTouchMobile = isAndroid || isAndroidShell() || (typeof window !== 'undefined' && Boolean(window.matchMedia?.('(pointer: coarse)').matches));
  const errId = 'login-password-error';

  return (
    <form
      onSubmit={onSubmit}
      aria-describedby={error ? errId : undefined}
      className="space-y-5"
    >
      <div className="space-y-1.5">
        <Label htmlFor="username">{loginLabels.phone}</Label>
        <Input
          id="username"
          ref={inputRef}
          type="text"
          inputMode="tel"
          enterKeyHint="next"
          autoComplete="username"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          placeholder="请输入手机号"
          value={username}
          disabled={loading}
          onChange={(event) => onUsernameChange(event.target.value)}
          className="h-12"
          required
        />
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="password">{loginLabels.password}</Label>
        <div className="relative">
          <Input
            id="password"
            type={showPassword ? 'text' : 'password'}
            enterKeyHint="done"
            autoComplete="current-password"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            placeholder="请输入密码"
            value={password}
            disabled={loading}
            onChange={(event) => onPasswordChange(event.target.value)}
            className="h-12 pr-12"
            required
          />
          <button
            type="button"
            onClick={() => setShowPassword((shown) => !shown)}
            disabled={loading}
            aria-label={showPassword ? '隐藏密码' : '显示密码'}
            aria-pressed={showPassword}
            title={showPassword ? '隐藏密码' : '显示密码'}
            className="md-state-layer absolute inset-y-0.5 right-0.5 flex h-11 w-11 items-center justify-center rounded-full text-on-surface-variant transition-colors hover:text-on-surface disabled:pointer-events-none disabled:opacity-38"
          >
            {showPassword ? (
              <EyeOff className="h-[18px] w-[18px]" aria-hidden="true" />
            ) : (
              <Eye className="h-[18px] w-[18px]" aria-hidden="true" />
            )}
          </button>
        </div>
      </div>

      {error && (
        <div
          id={errId}
          role="alert"
          className="flex flex-col gap-2.5 rounded-[12px] bg-error-container px-3.5 py-2.5 text-[13px] leading-relaxed text-on-error-container"
        >
          <div className="flex items-start gap-2.5">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span className="min-w-0 flex-1 break-words">{error}</span>
          </div>
          {isTransientError && onRetry && (
            <div className="flex items-center justify-between gap-2 pl-6">
              <span className="text-xs opacity-90">
                {isTouchMobile
                  ? '请检查手机网络、代理或 VPN 设置后重试'
                  : '可排查 Watt Toolkit、代理或杀软 HTTPS 扫描后重试'}
              </span>
              <Button
                type="button"
                variant="outlined"
                size="sm"
                onClick={onRetry}
                disabled={loading}
                className="shrink-0"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>重试</span>
              </Button>
            </div>
          )}
        </div>
      )}

      <Button
        type="submit"
        variant="filled"
        size="lg"
        className="h-12 w-full"
        disabled={loading}
      >
        {loading ? (
          <>
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            <span>登录中…</span>
          </>
        ) : (
          <>
            <LogIn className="h-4 w-4" aria-hidden="true" />
            <span>{loginLabels.submit}</span>
          </>
        )}
      </Button>
    </form>
  );
}

export default PasswordLoginForm;
