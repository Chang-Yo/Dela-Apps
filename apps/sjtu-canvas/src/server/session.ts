import type { AppContext, FileResource } from '@dela-agent/sdk';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { AssignmentRefreshResult } from '../contract';
import { canvasClient, coursesPath, type Row } from './api';
import { coursesStore, type ActiveCourseRosterEntry } from './courses';
import { courseFiles } from './files';
import { noticeCache } from './notices';
import { taskCache, type StoredAssignmentTask } from './tasks';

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
  // 为并发短事务设置忙等待超时，减少极端情况下 SQLITE_BUSY 导致的瞬时失败
  db.exec('PRAGMA busy_timeout = 5000;');
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, context.signal]);
  // 幂等销毁标记：防止断开、换号和插件停用重叠触发时重复 close() 抛错
  let disposed = false;
  function dispose() {
    if (disposed) return;
    disposed = true;
    controller.abort();
    db.close();
  }
  try {
    const client = canvasClient(token, signal);
    const tasks = taskCache(db, client);
    const courses = coursesStore(db, client, tasks, signal);

    // 会话级在途请求去重表（验收 A10）：
    // - activeRosterInFlight：合并并发的活动课程名单请求；
    // - assignmentRefreshInFlight：按课程 ID 合并「完整分页 -> 校验 -> 原子提交」整条链路；
    // - batchRefreshInFlight：合并并发的全量 refreshAssignments 批次。
    interface SharedOp<T> {
      promise: Promise<T>;
      controller: AbortController;
      activeCallers: number;
      aborted: boolean;
    }

    let activeRosterInFlight: SharedOp<ActiveCourseRosterEntry[]> | null = null;
    const assignmentRefreshInFlight = new Map<number, SharedOp<StoredAssignmentTask[]>>();
    let batchRefreshInFlight: SharedOp<AssignmentRefreshResult> | null = null;

    function joinSharedOp<T>(
      getSlot: () => SharedOp<T> | null,
      setSlot: (next: SharedOp<T> | null) => void,
      start: (opSignal: AbortSignal) => Promise<T>,
      callerSignal?: AbortSignal,
    ): Promise<T> {
      callerSignal?.throwIfAborted();
      signal.throwIfAborted();

      const existing = getSlot();
      const isNew = !existing || existing.aborted || existing.controller.signal.aborted;
      let activeEntry: SharedOp<T>;
      let opSignal: AbortSignal | null = null;
      let resolveInit: ((value: T | PromiseLike<T>) => void) | null = null;
      if (isNew) {
        const controller = new AbortController();
        opSignal = AbortSignal.any([signal, controller.signal]);
        const promise = new Promise<T>((resolve) => {
          resolveInit = resolve;
        });
        void promise.catch(() => {});
        activeEntry = {
          promise,
          controller,
          activeCallers: 0,
          aborted: false,
        };
        setSlot(activeEntry);
      } else {
        activeEntry = existing;
      }

      activeEntry.activeCallers += 1;
      let released = false;
      const release = (aborted: boolean, reason?: unknown) => {
        if (released) return;
        released = true;
        activeEntry.activeCallers = Math.max(0, activeEntry.activeCallers - 1);
        if (aborted && activeEntry.activeCallers === 0 && !activeEntry.aborted) {
          activeEntry.aborted = true;
          if (getSlot() === activeEntry) setSlot(null);
          activeEntry.controller.abort(reason);
        }
      };

      const startWorkIfNew = () => {
        if (!isNew || !resolveInit || !opSignal) return;
        let rawWork: Promise<T>;
        try {
          rawWork = Promise.resolve(start(opSignal));
        } catch (error) {
          rawWork = Promise.reject(error);
        }
        const wrapped = rawWork.finally(() => {
          if (getSlot() === activeEntry) setSlot(null);
        });
        void wrapped.catch(() => {});
        resolveInit(wrapped);
      };

      if (!callerSignal) {
        startWorkIfNew();
        return activeEntry.promise.finally(() => release(false));
      }

      return new Promise<T>((resolve, reject) => {
        let settled = false;
        const onAbort = () => {
          if (settled) return;
          settled = true;
          release(true, callerSignal.reason);
          reject(callerSignal.reason);
        };
        // 先注册监听与引用计数，再启动底层任务，彻底消除同步取消竞态
        callerSignal.addEventListener('abort', onAbort, { once: true });
        startWorkIfNew();
        if (callerSignal.aborted && !settled) {
          onAbort();
          return;
        }
        activeEntry.promise.then(
          (value) => {
            callerSignal.removeEventListener('abort', onAbort);
            if (settled) return;
            if (callerSignal.aborted) {
              settled = true;
              release(true, callerSignal.reason);
              reject(callerSignal.reason);
              return;
            }
            settled = true;
            release(false);
            resolve(value);
          },
          (error) => {
            callerSignal.removeEventListener('abort', onAbort);
            if (settled) return;
            if (callerSignal.aborted) {
              settled = true;
              release(true, callerSignal.reason);
              reject(callerSignal.reason);
              return;
            }
            settled = true;
            release(false);
            reject(error);
          },
        );
      });
    }

    function loadActiveRoster(callerSignal?: AbortSignal): Promise<ActiveCourseRosterEntry[]> {
      return joinSharedOp(
        () => activeRosterInFlight,
        (next) => {
          activeRosterInFlight = next;
        },
        (opSignal) => courses.fetchActiveCourseRoster(opSignal),
        callerSignal,
      );
    }

    /**
     * 单会话单课程的唯一作业刷新入口：
     * syncCourse、refreshAssignments 与直接调用 tasks.list 均共用此在途 Promise，
     * 避免重叠触发导致重复分页请求或旧响应覆盖新结果。
     */
    function refreshCourseAssignments(
      courseId: number,
      fallbackMeta?: Partial<ActiveCourseRosterEntry>,
      callerSignal?: AbortSignal,
    ): Promise<StoredAssignmentTask[]> {
      return joinSharedOp(
        () => assignmentRefreshInFlight.get(courseId) ?? null,
        (next) => {
          if (next) assignmentRefreshInFlight.set(courseId, next);
          else assignmentRefreshInFlight.delete(courseId);
        },
        async (opSignal) => {
          const attemptedAt = new Date().toISOString();
          try {
            opSignal.throwIfAborted();
            const storedMeta = courses.getCourseRosterMeta(courseId);
            const courseMeta: ActiveCourseRosterEntry = {
              id: courseId,
              name: fallbackMeta?.name || storedMeta?.name || `课程 ${courseId}`,
              code: fallbackMeta?.code ?? storedMeta?.code ?? '',
              termId: fallbackMeta?.termId ?? storedMeta?.termId ?? null,
              termName: fallbackMeta?.termName || storedMeta?.termName || '未标注学期',
              termStartAt: fallbackMeta?.termStartAt ?? storedMeta?.termStartAt ?? null,
              termEndAt: fallbackMeta?.termEndAt ?? storedMeta?.termEndAt ?? null,
            };
            const rows = await client.list(
              `courses/${courseId}/assignments?include[]=submission&per_page=50`,
              opSignal,
            );
            opSignal.throwIfAborted();
            return courses.commitCourseAssignments(courseMeta, rows, attemptedAt);
          } catch (error) {
            if (opSignal.aborted) opSignal.throwIfAborted();
            const reason = error instanceof Error ? error.message : '同步失败';
            courses.recordCourseAssignmentError(courseId, reason, attemptedAt);
            throw error;
          }
        },
        callerSignal,
      );
    }

    function runBatchRefresh(
      run: (batchSignal: AbortSignal) => Promise<AssignmentRefreshResult>,
      callerSignal?: AbortSignal,
    ): Promise<AssignmentRefreshResult> {
      return joinSharedOp(
        () => batchRefreshInFlight,
        (next) => {
          batchRefreshInFlight = next;
        },
        run,
        callerSignal,
      );
    }

    courses.setSharedRefreshers({ refreshCourseAssignments, loadActiveRoster });
    tasks.setUnifiedRefresh((group) =>
      refreshCourseAssignments(Number(group.id), { id: Number(group.id), name: group.label }),
    );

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
    return {
      account,
      client,
      tasks,
      courses,
      files,
      references,
      notices,
      groups,
      loadActiveRoster,
      refreshCourseAssignments,
      runBatchRefresh,
      signal,
      dispose,
    };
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
