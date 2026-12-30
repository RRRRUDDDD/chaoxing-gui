import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import api from '../../api/axios';
import {
  formatEncryptionBackend,
  getEncryptionStatus,
  setEncryptionEnabled,
} from '../../api/securityApi';
import { useSessionStore } from '../../stores';
import { renderWithProviders } from '../../test/renderWithProviders';
import { PreferencesSection } from './PreferencesSection';
import type { ChaoxingSettingsDraft } from './settingsHelpers';
import type { ChaoxingUpdater } from './useSettingsDraft';

vi.mock('../../api/axios', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
  },
}));

vi.mock('../../lib/desktopBridge', () => ({
  isTauriDesktop: vi.fn(() => false),
  getSessionBridge: vi.fn(() => null),
  desktopBridge: {
    pickDownloadDir: vi.fn(),
  },
}));

const makeChaoxingDraft = (): ChaoxingSettingsDraft => ({
  notification_config: { provider: 'Windows' },
  shutdown_on_complete: false,
});

function renderPreferences({
  draft = makeChaoxingDraft(),
  onUpdateChaoxing = vi.fn<(updater: ChaoxingUpdater) => void>(),
}: {
  draft?: ChaoxingSettingsDraft;
  onUpdateChaoxing?: (updater: ChaoxingUpdater) => void;
} = {}) {
  return renderWithProviders(
    <PreferencesSection chaoxingDraft={draft} onUpdateChaoxing={onUpdateChaoxing} />,
    { route: '/settings/preferences' },
  );
}

describe('securityApi & PreferencesSection (Local Credential Encryption)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useSessionStore.setState({
      userInfo: { username: '13800138000', display_name: '测试同学', password: '', use_cookies: true },
      isAuthenticated: true,
      isLoggingOut: false,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('calls GET/POST /security/encryption via securityApi helpers and maps backend labels', async () => {
    expect(formatEncryptionBackend('dpapi')).toBe('Windows DPAPI');
    expect(formatEncryptionBackend('keyring')).toBe('系统密钥链');
    expect(formatEncryptionBackend('keyfile')).toBe('本机密钥文件');
    expect(formatEncryptionBackend('custom-kms')).toBe('custom-kms');
    expect(formatEncryptionBackend('')).toBe('');

    vi.mocked(api.get).mockResolvedValueOnce({
      data: {
        status: true,
        data: {
          enabled: false,
          backend: 'dpapi',
          available: true,
          encrypted_cookies: 0,
          plaintext_cookies: 2,
        },
      },
    });
    const status = await getEncryptionStatus();
    expect(api.get).toHaveBeenCalledWith('/security/encryption');
    expect(status).toEqual({
      enabled: false,
      backend: 'dpapi',
      available: true,
      encrypted_cookies: 0,
      plaintext_cookies: 2,
    });

    vi.mocked(api.post).mockResolvedValueOnce({
      data: {
        status: true,
        data: {
          enabled: true,
          backend: 'dpapi',
          available: true,
          migrated_config_fields: 4,
          migrated_cookie_files: 2,
        },
      },
    });
    const updated = await setEncryptionEnabled(true);
    expect(api.post).toHaveBeenCalledWith('/security/encryption', { enabled: true });
    expect(updated).toEqual({
      enabled: true,
      backend: 'dpapi',
      available: true,
      migrated_config_fields: 4,
      migrated_cookie_files: 2,
    });

    vi.mocked(api.post).mockRejectedValueOnce({
      response: { data: { status: false, msg: 'DPAPI 加密调用失败' } },
    });
    await expect(setEncryptionEnabled(true)).rejects.toThrow('DPAPI 加密调用失败');
  });

  it('loads encryption status on mount and renders backend badges & migration explanation', async () => {
    vi.mocked(api.get).mockResolvedValueOnce({
      data: {
        status: true,
        data: {
          enabled: false,
          backend: 'dpapi',
          available: true,
          encrypted_cookies: 0,
          plaintext_cookies: 3,
        },
      },
    });

    const { unmount } = renderPreferences();

    const card = screen.getByTestId('credential-encryption-card');
    expect(api.get).toHaveBeenCalledWith('/security/encryption');

    await waitFor(() => {
      expect(within(card).getByTestId('encryption-backend-badge').textContent).toBe('Windows DPAPI');
    });
    expect(within(card).getByTestId('encryption-status-badge').textContent).toBe('未启用');
    expect(within(card).getByTestId('encryption-migration-info').textContent).toContain('config.ini');
    expect(within(card).getByTestId('encryption-migration-info').textContent).toContain('.cookies/*.json');
    expect(within(card).getByTestId('encryption-migration-info').textContent).toContain('enc:v1:');
    expect(within(card).getByTestId('encryption-status-summary').textContent).toContain('已加密 Cookie：0 个');
    expect(within(card).getByTestId('encryption-status-summary').textContent).toContain('明文 Cookie：3 个');

    const toggle = within(card).getByRole('switch', { name: '启用本地凭据加密' }) as HTMLButtonElement;
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(toggle.disabled).toBe(false);
    unmount();

    // Verify keyring and keyfile backend badge labels too
    vi.mocked(api.get).mockResolvedValueOnce({
      data: {
        status: true,
        data: {
          enabled: true,
          backend: 'keyring',
          available: true,
          encrypted_cookies: 2,
          plaintext_cookies: 0,
        },
      },
    });
    const { unmount: unmount2 } = renderPreferences();
    await waitFor(() => {
      expect(screen.getByTestId('encryption-backend-badge').textContent).toBe('系统密钥链');
    });
    expect(screen.getByTestId('encryption-status-badge').textContent).toBe('已启用');
    unmount2();

    vi.mocked(api.get).mockResolvedValueOnce({
      data: {
        status: true,
        data: {
          enabled: false,
          backend: 'keyfile',
          available: true,
          encrypted_cookies: 0,
          plaintext_cookies: 1,
        },
      },
    });
    renderPreferences();
    await waitFor(() => {
      expect(screen.getByTestId('encryption-backend-badge').textContent).toBe('本机密钥文件');
    });
  });

  it('toggling ON calls POST {enabled: true} directly with loading state and shows migration toast', async () => {
    const toastSuccessSpy = vi.spyOn(toast, 'success').mockImplementation(() => '');
    const onUpdateChaoxing = vi.fn();

    vi.mocked(api.get).mockResolvedValueOnce({
      data: {
        status: true,
        data: {
          enabled: false,
          backend: 'dpapi',
          available: true,
          encrypted_cookies: 0,
          plaintext_cookies: 2,
        },
      },
    });

    let resolvePost!: (value: unknown) => void;
    vi.mocked(api.post).mockImplementationOnce(() => new Promise((resolve) => {
      resolvePost = resolve;
    }));

    renderPreferences({ onUpdateChaoxing });

    const card = screen.getByTestId('credential-encryption-card');
    const toggle = within(card).getByRole('switch', { name: '启用本地凭据加密' }) as HTMLButtonElement;
    await waitFor(() => expect(toggle.disabled).toBe(false));

    fireEvent.click(toggle);

    // Must not open a confirm dialog when turning ON; switch should be disabled while migrating
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledWith('/security/encryption', { enabled: true });
    expect(toggle.disabled).toBe(true);
    expect(card.textContent).toContain('正在加密迁移');

    resolvePost({
      data: {
        status: true,
        data: {
          enabled: true,
          backend: 'dpapi',
          available: true,
          migrated_config_fields: 5,
          migrated_cookie_files: 2,
        },
      },
    });

    await waitFor(() => {
      expect(toggle.getAttribute('aria-checked')).toBe('true');
      expect(toggle.disabled).toBe(false);
    });
    expect(within(card).getByTestId('encryption-status-badge').textContent).toBe('已启用');
    expect(within(card).getByTestId('encryption-status-summary').textContent).toContain('已加密 Cookie：2 个');
    expect(within(card).getByTestId('encryption-status-summary').textContent).toContain('明文 Cookie：0 个');
    expect(toastSuccessSpy).toHaveBeenCalledWith(
      expect.stringContaining('迁移 5 项配置字段、2 个 Cookie 文件'),
    );
    expect(onUpdateChaoxing).not.toHaveBeenCalled();
  });

  it('toggling OFF opens secondary ConfirmDialog; cancel skips POST & keeps ON, confirm calls POST {enabled: false}', async () => {
    const toastSuccessSpy = vi.spyOn(toast, 'success').mockImplementation(() => '');

    vi.mocked(api.get).mockResolvedValueOnce({
      data: {
        status: true,
        data: {
          enabled: true,
          backend: 'dpapi',
          available: true,
          encrypted_cookies: 2,
          plaintext_cookies: 0,
        },
      },
    });

    vi.mocked(api.post).mockResolvedValueOnce({
      data: {
        status: true,
        data: {
          enabled: false,
          backend: 'dpapi',
          available: true,
          restored_config_fields: 5,
          restored_cookie_files: 2,
        },
      },
    });

    renderPreferences();

    const card = screen.getByTestId('credential-encryption-card');
    const toggle = within(card).getByRole('switch', { name: '启用本地凭据加密' }) as HTMLButtonElement;
    await waitFor(() => {
      expect(toggle.getAttribute('aria-checked')).toBe('true');
      expect(toggle.disabled).toBe(false);
    });

    // 1. Click toggle OFF -> must open confirmation dialog without calling POST
    fireEvent.click(toggle);
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('确认关闭本地凭据加密');
    expect(dialog.textContent).toContain('解密');
    expect(dialog.textContent).toContain('明文');
    expect(api.post).not.toHaveBeenCalled();
    expect(toggle.getAttribute('aria-checked')).toBe('true');

    // 2. Cancel dialog -> no POST request, toggle remains ON
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(api.post).not.toHaveBeenCalled();
    expect(toggle.getAttribute('aria-checked')).toBe('true');

    // 3. Click toggle OFF again and confirm -> calls POST {enabled: false}, flips toggle OFF, shows toast
    fireEvent.click(toggle);
    const dialog2 = await screen.findByRole('dialog');
    fireEvent.click(within(dialog2).getByRole('button', { name: '确认关闭并解密' }));

    await waitFor(() => {
      expect(api.post).toHaveBeenCalledTimes(1);
      expect(api.post).toHaveBeenCalledWith('/security/encryption', { enabled: false });
      expect(toggle.getAttribute('aria-checked')).toBe('false');
    });
    expect(within(card).getByTestId('encryption-status-badge').textContent).toBe('未启用');
    expect(within(card).getByTestId('encryption-status-summary').textContent).toContain('已加密 Cookie：0 个');
    expect(within(card).getByTestId('encryption-status-summary').textContent).toContain('明文 Cookie：2 个');
    expect(toastSuccessSpy).toHaveBeenCalledWith(
      expect.stringContaining('还原 5 项配置字段、2 个 Cookie 文件'),
    );
  });

  it('shows error toast and preserves toggle state when enable or disable POST fails', async () => {
    const toastErrorSpy = vi.spyOn(toast, 'error').mockImplementation(() => '');

    // Scenario A: turning ON fails -> remains OFF
    vi.mocked(api.get).mockResolvedValueOnce({
      data: {
        status: true,
        data: {
          enabled: false,
          backend: 'dpapi',
          available: true,
          encrypted_cookies: 0,
          plaintext_cookies: 1,
        },
      },
    });
    vi.mocked(api.post).mockRejectedValueOnce({
      response: { data: { status: false, msg: '写入加密配置失败：权限不足' } },
    });

    const { unmount } = renderPreferences();
    const card = screen.getByTestId('credential-encryption-card');
    const toggle = within(card).getByRole('switch', { name: '启用本地凭据加密' }) as HTMLButtonElement;
    await waitFor(() => expect(toggle.disabled).toBe(false));

    fireEvent.click(toggle);

    await waitFor(() => {
      expect(toastErrorSpy).toHaveBeenCalledWith('写入加密配置失败：权限不足');
    });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(within(card).getByTestId('encryption-error').textContent).toContain('写入加密配置失败：权限不足');
    unmount();

    // Scenario B: turning OFF fails after confirm -> remains ON
    vi.mocked(api.get).mockResolvedValueOnce({
      data: {
        status: true,
        data: {
          enabled: true,
          backend: 'keyfile',
          available: true,
          encrypted_cookies: 1,
          plaintext_cookies: 0,
        },
      },
    });
    vi.mocked(api.post).mockRejectedValueOnce(new Error('解密 Cookie 文件损坏'));

    renderPreferences();
    const card2 = screen.getByTestId('credential-encryption-card');
    const toggle2 = within(card2).getByRole('switch', { name: '启用本地凭据加密' });
    await waitFor(() => expect(toggle2.getAttribute('aria-checked')).toBe('true'));

    fireEvent.click(toggle2);
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '确认关闭并解密' }));

    await waitFor(() => {
      expect(toastErrorSpy).toHaveBeenCalledWith('解密 Cookie 文件损坏');
    });
    expect(toggle2.getAttribute('aria-checked')).toBe('true');
    expect(within(card2).getByTestId('encryption-error').textContent).toContain('解密 Cookie 文件损坏');
  });

  it('handles unavailable backend and initial GET failure with retry gracefully', async () => {
    // 1. Unavailable backend disables toggle and displays warning note
    vi.mocked(api.get).mockResolvedValueOnce({
      data: {
        status: true,
        data: {
          enabled: false,
          backend: '',
          available: false,
          encrypted_cookies: 0,
          plaintext_cookies: 1,
        },
      },
    });

    const { unmount } = renderPreferences();
    const card = screen.getByTestId('credential-encryption-card');
    await waitFor(() => {
      expect(within(card).getByTestId('encryption-status-badge').textContent).toBe('不可用');
    });
    expect(within(card).getByTestId('encryption-unavailable-note')).toBeTruthy();
    const toggle = within(card).getByRole('switch', { name: '启用本地凭据加密' }) as HTMLButtonElement;
    expect(toggle.disabled).toBe(true);
    fireEvent.click(toggle);
    expect(api.post).not.toHaveBeenCalled();
    unmount();

    // 2. Initial GET failure shows alert and allows retry recovery
    vi.mocked(api.get)
      .mockRejectedValueOnce(new Error('无法连接加密状态接口'))
      .mockResolvedValueOnce({
        data: {
          status: true,
          data: {
            enabled: false,
            backend: 'keyfile',
            available: true,
            encrypted_cookies: 0,
            plaintext_cookies: 2,
          },
        },
      });

    renderPreferences();
    const card2 = screen.getByTestId('credential-encryption-card');
    const errBox = await within(card2).findByTestId('encryption-error');
    expect(errBox.textContent).toContain('无法连接加密状态接口');

    fireEvent.click(within(errBox).getByRole('button', { name: '重试' }));

    await waitFor(() => {
      expect(within(card2).queryByTestId('encryption-error')).toBeNull();
      expect(within(card2).getByTestId('encryption-backend-badge').textContent).toBe('本机密钥文件');
    });
    expect((within(card2).getByRole('switch', { name: '启用本地凭据加密' }) as HTMLButtonElement).disabled).toBe(false);
  });
});
