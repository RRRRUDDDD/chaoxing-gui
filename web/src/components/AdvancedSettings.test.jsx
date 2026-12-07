import { useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
const bridge = vi.hoisted(() => ({ readPreferences: vi.fn(), writePreferences: vi.fn(), checkUpdate: vi.fn(), tauri: false }));
vi.mock('../lib/desktopBridge', () => ({
  desktopBridge: bridge,
  isTauriDesktop: () => bridge.tauri,
}));
import { TikuSettings, AppSettings, CloseActionSetting } from './AdvancedSettings';

afterEach(() => { cleanup(); bridge.tauri = false; });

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

it('keeps an old saved opt-out when another bank field changes', () => {
  const changed = vi.fn();
  render(<Harness initial={{ tiku_config: { verify_ssl: false } }} onSettings={changed} />);
  fireEvent.change(screen.getByLabelText('自动提交答题'), { target: { value: 'true' } });
  expect(changed.mock.calls.at(-1)[0].tiku_config).toEqual({ verify_ssl: false, submit: 'true' });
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

it('toggles shutdown-on-complete inside app settings and displays summary badge when enabled', () => {
  const changed = vi.fn();
  render(<Harness initial={{ shutdown_on_complete: false }} onSettings={changed} />);
  const toggleButton = screen.getByRole('button', { name: '展开应用设置' });
  expect(toggleButton.textContent).not.toContain('完成后关机');
  fireEvent.click(toggleButton);

  const checkbox = screen.getByLabelText('刷取任务完成后自动关机');
  expect(checkbox.checked).toBe(false);

  fireEvent.click(checkbox);
  expect(checkbox.checked).toBe(true);
  expect(changed).toHaveBeenLastCalledWith({ shutdown_on_complete: true });
  expect(screen.getByRole('button', { name: /收起应用设置/ }).textContent).toContain('完成后关机');

  fireEvent.click(checkbox);
  expect(checkbox.checked).toBe(false);
  expect(changed).toHaveBeenLastCalledWith({ shutdown_on_complete: false });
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
