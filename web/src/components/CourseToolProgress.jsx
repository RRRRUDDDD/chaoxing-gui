import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, BookOpen, ClipboardEdit, Download, FileText, FolderOpen, Loader2, MonitorPlay, Search } from 'lucide-react';
import api from '../api/axios';
import { cn } from '../lib/utils';
import { validTaskId } from '../lib/sessionStore';
import { isTerminalStatus, resultLabels } from '../lib/taskPolling';
import { loadDownloadDir } from '../lib/downloadDir';
import Button from './ui/Button';
import Input from './ui/Input';
import Label from './ui/Label';
import Select from './ui/Select';
import { courseToolLabels, validateMinutes } from './CourseToolSettings';

const kinds = { video: '视频', audio: '音频', document: '文档', read: '阅读', file: '文件', homework: '作业' };
const sectionCls = 'rounded-xl border border-line bg-surface p-5 shadow-card';
const numberInputCls = '[appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none';
const invalidInputCls = 'border-danger focus:border-danger focus:ring-danger/15';

export function formatToolAmount(value, unit = '') {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '未知';
  const number = Math.max(0, Number(value));
  if (unit === '字节') {
    const scale = number > 0 ? Math.min(3, Math.floor(Math.log(number) / Math.log(1024))) : 0;
    return `${(number / (1024 ** scale)).toLocaleString('zh-CN', { maximumFractionDigits: 1 })} ${['B', 'KB', 'MB', 'GB'][Math.max(0, scale)]}`;
  }
  return `${number.toLocaleString('zh-CN', { maximumFractionDigits: unit === '分钟' ? 2 : 1 })}${unit ? ` ${unit}` : ''}`;
}

function UnitProgress({ label, completed, total, unit }) {
  const knownTotal = Number.isFinite(Number(total)) && Number(total) > 0;
  const percent = knownTotal ? Math.min(100, Math.max(0, (Number(completed) || 0) / Number(total) * 100)) : 0;
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
        <span className="min-w-0 break-words text-body">{label}</span>
        <span className="text-xs text-faint tnum">{formatToolAmount(completed, unit)} / {formatToolAmount(total, unit)}</span>
      </div>
      <div role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={knownTotal ? Math.round(percent) : undefined} className="h-2 overflow-hidden rounded-full bg-soft">
        <div className="h-full rounded-full bg-brand transition-[width] duration-700" style={{ width: `${percent}%` }} />
      </div>
    </div>
  );
}

function CourseToolContent({ taskId, username, taskStatus, tool, catalogReady = false, onStartStudy, starting = false, startError = '', disabled = false }) {
  const [selectedIds, setSelectedIds] = useState([]);
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState('all');
  const [minutes, setMinutes] = useState('30');
  const [fullDuration, setFullDuration] = useState(false);
  const [videoSpeed, setVideoSpeed] = useState(1.0);
  const [submitting, setSubmitting] = useState(false);
  const [selectionError, setSelectionError] = useState('');
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState('');
  const [openNotice, setOpenNotice] = useState('');
  const startController = useRef(null);
  const openController = useRef(null);

  useEffect(() => () => {
    startController.current?.abort();
    openController.current?.abort();
  }, []);

  const taskType = taskStatus.task_type;
  const purpose = tool?.purpose;
  const isHomeworkList = taskType === 'homework_list';
  const isHomeworkTask = taskType === 'homework';
  const isSelectionStage = taskType === 'catalog' || isHomeworkList;
  const durationTask = purpose === 'video_time' || purpose === 'read_time';
  const durationId = purpose === 'read_time' ? 'read-minutes' : 'video-minutes';
  const StartIcon = isHomeworkList ? ClipboardEdit : purpose === 'video_time' ? MonitorPlay : purpose === 'read_time' ? BookOpen : Download;
  const rawResources = tool?.resources;
  const rawResults = tool?.results;
  const rawCourseIds = tool?.course_ids;
  const resources = useMemo(() => {
    const raw = Array.isArray(rawResources) ? rawResources : [];
    if (isHomeworkList) return raw;
    if (purpose === 'video_time') return raw.filter((item) => item.kind === 'video' || item.kind === 'audio');
    if (purpose === 'read_time') return raw.filter((item) => item.kind === 'read' || item.kind === 'document');
    return raw;
  }, [rawResources, purpose, isHomeworkList]);
  const results = useMemo(() => (Array.isArray(rawResults) ? rawResults : []), [rawResults]);
  const courseIds = useMemo(
    () => new Set((Array.isArray(rawCourseIds) ? rawCourseIds : []).map(String)),
    [rawCourseIds],
  );
  const available = useCallback((resource) => typeof resource.id === 'string' && !!resource.id
    && courseIds.has(String(resource.course_id))
    && (isHomeworkList
      ? resource.doable === true
      : purpose === 'video_time'
        ? resource.watchable === true
        : purpose === 'read_time'
          ? resource.readable === true
          : purpose === 'download' && resource.downloadable === true), [courseIds, purpose, isHomeworkList]);
  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const selected = useMemo(
    () => resources.filter((resource) => selectedIdSet.has(resource.id) && available(resource)),
    [resources, selectedIdSet, available],
  );
  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return resources.filter((resource) => {
      const matchesKind = isHomeworkList || kind === 'all' || resource.kind === kind;
      if (!matchesKind) return false;
      if (!needle) return true;
      const searchText = [resource.name, resource.title, resource.course_title, resource.chapter_title, resource.status, resource.deadline].filter(Boolean).join(' ').toLowerCase();
      return searchText.includes(needle);
    });
  }, [resources, kind, query, isHomeworkList]);
  const isVideoFullMode = purpose === 'video_time' && fullDuration;
  const minutesError = durationTask && !isVideoFullMode ? validateMinutes(minutes) : '';
  const ready = catalogReady && ['completed', 'partial'].includes(taskStatus.status);
  const busy = starting || submitting;
  const canSelect = ready && !busy && !disabled;
  const canStart = canSelect && !!onStartStudy && validTaskId(taskId) && selected.length > 0 && !minutesError;
  const hasDownloads = results.some((result) => result.status === 'completed' && result.path);
  const canOpen = taskType === 'download' && !!tool?.output_dir && hasDownloads && !!username && validTaskId(taskId) && !disabled;

  const handleStart = async () => {
    if (!canStart || startController.current) return;
    const controller = new AbortController();
    startController.current = controller;
    setSubmitting(true);
    setSelectionError('');
    try {
      await onStartStudy(isHomeworkList ? {
        task_type: 'homework',
        course_list: [...new Set(selected.map((resource) => String(resource.course_id)))],
        tool_options: {
          source_task_id: taskId,
          homework_ids: selected.map((resource) => resource.id),
        },
      } : {
        task_type: purpose,
        course_list: [...new Set(selected.map((resource) => String(resource.course_id)))],
        tool_options: {
          source_task_id: taskId,
          resource_ids: selected.map((resource) => resource.id),
          ...(isVideoFullMode
            ? { mode: 'full', speed: videoSpeed }
            : durationTask
              ? { minutes: Number(minutes) }
              : {}),
          ...(purpose === 'download' ? { download_dir: loadDownloadDir() } : {}),
        },
      });
    } catch (error) {
      if (!controller.signal.aborted) setSelectionError(error?.response?.data?.msg || error?.message || '启动任务失败，请重试');
    } finally {
      if (!controller.signal.aborted && startController.current === controller) {
        startController.current = null;
        setSubmitting(false);
      }
    }
  };

  const handleOpen = async () => {
    if (!canOpen || openController.current) return;
    const controller = new AbortController();
    openController.current = controller;
    setOpening(true);
    setOpenError('');
    setOpenNotice('');
    try {
      const response = await api.post(`/task/${encodeURIComponent(taskId)}/open-downloads`, { username }, { signal: controller.signal });
      if (controller.signal.aborted || openController.current !== controller) return;
      if (!response.data.status) throw new Error(response.data.msg || '无法打开下载目录');
      setOpenNotice('已打开下载目录');
    } catch (error) {
      if (!controller.signal.aborted && openController.current === controller) {
        setOpenError(`打开下载目录失败：${error?.response?.data?.msg || error?.message || '请重试'}`);
      }
    } finally {
      if (!controller.signal.aborted && openController.current === controller) {
        openController.current = null;
        setOpening(false);
      }
    }
  };

  return (
    <>
      <section className={sectionCls} aria-label="工具执行进度">
        <h2 className="mb-4 text-[15px] font-semibold">{taskStatus.task_label || courseToolLabels[taskType]}执行进度</h2>
        {(isHomeworkList || isHomeworkTask) && (
          <div role="note" className="mb-4 flex items-start gap-2.5 rounded-lg border border-warning/30 bg-warning/10 px-3.5 py-2.5 text-xs leading-relaxed text-ink">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning-ink" aria-hidden="true" />
            <p className="font-medium">独立作业是否自动提交受「答题设置 → 自动提交答题」统一调控。</p>
          </div>
        )}
        <UnitProgress label="累计进度" completed={tool?.completed_units ?? 0} total={tool?.total_units} unit={tool?.unit} />
        {tool?.current && (
          <div className="mt-4 rounded-lg bg-soft/60 p-4">
            <UnitProgress label={tool.current.name || '当前条目'} completed={tool.current.completed ?? 0} total={tool.current.total} unit={tool.current.unit || tool.unit} />
          </div>
        )}
        {taskType === 'download' && (
          <div className="mt-5 space-y-3 border-t border-line pt-4">
            {tool?.output_dir && <p className="break-all text-xs text-faint">下载目录：{tool.output_dir}</p>}
            <Button variant="outline" onClick={handleOpen} disabled={!canOpen || opening}>
              {opening ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <FolderOpen className="h-4 w-4" aria-hidden="true" />}
              {opening ? '正在打开' : '打开下载目录'}
            </Button>
            {!hasDownloads && <p className="text-xs text-faint">文件保存完成后可打开下载目录。</p>}
            {openError && <p role="alert" className="rounded-lg bg-danger/5 px-3 py-2 text-sm text-danger">{openError}</p>}
            {openNotice && <p role="status" className="text-xs text-success-ink">{openNotice}</p>}
          </div>
        )}
      </section>

      {isSelectionStage && (
        <section id="resource-selection" tabIndex={-1} className={`${sectionCls} focus:outline-none focus-visible:ring-4 focus-visible:ring-brand/15`} aria-label={isHomeworkList ? '作业选择' : '资源选择'}>
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <h2 className="flex items-center gap-2 text-[15px] font-semibold">
              {isHomeworkList ? <ClipboardEdit className="h-4 w-4 text-brand" aria-hidden="true" /> : <FileText className="h-4 w-4 text-brand" aria-hidden="true" />}
              {isHomeworkList ? '独立作业列表' : purpose === 'video_time' ? '视频列表' : purpose === 'read_time' ? '阅读列表' : '资源列表'}
            </h2>
            <span className="text-xs text-faint tnum">已选 {selected.length} / 共 {resources.length}</span>
          </div>
          <p className="mb-4 text-xs leading-relaxed text-faint">
            {ready
              ? taskStatus.status === 'partial'
                ? resources.length
                  ? isHomeworkList
                    ? '部分课程作业读取失败，可选择已读取的待做作业继续；详情见执行结果和日志。'
                    : '部分资源读取失败或超出单次载入上限，可选择已读取的资源继续；详情见执行结果和日志。'
                  : isHomeworkList
                    ? '部分课程读取失败且未找到可用作业；详情见执行结果和日志。'
                    : '部分课程读取失败且未找到可用资源；详情见执行结果和日志。'
                : isHomeworkList
                  ? '请勾选需要处理的待做作业；已提交、已过期或未开放的作业已自动禁用。'
                  : '请勾选需要处理的资源。'
              : ['completed', 'partial'].includes(taskStatus.status)
                ? (isHomeworkList ? '正在获取最终作业列表…' : '正在获取最终资源列表…')
                : isTerminalStatus(taskStatus.status)
                  ? (isHomeworkList ? '本次读取未完成，请返回课程选择重新读取。' : '本次读取未完成，请返回课程选择重新读取。')
                  : (isHomeworkList ? '正在读取独立作业，请等待任务结束后选择。' : '正在读取资源，请等待任务结束后选择。')}
          </p>
              {purpose === 'video_time' && <p className="mb-4 text-xs leading-relaxed text-faint">先勾选音视频，再选择自定义增加时长（超出原片长度后从头继续）或按原片时长完整播放 1 遍。</p>}
              {purpose === 'read_time' && <p className="mb-4 text-xs leading-relaxed text-faint">先勾选阅读任务或文档并设置每项增加的阅读时长，开始后按实际时间每 30 秒上报心跳，平台统计可能次日更新。</p>}
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <div className="relative min-w-40 flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-faint" aria-hidden="true" />
              <Input type="search" aria-label={isHomeworkList ? '搜索作业' : '搜索资源'} placeholder={isHomeworkList ? '搜索作业名称、课程或状态' : '搜索名称、课程或章节'} value={query} onChange={(event) => setQuery(event.target.value)} className="pl-9" />
            </div>
            {purpose === 'download' && (
              <Select aria-label="资源类型" value={kind} onChange={(event) => setKind(event.target.value)} className="w-auto">
                <option value="all">全部类型</option>
                {Object.entries(kinds).filter(([value]) => value !== 'homework').map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </Select>
            )}
          </div>
          <div className="mb-2 flex gap-2">
            <Button variant="ghost" size="sm" disabled={!canSelect || !filtered.some(available)} onClick={() => setSelectedIds((previous) => [...new Set([...previous, ...filtered.filter(available).map((resource) => resource.id)])])}>全选当前列表</Button>
            <Button variant="ghost" size="sm" disabled={!canSelect || !selected.length} onClick={() => setSelectedIds([])}>清空选择</Button>
          </div>
          <ul className="max-h-[32rem] divide-y divide-line overflow-y-auto rounded-lg border border-line">
            {filtered.map((resource) => {
              const usable = available(resource);
              return (
                <li key={resource.id}>
                  <label className={`flex items-start gap-3 p-3.5 ${canSelect && usable ? 'cursor-pointer hover:bg-soft' : 'text-faint'}`}>
                    <input
                      type="checkbox" aria-label={isHomeworkList ? `选择作业 ${resource.name}` : `选择资源 ${resource.name}`}
                      checked={selectedIdSet.has(resource.id) && usable}
                      disabled={!canSelect || !usable}
                      onChange={(event) => setSelectedIds((previous) => event.target.checked ? [...new Set([...previous, resource.id])] : previous.filter((id) => id !== resource.id))}
                      className="mt-0.5 h-4 w-4 shrink-0 rounded accent-brand focus-visible:ring-4 focus-visible:ring-brand/15"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block break-words text-sm font-medium">{resource.name}</span>
                      {isHomeworkList ? (
                        <>
                          <span className="mt-1 block text-xs text-faint">
                            {resource.course_title}
                            {resource.status && ` · ${resource.status}`}
                            {resource.deadline && ` · ${resource.deadline}`}
                          </span>
                          <span className="mt-1 block text-xs text-faint">
                            {usable
                              ? '可求解并暂存（不会自动交卷）'
                              : resource.expired
                                ? '已过期 / 已截止'
                                : resource.submitted
                                  ? '已提交，无需暂存'
                                  : resource.not_started
                                    ? '尚未开放'
                                    : '暂不可作答'}
                          </span>
                        </>
                      ) : (
                        <>
                          <span className="mt-1 block text-xs text-faint">{resource.course_title} · {resource.chapter_title}</span>
                          <span className="mt-1 block text-xs text-faint">
                            {kinds[resource.kind] || '资源'}
                            {resource.duration != null && ` · ${formatToolAmount(resource.duration, '秒')}`}
                            {!usable && (durationTask ? ' · 不可累计时长' : ' · 不可下载')}
                          </span>
                        </>
                      )}
                    </span>
                  </label>
                </li>
              );
            })}
            {!filtered.length && (
              <li className="p-8 text-center text-sm text-faint">
                {resources.length
                  ? (isHomeworkList ? '没有匹配的作业' : '没有匹配的资源')
                  : ready
                    ? isHomeworkList
                      ? '未找到独立作业，请查看执行结果或选择其他课程。'
                      : purpose === 'read_time'
                        ? '未找到可用阅读资源，可查看执行结果、选择其他课程，或返回使用“按章节链接”方式。'
                        : '未找到可用资源，请查看执行结果或选择其他课程。'
                    : (isHomeworkList ? '暂无作业' : '暂无资源')}
              </li>
            )}
          </ul>

          {durationTask && (
            <div className="mt-5 space-y-3">
              {purpose === 'video_time' && (
                <div className="rounded-xl border border-line bg-soft/50 p-3.5 space-y-2">
                  <label
                    htmlFor="video-full-duration"
                    className="flex cursor-pointer items-center gap-2 text-[13px] font-medium text-ink"
                  >
                    <input
                      id="video-full-duration"
                      type="checkbox"
                      className="h-4 w-4 accent-brand"
                      checked={fullDuration}
                      disabled={!canSelect}
                      onChange={(event) => setFullDuration(event.target.checked)}
                    />
                    按原片时长完整播放（强制刷满 1 遍）
                  </label>
                  <p className="text-xs leading-relaxed text-faint">
                    开启后将忽略自定义分钟数，对所选音视频（含非任务点与已通过项）逐一从 0 秒起完整播放至结束。
                  </p>
                </div>
              )}

              {isVideoFullMode ? (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <Label htmlFor="video-list-speed">播放倍速</Label>
                    <span className="font-mono text-xs font-medium text-brand tnum">
                      {videoSpeed.toFixed(1)}x
                    </span>
                  </div>
                  <input
                    id="video-list-speed"
                    type="range"
                    min="1"
                    max="2"
                    step="0.1"
                    value={videoSpeed}
                    disabled={!canSelect}
                    onChange={(event) => setVideoSpeed(parseFloat(event.target.value))}
                    className="h-1.5 w-full cursor-pointer appearance-none rounded-full bg-line accent-brand focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-brand/15"
                  />
                  <p className="text-xs text-faint">范围 1.0–2.0。按原片完整时长模拟播放，不会跳过已完成项。</p>
                </div>
              ) : (
                <div className="space-y-1.5">
                  <Label htmlFor={durationId}>{purpose === 'read_time' ? '每项增加阅读时长（分钟）' : '每个视频增加时长（分钟）'}</Label>
                  <Input
                    id={durationId}
                    type="number"
                    inputMode="decimal"
                    min="0.1"
                    max="1440"
                    step="any"
                    value={minutes}
                    disabled={!canSelect}
                    onChange={(event) => setMinutes(event.target.value)}
                    aria-invalid={!!minutesError}
                    aria-describedby={`${durationId}-hint`}
                    className={cn(numberInputCls, minutesError && invalidInputCls)}
                  />
                  <p id={`${durationId}-hint`} role={minutesError ? 'alert' : undefined} className={`text-xs ${minutesError ? 'text-danger' : 'text-faint'}`}>
                    {minutesError || (purpose === 'read_time'
                      ? '范围 0.1–1440 分钟。按实际时间每 30 秒上报一次心跳，平台统计可能次日更新。'
                      : '范围 0.1–1440 分钟。按实际时间运行，超出视频长度后从头继续。')}
                  </p>
                </div>
              )}
            </div>
          )}
          <div className="mt-5 flex flex-wrap items-center gap-3">
            <Button onClick={handleStart} disabled={!canStart}>
              {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <StartIcon className="h-4 w-4" aria-hidden="true" />}
              {busy ? '任务启动中' : isHomeworkList ? '开始求解并暂存' : isVideoFullMode ? '开始强制刷满时长' : purpose === 'video_time' ? '开始累计时长' : purpose === 'read_time' ? '开始累计阅读时长' : '下载所选资源'}
            </Button>
            {!selected.length && <p className="text-xs text-faint">{isHomeworkList ? '请至少勾选一项待做作业' : '请至少勾选一项可用资源'}</p>}
          </div>
          {(startError || selectionError) && <p role="alert" className="mt-3 rounded-lg bg-danger/5 px-3 py-2 text-sm text-danger">{startError || selectionError}</p>}
        </section>
      )}

      {results.length > 0 && (
        <section className={sectionCls} aria-label="工具执行结果">
          <h2 className="mb-4 text-[15px] font-semibold">执行结果</h2>
          <ul className="divide-y divide-line">
            {results.map((result, index) => (
              <li key={`${result.id || index}-${index}`} className="space-y-2 py-3 first:pt-0 last:pb-0">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="break-words text-sm font-medium">{result.name}</p>
                    <p className="mt-0.5 text-xs text-faint">{result.course_title}</p>
                  </div>
                  <span className={`shrink-0 text-xs ${result.status === 'error' ? 'text-danger' : result.status === 'completed' ? 'text-success-ink' : 'text-warning-ink'}`}>{resultLabels[result.status] || result.status}</span>
                </div>
                {result.message && <p className={`whitespace-pre-wrap text-xs leading-relaxed ${result.status === 'error' ? 'text-danger' : 'text-body'}`}>{result.message}</p>}
                {taskType === 'visits' && (
                  <dl className="grid gap-2 rounded-lg bg-soft p-3 text-xs sm:grid-cols-3">
                    <div><dt className="text-faint">已提交次数</dt><dd className="mt-1 font-medium tnum">{formatToolAmount(result.submitted, '次')}</dd></div>
                    <div><dt className="text-faint">平台次数（开始）</dt><dd className="mt-1 font-medium tnum">{result.before == null ? '不可用' : formatToolAmount(result.before, '次')}</dd></div>
                    <div><dt className="text-faint">平台次数（结束）</dt><dd className="mt-1 font-medium tnum">{result.after == null ? '不可用' : formatToolAmount(result.after, '次')}</dd></div>
                  </dl>
                )}
                {result.seconds != null && <p className="text-xs text-body tnum">已记录时长：{formatToolAmount(result.seconds, '秒')}</p>}
                {result.bytes != null && <p className="text-xs text-body tnum">已保存：{formatToolAmount(result.bytes, '字节')}</p>}
                {result.path && <p className="break-all text-xs text-faint">{result.path}</p>}
                {isHomeworkTask && result.total_questions != null && (
                  <div className="space-y-1 rounded-lg bg-soft p-3 text-xs text-body">
                    <p className="font-medium tnum">
                      暂存统计：{result.solved_count ?? 0} / {result.total_questions} 题
                      {result.saved ? '（已暂存，未交卷）' : '（未暂存）'}
                    </p>
                    {Array.isArray(result.unsupported_numbers) && result.unsupported_numbers.length > 0 && (
                      <p className="text-warning-ink">暂不支持题型（需人工补答）：第 {result.unsupported_numbers.join('、')} 题</p>
                    )}
                    {Array.isArray(result.undecodable_numbers) && result.undecodable_numbers.length > 0 && (
                      <p className="text-warning-ink">加密字体未解码（需人工补答）：第 {result.undecodable_numbers.join('、')} 题</p>
                    )}
                    {Array.isArray(result.unanswered_numbers) && result.unanswered_numbers.length > 0 && (
                      <p className="text-warning-ink">未解答题号（需人工补答）：第 {result.unanswered_numbers.join('、')} 题</p>
                    )}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

// Account/task changes must discard selections and cancel in-flight folder actions.
const CourseToolProgress = memo(function CourseToolProgress(props) {
  return <CourseToolContent key={`${props.username || ''}:${props.taskId}`} {...props} />;
});

export default CourseToolProgress;
