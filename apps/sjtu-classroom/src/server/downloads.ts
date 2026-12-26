import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { copyFile, link, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import type { AppContext } from '@dela-agent/sdk';
import type { VideoDownload } from '../contract';
import { safeFileName } from './transcript';

export function videoDownloads(context: AppContext) {
  const records = new Map<
    string,
    { item: VideoDownload; path: string; abort: AbortController; work?: Promise<void> }
  >();
  const list = () => Array.from(records.values(), (row) => ({ ...row.item }));
  const publish = () => context.publish('downloads', list());
  const preference = async () => join(await context.storage.directory(), 'download-folder');
  async function chooseFolder() {
    const path = await context.dialogs.openDirectory();
    if (path) await writeFile(await preference(), path, { mode: 0o600 });
    return path;
  }
  async function start(videoId: number, view: number, title: string) {
    const directory =
      (await readFile(await preference(), 'utf8').catch(() => null)) ?? (await chooseFolder());
    if (!directory) return;
    if (!isAbsolute(directory)) throw new Error('请重新选择下载目录');
    const name = (safeFileName(title) || '课堂视频') + '-' + view + '.mp4';
    const path = join(directory, name);
    if ([...records.values()].some((row) => row.path === path && row.item.state === 'progressing'))
      throw new Error('该视频正在下载');
    const item: VideoDownload = {
      id: randomUUID(),
      name,
      received: 0,
      total: 0,
      state: 'progressing',
    };
    const abort = new AbortController();
    const signal = AbortSignal.any([context.signal, abort.signal]);
    const staged = join(directory, '.' + item.id + '.part');
    async function run() {
      const address = await context.connections.call<string>('sjtu.campus/classroom.media', {
        download: videoId,
        view,
      });
      const url = new URL(address);
      if (
        url.origin !== 'https://live.sjtu.edu.cn' ||
        url.username ||
        url.password ||
        !url.pathname.toLowerCase().endsWith('.mp4')
      )
        throw new Error('无效的视频来源');
      const result = await fetch(url, { signal, redirect: 'error' });
      if (
        result.status !== 200 ||
        !result.body ||
        /text\/|json/i.test(result.headers.get('content-type') ?? '')
      ) {
        await result.body?.cancel();
        throw new Error('未收到录像');
      }
      item.total = Number(result.headers.get('content-length')) || 0;
      let last = 0;
      const body = result.body;
      await pipeline(
        async function* () {
          for await (const chunk of body) {
            signal.throwIfAborted();
            item.received += chunk.byteLength;
            if (Date.now() - last >= 300) {
              publish();
              last = Date.now();
            }
            yield chunk;
          }
        },
        createWriteStream(staged, { flags: 'wx', mode: 0o600 }),
        { signal },
      );
      if (!item.received || (item.total && item.total !== item.received))
        throw new Error('录像不完整');
      signal.throwIfAborted();
      // 完整接收后才创建目标文件，已存在的文件不会被替换。
      try {
        await link(staged, path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw error;
        await copyFile(staged, path, constants.COPYFILE_EXCL);
      }
      item.total = item.received;
      item.state = 'completed';
    }
    const work = run()
      .catch(() => {
        item.state = signal.aborted ? 'cancelled' : 'interrupted';
      })
      .finally(async () => {
        await rm(staged, { force: true }).catch(() => {});
        if (context.signal.aborted) return;
        publish();
        context.publish('downloadEnded', { ...item });
      });
    records.set(item.id, { item, abort, path, work });
    publish();
  }
  return {
    start,
    list,
    chooseFolder,
    cancel(id: string) {
      records.get(id)?.abort.abort();
    },
    async reveal(id: string) {
      const row = records.get(id);
      if (row?.item.state !== 'completed') throw new Error('找不到已完成的下载');
      const dir = dirname(row.path);
      const command =
        process.platform === 'win32'
          ? 'explorer.exe'
          : process.platform === 'darwin'
            ? 'open'
            : 'xdg-open';
      await promisify(execFile)(command, [dir], { windowsHide: true });
    },
    async close() {
      for (const { abort } of records.values()) abort.abort();
      await Promise.allSettled(Array.from(records.values(), (row) => row.work));
    },
  };
}
