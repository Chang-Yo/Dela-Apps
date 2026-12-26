import { serverContext } from '@dela-agent/sdk';
import { beforeEach, expect, it, vi } from 'vitest';
import { backend } from './backend';
import { connectPan } from './api';
import { synchronize } from './sync';
import type { PanState } from '../contract';

vi.mock('./api', () => ({ connectPan: vi.fn(async () => ({ spaceKey: 'test' })) }));
vi.mock('./sync', () => ({ synchronize: vi.fn(async () => {}) }));
beforeEach(() => vi.clearAllMocks());
function setup() {
  const project = { id: 'project-id', name: '课程设计', path: 'mock/project' };
  const context = serverContext(
    { name: '交大云盘', id: 'sjtu.pan', version: '2.0.0', capabilities: [] },
    async (method) => {
      throw new Error(`Unexpected host call ${method}`);
    },
    new AbortController().signal,
    vi.fn(),
    () => () => {},
  );
  context.workspace.listProjects = async () => [project];
  context.workspace.projectDirectory = vi.fn(async () => project.path);
  const settings = new Map<string, unknown>();
  context.storage.get = async <T>(key: string) => (settings.get(key) ?? null) as T | null;
  context.storage.set = async (key, value) => {
    settings.set(key, value);
  };
  const host = backend(context);
  const state = async () => (await host.call('state', undefined)) as PanState;
  const done = async () => vi.waitFor(async () => expect((await state()).busy).toBe(false));
  return { context, project, host, state, done };
}

it.each([false, true])('上传前必须得到宿主确认，用户同意=%s', async (accept) => {
  const { context, project, host, state, done } = setup();
  context.dialogs.confirm = vi.fn(async () => {
    expect(connectPan).not.toHaveBeenCalled();
    return accept;
  });
  await host.call('upload', project.id);
  await done();
  expect(context.dialogs.confirm).toHaveBeenCalledWith(
    expect.any(String),
    expect.stringContaining(project.path),
  );
  expect(connectPan).toHaveBeenCalledTimes(accept ? 1 : 0);
  expect(synchronize).toHaveBeenCalledTimes(accept ? 1 : 0);
  expect((await state()).result === null).toBe(!accept);
  await host.call('dismissResult', undefined);
  expect((await state()).result).toBeNull();
});
it('取消后到达的上传确认不会触发云盘请求', async () => {
  const { context, host, project, done } = setup();
  let resolve!: (value: boolean) => void;
  const pending = new Promise<boolean>((accept) => {
    resolve = accept;
  });
  context.dialogs.confirm = vi.fn(() => pending);
  await host.call('upload', project.id);
  await vi.waitFor(() => expect(context.dialogs.confirm).toHaveBeenCalledOnce());
  await expect(host.call('fetch', undefined)).rejects.toThrow('已有云盘任务');
  await host.call('cancel', undefined);
  resolve(true);
  await done();
  expect(connectPan).not.toHaveBeenCalled();
});

it.each([false, true])('新安装默认关闭，自动拉取状态=%s，启动最多运行一次', async (enabled) => {
  const { context, host, done, state } = setup();
  expect(await host.call('autoPull', undefined)).toBe(false);
  expect(await host.call('setAutoPull', enabled)).toBe(enabled);
  expect(await host.call('autoPull', undefined)).toBe(enabled);
  await expect(host.call('startup', undefined)).rejects.toThrow('未知的页面操作');
  await host.provide.startup();
  await host.provide.startup();
  await done();
  expect(connectPan).toHaveBeenCalledTimes(enabled ? 1 : 0);
  if (enabled) {
    expect(connectPan).toHaveBeenCalledWith(context, expect.any(AbortSignal), false);
    expect(synchronize).toHaveBeenCalledWith(
      context,
      expect.anything(),
      'pull',
      undefined,
      expect.any(AbortSignal),
      expect.anything(),
      expect.any(Function),
    );
  }
  expect((await state()).result).toBeNull();
});
it('拉取完成后将结果发布给云盘页面', async () => {
  const { context, host, done } = setup();
  vi.mocked(synchronize).mockImplementationOnce(
    async (_context, _client, _direction, _project, _signal, result) => {
      result.downloaded++;
    },
  );
  await host.call('fetch', undefined);
  await done();
  expect(context.publish).toHaveBeenLastCalledWith(
    'state',
    expect.objectContaining({ busy: false, result: expect.objectContaining({ downloaded: 1 }) }),
  );
});
