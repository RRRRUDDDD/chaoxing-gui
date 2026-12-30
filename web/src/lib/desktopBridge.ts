import { invoke, isTauri } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';

export type TauriApiOperation =
  | 'login'
  | 'loginQrCreate'
  | 'loginQrStatus'
  | 'loginQrCancel'
  | 'courses'
  | 'courseStatistics'
  | 'configRead'
  | 'configWrite'
  | 'start'
  | 'homeworkList'
  | 'homeworkRun'
  | 'securityEncryptionRead'
  | 'securityEncryptionWrite'
  | 'diagnosticsReport'
  | 'capabilities'
  | 'aiRpc'
  | 'aiLocalModelsScan'
  | 'taskResume'
  | 'taskStop'
  | 'taskOpenDownloads'
  | 'taskCancelShutdown'
  | 'taskQuizReview'
  | 'taskFaceVerify'
  | 'taskCaptchaResolve'
  | 'taskDetails'
  | 'taskCaptcha'
  | 'taskStatus'
  | 'taskLogs';

export interface TauriApiRequestWire {
  operation: TauriApiOperation;
  payload: Record<string, unknown> | null;
  requestId: number;
  taskId?: string;
  after?: number;
  includeLogs?: boolean;
  description?: string;
}

export interface TauriApiResponseWire {
  status: number;
  body: unknown;
}

export interface BackendStatus {
  phase: string;
  reason?: string | null;
  detail?: string | null;
  [key: string]: unknown;
}

export interface SavedLogin {
  username: string;
  use_cookies: true;
}

export interface SavedActiveTask {
  username: string;
  taskId: string;
}

export interface SavedSession {
  version: 1;
  login: SavedLogin | null;
  activeTask: SavedActiveTask | null;
}

export type DesktopCloseAction = 'ask' | 'tray' | 'exit' | string;

export interface DesktopPreferences {
  closeAction?: DesktopCloseAction;
  [key: string]: unknown;
}

export interface UpdateCheckOptions {
  force?: boolean;
}

export interface UpdateCheckResult {
  available?: boolean;
  version?: string;
  notes?: string;
  downloadUrl?: string;
  sha256?: string;
  installMode?: string;
  releaseUrl?: string;
  [key: string]: unknown;
}

export interface UpdateProgressPayload {
  downloaded?: number;
  total?: number;
  percent?: number;
  phase?: string;
  [key: string]: unknown;
}

export interface SessionBridge {
  read: () => Promise<SavedSession>;
  rememberLogin: (username: string) => Promise<SavedSession>;
  rememberTask: (task: SavedActiveTask | null) => Promise<SavedSession>;
  clear: () => Promise<SavedSession>;
}

export interface DesktopBridge extends SessionBridge {
  apiRequest: (request: TauriApiRequestWire) => Promise<TauriApiResponseWire>;
  apiCancel: (requestId: number) => Promise<void>;
  backendStatus: () => Promise<BackendStatus>;
  openRepository: () => Promise<void>;
  openOcsDocs: () => Promise<void>;
  pickDownloadDir: (startDir?: string | null) => Promise<string | null>;
  onCloseRequested: (handler: (promptId: number) => void) => Promise<UnlistenFn>;
  closePromptShown: (promptId: number) => Promise<void>;
  closeChoice: (action: DesktopCloseAction, remember: boolean) => Promise<void>;
  readPreferences: () => Promise<DesktopPreferences>;
  writePreferences: (closeAction: DesktopCloseAction) => Promise<DesktopPreferences>;
  checkUpdate: (options?: UpdateCheckOptions) => Promise<UpdateCheckResult>;
  installUpdate: (downloadUrl: string, version: string, sha256?: string) => Promise<void>;
  cancelUpdateDownload: () => Promise<void>;
  openReleasePage: () => Promise<void>;
  onUpdateDownloadProgress: (handler: (payload: UpdateProgressPayload) => void) => Promise<UnlistenFn>;
}

export const isTauriDesktop = (): boolean => isTauri();

// Keep runtime details and command envelopes out of the business components.
export const desktopBridge: Readonly<DesktopBridge> = Object.freeze({
  apiRequest: (request: TauriApiRequestWire) => invoke<TauriApiResponseWire>('api_request', { request }),
  apiCancel: (requestId: number) => invoke<void>('api_cancel', { requestId }),
  backendStatus: () => invoke<BackendStatus>('backend_status'),
  openRepository: () => invoke<void>('open_repository'),
  openOcsDocs: () => invoke<void>('open_ocs_docs'),
  pickDownloadDir: (startDir?: string | null) => invoke<string | null>('pick_download_dir', { startDir: startDir || null }),
  read: () => invoke<SavedSession>('session_read'),
  rememberLogin: (username: string) => invoke<SavedSession>('session_remember_login', { username }),
  rememberTask: (task: SavedActiveTask | null) => invoke<SavedSession>('session_remember_task', { task }),
  clear: () => invoke<SavedSession>('session_clear'),
  // Resolves to an unlisten function.
  onCloseRequested: (handler: (promptId: number) => void) => listen<number>('close-requested', (event) => handler(event.payload)),
  closePromptShown: (promptId: number) => invoke<void>('close_prompt_shown', { promptId }),
  closeChoice: (action: DesktopCloseAction, remember: boolean) => invoke<void>('close_choice', { action, remember }),
  readPreferences: () => invoke<DesktopPreferences>('preferences_read'),
  writePreferences: (closeAction: DesktopCloseAction) => invoke<DesktopPreferences>('preferences_write', { closeAction }),
  checkUpdate: (options?: UpdateCheckOptions) => (options && typeof options.force === 'boolean'
    ? invoke<UpdateCheckResult>('check_update', { force: options.force })
    : invoke<UpdateCheckResult>('check_update')),
  installUpdate: (downloadUrl: string, version: string, sha256 = '') => invoke<void>('install_update', { downloadUrl, version, sha256 }),
  cancelUpdateDownload: () => invoke<void>('cancel_update_download'),
  openReleasePage: () => invoke<void>('open_release_page'),
  onUpdateDownloadProgress: (handler: (payload: UpdateProgressPayload) => void) => listen<UpdateProgressPayload>('update-download-progress', (event) => handler(event.payload)),
});

export function getSessionBridge(): Readonly<DesktopBridge> | null {
  if (isTauriDesktop()) return desktopBridge;
  return null;
}
