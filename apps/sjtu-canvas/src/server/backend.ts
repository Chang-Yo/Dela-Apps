import { saveFile } from '../../../../shared/save-file';
import type { AppContext, AppContributions } from '@dela-agent/sdk';
import { z } from 'zod';
import {
  latestTermOf,
  type AssignmentCourseFailure,
  type AssignmentQueryInput,
  type AssignmentQueryResult,
  type AssignmentRefreshResult,
  type AssignmentRefreshStatus,
  type CanvasState,
  type ExportStatus,
  type SyncStatus,
} from '../contract';
import { origin } from './api';
import { libraryTree } from './files';
import { sessions, type CanvasSession } from './session';
import { filterAndPageAssignments } from './tasks';

const id = z.int().positive();
const sourceId = z.string().min(1).max(512);
const disconnected: CanvasState = { connected: false, syncedAt: null, courses: [], items: [] };

/** 页面 IPC 与 MCP 共用的作业查询入参校验规则（基础类型，确保宿主 MCP Schema 可声明）。 */
const assignmentQuerySchema = z.object({
  scope: z.enum(['all', 'currentTerm']).optional(),
  termId: id.optional(),
  termKey: z.string().min(1).max(256).optional(),
  courseId: id.optional(),
  startAt: z.iso.datetime({ offset: true }).optional(),
  endAt: z.iso.datetime({ offset: true }).optional(),
  completed: z.boolean().optional(),
  offset: z.int().nonnegative().optional(),
  limit: z.int().min(1).max(100).optional(),
});

/** 作业后台刷新可选参数：传入 courseIds 时仅重试指定课程（如失败课重试）。 */
const assignmentRefreshSchema = z
  .object({
    courseIds: z.array(id).min(1).max(1000).optional(),
  })
  .optional();

export async function canvas(context: AppContext) {
  const account = await sessions(context);
  function state() {
    return account.current()?.courses.getCanvasState() ?? disconnected;
  }

  /**
   * 通用状态变更广播：
   * - accountChanged=true：仅通知宿主账号变化；
   * - 整课同步/归档等全量操作默认同时刷新 library 与 notifications；
   * - 单独刷新作业必须传 { notifyNotifications: false }，严禁误触发全量强制公告抓取（验收 B09 / T2）。
   */
  async function changed(
    accountChanged = false,
    options: { notifyLibrary?: boolean; notifyNotifications?: boolean } = {},
  ) {
    const { notifyLibrary = true, notifyNotifications = true } = options;
    context.publish('state');
    if (accountChanged) return context.refresh('account');
    if (
      notifyLibrary &&
      context.capabilities.has('library') &&
      (await context.permissions.query('library'))
    ) {
      await context.refresh('library');
    }
    if (
      notifyNotifications &&
      context.capabilities.has('notifications') &&
      (await context.permissions.query('notifications'))
    ) {
      await context.refresh('notifications');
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

  // 作业独立刷新的后台进度状态，避免多课慢网时触碰宿主 IPC 通道 120 秒硬超时。
  let assignmentsSyncing: AssignmentRefreshStatus = null;
  function assignmentSyncStatus(status: AssignmentRefreshStatus) {
    assignmentsSyncing = status;
    context.publish('assignmentsSync', status);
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

  /**
   * 共享作业查询实现：供 MCP query_assignments 与页面 IPC assignmentsQuery 共用，保证口径完全一致。
   * - 未传 scope 与 termId：保持旧 MCP 默认行为（查全部未归档缓存；显式 courseId 可查归档）；
   * - 传 scope='currentTerm' 或 termId：仅查已确认的活动名单范围；若范围未确认或存在歧义，返回空集并透出 scope.status。
   */
  function queryAssignments(input: AssignmentQueryInput = {}): AssignmentQueryResult {
    const { tasks, courses } = account.requireSession();
    const stateSnapshot = courses.getCanvasState();
    const archivedCourseIds = new Set(
      stateSnapshot.courses.filter((c) => c.archived).map((c) => c.id),
    );
    const hasExplicitScope =
      input.scope === 'currentTerm' || input.termId !== undefined || input.termKey !== undefined;
    const scope = courses.resolveCurrentTermScope({
      requestedScope: input.scope,
      termId: input.termId,
      termKey: input.termKey,
    });
    const scopedCourseIds = hasExplicitScope
      ? new Set(scope.status === 'confirmed' ? scope.targetCourseIds : [])
      : null;

    const paged = filterAndPageAssignments(tasks.cached(), {
      input,
      archivedCourseIds,
      scopedCourseIds,
    });

    return {
      ...paged,
      scope,
    };
  }

  /**
   * 共享作业刷新实现（支持全量刷新或指定失败课程重试）：
   * - 通过 session 级去重链路按课完成「分页抓取 -> 校验 -> 单事务原子写三处」；
   * - 绝不调用 context.refresh('notifications')，保证 9 课单页夹具仅产生 1 次名单 + 9 次作业请求（B09 / T2）；
   * - 仅当整轮名单与全部目标课程均成功时，更新该课程集合的 lastFullSyncAt（B04）。
   */
  async function refreshAssignments(options?: {
    courseIds?: number[];
    reportProgress?: boolean;
    signal?: AbortSignal;
  }): Promise<AssignmentRefreshResult> {
    const session = account.requireSession();
    const { courses, tasks, signal } = session;
    const isPartialRetry = Boolean(options?.courseIds?.length);
    const reportProgress = options?.reportProgress ?? false;

    const execute = async (runSignal: AbortSignal): Promise<AssignmentRefreshResult> => {
      runSignal.throwIfAborted();
      const errors: string[] = [];
      const failedCourses: AssignmentCourseFailure[] = [];
      const uncachedFailedCourses: number[] = [];
      let total = 0;
      let succeededCourses = 0;
      let rosterFailed = false;
      let targetCourseIds: number[] = [];

      if (reportProgress) {
        assignmentSyncStatus({ stage: 'running', course: null, done: 0, total: 0 });
      }

      let activeCourses;
      try {
        activeCourses = await courses.listTodoCanvasCourses(runSignal);
      } catch (error) {
        if (runSignal.aborted) runSignal.throwIfAborted();
        rosterFailed = true;
        const message = error instanceof Error ? error.message : '活动课程名单获取失败';
        errors.push(`课程名单：${message}`);
        const syncedAt = new Date().toISOString();
        const scope = courses.resolveCurrentTermScope({ requestedScope: 'all' });
        const cachedTotal = tasks
          .cached()
          .filter((t) => scope.targetCourseIds.includes(t.courseId)).length;
        if (reportProgress) {
          assignmentSyncStatus({ stage: 'error', message });
        }
        return {
          total: 0,
          errors,
          syncedAt,
          targetCourses: 0,
          succeededCourses: 0,
          failedCourses: [],
          uncachedFailedCourses: [],
          cachedTotal,
          // P1-1 修复：名单失败时保留最近有效范围的原 lastFullSyncAt，绝不误抹为空
          lastFullSyncAt: scope.lastFullSyncAt,
          partial: false,
          rosterFailed: true,
          scopeStatus: scope.status,
        };
      }

      runSignal.throwIfAborted();
      // P1-1 防御性去重：即使上层替身或缓存重复返回同 ID 课程，目标课程数、请求数与统计均只计一次
      const uniqueActiveCourses = [
        ...new Map(activeCourses.map((course) => [course.id, course])).values(),
      ];
      const retrySet = isPartialRetry ? new Set(options!.courseIds) : null;
      const targets = retrySet
        ? uniqueActiveCourses.filter((course) => retrySet.has(course.id))
        : uniqueActiveCourses;
      targetCourseIds = targets.map((c) => c.id);
      const cacheStatsBefore = tasks.courseCacheStats();

      for (const [index, course] of targets.entries()) {
        runSignal.throwIfAborted();
        if (reportProgress) {
          assignmentSyncStatus({
            stage: 'running',
            course: course.name,
            done: index,
            total: targets.length,
          });
        }
        try {
          const rows = await session.refreshCourseAssignments(course.id, course, runSignal);
          runSignal.throwIfAborted();
          total += rows.length;
          succeededCourses++;
        } catch (error) {
          if (runSignal.aborted) runSignal.throwIfAborted();
          const reason = error instanceof Error ? error.message : '同步失败';
          const prevStat = cacheStatsBefore.get(course.id);
          const hasCache = prevStat?.hasCache ?? false;
          failedCourses.push({
            courseId: course.id,
            courseName: course.name,
            reason,
            hasCache,
            lastSyncedAt: prevStat?.syncedAt ?? null,
          });
          if (!hasCache) uncachedFailedCourses.push(course.id);
          errors.push(`${course.name}：${reason}`);
        }
      }

      runSignal.throwIfAborted();
      const syncedAt = new Date().toISOString();
      const allActiveIds = activeCourses.map((c) => c.id);
      // 仅在全量刷新且全部目标课程零失败时记录该课程集合的全成功时间（验收 B04）
      if (!isPartialRetry && !rosterFailed && failedCourses.length === 0) {
        courses.recordScopeFullSync(allActiveIds, syncedAt);
      }

      const scope = courses.resolveCurrentTermScope({ requestedScope: 'all' });
      const activeIdSet = new Set(allActiveIds);
      const cachedTotal = tasks.cached().filter((t) => activeIdSet.has(t.courseId)).length;

      runSignal.throwIfAborted();
      // 关键修复（B09 / T2）：作业刷新只发布 state 事件并在目录确有写入时刷新 library，禁止触发 notifications 全量拉取
      await changed(false, {
        notifyLibrary: succeededCourses > 0,
        notifyNotifications: false,
      });

      runSignal.throwIfAborted();
      if (reportProgress) {
        if (failedCourses.length > 0 && succeededCourses === 0) {
          assignmentSyncStatus({
            stage: 'error',
            message: errors.join('\n') || '作业同步失败',
          });
        } else {
          assignmentSyncStatus(null);
        }
      }

      return {
        total,
        errors,
        syncedAt,
        targetCourses: targetCourseIds.length,
        succeededCourses,
        failedCourses,
        uncachedFailedCourses,
        cachedTotal,
        lastFullSyncAt: scope.lastFullSyncAt,
        partial: failedCourses.length > 0 && succeededCourses > 0,
        rosterFailed: false,
        scopeStatus: scope.status,
      };
    };

    // 仅对全量作业刷新合并同会话在途批次，避免与前端手动点击或 MCP 并发重复拉取名单
    const runSignal = options?.signal ? AbortSignal.any([signal, options.signal]) : signal;
    return isPartialRetry ? execute(runSignal) : session.runBatchRefresh(execute, options?.signal);
  }

  /** 启动后台作业刷新（供页面 IPC 调用，立即返回进度状态而不阻塞 IPC 通道）。 */
  function startAssignmentsRefresh(courseIds?: number[]): AssignmentRefreshStatus {
    if (assignmentsSyncing?.stage === 'running') return assignmentsSyncing;
    const session = account.requireSession();
    void refreshAssignments({ courseIds, reportProgress: true }).catch((error) => {
      if (!session.signal.aborted) {
        assignmentSyncStatus({
          stage: 'error',
          message: error instanceof Error ? error.message : '作业同步失败',
        });
      }
    });
    return assignmentsSyncing;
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
      case 'assignmentsSyncStatus':
        return assignmentsSyncing;
      case 'connect':
      case 'disconnect':
        await account.change(method === 'connect' ? z.string().parse(input) : null);
        report(null);
        syncStatus(null);
        assignmentSyncStatus(null);
        await changed(true);
        if (method === 'connect') refresh(account.requireSession(), false);
        return state();
      case 'settings':
        return context.workbench.openExternal(origin + '/profile/settings');
    }
    const session = account.requireSession();
    const { courses, files } = session;
    switch (method) {
      case 'assignmentsQuery':
        return queryAssignments(assignmentQuerySchema.parse(input ?? {}));
      case 'assignmentsRefresh': {
        const parsed = assignmentRefreshSchema.parse(input);
        return startAssignmentsRefresh(parsed?.courseIds);
      }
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

  return {
    call,
    provide,
    state,
    changed,
    session: account.requireSession,
    queryAssignments,
    refreshAssignments,
    dispose: account.dispose,
  };
}

export type CanvasBackend = Awaited<ReturnType<typeof canvas>>;
