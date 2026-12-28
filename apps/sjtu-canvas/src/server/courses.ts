import type { DatabaseSync } from 'node:sqlite';
import {
  latestTermOf,
  type AssignmentCourseCoverage,
  type AssignmentScopeStatus,
  type AssignmentScopeSummary,
  type AssignmentTermOption,
  type CanvasCourse,
  type CanvasState,
  type SourceItem,
} from '../contract';
import { coursesPath, num, origin, row, str, type CanvasClient, type Row } from './api';
import {
  normalizeAssignmentAttachment,
  normalizeDueAt,
  parseCourseAssignmentRows,
  type CanvasTasks,
  type ParsedAssignmentEntry,
  type StoredAssignmentTask,
} from './tasks';

export interface StoredSource {
  id: string;
  courseId: number;
  title: string;
  kind: 'file' | 'assignment' | 'page' | 'discussion' | 'link';
  html?: string;
  url?: string;
  fileId?: number;
  mime?: string;
  size?: number;
  dueAt?: string | null;
  /** 非字符串或损坏日期归一化后的异常标记（P2-4：与主动取消 null 区分）。 */
  dueAtInvalid?: boolean;
  updatedAt?: string | null;
  pageUrl?: string;
}

/** 活动课程名单条目（来自 enrollment_state=active&include[]=term）。 */
export interface ActiveCourseRosterEntry {
  id: number;
  name: string;
  code: string;
  termId: number | null;
  termName: string;
  termStartAt: string | null;
  termEndAt: string | null;
}

/** 存储在 canvas_settings['canvas-assignments-meta:v1'] 中的独立版本化覆盖元数据。 */
interface AssignmentsMetaV1 {
  roster: {
    fetchedAt: string;
    courses: ActiveCourseRosterEntry[];
  } | null;
  lastRosterAttemptAt: string | null;
  lastRosterError: string | null;
  courses: Record<
    string,
    {
      lastAttemptAt: string | null;
      lastSuccessAt: string | null;
      lastError: string | null;
      emptyConfirmed: boolean;
      version: number;
    }
  >;
  /** 按排序后的目标课程 ID 集合记录最近全成功时间，避免范围变更后沿用旧范围的全成功时间。 */
  scopeFullSync: Record<string, string>;
}

const ASSIGNMENTS_META_KEY = 'canvas-assignments-meta:v1';

/** 从 Canvas 课程原始行提取学期元数据（明确区分空值与未标注）。 */
function parseTermMeta(course: Row): {
  termId: number | null;
  termName: string;
  termStartAt: string | null;
  termEndAt: string | null;
} {
  const term = row(course.term);
  const rawId = term.id;
  const termId =
    typeof rawId === 'number' && Number.isSafeInteger(rawId) && rawId > 0 ? rawId : null;
  const termName = str(term.name).trim() || '未标注学期';
  const rawStart = str(term.start_at).trim();
  const rawEnd = str(term.end_at).trim();
  return {
    termId,
    termName,
    termStartAt: rawStart || null,
    termEndAt: rawEnd || null,
  };
}

/** 计算学期的稳定键：优先数值 ID，缺失时退回学期名称；完全缺失返回 null。 */
function termKeyOf(course: { termId: number | null; termName: string }): string | null {
  if (course.termId !== null) return `id:${course.termId}`;
  if (course.termName && course.termName !== '未标注学期') return `name:${course.termName}`;
  return null;
}

/** 计算课程集合的规范签名键，用于隔离不同课程范围的 lastFullSyncAt。 */
export function assignmentScopeSignature(courseIds: number[]): string {
  return [...new Set(courseIds)].sort((a, b) => a - b).join(',');
}

/** 从节点列表中移除某个根文件夹及其全部后代节点（保留其他分支与用户引用原样不动）。 */
function stripSubtree(items: SourceItem[], rootId: string): SourceItem[] {
  const removed = new Set([rootId]);
  // 使用固定点扩散清理多级子节点（例如作业 -> 我的提交 -> 附件文件）
  for (let changed = true; changed;) {
    changed = false;
    for (const item of items) {
      if (item.parentId && removed.has(item.parentId) && !removed.has(item.id)) {
        removed.add(item.id);
        changed = true;
      }
    }
  }
  return items.filter((item) => !removed.has(item.id));
}

/** 从节点列表中提取某个根文件夹及其全部后代节点。 */
function extractSubtree(items: SourceItem[], rootId: string): SourceItem[] {
  if (!items.some((item) => item.id === rootId)) return [];
  const kept = new Set([rootId]);
  for (let changed = true; changed;) {
    changed = false;
    for (const item of items) {
      if (item.parentId && kept.has(item.parentId) && !kept.has(item.id)) {
        kept.add(item.id);
        changed = true;
      }
    }
  }
  return items.filter((item) => kept.has(item.id));
}

/** 由单一批已校验的作业记录同时构建 `<courseId>:assignments` 目录子树和对应 canvas_sources。 */
function buildAssignmentSubtreeAndSources(
  courseId: number,
  entries: ParsedAssignmentEntry[],
): {
  subtreeItems: SourceItem[];
  assignmentSources: StoredSource[];
  attachmentSources: StoredSource[];
} {
  if (!entries.length) {
    return { subtreeItems: [], assignmentSources: [], attachmentSources: [] };
  }
  const rootId = `${courseId}:assignments`;
  const subtreeItems: SourceItem[] = [
    {
      id: rootId,
      parentId: null,
      courseId,
      name: '作业',
      kind: 'folder',
      sourceId: null,
    },
  ];
  const assignmentSources: StoredSource[] = [];
  const attachmentSources: StoredSource[] = [];

  for (const entry of entries) {
    const { sourceId, task, descriptionHtml, rawUrl, attachments } = entry;
    const dueAt = task.dueAt ?? null;
    assignmentSources.push({
      id: sourceId,
      courseId,
      title: task.title,
      kind: 'assignment',
      html: descriptionHtml,
      dueAt,
      // P2-4：始终同步写入当前版本的 dueAtInvalid（含 false），确保后续明确 null 可清除旧异常标记
      dueAtInvalid: task.dueAtInvalid === true,
      url: rawUrl,
      updatedAt: task.updatedAt ?? null,
    });
    subtreeItems.push({
      id: sourceId,
      parentId: rootId,
      courseId,
      name: task.title,
      kind: 'assignment',
      sourceId,
      dueAt,
      statusLabel: task.statusLabel,
    });

    if (attachments.length) {
      const submissionId = `${sourceId}:submission`;
      subtreeItems.push({
        id: submissionId,
        parentId: sourceId,
        courseId,
        name: '我的提交',
        kind: 'folder',
        sourceId: null,
      });
      for (const att of attachments) {
        // P2-2：与等价比较复用同一规范化函数，彻底消除 display_name 为空时的命名分歧
        const normalized = normalizeAssignmentAttachment(att);
        if (!normalized.id) continue;
        const fileSourceId = `canvas-file:${normalized.id}`;
        attachmentSources.push({
          id: fileSourceId,
          courseId,
          title: normalized.name,
          kind: 'file',
          fileId: normalized.id,
          mime: normalized.contentType,
          size: normalized.size,
          updatedAt: normalized.updatedAt,
        });
        subtreeItems.push({
          id: `${submissionId}/${fileSourceId}`,
          parentId: submissionId,
          courseId,
          name: normalized.name,
          kind: 'file',
          sourceId: fileSourceId,
        });
      }
    }
  }

  return { subtreeItems, assignmentSources, attachmentSources };
}

/** 构造空版本的作业覆盖元数据。 */
function emptyMeta(): AssignmentsMetaV1 {
  return {
    roster: null,
    lastRosterAttemptAt: null,
    lastRosterError: null,
    courses: {},
    scopeFullSync: {},
  };
}

/** 合并提交附件元数据到已有文件来源：保护已缓存课件的 updatedAt/size/mime/title 不被稀疏附件冲掉（T3）。 */
function mergeFileSource(existing: StoredSource, incoming: StoredSource): StoredSource {
  return {
    ...existing,
    ...incoming,
    title: incoming.title || existing.title,
    mime: incoming.mime || existing.mime,
    size: incoming.size && incoming.size > 0 ? incoming.size : existing.size,
    updatedAt: incoming.updatedAt ?? existing.updatedAt ?? null,
  };
}

export function coursesStore(
  db: DatabaseSync,
  client: CanvasClient,
  tasks: CanvasTasks,
  signal: AbortSignal,
  now: () => number = () => Date.now(),
) {
  const { request, list } = client;
  db.exec(`
  CREATE TABLE IF NOT EXISTS canvas_courses (
    id INTEGER PRIMARY KEY,
    data TEXT NOT NULL,
    items TEXT NOT NULL DEFAULT '[]'
  );
  CREATE TABLE IF NOT EXISTS canvas_sources (id TEXT PRIMARY KEY, course_id INTEGER NOT NULL, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS canvas_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`);

  // 由 session 层挂载按课在途去重后的统一作业刷新函数，确保整课同步与单独刷新走同一路径
  let sharedAssignmentRefresh:
    | ((
        courseId: number,
        fallbackMeta?: Partial<ActiveCourseRosterEntry>,
        callSignal?: AbortSignal,
      ) => Promise<StoredAssignmentTask[]>)
    | null = null;
  let sharedRosterLoader:
    | ((callSignal?: AbortSignal) => Promise<ActiveCourseRosterEntry[]>)
    | null = null;

  function setSharedRefreshers(handlers: {
    refreshCourseAssignments: (
      courseId: number,
      fallbackMeta?: Partial<ActiveCourseRosterEntry>,
      callSignal?: AbortSignal,
    ) => Promise<StoredAssignmentTask[]>;
    loadActiveRoster: (callSignal?: AbortSignal) => Promise<ActiveCourseRosterEntry[]>;
  }) {
    sharedAssignmentRefresh = handlers.refreshCourseAssignments;
    sharedRosterLoader = handlers.loadActiveRoster;
  }

  /**
   * 短写事务封装：
   * - 进入前检查 AbortSignal，避免会话已关闭时继续写库；
   * - 捕获异常时仅当 db.isTransaction 仍为 true 才执行 ROLLBACK，防止 SQLite 自动回滚后抛出次生异常掩盖根因（B01）。
   */
  function transaction<T>(save: () => T): T {
    signal.throwIfAborted();
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = save();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // 忽略回滚次生错误，确保原始故障被完整向上抛出
        }
      }
      throw error;
    }
  }

  /** 读取独立版本化的作业覆盖元数据（损坏或缺失时安全降级为空结构）。 */
  function readAssignmentsMeta(): AssignmentsMetaV1 {
    const record = db
      .prepare('SELECT value FROM canvas_settings WHERE key = ?')
      .get(ASSIGNMENTS_META_KEY) as { value: string } | undefined;
    if (!record) return emptyMeta();
    try {
      const parsed = JSON.parse(record.value) as Partial<AssignmentsMetaV1>;
      return {
        roster: parsed.roster ?? null,
        lastRosterAttemptAt: parsed.lastRosterAttemptAt ?? null,
        lastRosterError: parsed.lastRosterError ?? null,
        courses: parsed.courses && typeof parsed.courses === 'object' ? parsed.courses : {},
        scopeFullSync:
          parsed.scopeFullSync && typeof parsed.scopeFullSync === 'object'
            ? parsed.scopeFullSync
            : {},
      };
    } catch {
      return emptyMeta();
    }
  }

  /** 写入独立版本化的作业覆盖元数据（供事务内或单步错误记录复用）。 */
  function writeAssignmentsMeta(meta: AssignmentsMetaV1): void {
    db.prepare('INSERT OR REPLACE INTO canvas_settings VALUES (?, ?)').run(
      ASSIGNMENTS_META_KEY,
      JSON.stringify(meta),
    );
  }

  function getCanvasState(): CanvasState {
    const rows = db.prepare('SELECT data, items FROM canvas_courses').all();
    const synced = db
      .prepare("SELECT value FROM canvas_settings WHERE key = 'canvas-sync'")
      .get() as { value: string } | undefined;
    return {
      connected: true,
      syncedAt: synced?.value ?? null,
      courses: rows.map((r) => JSON.parse(String(r.data))),
      items: rows.flatMap((r) => JSON.parse(String(r.items))),
    };
  }

  async function syncCanvasCourses(): Promise<CanvasState> {
    return storeCanvasCourses(await list(coursesPath));
  }

  function storeCanvasCourses(courses: Row[]): CanvasState {
    // 将旧课程读取移入 BEGIN IMMEDIATE 事务内，避免并发归档或同步状态在读改写之间丢失
    transaction(() => {
      const oldRows = db.prepare('SELECT id, data FROM canvas_courses').all();
      const old = new Map<number, CanvasCourse>(
        oldRows.map((r) => [Number(r.id), JSON.parse(String(r.data)) as CanvasCourse]),
      );
      const insert = db.prepare(
        'INSERT INTO canvas_courses(id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data=excluded.data',
      );
      for (const course of courses) {
        const id = num(course.id);
        if (!id) continue;
        const previous = old.get(id);
        const termMeta = parseTermMeta(course);
        const data: CanvasCourse = {
          id,
          name: str(course.name).trim() || str(course.course_code).trim() || `课程 ${id}`,
          term: termMeta.termName,
          termId: termMeta.termId,
          termStartAt: termMeta.termStartAt,
          termEndAt: termMeta.termEndAt,
          code: str(course.course_code),
          syncedAt: previous?.syncedAt ?? null,
          error: previous?.error ?? null,
          archived: previous?.archived ?? false,
        };
        insert.run(id, JSON.stringify(data));
      }
      // 保留已无权访问的历史课程和项目引用；更新资料全局同步时间戳
      db.prepare("INSERT OR REPLACE INTO canvas_settings VALUES ('canvas-sync', ?)").run(
        new Date(now()).toISOString(),
      );
    });
    return getCanvasState();
  }

  /**
   * 原子提交单门课程的作业批次（方案 4.1 第 3–5 步）：
   * 在同一短事务内同时写入：
   * 1. 若为尚未入库的新活动课，补建最小 canvas_courses 行（保持 syncedAt=null，确保宿主资料库校验通过）；
   * 2. 替换 `<courseId>:assignments` 子树，原样保留文件/讨论/模块分支；
   * 3. 更新 `canvas_assignments` 任务快照；
   * 4. 更新作业 `canvas_sources`（校验课程归属，杜绝跨课覆写）；
   * 5. 合并写入提交附件 `canvas-file:*`（保护已有课件完整元数据）；
   * 6. 更新 `canvas-assignments-meta:v1` 中该课的成功时间与确认空集标记。
   */
  function commitCourseAssignments(
    courseMeta: ActiveCourseRosterEntry,
    rawRows: Row[],
    syncedAt = new Date(now()).toISOString(),
  ): StoredAssignmentTask[] {
    const courseId = courseMeta.id;
    const parsedEntries = parseCourseAssignmentRows(
      { id: String(courseId), label: courseMeta.name },
      rawRows,
      syncedAt,
    );
    const { subtreeItems, assignmentSources, attachmentSources } = buildAssignmentSubtreeAndSources(
      courseId,
      parsedEntries,
    );
    const storedTasks = parsedEntries.map((entry) => entry.task);

    transaction(() => {
      const existingRow = db
        .prepare('SELECT data, items FROM canvas_courses WHERE id = ?')
        .get(courseId) as { data: string; items: string } | undefined;

      let courseData: CanvasCourse;
      let existingItems: SourceItem[];

      if (!existingRow) {
        // 新活动课尚无目录记录时，仅补建基础课程行，绝不伪造整课 syncedAt
        courseData = {
          id: courseId,
          name: courseMeta.name,
          term: courseMeta.termName,
          termId: courseMeta.termId,
          termStartAt: courseMeta.termStartAt,
          termEndAt: courseMeta.termEndAt,
          code: courseMeta.code,
          syncedAt: null,
          error: null,
          archived: false,
        };
        existingItems = [];
      } else {
        const parsedCourse = JSON.parse(existingRow.data) as CanvasCourse;
        courseData = {
          ...parsedCourse,
          name: parsedCourse.name || courseMeta.name,
          term: parsedCourse.term || courseMeta.termName,
          termId: courseMeta.termId ?? parsedCourse.termId,
          termStartAt: courseMeta.termStartAt ?? parsedCourse.termStartAt,
          termEndAt: courseMeta.termEndAt ?? parsedCourse.termEndAt,
        };
        existingItems = JSON.parse(existingRow.items) as SourceItem[];
      }

      const preservedItems = stripSubtree(existingItems, `${courseId}:assignments`);
      const nextItems = [...preservedItems, ...subtreeItems];

      // 注意顺序：先写任务、再写目录、再写来源，任意一步被 SQLite 触发器或约束拒绝都会整课回滚（验收 B01）
      tasks.writeCourseTasks(
        { id: String(courseId), label: courseData.name },
        storedTasks,
        syncedAt,
      );

      if (!existingRow) {
        db.prepare('INSERT INTO canvas_courses(id, data, items) VALUES (?, ?, ?)').run(
          courseId,
          JSON.stringify(courseData),
          JSON.stringify(nextItems),
        );
      } else {
        db.prepare('UPDATE canvas_courses SET data = ?, items = ? WHERE id = ?').run(
          JSON.stringify(courseData),
          JSON.stringify(nextItems),
          courseId,
        );
      }

      const getSourceRow = db.prepare('SELECT course_id, data FROM canvas_sources WHERE id = ?');
      const upsertSource = db.prepare('INSERT OR REPLACE INTO canvas_sources VALUES (?, ?, ?)');

      for (const source of assignmentSources) {
        const current = getSourceRow.get(source.id) as
          | { course_id: number; data: string }
          | undefined;
        // 核对课程归属，禁止跨课覆写同 ID 记录
        if (current && Number(current.course_id) !== courseId) {
          throw new Error(`作业来源归属冲突：${source.id}`);
        }
        upsertSource.run(source.id, courseId, JSON.stringify(source));
      }

      for (const attachment of attachmentSources) {
        const current = getSourceRow.get(attachment.id) as
          | { course_id: number; data: string }
          | undefined;
        if (current && Number(current.course_id) !== courseId) {
          // 其他课程的文件来源保持原样，不破坏现有文件引用
          continue;
        }
        const merged = current
          ? mergeFileSource(JSON.parse(current.data) as StoredSource, attachment)
          : attachment;
        upsertSource.run(merged.id, courseId, JSON.stringify(merged));
      }

      const meta = readAssignmentsMeta();
      const prevCourse = meta.courses[String(courseId)];
      meta.courses[String(courseId)] = {
        lastAttemptAt: syncedAt,
        lastSuccessAt: syncedAt,
        lastError: null,
        emptyConfirmed: parsedEntries.length === 0,
        version: (prevCourse?.version ?? 0) + 1,
      };
      writeAssignmentsMeta(meta);
    });

    return storedTasks;
  }

  /** 记录单课作业刷新失败（不改动任务、目录、来源及 lastSuccessAt）。 */
  function recordCourseAssignmentError(courseId: number, reason: string, attemptedAt: string) {
    if (signal.aborted) return;
    transaction(() => {
      const meta = readAssignmentsMeta();
      const prev = meta.courses[String(courseId)];
      meta.courses[String(courseId)] = {
        lastAttemptAt: attemptedAt,
        lastSuccessAt: prev?.lastSuccessAt ?? null,
        lastError: reason,
        emptyConfirmed: prev?.emptyConfirmed ?? false,
        version: prev?.version ?? 0,
      };
      writeAssignmentsMeta(meta);
    });
  }

  /** 仅在活动课程名单全部分页成功后调用，整体替换最近有效名单。 */
  function saveActiveRoster(courses: ActiveCourseRosterEntry[], fetchedAt: string) {
    transaction(() => {
      const meta = readAssignmentsMeta();
      meta.roster = { fetchedAt, courses };
      meta.lastRosterAttemptAt = fetchedAt;
      meta.lastRosterError = null;
      writeAssignmentsMeta(meta);
    });
  }

  /** 名单拉取失败时仅记录失败信息与尝试时间，完整保留上次有效名单范围。 */
  function recordRosterError(reason: string, attemptedAt: string) {
    if (signal.aborted) return;
    transaction(() => {
      const meta = readAssignmentsMeta();
      meta.lastRosterAttemptAt = attemptedAt;
      meta.lastRosterError = reason;
      writeAssignmentsMeta(meta);
    });
  }

  /** 仅在整轮名单与当前目标范围全部课程都成功时记录该课程集合的全成功时间。 */
  function recordScopeFullSync(courseIds: number[], syncedAt: string) {
    transaction(() => {
      const meta = readAssignmentsMeta();
      meta.scopeFullSync[assignmentScopeSignature(courseIds)] = syncedAt;
      writeAssignmentsMeta(meta);
    });
  }

  /**
   * 确定性当前学期范围解析器（杜绝调用 latestTermOf 猜测未来学期）：
   * 1) 剔除已归档课程；
   * 2) 缺失 term.id 且无有效名称的课程单列至 unverifiedTermCourseIds；
   * 3) 有标识学期相对 now() 分为 active / future / ended / undated 四类；
   * 4) 自动模式：仅当恰好 1 个 active 学期，或无 active 且恰好 1 个 undated 学期时自动选中；
   *    否则返回 ambiguous 或 unconfirmed，交由用户显式选择，绝不静默回退到全部历史。
   */
  function resolveCurrentTermScope(
    options: {
      requestedScope?: 'all' | 'currentTerm';
      termId?: number;
      termKey?: string;
    } = {},
  ): AssignmentScopeSummary {
    const hasTermSelector = options.termId !== undefined || options.termKey !== undefined;
    const requestedScope = options.requestedScope ?? (hasTermSelector ? 'currentTerm' : 'all');
    const meta = readAssignmentsMeta();
    const state = getCanvasState();
    const archivedSet = new Set(state.courses.filter((c) => c.archived).map((c) => c.id));
    const cacheStats = tasks.courseCacheStats();
    const nowMs = now();

    const buildCourseCoverage = (
      entries: Array<{ id: number; name: string; termKey: string | null }>,
    ): AssignmentCourseCoverage[] =>
      entries.map((entry) => {
        const cov = meta.courses[String(entry.id)];
        const stat = cacheStats.get(entry.id);
        return {
          courseId: entry.id,
          courseName: entry.name,
          termKey: entry.termKey,
          lastAttemptAt: cov?.lastAttemptAt ?? null,
          lastSuccessAt: cov?.lastSuccessAt ?? stat?.syncedAt ?? null,
          lastError: cov?.lastError ?? null,
          hasCache: stat?.hasCache ?? false,
          cachedCount: stat?.count ?? 0,
          emptyConfirmed: cov?.emptyConfirmed ?? false,
        };
      });

    if (!meta.roster) {
      return {
        status: 'unconfirmed',
        requestedScope,
        selectedTermKey: null,
        selectedTermId: null,
        selectedTermName: null,
        rosterFetchedAt: null,
        rosterError: meta.lastRosterError,
        rosterStale: Boolean(meta.lastRosterError),
        targetCourseIds: [],
        candidateTerms: [],
        unverifiedTermCourseIds: [],
        lastFullSyncAt: null,
        courses: buildCourseCoverage(
          state.courses
            .filter((c) => !c.archived)
            .map((c) => ({
              id: c.id,
              name: c.name,
              termKey: termKeyOf({ termId: c.termId ?? null, termName: c.term }),
            })),
        ),
      };
    }

    const activeEntries = meta.roster.courses.filter((course) => !archivedSet.has(course.id));
    if (!activeEntries.length) {
      return {
        status: 'empty_roster',
        requestedScope,
        selectedTermKey: null,
        selectedTermId: null,
        selectedTermName: null,
        rosterFetchedAt: meta.roster.fetchedAt,
        rosterError: meta.lastRosterError,
        rosterStale: Boolean(meta.lastRosterError),
        targetCourseIds: [],
        candidateTerms: [],
        unverifiedTermCourseIds: [],
        lastFullSyncAt: meta.scopeFullSync[assignmentScopeSignature([])] ?? null,
        courses: [],
      };
    }

    const unverifiedTermCourseIds: number[] = [];
    const termBuckets = new Map<string, AssignmentTermOption>();

    for (const course of activeEntries) {
      const key = termKeyOf(course);
      if (!key) {
        unverifiedTermCourseIds.push(course.id);
        continue;
      }
      let bucket = termBuckets.get(key);
      if (!bucket) {
        const startMs = course.termStartAt ? Date.parse(course.termStartAt) : Number.NaN;
        const endMs = course.termEndAt ? Date.parse(course.termEndAt) : Number.NaN;
        const hasStart = Number.isFinite(startMs);
        const hasEnd = Number.isFinite(endMs);
        let status: AssignmentTermOption['status'] = 'undated';
        if (hasStart || hasEnd) {
          if (hasStart && nowMs < startMs) status = 'future';
          else if (hasEnd && nowMs > endMs) status = 'ended';
          else status = 'active';
        }
        bucket = {
          key,
          termId: course.termId,
          name: course.termName,
          startAt: course.termStartAt,
          endAt: course.termEndAt,
          courseIds: [],
          status,
        };
        termBuckets.set(key, bucket);
      }
      bucket.courseIds.push(course.id);
    }

    const candidateTerms = [...termBuckets.values()];
    const activeTerms = candidateTerms.filter((term) => term.status === 'active');
    const undatedTerms = candidateTerms.filter((term) => term.status === 'undated');

    let status: AssignmentScopeStatus = 'unconfirmed';
    let selected: AssignmentTermOption | null = null;

    if (options.termId !== undefined || options.termKey !== undefined) {
      // P2-3 修复：支持通过 termKey 选择无数值 ID 的仅名称学期；若同时传 termId 与 termKey 须指向同一候选，否则按未确认处理
      const matchedById =
        options.termId !== undefined
          ? (candidateTerms.find((term) => term.termId === options.termId) ?? null)
          : null;
      const matchedByKey =
        options.termKey !== undefined
          ? (candidateTerms.find((term) => term.key === options.termKey) ?? null)
          : null;

      if (options.termId !== undefined && options.termKey !== undefined) {
        if (matchedById && matchedByKey && matchedById.key === matchedByKey.key) {
          selected = matchedById;
          status = 'confirmed';
        } else {
          status = 'unconfirmed';
        }
      } else {
        const matched = options.termId !== undefined ? matchedById : matchedByKey;
        if (matched) {
          selected = matched;
          status = 'confirmed';
        } else {
          status = 'unconfirmed';
        }
      }
    } else if (activeTerms.length === 1) {
      selected = activeTerms[0]!;
      status = 'confirmed';
    } else if (activeTerms.length === 0 && undatedTerms.length === 1) {
      selected = undatedTerms[0]!;
      status = 'confirmed';
    } else if (candidateTerms.length > 0) {
      status = 'ambiguous';
    } else {
      status = 'unconfirmed';
    }

    const targetCourseIds =
      requestedScope === 'all' && !hasTermSelector
        ? activeEntries.map((c) => c.id)
        : selected
          ? [...selected.courseIds]
          : [];

    const scopeSig = assignmentScopeSignature(targetCourseIds);
    return {
      status,
      requestedScope,
      selectedTermKey: selected?.key ?? null,
      selectedTermId: selected?.termId ?? null,
      selectedTermName: selected?.name ?? null,
      rosterFetchedAt: meta.roster.fetchedAt,
      rosterError: meta.lastRosterError,
      rosterStale: Boolean(meta.lastRosterError),
      targetCourseIds,
      candidateTerms,
      unverifiedTermCourseIds,
      lastFullSyncAt: meta.scopeFullSync[scopeSig] ?? null,
      courses: buildCourseCoverage(
        activeEntries.map((entry) => ({
          id: entry.id,
          name: entry.name,
          termKey: termKeyOf(entry),
        })),
      ),
    };
  }

  /** 读取单门课程在本地缓存中的基础元信息，供单独同步作业时补齐回退元数据。 */
  function getCourseRosterMeta(courseId: number): ActiveCourseRosterEntry | null {
    const meta = readAssignmentsMeta();
    const fromRoster = meta.roster?.courses.find((c) => c.id === courseId);
    if (fromRoster) return fromRoster;
    const fromCourses = getCanvasState().courses.find((c) => c.id === courseId);
    if (!fromCourses) return null;
    return {
      id: fromCourses.id,
      name: fromCourses.name,
      code: fromCourses.code,
      termId: fromCourses.termId ?? null,
      termName: fromCourses.term,
      termStartAt: fromCourses.termStartAt ?? null,
      termEndAt: fromCourses.termEndAt ?? null,
    };
  }

  const syncing = new Map<number, Promise<CanvasState>>();
  function syncCanvasCourse(id: number): Promise<CanvasState> {
    const existing = syncing.get(id);
    if (existing) return existing;
    const work = syncCourse(id).finally(() => syncing.delete(id));
    syncing.set(id, work);
    return work;
  }

  async function syncCourse(id: number): Promise<CanvasState> {
    const course = getCanvasState().courses.find((c) => c.id === id);
    if (!course) throw new Error('课程不存在，请刷新课程列表');
    const items: SourceItem[] = [];
    // 将权威内容源（文件/讨论）与模块占位符分离：占位符收尾时必须使用 INSERT OR IGNORE，杜绝覆写完整作业源（B02）
    const authoritativeSources = new Map<string, StoredSource>();
    const placeholderSources = new Map<string, StoredSource>();
    const errors: string[] = [];
    const oldItems = getCanvasState().items.filter((i) => i.courseId === id);
    const group = (key: string, name: string) => {
      const groupId = `${id}:${key}`;
      items.push({
        id: groupId,
        parentId: null,
        courseId: id,
        name,
        kind: 'folder',
        sourceId: null,
      });
      return groupId;
    };
    const file = (f: Row, parentId: string) => {
      const fileId = num(f.id);
      if (!fileId) return;
      const sourceId = `canvas-file:${fileId}`;
      const name = str(f.display_name).trim() || str(f.filename).trim() || `文件 ${fileId}`;
      authoritativeSources.set(sourceId, {
        id: sourceId,
        courseId: id,
        title: name,
        kind: 'file',
        fileId,
        mime: str(f['content-type']),
        size: num(f.size),
        updatedAt: str(f.updated_at) || null,
      });
      items.push({
        id: `${parentId}/${sourceId}`,
        parentId,
        courseId: id,
        name,
        kind: 'file',
        sourceId,
      });
    };
    const branch = async (key: string, name: string, build: () => Promise<void>) => {
      const start = items.length;
      try {
        await build();
      } catch (error) {
        // 会话销毁或外部取消时立即重抛，严禁把 AbortError 吞进 errors[] 后继续写库（T4）
        if (signal.aborted) signal.throwIfAborted();
        items.splice(start);
        if (key !== 'assignments') {
          const rootId = `${id}:${key}`;
          const keep = new Set([rootId]);
          for (let changed = true; changed;) {
            changed = false;
            for (const item of oldItems)
              if (item.parentId && keep.has(item.parentId) && !keep.has(item.id)) {
                keep.add(item.id);
                changed = true;
              }
          }
          items.push(...oldItems.filter((item) => keep.has(item.id)));
        }
        errors.push(`${name}：${error instanceof Error ? error.message : '同步失败'}`);
      }
    };

    // 各分区独立同步，读取失败的分区保留原有缓存。
    await branch('files', '文件', async () => {
      const [folders, files] = await Promise.all([
        list(`courses/${id}/folders?per_page=50`),
        list(`courses/${id}/files?per_page=50`),
      ]);
      const rootId = group('files', '文件');
      const roots = new Set(
        folders.filter((f) => f.parent_folder_id === null).map((f) => num(f.id)),
      );
      const known = new Set(folders.map((f) => num(f.id)));
      for (const f of folders) {
        const fid = num(f.id);
        if (!fid || roots.has(fid)) continue;
        items.push({
          id: `folder:${fid}`,
          parentId:
            roots.has(num(f.parent_folder_id)) || !known.has(num(f.parent_folder_id))
              ? rootId
              : `folder:${num(f.parent_folder_id)}`,
          courseId: id,
          name: str(f.name) || '未命名文件夹',
          kind: 'folder',
          sourceId: null,
        });
      }
      for (const f of files)
        file(
          f,
          roots.has(num(f.folder_id)) || !known.has(num(f.folder_id))
            ? rootId
            : `folder:${num(f.folder_id)}`,
        );
    });

    // 作业分区复用会话级共享「分页抓取 -> 校验 -> 原子提交」流程，不在 syncCourse 内存暂存作业子树
    await branch('assignments', '作业', async () => {
      if (sharedAssignmentRefresh) {
        await sharedAssignmentRefresh(id, {
          id,
          name: course.name,
          code: course.code,
          termId: course.termId ?? null,
          termName: course.term,
          termStartAt: course.termStartAt ?? null,
          termEndAt: course.termEndAt ?? null,
        });
        return;
      }
      const rows = await list(`courses/${id}/assignments?include[]=submission&per_page=50`);
      commitCourseAssignments(
        {
          id,
          name: course.name,
          code: course.code,
          termId: course.termId ?? null,
          termName: course.term,
          termStartAt: course.termStartAt ?? null,
          termEndAt: course.termEndAt ?? null,
        },
        rows,
      );
    });

    await branch('discussions', '通知与讨论', async () => {
      // 默认列表只含讨论；带 only_announcements 参数（不论取值）只返回公告，两者不相交。
      const [topics, announcements] = await Promise.all([
        list(`courses/${id}/discussion_topics?per_page=50`),
        list(`courses/${id}/discussion_topics?per_page=50&only_announcements=true`),
      ]);
      const rows = [...topics, ...announcements];
      if (!rows.length) return;
      const rootId = group('discussions', '通知与讨论');
      for (const d of rows) {
        const sourceId = `canvas-discussion:${id}:${num(d.id)}`;
        authoritativeSources.set(sourceId, {
          id: sourceId,
          courseId: id,
          title: str(d.title) || '未命名讨论',
          kind: 'discussion',
          html: str(d.message),
          url: str(d.html_url),
          updatedAt: str(d.last_reply_at) || null,
        });
        items.push({
          id: sourceId,
          parentId: rootId,
          courseId: id,
          name: str(d.title) || '未命名讨论',
          kind: 'discussion',
          sourceId,
        });
      }
    });

    await branch('modules', '课程模块', async () => {
      const modules = await list(`courses/${id}/modules?per_page=50`);
      if (!modules.length) return;
      const rootId = group('modules', '课程模块');
      for (const m of modules) {
        const moduleId = `module:${num(m.id)}`;
        items.push({
          id: moduleId,
          parentId: rootId,
          courseId: id,
          name: str(m.name).trim() || '未命名模块',
          kind: 'module',
          sourceId: null,
        });
        for (const i of await list(`courses/${id}/modules/${num(m.id)}/items?per_page=50`)) {
          const nodeId = `canvas-module-item:${num(i.id)}`;
          const type = str(i.type);
          const sourceId: string | null =
            type === 'File'
              ? `canvas-file:${num(i.content_id)}`
              : type === 'Assignment'
                ? `canvas-assignment:${num(i.content_id)}`
                : type === 'Discussion'
                  ? `canvas-discussion:${id}:${num(i.content_id)}`
                  : type === 'Page'
                    ? `canvas-page:${id}:${str(i.page_url)}`
                    : type === 'SubHeader'
                      ? null
                      : nodeId;
          const kind: SourceItem['kind'] =
            type === 'File'
              ? 'file'
              : type === 'Assignment'
                ? 'assignment'
                : type === 'Discussion'
                  ? 'discussion'
                  : type === 'Page'
                    ? 'page'
                    : sourceId
                      ? 'link'
                      : 'folder';
          if (
            sourceId &&
            !authoritativeSources.has(sourceId) &&
            !placeholderSources.has(sourceId)
          ) {
            placeholderSources.set(sourceId, {
              id: sourceId,
              courseId: id,
              title: str(i.title).trim() || '未命名资料',
              kind: kind as StoredSource['kind'],
              fileId: type === 'File' ? num(i.content_id) : undefined,
              pageUrl: type === 'Page' ? str(i.page_url) : undefined,
              url: str(i.external_url) || str(i.html_url),
            });
          }
          items.push({
            id: nodeId,
            parentId: moduleId,
            courseId: id,
            name: str(i.title).trim() || '未命名资料',
            kind,
            sourceId,
          });
        }
      }
    });

    signal.throwIfAborted();
    // 最终短事务：从数据库重新合入最新归档状态与最新作业子树，保证并发期间完成的新作业刷新不被覆盖（验收 B02）
    transaction(() => {
      const latestRow = db
        .prepare('SELECT data, items FROM canvas_courses WHERE id = ?')
        .get(id) as { data: string; items: string } | undefined;
      const latestCourse: CanvasCourse = latestRow
        ? (JSON.parse(latestRow.data) as CanvasCourse)
        : course;
      const latestItems: SourceItem[] = latestRow
        ? (JSON.parse(latestRow.items) as SourceItem[])
        : [];
      const latestAssignmentsSubtree = extractSubtree(latestItems, `${id}:assignments`);
      const mergedItems = [...items, ...latestAssignmentsSubtree];

      const nextCourse: CanvasCourse = {
        ...latestCourse,
        syncedAt: new Date(now()).toISOString(),
        error: errors.length ? errors.join('\n') : null,
      };
      db.prepare('UPDATE canvas_courses SET data = ?, items = ? WHERE id = ?').run(
        JSON.stringify(nextCourse),
        JSON.stringify(mergedItems),
        id,
      );

      const upsertSource = db.prepare('INSERT OR REPLACE INTO canvas_sources VALUES (?, ?, ?)');
      const insertPlaceholder = db.prepare('INSERT OR IGNORE INTO canvas_sources VALUES (?, ?, ?)');
      for (const source of authoritativeSources.values()) {
        upsertSource.run(source.id, id, JSON.stringify(source));
      }
      // 模块占位符只允许在来源不存在时补空位，绝不覆写期间由作业刷新写入的完整记录
      for (const placeholder of placeholderSources.values()) {
        insertPlaceholder.run(placeholder.id, id, JSON.stringify(placeholder));
      }
    });

    return getCanvasState();
  }

  // 后台目录同步与手动刷新同一口径：最新学期 + 未归档；顺序执行避免并发轰炸 Canvas。
  async function syncCanvasCourseTrees(): Promise<CanvasState> {
    const state = await syncCanvasCourses();
    const latest = latestTermOf(state.courses.filter((c) => !c.archived));
    for (const course of state.courses)
      if ((!latest || course.term === latest) && !course.archived)
        await syncCanvasCourse(course.id);
    return getCanvasState();
  }

  function archiveCanvasCourse(id: number, archived: boolean): CanvasState {
    transaction(() => {
      const rowById = db.prepare('SELECT data FROM canvas_courses WHERE id=?').get(id) as
        | { data: string }
        | undefined;
      if (!rowById) throw new Error('课程不存在，请刷新课程列表');
      const course: CanvasCourse = { ...JSON.parse(rowById.data), archived };
      db.prepare('UPDATE canvas_courses SET data=? WHERE id=?').run(JSON.stringify(course), id);
    });
    return getCanvasState();
  }

  function findSource(id: string): StoredSource | null {
    const stored = db.prepare('SELECT data FROM canvas_sources WHERE id=?').get(id);
    return stored ? JSON.parse(String(stored.data)) : null;
  }

  /**
   * 按 ID 获取来源；若为作业且 canvas_sources 中缺失（兼容旧库仅跑过 MCP 刷新，验收 B03），
   * 自动回退到当前账号 canvas_assignments 的缓存记录并校验课程归属。
   */
  function getSource(id: string): StoredSource {
    const stored = findSource(id);
    if (stored) return stored;
    const assignmentMatch = /^canvas-assignment:([1-9]\d*)$/.exec(id);
    if (assignmentMatch) {
      const fallback = tasks.findLegacyTaskFallback(Number(assignmentMatch[1]));
      if (fallback) {
        return {
          id,
          courseId: fallback.courseId,
          title: fallback.title,
          kind: 'assignment',
          html: fallback.html,
          url: fallback.url,
          dueAt: fallback.dueAt,
          ...(fallback.dueAtInvalid !== undefined ? { dueAtInvalid: fallback.dueAtInvalid } : {}),
          updatedAt: fallback.updatedAt,
        };
      }
    }
    throw new Error('资料尚未同步，请刷新所属课程');
  }

  function fileSources(): StoredSource[] {
    return db
      .prepare(
        "SELECT data FROM canvas_sources WHERE id GLOB 'canvas-file:*' ORDER BY course_id, id",
      )
      .all()
      .map((row) => JSON.parse(String(row.data)));
  }

  /** 正文里的课程文件链接未必在已同步的目录树中（隐藏的文件页或文件夹）：按链接现取文件信息。 */
  async function linkedCanvasFile(url: URL): Promise<StoredSource | null> {
    const match =
      url.origin === origin
        ? url.pathname.match(
            /^\/(?:courses\/([1-9]\d*)\/)?files\/([1-9]\d*)(?:\/(?:download|preview))?\/?$/,
          )
        : null;
    if (!match) return null;
    const fileId = Number(match[2]);
    if (!Number.isSafeInteger(fileId)) return null;
    const id = `canvas-file:${fileId}`;
    const source = findSource(id);
    if (source) return !match[1] || Number(match[1]) === source.courseId ? source : null;
    if (!match[1] || !Number.isSafeInteger(Number(match[1]))) return null;
    const metadata = row(await (await request(`files/${fileId}`)).json());
    const linked: StoredSource = {
      id,
      courseId: Number(match[1]),
      title: str(metadata.display_name) || str(metadata.filename) || `文件 ${fileId}`,
      kind: 'file',
      fileId,
      mime: str(metadata['content-type']),
      size: num(metadata.size),
      updatedAt: str(metadata.updated_at) || null,
    };
    // 隐藏文件没有目录项，保留元数据以便离线定位已下载的版本。
    db.prepare('INSERT OR IGNORE INTO canvas_sources VALUES (?, ?, ?)').run(
      id,
      linked.courseId,
      JSON.stringify(linked),
    );
    return linked;
  }

  /**
   * 页面正文供 GUI 与资源读取共用，不经过文件预览。
   * 迟到异步回填防护（B02）：网络返回后在短事务内重读数据库，若已有更新版本或正文已补齐则直接返回最新记录，
   * 绝不拿迟到的旧详情覆写新批次的标题、截止日期或正文。
   */
  async function readCanvasPage(id: string) {
    const source = getSource(id);
    if (source.kind === 'file') throw new Error('资料不是页面');
    let resolved = source;
    if (
      source.html === undefined &&
      (source.kind === 'page' || source.kind === 'assignment' || source.kind === 'discussion')
    ) {
      const path =
        source.kind === 'page'
          ? `pages/${encodeURIComponent(source.pageUrl ?? '')}`
          : source.kind === 'assignment'
            ? `assignments/${source.id.split(':').at(-1)}`
            : `discussion_topics/${source.id.split(':').at(-1)}`;
      const detail = row(await (await request(`courses/${source.courseId}/${path}`)).json());
      signal.throwIfAborted();
      const fetchedHtml = str(detail.body ?? detail.description ?? detail.message);
      const fetchedUrl = str(detail.html_url) || source.url;
      const fetchedTitle =
        source.kind === 'assignment' ? str(detail.name).trim() || source.title : source.title;
      const fetchedUpdatedAt =
        detail.updated_at === null ? null : str(detail.updated_at) || source.updatedAt;
      const normalizedFetchedDue =
        source.kind === 'assignment' && detail.due_at !== undefined
          ? normalizeDueAt(detail.due_at)
          : null;
      const fetchedDueAt =
        source.kind === 'assignment'
          ? normalizedFetchedDue
            ? normalizedFetchedDue.dueAt
            : source.dueAt
          : source.dueAt;
      const fetchedDueAtInvalid =
        source.kind === 'assignment'
          ? normalizedFetchedDue
            ? normalizedFetchedDue.dueAtInvalid
            : source.dueAtInvalid
          : source.dueAtInvalid;

      resolved = transaction(() => {
        const current = findSource(source.id);
        if (current) {
          // 若并发期间已写入更新版本或已填充正文，直接采用数据库中的较新记录
          const currentMs = current.updatedAt ? Date.parse(current.updatedAt) : Number.NaN;
          const fetchedMs = fetchedUpdatedAt ? Date.parse(fetchedUpdatedAt) : Number.NaN;
          const dbIsNewer =
            Number.isFinite(currentMs) && Number.isFinite(fetchedMs) && currentMs > fetchedMs;
          if (current.html !== undefined || dbIsNewer) {
            return current;
          }
          const updated: StoredSource = {
            ...current,
            title: fetchedTitle || current.title,
            html: fetchedHtml,
            url: fetchedUrl || current.url,
            updatedAt: fetchedUpdatedAt ?? current.updatedAt,
            ...(source.kind === 'assignment' && fetchedDueAt !== undefined
              ? { dueAt: fetchedDueAt, dueAtInvalid: fetchedDueAtInvalid === true }
              : {}),
          };
          db.prepare('UPDATE canvas_sources SET data=? WHERE id=?').run(
            JSON.stringify(updated),
            updated.id,
          );
          return updated;
        }
        // 旧库降级来源：仅当尚未被并发写入时才安全补建 canvas_sources 行
        const inserted: StoredSource = {
          ...source,
          title: fetchedTitle,
          html: fetchedHtml,
          url: fetchedUrl,
          updatedAt: fetchedUpdatedAt,
          ...(source.kind === 'assignment' && fetchedDueAt !== undefined
            ? { dueAt: fetchedDueAt, dueAtInvalid: fetchedDueAtInvalid === true }
            : {}),
        };
        db.prepare('INSERT OR IGNORE INTO canvas_sources VALUES (?, ?, ?)').run(
          inserted.id,
          inserted.courseId,
          JSON.stringify(inserted),
        );
        return findSource(inserted.id) ?? inserted;
      });
    }
    return {
      title: resolved.title,
      text: resolved.html,
      url: resolved.url,
      dueAt: resolved.dueAt,
      ...(resolved.dueAtInvalid !== undefined ? { dueAtInvalid: resolved.dueAtInvalid } : {}),
      updatedAt: resolved.updatedAt,
    };
  }

  /**
   * P1-1 修复：在收齐活动课程名单全部分页后严格校验与跨页去重。
   * - 每行 id 必须是正安全整数，缺 ID 或非法类型直接抛错（整份名单失败留旧，禁止静默丢行或变成 empty_roster）；
   * - 同 ID 重复出现时，仅当关键元数据（name/code/termId/termName/termStartAt/termEndAt）完全一致才合并；
   * - 关键元数据冲突时直接抛错整份名单失败。
   */
  function parseActiveCourseRosterRows(courses: Row[]): ActiveCourseRosterEntry[] {
    const byId = new Map<number, ActiveCourseRosterEntry>();
    for (const c of courses) {
      const rawId = c.id;
      if (typeof rawId !== 'number' || !Number.isSafeInteger(rawId) || rawId <= 0) {
        throw new Error('活动课程名单包含缺少或无效编号的记录');
      }
      const termMeta = parseTermMeta(c);
      const entry: ActiveCourseRosterEntry = {
        id: rawId,
        name: str(c.name).trim() || str(c.course_code).trim() || `课程 ${rawId}`,
        code: str(c.course_code),
        termId: termMeta.termId,
        termName: termMeta.termName,
        termStartAt: termMeta.termStartAt,
        termEndAt: termMeta.termEndAt,
      };
      const existing = byId.get(rawId);
      if (!existing) {
        byId.set(rawId, entry);
        continue;
      }
      const same =
        existing.name === entry.name &&
        existing.code === entry.code &&
        existing.termId === entry.termId &&
        existing.termName === entry.termName &&
        existing.termStartAt === entry.termStartAt &&
        existing.termEndAt === entry.termEndAt;
      if (!same) {
        throw new Error('活动课程名单包含元数据冲突的重复课程');
      }
    }
    return [...byId.values()];
  }

  /**
   * 仅从远端抓取并校验活动课程名单（附带学期信息）。
   * 全部成功后替换 canvas-assignments-meta:v1 的最近有效名单；失败或损坏时保留旧名单并记录错误。
   */
  async function fetchActiveCourseRoster(
    callSignal?: AbortSignal,
  ): Promise<ActiveCourseRosterEntry[]> {
    const effective = callSignal ? AbortSignal.any([signal, callSignal]) : signal;
    effective.throwIfAborted();
    const attemptedAt = new Date(now()).toISOString();
    try {
      const courses = await list(
        'courses?enrollment_state=active&include[]=term&per_page=50',
        effective,
      );
      effective.throwIfAborted();
      const normalized = parseActiveCourseRosterRows(courses);
      effective.throwIfAborted();
      saveActiveRoster(normalized, attemptedAt);
      return normalized;
    } catch (error) {
      if (effective.aborted) effective.throwIfAborted();
      const message = error instanceof Error ? error.message : '获取活动课程名单失败';
      recordRosterError(message, attemptedAt);
      throw error;
    }
  }

  /** 查询当前未归档的活动课程名单（兼容 notices.ts 与 session.groups() 所需的 id/name 字段）。 */
  async function listTodoCanvasCourses(
    callSignal?: AbortSignal,
  ): Promise<ActiveCourseRosterEntry[]> {
    callSignal?.throwIfAborted();
    const courses = sharedRosterLoader
      ? await sharedRosterLoader(callSignal)
      : await fetchActiveCourseRoster(callSignal);
    callSignal?.throwIfAborted();
    const archived = new Set(
      getCanvasState()
        .courses.filter((c) => c.archived)
        .map((c) => c.id),
    );
    return courses.filter((c) => c.id > 0 && !archived.has(c.id));
  }

  // 通知轮询只取公告；顺带缓存为课程资料，课程目录未同步时也能在应用内打开。
  async function listCanvasAnnouncements(courseId: number) {
    const rows = await list(
      `courses/${courseId}/discussion_topics?per_page=50&only_announcements=true`,
    );
    const insert = db.prepare('INSERT OR REPLACE INTO canvas_sources VALUES (?, ?, ?)');
    return rows.map((d) => {
      const source: StoredSource = {
        id: `canvas-discussion:${courseId}:${num(d.id)}`,
        courseId,
        title: str(d.title) || '未命名讨论',
        kind: 'discussion',
        html: str(d.message),
        url: str(d.html_url),
        updatedAt: str(d.last_reply_at) || null,
      };
      insert.run(source.id, courseId, JSON.stringify(source));
      return {
        sourceId: source.id,
        title: source.title,
        postedAt: str(d.posted_at),
        read: d.read_state === 'read',
      };
    });
  }

  return {
    getCanvasState,
    storeCanvasCourses,
    syncCanvasCourses,
    syncCanvasCourse,
    syncCanvasCourseTrees,
    archiveCanvasCourse,
    getSource,
    fileSources,
    linkedCanvasFile,
    readCanvasPage,
    fetchActiveCourseRoster,
    listTodoCanvasCourses,
    listCanvasAnnouncements,
    commitCourseAssignments,
    recordCourseAssignmentError,
    recordScopeFullSync,
    resolveCurrentTermScope,
    getCourseRosterMeta,
    setSharedRefreshers,
  };
}

export type CanvasCourses = ReturnType<typeof coursesStore>;
