import type { AppContext } from '@dela-agent/sdk';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

// 保存位置与覆盖确认由系统对话框决定。完整写入后才替换目标，避免留下半份文件。
export async function saveFile(
  context: AppContext,
  name: string,
  data: string | Buffer | { path: string },
  signal = context.signal,
) {
  const destination = await context.dialogs.saveFile(name);
  if (!destination) return null;
  signal.throwIfAborted();
  const staged = join(dirname(destination), '.' + randomUUID() + '.tmp');
  try {
    if (typeof data === 'string' || Buffer.isBuffer(data)) {
      await writeFile(staged, data, { flag: 'wx', mode: 0o600, signal });
    } else {
      await copyFile(
        join(await context.storage.directory(), data.path),
        staged,
        constants.COPYFILE_EXCL,
      );
    }
    signal.throwIfAborted();
    await rename(staged, destination);
    return { name: basename(destination) };
  } finally {
    await rm(staged, { force: true });
  }
}
