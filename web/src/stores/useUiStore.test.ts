import { beforeEach, describe, expect, it } from 'vitest';
import { useUiStore } from './useUiStore';

beforeEach(() => {
  useUiStore.getState().resetForLogout();
  useUiStore.getState().setCopilotDocked(false);
  useUiStore.getState().setSidebarCollapsed(false);
});

describe('useUiStore', () => {
  it('manages singleton copilot panel, docking, source chips, and prefill prompt', () => {
    useUiStore.getState().openCopilot({
      docked: true,
      prefillPrompt: '解释这道题',
      sessionId: 'sess-1',
      sourceChip: { id: 'q-10', type: 'question', label: '第 10 题', payload: { id: 10 } },
    });

    const state = useUiStore.getState();
    expect(state.copilotOpen).toBe(true);
    expect(state.copilotDocked).toBe(true);
    expect(state.copilotContext).toEqual({
      sourceChips: [{ id: 'q-10', type: 'question', label: '第 10 题', payload: { id: 10 } }],
      prefillPrompt: '解释这道题',
      sessionId: 'sess-1',
    });

    // Deduplicates by id when adding chip, removes cleanly, clears prefill
    useUiStore.getState().addSourceChip({ id: 'q-10', type: 'question', label: '第 10 题（更新）', payload: { id: 10 } });
    useUiStore.getState().addSourceChip({ type: 'course', label: '高等数学' });
    expect(useUiStore.getState().copilotContext.sourceChips).toHaveLength(2);

    useUiStore.getState().removeSourceChip('q-10');
    expect(useUiStore.getState().copilotContext.sourceChips).toEqual([
      { id: 'course:高等数学', type: 'course', label: '高等数学', payload: null },
    ]);

    useUiStore.getState().clearCopilotPrefill();
    expect(useUiStore.getState().copilotContext.prefillPrompt).toBe('');

    useUiStore.getState().toggleCopilot();
    expect(useUiStore.getState().copilotOpen).toBe(false);
  });

  it('tracks command palette, sidebar collapse, settings dirty domains, and return-to marker', () => {
    useUiStore.getState().setCommandPaletteOpen(true);
    useUiStore.getState().toggleSidebar();
    useUiStore.getState().setSettingsDirty('chaoxing', 2);
    useUiStore.getState().setSettingsDirty('ai', 3);
    useUiStore.getState().setSettingsReturnTo('/courses');

    const state = useUiStore.getState();
    expect(state.commandPaletteOpen).toBe(true);
    expect(state.sidebarCollapsed).toBe(true);
    expect(state.settingsDirtyDomains).toEqual({ chaoxing: true, ai: true });
    expect(state.settingsDirtyCount).toBe(5);
    expect(state.settingsReturnTo).toBe('/courses');

    useUiStore.getState().setSettingsDirty('chaoxing', 0);
    expect(useUiStore.getState().settingsDirtyDomains).toEqual({ chaoxing: false, ai: true });
    expect(useUiStore.getState().settingsDirtyCount).toBe(3);

    useUiStore.getState().resetSettingsDirty();
    expect(useUiStore.getState().settingsDirtyDomains).toEqual({ chaoxing: false, ai: false });
    expect(useUiStore.getState().settingsDirtyCount).toBe(0);
  });
});
