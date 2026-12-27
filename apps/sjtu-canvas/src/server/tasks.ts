import type { DatabaseSync } from 'node:sqlite';
import {
  compareAssignmentSummaries,
  type AssignmentQueryInput,
  type AssignmentStatus,
  type AssignmentTime,
  type CanvasAssignmentSummary,
} from '../contract';
import type { CanvasClient, Row } from './api';

/** 作业同步使用的课程基础标识与名称。 */
export type AssignmentCourseRef = { id: string; label: string };

/**
 * 写入 canvas_assignments 表的任务快照结构。
 * 新写入记录不再重复保存 HTML 正文（bodyHtml 统一由同事务写入的 canvas_sources 承载），
 * 仅在类型中保留可选字段以兼容读取升级前的历史旧库。
 */
export type StoredAssignmentTask = {
  externalId: string;
  title: string;
  time: AssignmentTime;
  status: AssignmentStatus;
  statusLabel: string;
  /** 向后兼容：保留 Canvas 返回的 submitted_at；redo_request=true 时不清空旧值。 */
  completedAt: string | null;
  url?: string;
  createdAt: string;
  /** 历史旧库可能携带该字段；新写入快照省略此字段，读取摘要时一律剥离。 */
  bodyHtml?: string;
  /** 以下为可选增量元数据，缺失时不推断为未锁定或无异常。 */
  assignmentId?: number;
  sourceId?: string;
  dueAt?: string | null;
  dueAtInvalid?: boolean;
  unlockAt?: string | null;
  lockAt?: string | null;
  lockedForUser?: boolean;
  submissionTypes?: string[];
  isQuizAssignment?: boolean;
  missing?: boolean;
  late?: boolean;
  redoRequest?: boolean;
  updatedAt?: string | null;
};

/** 解析并校验后的单条作业记录：同时产出任务快照与目录/正文构建所需的原始附件与 HTML。 */
export interface ParsedAssignmentEntry {
  assignmentId: number;
  sourceId: string;
  task: StoredAssignmentTask;
  descriptionHtml: string;
  rawUrl: string;
  attachments: Row[];
}

/** 旧库任务回退结果：当 canvas_sources 缺行且旧任务存在时，供详情接口只读降级。 */
export interface LegacyTaskFallback {
  courseId: number;
  assignmentId: number;
  title: string;
  html?: string;
  url?: string;
  dueAt?: string | null;
  /** 保留旧缓存中的异常截止日期语义（P2-4）。 */
  dueAtInvalid?: boolean;
  updatedAt?: string | null;
}

const progress = (status: AssignmentStatus, statusLabel: string) => ({ status, statusLabel });

/**
 * 仅按 Canvas 明确返回的提交事实判定完成状态；成绩（包括零分）本身不代表完成。
 * 按用户确认的业务规则：
 * 1) 已提交但未评分（含 submitted_at 非空、submitted、pending_review）归入 done / 已提交；
 * 2) not_graded 作业（submission_types 全为 not_graded 或 grading_type === 'not_graded'）归入 done / 已提交；
 * 3) 豁免（excused=true）优先归入 done / 已豁免；
 * 4) 明确要求重新提交（redo_request=true）归入 open / 需重新提交；
 * 5) 缺少 submission 对象归入 unknown / 待同步确认。
 */
export function canvasTodoStatus(assignment: Record<string, unknown>) {
  const rawSub = assignment.submission;
  const sub =
    rawSub && typeof rawSub === 'object' && !Array.isArray(rawSub)
      ? (rawSub as Record<string, unknown>)
      : null;

  // 显式豁免与要求重新提交优先级最高，即便同时属于 not_graded 也不得覆盖
  if (sub?.excused === true) return progress('done', '已豁免');
  if (sub?.redo_request === true) return progress('open', '需重新提交');

  const hasSubmittedAt = typeof sub?.submitted_at === 'string' && sub.submitted_at.trim() !== '';
  if (
    hasSubmittedAt ||
    sub?.workflow_state === 'submitted' ||
    sub?.workflow_state === 'pending_review'
  ) {
    return progress('done', sub?.workflow_state === 'graded' ? '已批改' : '已提交');
  }

  const types = assignment.submission_types;
  const allNotGraded =
    Array.isArray(types) && types.length > 0 && types.every((type) => type === 'not_graded');
  // P2-1 修复：not_graded 判定置于「缺 submission -> unknown」之前。
  // 用户已确认：免评分作业（无论是否返回 submission 对象）统一归为 done / 已提交，
  // 避免 grading_type='not_graded' 或 submission_types=['not_graded'] 且缺 submission 时被误标为待同步确认。
  if (allNotGraded || assignment.grading_type === 'not_graded') {
    return progress('done', '已提交');
  }

  if (!sub) return progress('unknown', '待同步确认');

  if (
    Array.isArray(types) &&
    types.length > 0 &&
    types.every((type) => type === 'on_paper' || type === 'none')
  ) {
    return sub.workflow_state === 'graded' && sub.missing !== true
      ? progress('done', '已批改')
      : progress('unknown', '线下 / 无需在线提交');
  }
  if (
    sub.workflow_state === 'unsubmitted' ||
    sub.missing === true ||
    sub.workflow_state === 'graded'
  ) {
    return progress('open', '未完成');
  }
  return progress('unknown', '待同步确认');
}

/** 规范可选时间字段：区分服务端明确返回的 null 与字段缺失 undefined。 */
function normalizeOptionalDate(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/** 规范截止时间字段：同时检测损坏的非空日期字符串与非字符串异常值（P2-4 导出供 courses.ts 复用）。 */
export function normalizeDueAt(value: unknown): {
  time: AssignmentTime;
  dueAt: string | null;
  dueAtInvalid: boolean;
} {
  if (value === null || value === undefined) {
    return { time: null, dueAt: null, dueAtInvalid: false };
  }
  if (typeof value !== 'string') {
    return { time: null, dueAt: null, dueAtInvalid: true };
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return { time: null, dueAt: null, dueAtInvalid: false };
  }
  const invalid = Number.isNaN(Date.parse(trimmed));
  return {
    time: { kind: 'due', at: trimmed },
    dueAt: trimmed,
    dueAtInvalid: invalid,
  };
}

/** 规范化后的单条提交附件结构（比较与目录生成共用同一份输出规则，杜绝 P2-2 规则分歧）。 */
export interface NormalizedAssignmentAttachment {
  id: number | null;
  name: string;
  contentType: string;
  size: number;
  updatedAt: string | null;
}

/**
 * P2-2 统一附件规范化规则（由 tasks.ts 等价比较与 courses.ts 目录/来源生成共同调用）：
 * 有效名称依次取：去空白非空 display_name -> 去空白非空 filename -> 兜底 `文件 <id>`（无有效 ID 时为空串）。
 */
export function normalizeAssignmentAttachment(att: Row): NormalizedAssignmentAttachment {
  const id =
    typeof att.id === 'number' && Number.isSafeInteger(att.id) && att.id > 0 ? att.id : null;
  const displayName = typeof att.display_name === 'string' ? att.display_name.trim() : '';
  const filename = typeof att.filename === 'string' ? att.filename.trim() : '';
  const name = displayName || filename || (id !== null ? `文件 ${id}` : '');
  const contentType = typeof att['content-type'] === 'string' ? att['content-type'] : '';
  const size = typeof att.size === 'number' && Number.isFinite(att.size) ? att.size : 0;
  const updatedAt =
    typeof att.updated_at === 'string' && att.updated_at.trim() ? att.updated_at.trim() : null;
  return { id, name, contentType, size, updatedAt };
}

/** 规范化提交附件列表用于等价比较（仅比较影响输出与来源的关键字段，忽略无关原始字段）。 */
function normalizeAttachmentsForComparison(attachments: Row[]): string {
  return JSON.stringify(
    attachments
      .map(normalizeAssignmentAttachment)
      .sort((a, b) => (a.id ?? 0) - (b.id ?? 0) || a.name.localeCompare(b.name)),
  );
}

/** 规范化字符串数组用于等价比较。 */
function normalizeStringList(values?: string[]): string {
  return values ? JSON.stringify(values) : '';
}

/**
 * P2-2 修复：判断两条同 ID 重复作业影响输出的全部关键字段是否完全等价。
 * 覆盖标题、截止与异常标记、状态、提交时间、开放/关闭/锁定、正文、链接、提交类型、测验/缺交/迟交/重交标记及规范化附件；
 * 仅忽略 position 等无关原始 JSON 字段。
 */
function isEquivalentParsedEntry(a: ParsedAssignmentEntry, b: ParsedAssignmentEntry): boolean {
  return (
    a.task.title === b.task.title &&
    a.task.dueAt === b.task.dueAt &&
    a.task.dueAtInvalid === b.task.dueAtInvalid &&
    a.task.status === b.task.status &&
    a.task.statusLabel === b.task.statusLabel &&
    a.task.completedAt === b.task.completedAt &&
    a.task.unlockAt === b.task.unlockAt &&
    a.task.lockAt === b.task.lockAt &&
    a.task.lockedForUser === b.task.lockedForUser &&
    a.task.url === b.task.url &&
    a.rawUrl === b.rawUrl &&
    a.task.isQuizAssignment === b.task.isQuizAssignment &&
    a.task.missing === b.task.missing &&
    a.task.late === b.task.late &&
    a.task.redoRequest === b.task.redoRequest &&
    normalizeStringList(a.task.submissionTypes) === normalizeStringList(b.task.submissionTypes) &&
    a.descriptionHtml === b.descriptionHtml &&
    normalizeAttachmentsForComparison(a.attachments) ===
      normalizeAttachmentsForComparison(b.attachments)
  );
}

/**
 * 纯函数：校验、过滤并转换单门课程的原始 Canvas 作业分页结果。
 * 保证任务缓存、课程目录子树、canvas_sources 三处均源于同一批经过校验的快照：
 * - 若任何行缺少有效正整数 id，直接抛错（整课保留旧缓存，禁止吞错成空数组）；
 * - 过滤明确未发布的作业（published === false）；
 * - 同 ID 重复出现时，内容等价或 updated_at 明确更新则保留较新行，若不可判定冲突则抛错。
 */
export function parseCourseAssignmentRows(
  group: AssignmentCourseRef,
  assignments: Row[],
  nowIso: string,
): ParsedAssignmentEntry[] {
  const byId = new Map<number, ParsedAssignmentEntry>();

  for (const a of assignments) {
    // 严格校验关键行 ID：损坏数据绝不能静默丢弃以免误清空已有缓存（验收 B05）
    if (typeof a.id !== 'number' || !Number.isSafeInteger(a.id) || a.id <= 0) {
      throw new Error('Canvas 作业数据缺少有效编号');
    }
    if (a.published === false) continue;

    const assignmentId = a.id;
    const sourceId = `canvas-assignment:${assignmentId}`;
    const sub =
      a.submission && typeof a.submission === 'object' && !Array.isArray(a.submission)
        ? (a.submission as Record<string, unknown>)
        : undefined;
    const { time, dueAt, dueAtInvalid } = normalizeDueAt(a.due_at);
    const unlockAt = normalizeOptionalDate(a.unlock_at);
    const lockAt = normalizeOptionalDate(a.lock_at);
    const updatedAt = normalizeOptionalDate(a.updated_at);
    const submittedAt =
      typeof sub?.submitted_at === 'string' && sub.submitted_at.trim() ? sub.submitted_at : null;
    const rawUrl = typeof a.html_url === 'string' ? a.html_url : '';
    const safeHttpsUrl = rawUrl && URL.parse(rawUrl)?.protocol === 'https:' ? rawUrl : undefined;
    const submissionTypes = Array.isArray(a.submission_types)
      ? a.submission_types.filter((item): item is string => typeof item === 'string')
      : undefined;
    const rawAttachments = Array.isArray(sub?.attachments)
      ? sub.attachments.filter(
          (item): item is Row => !!item && typeof item === 'object' && !Array.isArray(item),
        )
      : [];

    const task: StoredAssignmentTask = {
      externalId: `${group.id}:${assignmentId}`,
      assignmentId,
      sourceId,
      title: typeof a.name === 'string' && a.name.trim() ? a.name.trim() : '未命名作业',
      time,
      dueAt,
      dueAtInvalid,
      ...canvasTodoStatus(a),
      // redo_request=true 时保留旧 submitted_at 以兼容旧调用方，由 redoRequest 单独标记
      completedAt: submittedAt,
      url: safeHttpsUrl,
      createdAt: typeof a.created_at === 'string' ? a.created_at : nowIso,
      ...(unlockAt !== undefined ? { unlockAt } : {}),
      ...(lockAt !== undefined ? { lockAt } : {}),
      ...(typeof a.locked_for_user === 'boolean' ? { lockedForUser: a.locked_for_user } : {}),
      ...(submissionTypes !== undefined ? { submissionTypes } : {}),
      ...(typeof a.is_quiz_assignment === 'boolean'
        ? { isQuizAssignment: a.is_quiz_assignment }
        : {}),
      ...(typeof sub?.missing === 'boolean' ? { missing: sub.missing } : {}),
      ...(typeof sub?.late === 'boolean' ? { late: sub.late } : {}),
      ...(typeof sub?.redo_request === 'boolean' ? { redoRequest: sub.redo_request } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
    };

    const candidate: ParsedAssignmentEntry = {
      assignmentId,
      sourceId,
      task,
      descriptionHtml: typeof a.description === 'string' ? a.description : '',
      rawUrl,
      attachments: rawAttachments,
    };

    const existing = byId.get(assignmentId);
    if (!existing) {
      byId.set(assignmentId, candidate);
      continue;
    }

    if (isEquivalentParsedEntry(existing, candidate)) {
      continue;
    }

    // P2-2 修复：依据实施方案 §4.1，同 ID 作业出现实质内容冲突（含附件、链接、提交标记等差异）时，
    // 不得凭 updated_at 静默覆盖胜出（避免遗漏或混淆同批数据），一律判整课失败并保留旧任务、目录、附件、详情与成功时间。
    throw new Error('Canvas 返回了内容冲突的重复作业');
  }

  return [...byId.values()];
}

/** 将存储的作业任务行（含升级前旧库行）规范化为对外摘要，严禁透出 bodyHtml。 */
function toAssignmentSummary(
  row: Record<string, unknown>,
  raw: StoredAssignmentTask,
): CanvasAssignmentSummary {
  const { bodyHtml: _ignoredBody, ...rest } = raw;
  const courseId = Number(row.course_id);
  const parsedAid =
    typeof rest.assignmentId === 'number' && Number.isSafeInteger(rest.assignmentId)
      ? rest.assignmentId
      : Number(String(rest.externalId).split(':').at(-1));
  const assignmentId = Number.isSafeInteger(parsedAid) && parsedAid > 0 ? parsedAid : undefined;
  const normalizedTime = normalizeDueAt(rest.time?.kind === 'due' ? rest.time.at : rest.dueAt);

  return {
    ...rest,
    time: normalizedTime.time,
    // 保留旧缓存缺失字段的语义：若旧库既无 dueAt 又无 time，则归为 null（无日期）
    dueAt: rest.dueAt !== undefined ? rest.dueAt : normalizedTime.dueAt,
    dueAtInvalid: rest.dueAtInvalid ?? normalizedTime.dueAtInvalid,
    assignmentId,
    sourceId: rest.sourceId ?? (assignmentId ? `canvas-assignment:${assignmentId}` : undefined),
    courseId,
    course: String(row.label),
    syncedAt: String(row.synced_at),
  };
}

/**
 * 共享作业过滤、排序与分页函数：供 MCP query_assignments 与页面 IPC assignmentsQuery 共用。
 * - 默认行为（未传 scope 且未传 termId）：查询全部未归档缓存；显式传 courseId 时允许查询已归档课程；
 * - 显式 scope='currentTerm' 或指定 termId：仅在 targetCourseIds 范围内查询，排除归档；若与 courseId 同时存在取交集。
 */
export function filterAndPageAssignments(
  allTasks: CanvasAssignmentSummary[],
  options: {
    input: AssignmentQueryInput;
    archivedCourseIds: ReadonlySet<number>;
    scopedCourseIds: ReadonlySet<number> | null;
  },
): { items: CanvasAssignmentSummary[]; total: number; nextOffset: number | null } {
  const { input, archivedCourseIds, scopedCourseIds } = options;
  const offset = input.offset ?? 0;
  const limit = input.limit ?? 30;
  const startMs = input.startAt ? Date.parse(input.startAt) : Number.NaN;
  const endMs = input.endAt ? Date.parse(input.endAt) : Number.NaN;
  const hasStart = Number.isFinite(startMs);
  const hasEnd = Number.isFinite(endMs);

  const filtered = allTasks.filter((task) => {
    // 1. 范围过滤：显式范围（currentTerm / termId）优先，禁止静默回退到历史课程
    if (scopedCourseIds !== null) {
      if (archivedCourseIds.has(task.courseId) || !scopedCourseIds.has(task.courseId)) return false;
      if (input.courseId !== undefined && task.courseId !== input.courseId) return false;
    } else if (input.courseId !== undefined) {
      // 旧契约兼容：无 scope 时显式传 courseId 可查看已归档课程历史作业
      if (task.courseId !== input.courseId) return false;
    } else if (archivedCourseIds.has(task.courseId)) {
      return false;
    }

    // 2. 完成态过滤：completed=false 仅取 open，严禁把 unknown 混入未完成（验收 B06）
    if (input.completed !== undefined && task.status !== (input.completed ? 'done' : 'open')) {
      return false;
    }

    // 3. 时间区间过滤：包含起止端点，排除无日期或日期损坏的条目
    if (hasStart || hasEnd) {
      if (task.dueAtInvalid === true || task.time?.kind !== 'due') return false;
      const dueMs = Date.parse(task.time.at);
      if (!Number.isFinite(dueMs)) return false;
      if (hasStart && dueMs < startMs) return false;
      if (hasEnd && dueMs > endMs) return false;
    }

    return true;
  });

  filtered.sort(compareAssignmentSummaries);
  return {
    items: filtered.slice(offset, offset + limit),
    total: filtered.length,
    nextOffset: offset + limit < filtered.length ? offset + limit : null,
  };
}

/** 作业缓存存储层：负责表结构初始化、任务读写、旧库降级查询及可选统一刷新回调挂接。 */
export function taskCache(db: DatabaseSync, client: CanvasClient) {
  db.exec(`CREATE TABLE IF NOT EXISTS canvas_assignments (
    course_id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    synced_at TEXT NOT NULL,
    tasks TEXT NOT NULL
  )`);

  // 由 session 层注入统一的「分页抓取 -> 校验 -> 原子写三处」刷新函数，避免直接调用 tasks.list 时旁路目录更新
  let unifiedRefresh: ((group: AssignmentCourseRef) => Promise<StoredAssignmentTask[]>) | null =
    null;

  function setUnifiedRefresh(
    handler: (group: AssignmentCourseRef) => Promise<StoredAssignmentTask[]>,
  ) {
    unifiedRefresh = handler;
  }

  /**
   * 仅执行 canvas_assignments 行写入，不在内部开启事务。
   * 事务边界由 courses.ts 的单课原子提交统一拥有，保证任务、目录与来源同生共死。
   */
  function writeCourseTasks(
    group: AssignmentCourseRef,
    tasks: StoredAssignmentTask[],
    syncedAt: string,
  ): void {
    db.prepare('INSERT OR REPLACE INTO canvas_assignments VALUES (?, ?, ?, ?)').run(
      group.id,
      group.label,
      syncedAt,
      JSON.stringify(tasks),
    );
  }

  /** 解析并直接写入单门课程作业（保留给兼容调用；统一事务路径应优先调用 writeCourseTasks）。 */
  function remember(group: AssignmentCourseRef, assignments: Row[]): StoredAssignmentTask[] {
    const now = new Date().toISOString();
    const tasks = parseCourseAssignmentRows(group, assignments, now).map((entry) => entry.task);
    writeCourseTasks(group, tasks, now);
    return tasks;
  }

  /** 拉取单门课程作业：若已挂载统一刷新器则复用在途去重与原子事务路径。 */
  async function list(group: AssignmentCourseRef): Promise<StoredAssignmentTask[]> {
    if (unifiedRefresh) return unifiedRefresh(group);
    const rows = await client.list(
      `courses/${Number(group.id)}/assignments?include[]=submission&per_page=50`,
    );
    return remember(group, rows);
  }

  /** 读取全部已缓存课程的作业摘要（剥离任何历史遗留 bodyHtml，不暴露正文至列表）。 */
  function cached(): CanvasAssignmentSummary[] {
    return db
      .prepare('SELECT course_id, label, synced_at, tasks FROM canvas_assignments')
      .all()
      .flatMap((row) => {
        const tasks: StoredAssignmentTask[] = JSON.parse(String(row.tasks));
        return tasks.map((task) => toAssignmentSummary(row, task));
      });
  }

  /** 按课程统计本地缓存中的作业数量与是否存在缓存行（供覆盖率摘要使用）。 */
  function courseCacheStats(): Map<number, { hasCache: boolean; count: number; syncedAt: string }> {
    const stats = new Map<number, { hasCache: boolean; count: number; syncedAt: string }>();
    const rows = db.prepare('SELECT course_id, synced_at, tasks FROM canvas_assignments').all();
    for (const row of rows) {
      const courseId = Number(row.course_id);
      if (!Number.isSafeInteger(courseId) || courseId <= 0) continue;
      const tasks: unknown[] = JSON.parse(String(row.tasks));
      stats.set(courseId, {
        hasCache: true,
        count: Array.isArray(tasks) ? tasks.length : 0,
        syncedAt: String(row.synced_at),
      });
    }
    return stats;
  }

  /**
   * 兼容旧缓存（B03）：当 canvas_sources 中缺失某作业记录时，
   * 在当前账号库 canvas_assignments 中按复合键 `<courseId>:<assignmentId>` 检索降级详情。
   */
  function findLegacyTaskFallback(
    assignmentId: number,
    expectedCourseId?: number,
  ): LegacyTaskFallback | null {
    const rows =
      expectedCourseId !== undefined
        ? db
            .prepare(
              'SELECT course_id, label, synced_at, tasks FROM canvas_assignments WHERE course_id = ?',
            )
            .all(String(expectedCourseId))
        : db.prepare('SELECT course_id, label, synced_at, tasks FROM canvas_assignments').all();

    for (const row of rows) {
      const courseId = Number(row.course_id);
      const tasks: StoredAssignmentTask[] = JSON.parse(String(row.tasks));
      const matched = tasks.find((task) => task.externalId === `${courseId}:${assignmentId}`);
      if (!matched) continue;
      const dueAt =
        matched.dueAt !== undefined
          ? matched.dueAt
          : matched.time?.kind === 'due'
            ? matched.time.at
            : null;
      return {
        courseId,
        assignmentId,
        title: matched.title,
        html: matched.bodyHtml,
        url: matched.url,
        dueAt,
        ...(matched.dueAtInvalid !== undefined ? { dueAtInvalid: matched.dueAtInvalid } : {}),
        updatedAt: matched.updatedAt ?? String(row.synced_at),
      };
    }
    return null;
  }

  return {
    remember,
    writeCourseTasks,
    list,
    cached,
    courseCacheStats,
    findLegacyTaskFallback,
    setUnifiedRefresh,
  };
}

export type CanvasTasks = ReturnType<typeof taskCache>;
