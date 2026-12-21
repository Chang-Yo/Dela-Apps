import { serverContext } from '@dela-agent/sdk';
import { vi } from 'vitest';
import manifest from '../../../dela.app.json';
import { shuiyuan } from '../api';
import { handlers } from '../handlers';

const synthetic = {
  key: 'synthetic-key',
  clientId: 'test-client',
  username: 'sample',
  boundAt: '2026-09-16T00:00:00.000Z',
};

export function setup(connected = true) {
  const session = new AbortController();
  const context = serverContext(
    structuredClone(manifest),
    async (method) => {
      throw new Error('意外的宿主调用 ' + method);
    },
    session.signal,
    vi.fn(),
  );
  const secrets = new Map<string, string>();
  if (connected) secrets.set('shuiyuan-key', JSON.stringify(synthetic));
  context.secrets.get = vi.fn(async (key) => secrets.get(key) ?? null);
  context.secrets.store = vi.fn(async (key, value) => {
    secrets.set(key, value);
  });
  context.secrets.delete = vi.fn(async (key) => {
    secrets.delete(key);
  });
  context.invalidate = vi.fn(async () => {});
  context.workbench.openExternal = vi.fn(async () => {});
  context.workbench.link = vi.fn(
    async () => 'https://app.dela.invalid/sjtu.shuiyuan/main/topic-link',
  );
  context.dialog.confirm = vi.fn(async () => true);
  context.media.issue = vi.fn(async () => 'dela-media://test');
  context.workspace.chooseDirectory = vi.fn(async () => null);
  const api = shuiyuan(context);
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal('fetch', fetch);
  return { context, api, fetch, secrets, session, ...handlers(context, api) };
}
