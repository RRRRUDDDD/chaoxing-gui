import { useContext, useMemo, useState } from 'react';
import { UNSAFE_DataRouterContext, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, ChevronRight, RefreshCw } from 'lucide-react';
import { Badge, Button, Card, ConfirmDialog, SkeletonCard } from '../../components/ui';
import { useWindowSizeClass } from '../../hooks';
import { isTauriDesktop } from '../../lib/desktopBridge';
import { useTheme } from '../../lib/themeContext';
import { useUiStore } from '../../stores';
import { DesktopSection } from './DesktopSection';
import { EngineSection } from './EngineSection';
import { ModelsSection } from './ModelsSection';
import { PreferencesSection } from './PreferencesSection';
import { UnsavedChangesBar } from './UnsavedChangesBar';
import { SETTINGS_NAV_ITEMS, hasConfiguredAiKey } from './settingsHelpers';
import { useDataRouterSettingsBlocker, useSettingsDraft } from './useSettingsDraft';

const THEME_LABELS = { light: '浅色', dark: '暗色', system: '跟随系统' };

function SettingsDataRouterLeaveGuard({ isDirty, onProceed }) {
  const blocker = useDataRouterSettingsBlocker(isDirty);
  return (
    <ConfirmDialog
      open={blocker.state === 'blocked'}
      title="离开设置页？"
      message="您有尚未保存的设置修改，离开当前页面将丢失未保存的更改。"
      confirmLabel="放弃修改并离开"
      cancelLabel="继续编辑"
      variant="danger"
      onCancel={() => blocker.reset?.()}
      onConfirm={() => {
        onProceed?.();
        blocker.proceed?.();
      }}
    />
  );
}

/**
 * Unified Settings Center (`/settings/*`):
 * - Canonical 4 routes: `/settings/models` (default), `/settings/engine`,
 *   `/settings/preferences`, `/settings/desktop` (Tauri desktop only)
 * - Desktop: left MD3 navigation + right comfortable single-column forms
 * - Mobile (`compact`): level-1 grouped status card list -> drill-down subpages with back bar
 * - Unified bottom floating `UnsavedChangesBar` submitting `/api/config` & `/api/ai/rpc` via `Promise.allSettled`
 */
export function SettingsPage() {
  const { tab } = useParams();
  const navigate = useNavigate();
  const hasDataRouter = Boolean(useContext(UNSAFE_DataRouterContext));
  const [confirmLeaveCourses, setConfirmLeaveCourses] = useState(false);
  const sizeClass = useWindowSizeClass();
  const isCompact = sizeClass === 'compact';
  const desktop = isTauriDesktop();
  const { preference: themePreference } = useTheme();

  const settingsReturnTo = useUiStore((s) => s.settingsReturnTo);
  const clearSettingsReturnTo = useUiStore((s) => s.clearSettingsReturnTo);

  const draft = useSettingsDraft();

  const navItems = useMemo(
    () => SETTINGS_NAV_ITEMS.filter((item) => !item.desktopOnly || desktop),
    [desktop],
  );

  const validIds = useMemo(() => new Set(navItems.map((item) => item.id)), [navItems]);
  const hasExplicitValidTab = Boolean(tab && validIds.has(tab));
  const activeTab = hasExplicitValidTab ? tab : 'models';
  const showMobileIndex = isCompact && !hasExplicitValidTab;
  const activeMeta = navItems.find((item) => item.id === activeTab) || navItems[0];

  const configuredProviderCount = useMemo(
    () => (draft.aiDraft?.platforms || []).filter(
      (p) => p.enabled !== false && (p.id === 'ollama' || Boolean(String(p.apiKey || '').trim())),
    ).length,
    [draft.aiDraft?.platforms],
  );

  const sectionSummaries = useMemo(() => {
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
      className="mx-auto flex h-full w-full max-w-6xl flex-col gap-4 p-4 pb-28 sm:p-6 sm:pb-28"
      data-testid="settings-page"
    >
      {/* Top Bar */}
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-outline-variant/60 pb-3.5">
        <div className="flex min-w-0 items-center gap-2.5">
          {isCompact && hasExplicitValidTab && (
            <Button
              type="button"
              variant="text"
              size="sm"
              onClick={() => navigate('/settings')}
              className="-ml-2 px-2"
            >
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
              <span>设置</span>
            </Button>
          )}
          <div className="min-w-0">
            <h1 className="truncate text-lg font-semibold text-on-surface">
              {showMobileIndex ? '设置' : activeMeta.label}
            </h1>
            <p className="mt-0.5 truncate text-xs text-on-surface-variant">
              {showMobileIndex
                ? '统一管理 AI 模型、双题库引擎、通知偏好与桌面选项'
                : activeMeta.description}
            </p>
          </div>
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

      {/* Mobile Level-1 Grouped Status Cards vs Desktop Two-Column */}
      {showMobileIndex ? (
        <div className="space-y-2.5" data-testid="settings-mobile-index">
          {navItems.map((item) => {
            const Icon = item.icon;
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
                    <p className="text-sm font-semibold text-on-surface">{item.label}</p>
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
        <div className="grid flex-1 gap-6 md:grid-cols-[224px_minmax(0,1fr)]">
          {!isCompact && (
            <nav aria-label="设置分类导航" className="h-fit space-y-1">
              {navItems.map((item) => {
                const Icon = item.icon;
                const active = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    aria-current={active ? 'page' : undefined}
                    onClick={() => navigate(item.path)}
                    className={`md-state-layer flex w-full items-center justify-between gap-2.5 rounded-full px-4 py-2.5 text-left text-[13.5px] font-medium transition-colors ${
                      active
                        ? 'bg-secondary-container text-on-secondary-container'
                        : 'text-on-surface-variant hover:text-on-surface'
                    }`}
                  >
                    <span className="inline-flex min-w-0 items-center gap-2.5">
                      <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                      <span className="truncate">{item.label}</span>
                    </span>
                    {item.id === 'models' && draft.aiDirty && (
                      <Badge size="sm" variant="warning">已改</Badge>
                    )}
                    {item.id === 'engine' && (draft.chaoxingDirty || draft.aiDirty) && (
                      <Badge size="sm" variant="warning">已改</Badge>
                    )}
                  </button>
                );
              })}
            </nav>
          )}

          <section aria-label={activeMeta.label} className="min-w-0 max-w-4xl">
            {renderActiveSection()}
          </section>
        </div>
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
