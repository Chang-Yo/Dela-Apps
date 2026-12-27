export interface CanvasCourse {
  id: number;
  name: string;
  term: string;
  /** Canvas 学期数值 ID（旧缓存缺失时为 undefined，服务端返回空值时为 null）。 */
  termId?: number | null;
  /** Canvas 学期开始时刻 ISO 字符串（缺失时为 undefined，明确为空时为 null）。 */
  termStartAt?: string | null;
  /** Canvas 学期结束时刻 ISO 字符串（缺失时为 undefined，明确为空时为 null）。 */
  termEndAt?: string | null;
  code: string;
  syncedAt: string | null;
  error: string | null;
  /** 已归档课程不再自动同步、不再提示同步错误，仅保留本地数据。 */
  archived?: boolean;
}

export interface SourceItem {
  id: string;
  parentId: string | null;
  courseId: number;
  name: string;
  kind: 'folder' | 'module' | 'file' | 'assignment' | 'page' | 'discussion' | 'link';
  sourceId: string | null;
  dueAt?: string | null;
  statusLabel?: string;
}

export interface CanvasState {
  connected: boolean;
  syncedAt: string | null;
  courses: CanvasCourse[];
  items: SourceItem[];
}

/** 作业截止时间结构：沿用既有 MCP 契约，避免破坏旧调用方解析。 */
export type AssignmentTime = { kind: 'due'; at: string } | null;

/** 作业完成状态三态：与 canvasTodoStatus 严格一致，unknown 不计入 open 或 done。 */
export type AssignmentStatus = 'done' | 'unknown' | 'open';

/** 作业可用性维度：与提交状态及时间逾期相互独立，避免把锁定误判为关闭或可补交。 */
export type AssignmentAvailability =
  | 'open'
  | 'not_yet_open'
  | 'closed'
  | 'locked_unknown'
  | 'locked_stale'
  | 'time_conflict';

/** 作业列表展示分组：互斥主组，供 PR 1 后端校验与 PR 2 视图共用同一判定顺序。 */
export type AssignmentPresentationGroup =
  | 'upcoming'
  | 'later'
  | 'overdue'
  | 'not_yet_open'
  | 'unavailable'
  | 'needs_check'
  | 'no_due'
  | 'invalid_date'
  | 'closed'
  | 'done';

/**
 * 作业摘要契约（严禁包含 HTML 正文 bodyHtml，正文统一通过详情接口按需读取）。
 * 既有 tasks.cached() 返回的所有字段保持原名与语义，新增字段均为可选增量扩展。
 */
export interface CanvasAssignmentSummary {
  externalId: string;
  title: string;
  time: AssignmentTime;
  status: AssignmentStatus;
  statusLabel: string;
  /** 向后兼容：保留服务端 returned submitted_at；redo_request=true 时仍保留旧值，由 redoRequest 单独区分。 */
  completedAt: string | null;
  url?: string;
  createdAt: string;
  courseId: number;
  course: string;
  syncedAt: string;
  /** 作业数值 ID（从旧缓存回读时由 externalId 解析补齐）。 */
  assignmentId?: number;
  /** 对应课程资料树与 canvas_sources 的稳定标识，格式 canvas-assignment:<id>。 */
  sourceId?: string;
  /** 原始截止时刻；null 表示明确无截止或已取消截止，undefined 表示旧缓存未提供。 */
  dueAt?: string | null;
  /** 非空但无法解析为有效时间的截止日期标记，用于 A07 单独提示且排除出日期区间过滤。 */
  dueAtInvalid?: boolean;
  /** 作业开放时刻（明确区分 null 与 undefined）。 */
  unlockAt?: string | null;
  /** 作业关闭时刻（明确区分 null 与 undefined）。 */
  lockAt?: string | null;
  /** Canvas 返回的当前用户锁定标记；缺失时不推断为未锁定。 */
  lockedForUser?: boolean;
  /** Canvas 提交类型数组，如 ["online_upload"]、["online_quiz"]、["not_graded"]。 */
  submissionTypes?: string[];
  /** Canvas 是否标记为测验型作业。 */
  isQuizAssignment?: boolean;
  /** Canvas 明确返回的缺交标记。 */
  missing?: boolean;
  /** Canvas 明确返回的迟交标记。 */
  late?: boolean;
  /** Canvas 明确要求重新提交标记；与允许新尝试（allowed_attempts）严格区分。 */
  redoRequest?: boolean;
  /** Canvas 作业更新时间，用于判断迟到回填与去重优先级。 */
  updatedAt?: string | null;
}

/** 当前活动课程名单中的单个学期候选项。 */
export interface AssignmentTermOption {
  /** 稳定学期键：优先使用 `id:<termId>`，缺失数值 ID 时退回 `name:<termName>`。 */
  key: string;
  termId: number | null;
  name: string;
  startAt: string | null;
  endAt: string | null;
  courseIds: number[];
  /** 相对观察时刻的学期状态，用于确定性选择当前学期，避免猜未来学期。 */
  status: 'active' | 'undated' | 'future' | 'ended';
}

/** 单门课程最近一次作业刷新与缓存覆盖信息。 */
export interface AssignmentCourseCoverage {
  courseId: number;
  courseName: string;
  termKey: string | null;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  hasCache: boolean;
  cachedCount: number;
  /** 是否明确从服务端收到过成功空数组（与“尚未同步”或“同步失败”区分）。 */
  emptyConfirmed: boolean;
}

/** 当前学期范围解析状态：杜绝在名单失败或并存多学期时静默回退到全部历史课程。 */
export type AssignmentScopeStatus = 'confirmed' | 'ambiguous' | 'unconfirmed' | 'empty_roster';

/** 作业查询附带的范围与同步覆盖元数据。 */
export interface AssignmentScopeSummary {
  status: AssignmentScopeStatus;
  requestedScope: 'all' | 'currentTerm';
  selectedTermKey: string | null;
  selectedTermId: number | null;
  selectedTermName: string | null;
  rosterFetchedAt: string | null;
  rosterError: string | null;
  /** 最近一次名单获取失败而沿用旧名单时为 true。 */
  rosterStale: boolean;
  targetCourseIds: number[];
  candidateTerms: AssignmentTermOption[];
  /** 缺少学期 ID 且无有效学期名称、需人工核对的活动课程 ID 列表。 */
  unverifiedTermCourseIds: number[];
  /** 仅当当前目标课程集合完全一致且整轮无失败时才记录最近全成功时间。 */
  lastFullSyncAt: string | null;
  courses: AssignmentCourseCoverage[];
}

/** 页面 IPC 与 MCP query_assignments 共用的查询入参。 */
export interface AssignmentQueryInput {
  /** 省略时默认 'all' 以兼容旧 MCP 默认查全部未归档缓存；传 'currentTerm' 仅查当前学期活动选课。 */
  scope?: 'all' | 'currentTerm';
  /** 显式限定到活动名单中的某个学期数值 ID。 */
  termId?: number;
  /** 显式限定到活动名单中的学期键（如 `id:20261` 或 `name:学期 A`），解决无数值 ID 学期无法手选（P2-3）。 */
  termKey?: string;
  courseId?: number;
  startAt?: string;
  endAt?: string;
  completed?: boolean;
  offset?: number;
  limit?: number;
}

/** 页面 IPC 与 MCP query_assignments 共用的查询结果。 */
export interface AssignmentQueryResult {
  items: CanvasAssignmentSummary[];
  total: number;
  nextOffset: number | null;
  scope: AssignmentScopeSummary;
}

/** 作业后台刷新进度事件（规避 IPC 通道 120 秒单次超时）。 */
export type AssignmentRefreshStatus =
  | { stage: 'running'; course: string | null; done: number; total: number }
  | { stage: 'error'; message: string }
  | null;

/** 单门课程作业刷新失败详情。 */
export interface AssignmentCourseFailure {
  courseId: number;
  courseName: string;
  reason: string;
  hasCache: boolean;
  lastSyncedAt: string | null;
}

/** 作业刷新结果：保留 total、errors、syncedAt 旧字段语义，并新增覆盖统计。 */
export interface AssignmentRefreshResult {
  /** 本轮成功刷新课程返回的作业条目总数（失败课程不计入）。 */
  total: number;
  /** 失败信息列表（含名单错误与单课错误）。 */
  errors: string[];
  /** 本批次结束时刻 ISO 字符串。 */
  syncedAt: string;
  targetCourses: number;
  succeededCourses: number;
  failedCourses: AssignmentCourseFailure[];
  /** 既刷新失败又没有任何本地缓存的课程 ID 列表。 */
  uncachedFailedCourses: number[];
  /** 当前目标范围内缓存中的作业总条数。 */
  cachedTotal: number;
  /** 仅当整轮名单与全部目标课程均成功时更新为本轮时间；否则沿用该范围历史值或为 null。 */
  lastFullSyncAt: string | null;
  partial: boolean;
  rosterFailed: boolean;
  scopeStatus: AssignmentScopeStatus;
}

/** 作业分类判定结果（供展示层与验收测试复用）。 */
export interface AssignmentClassification {
  group: AssignmentPresentationGroup;
  availability: AssignmentAvailability;
  tags: string[];
  /** 当跨过 unlockAt 后旧缓存仍报告 lockedForUser=true 时，提示用户刷新核对。 */
  needsRefreshCheck: boolean;
}

/** 上海时区（UTC+8，无夏令时）相对 UTC 的固定毫秒偏移量。 */
export const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 计算指定时间戳在上海自然日内的零点（UTC 毫秒时间戳）。
 * 完全基于固定 UTC+8 整数算术实现，不依赖宿主进程 TZ 环境变量或系统 ICU 时区。
 */
export function shanghaiDayStartMs(tsMs: number): number {
  const shifted = tsMs + SHANGHAI_OFFSET_MS;
  const dayStartShifted = Math.floor(shifted / DAY_MS) * DAY_MS;
  return dayStartShifted - SHANGHAI_OFFSET_MS;
}

/**
 * 计算以给定观察时刻为基准的上海「近七天」半开区间 [todayStartMs, sevenDayEndMs)。
 * 已过期的作业（nowMs >= dueAtMs）会在 classifyAssignment 中优先归入 overdue。
 */
export function shanghaiSevenDayWindow(nowMs: number): {
  todayStartMs: number;
  tomorrowStartMs: number;
  sevenDayEndMs: number;
} {
  const todayStartMs = shanghaiDayStartMs(nowMs);
  return {
    todayStartMs,
    tomorrowStartMs: todayStartMs + DAY_MS,
    sevenDayEndMs: todayStartMs + 7 * DAY_MS,
  };
}

/**
 * 按原始秒/毫秒级时刻判断作业是否到达或超过截止时间。
 * 例如截止为 23:59:59 时，23:59:58 返回 false，23:59:59 返回 true，避免提前 59 秒误判过期。
 */
export function isAssignmentOverdue(dueAtMs: number, nowMs: number): boolean {
  return nowMs >= dueAtMs;
}

/** 解析可选 ISO 时间戳；空值、未提供或损坏字符串统一返回 NaN。 */
function parseOptionalTimeMs(value?: string | null): number {
  if (typeof value !== 'string' || !value.trim()) return Number.NaN;
  return Date.parse(value);
}

/**
 * 依据方案 5.1 节的互斥优先级对作业进行展示分组与可用性判定。
 * 四类事实严格解耦：提交状态（status）、可用性（unlock/lock）、期限（dueAt）、同步可信度。
 */
export function classifyAssignment(
  item: CanvasAssignmentSummary,
  nowMs: number,
): AssignmentClassification {
  const tags: string[] = [];
  if (item.missing === true) tags.push('missing');
  if (item.late === true) tags.push('late');
  if (item.redoRequest === true) tags.push('redo_request');
  if (item.isQuizAssignment === true) tags.push('quiz');

  const unlockMs = parseOptionalTimeMs(item.unlockAt);
  const lockMs = parseOptionalTimeMs(item.lockAt);
  const hasUnlock = Number.isFinite(unlockMs);
  const hasLock = Number.isFinite(lockMs);
  const hasTimeConflict = hasUnlock && hasLock && unlockMs > lockMs;

  // 先确定可用性维度，供页面独立展示附加说明
  let availability: AssignmentAvailability = 'open';
  let needsRefreshCheck = false;
  if (hasTimeConflict) {
    availability = 'time_conflict';
    needsRefreshCheck = true;
  } else if (hasLock && nowMs >= lockMs) {
    availability = 'closed';
  } else if (hasUnlock && nowMs < unlockMs) {
    availability = 'not_yet_open';
  } else if (item.lockedForUser === true) {
    if (hasUnlock && nowMs >= unlockMs) {
      // 已经跨过开放时刻但旧缓存仍保留锁定标记，不能自动推断为可提交，应提示刷新核对
      availability = 'locked_stale';
      needsRefreshCheck = true;
    } else {
      availability = 'locked_unknown';
    }
  }

  // 1. 已完成优先级最高（包含已批改、已提交未评分、已豁免、以及按用户决策归入已提交的 not_graded）
  if (item.status === 'done') {
    return { group: 'done', availability, tags, needsRefreshCheck };
  }

  // 2. 状态未知的条目单独归入待确认，绝不计入明确逾期未交
  if (item.status === 'unknown') {
    return { group: 'needs_check', availability, tags, needsRefreshCheck };
  }

  // 3. open 状态按互斥顺序判定：时间矛盾 -> 已关闭 -> 尚未开放 -> 锁定不可用 -> 日期异常 -> 无截止 -> 已过截止 -> 近期 / 之后
  if (availability === 'time_conflict') {
    return { group: 'needs_check', availability, tags, needsRefreshCheck };
  }
  if (availability === 'closed') {
    return { group: 'closed', availability, tags, needsRefreshCheck };
  }
  if (availability === 'not_yet_open') {
    return { group: 'not_yet_open', availability, tags, needsRefreshCheck };
  }
  if (availability === 'locked_stale' || availability === 'locked_unknown') {
    return { group: 'unavailable', availability, tags, needsRefreshCheck };
  }

  if (item.dueAtInvalid === true) {
    return { group: 'invalid_date', availability, tags, needsRefreshCheck };
  }

  const dueStr = item.time?.kind === 'due' ? item.time.at : null;
  const dueMs = parseOptionalTimeMs(dueStr);
  if (!Number.isFinite(dueMs)) {
    return {
      group: dueStr ? 'invalid_date' : 'no_due',
      availability,
      tags,
      needsRefreshCheck,
    };
  }

  if (isAssignmentOverdue(dueMs, nowMs)) {
    return { group: 'overdue', availability, tags, needsRefreshCheck };
  }

  const { sevenDayEndMs } = shanghaiSevenDayWindow(nowMs);
  return {
    group: dueMs < sevenDayEndMs ? 'upcoming' : 'later',
    availability,
    tags,
    needsRefreshCheck,
  };
}

/** 提取作业用于排序的有效截止时间戳；缺失或损坏日期统一返回 null。 */
function sortableDueMs(item: CanvasAssignmentSummary): number | null {
  if (item.dueAtInvalid === true || item.time?.kind !== 'due') return null;
  const parsed = Date.parse(item.time.at);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * 作业确定性排序比较器：
 * 1) 有效截止时刻升序，无有效日期置后（修复旧版 Infinity - Infinity === NaN 的缺陷）；
 * 2) courseId 升序；
 * 3) assignmentId 升序；
 * 4) externalId 字典序兜底，保证同秒多页拼接绝不重复或遗漏。
 */
export function compareAssignmentSummaries(
  a: CanvasAssignmentSummary,
  b: CanvasAssignmentSummary,
): number {
  const dueA = sortableDueMs(a);
  const dueB = sortableDueMs(b);
  if (dueA !== null && dueB !== null && dueA !== dueB) return dueA - dueB;
  if (dueA !== null && dueB === null) return -1;
  if (dueA === null && dueB !== null) return 1;
  if (a.courseId !== b.courseId) return a.courseId - b.courseId;
  const aidA = a.assignmentId ?? Number(a.externalId.split(':').at(-1) ?? 0);
  const aidB = b.assignmentId ?? Number(b.externalId.split(':').at(-1) ?? 0);
  if (aidA !== aidB) return aidA - aidB;
  return a.externalId.localeCompare(b.externalId);
}

/** 可识别学期按年份、季节降序并排在前面；同一时期或均无法识别时沿用名称降序。 */
export function compareCanvasTerms(a: string, b: string): number {
  const order = (term: string) => {
    const match = term.match(
      /(?:^|\D)(\d{4})(?:\s*-\s*(\d{4}))?\s*(?:学年|年)?[\s_]*(Fall|Spring|Summer|秋季?|春季?|夏季?)(?:学期)?\s*$/i,
    );
    if (!match) return 0;
    const start = Number(match[1]);
    const end = match[2] ? Number(match[2]) : start;
    if (match[2] && end !== start + 1) return 0;
    const season = /^(Fall|秋)/i.test(match[3]!) ? 2 : /^(Summer|夏)/i.test(match[3]!) ? 1 : 0;
    // 跨年学年的春夏属于后一年；单年份名称直接使用该年。
    return (season === 2 ? start : end) * 3 + season;
  };
  return order(b) - order(a) || b.localeCompare(a);
}

/** 取排序后的首个非「未标注学期」，供默认展开和资料同步共用（作业筛选不使用此函数猜未来学期）。 */
export function latestTermOf(courses: { term: string }[]): string | undefined {
  return [...new Set(courses.map((c) => c.term))]
    .sort(compareCanvasTerms)
    .find((term) => term !== '未标注学期');
}

/** 课程按学期分组：学期按 compareCanvasTerms 降序，组内按课程名排序；供批量导出弹窗等展示用。 */
export function groupCanvasCoursesByTerm(
  courses: CanvasCourse[],
): { term: string; courses: CanvasCourse[] }[] {
  const groups = new Map<string, CanvasCourse[]>();
  for (const course of courses) {
    const list = groups.get(course.term);
    if (list) list.push(course);
    else groups.set(course.term, [course]);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => compareCanvasTerms(a, b))
    .map(([term, list]) => ({
      term,
      courses: list.sort((a, b) => a.name.localeCompare(b.name) || a.id - b.id),
    }));
}

/** 批量导出的结果：exported 为成功写入目标目录的文件数，failed 为「课程/文件：原因」列表。 */
export interface CanvasExportResult {
  exported: number;
  failed: string[];
}

export interface CanvasPage {
  title: string;
  text?: string;
  url?: string;
  dueAt?: string | null;
  /** 非字符串或损坏日期归一化后的异常标记（与 dueAt=null 主动取消严格区分，P2-4）。 */
  dueAtInvalid?: boolean;
  updatedAt?: string | null;
}

export interface PageParams {
  courseId?: number;
  sourceId?: string;
}

export type ExportStatus =
  | { stage: 'running'; done: number; total: number }
  | { stage: 'done'; result: CanvasExportResult }
  | { stage: 'error'; message: string }
  | null;

export type SyncStatus =
  | { stage: 'running'; course: string | null; done: number; total: number }
  | { stage: 'error'; message: string }
  | null;
