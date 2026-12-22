// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ClassroomVideo, VideoCourse } from '../../contract';

vi.mock('@dela-agent/sdk/client', () => ({
  ready: Promise.resolve({
    backend: {
      call: async () => [
        { view: 1, duration: 300, playbackUrl: 'dela-resource://apps/token/media/id' },
      ],
    },
    host: {
      storage: {
        get: async (key: string) => localStorage.getItem(key),
        set: async (key: string, value: string) => localStorage.setItem(key, value),
        delete: async (key: string) => localStorage.removeItem(key),
      },
    },
  }),
}));
import { Player } from '../Player';
import { readPlaybackProgress, savePlaybackProgress } from '../progress';
import { useClassroom } from '../store';

const course: VideoCourse = { id: 9000, code: 'CS3313', name: '计算理论' };
const video: ClassroomVideo = {
  id: 11,
  start: '2026-10-16 08:00:00',
  end: '2026-10-16 08:45:00',
  room: '东上院405',
  period: '1',
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  localStorage.clear();
  useClassroom.setState({ videoId: video.id, seekRequest: null, playbackTime: 0 });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  Reflect.deleteProperty(document.documentElement, 'requestFullscreen');
  Reflect.deleteProperty(document, 'fullscreenElement');
  vi.unstubAllGlobals();
});

// 查询结果经定时器批量通知，链式读取（课程 → 录像 → 文稿）要多轮才落定。
async function settle() {
  for (let round = 0; round < 5; round++)
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
}

async function renderPlayer() {
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <Player course={course} video={video} />
      </QueryClientProvider>,
    ),
  );
  await settle();
  const element = container.querySelector('video')!;
  Object.defineProperty(element, 'duration', { configurable: true, value: 300 });
  return element;
}

async function fire(element: HTMLVideoElement, type: string) {
  await act(async () => element.dispatchEvent(new Event(type)));
}

it.each([
  ['menu', 'pointerdown'],
  ['dialog', 'click'],
])('keeps the %s in the fullscreen player until fullscreen ends', async (role, action) => {
  await renderPlayer();
  const player = container.firstElementChild!;
  Object.defineProperty(document.documentElement, 'requestFullscreen', {
    configurable: true,
    value: async function (this: HTMLElement) {
      Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: this });
      document.dispatchEvent(new Event('fullscreenchange'));
    },
  });
  await act(async () =>
    player.querySelector<HTMLButtonElement>('button[aria-label="全屏"]')!.click(),
  );
  expect(document.fullscreenElement?.contains(player)).toBe(true);
  expect(player.querySelector('button[aria-label="退出全屏"]')).not.toBeNull();
  const trigger = player.querySelector(`button[aria-haspopup="${role}"]`)!;
  await act(async () => trigger.dispatchEvent(new PointerEvent(action, { bubbles: true })));
  await settle();
  expect(document.fullscreenElement!.querySelector(`[role="${role}"]`)).not.toBeNull();

  Reflect.deleteProperty(document, 'fullscreenElement');
  await act(async () => document.dispatchEvent(new Event('fullscreenchange')));
  await settle();
  expect(player.querySelector('button[aria-label="全屏"]')).not.toBeNull();
  expect(document.body.querySelector(`[role="${role}"]`)).not.toBeNull();
});

it('restores a saved position when metadata is ready', async () => {
  savePlaybackProgress(video.id, 120);
  const element = await renderPlayer();
  await fire(element, 'loadedmetadata');
  expect(element.currentTime).toBe(120);
  expect(container.querySelector('[role="status"]')?.textContent).toContain('2:00');
});

it('lets a transcript seek override the saved position', async () => {
  savePlaybackProgress(video.id, 120);
  useClassroom.setState({ seekRequest: { videoId: video.id, seconds: 60 } });
  const element = await renderPlayer();
  await fire(element, 'loadedmetadata');
  expect(element.currentTime).toBe(60);
  expect(readPlaybackProgress(video.id)).toBe(60);
  expect(useClassroom.getState().seekRequest).toBeNull();
});

it('saves the current second on pause and clears progress after the lecture ends', async () => {
  const element = await renderPlayer();
  element.currentTime = 45.8;
  await fire(element, 'pause');
  expect(readPlaybackProgress(video.id)).toBe(45);

  await fire(element, 'ended');
  expect(readPlaybackProgress(video.id)).toBeNull();
});

it('keeps five-second keyboard seeks on the playback slider', async () => {
  const video = await renderPlayer();
  await fire(video, 'loadedmetadata');
  const timeline = container.querySelector('[role="slider"][aria-label="播放进度"]')!;
  async function seek(key: string) {
    await act(async () =>
      timeline.dispatchEvent(
        new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
      ),
    );
  }
  await seek('ArrowRight');
  expect(video.currentTime).toBe(5);
  await seek('ArrowLeft');
  expect(video.currentTime).toBe(0);
  await seek('End');
  expect(video.currentTime).toBe(300);
});
