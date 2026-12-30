import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import api from '../../api/axios';
import { startStudyLabel } from '../../lib/uiText';
import { useSessionStore, useTaskStore, useUiStore } from '../../stores';
import { renderWithProviders } from '../../test/renderWithProviders';
import { CoursesPage, type CoursesPageProps } from './CoursesPage';
import type { CourseItem } from './courseToolHelpers';

vi.mock('../../api/axios', () => ({ default: { get: vi.fn(), post: vi.fn() } }));

const mockedApi = api as unknown as {
  get: ReturnType<typeof vi.fn>;
  post: ReturnType<typeof vi.fn>;
};
const account = { username: 'alice', display_name: '爱丽丝', password: '', use_cookies: true };
const sampleCourses: CourseItem[] = [
  { courseId: '101', title: '高等数学' },
  { courseId: '102', title: '大学英语' },
  { courseId: '103', title: '数据结构' },
];
const ok = <T,>(data: T) => ({ data: { status: true, data } });

function mockViewportWidth(width: number) {
  window.innerWidth = width;
  window.matchMedia = vi.fn((query: string): MediaQueryList => {
    let matches = false;
    if (query === '(max-width: 599px)') matches = width <= 599;
    else if (query === '(min-width: 600px) and (max-width: 839px)') matches = width >= 600 && width <= 839;
    else if (query === '(min-width: 840px) and (max-width: 1279px)') matches = width >= 840 && width <= 1279;
    else if (query === '(min-width: 1280px)') matches = width >= 1280;
    else if (query === '(max-width: 767px)') matches = width <= 767;
    return {
      matches,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    };
  });
}

function setupBackend({
  config = {},
  courses = sampleCourses,
}: {
  config?: Record<string, unknown>;
  courses?: CourseItem[];
} = {}) {
  mockedApi.get.mockImplementation(async (url: string) => {
    if (url === '/config') return ok(config);
    if (url.startsWith('/task/')) return ok({ status: 'running', progress: 1, total: 3 });
    return ok({});
  });
  mockedApi.post.mockImplementation(async (url: string) => {
    if (url === '/courses') return ok(courses);
    if (url === '/config') return ok({});
    if (url.endsWith('/resume')) return ok({ task_id: url.split('/')[2], status: 'running' });
    return ok({ task_id: 'task-new' });
  });
}

function renderCoursesRoute(props: CoursesPageProps = {}) {
  return renderWithProviders(
    <Routes>
      <Route path="/courses" element={<CoursesPage userInfo={account} {...props} />} />
      <Route path="/settings/engine" element={<div data-testid="engine-settings-route">题库引擎设置</div>} />
      <Route path="/settings/preferences" element={<div data-testid="pref-settings-route">偏好设置</div>} />
      <Route path="/monitor/:taskId" element={<div data-testid="monitor-route">监控页</div>} />
      <Route path="/monitor" element={<div data-testid="monitor-route">监控页</div>} />
    </Routes>,
    { route: '/courses' },
  );
}

beforeEach(() => {
  mockViewportWidth(1440);
  mockedApi.get.mockReset();
  mockedApi.post.mockReset();
  useSessionStore.setState({ userInfo: account, isAuthenticated: true, previewMode: null, isLoggingOut: false });
  useTaskStore.getState().resetForLogout();
  useUiStore.getState().resetForLogout();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('CoursesPage (MD3 × NotebookLM)', () => {
  it('switches across all 6 task mode FilterChips with matching headings and start labels', async () => {
    setupBackend();
    renderCoursesRoute({ onStartStudy: vi.fn() });
    await screen.findByRole('button', { name: /高等数学/ });

    const cases: [string, string, string][] = [
      ['自动学习', '选择课程并配置学习参数', startStudyLabel],
      ['独立作业', '选择课程或粘贴作业链接以处理独立作业', '读取作业列表'],
      ['学习次数', '选择课程并提交学习次数', '开始提交次数'],
      ['视频时长', '选择课程并读取视频列表', '读取视频列表'],
      ['阅读时长', '选择课程或粘贴章节链接以累计阅读时长', '读取阅读列表'],
      ['资源下载', '选择课程并读取资源列表', '读取资源列表'],
    ];

    for (const [chipName, heading, buttonLabel] of cases) {
      fireEvent.click(screen.getByRole('button', { name: chipName }));
      expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(heading);
      expect(screen.getByRole('button', { name: buttonLabel })).toBeTruthy();
    }
  });

  it('applies 3 scene presets and enforces 3-second read-lock ConfirmDialog for auto submit (direct & fast preset)', async () => {
    setupBackend();
    renderCoursesRoute({ onStartStudy: vi.fn() });
    await screen.findByRole('button', { name: /高等数学/ });

    // Balanced preset applies 1.5x / 2 jobs / review immediately
    fireEvent.click(screen.getByRole('radio', { name: '均衡' }));
    expect(screen.getByLabelText<HTMLInputElement>('播放倍速').value).toBe('1.5');
    expect(screen.getByLabelText<HTMLInputElement>('并发章节数').value).toBe('2');
    expect(screen.getByRole('radio', { name: '人工核验' }).getAttribute('aria-checked')).toBe('true');

    // Fast preset triggers 3-second read-lock dialog before enabling auto submit
    vi.useFakeTimers();
    fireEvent.click(screen.getByRole('radio', { name: '极速' }));
    const dialog = screen.getByRole('dialog');
    expect(dialog.textContent).toContain('确认开启自动提交答题');
    const lockedBtn = within(dialog).getByRole<HTMLButtonElement>('button', { name: /确认开启（3s）/ });
    expect(lockedBtn.disabled).toBe(true);

    act(() => {
      vi.advanceTimersByTime(3100);
    });
    const confirmBtn = within(dialog).getByRole<HTMLButtonElement>('button', { name: '确认开启' });
    expect(confirmBtn.disabled).toBe(false);
    fireEvent.click(confirmBtn);

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByLabelText<HTMLInputElement>('播放倍速').value).toBe('2');
    expect(screen.getByLabelText<HTMLInputElement>('并发章节数').value).toBe('4');
    expect(screen.getByRole('radio', { name: '自动提交' }).getAttribute('aria-checked')).toBe('true');

    // Switching back to safe preset resets cleanly
    fireEvent.click(screen.getByRole('radio', { name: '稳妥' }));
    expect(screen.getByLabelText<HTMLInputElement>('播放倍速').value).toBe('1');
    expect(screen.getByRole('radio', { name: '仅保存' }).getAttribute('aria-checked')).toBe('true');

    // Direct switch to "自动提交" also triggers 3s lock
    fireEvent.click(screen.getByRole('radio', { name: '自动提交' }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '保持原设置' }));
    expect(screen.getByRole('radio', { name: '仅保存' }).getAttribute('aria-checked')).toBe('true');
  });

  it('validates homework and read_time URLs line by line and cleans invalid/duplicate lines in one click', async () => {
    setupBackend();
    renderCoursesRoute({ onStartStudy: vi.fn() });
    await screen.findByRole('button', { name: /高等数学/ });

    // Homework URL line-by-line inspection
    fireEvent.click(screen.getByRole('button', { name: '独立作业' }));
    fireEvent.click(screen.getByRole('radio', { name: '按作业链接' }));

    const validHw = 'https://mooc1.chaoxing.com/mooc-ans/mooc2/work/dowork?courseId=101&classId=202&workId=303';
    const invalidHw = 'https://bad.example.com/work?x=1';
    const hwTextarea = screen.getByLabelText<HTMLTextAreaElement>(/作业链接/);

    fireEvent.change(hwTextarea, { target: { value: `${validHw}\n${invalidHw}\n${validHw}` } });
    expect(screen.getByText(/有效 1 \/ 50 条/)).toBeTruthy();
    expect(screen.getByText(/无效 1 行（第 2 行）/)).toBeTruthy();
    expect(screen.getByText(/重复 1 行（第 3 行）/)).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '开始处理作业' }).disabled).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: '移除无效行与去重' }));
    expect(hwTextarea.value).toBe(validHw);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '开始处理作业' }).disabled).toBe(false);

    // Read-time URL line-by-line inspection
    fireEvent.click(screen.getByRole('button', { name: '阅读时长' }));
    fireEvent.click(screen.getByRole('radio', { name: '按章节链接' }));
    const validRead = 'https://mooc1.chaoxing.com/mycourse/studentstudy?chapterId=11&courseId=22&clazzid=33';
    const readTextarea = screen.getByLabelText<HTMLTextAreaElement>(/章节链接/);
    fireEvent.change(readTextarea, { target: { value: `not-a-url\n${validRead}` } });
    expect(screen.getByText(/无效 1 行（第 1 行）/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '移除无效行与去重' }));
    expect(readTextarea.value).toBe(validRead);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '开始累计阅读时长' }).disabled).toBe(false);
  });

  it('renders read-only bank health status card (no inline editor) and navigates to /settings/engine with return marker', async () => {
    setupBackend({
      config: {
        settings: {
          speed: 1.0,
          jobs: 1,
          tiku_config: { ai_enabled: true, config: 'https://example.com/ocs', cover_rate: 0.9, delay: 1.0 },
        },
      },
    });
    renderCoursesRoute({ onStartStudy: vi.fn() });
    await screen.findByRole('button', { name: /高等数学/ });

    const card = screen.getByTestId('bank-health-card');
    expect(within(card).getByText('AI+OCS')).toBeTruthy();
    expect(within(card).getByText(/覆盖率 90%/)).toBeTruthy();
    // Strictly no second bank editor inside CoursesPage
    expect(screen.queryByLabelText('题库配置')).toBeNull();

    fireEvent.click(within(card).getByRole('button', { name: /配置题库/ }));
    await screen.findByTestId('engine-settings-route');
    expect(useUiStore.getState().settingsReturnTo).toBe('/courses');
  });

  it('uses single-slot sticky bar on mobile and fuses in-place when task is running without double bars', async () => {
    mockViewportWidth(390);
    setupBackend({ config: { selectedCoursesByAccount: { alice: ['101'] } } });
    renderCoursesRoute({ onStartStudy: vi.fn() });
    await screen.findByRole('button', { name: /高等数学/ });

    // Idle mode: single bottom bar with parameter summary (opens sheet) + start button
    const idleBars = screen.getAllByTestId('mobile-courses-bar');
    expect(idleBars).toHaveLength(1);
    expect(idleBars[0].getAttribute('data-bar-mode')).toBe('idle');
    expect(within(idleBars[0]).getByRole('button', { name: /展开任务参数配置/ })).toBeTruthy();
    expect(within(idleBars[0]).getByRole('button', { name: /开始学习 \(1\)/ })).toBeTruthy();

    // Tapping parameter summary opens ResponsiveSheet
    fireEvent.click(within(idleBars[0]).getByRole('button', { name: /展开任务参数配置/ }));
    expect(await screen.findByRole('radio', { name: '均衡' })).toBeTruthy();

    // When isRunning becomes true, the SAME single slot fuses into running status bar
    act(() => {
      useTaskStore.setState({
        taskId: 'run-99',
        status: 'running',
        isRunning: true,
        taskData: { current_course: '高等数学', progress: 2, total: 4 },
      });
    });

    const runningBars = screen.getAllByTestId('mobile-courses-bar');
    expect(runningBars).toHaveLength(1);
    expect(runningBars[0].getAttribute('data-bar-mode')).toBe('running');
    expect(runningBars[0].getAttribute('data-bar-state')).toBe('running');
    expect(runningBars[0].textContent).toContain('高等数学');
    expect(runningBars[0].textContent).toContain('50%');
    expect(within(runningBars[0]).queryByRole('button', { name: /展开任务参数配置/ })).toBeNull();

    // Interrupt escalation inside the same single slot (quiz review)
    act(() => {
      useTaskStore.setState({
        pendingQuizReview: { review_id: 'rev-1' },
      });
    });
    expect(screen.getByTestId('mobile-courses-bar').getAttribute('data-bar-state')).toBe('quiz-review');
    expect(screen.getByTestId('mobile-courses-bar').textContent).toContain('章节测验等待核验');
  });

  it('blocks starting when /config fails and auto-adopts existing task on HTTP 409', async () => {
    // 1. /config failure blocks starting
    mockedApi.get.mockRejectedValueOnce(new Error('config boom'));
    mockedApi.post.mockResolvedValueOnce(ok(sampleCourses));
    const view = renderCoursesRoute();
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: startStudyLabel }).disabled).toBe(true);
    view.unmount();

    // 2. HTTP 409 adopts existing task and navigates to /monitor/:taskId
    setupBackend({ config: { selectedCoursesByAccount: { alice: ['101'] } } });
    mockedApi.post.mockImplementation(async (url: string) => {
      if (url === '/courses') return ok(sampleCourses);
      if (url === '/config') return ok({});
      if (url === '/start') {
        throw { response: { status: 409, data: { data: { task_id: 'existing-409' } } } };
      }
      if (url === '/task/existing-409/resume') {
        return ok({ task_id: 'existing-409', status: 'running' });
      }
      return ok({});
    });

    renderCoursesRoute();
    await screen.findByRole('button', { name: /高等数学/ });
    const startBtn = screen.getByRole<HTMLButtonElement>('button', { name: startStudyLabel });
    expect(startBtn.disabled).toBe(false);
    fireEvent.click(startBtn);

    await screen.findByTestId('monitor-route');
    await waitFor(() => expect(useTaskStore.getState().taskId).toBe('existing-409'));
  });

  it('keeps min-w-0 flex shrink constraints on CourseListPanel and selected SourceChip strip when many courses are selected', async () => {
    const manyCourses: CourseItem[] = Array.from({ length: 10 }, (_, idx) => ({
      courseId: String(200 + idx),
      clazzId: String(900 + idx),
      title: `长课程名称示例课程编号-${idx + 1}`,
    }));
    const selectedIds = manyCourses.slice(0, 8).map((c) => c.courseId);
    setupBackend({
      courses: manyCourses,
      config: { selectedCoursesByAccount: { alice: selectedIds } },
    });

    renderCoursesRoute({ onStartStudy: vi.fn() });
    await screen.findByRole('button', { name: /长课程名称示例课程编号-2/ });

    const listSection = screen.getByRole('region', { name: '课程与模式选择' });
    expect(listSection.className).toContain('min-w-0');
    expect(listSection.className).toContain('flex-1');

    const chipStrip = screen.getByLabelText('已选课程摘要');
    expect(chipStrip.className).toContain('min-w-0');
    expect(chipStrip.className).toContain('overflow-x-auto');
    expect(screen.getByRole('complementary', { name: '任务配置面板' })).toBeTruthy();
  });
});
