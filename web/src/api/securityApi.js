import api from './axios';

export const ENCRYPTION_BACKEND_LABELS = Object.freeze({
  dpapi: 'Windows DPAPI',
  keyring: '系统密钥链',
  keychain: '系统密钥链',
  secretstorage: '系统密钥链',
  keyfile: '本机密钥文件',
});

/**
 * Format a backend identifier returned by `/api/security/encryption`
 * into a concise localized label for UI badges.
 */
export function formatEncryptionBackend(backend) {
  const key = typeof backend === 'string' ? backend.trim().toLowerCase() : '';
  if (!key || key === 'none') return '';
  return ENCRYPTION_BACKEND_LABELS[key] || backend.trim();
}

function extractApiError(error, fallback) {
  const serverMsg = error?.response?.data?.msg;
  if (typeof serverMsg === 'string' && serverMsg.trim()) return serverMsg.trim();
  if (typeof error?.message === 'string' && error.message.trim()) return error.message.trim();
  return fallback;
}

function toOptionalFiniteNumber(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const num = Number(value);
  return Number.isFinite(num) ? num : undefined;
}

function normalizeEncryptionPayload(raw, { defaultCookieCounts = false } = {}) {
  const data = raw && typeof raw === 'object' ? raw : {};
  const result = {
    enabled: Boolean(data.enabled),
    backend: typeof data.backend === 'string' ? data.backend.trim() : '',
    available: Boolean(data.available),
  };

  const encryptedCookies = toOptionalFiniteNumber(data.encrypted_cookies);
  if (encryptedCookies !== undefined) {
    result.encrypted_cookies = encryptedCookies;
  } else if (defaultCookieCounts) {
    result.encrypted_cookies = 0;
  }

  const plaintextCookies = toOptionalFiniteNumber(data.plaintext_cookies);
  if (plaintextCookies !== undefined) {
    result.plaintext_cookies = plaintextCookies;
  } else if (defaultCookieCounts) {
    result.plaintext_cookies = 0;
  }

  const migratedConfig = toOptionalFiniteNumber(data.migrated_config_fields);
  if (migratedConfig !== undefined) result.migrated_config_fields = migratedConfig;

  const migratedCookies = toOptionalFiniteNumber(data.migrated_cookie_files);
  if (migratedCookies !== undefined) result.migrated_cookie_files = migratedCookies;

  const restoredConfig = toOptionalFiniteNumber(data.restored_config_fields);
  if (restoredConfig !== undefined) result.restored_config_fields = restoredConfig;

  const restoredCookies = toOptionalFiniteNumber(data.restored_cookie_files);
  if (restoredCookies !== undefined) result.restored_cookie_files = restoredCookies;

  return result;
}

/**
 * Fetch current local credential encryption status from `GET /api/security/encryption`.
 */
export async function getEncryptionStatus({ signal } = {}) {
  try {
    const response = signal
      ? await api.get('/security/encryption', { signal })
      : await api.get('/security/encryption');
    const body = response?.data;
    if (!body || body.status !== true || !body.data || typeof body.data !== 'object') {
      throw new Error(body?.msg || '获取本地凭据加密状态失败');
    }
    return normalizeEncryptionPayload(body.data, { defaultCookieCounts: true });
  } catch (error) {
    throw new Error(extractApiError(error, '获取本地凭据加密状态失败'), { cause: error });
  }
}

/**
 * Enable or disable local credential encryption via `POST /api/security/encryption`.
 */
export async function setEncryptionEnabled(enabled, { signal } = {}) {
  const payload = { enabled: Boolean(enabled) };
  const fallback = payload.enabled ? '启用本地凭据加密失败' : '关闭本地凭据加密失败';

  try {
    const response = signal
      ? await api.post('/security/encryption', payload, { signal })
      : await api.post('/security/encryption', payload);
    const body = response?.data;
    if (!body || body.status !== true || !body.data || typeof body.data !== 'object') {
      throw new Error(body?.msg || fallback);
    }
    return normalizeEncryptionPayload(body.data, { defaultCookieCounts: false });
  } catch (error) {
    throw new Error(extractApiError(error, fallback), { cause: error });
  }
}

export const securityApi = Object.freeze({
  getEncryptionStatus,
  setEncryptionEnabled,
});

export default securityApi;
