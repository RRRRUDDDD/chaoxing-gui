import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import StudyProgress from './StudyProgress';
import api from '../api/axios';

vi.mock('../api/axios', () => ({ default: { get: vi.fn(), post: vi.fn() } }));

const ok = (data) => ({ data: { status: true, data } });

const samplePendingFaceVerify = {
  verify_id: 'fv-201',
  course_id: 'c1',
  course_name: '操作系统',
  chapter_id: 'ch1',
  chapter_name: '第二章 进程管理',
  job_id: 'job-1',
  job_name: '2.1 进程调度.mp4',
  qr_base64: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  state: 'waiting',
  message: '请使用登录当前账号的学习通 App 扫描二维码完成人脸识别',
  poll_count: 2,
};

beforeEach(() => {
  window.matchMedia = vi.fn(() => ({ matches: true }));
  api.get.mockReset();
  api.post.mockReset();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function mockStatusWithFaceVerify(faceChallenge = samplePendingFaceVerify) {
  api.get.mockImplementation(async (url) => {
    if (url.endsWith('/details')) return ok({ courses: [], active_jobs: {} });
    if (url.startsWith('/logs/')) return { data: { status: true, data: [], next_cursor: 0 } };
    return ok({
      status: 'running',
      progress: 0,
      total: 1,
      stats: { total_chapters: 1, completed_chapters: 0, total_tasks: 1, completed_tasks: 0 },
      ...(faceChallenge ? { pending_face_verify: faceChallenge } : {}),
    });
  });
}

it('opens FaceVerifyModal on pending_face_verify with QR image, chapter name, and polling status', async () => {
  mockStatusWithFaceVerify();

  render(<StudyProgress taskId="t-face-1" username="alice" onBack={vi.fn()} />);

  const dialog = await screen.findByRole('dialog', { name: '视频人脸识别验证' });
  expect(within(dialog).getByText(/操作系统/)).toBeTruthy();
  expect(within(dialog).getByText(/第二章 进程管理/)).toBeTruthy();
  expect(within(dialog).getByText(/已检测 2 次/)).toBeTruthy();
  const img = within(dialog).getByAltText('人脸识别验证二维码');
  expect(img.getAttribute('src')).toBe(samplePendingFaceVerify.qr_base64);
  expect(screen.getByText('等待人脸验证')).toBeTruthy();
});

it('supports minimizing/reopening FaceVerifyModal, surfacing skip errors, and skipping the video', async () => {
  mockStatusWithFaceVerify();
  api.post
    .mockRejectedValueOnce({ response: { data: { msg: '网络超时' } } })
    .mockResolvedValueOnce(ok({ task_id: 't-face-2', verify_id: 'fv-201', action: 'skip' }));

  render(<StudyProgress taskId="t-face-2" username="alice" onBack={vi.fn()} />);

  const dialog = await screen.findByRole('dialog', { name: '视频人脸识别验证' });

  // Minimize and reopen via status banner
  fireEvent.click(within(dialog).getByRole('button', { name: '暂时收起' }));
  expect(screen.queryByRole('dialog', { name: '视频人脸识别验证' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '查看验证二维码' }));
  const reopened = await screen.findByRole('dialog', { name: '视频人脸识别验证' });

  // First skip attempt surfaces error alert
  fireEvent.click(within(reopened).getByRole('button', { name: '跳过此视频' }));
  expect((await within(reopened).findByRole('alert')).textContent).toContain('网络超时');

  // Second skip attempt succeeds and closes modal
  fireEvent.click(within(reopened).getByRole('button', { name: '跳过此视频' }));
  await waitFor(() => {
    expect(api.post).toHaveBeenLastCalledWith('/task/t-face-2/face-verify', {
      username: 'alice',
      action: 'skip',
      verify_id: 'fv-201',
    });
  });

  await waitFor(() => {
    expect(screen.queryByRole('dialog', { name: '视频人脸识别验证' })).toBeNull();
  });
});
