import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serverContext, type Call } from '@dela-agent/sdk';
import { expect, it, onTestFinished, vi } from 'vitest';
import { videoDownloads } from '../downloads';

async function fixture() {
  const folder = await mkdtemp(join(tmpdir(), 'delion-video-'));
  const publish = vi.fn();
  const server = vi.fn(async (method: string, input: unknown) => {
    if (method === 'storage.directory' || method === 'dialogs.openDirectory') return folder;
    if (method === 'connections.call') {
      expect(input).toEqual({
        name: 'sjtu.campus/classroom.media',
        input: { download: 42, view: 2 },
      });
      return 'https://live.sjtu.edu.cn/video.mp4?sign=server-only';
    }
    throw new Error('未知宿主调用 ' + method);
  });
  const downloads = videoDownloads(
    serverContext(
      { id: 'sjtu.classroom', name: '课堂视频', version: '2.0.0', capabilities: [] },
      server as Call,
      new AbortController().signal,
      publish,
      () => () => {},
    ),
  );
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal('fetch', fetch);
  onTestFinished(async () => {
    await downloads.close();
    vi.unstubAllGlobals();
    await rm(folder, { recursive: true, force: true });
  });
  return { folder, downloads, fetch, publish };
}

it('课堂视频只在后端获取签名，在文件完成后通知页面，同名文件保留', async () => {
  const { folder, downloads, fetch, publish } = await fixture();
  fetch
    .mockResolvedValueOnce(
      new Response(Buffer.from('first'), { headers: { 'Content-Length': '5' } }),
    )
    .mockResolvedValueOnce(new Response(Buffer.from('second')));
  await downloads.start(42, 2, '课/程');
  await vi.waitFor(() =>
    expect(downloads.list()[0]).toMatchObject({ state: 'completed', received: 5, total: 5 }),
  );
  await downloads.start(42, 2, '课/程');
  await vi.waitFor(() => expect(downloads.list()[1]?.state).toBe('interrupted'));
  expect(await readFile(join(folder, '课_程-2.mp4'), 'utf8')).toBe('first');
  expect(JSON.stringify(publish.mock.calls)).not.toContain('server-only');
  expect(JSON.stringify(publish.mock.calls)).not.toContain(folder);
});

it('用户取消下载后不留下半份录像', async () => {
  const { folder, downloads, fetch } = await fixture();
  fetch.mockImplementationOnce(
    async (_url, options) =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(32));
            options?.signal?.addEventListener('abort', () => controller.error(new Error('取消')));
          },
        }),
      ),
  );
  await downloads.start(42, 2, '录像');
  await vi.waitFor(() => expect(downloads.list()[0]?.received).toBe(32));
  downloads.cancel(downloads.list()[0]!.id);
  await downloads.close();
  expect(downloads.list()[0]?.state).toBe('cancelled');
  expect((await readdir(folder)).filter((name) => /\.(mp4|part)$/.test(name))).toEqual([]);
});
