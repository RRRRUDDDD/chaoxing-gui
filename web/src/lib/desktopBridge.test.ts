import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const core = vi.hoisted(() => ({ isTauri: vi.fn(), invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => core);
const events = vi.hoisted(() => ({ listen: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => events);
import { desktopBridge, getSessionBridge, isTauriDesktop, type TauriApiRequestWire, type UpdateProgressPayload } from './desktopBridge';

const empty = () => ({ version: 1 as const, login: null, activeTask: null });

beforeEach(() => { core.isTauri.mockReset().mockReturnValue(false); core.invoke.mockReset().mockResolvedValue(empty()); });
afterEach(() => { vi.restoreAllMocks(); });

describe('desktop bridge', () => {
  it('uses the official runtime detection and only exposes the Tauri session bridge', () => {
    expect(isTauriDesktop()).toBe(false);
    expect(getSessionBridge()).toBeNull();
    core.isTauri.mockReturnValue(true);
    expect(getSessionBridge()).toBe(desktopBridge);
    expect(core.isTauri).toHaveBeenCalled();
  });

  it('invokes only the named commands with their exact argument envelopes', async () => {
    const request: TauriApiRequestWire = { operation: 'taskLogs', payload: null, requestId: 42, taskId: 'task', after: 8 };
    const task = { username: 'alice', taskId: 'task' };
    await desktopBridge.apiRequest(request);
    await desktopBridge.apiCancel(42);
    await desktopBridge.backendStatus();
    await desktopBridge.openRepository();
    await desktopBridge.openOcsDocs();
    await desktopBridge.read();
    await desktopBridge.rememberLogin('alice');
    await desktopBridge.rememberTask(task);
    await desktopBridge.rememberTask(null);
    expect(await desktopBridge.clear()).toEqual(empty());
    expect(core.invoke.mock.calls).toEqual([
      ['api_request', { request }], ['api_cancel', { requestId: 42 }], ['backend_status'], ['open_repository'], ['open_ocs_docs'],
      ['session_read'], ['session_remember_login', { username: 'alice' }],
      ['session_remember_task', { task }], ['session_remember_task', { task: null }], ['session_clear'],
    ]);
    // check_update and install_update are tested in the close/preference test below.
  });

  it('propagates initialization and command errors instead of selecting browser persistence', async () => {
    core.isTauri.mockImplementation(() => { throw new Error('initialization failed'); });
    expect(() => getSessionBridge()).toThrow('initialization failed');
    core.invoke.mockRejectedValue(new Error('disk failure'));
    await expect(desktopBridge.read()).rejects.toThrow('disk failure');
  });

  it.each([false, true])('selects the API transport using official detection (Tauri: %s)', async (tauri) => {
    core.isTauri.mockReturnValue(tauri);
    core.invoke.mockResolvedValue({ status: 200, body: { status: true } });
    vi.resetModules();
    const { default: api } = await import('../api/axios');
    expect(api.defaults.timeout).toBe(30000);
    if (tauri) {
      expect((await api.get('/config')).data).toEqual({ status: true });
      expect(core.invoke).toHaveBeenCalledWith('api_request', {
        request: { operation: 'configRead', payload: null, requestId: expect.any(Number) },
      });
    } else {
      expect(api.defaults.baseURL).toBe('/api');
      expect(api.defaults.adapter).toEqual(expect.arrayContaining(['xhr', 'http']));
      expect(core.invoke).not.toHaveBeenCalled();
    }
  });

  it('sends close and preference commands with exact envelopes', async () => {
    const stop = vi.fn();
    events.listen.mockReset().mockResolvedValue(stop);
    const seen: number[] = [];
    expect(await desktopBridge.onCloseRequested((id) => seen.push(id))).toBe(stop);
    expect(events.listen.mock.calls[0][0]).toBe('close-requested');
    events.listen.mock.calls[0][1]({ payload: 5 });
    expect(seen).toEqual([5]);
    await desktopBridge.closePromptShown(5);
    await desktopBridge.closeChoice('tray', true);
    await desktopBridge.readPreferences();
    await desktopBridge.writePreferences('exit');
    await desktopBridge.checkUpdate();
    await desktopBridge.checkUpdate({ force: true });
    await desktopBridge.installUpdate('https://example.test/setup.exe', '1.4.0', 'a'.repeat(64));
    await desktopBridge.cancelUpdateDownload();
    await desktopBridge.openReleasePage();
    const progressSeen: UpdateProgressPayload[] = [];
    expect(await desktopBridge.onUpdateDownloadProgress((payload) => progressSeen.push(payload))).toBe(stop);
    expect(events.listen.mock.calls[1][0]).toBe('update-download-progress');
    events.listen.mock.calls[1][1]({ payload: { downloaded: 100, total: 200, percent: 50, phase: 'downloading' } });
    expect(progressSeen).toEqual([{ downloaded: 100, total: 200, percent: 50, phase: 'downloading' }]);
    expect(core.invoke.mock.calls).toEqual([
      ['close_prompt_shown', { promptId: 5 }], ['close_choice', { action: 'tray', remember: true }],
      ['preferences_read'], ['preferences_write', { closeAction: 'exit' }],
      ['check_update'],
      ['check_update', { force: true }],
      ['install_update', { downloadUrl: 'https://example.test/setup.exe', version: '1.4.0', sha256: 'a'.repeat(64) }],
      ['cancel_update_download'], ['open_release_page'],
    ]);
  });
});
