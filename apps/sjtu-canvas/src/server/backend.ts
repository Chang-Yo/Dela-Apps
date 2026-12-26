import { saveFile } from '../../../../shared/save-file';
import type { AppContext, AppContributions } from '@dela-agent/sdk';
import { z } from 'zod';
import { latestTermOf, type CanvasState, type ExportStatus, type SyncStatus } from '../contract';
import { origin } from './api';
import { libraryTree } from './files';
import { sessions, type CanvasSession } from './session';

const id = z.int().positive();
const sourceId = z.string().min(1).max(512);
const disconnected: CanvasState = { connected: false, syncedAt: null, courses: [], items: [] };

export async function canvas(context: AppContext) {
  const account = await sessions(context);
  function state() {
    return account.current()?.courses.getCanvasState() ?? disconnected;
  }
  async function changed(accountChanged = false) {
    context.publish('state');
    if (accountChanged) return context.refresh('account');
    for (const name of ['library', 'notifications'] as const) {
      if (context.capabilities.has(name) && (await context.permissions.query(name)))
        await context.refresh(name);
    }
  }

  // 批量导出可能超过单次 IPC 超时，进度与结果通过事件返回，页面重新打开后仍可读取。
  let exporting: ExportStatus = null;
  function report(status: ExportStatus) {
    exporting = status;
    context.publish('export', status);
  }

  async function exportCourses(session: CanvasSession, courseIds: number[]) {
    if (exporting?.stage === 'running') throw new Error('正在导出，请稍候');
    const folder = await context.dialogs.openDirectory();
    if (!folder) return false;
    session.signal.throwIfAborted();
    void session.files
      .exportCourses(courseIds, folder, (done, total) => {
        if (!session.signal.aborted) report({ stage: 'running', done, total });
      })
      .then(
        (result) => {
          if (!session.signal.aborted) report({ stage: 'done', result });
        },
        (error) => {
          if (!session.signal.aborted)
            report({
              stage: 'error',
              message: error instanceof Error ? error.message : '导出失败',
            });
        },
      );
    return true;
  }

  let syncing: SyncStatus = null;
  function syncStatus(status: SyncStatus) {
    syncing = status;
    context.publish('sync', status);
  }

  function refresh(session: CanvasSession, fetchList: boolean) {
    if (syncing?.stage === 'running') return;
    const { courses, signal } = session;
    async function run() {
      syncStatus({ stage: 'running', course: null, done: 0, total: 0 });
      const snapshot = fetchList ? await courses.syncCanvasCourses() : courses.getCanvasState();
      context.publish('state');
      const active = snapshot.courses.filter((item) => !item.archived);
      const latest = latestTermOf(active);
      const selected = active.filter((item) => !latest || item.term === latest);
      for (const [index, course] of selected.entries()) {
        signal.throwIfAborted();
        syncStatus({ stage: 'running', course: course.name, done: index, total: selected.length });
        await courses.syncCanvasCourse(course.id);
        context.publish('state');
      }
      signal.throwIfAborted();
      await changed();
      syncStatus(null);
    }
    void run().catch((error) => {
      if (!signal.aborted)
        syncStatus({
          stage: 'error',
          message: error instanceof Error ? error.message : '同步失败',
        });
    });
  }

  async function call(method: string, input?: unknown) {
    switch (method) {
      case 'state':
        return state();
      case 'initialize': {
        const current = account.current();
        const last = state().syncedAt;
        if (current && (!last || Date.now() - Date.parse(last) > 20 * 60_000))
          refresh(current, true);
        return syncing;
      }
      case 'refresh':
        refresh(account.requireSession(), true);
        return syncing;
      case 'exportStatus':
        return exporting;
      case 'connect':
      case 'disconnect':
        await account.change(method === 'connect' ? z.string().parse(input) : null);
        report(null);
        syncStatus(null);
        await changed(true);
        if (method === 'connect') refresh(account.requireSession(), false);
        return state();
      case 'settings':
        return context.workbench.openExternal(origin + '/profile/settings');
    }
    const session = account.requireSession();
    const { courses, files } = session;
    switch (method) {
      case 'syncCourses':
        await courses.syncCanvasCourses();
        break;
      case 'syncCourse':
        await courses.syncCanvasCourse(id.parse(input));
        break;
      case 'archive': {
        const args = z.object({ id, archived: z.boolean() }).parse(input);
        courses.archiveCanvasCourse(args.id, args.archived);
        break;
      }
      case 'page':
        return courses.readCanvasPage(sourceId.parse(input));
      case 'openFile': {
        const source = courses.getSource(sourceId.parse(input));
        const file = await files.read(source);
        session.signal.throwIfAborted();
        return context.workbench.openDocument(await context.resources.file(file));
      }
      case 'openLink': {
        const url = new URL(z.string().max(8192).parse(input), origin);
        if (url.protocol !== 'https:' || url.username || url.password)
          throw new Error('仅支持 HTTPS 链接');
        const source = await courses.linkedCanvasFile(url);
        if (!source) return context.workbench.openExternal(url.href);
        const file = await files.read(source);
        session.signal.throwIfAborted();
        return context.workbench.openDocument(await context.resources.file(file));
      }
      case 'export': {
        const file = await files.read(courses.getSource(sourceId.parse(input)));
        session.signal.throwIfAborted();
        return saveFile(context, file.name, file, session.signal);
      }
      case 'exportCourses':
        return exportCourses(session, z.array(id).min(1).max(1000).parse(input));
      default:
        throw new Error('未知的页面操作');
    }
    session.signal.throwIfAborted();
    await changed();
    return state();
  }

  // 单独的宿主通道。页面和 MCP 均不能通过应用命令请求登录票据。
  const provide = {
    account: () => account.current()?.account ?? null,
    async 'library.references'() {
      const session = account.current();
      if (!session) return [];
      const { files, references, signal } = session;
      const refs = files.references();
      const items = [];
      for (let i = 0; i < refs.length; i += 32) {
        signal.throwIfAborted();
        const batch = await Promise.all(
          refs.slice(i, i + 32).map(async ({ title, path }) => {
            const resource = references.get(path) ?? (await context.resources.file({ path }));
            references.set(path, resource);
            return { title, resource };
          }),
        );
        items.push(...batch);
      }
      signal.throwIfAborted();
      return items;
    },
    async 'connection.call'({ name, caller }) {
      if (name !== 'classroom.ticket' || caller !== 'sjtu.campus')
        throw new Error('未授权的课堂连接');
      return account.current()?.client.classroomLoginUrl() ?? null;
    },
    'notifications.pull': ({ force }) => account.requireSession().notices.pull(force),
    async 'library.list'({ force }) {
      const { courses } = account.requireSession();
      const tree = force ? await courses.syncCanvasCourseTrees() : courses.getCanvasState();
      return libraryTree(tree).entries;
    },
    async 'library.read'({ id }) {
      const { courses, files, signal } = account.requireSession();
      const source = libraryTree(courses.getCanvasState()).sources.get(id);
      if (!source) throw new Error('资料不可用，请刷新课程目录');
      const file = await files.read(courses.getSource(source));
      signal.throwIfAborted();
      return context.resources.file(file);
    },
  } satisfies AppContributions;

  async function refreshAssignments() {
    const { groups, tasks, signal } = account.requireSession();
    const errors: string[] = [];
    let total = 0;
    for (const item of await groups()) {
      signal.throwIfAborted();
      try {
        total += (await tasks.list(item)).length;
      } catch (error) {
        errors.push(`${item.label}：${error instanceof Error ? error.message : '同步失败'}`);
      }
    }
    signal.throwIfAborted();
    await changed();
    return { total, errors, syncedAt: new Date().toISOString() };
  }

  return {
    call,
    provide,
    state,
    changed,
    session: account.requireSession,
    refreshAssignments,
    dispose: account.dispose,
  };
}

export type CanvasBackend = Awaited<ReturnType<typeof canvas>>;
