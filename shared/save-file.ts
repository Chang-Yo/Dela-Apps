import type { AppContext } from '@dela-agent/sdk';
import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';

const RESERVED_WINDOWS_NAME = /^(?:con|prn|aux|nul|conin\$|conout\$|com\d|lpt\d)(?:\.|$)/i;
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RENAME_RETRY_DELAYS = [40, 80, 160];

function sliceUtf16Safe(value: string, maxUnits: number): string {
  if (maxUnits <= 0) return '';
  if (value.length <= maxUnits) return value;
  const last = value.charCodeAt(maxUnits - 1);
  // 避免在 UTF-16 高代理项后直接截断，产生孤立代理项。
  return last >= 0xd800 && last <= 0xdbff ? value.slice(0, maxUnits - 1) : value.slice(0, maxUnits);
}

export function sanitizeSaveFileName(name: string): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|\p{Cc}]/gu, '_')
    .trim()
    .replace(/[ .]+$/g, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'download';

  const rawExt = extname(cleaned);
  const ext = rawExt && rawExt.length <= 32 ? rawExt : '';
  let base = ext ? cleaned.slice(0, -ext.length) : cleaned;
  base = base.replace(/[ .]+$/g, '');

  const maxBaseLength = Math.max(1, 255 - ext.length);
  if (base.length > maxBaseLength) {
    base = sliceUtf16Safe(base, maxBaseLength).replace(/[ .]+$/g, '');
  }
  if (!base || base === '.' || base === '..') {
    base = 'download';
  }
  if (RESERVED_WINDOWS_NAME.test(base)) {
    base = '_' + base;
    if (base.length + ext.length > 255) {
      base = sliceUtf16Safe(base, Math.max(1, 255 - ext.length)).replace(/[ .]+$/g, '');
    }
  }
  const result = base + ext;
  return result.length > 255
    ? sliceUtf16Safe(result, 255).replace(/[ .]+$/g, '') || 'download'
    : result;
}

function waitWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolvePromise();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      rejectPromise(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export async function renameWithRetry(
  staged: string,
  destination: string,
  signal: AbortSignal,
  platform: NodeJS.Platform = process.platform,
  renameFn: (oldPath: string, newPath: string) => Promise<void> = rename,
  retryDelays: readonly number[] = RENAME_RETRY_DELAYS,
): Promise<void> {
  const maxRetries = platform === 'win32' ? retryDelays.length : 0;
  for (let attempt = 0; ; attempt++) {
    try {
      await renameFn(staged, destination);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (!code || !RETRYABLE_RENAME_CODES.has(code)) throw error;
      if (attempt < maxRetries) {
        await waitWithSignal(retryDelays[attempt]!, signal);
        signal.throwIfAborted();
        continue;
      }
      throw new Error('无法替换目标文件，请确认文件未被其他程序占用且具有写入权限', {
        cause: error,
      });
    }
  }
}

async function resolveStorageSource(context: AppContext, path: string): Promise<string> {
  if (!path || isAbsolute(path)) throw new Error('只能导出当前应用目录内的文件');
  const parts = path.split(/[\\/]/);
  if (parts.some((part) => !part || part === '.' || part === '..')) {
    throw new Error('只能导出当前应用目录内的文件');
  }
  const base = await realpath(await context.storage.directory());
  const source = await realpath(resolve(base, path));
  const rel = relative(base, source);
  if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) {
    throw new Error('只能导出当前应用目录内的文件');
  }
  if (!(await stat(source)).isFile()) {
    throw new Error('只能导出当前应用目录内的文件');
  }
  return source;
}

// 保存位置与覆盖确认由系统对话框决定。完整写入后才替换目标，避免留下半份文件。
export async function saveFile(
  context: AppContext,
  name: string,
  data: string | Buffer | { path: string },
  signal = context.signal,
) {
  signal.throwIfAborted();
  const destination = await context.dialogs.saveFile(sanitizeSaveFileName(name));
  if (!destination) return null;
  signal.throwIfAborted();
  const staged = join(dirname(destination), '.' + randomUUID() + '.tmp');
  try {
    if (typeof data === 'string' || Buffer.isBuffer(data)) {
      await writeFile(staged, data, { flag: 'wx', mode: 0o600, signal });
    } else {
      const source = await resolveStorageSource(context, data.path);
      signal.throwIfAborted();
      await pipeline(
        createReadStream(source),
        createWriteStream(staged, { flags: 'wx', mode: 0o600 }),
        { signal },
      );
    }
    signal.throwIfAborted();
    await renameWithRetry(staged, destination, signal);
    return { name: basename(destination) };
  } finally {
    await rm(staged, { force: true, maxRetries: 3, retryDelay: 50 }).catch(() => {});
  }
}
