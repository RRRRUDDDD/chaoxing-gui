import { useEffect, useId, useState, type FormEvent } from 'react';
import { KeyRound, ShieldCheck } from 'lucide-react';
import api from '../api/axios';
import { Button, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, Input, Label } from './ui';

export const LAN_AUTH_REQUIRED_EVENT = 'cx-lan-auth-required';

export function LanAuthModal() {
  const [open, setOpen] = useState(false);
  const [token, setToken] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const inputId = useId();

  useEffect(() => {
    const onRequired = () => {
      setOpen(true);
    };
    window.addEventListener(LAN_AUTH_REQUIRED_EVENT, onRequired);
    return () => window.removeEventListener(LAN_AUTH_REQUIRED_EVENT, onRequired);
  }, []);

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const trimmed = token.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    setError('');
    try {
      const resp = await api.post<{ status?: boolean; msg?: string }>('/lan/auth', { token: trimmed });
      if (resp.data?.status) {
        setOpen(false);
        setToken('');
        window.location.reload();
        return;
      }
      setError(resp.data?.msg || '口令验证失败');
    } catch (err: unknown) {
      const msg = (err as { response?: { data?: { msg?: string } } })?.response?.data?.msg;
      setError(msg || '局域网访问口令错误或网络异常');
    } finally {
      setSubmitting(false);
    }
  };

  if (!open) return null;

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!submitting) setOpen(next); }}>
      <DialogContent className="max-w-md" hideCloseButton={submitting}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ShieldCheck className="h-5 w-5 text-primary" aria-hidden="true" />
            <span>局域网访问验证</span>
          </DialogTitle>
          <DialogDescription>
            当前正在通过局域网访问电脑端服务，请输入电脑端启动日志中显示的局域网访问口令（CHAOXING_LAN_TOKEN）。
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={(e) => void handleSubmit(e)} className="mt-4 space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor={inputId}>访问口令</Label>
            <Input
              id={inputId}
              type="password"
              value={token}
              onChange={(e) => {
                setToken(e.target.value);
                if (error) setError('');
              }}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder="输入局域网访问口令"
              required
            />
          </div>

          {error && (
            <p role="alert" className="rounded-[12px] bg-error-container px-3 py-2 text-xs font-medium text-on-error-container">
              {error}
            </p>
          )}

          <div className="flex justify-end gap-2">
            <Button type="submit" variant="filled" loading={submitting} disabled={!token.trim() || submitting}>
              <KeyRound className="h-4 w-4" aria-hidden="true" />
              <span>验证并进入</span>
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export default LanAuthModal;
