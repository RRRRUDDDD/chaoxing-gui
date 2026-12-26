import {
  BrainCircuit,
  ClipboardCheck,
  ListChecks,
  Plus,
  Search,
  Upload,
  X,
} from 'lucide-react';
import { Button, Input, Select } from '../../components/ui';
import {
  DIFFICULTY_OPTIONS,
  IMPORTANCE_OPTIONS,
  MASTERY_OPTIONS,
  QUESTION_TYPE_OPTIONS,
} from './questionBankConstants';

export function QuestionBankToolbar({
  keywordInput,
  onKeywordInputChange,
  onClearKeyword,
  typeFilter,
  onTypeFilterChange,
  sourceFilter,
  onSourceFilterChange,
  masteryFilter,
  onMasteryFilterChange,
  difficultyFilter,
  onDifficultyFilterChange,
  importanceFilter,
  onImportanceFilterChange,
  activeFolderId,
  activeFolderLabel,
  total,
  visibleCount,
  rawCount,
  allSelected,
  effectivePendingCount,
  onToggleSelectAll,
  onAddQuestion,
  onOpenImport,
  onOpenTriage,
  onPracticeFolder,
  onGenerateGraph,
}) {
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="relative min-w-[210px] flex-1">
          <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-on-surface-variant" aria-hidden="true" />
          <Input
            variant="pill"
            aria-label="搜索题库"
            value={keywordInput}
            onChange={(e) => onKeywordInputChange(e.target.value)}
            placeholder="搜索题干、选项或答案..."
            className="h-10 pl-10 pr-9 text-sm"
          />
          {keywordInput && (
            <button
              type="button"
              aria-label="清除搜索"
              onClick={onClearKeyword}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-full p-1 text-on-surface-variant hover:bg-surface-container-highest"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" variant="filled" onClick={onAddQuestion}>
            <Plus className="h-4 w-4" aria-hidden="true" />
            新增题目
          </Button>
          <Button type="button" size="sm" variant="tonal" onClick={onOpenImport}>
            <Upload className="h-3.5 w-3.5" aria-hidden="true" />
            导入 / 导出
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
        <Select aria-label="按题型筛选" value={typeFilter} onChange={(e) => onTypeFilterChange(e.target.value)} className="h-9 text-xs">
          <option value="all">全部题型</option>
          {QUESTION_TYPE_OPTIONS.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
        </Select>
        <Select aria-label="按来源筛选" value={sourceFilter} onChange={(e) => onSourceFilterChange(e.target.value)} className="h-9 text-xs">
          <option value="all">全部来源</option>
          <option value="ai">AI 生成</option>
          <option value="manual">手动 / OCS</option>
        </Select>
        <Select aria-label="按掌握度筛选" value={masteryFilter} onChange={(e) => onMasteryFilterChange(e.target.value)} className="h-9 text-xs">
          {MASTERY_OPTIONS.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
        </Select>
        <Select aria-label="按难度筛选" value={difficultyFilter} onChange={(e) => onDifficultyFilterChange(e.target.value)} className="h-9 text-xs">
          <option value="all">全部难度</option>
          {DIFFICULTY_OPTIONS.filter((d) => d.value > 0).map((d) => (
            <option key={d.value} value={String(d.value)}>难度 · {d.label}</option>
          ))}
        </Select>
        <Select aria-label="按重要度筛选" value={importanceFilter} onChange={(e) => onImportanceFilterChange(e.target.value)} className="h-9 text-xs">
          <option value="all">全部重要度</option>
          {IMPORTANCE_OPTIONS.filter((i) => i.value > 0).map((i) => (
            <option key={i.value} value={String(i.value)}>重要度 · {i.label}</option>
          ))}
        </Select>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[14px] bg-surface-container-low px-3.5 py-2.5 text-xs">
        <label className="flex cursor-pointer items-center gap-2 font-medium text-on-surface">
          <input
            type="checkbox"
            className="h-4 w-4 accent-primary"
            disabled={!visibleCount}
            checked={allSelected}
            onChange={onToggleSelectAll}
          />
          <span>{activeFolderLabel}</span>
          <span className="text-on-surface-variant tnum">
            共 {visibleCount === rawCount ? total : `${visibleCount} / ${total}`} 题
          </span>
        </label>

        <div className="flex flex-wrap items-center gap-1.5">
          {effectivePendingCount > 0 && (activeFolderId === -2 || activeFolderId === -1) && (
            <Button
              type="button"
              size="sm"
              variant="tonal"
              className="h-8 bg-warning-container text-xs text-on-warning-container"
              onClick={onOpenTriage}
            >
              <ListChecks className="h-3.5 w-3.5" aria-hidden="true" />
              逐题核对（{effectivePendingCount} 题）
            </Button>
          )}
          {total > 0 && (
            <>
              <Button type="button" size="sm" variant="tonal" className="h-8 text-xs" onClick={onPracticeFolder}>
                <ClipboardCheck className="h-3.5 w-3.5" aria-hidden="true" />
                {activeFolderId === -2 ? '专练错题' : '刷当前目录'}
              </Button>
              {activeFolderId >= 0 && (
                <Button type="button" size="sm" variant="outlined" className="h-8 text-xs" onClick={onGenerateGraph}>
                  <BrainCircuit className="h-3.5 w-3.5" aria-hidden="true" />
                  生成知识图谱
                </Button>
              )}
            </>
          )}
        </div>
      </div>
    </>
  );
}

export default QuestionBankToolbar;
