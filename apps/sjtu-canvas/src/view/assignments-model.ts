import type { PageContext } from '@dela-agent/sdk/client';
import {
  classifyAssignment,
  compareAssignmentSummaries,
  SHANGHAI_OFFSET_MS,
  shanghaiDayStartMs,
  shanghaiSevenDayWindow,
  type AssignmentClassification,
  type AssignmentCourseCoverage,
  type AssignmentPresentationGroup,
  type AssignmentQueryInput,
  type AssignmentQueryResult,
  type AssignmentScopeSummary,
  type CanvasAssignmentSummary,
  type SourceItem,
} from '../contract';

const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_TIMER_DELAY_MS = 250;
const MAX_TIMER_DELAY_MS = 60 * 60 * 1000;
const MAX_FETCH_PAGES = 50;
const FETCH_PAGE_LIMIT = 100;

/** 上海时区（UTC+8）拆分后的日历字段，不依赖宿主进程本地时区。 */
export interface ShanghaiDateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

/** 将 UTC 毫秒时间戳按固定 UTC+8 偏移拆解为上海日历字段。 */
export function shanghaiDateParts(tsMs: number): ShanghaiDateParts {
  const shifted = new Date(tsMs + SHANGHAI_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    second: shifted.getUTCSeconds(),
  };
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** 解析可选 ISO 时间戳；无效或空值返回 NaN。 */
function parseTimeMs(value?: string | null): number {
  if (typeof value !== 'string' || !value.trim()) return Number.NaN;
  return Date.parse(value);
}

/**
 * 按上海自然日格式化时间：
 * - 当天显示「今天 HH:mm」；
 * - 次日显示「明天 HH:mm」；
 * - 同年显示「M月D日 HH:mm」；
 * - 跨年显示「YYYY年M月D日 HH:mm」（满足 A15 跨年秋季课程可读性）。
 */
export function formatShanghaiDateTime(iso: string | null | undefined, nowMs: number): string {
  const tsMs = parseTimeMs(iso);
  if (!Number.isFinite(tsMs)) return '';
  const target = shanghaiDateParts(tsMs);
  const nowParts = shanghaiDateParts(nowMs);
  const targetDayStart = shanghaiDayStartMs(tsMs);
  const { todayStartMs, tomorrowStartMs } = shanghaiSevenDayWindow(nowMs);
  const timeText = `${pad2(target.hour)}:${pad2(target.minute)}`;

  if (targetDayStart === todayStartMs) return `今天 ${timeText}`;
  if (targetDayStart === tomorrowStartMs) return `明天 ${timeText}`;
  if (target.year === nowParts.year) return `${target.month}月${target.day}日 ${timeText}`;
  return `${target.year}年${target.month}月${target.day}日 ${timeText}`;
}

/** 精确到秒的上海时间格式（YYYY-MM-DD HH:mm:ss），用于详情与悬浮提示以区分 23:59:59。 */
export function formatShanghaiExact(iso: string | null | undefined): string {
  const tsMs = parseTimeMs(iso);
  if (!Number.isFinite(tsMs)) return '';
  const p = shanghaiDateParts(tsMs);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)} ${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}`;
}

/**
 * 计算本地时钟下一次需要触发重分组的毫秒延迟（绝不触发网络请求，满足 A13 / B08）：
 * 候选触发点包含上海次日零点以及各作业未来将到达的 dueAt / unlockAt / lockAt。
 * 结果钳位到 [250ms, 1h]，避免紧循环或系统休眠后长时间不校准。
 */
export function computeNextTransitionDelayMs(
  items: readonly CanvasAssignmentSummary[],
  nowMs: number,
): number {
  const { tomorrowStartMs } = shanghaiSevenDayWindow(nowMs);
  let nextMs = tomorrowStartMs;

  for (const item of items) {
    const dueStr = item.time?.kind === 'due' ? item.time.at : item.dueAt;
    for (const candidate of [dueStr, item.unlockAt, item.lockAt]) {
      const ts = parseTimeMs(candidate);
      if (Number.isFinite(ts) && ts > nowMs && ts < nextMs) {
        nextMs = ts;
      }
    }
  }

  const delta = nextMs - nowMs;
  if (!Number.isFinite(delta) || delta <= MIN_TIMER_DELAY_MS) return MIN_TIMER_DELAY_MS;
  return Math.min(delta, MAX_TIMER_DELAY_MS);
}

/** 通过插件现有 IPC `assignmentsQuery` 分页拉取全部匹配作业，按 externalId 去重，绝不绕道 MCP。 */
export async function fetchAllAssignments(
  api: PageContext,
  params: Omit<AssignmentQueryInput, 'offset' | 'limit'>,
): Promise<{
  items: CanvasAssignmentSummary[];
  scope: AssignmentScopeSummary;
  truncated: boolean;
}> {
  const byId = new Map<string, CanvasAssignmentSummary>();
  let offset = 0;
  let lastScope: AssignmentScopeSummary | null = null;
  let truncated = false;

  for (let page = 0; page < MAX_FETCH_PAGES; page++) {
    const result = await api.backend.call<AssignmentQueryResult>('assignmentsQuery', {
      ...params,
      offset,
      limit: FETCH_PAGE_LIMIT,
    });
    lastScope = result.scope;
    for (const item of result.items) {
      byId.set(item.externalId, item);
    }
    if (result.nextOffset === null || result.nextOffset <= offset) {
      return { items: [...byId.values()], scope: result.scope, truncated: false };
    }
    offset = result.nextOffset;
  }

  truncated = true;
  if (!lastScope) {
    throw new Error('未能读取作业范围信息');
  }
  return { items: [...byId.values()], scope: lastScope, truncated };
}

/** 附带分类结果的单条作业视图条目。 */
export interface ClassifiedAssignmentEntry {
  item: CanvasAssignmentSummary;
  classification: AssignmentClassification;
}

/** 作业页筛选条件。 */
export interface AssignmentsFilter {
  /** 仅接受课程数值 ID，严禁按同名合并跨学期课程（A01）。 */
  courseId: number | null;
  search: string;
  sevenDaysOnly: boolean;
}

/** 作业视图模型：十个互斥主组之和恒等于过滤后的总条目数（B07）。 */
export interface AssignmentsViewModel {
  filteredTotal: number;
  allTotal: number;
  upcomingToday: ClassifiedAssignmentEntry[];
  upcomingTomorrow: ClassifiedAssignmentEntry[];
  upcomingWithin7Days: ClassifiedAssignmentEntry[];
  groups: Record<AssignmentPresentationGroup, ClassifiedAssignmentEntry[]>;
  /** 当开启「近 7 天」筛选时，被收起但仍可切回查看的非窗口条目数（杜绝静默截断）。 */
  omittedOutsideSevenDaysCount: number;
  /** 十个互斥主组计数之和（供测试与统计断言）。 */
  groupCountSum: number;
}

function compareDueDesc(a: ClassifiedAssignmentEntry, b: ClassifiedAssignmentEntry): number {
  const dueA = parseTimeMs(a.item.time?.kind === 'due' ? a.item.time.at : a.item.dueAt);
  const dueB = parseTimeMs(b.item.time?.kind === 'due' ? b.item.time.at : b.item.dueAt);
  const hasA = Number.isFinite(dueA);
  const hasB = Number.isFinite(dueB);
  if (hasA && hasB && dueA !== dueB) return dueB - dueA;
  if (hasA && !hasB) return -1;
  if (!hasA && hasB) return 1;
  return compareAssignmentSummaries(a.item, b.item);
}

function compareUnlockAsc(a: ClassifiedAssignmentEntry, b: ClassifiedAssignmentEntry): number {
  const uA = parseTimeMs(a.item.unlockAt);
  const uB = parseTimeMs(b.item.unlockAt);
  const hasA = Number.isFinite(uA);
  const hasB = Number.isFinite(uB);
  if (hasA && hasB && uA !== uB) return uA - uB;
  if (hasA && !hasB) return -1;
  if (!hasA && hasB) return 1;
  return compareAssignmentSummaries(a.item, b.item);
}

function compareClosedDesc(a: ClassifiedAssignmentEntry, b: ClassifiedAssignmentEntry): number {
  const cA = parseTimeMs(a.item.lockAt ?? a.item.dueAt);
  const cB = parseTimeMs(b.item.lockAt ?? b.item.dueAt);
  const hasA = Number.isFinite(cA);
  const hasB = Number.isFinite(cB);
  if (hasA && hasB && cA !== cB) return cB - cA;
  if (hasA && !hasB) return -1;
  if (!hasA && hasB) return 1;
  return compareAssignmentSummaries(a.item, b.item);
}

function compareDoneDesc(a: ClassifiedAssignmentEntry, b: ClassifiedAssignmentEntry): number {
  const dA = parseTimeMs(a.item.completedAt ?? a.item.dueAt);
  const dB = parseTimeMs(b.item.completedAt ?? b.item.dueAt);
  const hasA = Number.isFinite(dA);
  const hasB = Number.isFinite(dB);
  if (hasA && hasB && dA !== dB) return dB - dA;
  if (hasA && !hasB) return -1;
  if (!hasA && hasB) return 1;
  return compareAssignmentSummaries(a.item, b.item);
}

/** 构建互斥分组的作业展示视图模型。 */
export function buildAssignmentsViewModel({
  items,
  nowMs,
  filter,
}: {
  items: readonly CanvasAssignmentSummary[];
  scope: AssignmentScopeSummary;
  nowMs: number;
  filter: AssignmentsFilter;
}): AssignmentsViewModel {
  const query = filter.search.trim().toLowerCase();
  const filtered = items.filter((item) => {
    if (filter.courseId !== null && item.courseId !== filter.courseId) return false;
    if (query) {
      const hay = `${item.title}\n${item.course}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });

  const groups: Record<AssignmentPresentationGroup, ClassifiedAssignmentEntry[]> = {
    upcoming: [],
    later: [],
    overdue: [],
    not_yet_open: [],
    unavailable: [],
    needs_check: [],
    no_due: [],
    invalid_date: [],
    closed: [],
    done: [],
  };

  for (const item of filtered) {
    const classification = classifyAssignment(item, nowMs);
    groups[classification.group].push({ item, classification });
  }

  // 近期分组按上海自然日细分为今天 / 明天 / 未来 7 天（均升序排列）
  const { todayStartMs, tomorrowStartMs } = shanghaiSevenDayWindow(nowMs);
  const dayAfterTomorrowMs = tomorrowStartMs + DAY_MS;

  groups.upcoming.sort((a, b) => compareAssignmentSummaries(a.item, b.item));
  const upcomingToday: ClassifiedAssignmentEntry[] = [];
  const upcomingTomorrow: ClassifiedAssignmentEntry[] = [];
  const upcomingWithin7Days: ClassifiedAssignmentEntry[] = [];
  for (const entry of groups.upcoming) {
    const dueMs = parseTimeMs(entry.item.time?.kind === 'due' ? entry.item.time.at : null);
    const dayStart = shanghaiDayStartMs(dueMs);
    if (dayStart === todayStartMs) {
      upcomingToday.push(entry);
    } else if (dayStart === tomorrowStartMs) {
      upcomingTomorrow.push(entry);
    } else if (dayStart >= dayAfterTomorrowMs) {
      upcomingWithin7Days.push(entry);
    } else {
      upcomingToday.push(entry);
    }
  }

  // 其余主组分别按最符合学生浏览直觉的确定性顺序排列
  groups.overdue.sort(compareDueDesc);
  groups.later.sort((a, b) => compareAssignmentSummaries(a.item, b.item));
  groups.not_yet_open.sort(compareUnlockAsc);
  groups.unavailable.sort((a, b) => compareAssignmentSummaries(a.item, b.item));
  groups.needs_check.sort((a, b) => compareAssignmentSummaries(a.item, b.item));
  groups.invalid_date.sort((a, b) => compareAssignmentSummaries(a.item, b.item));
  groups.no_due.sort((a, b) => compareAssignmentSummaries(a.item, b.item));
  groups.closed.sort(compareClosedDesc);
  groups.done.sort(compareDoneDesc);

  const groupCountSum =
    groups.upcoming.length +
    groups.later.length +
    groups.overdue.length +
    groups.not_yet_open.length +
    groups.unavailable.length +
    groups.needs_check.length +
    groups.invalid_date.length +
    groups.no_due.length +
    groups.closed.length +
    groups.done.length;

  const omittedOutsideSevenDaysCount = filter.sevenDaysOnly
    ? groups.later.length +
      groups.not_yet_open.length +
      groups.unavailable.length +
      groups.needs_check.length +
      groups.invalid_date.length +
      groups.no_due.length +
      groups.closed.length
    : 0;

  return {
    filteredTotal: filtered.length,
    allTotal: items.length,
    upcomingToday,
    upcomingTomorrow,
    upcomingWithin7Days,
    groups,
    omittedOutsideSevenDaysCount,
    groupCountSum,
  };
}

/** 详情与列表共用的截止日期解析结果（P2-4 修复：绝不把异常日期渲染为空白或「截止 （北京时间）」）。 */
export type ResolvedDueDisplay =
  | { kind: 'valid'; iso: string }
  | { kind: 'cleared'; iso: null }
  | { kind: 'invalid'; iso: null }
  | { kind: 'missing'; iso: null };

function classifySingleDue(
  value: string | null | undefined,
  invalidFlag?: boolean,
): ResolvedDueDisplay | null {
  if (invalidFlag === true && !(typeof value === 'string' && Number.isFinite(parseTimeMs(value)))) {
    return { kind: 'invalid', iso: null };
  }
  if (value === undefined) return null;
  if (value === null) return { kind: 'cleared', iso: null };
  const trimmed = value.trim();
  if (!trimmed) return { kind: 'cleared', iso: null };
  if (!Number.isFinite(parseTimeMs(trimmed))) {
    return { kind: 'invalid', iso: null };
  }
  return { kind: 'valid', iso: trimmed };
}

/**
 * 综合比较 page 接口返回值与作业摘要快照，按新鲜度决定最终截止日期展示：
 * - 损坏字符串与非字符串归一化后的 `dueAtInvalid=true` 均输出 `invalid`；
 * - 明确返回的 `null` 输出 `cleared`（「无截止日期」），绝不回退旧日期；
 * - 仅字段缺失（`undefined`）允许按顺序降级到备选来源；
 * - 有效时间返回规范字符串，确保 UI 精确到秒展示且不出现空括号。
 */
export function resolveDueDisplay({
  pageDueAt,
  pageDueAtInvalid,
  assignmentDueAt,
  assignmentDueAtInvalid,
  itemDueAt,
  preferPage = true,
  sameVersion = true,
}: {
  pageDueAt?: string | null;
  /** 来自 CanvasPage.dueAtInvalid；为 false 时表示服务端明确返回 null/有效值，不得被旧异常覆盖。 */
  pageDueAtInvalid?: boolean;
  assignmentDueAt?: string | null;
  assignmentDueAtInvalid?: boolean;
  itemDueAt?: string | null;
  preferPage?: boolean;
  /** page 与摘要是否属于同一版本（或未明确区分新旧）；为 true 时若旧库 page 未带异常标记则保留摘要的 dueAtInvalid=true。 */
  sameVersion?: boolean;
}): ResolvedDueDisplay {
  const fromPage = classifySingleDue(pageDueAt, pageDueAtInvalid);
  const fromAssignment = classifySingleDue(assignmentDueAt, assignmentDueAtInvalid);
  const fromItem = classifySingleDue(itemDueAt, false);

  // P2-4 核心修复：兼容旧版缓存或历史 page 缺 dueAtInvalid 字段（undefined）时的非字符串异常归一化组合；
  // 当同版本摘要明确标记 dueAtInvalid=true 且 page.dueAt=null 未显式声明 dueAtInvalid=false 时，必须保留 invalid。
  if (
    sameVersion &&
    fromPage?.kind === 'cleared' &&
    pageDueAtInvalid === undefined &&
    assignmentDueAtInvalid === true
  ) {
    return { kind: 'invalid', iso: null };
  }

  const ordered = preferPage
    ? [fromPage, fromAssignment, fromItem]
    : [fromAssignment, fromPage, fromItem];

  for (const candidate of ordered) {
    if (candidate !== null) return candidate;
  }
  return { kind: 'missing', iso: null };
}

/** 同步覆盖汇总状态分类，严格区分失败、未确认、未核对、空名单与空作业。 */
export type CoverageKind =
  | 'roster_failed_empty'
  | 'roster_stale'
  | 'empty_roster'
  | 'ambiguous'
  | 'unconfirmed'
  | 'all_failed'
  | 'partial_failed'
  | 'partial_unchecked'
  | 'confirmed_empty'
  | 'ok';

export interface CoverageSummary {
  kind: CoverageKind;
  tone: 'neutral' | 'info' | 'warning' | 'danger' | 'success';
  title: string;
  description: string;
  targetCourses: number;
  /** 仅统计确有成功证据（lastSuccessAt 非空或 emptyConfirmed=true）且无 lastError 的课程数（P1-3）。 */
  succeededCourses: number;
  coveredCourses: AssignmentCourseCoverage[];
  failedCourses: AssignmentCourseCoverage[];
  failedCourseIds: number[];
  failedCachedCourses: AssignmentCourseCoverage[];
  uncachedFailedCourses: AssignmentCourseCoverage[];
  /** 从未请求过作业的课程列表（既无 lastError 也无 lastSuccessAt / emptyConfirmed）。 */
  uncheckedCourses: AssignmentCourseCoverage[];
  uncheckedCourseIds: number[];
  cachedTotal: number;
  lastFullSyncAt: string | null;
  rosterFetchedAt: string | null;
  /** 独立保留的名单过期/失败警示（绝不被 empty_roster / ambiguous / partial_failed 等分支遮蔽）。 */
  rosterStaleWarning: string | null;
  unverifiedTermCourseIds: number[];
}

/** 依据后端返回的 scope 元数据生成面向学生的诚实覆盖提示（方案 §4.2，含 P1-3 四态区分）。 */
export function summarizeCoverage(
  scope: AssignmentScopeSummary,
  totalItems: number,
  nowMs: number,
): CoverageSummary {
  const targetSet = scope.targetCourseIds.length > 0 ? new Set(scope.targetCourseIds) : null;
  const scopedCourses = targetSet
    ? scope.courses.filter((c) => targetSet.has(c.courseId))
    : scope.courses;

  // P1-3 修复：严格将课程拆分为四态，绝不把「从未请求且无报错」算作已核对
  const failedCourses = scopedCourses.filter((c) => Boolean(c.lastError));
  const failedCachedCourses = failedCourses.filter((c) => c.hasCache);
  const uncachedFailedCourses = failedCourses.filter((c) => !c.hasCache);
  const coveredCourses = scopedCourses.filter(
    (c) => !c.lastError && (c.lastSuccessAt !== null || c.emptyConfirmed),
  );
  const uncheckedCourses = scopedCourses.filter(
    (c) => !c.lastError && c.lastSuccessAt === null && !c.emptyConfirmed,
  );

  const succeededCourses = coveredCourses.length;
  const failedCourseIds = failedCourses.map((c) => c.courseId);
  const uncheckedCourseIds = uncheckedCourses.map((c) => c.courseId);
  const cachedTotal = scopedCourses.reduce((sum, c) => sum + c.cachedCount, 0);
  const allConfirmedEmpty =
    scopedCourses.length > 0 &&
    scopedCourses.every((c) => c.emptyConfirmed && !c.lastError) &&
    uncheckedCourses.length === 0;
  const fullSyncText = scope.lastFullSyncAt
    ? `上次全成功：${formatShanghaiDateTime(scope.lastFullSyncAt, nowMs)}`
    : '尚无当前范围全成功记录';
  const rosterStaleWarning = scope.rosterStale
    ? `活动课程名单刷新失败，已沿用上次名单${scope.rosterError ? `（${scope.rosterError}）` : ''}。`
    : null;

  const base = {
    targetCourses: scopedCourses.length,
    succeededCourses,
    coveredCourses,
    failedCourses,
    failedCourseIds,
    failedCachedCourses,
    uncachedFailedCourses,
    uncheckedCourses,
    uncheckedCourseIds,
    cachedTotal,
    lastFullSyncAt: scope.lastFullSyncAt,
    rosterFetchedAt: scope.rosterFetchedAt,
    rosterStaleWarning,
    unverifiedTermCourseIds: scope.unverifiedTermCourseIds,
  };

  if (!scope.rosterFetchedAt && scope.rosterError) {
    return {
      ...base,
      kind: 'roster_failed_empty',
      tone: 'danger',
      title: '活动课程名单同步失败',
      description: `${scope.rosterError}。当前无法确认本学期范围，不会将其视为零作业。`,
    };
  }

  // P1-3 修复：上次名单为空且本次名单刷新失败时，必须提示同步失败且沿用旧空名单
  if (scope.status === 'empty_roster') {
    if (scope.rosterStale) {
      return {
        ...base,
        kind: 'roster_stale',
        tone: 'warning',
        title: '课程名单刷新失败，沿用上次空名单',
        description: `${scope.rosterError ?? '请稍后重试'}。当前无法确认是否有新增课程或作业。`,
      };
    }
    return {
      ...base,
      kind: 'empty_roster',
      tone: 'neutral',
      title: '当前没有活动课程',
      description: '已成功读取活动课程名单，但未返回未归档课程。',
    };
  }

  if (scope.status === 'ambiguous') {
    return {
      ...base,
      kind: 'ambiguous',
      tone: 'warning',
      title: '存在多个候选学期，请先选择',
      description: '当前活动课程跨多个学期且无法自动唯一确定本学期，请选择单个学期查看。',
    };
  }

  if (scope.status === 'unconfirmed') {
    return {
      ...base,
      kind: 'unconfirmed',
      tone: 'warning',
      title: scope.rosterFetchedAt ? '当前学期范围未确认' : '尚未同步活动课程名单',
      description: scope.rosterError
        ? `${scope.rosterError}。可刷新作业或临时查看仅本地记录。`
        : '点击刷新获取本学期活动课程与作业，也可先查看仅本地记录。',
    };
  }

  if (scopedCourses.length > 0 && failedCourses.length === scopedCourses.length) {
    return {
      ...base,
      kind: 'all_failed',
      tone: 'danger',
      title: `本轮作业同步全部失败（0/${scopedCourses.length} 门）`,
      description: `已保留本地缓存 ${totalItems} 项。${fullSyncText}。`,
    };
  }

  if (failedCourses.length > 0) {
    const failedNames = failedCourses.map((c) => c.courseName).join('、');
    const uncachedHint =
      uncachedFailedCourses.length > 0
        ? `，其中 ${uncachedFailedCourses.length} 门尚无本地缓存（未覆盖）`
        : '';
    const uncheckedHint =
      uncheckedCourses.length > 0
        ? `；另有未核对课程：${uncheckedCourses.map((c) => c.courseName).join('、')}`
        : '';
    return {
      ...base,
      kind: 'partial_failed',
      tone: 'warning',
      title: `已核对 ${succeededCourses}/${scopedCourses.length} 门 · 部分课程失败`,
      description: `失败课程：${failedNames}${uncachedHint}${uncheckedHint}。当前显示缓存 ${totalItems} 项；${fullSyncText}。`,
    };
  }

  if (uncheckedCourses.length > 0) {
    const uncheckedNames = uncheckedCourses.map((c) => c.courseName).join('、');
    return {
      ...base,
      kind: 'partial_unchecked',
      tone: 'warning',
      title: `已核对 ${succeededCourses}/${scopedCourses.length} 门 · 有未核对课程`,
      description: `未核对课程：${uncheckedNames}（尚未拉取作业）。当前显示缓存 ${totalItems} 项；${fullSyncText}。`,
    };
  }

  if (scope.rosterStale) {
    return {
      ...base,
      kind: 'roster_stale',
      tone: 'warning',
      title: '课程名单刷新失败，沿用上次名单',
      description: `${scope.rosterError ?? '请稍后重试'}。当前范围可能已过期。`,
    };
  }

  if (totalItems === 0 && allConfirmedEmpty) {
    return {
      ...base,
      kind: 'confirmed_empty',
      tone: 'neutral',
      title: '本学期当前无作业',
      description: `已核对 ${scopedCourses.length} 门活动课程，服务端均返回空作业列表。${fullSyncText}。`,
    };
  }

  return {
    ...base,
    kind: 'ok',
    tone: 'neutral',
    title:
      scopedCourses.length > 0
        ? `已覆盖 ${scopedCourses.length} 门课程 · ${totalItems} 项作业`
        : `当前显示 ${totalItems} 项作业`,
    description: fullSyncText,
  };
}

/** 课程目录/深链接访问作业来源时的资格判定结果（将资料可定位与当前作业资格解耦）。 */
export type CourseAssignmentQualification = 'active' | 'historical' | 'unconfirmed';

/**
 * 判断通过课程目录（含模块引用）或深链接打开的 `canvas-assignment:*` 来源当前是否仍属于活跃作业：
 * - 课程已归档 -> `historical`；
 * - 课程未归档且 `${courseId}:assignments` 根下仍存在直接主作业节点 -> `active`；
 * - 缺失主作业节点时，仅当本课查询完整无错、无截断、名单未过期、该课无 lastError
 *   且确有成功核对证据（lastSuccessAt 非空或 emptyConfirmed=true），结果仍不含该来源时才判为 `historical`；
 * - 其余情形一律判为 `unconfirmed`，防止把未知/失败误标为已移除。
 */
export function evaluateCourseAssignmentStatus({
  courseId,
  sourceId,
  courseArchived,
  stateItems,
  courseCheck,
  courseCheckError,
}: {
  courseId: number;
  sourceId: string;
  courseArchived: boolean;
  stateItems: readonly SourceItem[];
  courseCheck?: {
    items: readonly CanvasAssignmentSummary[];
    scope: AssignmentScopeSummary;
    truncated: boolean;
  };
  courseCheckError: boolean;
}): CourseAssignmentQualification {
  if (courseArchived) return 'historical';
  const mainRootId = `${courseId}:assignments`;
  const hasPrimaryNode = stateItems.some(
    (item) =>
      item.courseId === courseId && item.parentId === mainRootId && item.sourceId === sourceId,
  );
  if (hasPrimaryNode) return 'active';

  if (!courseCheck || courseCheckError || courseCheck.truncated || courseCheck.scope.rosterStale) {
    return 'unconfirmed';
  }
  if (courseCheck.items.some((item) => item.sourceId === sourceId)) {
    return 'active';
  }
  const coverage = courseCheck.scope.courses.find((c) => c.courseId === courseId);
  if (
    !coverage ||
    coverage.lastError ||
    (coverage.lastSuccessAt === null && !coverage.emptyConfirmed)
  ) {
    return 'unconfirmed';
  }
  return 'historical';
}
