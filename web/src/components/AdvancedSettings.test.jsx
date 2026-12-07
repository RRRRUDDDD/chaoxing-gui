import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
const bridge = vi.hoisted(() => ({ readPreferences: vi.fn(), writePreferences: vi.fn(), checkUpdate: vi.fn(), tauri: false }));
vi.mock('../lib/desktopBridge', () => ({
  desktopBridge: bridge,
  isTauriDesktop: () => bridge.tauri,
}));
import { TikuSettings, AppSettings, CloseActionSetting } from './AdvancedSettings';
import { THEME_STORAGE_KEY, resetThemeStore } from '../lib/theme';

afterEach(() => {
  cleanup();
  bridge.tauri = false;
  localStorage.clear();
  delete document.documentElement.dataset.theme;
  resetThemeStore();
  vi.useRealTimers();
});

function Harness({ initial, onSettings = () => {} }) {
  const [settings, setSettings] = useState(initial);
  const change = (next) => { setSettings(next); onSettings(next); };
  return (
    <>
      <TikuSettings settings={settings} onChange={change} />
      <AppSettings settings={settings} onChange={change} />
    </>
  );
}

it('checks question-bank certificates unless the user turns it off', () => {
  const changed = vi.fn();
  render(<Harness initial={{ tiku_config: { config: '[]', submit: 'true' } }} onSettings={changed} />);
  fireEvent.click(screen.getByRole('button', { name: '展开答题设置' }));
  const box = screen.getByLabelText('校验题库 HTTPS 证书');
  expect(box.checked).toBe(true);
  expect(screen.queryByRole('alert')).toBeNull();

  fireEvent.click(box);
  expect(box.checked).toBe(false);
  expect(changed).toHaveBeenLastCalledWith({ tiku_config: { config: '[]', submit: 'true', verify_ssl: false } });
  expect(screen.getByRole('alert').textContent).toContain('已关闭证书校验');

  fireEvent.click(box);
  expect(changed.mock.calls.at(-1)[0].tiku_config.verify_ssl).toBe(true);
  expect(screen.queryByRole('alert')).toBeNull();
});

it('keeps an old saved opt-out when another bank field changes after confirming auto-submit', () => {
  vi.useFakeTimers();
  const changed = vi.fn();
  render(<Harness initial={{ tiku_config: { verify_ssl: false } }} onSettings={changed} />);
  fireEvent.change(screen.getByLabelText('自动提交答题'), { target: { value: 'auto' } });

  // Confirmation dialog blocks immediate change until 3s countdown finishes.
  expect(screen.getByRole('dialog')).toBeTruthy();
  expect(changed).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: '确认开启（3s）' }).disabled).toBe(true);

  act(() => { vi.advanceTimersByTime(3000); });
  fireEvent.click(screen.getByRole('button', { name: '确认开启' }));
  expect(changed.mock.calls.at(-1)[0].tiku_config).toEqual({ verify_ssl: false, submit: 'auto' });
});

it('supports 3-way submit mode (save/review/auto), legacy true/false compatibility, and failed-quiz retry settings', () => {
  const changed = vi.fn();
  render(<Harness initial={{ tiku_config: { config: '[]', submit: 'true' } }} onSettings={changed} />);
  // Legacy 'true' maps to 'auto' and summarizes as 自动提交
  expect(screen.getByText('自动提交')).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: '展开答题设置' }));
  const submitSelect = screen.getByLabelText('自动提交答题');
  expect(submitSelect.value).toBe('auto');

  // Switch to human review mode
  fireEvent.change(submitSelect, { target: { value: 'review' } });
  expect(changed.mock.calls.at(-1)[0].tiku_config.submit).toBe('review');
  expect(screen.getByText('人工核验')).toBeTruthy();
  expect(screen.getByText(/核验抽屉/)).toBeTruthy();

  // Switch to save-only mode
  fireEvent.change(submitSelect, { target: { value: 'save' } });
  expect(changed.mock.calls.at(-1)[0].tiku_config.submit).toBe('save');
  expect(screen.getByText('仅保存答案')).toBeTruthy();

  // Auto-retry on failed quiz is OFF by default
  const retryCheckbox = screen.getByLabelText('测验未及格自动重做');
  expect(retryCheckbox.checked).toBe(false);
  expect(screen.queryByLabelText('最大重做次数')).toBeNull();

  // Enabling auto-retry reveals max retry selector (1-2)
  fireEvent.click(retryCheckbox);
  expect(retryCheckbox.checked).toBe(true);
  expect(changed.mock.calls.at(-1)[0].tiku_config.auto_retry_on_fail).toBe(true);

  const maxRetrySelect = screen.getByLabelText('最大重做次数');
  expect(maxRetrySelect.value).toBe('1');
  fireEvent.change(maxRetrySelect, { target: { value: '2' } });
  expect(changed.mock.calls.at(-1)[0].tiku_config.max_retry_attempts).toBe(2);
});

it('keeps previous submit mode when cancelling auto-submit confirmation', () => {
  vi.useFakeTimers();
  const changed = vi.fn();
  render(<Harness initial={{ tiku_config: { submit: 'false' } }} onSettings={changed} />);
  const select = screen.getByLabelText('自动提交答题');
  fireEvent.change(select, { target: { value: 'auto' } });

  expect(screen.getByRole('dialog')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '保持原设置' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(select.value).toBe('save');
  expect(changed).not.toHaveBeenCalled();
});

it('shows the close-window setting only on the desktop', () => {
  bridge.readPreferences.mockReset().mockReturnValue(new Promise(() => {}));
  render(<Harness initial={{}} />);
  expect(screen.queryByLabelText('关闭窗口时')).toBeNull();
  cleanup();
  bridge.tauri = true;
  render(<Harness initial={{}} />);
  expect(screen.getByLabelText('关闭窗口时')).toBeTruthy();
});

it('reads, saves and restores the close action on failure', async () => {
  bridge.readPreferences.mockReset().mockResolvedValue({ closeAction: 'ask' });
  bridge.writePreferences.mockReset().mockResolvedValueOnce({ closeAction: 'tray' })
    .mockRejectedValueOnce('io');
  render(<CloseActionSetting />);
  const select = screen.getByLabelText('关闭窗口时');
  await waitFor(() => expect(select.value).toBe('ask'));
  fireEvent.change(select, { target: { value: 'tray' } });
  await waitFor(() => expect(select.value).toBe('tray'));
  expect(bridge.writePreferences).toHaveBeenLastCalledWith('tray');
  fireEvent.change(select, { target: { value: 'exit' } });
  expect((await screen.findByRole('alert')).textContent).toContain('无法保存');
  expect(select.value).toBe('tray');
});

it('requires 3s confirmation before enabling shutdown-on-complete and disables directly', () => {
  vi.useFakeTimers();
  const changed = vi.fn();
  render(<Harness initial={{ shutdown_on_complete: false }} onSettings={changed} />);
  const toggleButton = screen.getByRole('button', { name: '展开应用设置' });
  expect(toggleButton.textContent).not.toContain('完成后关机');
  fireEvent.click(toggleButton);

  const checkbox = screen.getByLabelText('刷取任务完成后自动关机');
  expect(checkbox.checked).toBe(false);

  // First click opens confirmation; cancelling keeps it disabled.
  fireEvent.click(checkbox);
  expect(screen.getByRole('dialog')).toBeTruthy();
  expect(checkbox.checked).toBe(false);
  expect(screen.getByRole('button', { name: '确认开启（3s）' }).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(checkbox.checked).toBe(false);
  expect(changed).not.toHaveBeenCalled();

  // Confirming after 3s enables auto-shutdown.
  fireEvent.click(checkbox);
  act(() => { vi.advanceTimersByTime(3000); });
  fireEvent.click(screen.getByRole('button', { name: '确认开启' }));
  expect(checkbox.checked).toBe(true);
  expect(changed).toHaveBeenLastCalledWith({ shutdown_on_complete: true });
  expect(screen.getByRole('button', { name: /收起应用设置/ }).textContent).toContain('完成后关机');

  // Unchecking disables immediately without confirmation.
  fireEvent.click(checkbox);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(checkbox.checked).toBe(false);
  expect(changed).toHaveBeenLastCalledWith({ shutdown_on_complete: false });
});

it('renders theme controls in app settings and switches document theme', () => {
  window.matchMedia = vi.fn(() => ({ matches: false }));
  render(<AppSettings settings={{}} onChange={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: '展开应用设置' }));

  fireEvent.click(screen.getByRole('button', { name: '暗色' }));
  expect(document.documentElement.dataset.theme).toBe('dark');
  expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');

  fireEvent.click(screen.getByRole('button', { name: '浅色' }));
  expect(document.documentElement.dataset.theme).toBe('light');
  expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('light');
});

it('renders the AI question bank entry inside app settings when handler is provided', () => {
  const openAI = vi.fn();
  render(<AppSettings settings={{}} onChange={vi.fn()} onOpenAI={openAI} />);
  fireEvent.click(screen.getByRole('button', { name: '展开应用设置' }));
  fireEvent.click(screen.getByRole('button', { name: 'AI 题库与工作台' }));
  expect(openAI).toHaveBeenCalledExactlyOnceWith('dashboard');
});

it('displays current version and supports manual update checks in desktop settings', async () => {
  bridge.readPreferences.mockReset().mockResolvedValue({
    closeAction: 'ask',
    appVersion: '1.4.0',
    installMode: 'portable',
  });
  bridge.checkUpdate
    .mockReset()
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ version: '1.5.0' })
    .mockRejectedValueOnce(new Error('网络不可达'));

  render(<CloseActionSetting />);
  expect(await screen.findByText('v1.4.0')).toBeTruthy();
  expect(screen.getByText('便携版')).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: '检查更新' }));
  expect((await screen.findByRole('status')).textContent).toContain('已是最新版本');

  fireEvent.click(screen.getByRole('button', { name: '检查更新' }));
  expect((await screen.findByRole('status')).textContent).toContain('发现新版本 v1.5.0');

  fireEvent.click(screen.getByRole('button', { name: '检查更新' }));
  expect((await screen.findByRole('alert')).textContent).toContain('网络不可达');
});
