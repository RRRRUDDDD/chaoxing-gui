import { createContext, useContext } from 'react';
import type { UpdateCheckOptions, UpdateCheckResult, UpdateProgressPayload } from './desktopBridge';

export type UpdateProgressPhase = 'idle' | 'downloading' | 'verifying' | 'launching';

export interface UpdateProgress {
  downloaded: number;
  total: number;
  percent: number;
  phase: UpdateProgressPhase;
}

export interface DesktopUpdateContextValue {
  updateInfo: UpdateCheckResult | null;
  updateState: string;
  status: string;
  stage: string;
  progress: UpdateProgress | null;
  installError: string;
  cancellingDownload: boolean;
  checkForUpdates: (options?: UpdateCheckOptions) => Promise<unknown> | void;
  installUpdate: () => Promise<void> | void;
  cancelDownload: () => Promise<void> | void;
}

export const DesktopUpdateContext = createContext<DesktopUpdateContextValue | null>(null);

export const useDesktopUpdate = (): DesktopUpdateContextValue | null => useContext(DesktopUpdateContext);

export const INITIAL_UPDATE_PROGRESS: Readonly<UpdateProgress> = Object.freeze({
  downloaded: 0,
  total: 0,
  percent: 0,
  phase: 'idle',
});

const ACTIVE_INSTALL_PHASES = new Set<string>(['downloading', 'verifying', 'launching']);

/**
 * Normalize a raw `update-download-progress` payload from Rust (`UpdateProgress`).
 */
export function normalizeUpdateProgress(payload: UpdateProgressPayload | null | undefined): UpdateProgress | null {
  if (!payload || typeof payload !== 'object') return null;
  const downloaded = Math.max(0, Number(payload.downloaded) || 0);
  const total = Math.max(0, Number(payload.total) || 0);
  const rawPercent = Number(payload.percent);
  const percent = Number.isFinite(rawPercent)
    ? Math.max(0, Math.min(100, rawPercent))
    : (total > 0 ? Math.max(0, Math.min(100, Math.round((downloaded / total) * 100))) : 0);
  const rawPhase = typeof payload.phase === 'string' ? payload.phase.toLowerCase() : '';
  const phase: UpdateProgressPhase = (ACTIVE_INSTALL_PHASES.has(rawPhase) || rawPhase === 'idle'
    ? rawPhase
    : 'downloading') as UpdateProgressPhase;
  return { downloaded, total, percent, phase };
}

/**
 * Derive the canonical lifecycle stage exposed on `DesktopUpdateContext`.
 * During installation, reflects the active backend phase (`downloading` | `verifying` | `launching`).
 */
export function deriveUpdateStage(
  updateState: string | null | undefined,
  progress?: { phase?: string } | null,
): string {
  if (updateState === 'installing') {
    const phase = typeof progress?.phase === 'string' ? progress.phase.toLowerCase() : '';
    return ACTIVE_INSTALL_PHASES.has(phase) ? phase : 'downloading';
  }
  return updateState || 'idle';
}

export function isActiveUpdateStage(stage: string | null | undefined): boolean {
  return Boolean(stage && (ACTIVE_INSTALL_PHASES.has(stage) || stage === 'installing'));
}

export function formatBytes(bytes: number | string | null | undefined): string {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let size = value;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return unit === 0 ? `${Math.round(size)} B` : `${size.toFixed(1)} ${units[unit]}`;
}
