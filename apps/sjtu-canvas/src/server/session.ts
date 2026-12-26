import type { AppContext, FileResource } from '@dela-agent/sdk';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { canvasClient, coursesPath, type Row } from './api';
import { coursesStore } from './courses';
import { courseFiles } from './files';
import { noticeCache } from './notices';
import { taskCache } from './tasks';

const secret = 'canvas';
const credential = z.object({
  account: z.string().regex(/^[a-f0-9]{64}$/),
  token: z.string().trim().min(1).max(4096),
});

async function open(context: AppContext, credentials: z.infer<typeof credential>, initial?: Row[]) {
  const { account, token } = credentials;
  const root = await context.storage.directory();
  const directory = join(root, account);
  mkdirSync(directory, { recursive: true });
  const db = new DatabaseSync(join(directory, 'canvas.sqlite'));
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, context.signal]);
  function dispose() {
    controller.abort();
    db.close();
  }
  try {
    const client = canvasClient(token, signal);
    const tasks = taskCache(db, client);
    const courses = coursesStore(db, client, tasks);
    const references = new Map<string, FileResource>();
    const files = courseFiles(root, directory, courses, client, signal);
    const notices = noticeCache(db, courses);
    if (initial) courses.storeCanvasCourses(initial);
    async function groups() {
      return (await courses.listTodoCanvasCourses()).map((course) => ({
        id: String(course.id),
        label: course.name,
      }));
    }
    return { account, client, tasks, courses, files, references, notices, groups, signal, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}

export type CanvasSession = Awaited<ReturnType<typeof open>>;

/** 同一时间只有一个连接。先验证身份与课程权限，任一步失败都保留之前的令牌。 */
export async function sessions(context: AppContext) {
  const stored = (await context.permissions.query('secrets'))
    ? await context.secrets.get(secret)
    : null;
  let active = stored ? await open(context, credential.parse(JSON.parse(stored))) : null;
  let changing = false;
  async function change(input: string | null) {
    if (changing) throw new Error('正在更新连接，请稍候');
    changing = true;
    try {
      if (input === null) {
        await context.secrets.delete(secret);
        active?.dispose();
        active = null;
        return;
      }
      if (
        !(await context.permissions.query('secrets')) &&
        !(await context.permissions.request('secrets'))
      )
        throw new Error('请允许 Canvas 保存本应用的密钥');
      const token = credential.shape.token.parse(input);
      const client = canvasClient(token, context.signal);
      const profile = z
        .object({ id: z.int().positive() })
        .parse(await (await client.request('users/self/profile')).json());
      const rows = await client.list(coursesPath);
      // 使用本机随机盐生成稳定的本地标识，更新同一用户的令牌后仍可读取课程与已读记录。
      const saved = await context.storage.get<string>('account-salt');
      const salt = saved ?? randomUUID();
      if (!saved) await context.storage.set('account-salt', salt);
      const account = createHmac('sha256', salt).update(String(profile.id)).digest('hex');
      const next = await open(context, { account, token }, rows);
      try {
        await context.secrets.set(secret, JSON.stringify({ account, token }));
      } catch (error) {
        next.dispose();
        throw error;
      }
      active?.dispose();
      active = next;
    } finally {
      changing = false;
    }
  }

  function requireSession() {
    if (!active) throw new Error('请先在 Canvas 应用中连接账号');
    return active;
  }

  return {
    change,
    requireSession,
    current: () => active,
    dispose() {
      active?.dispose();
      active = null;
    },
  };
}
