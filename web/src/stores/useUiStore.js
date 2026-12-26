import { create } from 'zustand';

const createEmptyCopilotContext = () => ({
  sourceChips: [],
  prefillPrompt: '',
  sessionId: null,
});

function normalizeChip(chip) {
  if (!chip || typeof chip !== 'object') return null;
  const label = typeof chip.label === 'string' ? chip.label.trim() : '';
  if (!label) return null;
  const type = typeof chip.type === 'string' && chip.type.trim() ? chip.type.trim() : 'context';
  const id = typeof chip.id === 'string' && chip.id.trim()
    ? chip.id.trim()
    : `${type}:${label}`;
  return {
    id,
    type,
    label,
    payload: chip.payload ?? null,
  };
}

function mergeChips(existing, incoming, replace = false) {
  const base = replace ? [] : existing;
  const list = Array.isArray(incoming) ? incoming : (incoming ? [incoming] : []);
  if (!list.length) return replace ? [] : existing;
  const map = new Map(base.map((item) => [item.id, item]));
  for (const raw of list) {
    const normalized = normalizeChip(raw);
    if (normalized) map.set(normalized.id, normalized);
  }
  return [...map.values()];
}

function normalizeDirtyCount(value) {
  if (typeof value === 'boolean') return value ? 1 : 0;
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.floor(num);
}

const initialDirtyState = () => ({
  settingsDirtyDomains: { chaoxing: false, ai: false },
  settingsDirtyCounts: { chaoxing: 0, ai: 0 },
  settingsDirtyCount: 0,
});

/**
 * Global UI store (Zustand v5):
 * - Singleton AI Copilot panel state, docking mode, and NotebookLM source chips
 * - Global Command Palette (Ctrl/Cmd+K)
 * - Sidebar drawer/rail collapse preference
 * - Settings unsaved dirty lock across chaoxing & ai domains
 * - Return-to marker when navigating from /courses to /settings/*
 */
export const useUiStore = create((set, get) => ({
  copilotOpen: false,
  copilotDocked: false,
  copilotContext: createEmptyCopilotContext(),

  commandPaletteOpen: false,
  sidebarCollapsed: false,

  ...initialDirtyState(),
  settingsReturnTo: null,

  openCopilot(options = {}) {
    set((state) => {
      const nextDocked = options.docked !== undefined
        ? Boolean(options.docked)
        : state.copilotDocked;
      const incomingChips = options.sourceChips !== undefined
        ? options.sourceChips
        : options.sourceChip;
      const nextChips = incomingChips !== undefined || options.replaceChips
        ? mergeChips(state.copilotContext.sourceChips, incomingChips, Boolean(options.replaceChips))
        : state.copilotContext.sourceChips;
      const rawPrompt = options.prefillPrompt !== undefined
        ? options.prefillPrompt
        : options.prompt;
      const nextPrefill = typeof rawPrompt === 'string'
        ? rawPrompt
        : state.copilotContext.prefillPrompt;
      const nextSessionId = options.sessionId !== undefined
        ? options.sessionId
        : state.copilotContext.sessionId;

      return {
        copilotOpen: true,
        copilotDocked: nextDocked,
        copilotContext: {
          sourceChips: nextChips,
          prefillPrompt: nextPrefill,
          sessionId: nextSessionId,
        },
      };
    });
  },

  closeCopilot() {
    set({ copilotOpen: false });
  },

  toggleCopilot(options) {
    if (get().copilotOpen) {
      set({ copilotOpen: false });
    } else {
      get().openCopilot(options);
    }
  },

  setCopilotDocked(docked) {
    set({ copilotDocked: Boolean(docked) });
  },

  addSourceChip(chip) {
    const normalized = normalizeChip(chip);
    if (!normalized) return;
    set((state) => ({
      copilotContext: {
        ...state.copilotContext,
        sourceChips: mergeChips(state.copilotContext.sourceChips, [normalized], false),
      },
    }));
  },

  removeSourceChip(id) {
    set((state) => ({
      copilotContext: {
        ...state.copilotContext,
        sourceChips: state.copilotContext.sourceChips.filter((chip) => chip.id !== id),
      },
    }));
  },

  clearSourceChips() {
    set((state) => ({
      copilotContext: {
        ...state.copilotContext,
        sourceChips: [],
      },
    }));
  },

  clearCopilotPrefill() {
    set((state) => ({
      copilotContext: {
        ...state.copilotContext,
        prefillPrompt: '',
      },
    }));
  },

  setCopilotSessionId(sessionId) {
    set((state) => ({
      copilotContext: {
        ...state.copilotContext,
        sessionId: sessionId ?? null,
      },
    }));
  },

  setCommandPaletteOpen(open) {
    set({ commandPaletteOpen: Boolean(open) });
  },

  toggleCommandPalette() {
    set((state) => ({ commandPaletteOpen: !state.commandPaletteOpen }));
  },

  setSidebarCollapsed(collapsed) {
    set({ sidebarCollapsed: Boolean(collapsed) });
  },

  toggleSidebar() {
    set((state) => ({ sidebarCollapsed: !state.sidebarCollapsed }));
  },

  setSettingsDirty(domain, count) {
    if (domain !== 'chaoxing' && domain !== 'ai') return;
    const normalized = normalizeDirtyCount(count);
    set((state) => {
      const nextCounts = {
        ...state.settingsDirtyCounts,
        [domain]: normalized,
      };
      const nextDomains = {
        chaoxing: nextCounts.chaoxing > 0,
        ai: nextCounts.ai > 0,
      };
      return {
        settingsDirtyCounts: nextCounts,
        settingsDirtyDomains: nextDomains,
        settingsDirtyCount: nextCounts.chaoxing + nextCounts.ai,
      };
    });
  },

  resetSettingsDirty() {
    set(initialDirtyState());
  },

  setSettingsReturnTo(path) {
    set({ settingsReturnTo: typeof path === 'string' && path.trim() ? path.trim() : null });
  },

  clearSettingsReturnTo() {
    set({ settingsReturnTo: null });
  },

  resetForLogout() {
    set({
      copilotOpen: false,
      copilotContext: createEmptyCopilotContext(),
      commandPaletteOpen: false,
      ...initialDirtyState(),
      settingsReturnTo: null,
    });
  },
}));

export default useUiStore;
