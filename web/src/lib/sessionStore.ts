import {
  desktopBridge,
  getSessionBridge,
  type SavedActiveTask,
  type SavedSession,
  type SessionBridge,
} from './desktopBridge';

export type { SavedActiveTask, SavedLogin, SavedSession, SessionBridge } from './desktopBridge';

export const SAVED_LOGIN_KEY = 'chaoxing_saved_login';
export const SESSION_KEY = 'chaoxing_session_v1';

export type SessionStorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export interface CreateSessionStoreOptions {
  getBridge?: () => Partial<SessionBridge> | null;
  getStorage?: () => SessionStorageLike | null;
}

export interface SessionStore {
  read: () => Promise<SavedSession>;
  rememberLogin: (value: string) => Promise<SavedSession>;
  rememberTask: (task: SavedActiveTask | null) => Promise<SavedSession>;
  clear: () => Promise<SavedSession>;
}

const emptySession = (): SavedSession => ({ version: 1, login: null, activeTask: null });

const usernameValue = (value: unknown): string | null => (
  // eslint-disable-next-line no-control-regex -- 有意拒绝包含控制字符的输入
  typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 128 && !/[\u0000-\u001f\u007f]/.test(value)
    ? value.trim()
    : null
);

export const validTaskId = (value: unknown): value is string => (
  typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value)
);

const exactKeys = (value: unknown, keys: readonly string[]): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === keys.length
  && keys.every((key) => Object.hasOwn(value, key))
);

const validTask = (value: unknown): value is SavedActiveTask => (
  exactKeys(value, ['username', 'taskId'])
  && usernameValue(value.username) !== null
  && usernameValue(value.username) === value.username
  && validTaskId(value.taskId)
);

function desktopSession(value: unknown): SavedSession {
  if (
    !exactKeys(value, ['version', 'login', 'activeTask'])
    || value.version !== 1
    || !(
      value.login === null
      || (
        exactKeys(value.login, ['username', 'use_cookies'])
        && usernameValue(value.login.username) !== null
        && usernameValue(value.login.username) === value.login.username
        && value.login.use_cookies === true
      )
    )
    || !(
      value.activeTask === null
      || (
        validTask(value.activeTask)
        && value.login !== null
        && value.activeTask.username === (value.login as Record<string, unknown>).username
      )
    )
  ) {
    throw new Error('保存的账号格式错误');
  }
  return sanitizeSession(value);
}

function sanitizeSession(value: unknown): SavedSession {
  const session = emptySession();
  const obj = value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
  const loginObj = obj?.login && typeof obj.login === 'object' ? (obj.login as Record<string, unknown>) : null;
  const taskObj = obj?.activeTask && typeof obj.activeTask === 'object' ? (obj.activeTask as Record<string, unknown>) : null;

  const username = usernameValue(loginObj?.username);
  if (username) session.login = { username, use_cookies: true };
  if (username && taskObj?.username === username && validTaskId(taskObj.taskId)) {
    session.activeTask = { username, taskId: taskObj.taskId };
  }
  return session;
}

function parseStored(raw: string | null): Record<string, unknown> | null {
  try {
    if (!raw || raw.length > 16384) return null;
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function createSessionStore({
  getBridge = getSessionBridge,
  getStorage = () => window.localStorage,
}: CreateSessionStoreOptions = {}): SessionStore {
  let queue: Promise<unknown> = Promise.resolve();
  const serialize = <T>(operation: () => Promise<T>): Promise<T> => {
    const next = queue.then(operation);
    queue = next.catch(() => {});
    return next;
  };
  const storage = (): SessionStorageLike | null => {
    try {
      return getStorage();
    } catch {
      return null;
    }
  };

  const read = async (): Promise<SavedSession> => {
    const bridge = getBridge();
    let session: SavedSession | null = bridge
      ? desktopSession(await (bridge as SessionBridge).read())
      : null;
    // Tauri imports legacy data in the host before readiness. Its random page
    // origin must never become a second persistence source or an IO fallback.
    if (bridge === desktopBridge) return session as SavedSession;
    const local = storage();
    let legacy: string | null = null;
    let browserState: SavedSession | null = null;
    if (local) {
      // Remove legacy plaintext credentials before migration; only the account is used.
      const old = local.getItem(SAVED_LOGIN_KEY);
      local.removeItem(SAVED_LOGIN_KEY);
      legacy = usernameValue(parseStored(old)?.username);
      browserState = sanitizeSession(parseStored(local.getItem(SESSION_KEY)));
    }
    session ||= browserState || emptySession();
    const migratedUsername = browserState?.login?.username || legacy;
    if (!session.login && migratedUsername) {
      session.login = { username: migratedUsername, use_cookies: true };
      if (bridge) {
        session = desktopSession(await (bridge as SessionBridge).rememberLogin(migratedUsername));
      } else if (local) {
        local.setItem(SESSION_KEY, JSON.stringify(session));
      }
    }
    if (bridge && local) local.removeItem(SESSION_KEY);
    return session;
  };

  return {
    read: () => serialize(read),
    rememberLogin: (value: string) => serialize(async () => {
      const username = usernameValue(value);
      if (!username) throw new Error('账号格式错误');
      const bridge = getBridge();
      if (bridge) return desktopSession(await (bridge as SessionBridge).rememberLogin(username));
      const previous = await read();
      const session: SavedSession = {
        ...emptySession(),
        login: { username, use_cookies: true },
        activeTask: previous.login?.username === username ? previous.activeTask : null,
      };
      storage()?.setItem(SESSION_KEY, JSON.stringify(session));
      return session;
    }),
    rememberTask: (task: SavedActiveTask | null) => serialize(async () => {
      const bridge = getBridge();
      if (task !== null && !validTask(task)) throw new Error('任务信息格式错误');
      if (bridge) return desktopSession(await (bridge as SessionBridge).rememberTask(task));
      const session = await read();
      if (task && session.login?.username !== task.username) throw new Error('任务账号不匹配');
      session.activeTask = task ? { username: task.username, taskId: task.taskId } : null;
      storage()?.setItem(SESSION_KEY, JSON.stringify(session));
      return session;
    }),
    clear: () => serialize(async () => {
      const bridge = getBridge();
      const session = bridge
        ? desktopSession(await (bridge as SessionBridge).clear())
        : emptySession();
      if (bridge === desktopBridge) return session;
      const local = storage();
      local?.removeItem(SAVED_LOGIN_KEY);
      local?.removeItem(SESSION_KEY);
      return session;
    }),
  };
}

export const sessionStore: SessionStore = createSessionStore();
