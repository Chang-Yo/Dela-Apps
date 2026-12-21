// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PanState } from '../contract';

const { invoke } = vi.hoisted(() => {
  const invoke = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => undefined);
  return { invoke };
});
vi.mock('@dela-agent/sdk/client', () => ({
  ready: Promise.resolve({ backend: { call: invoke } }),
}));
import { PanView } from './PanView';

let root: Root;
let container: HTMLDivElement;
let query: QueryClient;
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  query = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
});

async function render(overrides: Partial<PanState> = {}) {
  query.setQueryData(['pan', 'state'], {
    busy: false,
    message: '',
    result: null,
    ...overrides,
  });
  query.setQueryData(
    ['pan', 'projects'],
    [
      { id: 'other', name: '实验', path: 'Documents/Lab' },
      { id: 'project', name: '课程', path: 'Documents/Course' },
    ],
  );
  query.setQueryData(['pan', 'autoPull'], false);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
      unobserve() {}
    },
  );

  await act(async () =>
    root.render(
      <QueryClientProvider client={query}>
        <PanView projectId="project" />
      </QueryClientProvider>,
    ),
  );
}
afterEach(async () => {
  await act(async () => root.unmount());
  query.clear();
  container.remove();
  vi.unstubAllGlobals();
});

const button = (text: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (item) => item.textContent === text,
  )!;

it.each([
  ['上传到云盘', 'upload'],
  ['拉取到本地', 'pull'],
])('从项目菜单打开时，%s 指向给定本地项目', async (text, method) => {
  await render();
  expect(invoke).not.toHaveBeenCalled();
  expect(container.querySelector('li')?.textContent).toContain('当前项目');
  await act(async () => button(text).click());
  expect(invoke).toHaveBeenCalledWith(method, 'project');
});
it('默认不自动拉取，开关通过后台保存', async () => {
  invoke.mockImplementation(async () => true);
  await render();
  const toggle = container.querySelector<HTMLButtonElement>('[role=switch]')!;
  expect(toggle.getAttribute('aria-checked')).toBe('false');
  await act(async () => toggle.click());
  expect(invoke).toHaveBeenCalledWith('setAutoPull', true);
  expect(query.getQueryData(['pan', 'autoPull'])).toBe(true);
});
it('已有任务时只允许取消', async () => {
  await render({ busy: true, message: '上传文件' });
  expect(button('上传到云盘').disabled).toBe(true);
  expect(button('拉取到本地').disabled).toBe(true);
  await act(async () => button('取消任务').click());
  expect(invoke).toHaveBeenCalledWith('cancel', undefined);
});
