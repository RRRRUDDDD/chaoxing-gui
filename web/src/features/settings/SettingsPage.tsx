import { useContext, useMemo, useState } from 'react';
import { UNSAFE_DataRouterContext, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, ChevronRight, RefreshCw } from 'lucide-react';
import { Button, Card, ConfirmDialog, SkeletonCard } from '../../components/ui';
import { useWindowSizeClass } from '../../hooks';
import { isAndroidShell } from '../../lib/androidBridge';
import { isTauriDesktop } from '../../lib/desktopBridge';
import { useTheme } from '../../lib/themeContext';
import { useUiStore } from '../../stores';
import { DesktopSection } from './DesktopSection';
import { EngineSection } from './EngineSection';
import { ModelsSection } from './ModelsSection';
import { PreferencesSection } from './PreferencesSection';
import { UnsavedChangesBar } from './UnsavedChangesBar';
import { SETTINGS_NAV_ITEMS, hasConfiguredAiKey, type SettingsTabId } from './settingsHelpers';
import { useDataRouterSettingsBlocker, useSettingsDraft } from './useSettingsDraft';

const THEME_LABELS: Record<string, string> = {
  light: '浅色',
  dark: '暗色',
  system: '跟随系统',
};

interface SettingsDataRouterLeaveGuardProps {
  isDirty: boolean;
  onProceed?: () => void;
}

function SettingsDataRouterLeaveGuard({ isDirty, onProceed }: SettingsDataRouterLeaveGuardProps) {
  const blocker = useDataRouterSettingsBlocker(isDirty);
  return (
    <ConfirmDialog
      open={blocker.state === 'blocked'}
      title="离开设置页？"
      message="您有尚未保存的设置修改，离开当前页面将丢失未保存的更改。"
      confirmLabel="放弃修改并离开"
      cancelLabel="继续编辑"
      variant="danger"
      onCancel={() => {
        if (blocker.state === 'blocked') blocker.reset();
      }}
      onConfirm={() => {
        onProceed?.();
        if (blocker.state === 'blocked') blocker.proceed();
      }}
    />
  );
}

/**
 * Unified Settings Center (`/settings/*`):
 * - Canonical 4 routes: `/settings/models` (default), `/settings/engine`,
 *   `/settings/preferences`, `/settings/desktop` (Tauri desktop only)
 * - Desktop / Tablet: top horizontal pill tab bar directly above content
 * - Mobile (`compact`): level-1 grouped status card list -> drill-down subpages with back button + inline pill tab switcher
 * - Unified bottom floating `UnsavedChangesBar` submitting `/api/config` & `/api/ai/rpc` via `Promise.allSettled`
 */
export function SettingsPage() {
  const { tab } = useParams<{ tab?: string }>();
  const navigate = useNavigate();
  const hasDataRouter = Boolean(useContext(UNSAFE_DataRouterContext));
  const [confirmLeaveCourses, setConfirmLeaveCourses] = useState(false);
  const sizeClass = useWindowSizeClass();
  const isCompact = sizeClass === 'compact';
  const androidShell = isAndroidShell();
  const desktop = isTauriDesktop() && !androidShell;
  const { preference: themePreference } = useTheme();

  const settingsReturnTo = useUiStore((s) => s.settingsReturnTo);
  const clearSettingsReturnTo = useUiStore((s) => s.clearSettingsReturnTo);

  const draft = useSettingsDraft();

  const navItems = useMemo(
    () => SETTINGS_NAV_ITEMS.filter((item) => !item.desktopOnly || desktop),
    [desktop],
  );

  const validIds = useMemo(() => new Set<string>(navItems.map((item) => item.id)), [navItems]);
  const hasExplicitValidTab = Boolean(tab && validIds.has(tab));
  const activeTab: SettingsTabId = hasExplicitValidTab ? (tab as SettingsTabId) : 'models';
  const showMobileIndex = isCompact && !hasExplicitValidTab;
  const activeMeta = navItems.find((item) => item.id === activeTab) || navItems[0];

  const configuredProviderCount = useMemo(
    () => (draft.aiDraft?.platforms || []).filter(
      (p) => p.enabled !== false && (p.id === 'ollama' || Boolean(String(p.apiKey || '').trim())),
    ).length,
    [draft.aiDraft?.platforms],
  );

  const sectionSummaries = useMemo<Record<SettingsTabId, string>>(() => {
    const aiEnabled = draft.aiDraft?.engine?.enabled === true
      || draft.chaoxingDraft?.tiku_config?.ai_enabled === true;
    const hasOcs = Boolean(String(draft.chaoxingDraft?.tiku_config?.config || '').trim());
    const notifyProvider = draft.chaoxingDraft?.notification_config?.provider || '未开启';

    return {
      models: hasConfiguredAiKey(draft.aiDraft)
        ? `已配置 ${configuredProviderCount} 个供应商`
        : '尚未配置 API Key',
      engine: aiEnabled && hasOcs
        ? '内置 AI + 外部 OCS'
        : aiEnabled
          ? '内置 AI 协同已启用'
          : hasOcs
            ? '外部 OCS 已配置'
            : '未配置题库',
      preferences: `${THEME_LABELS[themePreference] || '跟随系统'} · 通知：${notifyProvider}`,
      desktop: '窗口关闭、更新与本地验证码引擎',
    };
  }, [draft.aiDraft, draft.chaoxingDraft, configuredProviderCount, themePreference]);

  const handleReturnToCourses = () => {
    if (draft.isDirty) {
      if (!hasDataRouter) {
        setConfirmLeaveCourses(true);
        return;
      }
      navigate('/courses');
      return;
    }
    clearSettingsReturnTo();
    navigate('/courses');
  };

  const renderActiveSection = () => {
    if (draft.loading) {
      return (
        <div className="space-y-4">
          <SkeletonCard />
          <SkeletonCard />
        </div>
      );
    }

    if (draft.loadError && (!draft.chaoxingDraft || !draft.aiDraft)) {
      return (
        <Card variant="tonal" padding="lg" className="space-y-3 text-center">
          <p role="alert" className="text-sm font-medium text-error">
            加载设置失败：{draft.loadError?.message || '请检查本地服务连接'}
          </p>
          <div>
            <Button type="button" variant="filled" size="sm" onClick={draft.refetchAll}>
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>重新加载</span>
            </Button>
          </div>
        </Card>
      );
    }

    if (activeTab === 'engine') {
      return (
        <EngineSection
          chaoxingDraft={draft.chaoxingDraft}
          aiDraft={draft.aiDraft}
          folders={draft.folders}
          searchProviders={draft.searchProviders}
          isCompact={isCompact}
          onUpdateChaoxing={draft.updateChaoxing}
          onUpdateTiku={draft.updateTiku}
          onUpdateAi={draft.updateAi}
          onSyncPersistedEngine={draft.syncPersistedAiEngine}
          onSyncCooperation={draft.syncCooperation}
          onFieldValidity={draft.setFieldValidity}
        />
      );
    }

    if (activeTab === 'preferences') {
      return (
        <PreferencesSection
          chaoxingDraft={draft.chaoxingDraft}
          onUpdateChaoxing={draft.updateChaoxing}
        />
      );
    }

    if (activeTab === 'desktop' && desktop) {
      return <DesktopSection />;
    }

    return (
      <ModelsSection
        aiDraft={draft.aiDraft}
        isCompact={isCompact}
        onUpdateAi={draft.updateAi}
        onSyncCooperation={draft.syncCooperation}
      />
    );
  };

  return (
    <div
      className="mx-auto flex w-full max-w-[1040px] flex-col gap-5 p-4 pb-28 sm:p-6 sm:pb-28"
      data-testid="settings-page"
    >
      {/* Mobile Index Header vs Top Horizontal Pill Tab Bar */}
      {showMobileIndex ? (
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <h2 className="truncate text-base font-semibold text-on-surface">设置</h2>
            <p className="mt-0.5 truncate text-xs text-on-surface-variant">
              {androidShell ? '统一管理 AI 模型、双题库引擎与通知偏好' : '统一管理 AI 模型、双题库引擎、通知偏好与桌面选项'}
            </p>
          </div>

          {settingsReturnTo === '/courses' && (
            <Button
              type="button"
              variant="tonal"
              size="sm"
              onClick={handleReturnToCourses}
              data-testid="return-to-courses-btn"
            >
              <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
              <span>返回选课</span>
            </Button>
          )}
        </header>
      ) : (
        <div className="flex items-center gap-2 border-b border-outline-variant/60 pb-3">
          {isCompact && hasExplicitValidTab && (
            <Button
              type="button"
              variant="text"
              size="sm"
              onClick={() => navigate('/settings')}
              className="-ml-2 shrink-0 px-2"
            >
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
              <span>设置</span>
            </Button>
          )}

          <nav
            aria-label="设置分类导航"
            className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto"
          >
            {navItems.map((item) => {
              const Icon = item.icon;
              const active = activeTab === item.id;
              const dirty = Boolean(draft.tabDirty?.[item.id]);
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-current={active ? 'page' : undefined}
                  onClick={() => navigate(item.path)}
                  className={`md-state-layer inline-flex h-9 shrink-0 items-center gap-2 rounded-full px-4 text-[13.5px] transition-colors duration-150 ease-md-emphasized ${
                    active
                      ? 'bg-secondary-container font-semibold text-on-secondary-container'
                      : 'bg-transparent font-medium text-on-surface-variant hover:text-on-surface'
                  }`}
                >
                  <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{item.label}</span>
                  {dirty && (
                    <>
                      <span
                        data-testid={`tab-dirty-dot-${item.id}`}
                        className="h-2 w-2 shrink-0 rounded-full bg-warning"
                        aria-hidden="true"
                      />
                      <span className="sr-only">有未保存修改</span>
                    </>
                  )}
                </button>
              );
            })}
          </nav>

          {settingsReturnTo === '/courses' && (
            <Button
              type="button"
              variant="tonal"
              size="sm"
              onClick={handleReturnToCourses}
              className="ml-auto shrink-0"
              data-testid="return-to-courses-btn"
            >
              <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
              <span>返回选课</span>
            </Button>
          )}
        </div>
      )}

      {/* Mobile Level-1 Grouped Status Cards vs Active Tab Content */}
      {showMobileIndex ? (
        <div className="space-y-2.5" data-testid="settings-mobile-index">
          {navItems.map((item) => {
            const Icon = item.icon;
            const dirty = Boolean(draft.tabDirty?.[item.id]);
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => navigate(item.path)}
                className="md-state-layer flex w-full items-center justify-between gap-3 rounded-[16px] bg-app-card-tonal p-4 text-left"
              >
                <div className="flex min-w-0 items-start gap-3">
                  <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-[12px] bg-secondary-container text-on-secondary-container">
                    <Icon className="h-4 w-4" aria-hidden="true" />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <p className="text-sm font-semibold text-on-surface">{item.label}</p>
                      {dirty && (
                        <>
                          <span
                            data-testid={`tab-dirty-dot-${item.id}`}
                            className="h-2 w-2 shrink-0 rounded-full bg-warning"
                            aria-hidden="true"
                          />
                          <span className="sr-only">有未保存修改</span>
                        </>
                      )}
                    </div>
                    <p className="mt-0.5 text-xs text-on-surface-variant">
                      {sectionSummaries[item.id]}
                    </p>
                  </div>
                </div>
                <ChevronRight className="h-4 w-4 shrink-0 text-on-surface-variant" aria-hidden="true" />
              </button>
            );
          })}
        </div>
      ) : (
        <section aria-label={activeMeta.label} className="min-w-0 flex-1">
          {renderActiveSection()}
        </section>
      )}

      <UnsavedChangesBar
        visible={draft.isDirty}
        totalDirtyCount={draft.totalDirtyCount}
        chaoxingDirty={draft.chaoxingDirty}
        aiDirty={draft.aiDirty}
        saving={draft.saving}
        saveErrors={draft.saveErrors}
        hasInvalidFields={draft.hasInvalidFields}
        onReset={draft.resetAll}
        onSave={() => void draft.saveAll()}
        onRetry={() => void draft.retryFailed()}
      />

      {hasDataRouter ? (
        <SettingsDataRouterLeaveGuard isDirty={draft.isDirty} onProceed={clearSettingsReturnTo} />
      ) : (
        <ConfirmDialog
          open={confirmLeaveCourses}
          title="离开设置页？"
          message="您有尚未保存的设置修改，返回选课页将丢失未保存的更改。"
          confirmLabel="放弃修改并返回"
          cancelLabel="继续编辑"
          variant="danger"
          onCancel={() => setConfirmLeaveCourses(false)}
          onConfirm={() => {
            setConfirmLeaveCourses(false);
            clearSettingsReturnTo();
            navigate('/courses');
          }}
        />
      )}
    </div>
  );
}

export default SettingsPage;
