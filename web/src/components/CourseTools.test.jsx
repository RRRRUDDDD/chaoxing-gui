import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../App';
import api from '../api/axios';
import { sessionStore } from '../lib/sessionStore';
import { loginLabels, startStudyLabel } from '../lib/uiText';
import CourseSelection from './CourseSelection';
import StudyProgress from './StudyProgress';
import CourseToolProgress from './CourseToolProgress';

vi.mock('../api/axios', () => ({ default: { get: vi.fn(), post: vi.fn() } }));

const account = { username: 'alice', password: '', use_cookies: true };
const courses = [{ courseId: 'one', title: '模拟课程一' }, { courseId: 'two', title: '模拟课程二' }];
const resources = [
  { id: 'video-one', course_id: 'one', course_title: '模拟课程一', chapter_id: 'chapter-one', chapter_title: '第一章', name: '课程视频', kind: 'video', watchable: true, downloadable: true, readable: false, duration: 20 },
  { id: 'document-one', course_id: 'one', course_title: '模拟课程一', chapter_id: 'chapter-one', chapter_title: '第一章', name: '课程讲义', kind: 'document', watchable: false, downloadable: true, readable: true },
  { id: 'read-one', course_id: 'one', course_title: '模拟课程一', chapter_id: 'chapter-one', chapter_title: '第一章', name: '课程阅读', kind: 'read', watchable: false, downloadable: false, readable: true },
  { id: 'video-two', course_id: 'two', course_title: '模拟课程二', chapter_id: 'chapter-two', chapter_title: '第二章', name: '补充视频', kind: 'video', watchable: true, downloadable: true, readable: false, duration: 60 },
  { id: 'locked', course_id: 'two', course_title: '模拟课程二', chapter_id: 'chapter-two', chapter_title: '第二章', name: '不可用视频', kind: 'video', watchable: false, downloadable: false, readable: false },
];
const ok = (data) => ({ data: { status: true, data } });
const logPage = () => ({ data: { status: true, data: [], next_cursor: 0, truncated: false } });
const catalogState = (status = 'completed') => ({ status, task_type: 'catalog', task_label: '资源读取', progress: 2, total: 2 });
const catalogTool = (purpose = 'download') => ({ purpose, course_ids: ['one', 'two'], resources, results: [], completed_units: 2, total_units: 2, unit: '章节', current: null });
const downloadTool = () => ({
  purpose: 'download', course_ids: ['one'], resources: [], completed_units: 1024, total_units: 2048, unit: '字节',
  current: { name: '下载课程讲义', completed: 1024, total: null, unit: '字节' },
  output_dir: 'E:\\fixture-downloads\\download-task',
  results: [{ id: 'document-one', name: '课程讲义', course_title: '模拟课程一', status: 'completed', message: '保存完成', bytes: 1024, path: 'E:\\fixture-downloads\\download-task\\讲义.pdf' }],
});
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

function selectionServices(config = {}) {
  api.get.mockImplementation(async (url) => {
    if (url === '/config') return ok(config);
    throw new Error(`Unexpected GET ${url}`);
  });
  api.post.mockImplementation(async (url, body) => {
    if (url === '/courses') return ok(courses);
    if (url === '/login') return ok({ username: body.username });
    if (url === '/config') return ok({});
    throw new Error(`Unexpected POST ${url}`);
  });
}

function progressServices(status, tool) {
  api.get.mockImplementation(async (url) => {
    if (url.endsWith('/details')) return ok({ courses: [], active_jobs: {}, tool });
    if (url.startsWith('/logs/')) return logPage();
    return ok(status);
  });
}

async function manualLogin(username) {
  fireEvent.change(await screen.findByLabelText(loginLabels.phone), { target: { value: username } });
  fireEvent.change(screen.getByLabelText(loginLabels.password), { target: { value: 'mock-password' } });
  fireEvent.click(screen.getByRole('button', { name: loginLabels.submit }));
  await screen.findByText(username);
  await screen.findByRole('button', { name: startStudyLabel });
}

async function logoutViaAccountMenu() {
  const trigger = await screen.findByRole('button', { name: '账号菜单' });
  fireEvent.keyDown(trigger, { key: 'Enter' });
  const logoutItem = await screen.findByText('退出登录');
  fireEvent.click(logoutItem);
}

beforeEach(async () => {
  await sessionStore.clear();
  localStorage.clear();
  window.history.replaceState({}, '', '/');
  window.matchMedia = vi.fn(() => ({ matches: true }));
  api.get.mockReset();
  api.post.mockReset();
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe('course tool configuration', () => {
  it('defaults to automatic study, requires an explicit course choice and sends numeric visits options', async () => {
    selectionServices();
    const start = vi.fn();
    render(<CourseSelection userInfo={account} onStartStudy={start} />);
    await screen.findByRole('button', { name: /模拟课程一/ });
    expect(screen.getByRole('radio', { name: '自动学习' }).checked).toBe(true);
    expect(screen.getByRole('button', { name: startStudyLabel }).disabled).toBe(true);
    fireEvent.click(screen.getByRole('radio', { name: '学习次数' }));
    expect(screen.getByRole('button', { name: '开始提交次数' }).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: /模拟课程一/ }));
    fireEvent.change(screen.getByLabelText('每门课程提交次数'), { target: { value: '12' } });
    fireEvent.change(screen.getByLabelText('提交间隔（秒）'), { target: { value: '5' } });
    fireEvent.click(screen.getByRole('button', { name: '开始提交次数' }));
    expect(start).toHaveBeenCalledExactlyOnceWith({ task_type: 'visits', course_list: ['one'], tool_options: { count: 12, interval: 5 } });
    fireEvent.click(screen.getByRole('radio', { name: '自动学习' }));
    expect(screen.getByLabelText('播放倍速')).toBeTruthy();
  });

  it('disables visits with empty, fractional or out-of-range options without coercing them to defaults', async () => {
    selectionServices({ selectedCoursesByAccount: { alice: ['one'] } });
    const start = vi.fn();
    render(<CourseSelection userInfo={account} onStartStudy={start} />);
    fireEvent.click(await screen.findByRole('radio', { name: '学习次数' }));
    for (const [label, values, valid] of [
      ['每门课程提交次数', ['', '0', '-1', '1001', '1.5'], '1000'],
      ['提交间隔（秒）', ['', '0', '3601', '2.5'], '3600'],
    ]) {
      for (const value of values) {
        fireEvent.change(screen.getByLabelText(label), { target: { value } });
        const button = screen.getByRole('button', { name: '开始提交次数' });
        expect(button.disabled).toBe(true);
        expect(screen.getByLabelText(label).getAttribute('aria-invalid')).toBe('true');
        fireEvent.click(button);
      }
      fireEvent.change(screen.getByLabelText(label), { target: { value: valid } });
    }
    expect(start).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '开始提交次数' }));
    expect(start.mock.lastCall[0].tool_options).toEqual({ count: 1000, interval: 3600 });
  });

  it.each([
    ['video_time', '视频时长', '读取视频列表'],
    ['read_time', '阅读时长', '读取阅读列表'],
    ['download', '资源下载', '读取资源列表'],
  ])('starts a %s catalog for the selected courses', async (purpose, choice, label) => {
    selectionServices();
    const start = vi.fn();
    render(<CourseSelection userInfo={account} onStartStudy={start} />);
    fireEvent.click(await screen.findByRole('radio', { name: choice }));
    expect(screen.getByRole('button', { name: label }).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: /模拟课程二/ }));
    fireEvent.click(screen.getByRole('button', { name: label }));
    expect(start).toHaveBeenCalledExactlyOnceWith({ task_type: 'catalog', course_list: ['two'], tool_options: { purpose } });
  });

  it('starts video_time full_course mode directly without a catalog step', async () => {
    selectionServices();
    const start = vi.fn();
    render(<CourseSelection userInfo={account} onStartStudy={start} />);
    fireEvent.click(await screen.findByRole('radio', { name: '视频时长' }));
    fireEvent.click(screen.getByRole('radio', { name: '强制刷满全课' }));
    expect(screen.getByRole('note').textContent).toContain('耗时提示');
    const button = screen.getByRole('button', { name: '开始强制刷满时长' });
    expect(button.disabled).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: /模拟课程一/ }));
    fireEvent.change(screen.getByLabelText('播放倍速'), { target: { value: '1.5' } });
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    expect(start).toHaveBeenCalledExactlyOnceWith({
      task_type: 'video_time',
      course_list: ['one'],
      tool_options: { mode: 'full_course', speed: 1.5 },
    });
  });

  it('starts read_time directly from studentstudy URLs without requiring a selected course', async () => {
    selectionServices();
    const start = vi.fn();
    render(<CourseSelection userInfo={account} onStartStudy={start} />);
    fireEvent.click(await screen.findByRole('radio', { name: '阅读时长' }));
    fireEvent.click(screen.getByRole('radio', { name: '按章节链接' }));
    const button = screen.getByRole('button', { name: '开始累计阅读时长' });
    expect(button.disabled).toBe(true);

    const url1 = 'https://mooc1-2.chaoxing.com/mooc-ans/mycourse/studentstudy?chapterId=1028809632&courseId=254871694&clazzid=150302330&enc=294d6c3da667ef7473a6a70d342d997c&mooc2=1';
    const url2 = 'https://mooc1.chaoxing.com/mycourse/studentstudy?chapterId=1218107929&courseId=266019740&clazzid=151748129&cpi=481751950&enc=1cce499397ac4d363336a4e2b931693b&mooc2=1';

    fireEvent.change(screen.getByLabelText('章节链接（有多条时每行一条）'), { target: { value: 'https://evil.example/mycourse/studentstudy?chapterId=1&courseId=2&clazzid=3' } });
    expect(button.disabled).toBe(true);

    fireEvent.change(screen.getByLabelText('章节链接（有多条时每行一条）'), { target: { value: `${url1}\n${url2}\n${url1}` } });
    fireEvent.change(screen.getByLabelText('每个链接增加阅读时长（分钟）'), { target: { value: '15' } });
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    expect(start).toHaveBeenCalledExactlyOnceWith({
      task_type: 'read_time',
      course_list: [],
      tool_options: { urls: [url1, url2], minutes: 15 },
    });
  });

  it('configures the download directory on the course page before reading resources', async () => {
    selectionServices();
    render(<CourseSelection userInfo={account} onStartStudy={vi.fn()} />);
    fireEvent.click(await screen.findByRole('radio', { name: '资源下载' }));
    expect(screen.getByLabelText('下载目录').value).toBe('D:\\Download');
    const pick = screen.getByRole('button', { name: '选择' });
    expect(pick.disabled).toBe(true);
    expect(pick.getAttribute('title')).toContain('桌面版');
    fireEvent.change(screen.getByLabelText('下载目录'), { target: { value: ' E:\\CourseFiles ' } });
    // 输入过程不落盘，失焦时才保存。
    expect(localStorage.getItem('chaoxing_download_dir')).toBeNull();
    fireEvent.blur(screen.getByLabelText('下载目录'));
    expect(localStorage.getItem('chaoxing_download_dir')).toBe('E:\\CourseFiles');
    // 清空并失焦后回填默认目录，保持所见即所得。
    fireEvent.change(screen.getByLabelText('下载目录'), { target: { value: '   ' } });
    fireEvent.blur(screen.getByLabelText('下载目录'));
    expect(screen.getByLabelText('下载目录').value).toBe('D:\\Download');
  });

  it('resets tool configuration and courses when the account changes', async () => {
    selectionServices();
    const view = render(<CourseSelection userInfo={account} onStartStudy={vi.fn()} />);
    fireEvent.click(await screen.findByRole('radio', { name: '学习次数' }));
    fireEvent.change(screen.getByLabelText('每门课程提交次数'), { target: { value: '44' } });
    fireEvent.click(screen.getByRole('button', { name: /模拟课程一/ }));
    view.rerender(<CourseSelection userInfo={{ ...account, username: 'bob' }} onStartStudy={vi.fn()} />);
    await screen.findByRole('button', { name: /模拟课程一/ });
    expect(screen.getByRole('radio', { name: '自动学习' }).checked).toBe(true);
    expect(screen.getByRole('button', { name: startStudyLabel }).disabled).toBe(true);
    fireEvent.click(screen.getByRole('radio', { name: '学习次数' }));
    expect(screen.getByLabelText('每门课程提交次数').value).toBe('10');
  });
});

describe('resource selection and task results', () => {
  it('starts only explicitly selected resources and keeps hidden selections through search and filtering', async () => {
    progressServices(catalogState(), catalogTool());
    const start = vi.fn();
    render(<StudyProgress taskId="catalog-task" username="alice" onStartStudy={start} />);
    await screen.findByRole('checkbox', { name: '选择资源 课程讲义' });
    expect(screen.getAllByRole('checkbox', { name: /^选择资源/ }).every((checkbox) => !checkbox.checked)).toBe(true);
    expect(screen.getByRole('button', { name: '下载所选资源' }).disabled).toBe(true);
    expect(screen.getByRole('checkbox', { name: '选择资源 不可用视频' }).disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: '选择资源 课程讲义' }));
    fireEvent.change(screen.getByLabelText('搜索资源'), { target: { value: '第二章' } });
    fireEvent.change(screen.getByLabelText('资源类型'), { target: { value: 'video' } });
    fireEvent.click(screen.getByRole('button', { name: '全选当前列表' }));
    expect(screen.getByRole('checkbox', { name: '选择资源 补充视频' }).checked).toBe(true);
    expect(screen.getByRole('checkbox', { name: '选择资源 不可用视频' }).checked).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '下载所选资源' }));
    await waitFor(() => expect(start).toHaveBeenCalledOnce());
    expect(start.mock.lastCall[0]).toEqual({ task_type: 'download', course_list: ['one', 'two'], tool_options: { source_task_id: 'catalog-task', resource_ids: ['document-one', 'video-two'], download_dir: 'D:\\Download' } });
    await waitFor(() => expect(screen.queryByRole('button', { name: '任务启动中' })).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: '清空选择' }));
    expect(screen.getByRole('button', { name: '下载所选资源' }).disabled).toBe(true);
  });

  it('starts downloads into the directory configured on the course page', async () => {
    localStorage.setItem('chaoxing_download_dir', 'E:\\CourseFiles');
    progressServices(catalogState(), catalogTool());
    const start = vi.fn();
    render(<StudyProgress taskId="catalog-task" username="alice" onStartStudy={start} />);
    await screen.findByRole('checkbox', { name: '选择资源 课程讲义' });
    expect(screen.queryByLabelText('下载目录')).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: '选择资源 课程讲义' }));
    fireEvent.click(screen.getByRole('button', { name: '下载所选资源' }));
    await waitFor(() => expect(start).toHaveBeenCalledOnce());
    expect(start.mock.lastCall[0].tool_options.download_dir).toBe('E:\\CourseFiles');
  });

  it('validates video minutes and supports targets shorter than a minute', async () => {
    progressServices(catalogState(), catalogTool('video_time'));
    const start = vi.fn();
    render(<StudyProgress taskId="videos" username="alice" onStartStudy={start} />);
    fireEvent.click(await screen.findByRole('checkbox', { name: '选择资源 课程视频' }));
    expect(screen.queryByText('课程讲义')).toBeNull();
    for (const value of ['', '0', '-1', '0.05', '1441']) {
      fireEvent.change(screen.getByLabelText('每个视频增加时长（分钟）'), { target: { value } });
      expect(screen.getByRole('button', { name: '开始累计时长' }).disabled).toBe(true);
      fireEvent.click(screen.getByRole('button', { name: '开始累计时长' }));
    }
    expect(start).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('每个视频增加时长（分钟）'), { target: { value: '0.1' } });
    fireEvent.click(screen.getByRole('button', { name: '开始累计时长' }));
    await waitFor(() => expect(start).toHaveBeenCalledExactlyOnceWith({ task_type: 'video_time', course_list: ['one'], tool_options: { source_task_id: 'videos', resource_ids: ['video-one'], minutes: 0.1 } }));
  });

  it('includes watchable audio items and starts video_time in full-duration mode with speed', async () => {
    const mediaTool = {
      ...catalogTool('video_time'),
      resources: [
        ...resources,
        { id: 'audio-one', course_id: 'one', course_title: '模拟课程一', chapter_id: 'chapter-one', chapter_title: '第一章', name: '课程音频', kind: 'audio', watchable: true, downloadable: true, readable: false, duration: 45 },
      ],
    };
    progressServices(catalogState(), mediaTool);
    const start = vi.fn();
    render(<StudyProgress taskId="videos" username="alice" onStartStudy={start} />);
    fireEvent.click(await screen.findByRole('checkbox', { name: '选择资源 课程音频' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '按原片时长完整播放（强制刷满 1 遍）' }));
    expect(screen.queryByLabelText('每个视频增加时长（分钟）')).toBeNull();
    fireEvent.change(screen.getByLabelText('播放倍速'), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: '开始强制刷满时长' }));
    await waitFor(() => expect(start).toHaveBeenCalledExactlyOnceWith({
      task_type: 'video_time',
      course_list: ['one'],
      tool_options: { mode: 'full', source_task_id: 'videos', resource_ids: ['audio-one'], speed: 2 },
    }));
  });

  it('filters read_time catalog to read and document resources and starts read_time', async () => {
    progressServices(catalogState(), catalogTool('read_time'));
    const start = vi.fn();
    render(<StudyProgress taskId="reads" username="alice" onStartStudy={start} />);
    fireEvent.click(await screen.findByRole('checkbox', { name: '选择资源 课程阅读' }));
    expect(screen.queryByText('课程视频')).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: '选择资源 课程讲义' }));
    fireEvent.change(screen.getByLabelText('每项增加阅读时长（分钟）'), { target: { value: '5' } });
    fireEvent.click(screen.getByRole('button', { name: '开始累计阅读时长' }));
    await waitFor(() => expect(start).toHaveBeenCalledExactlyOnceWith({
      task_type: 'read_time',
      course_list: ['one'],
      tool_options: { source_task_id: 'reads', resource_ids: ['document-one', 'read-one'], minutes: 5 },
    }));
  });

  it('waits for final details after a catalog becomes terminal and retains the stop lifecycle', async () => {
    vi.useFakeTimers();
    const finalDetails = deferred();
    let terminal = false;
    api.get.mockImplementation(async (url) => {
      if (url.endsWith('/details')) return terminal ? finalDetails.promise : ok({ tool: catalogTool() });
      if (url.startsWith('/logs/')) return logPage();
      return ok(catalogState(terminal ? 'completed' : 'running'));
    });
    const stop = vi.fn().mockResolvedValue(undefined);
    const start = vi.fn();
    render(<StudyProgress taskId="reading" username="alice" onStartStudy={start} onStop={stop} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByRole('checkbox', { name: '选择资源 课程视频' }).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '停止任务' }));
    expect(stop).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '确认停止任务' }));
    await act(async () => {});
    expect(stop).toHaveBeenCalledOnce();
    expect(screen.getByRole('button', { name: '停止任务' }).disabled).toBe(true);
    expect(screen.getByRole('button', { name: '下载所选资源' }).disabled).toBe(true);
    terminal = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(screen.getByText('正在获取最终资源列表…')).toBeTruthy();
    expect(screen.getByRole('checkbox', { name: '选择资源 课程视频' }).disabled).toBe(true);
    await act(async () => finalDetails.resolve(ok({ tool: catalogTool() })));
    expect(screen.getByRole('checkbox', { name: '选择资源 课程视频' }).disabled).toBe(false);
    expect(screen.queryByRole('button', { name: '停止任务' })).toBeNull();
    expect(start).not.toHaveBeenCalled();
  });

  it.each(['error', 'cancelled'])('does not launch from a %s catalog snapshot', async (status) => {
    progressServices(catalogState(status), catalogTool());
    render(<StudyProgress taskId="failed-catalog" username="alice" onStartStudy={vi.fn()} />);
    await screen.findByRole('checkbox', { name: '选择资源 课程视频' });
    expect(screen.getByRole('checkbox', { name: '选择资源 课程视频' }).disabled).toBe(true);
    expect(screen.getByRole('button', { name: '下载所选资源' }).disabled).toBe(true);
  });

  it('allows available resources in a partial catalog and displays failed scan results', async () => {
    const tool = catalogTool();
    tool.results = [{ id: 'failed-chapter', name: '第三章', course_title: '模拟课程一', status: 'error', message: '章节读取失败，请重新读取' }];
    progressServices(catalogState('partial'), tool);
    render(<StudyProgress taskId="partial-catalog" username="alice" onStartStudy={vi.fn()} />);
    fireEvent.click(await screen.findByRole('checkbox', { name: '选择资源 课程视频' }));
    expect(screen.getByRole('button', { name: '下载所选资源' }).disabled).toBe(false);
    expect(screen.getByText('章节读取失败，请重新读取')).toBeTruthy();
  });

  it('shows accurate empty-partial hint and non-expandable course status rows when chapters are empty', async () => {
    const tool = { ...catalogTool('read_time'), resources: [], results: [{ id: 'one', name: '模拟课程一', course_title: '模拟课程一', status: 'error', message: '课程读取失败' }] };
    api.get.mockImplementation(async (url) => {
      if (url.endsWith('/details')) return ok({ courses: [{ id: 'one', title: '模拟课程一', status: 'error', chapters: [] }], active_jobs: {}, tool });
      if (url.startsWith('/logs/')) return logPage();
      return ok(catalogState('partial'));
    });
    render(<StudyProgress taskId="empty-partial" username="alice" onStartStudy={vi.fn()} />);
    await screen.findByText('部分课程读取失败且未找到可用资源；详情见执行结果和日志。');
    expect(screen.getByText('未找到可用阅读资源，可查看执行结果、选择其他课程，或返回使用“按章节链接”方式。')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /模拟课程一/ })).toBeNull();
    expect(screen.getAllByText('失败').length).toBeGreaterThanOrEqual(2);
  });

  it('reports submitted visits separately from platform statistics and displays interrupted results', async () => {
    const status = { status: 'partial', task_type: 'visits', task_label: '学习次数', progress: 1, total: 2, error: '任务中断，请核对已完成次数后重新开始' };
    const tool = { completed_units: 3, total_units: 10, unit: '次', current: null, results: [{ id: 'one', name: '模拟课程一', course_title: '模拟课程一', status: 'completed', submitted: 3, before: 7, after: 8 }, { id: 'two', name: '模拟课程二', status: 'skipped', submitted: 0, before: null, after: null }] };
    progressServices(status, tool);
    render(<StudyProgress taskId="visits" username="alice" />);
    const resultsList = await screen.findByRole('region', { name: '工具执行结果' });
    expect(within(resultsList).getByText('3 次')).toBeTruthy();
    expect(within(resultsList).getByText('7 次')).toBeTruthy();
    expect(within(resultsList).getByText('8 次')).toBeTruthy();
    expect(within(resultsList).getAllByText('不可用')).toHaveLength(2);
    expect(screen.getByRole('alert').textContent).toContain('核对已完成次数');
    expect(screen.queryByText('章节统计')).toBeNull();
  });

  it('opens only the task download directory, blocks repeated clicks and shows retryable failures', async () => {
    const pending = deferred();
    api.post.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(ok({ path: 'ignored-server-path' }));
    progressServices({ status: 'completed', task_type: 'download', progress: 1, total: 1 }, downloadTool());
    render(<StudyProgress taskId="download-task" username="alice" />);
    const open = await screen.findByRole('button', { name: '打开下载目录' });
    await waitFor(() => expect(open.disabled).toBe(false));
    expect(screen.getByRole('progressbar', { name: '下载课程讲义' }).getAttribute('aria-valuenow')).toBeNull();
    expect(screen.getByText('1 KB / 未知')).toBeTruthy();
    fireEvent.click(open);
    expect(screen.getByRole('button', { name: '正在打开' }).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '正在打开' }));
    expect(api.post).toHaveBeenCalledOnce();
    expect(api.post.mock.lastCall).toEqual(['/task/download-task/open-downloads', { username: 'alice' }, { signal: expect.any(AbortSignal) }]);
    await act(async () => pending.reject({ response: { status: 500, data: { msg: '文件管理器启动失败' } } }));
    expect((await screen.findByRole('alert')).textContent).toContain('文件管理器启动失败');
    fireEvent.click(screen.getByRole('button', { name: '打开下载目录' }));
    await screen.findByText('已打开下载目录');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('cancels folder requests on account/task changes and unmount without showing late errors', async () => {
    const old = deferred();
    const newer = deferred();
    api.post.mockReturnValueOnce(old.promise).mockReturnValueOnce(newer.promise);
    const props = { taskStatus: { status: 'completed', task_type: 'download' }, tool: downloadTool() };
    const view = render(<CourseToolProgress {...props} taskId="old" username="alice" />);
    fireEvent.click(screen.getByRole('button', { name: '打开下载目录' }));
    const oldSignal = api.post.mock.lastCall[2].signal;
    view.rerender(<CourseToolProgress {...props} taskId="new" username="bob" />);
    expect(oldSignal.aborted).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '打开下载目录' }));
    const newSignal = api.post.mock.lastCall[2].signal;
    await act(async () => old.reject(new Error('old folder failure')));
    expect(screen.getByRole('button', { name: '正在打开' }).disabled).toBe(true);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(api.post.mock.lastCall[1]).toEqual({ username: 'bob' });
    view.unmount();
    expect(newSignal.aborted).toBe(true);
    await act(async () => newer.resolve(ok({})));
  });

  it('discards resource selections and ignores a failed start after task change', async () => {
    const old = deferred();
    const start = vi.fn().mockReturnValueOnce(old.promise);
    const props = { taskStatus: catalogState(), tool: catalogTool(), catalogReady: true, username: 'alice', onStartStudy: start };
    const view = render(<CourseToolProgress {...props} taskId="old" />);
    fireEvent.click(screen.getByRole('checkbox', { name: '选择资源 课程视频' }));
    fireEvent.click(screen.getByRole('button', { name: '下载所选资源' }));
    view.rerender(<CourseToolProgress {...props} taskId="new" />);
    await act(async () => old.reject(new Error('old start failure')));
    expect(screen.getAllByRole('checkbox', { name: /^选择资源/ }).every((checkbox) => !checkbox.checked)).toBe(true);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('button', { name: '下载所选资源' }).disabled).toBe(true);
  });
});

function appServices({ purpose = 'download', followup } = {}) {
  selectionServices({ selectedCoursesByAccount: { alice: ['one', 'two'], bob: ['one'] } });
  const selectionGet = api.get.getMockImplementation();
  const selectionPost = api.post.getMockImplementation();
  api.get.mockImplementation(async (url, options) => {
    if (url === '/config') return selectionGet(url, options);
    if (url === '/task/catalog-task') return ok(catalogState());
    if (url === '/task/catalog-task/details') return ok({ courses: [], tool: catalogTool(purpose) });
    if (url.endsWith('/details')) return ok({ courses: [], tool: { completed_units: 0, total_units: 1, unit: '秒', results: [] } });
    if (url.startsWith('/logs/')) return logPage();
    return ok({ status: 'running', task_type: purpose, progress: 0, total: 1 });
  });
  api.post.mockImplementation(async (url, body, options) => {
    if (url === '/start') {
      if (body.task_type === 'catalog') return ok({ task_id: 'catalog-task' });
      if (body.username === 'bob') return ok({ task_id: 'bob-task' });
      return followup ? followup(body, options) : ok({ task_id: 'next-task' });
    }
    if (url.endsWith('/resume')) return ok({ task_id: url.split('/')[2], status: 'running' });
    return selectionPost(url, body, options);
  });
}

async function openCatalog(purpose = 'download') {
  await sessionStore.rememberLogin('alice');
  render(<App />);
  await screen.findByRole('button', { name: startStudyLabel });
  fireEvent.click(screen.getByRole('button', { name: purpose === 'video_time' ? '视频时长' : '资源下载' }));
  fireEvent.click(screen.getByRole('button', { name: purpose === 'video_time' ? '读取视频列表' : '读取资源列表' }));
  await screen.findByRole('checkbox', { name: '选择资源 课程视频' });
  await waitFor(() => expect(screen.getByRole('checkbox', { name: '选择资源 课程视频' }).disabled).toBe(false));
}

describe('shared App start lifecycle', () => {
  it.each(['video_time', 'download'])('runs catalog then %s through the same start and persistence machinery', async (purpose) => {
    appServices({ purpose });
    await openCatalog(purpose);
    expect((await sessionStore.read()).activeTask).toEqual({ username: 'alice', taskId: 'catalog-task' });
    expect(screen.getAllByRole('checkbox', { name: /^选择资源/ }).every((checkbox) => !checkbox.checked)).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: '选择资源 课程视频' }));
    if (purpose === 'video_time') fireEvent.change(screen.getByLabelText('每个视频增加时长（分钟）'), { target: { value: '0.1' } });
    fireEvent.click(screen.getByRole('button', { name: purpose === 'video_time' ? '开始累计时长' : '下载所选资源' }));
    await screen.findByText('next-task');
    const starts = api.post.mock.calls.filter(([url]) => url === '/start');
    expect(starts).toHaveLength(2);
    expect(starts[1][1]).toEqual({ ...account, task_type: purpose, course_list: ['one'], tool_options: { source_task_id: 'catalog-task', resource_ids: ['video-one'], ...(purpose === 'video_time' ? { minutes: 0.1 } : { download_dir: 'D:\\Download' }) } });
    await waitFor(async () => expect((await sessionStore.read()).activeTask).toEqual({ username: 'alice', taskId: 'next-task' }));
    fireEvent.click(screen.getByRole('button', { name: '返回课程选择' }));
    // 会话草稿保留所选功能：返回后不再是默认的“开始学习”，但仍禁止并发启动。
    expect((await screen.findByRole('button', { name: purpose === 'video_time' ? '读取视频列表' : '读取资源列表' })).disabled).toBe(true);
  });

  it.each([404, 500])('shows a %s follow-up failure on the catalog progress page and allows retry', async (status) => {
    appServices({ followup: () => Promise.reject({ response: { status, data: { msg: status === 404 ? '来源任务已过期，请重新读取资源列表' : '启动任务失败，请重试' } } }) });
    await openCatalog();
    fireEvent.click(screen.getByRole('checkbox', { name: '选择资源 课程视频' }));
    fireEvent.click(screen.getByRole('button', { name: '下载所选资源' }));
    expect((await screen.findByRole('alert')).textContent).toContain(status === 404 ? '来源任务已过期' : '启动任务失败');
    expect(within(screen.getByRole('region', { name: '资源选择' })).getByRole('alert')).toBeTruthy();
    expect(screen.getByText('catalog-task')).toBeTruthy();
    expect(screen.getByRole('checkbox', { name: '选择资源 课程视频' }).checked).toBe(true);
    expect(screen.getByRole('button', { name: '下载所选资源' }).disabled).toBe(false);
    expect((await sessionStore.read()).activeTask.taskId).toBe('catalog-task');
  });

  it('adopts a conflicting task and reports follow-up persistence errors in its progress page', async () => {
    appServices({ followup: () => Promise.reject({ response: { status: 409, data: { data: { task_id: 'existing-tool' } } } }) });
    await openCatalog();
    vi.spyOn(sessionStore, 'rememberTask').mockRejectedValueOnce(new Error('storage failed'));
    fireEvent.click(screen.getByRole('checkbox', { name: '选择资源 课程视频' }));
    fireEvent.click(screen.getByRole('button', { name: '下载所选资源' }));
    await screen.findByText('existing-tool');
    expect((await screen.findByRole('alert')).textContent).toContain('恢复信息未能保存');
    expect(api.post.mock.calls.some(([url]) => url === '/task/existing-tool/resume')).toBe(true);
  });

  it.each(['success', 'error', 'conflict'])('ignores a late %s resource start after logging out and switching accounts', async (outcome) => {
    const pending = deferred();
    appServices({ followup: () => pending.promise });
    await openCatalog();
    fireEvent.click(screen.getByRole('checkbox', { name: '选择资源 课程视频' }));
    fireEvent.click(screen.getByRole('button', { name: '下载所选资源' }));
    const oldSignal = api.post.mock.calls.filter(([url]) => url === '/start').at(-1)[2].signal;
    fireEvent.click(screen.getByRole('button', { name: '返回课程选择' }));
    await logoutViaAccountMenu();
    await manualLogin('bob');
    expect(oldSignal.aborted).toBe(true);
    fireEvent.click(await screen.findByRole('button', { name: startStudyLabel }));
    await screen.findByText('bob-task');
    await act(async () => {
      if (outcome === 'success') pending.resolve(ok({ task_id: 'old-resource-task' }));
      else pending.reject({ response: { status: outcome === 'conflict' ? 409 : 500, data: { msg: 'old failure', data: { task_id: 'old-resource-task' } } } });
    });
    expect(screen.getByText('bob-task')).toBeTruthy();
    expect(screen.queryByText('old-resource-task')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect((await sessionStore.read()).activeTask).toEqual({ username: 'bob', taskId: 'bob-task' });
  });
});

describe('standalone homework integrated into auto study', () => {
  it('places include_homework inside 答题设置 above 批改反馈重做与分批答题 and exposes standalone homework tool', async () => {
    selectionServices();
    const start = vi.fn();
    render(<CourseSelection userInfo={account} onStartStudy={start} />);
    await screen.findByRole('radio', { name: '自动学习' });
    expect(screen.getByRole('radio', { name: '独立作业' })).toBeTruthy();
    expect(screen.queryByText(/仅暂存\s*·\s*绝不自动交卷/)).toBeNull();

    // 同步处理独立作业位于「答题设置」折叠面板内部，且在「批改反馈重做与分批答题」上方
    fireEvent.click(screen.getByRole('button', { name: /展开答题设置/ }));
    const toggle = screen.getByRole('checkbox', { name: '同步处理独立作业' });
    const retryHeading = screen.getByRole('heading', { name: '批改反馈重做与分批答题' });
    expect(Boolean(toggle.compareDocumentPosition(retryHeading) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    expect(toggle.checked).toBe(false);
    fireEvent.click(toggle);
    expect(toggle.checked).toBe(true);
    expect(screen.getByText(/当前未启用内置 AI 或外部 OCS 题库/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /模拟课程一/ }));
    fireEvent.click(screen.getByRole('button', { name: '开始学习' }));
    expect(start).toHaveBeenCalledTimes(1);
    expect(start.mock.calls[0][0]).toMatchObject({
      course_list: ['one'],
      include_homework: true,
    });
  });

  it('starts standalone homework by course catalog or direct dowork/mycourse-stu URLs', async () => {
    selectionServices();
    const start = vi.fn();
    render(<CourseSelection userInfo={account} onStartStudy={start} />);
    fireEvent.click(await screen.findByRole('radio', { name: '独立作业' }));
    expect(screen.getByRole('button', { name: '读取作业列表' }).disabled).toBe(true);

    // 1. By course catalog -> homework_list
    fireEvent.click(screen.getByRole('button', { name: /模拟课程一/ }));
    fireEvent.click(screen.getByRole('button', { name: '读取作业列表' }));
    expect(start).toHaveBeenLastCalledWith({
      task_type: 'homework_list',
      course_list: ['one'],
      tool_options: {},
    });

    // 2. By direct URLs -> homework (no selected course needed)
    fireEvent.click(screen.getByRole('radio', { name: '按作业链接' }));
    const runBtn = screen.getByRole('button', { name: '开始处理作业' });
    expect(runBtn.disabled).toBe(true);

    const doworkUrl = 'https://mooc1.chaoxing.com/mooc-ans/mooc2/work/dowork?courseId=266056935&classId=151851405&cpi=481751950&workId=59772487&answerId=0&standardEnc=40a67a1ed07d27b81a7d6fd60be92ea9&enc=629b0a1ef35a12333d4bb1026f211c79';
    const stuUrl = 'https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/stu?courseid=266056935&clazzid=151851405&cpi=481751950&enc=eab31c73473c788d8c35510b6a9e2153&t=1797949018592&pageHeader=8&v=2&hideHead=0';
    const page0Url = 'https://mooc2-ans.chaoxing.com/mooc2-ans/mycourse/stu?courseid=265910918&clazzid=152295892&cpi=481751950&enc=1ba96ccd6e2171973aff00ce3965e407&t=1797954823834&pageHeader=0&v=2&hideHead=0';
    const mobilelearnQuizUrl = 'https://mobilelearn.chaoxing.com/page/quiz/stu/answerQuestion2?activeId=7000189665330&classId=152295892&fid=2948&courseId=265910918';

    fireEvent.change(screen.getByLabelText('作业链接（有多条时每行一条）'), {
      target: { value: 'https://evil.example/mooc2/work/dowork?courseId=1&classId=2&workId=3' },
    });
    expect(runBtn.disabled).toBe(true);

    fireEvent.change(screen.getByLabelText('作业链接（有多条时每行一条）'), {
      target: { value: `${doworkUrl}\n${stuUrl}\n${page0Url}\n${mobilelearnQuizUrl}\n${doworkUrl}` },
    });
    expect(runBtn.disabled).toBe(false);
    fireEvent.click(runBtn);
    expect(start).toHaveBeenLastCalledWith(expect.objectContaining({
      task_type: 'homework',
      course_list: [],
      tool_options: { urls: [doworkUrl, stuUrl, page0Url, mobilelearnQuizUrl] },
    }));
  });

  it('starts /start with include_homework and renders per-course homework results in StudyProgress', async () => {
    api.get.mockImplementation(async (url) => {
      if (url === '/config') {
        return ok({
          selectedCoursesByAccount: { alice: ['one'] },
          settings: { include_homework: true, tiku_config: { ai_enabled: true } },
        });
      }
      if (url === '/task/study-hw-task/details') {
        return ok({
          courses: [{
            id: 'one',
            title: '模拟课程一',
            status: 'partial',
            chapters: [{ id: 'ch-1', title: '第一章', status: 'completed', has_finished: true }],
            homeworks: [{
              id: 'hw-1',
              name: '第一次独立作业',
              status: 'partial',
              deadline: '剩余 2 天',
              saved: true,
              submitted: false,
              total_questions: 5,
              solved_count: 4,
              unsupported_numbers: ['5'],
              unanswered_numbers: [],
              undecodable_numbers: [],
              message: '已暂存 4 / 5 题（未自动提交，请前往学习通核对后交卷）',
            }],
          }],
          active_jobs: {},
        });
      }
      if (url === '/task/study-hw-task') {
        return ok({
          status: 'partial',
          include_homework: true,
          homework_submit_mode: 'save',
          progress: 1,
          total: 1,
          stats: {
            total_courses: 1, completed_courses: 0, partial_courses: 1, failed_courses: 0, skipped_courses: 0,
            total_chapters: 1, completed_chapters: 1, empty_chapters: 0, failed_chapters: 0, skipped_chapters: 0,
            total_tasks: 1, completed_tasks: 1, failed_tasks: 0, skipped_tasks: 0,
            total_homeworks: 1, saved_homeworks: 0, submitted_homeworks: 0, partial_homeworks: 1, failed_homeworks: 0, skipped_homeworks: 0,
          },
        });
      }
      if (url.startsWith('/logs/')) return logPage();
      throw new Error(`Unexpected GET ${url}`);
    });
    api.post.mockImplementation(async (url, body) => {
      if (url === '/login') return ok({ username: body.username });
      if (url === '/courses') return ok(courses);
      if (url === '/start') return ok({ task_id: 'study-hw-task' });
      throw new Error(`Unexpected POST ${url}`);
    });

    await sessionStore.rememberLogin('alice');
    render(<App />);
    const toggle = await screen.findByRole('switch', { name: '同步处理独立作业' });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: '开始学习' }));

    await screen.findByText('study-hw-task');
    await screen.findByText(/本次已处理 1 项独立作业/);
    expect(screen.getByText(/独立作业 1 \/ 1/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /模拟课程一/ }));
    expect(await screen.findByText(/暂不支持题型：第 5 题/)).toBeTruthy();
    expect(screen.getByText(/答题统计：4 \/ 5 题（已暂存，未交卷）/)).toBeTruthy();

    const startCall = api.post.mock.calls.find(([url]) => url === '/start');
    expect(startCall).toBeTruthy();
    expect(startCall[1]).toMatchObject({
      course_list: ['one'],
      include_homework: true,
    });
  });
});
