import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppContext } from '@dela-agent/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renameWithRetry, sanitizeSaveFileName, saveFile } from './save-file';

let root: string;
let storageDir: string;
let targetDir: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dela-save-file-'));
  storageDir = join(root, 'storage');
  targetDir = join(root, 'target');
  await mkdir(storageDir, { recursive: true });
  await mkdir(targetDir, { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

function mockContext(
  destination: string | null,
  signal = new AbortController().signal,
): AppContext {
  return {
    signal,
    storage: { directory: vi.fn(async () => storageDir) },
    dialogs: { saveFile: vi.fn(async () => destination) },
  } as unknown as AppContext;
}

describe('sanitizeSaveFileName', () => {
  it('replaces invalid and control characters and trims trailing dots or spaces', () => {
    expect(sanitizeSaveFileName(' a<b>c:d/e\\f|g?h*i\x00.pdf . ')).toBe('a_b_c_d_e_f_g_h_i_.pdf');
    expect(sanitizeSaveFileName('report. .')).toBe('report');
  });

  it('prefixes Windows reserved device names', () => {
    expect(sanitizeSaveFileName('CON')).toBe('_CON');
    expect(sanitizeSaveFileName('nul.txt')).toBe('_nul.txt');
    expect(sanitizeSaveFileName('COM1.pdf')).toBe('_COM1.pdf');
    expect(sanitizeSaveFileName('lpt9')).toBe('_lpt9');
    expect(sanitizeSaveFileName('CONIN$')).toBe('_CONIN$');
    expect(sanitizeSaveFileName('conout$.txt')).toBe('_conout$.txt');
  });

  it('truncates without splitting UTF-16 surrogate pairs', () => {
    const raw = 'a' + '😀'.repeat(140) + '.pdf';
    const result = sanitizeSaveFileName(raw);
    expect(result.length).toBeLessThanOrEqual(255);
    expect(result.endsWith('.pdf')).toBe(true);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(result)).toBe(false);
    expect(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(result)).toBe(false);
  });

  it('preserves short extension when truncating names longer than 255 characters', () => {
    const raw = 'a'.repeat(280) + '.pdf';
    const result = sanitizeSaveFileName(raw);
    expect(result.length).toBeLessThanOrEqual(255);
    expect(result.endsWith('.pdf')).toBe(true);
  });

  it('falls back to download for empty or dot-only names', () => {
    expect(sanitizeSaveFileName('')).toBe('download');
    expect(sanitizeSaveFileName('   ...  ')).toBe('download');
    expect(sanitizeSaveFileName('..')).toBe('download');
  });
});

describe('saveFile', () => {
  it('saves string and Buffer payloads atomically without leaving staged files', async () => {
    const dest = join(targetDir, 'note.txt');
    const ctx = mockContext(dest);
    expect(await saveFile(ctx, 'CON.txt', 'hello')).toEqual({ name: 'note.txt' });
    expect(ctx.dialogs.saveFile).toHaveBeenCalledWith('_CON.txt');
    expect(await readFile(dest, 'utf8')).toBe('hello');
    expect(await saveFile(ctx, 'bin.dat', Buffer.from([1, 2, 3]))).toEqual({ name: 'note.txt' });
    expect([...(await readFile(dest))]).toEqual([1, 2, 3]);
    expect(await readdir(targetDir)).toEqual(['note.txt']);
  });

  it('copies a file from storage directory and supports cancellation', async () => {
    const rel = 'nested/report.txt';
    await mkdir(join(storageDir, 'nested'), { recursive: true });
    await writeFile(join(storageDir, rel), 'storage-content');
    const dest = join(targetDir, 'report.txt');
    expect(await saveFile(mockContext(dest), 'report.txt', { path: rel })).toEqual({
      name: 'report.txt',
    });
    expect(await readFile(dest, 'utf8')).toBe('storage-content');
  });

  it('checks abort signal before opening the save dialog', async () => {
    const controller = new AbortController();
    controller.abort(new Error('cancelled-before-dialog'));
    const ctx = mockContext(join(targetDir, 'out.txt'), controller.signal);
    await expect(saveFile(ctx, 'out.txt', 'data')).rejects.toThrow('cancelled-before-dialog');
    expect(ctx.dialogs.saveFile).not.toHaveBeenCalled();
  });

  it('rejects aborted saves after dialog returns without creating target file', async () => {
    const controller = new AbortController();
    const dest = join(targetDir, 'aborted.txt');
    const ctx = {
      signal: controller.signal,
      storage: { directory: vi.fn(async () => storageDir) },
      dialogs: {
        saveFile: vi.fn(async () => {
          controller.abort(new Error('cancelled-in-dialog'));
          return dest;
        }),
      },
    } as unknown as AppContext;
    await expect(saveFile(ctx, 'aborted.txt', 'data')).rejects.toThrow('cancelled-in-dialog');
    expect(await readdir(targetDir)).toEqual([]);
  });

  it('rejects path traversal, absolute paths, and symlink escapes', async () => {
    const outside = join(root, 'outside');
    await mkdir(outside, { recursive: true });
    const secret = join(outside, 'secret.txt');
    await writeFile(secret, 'top-secret');
    const dest = join(targetDir, 'stolen.txt');
    const ctx = mockContext(dest);

    await expect(saveFile(ctx, 'a.txt', { path: '../outside/secret.txt' })).rejects.toThrow(
      '只能导出当前应用目录内的文件',
    );
    await expect(saveFile(ctx, 'a.txt', { path: secret })).rejects.toThrow(
      '只能导出当前应用目录内的文件',
    );

    const alias = join(storageDir, 'alias');
    await symlink(outside, alias, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(saveFile(ctx, 'a.txt', { path: 'alias/secret.txt' })).rejects.toThrow(
      '只能导出当前应用目录内的文件',
    );
    expect(await readdir(targetDir)).toEqual([]);
  });

  it('preserves primary error when target directory is missing', async () => {
    const dest = join(targetDir, 'missing-dir', 'out.txt');
    await expect(saveFile(mockContext(dest), 'out.txt', 'data')).rejects.toThrow();
  });
});

describe('renameWithRetry', () => {
  const errWithCode = (code: string) =>
    Object.assign(new Error(code), { code }) as NodeJS.ErrnoException;

  it('recovers from transient EPERM and EBUSY errors on win32', async () => {
    const renameFn = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(errWithCode('EPERM'))
      .mockRejectedValueOnce(errWithCode('EBUSY'))
      .mockResolvedValueOnce(undefined);
    await renameWithRetry(
      'a.tmp',
      'a.txt',
      new AbortController().signal,
      'win32',
      renameFn,
      [1, 1, 1],
    );
    expect(renameFn).toHaveBeenCalledTimes(3);
  });

  it('throws localized error with cause after exhausting win32 retries', async () => {
    const lastError = errWithCode('EACCES');
    const renameFn = vi.fn<() => Promise<void>>().mockRejectedValue(lastError);
    await expect(
      renameWithRetry('a.tmp', 'a.txt', new AbortController().signal, 'win32', renameFn, [1, 1]),
    ).rejects.toMatchObject({
      message: '无法替换目标文件，请确认文件未被其他程序占用且具有写入权限',
      cause: lastError,
    });
    expect(renameFn).toHaveBeenCalledTimes(3);
  });

  it('rethrows non-retryable errors immediately without retrying', async () => {
    const renameFn = vi.fn<() => Promise<void>>().mockRejectedValueOnce(errWithCode('ENOENT'));
    await expect(
      renameWithRetry('a.tmp', 'a.txt', new AbortController().signal, 'win32', renameFn, [1, 1]),
    ).rejects.toThrow('ENOENT');
    expect(renameFn).toHaveBeenCalledTimes(1);
  });

  it('aborts immediately during retry backoff when signal is cancelled', async () => {
    const controller = new AbortController();
    const renameFn = vi.fn<() => Promise<void>>().mockRejectedValueOnce(errWithCode('EBUSY'));
    const promise = renameWithRetry('a.tmp', 'a.txt', controller.signal, 'win32', renameFn, [5000]);
    setTimeout(() => controller.abort(new Error('rename-cancelled')), 10);
    await expect(promise).rejects.toThrow('rename-cancelled');
    expect(renameFn).toHaveBeenCalledTimes(1);
  });
});
