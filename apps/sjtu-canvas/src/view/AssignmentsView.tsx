import { useEffect, useMemo, useRef, useState } from 'react';
import type { PageContext } from '@dela-agent/sdk/client';
import { Alert } from '@kynthos/ui/Alert';
import { Badge } from '@kynthos/ui/Badge';
import { Button } from '@kynthos/ui/Button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@kynthos/ui/Collapsible';
import { EmptyState } from '@kynthos/ui/EmptyState';
import { PanelHeader } from '@kynthos/ui/PanelHeader';
import { SearchInput } from '@kynthos/ui/SearchInput';
import { SegmentedControl } from '@kynthos/ui/SegmentedControl';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@kynthos/ui/Select';
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  ArrowLeft,
  BookOpen,
  ChevronDown,
  ChevronRight,
  ClipboardList,
  FolderOpen,
  RefreshCw,
  TriangleAlert,
} from 'lucide-react';
import { twMerge as cn } from 'tailwind-merge';
import { showToast } from '../../../../shared/feedback';
import type {
  AssignmentQueryInput,
  AssignmentRefreshStatus,
  CanvasAssignmentSummary,
  CanvasCourse,
  SourceItem,
} from '../contract';
import { Account } from './account';
import {
  buildAssignmentsViewModel,
  computeNextTransitionDelayMs,
  fetchAllAssignments,
  formatShanghaiDateTime,
  formatShanghaiExact,
  summarizeCoverage,
  type ClassifiedAssignmentEntry,
} from './assignments-model';
import { Source, type AssignmentSummaryStatus } from './Source';

/** 从 Workspace 提升持有的作业页筛选与折叠状态，切回课程资料或打开详情再返回时不丢失。 */
export interface AssignmentsViewState {
  /** 统一使用 termKey（如 `id:20261` 或 `name:学期 A`），支持选择无数值 ID 学期（P2-3）。 */
  selectedTermKey: string | null;
  /** 当活动名单未确认时，允许用户显式进入「仅本地记录」只读视图，并持续提示非完整范围。 */
  localOnly: boolean;
  courseId: number | null;
  search: string;
  sevenDaysOnly: boolean;
  doneOpen: boolean;
  closedOpen: boolean;
}

export const INITIAL_ASSIGNMENTS_VIEW_STATE: AssignmentsViewState = {
  selectedTermKey: null,
  localOnly: false,
  courseId: null,
  search: '',
  sevenDaysOnly: false,
  doneOpen: false,
  closedOpen: false,
};

/** 打开详情时仅保存稳定标识与过渡字段，实时摘要始终从最新完整查询结果派生（P1-2）。 */
interface SelectedAssignmentRef {
  externalId: string;
  courseId: number;
  courseName: string;
  sourceId: string;
  fallbackTitle: string;
  fallbackUrl?: string;
}

const EMPTY_ITEMS: CanvasAssignmentSummary[] = [];

function escapeSelectorAttr(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, '\\$&');
}

/** 构造每行作业的时间说明文案，严格按上海自然日与原始秒级时刻展示（不含正文 HTML）。 */
function formatEntryTimeLabel(
  entry: ClassifiedAssignmentEntry,
  nowMs: number,
): {
  short: string;
  exact: string;
} {
  const { item, classification } = entry;
  if (classification.availability === 'not_yet_open' && item.unlockAt) {
    return {
      short: `开放 ${formatShanghaiDateTime(item.unlockAt, nowMs)}`,
      exact: `开放于 ${formatShanghaiExact(item.unlockAt)}（北京时间）`,
    };
  }
  if (item.dueAtInvalid) {
    return { short: '截止日期异常', exact: '服务端返回的截止日期无法解析' };
  }
  if (item.time?.kind === 'due') {
    return {
      short: `截止 ${formatShanghaiDateTime(item.time.at, nowMs)}`,
      exact: `截止于 ${formatShanghaiExact(item.time.at)}（北京时间）`,
    };
  }
  if (classification.availability === 'closed' && item.lockAt) {
    return {
      short: `关闭 ${formatShanghaiDateTime(item.lockAt, nowMs)}`,
      exact: `关闭于 ${formatShanghaiExact(item.lockAt)}（北京时间）`,
    };
  }
  return { short: '无截止日期', exact: '未设置截止日期' };
}

/** 单行紧凑只读作业项（严格不包含任何 HTML 正文，满足 B11）。 */
function AssignmentRow({
  entry,
  nowMs,
  onOpen,
}: {
  entry: ClassifiedAssignmentEntry;
  nowMs: number;
  onOpen: (item: CanvasAssignmentSummary) => void;
}) {
  const { item, classification } = entry;
  const timeInfo = formatEntryTimeLabel(entry, nowMs);
  const statusTone =
    item.status === 'done' ? 'success' : item.status === 'open' ? 'accent' : 'neutral';

  return (
    <li className="border-b border-line last:border-b-0">
      <button
        type="button"
        data-assignment-id={item.externalId}
        onClick={() => onOpen(item)}
        className="flex w-full items-start gap-3 px-3 py-3 text-left transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent sm:items-center"
      >
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="min-w-0 font-medium text-ink [overflow-wrap:anywhere]">
              {item.title}
            </span>
            {item.isQuizAssignment === true && (
              <Badge tone="neutral" size="2xs">
                测验
              </Badge>
            )}
            {item.missing === true && (
              <Badge tone="danger" size="2xs">
                缺交
              </Badge>
            )}
            {item.late === true && (
              <Badge tone="warning" size="2xs">
                迟交
              </Badge>
            )}
            {item.redoRequest === true && (
              <Badge tone="warning" size="2xs">
                需重新提交
              </Badge>
            )}
            {classification.availability === 'time_conflict' && (
              <Badge tone="warning" size="2xs">
                时间矛盾需核对
              </Badge>
            )}
            {classification.availability === 'locked_stale' && (
              <Badge tone="warning" size="2xs">
                锁定待刷新核对
              </Badge>
            )}
            {classification.availability === 'locked_unknown' && (
              <Badge tone="neutral" size="2xs">
                暂不可用
              </Badge>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-3">
            <span className="[overflow-wrap:anywhere]">{item.course}</span>
            <span title={timeInfo.exact}>{timeInfo.short}</span>
            {item.status === 'done' && item.completedAt && (
              <span title={formatShanghaiExact(item.completedAt)}>
                提交 {formatShanghaiDateTime(item.completedAt, nowMs)}
              </span>
            )}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2 pt-0.5 sm:pt-0">
          <Badge tone={statusTone} size="2xs">
            {item.statusLabel}
          </Badge>
          <ChevronRight aria-hidden className="size-3.5 text-ink-3" />
        </div>
      </button>
    </li>
  );
}

/** 通用静态分组区块。 */
function AssignmentGroupSection({
  id,
  title,
  count,
  tone = 'neutral',
  entries,
  nowMs,
  onOpen,
}: {
  id?: string;
  title: string;
  count: number;
  tone?: 'neutral' | 'danger' | 'warning';
  entries: ClassifiedAssignmentEntry[];
  nowMs: number;
  onOpen: (item: CanvasAssignmentSummary) => void;
}) {
  if (entries.length === 0) return null;
  const headingColor =
    tone === 'danger' ? 'text-danger' : tone === 'warning' ? 'text-warning' : 'text-ink-2';
  return (
    <section id={id} className="space-y-2">
      <div className="flex items-center gap-2">
        <h3 className={cn('text-xs font-semibold tracking-wide', headingColor)}>{title}</h3>
        <Badge variant="count" count={count} label={`${title} ${count} 项`} />
      </div>
      <ul className="overflow-hidden rounded-control border border-line bg-surface">
        {entries.map((entry) => (
          <AssignmentRow key={entry.item.externalId} entry={entry} nowMs={nowMs} onOpen={onOpen} />
        ))}
      </ul>
    </section>
  );
}

/** 可折叠分组（用于已完成与已关闭，默认折叠以突出近期与过期任务）。 */
function CollapsibleAssignmentGroup({
  title,
  entries,
  open,
  onOpenChange,
  nowMs,
  onOpen,
}: {
  title: string;
  entries: ClassifiedAssignmentEntry[];
  open: boolean;
  onOpenChange: (next: boolean) => void;
  nowMs: number;
  onOpen: (item: CanvasAssignmentSummary) => void;
}) {
  if (entries.length === 0) return null;
  return (
    <Collapsible open={open} onOpenChange={onOpenChange} className="space-y-2">
      <CollapsibleTrigger asChild>
        <button
          type="button"
          className="flex w-full items-center gap-2 rounded-control px-1.5 py-1.5 text-left text-xs font-semibold text-ink-2 hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          <ChevronDown
            aria-hidden
            className={cn('size-3.5 transition-transform', !open && '-rotate-90')}
          />
          <span>{title}</span>
          <Badge variant="count" count={entries.length} label={`${title} ${entries.length} 项`} />
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent className="pt-0.5">
        <ul className="overflow-hidden rounded-control border border-line bg-surface">
          {entries.map((entry) => (
            <AssignmentRow
              key={entry.item.externalId}
              entry={entry}
              nowMs={nowMs}
              onOpen={onOpen}
            />
          ))}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  );
}

export function AssignmentsView({
  api,
  stateCourses,
  stateItems,
  viewState,
  onViewStateChange,
  onSwitchMode,
  onOpenInCourseTree,
  onAccountChange,
}: {
  api: PageContext;
  stateCourses?: CanvasCourse[];
  stateItems?: SourceItem[];
  viewState: AssignmentsViewState;
  onViewStateChange: (patch: Partial<AssignmentsViewState>) => void;
  onSwitchMode: (mode: 'courses' | 'assignments') => void;
  onOpenInCourseTree: (courseId: number, sourceId: string) => void;
  onAccountChange: () => void;
}) {
  const [selectedRef, setSelectedRef] = useState<SelectedAssignmentRef | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const overdueSectionRef = useRef<HTMLDivElement | null>(null);
  const savedScrollTopRef = useRef(0);
  const savedFocusIdRef = useRef<string | null>(null);
  const shouldRestoreRef = useRef(false);

  // 通过现有 IPC 查询全部作业页；不绕道 MCP，不另建本地任务存储
  const queryParams = useMemo<Omit<AssignmentQueryInput, 'offset' | 'limit'>>(() => {
    if (viewState.localOnly) {
      return { scope: 'all' };
    }
    if (viewState.selectedTermKey !== null) {
      return { scope: 'currentTerm', termKey: viewState.selectedTermKey };
    }
    return { scope: 'currentTerm' };
  }, [viewState.localOnly, viewState.selectedTermKey]);

  const assignmentsQuery = useQuery({
    queryKey: ['canvas', 'assignments', queryParams],
    queryFn: () => fetchAllAssignments(api, queryParams),
  });

  const syncStatusQuery = useQuery({
    queryKey: ['assignmentsSync'],
    queryFn: () => api.backend.call<AssignmentRefreshStatus>('assignmentsSyncStatus'),
  });

  const refreshMutation = useMutation({
    mutationFn: (courseIds?: number[]) =>
      api.backend.call<AssignmentRefreshStatus>(
        'assignmentsRefresh',
        courseIds?.length ? { courseIds } : undefined,
      ),
    onError: (error) => {
      showToast({ tone: 'danger', title: error instanceof Error ? error.message : '刷新失败' });
    },
  });

  const items = assignmentsQuery.data?.items ?? EMPTY_ITEMS;
  const scope = assignmentsQuery.data?.scope;
  const refreshing = syncStatusQuery.data?.stage === 'running' || refreshMutation.isPending;

  // 本地时钟自动重分组（满足 A13 / B08）：仅更新 React 观察时刻，零网络请求。
  useEffect(() => {
    const delay = computeNextTransitionDelayMs(items, nowMs);
    const timer = window.setTimeout(() => {
      setNowMs(Date.now());
    }, delay);
    return () => window.clearTimeout(timer);
  }, [items, nowMs]);

  // 窗口重新聚焦或从休眠恢复前台时立即校准当前时间
  useEffect(() => {
    const syncClock = () => setNowMs(Date.now());
    const onVisibility = () => {
      if (document.visibilityState === 'visible') syncClock();
    };
    window.addEventListener('focus', syncClock);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('focus', syncClock);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  // 详情页支持按 Escape 返回列表（若存在打开的弹窗则不劫持）
  useEffect(() => {
    if (!selectedRef) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (document.querySelector('[role="dialog"]')) return;
      event.preventDefault();
      shouldRestoreRef.current = true;
      setSelectedRef(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedRef]);

  // 从详情返回列表后恢复滚动位置与触发行的键盘焦点；原行消失时回退到首个可见行或滚动容器（P1-2 / A14）
  useEffect(() => {
    if (selectedRef || !shouldRestoreRef.current) return;
    shouldRestoreRef.current = false;
    const container = scrollContainerRef.current;
    if (container) {
      container.scrollTop = savedScrollTopRef.current;
    }
    const focusId = savedFocusIdRef.current;
    const exactBtn = focusId
      ? container?.querySelector<HTMLButtonElement>(
          `button[data-assignment-id="${escapeSelectorAttr(focusId)}"]`,
        )
      : null;
    if (exactBtn) {
      exactBtn.focus();
      return;
    }
    const firstRowBtn = container?.querySelector<HTMLButtonElement>('button[data-assignment-id]');
    if (firstRowBtn) {
      firstRowBtn.focus();
      return;
    }
    container?.focus();
  }, [selectedRef]);

  const openDetail = (item: CanvasAssignmentSummary) => {
    savedScrollTopRef.current = scrollContainerRef.current?.scrollTop ?? 0;
    savedFocusIdRef.current = item.externalId;
    setSelectedRef({
      externalId: item.externalId,
      courseId: item.courseId,
      courseName: item.course,
      sourceId: item.sourceId ?? `canvas-assignment:${item.assignmentId ?? ''}`,
      fallbackTitle: item.title,
      fallbackUrl: item.url,
    });
  };

  const backToList = () => {
    shouldRestoreRef.current = true;
    setSelectedRef(null);
  };

  // 从完整未过滤的 assignmentsQuery 结果实时派生当前详情作业摘要（绝不受搜索/折叠/近 7 天筛选影响）
  const liveAssignment = useMemo(() => {
    if (!selectedRef) return undefined;
    return items.find((item) => item.externalId === selectedRef.externalId);
  }, [selectedRef, items]);

  // 当前作业所属课程的同步覆盖信息（区分仅其他课失败与当前课自身 503 沿用缓存）
  const currentCourseCoverage = useMemo(() => {
    if (!selectedRef || !scope) return undefined;
    return scope.courses.find((c) => c.courseId === selectedRef.courseId);
  }, [selectedRef, scope]);

  const currentCourseArchived = useMemo(() => {
    if (!selectedRef || !stateCourses) return false;
    return Boolean(stateCourses.find((c) => c.id === selectedRef.courseId)?.archived);
  }, [selectedRef, stateCourses]);

  const canLocateInCourseTree = useMemo(() => {
    if (!selectedRef || !stateItems) return true;
    return stateItems.some(
      (entry) => entry.courseId === selectedRef.courseId && entry.sourceId === selectedRef.sourceId,
    );
  }, [selectedRef, stateItems]);

  const detailScopeUnresolved =
    selectedRef !== null &&
    !viewState.localOnly &&
    Boolean(scope) &&
    (scope?.status === 'ambiguous' || scope?.status === 'unconfirmed');

  // 仅当完整有效且范围已确认、无报错、非加载/刷新中、无截断、名单未过期且当前课无同步错误时，才确认移出当前范围（P1-2）
  const isConfirmedRemoved =
    selectedRef !== null &&
    (currentCourseArchived ||
      (!liveAssignment &&
        Boolean(assignmentsQuery.data) &&
        !assignmentsQuery.isPending &&
        !assignmentsQuery.isFetching &&
        !assignmentsQuery.isError &&
        !assignmentsQuery.data?.truncated &&
        !detailScopeUnresolved &&
        !scope?.rosterStale &&
        !currentCourseCoverage?.lastError));

  const detailSummaryStatus: AssignmentSummaryStatus = isConfirmedRemoved
    ? 'historical'
    : detailScopeUnresolved
      ? 'scope_unresolved'
      : assignmentsQuery.isError
        ? 'query_error'
        : assignmentsQuery.isFetching || refreshing
          ? 'refreshing'
          : currentCourseCoverage?.lastError
            ? 'course_error'
            : assignmentsQuery.data?.truncated || scope?.rosterStale
              ? 'uncertain'
              : 'fresh';

  const viewModel = useMemo(() => {
    if (!scope) return null;
    return buildAssignmentsViewModel({
      items,
      scope,
      nowMs,
      filter: {
        courseId: viewState.courseId,
        search: viewState.search,
        sevenDaysOnly: viewState.sevenDaysOnly,
      },
    });
  }, [items, scope, nowMs, viewState.courseId, viewState.search, viewState.sevenDaysOnly]);

  const coverage = useMemo(() => {
    if (!scope) return null;
    return summarizeCoverage(scope, items.length, nowMs);
  }, [scope, items.length, nowMs]);

  // 课程下拉选项：仅使用当前范围内的课程 ID，避免同名跨学期课程混为一谈（A01）
  const courseOptions = useMemo(() => {
    if (!scope) return [];
    const countMap = new Map<number, number>();
    for (const item of items) {
      countMap.set(item.courseId, (countMap.get(item.courseId) ?? 0) + 1);
    }
    const targetSet = scope.targetCourseIds.length > 0 ? new Set(scope.targetCourseIds) : null;
    const fromScope = targetSet
      ? scope.courses.filter((c) => targetSet.has(c.courseId))
      : scope.courses;
    const seen = new Set(fromScope.map((c) => c.courseId));
    const extras = items
      .filter((item) => !seen.has(item.courseId))
      .reduce<Array<{ courseId: number; courseName: string; lastError: string | null }>>(
        (acc, item) => {
          if (seen.has(item.courseId)) return acc;
          seen.add(item.courseId);
          acc.push({ courseId: item.courseId, courseName: item.course, lastError: null });
          return acc;
        },
        [],
      );
    return [...fromScope, ...extras].map((c) => ({
      courseId: c.courseId,
      name: c.courseName,
      count: countMap.get(c.courseId) ?? 0,
      hasError: Boolean(c.lastError),
    }));
  }, [scope, items]);

  const header = (
    <PanelHeader size="lg" className="gap-2">
      <SegmentedControl
        size="sm"
        aria-label="视图切换"
        value="assignments"
        onValueChange={(value) => {
          if (value === 'courses') onSwitchMode('courses');
        }}
        options={[
          { value: 'courses', label: '课程资料', icon: BookOpen },
          { value: 'assignments', label: '作业', icon: ClipboardList },
        ]}
      />
      <div className="min-w-0 flex-1" />
      <Button
        size="sm"
        variant="outline"
        disabled={refreshing}
        aria-label="刷新作业"
        title="仅刷新活动课程名单与作业（不重新拉取课件和讨论）"
        onClick={() => refreshMutation.mutate(undefined)}
      >
        <RefreshCw className={cn(refreshing && 'animate-spin')} />
        <span className="hidden sm:inline">{refreshing ? '刷新中…' : '刷新作业'}</span>
      </Button>
      <Account
        api={api}
        onChange={() => {
          setSelectedRef(null);
          onAccountChange();
        }}
      />
    </PanelHeader>
  );

  // 详情视图：复用 Source.tsx（P1-2 明确区分正在核对、查询失败、当前课 503、范围待确认与确认移出）
  if (selectedRef) {
    const activeAssignment = liveAssignment;
    const detailCandidates = scope?.candidateTerms ?? [];
    const jumpDisabled = isConfirmedRemoved && !canLocateInCourseTree;
    return (
      <div className="flex h-full min-h-0 min-w-0 flex-col bg-surface text-sm">
        {header}
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto max-w-5xl px-4 py-4 sm:px-7 lg:px-10">
            <div className="flex flex-wrap items-center gap-2 border-b border-line pb-3">
              <Button variant="ghost" size="sm" onClick={backToList}>
                <ArrowLeft />
                返回作业列表
              </Button>
              <span className="min-w-0 flex-1 truncate text-xs text-ink-3">
                {activeAssignment?.course ?? selectedRef.courseName}
              </span>
              <Button
                variant="outline"
                size="sm"
                disabled={jumpDisabled}
                title={
                  jumpDisabled ? '当前课程目录已不存在该作业，无法定位跳转' : '在课程目录中查看'
                }
                onClick={() => onOpenInCourseTree(selectedRef.courseId, selectedRef.sourceId)}
              >
                <FolderOpen />
                在课程目录中查看
              </Button>
            </div>
            {detailSummaryStatus === 'scope_unresolved' && (
              <Alert tone="warning" className="mt-4" title="学期范围待确认，暂无法核对该作业状态">
                <div className="space-y-2">
                  <p>
                    当前活动课程存在多个候选学期或范围尚未确认，系统不会将本作业误判为已移出。请选择单个学期以继续核对。
                  </p>
                  {detailCandidates.length > 0 && (
                    <div className="flex flex-wrap gap-2">
                      {detailCandidates.map((term) => (
                        <Button
                          key={term.key}
                          size="sm"
                          variant="outline"
                          onClick={() =>
                            onViewStateChange({ selectedTermKey: term.key, courseId: null })
                          }
                        >
                          选择「{term.name}」（{term.courseIds.length} 门）
                        </Button>
                      ))}
                    </div>
                  )}
                </div>
              </Alert>
            )}
            {detailSummaryStatus === 'query_error' && (
              <Alert
                tone="danger"
                className="mt-4"
                title="摘要读取失败，当前提交状态待核对"
                action={
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => void assignmentsQuery.refetch()}
                  >
                    重试读取状态
                  </Button>
                }
              >
                {assignmentsQuery.error instanceof Error
                  ? assignmentsQuery.error.message
                  : '未能读取最新作业摘要'}
                。下方若显示状态，均为此前缓存。
              </Alert>
            )}
            {detailSummaryStatus === 'course_error' && currentCourseCoverage?.lastError && (
              <Alert
                tone="warning"
                className="mt-4"
                title="当前课程同步失败，提交状态沿用缓存"
                action={
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={refreshing}
                    onClick={() => refreshMutation.mutate([selectedRef.courseId])}
                  >
                    重试本课程
                  </Button>
                }
              >
                {currentCourseCoverage.lastError}。请核对最新提交状态后再操作。
              </Alert>
            )}
            {detailSummaryStatus === 'uncertain' && (
              <Alert tone="warning" className="mt-4" title="当前列表覆盖不完整，状态待核对">
                {assignmentsQuery.data?.truncated
                  ? '作业数量超过单次视图上限，无法确认完整范围。'
                  : scope?.rosterError || '活动课程名单可能已过期，请刷新核对。'}
              </Alert>
            )}
            {isConfirmedRemoved && (
              <Alert tone="warning" className="mt-4" title="该作业已移出当前作业范围">
                该条目可能已从课程移除、被归档或属于其他学期。以下内容仅作为历史来源记录，不代表当前待办或提交状态。
              </Alert>
            )}
            <Source
              key={selectedRef.sourceId}
              api={api}
              sourceId={selectedRef.sourceId}
              assignment={isConfirmedRemoved ? undefined : activeAssignment}
              historical={
                isConfirmedRemoved
                  ? { title: selectedRef.fallbackTitle, url: selectedRef.fallbackUrl }
                  : undefined
              }
              summaryStatus={detailSummaryStatus}
              nowMs={nowMs}
            />
          </div>
        </div>
      </div>
    );
  }

  const termSelectValue = viewState.selectedTermKey ?? 'auto';
  const selectableTerms = scope?.candidateTerms ?? [];
  const hasAnyFilter = viewState.courseId !== null || viewState.search.trim().length > 0;
  const scopeUnresolved =
    !viewState.localOnly &&
    scope &&
    (scope.status === 'ambiguous' || scope.status === 'unconfirmed');

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col bg-surface text-sm">
      {header}
      <div
        ref={scrollContainerRef}
        tabIndex={-1}
        className="min-h-0 flex-1 overflow-y-auto outline-none"
      >
        <div className="mx-auto grid max-w-5xl gap-4 px-4 py-4 sm:px-7 lg:px-10">
          {/* 后台刷新进度与报错提示 */}
          {syncStatusQuery.data?.stage === 'running' && (
            <Alert tone="info" role="status">
              {syncStatusQuery.data.course
                ? `正在刷新作业 ${syncStatusQuery.data.done + 1}/${syncStatusQuery.data.total} · ${syncStatusQuery.data.course}`
                : '正在获取活动课程名单…'}
            </Alert>
          )}
          {syncStatusQuery.data?.stage === 'error' && !refreshing && (
            <Alert
              tone="danger"
              title="作业刷新失败"
              action={
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => refreshMutation.mutate(undefined)}
                >
                  重试
                </Button>
              }
            >
              {syncStatusQuery.data.message}
            </Alert>
          )}

          {/* 范围、课程、近 7 天筛选栏（窄屏自动换行） */}
          <div className="flex flex-wrap items-center gap-2">
            {selectableTerms.length > 0 && !viewState.localOnly && (
              <Select
                value={termSelectValue}
                onValueChange={(value) => {
                  onViewStateChange({
                    selectedTermKey: value === 'auto' ? null : value,
                    courseId: null,
                  });
                }}
              >
                <SelectTrigger size="sm" className="w-auto min-w-[9.5rem]" aria-label="选择学期">
                  <SelectValue placeholder="自动识别当前学期" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="auto">自动（当前学期）</SelectItem>
                  {selectableTerms.map((term) => (
                    <SelectItem key={term.key} value={term.key}>
                      {term.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}

            <Select
              value={viewState.courseId !== null ? String(viewState.courseId) : 'all'}
              onValueChange={(value) => {
                onViewStateChange({ courseId: value === 'all' ? null : Number(value) });
              }}
            >
              <SelectTrigger
                size="sm"
                className="w-auto min-w-[9.5rem] max-w-full"
                aria-label="筛选课程"
              >
                <SelectValue placeholder="全部课程" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">全部课程（{courseOptions.length}）</SelectItem>
                {courseOptions.map((course) => (
                  <SelectItem key={course.courseId} value={String(course.courseId)}>
                    {course.name}（{course.count}）{course.hasError ? ' · 异常' : ''}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            <SegmentedControl
              size="sm"
              aria-label="时间范围"
              value={viewState.sevenDaysOnly ? '7d' : 'all'}
              onValueChange={(value) => onViewStateChange({ sevenDaysOnly: value === '7d' })}
              options={[
                { value: 'all', label: '全部时间' },
                { value: '7d', label: '近 7 天' },
              ]}
            />

            <SearchInput
              className="min-w-[12rem] flex-1"
              aria-label="查找作业"
              placeholder="查找作业标题或课程名"
              value={viewState.search}
              onChange={(event) => onViewStateChange({ search: event.target.value })}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-ink-3">
            <span>
              {viewState.localOnly
                ? '当前范围：仅本地缓存记录（未按学期确认）'
                : scope?.selectedTermName
                  ? `当前学期：${scope.selectedTermName}`
                  : '当前学期：待确认'}
            </span>
            <span>时间基准：北京时间（UTC+8）</span>
          </div>

          {/* 仅本地记录模式的持续警示条 */}
          {viewState.localOnly && (
            <Alert
              tone="warning"
              title="正在查看仅本地记录"
              action={
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => onViewStateChange({ localOnly: false, courseId: null })}
                >
                  返回本学期视图
                </Button>
              }
            >
              该列表包含本机尚未按当前学期活动名单核验的缓存记录，不能视为本学期完整结果。
            </Alert>
          )}

          {/* 加载与查询错误态 */}
          {assignmentsQuery.isPending && !scope && (
            <p className="py-12 text-center text-sm text-ink-3">正在读取作业缓存…</p>
          )}
          {assignmentsQuery.error && (
            <Alert
              tone="danger"
              title="读取作业缓存失败"
              action={
                <Button size="sm" variant="outline" onClick={() => void assignmentsQuery.refetch()}>
                  重试
                </Button>
              }
            >
              {assignmentsQuery.error instanceof Error
                ? assignmentsQuery.error.message
                : '请稍后重试'}
            </Alert>
          )}

          {/* 覆盖结果与失败课程/未核对课程定向补拉入口（P1-3 / P2-3） */}
          {coverage && !viewState.localOnly && coverage.kind !== 'ok' && (
            <Alert
              tone={coverage.tone}
              title={coverage.title}
              icon={
                coverage.tone === 'warning' || coverage.tone === 'danger' ? (
                  <TriangleAlert className="size-4" />
                ) : undefined
              }
              action={
                <div className="flex flex-wrap gap-2">
                  {coverage.failedCourseIds.length > 0 && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={refreshing}
                      onClick={() => refreshMutation.mutate(coverage.failedCourseIds)}
                    >
                      重试失败课程
                    </Button>
                  )}
                  {coverage.uncheckedCourseIds.length > 0 && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={refreshing}
                      onClick={() => refreshMutation.mutate(coverage.uncheckedCourseIds)}
                    >
                      补拉未核对课程
                    </Button>
                  )}
                  {(coverage.kind === 'roster_failed_empty' || coverage.kind === 'unconfirmed') && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={refreshing}
                      onClick={() => refreshMutation.mutate(undefined)}
                    >
                      立即刷新作业
                    </Button>
                  )}
                  {(coverage.kind === 'unconfirmed' ||
                    (coverage.kind === 'ambiguous' && selectableTerms.length === 0)) && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => onViewStateChange({ localOnly: true, courseId: null })}
                    >
                      查看仅本地记录
                    </Button>
                  )}
                </div>
              }
            >
              <div className="space-y-2">
                <p>{coverage.description}</p>
                {coverage.kind === 'ambiguous' && coverage.failedCourses.length > 0 && (
                  <p className="text-xs text-warning">
                    另有 {coverage.failedCourses.length} 门课程作业同步失败：
                    {coverage.failedCourses.map((c) => c.courseName).join('、')}
                  </p>
                )}
                {coverage.kind === 'ambiguous' && selectableTerms.length > 0 && (
                  <div className="flex flex-wrap gap-2">
                    {selectableTerms.map((term) => (
                      <Button
                        key={term.key}
                        size="sm"
                        variant="outline"
                        onClick={() =>
                          onViewStateChange({ selectedTermKey: term.key, courseId: null })
                        }
                      >
                        选择「{term.name}」（{term.courseIds.length} 门）
                      </Button>
                    ))}
                  </div>
                )}
              </div>
            </Alert>
          )}

          {/* 独立保留的名单过期/失败提示（P1-3 修复：绝不被 empty_roster / ambiguous / partial_failed 等主告警遮蔽） */}
          {coverage?.rosterStaleWarning &&
            coverage.kind !== 'roster_failed_empty' &&
            coverage.kind !== 'roster_stale' && (
              <Alert
                tone="warning"
                title="活动课程名单可能已过期"
                action={
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={refreshing}
                    onClick={() => refreshMutation.mutate(undefined)}
                  >
                    重新获取名单
                  </Button>
                }
              >
                {coverage.rosterStaleWarning}
              </Alert>
            )}

          {/* 缺少学期元数据课程提示（A19） */}
          {scope && scope.unverifiedTermCourseIds.length > 0 && (
            <Alert tone="warning" title="存在缺少学期信息的活动课程">
              有 {scope.unverifiedTermCourseIds.length}{' '}
              门活动课程未提供学期元数据，未自动纳入当前学期统计，请核对课程设置。
            </Alert>
          )}

          {/* 正常状态下的精简覆盖一行 */}
          {coverage && coverage.kind === 'ok' && !viewState.localOnly && (
            <p className="text-xs text-ink-3">
              {coverage.title} · {coverage.description}
            </p>
          )}

          {/* 范围被截断上限保护提示 */}
          {assignmentsQuery.data?.truncated && (
            <Alert tone="warning" title="作业数量较多，仅显示前 5000 条记录">
              请使用课程筛选缩小查看范围。
            </Alert>
          )}

          {/* 主内容：仅在范围已确认或用户显式进入「仅本地记录」时展示分组 */}
          {viewModel && !scopeUnresolved && (
            <>
              {/* 已过截止醒目入口条 */}
              {viewModel.groups.overdue.length > 0 && (
                <Alert
                  tone="danger"
                  title={`有 ${viewModel.groups.overdue.length} 项作业已过截止时间`}
                  action={
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        overdueSectionRef.current?.scrollIntoView({
                          behavior: 'smooth',
                          block: 'start',
                        })
                      }
                    >
                      查看已过截止
                    </Button>
                  }
                >
                  已提交、状态待确认、日期异常及已关闭项目不计入此数。
                </Alert>
              )}

              {/* 开启近 7 天筛选时明确告知收起的条目数，杜绝静默截断 */}
              {viewState.sevenDaysOnly && viewModel.omittedOutsideSevenDaysCount > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-line bg-inset px-3 py-2 text-xs text-ink-2">
                  <span>
                    已收起 {viewModel.omittedOutsideSevenDaysCount} 项不在未来 7
                    天内的未完成或待核对作业（含 7 天后、无截止、未开放、已关闭等）。
                  </span>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => onViewStateChange({ sevenDaysOnly: false })}
                  >
                    显示全部时间
                  </Button>
                </div>
              )}

              {/* 筛选为空 vs 无数据（明确区分失败态） */}
              {viewModel.filteredTotal === 0 ? (
                coverage?.kind === 'roster_failed_empty' ||
                coverage?.kind === 'all_failed' ? null : (
                  <EmptyState
                    className="py-12"
                    icon={ClipboardList}
                    title={hasAnyFilter ? '没有匹配的作业' : '暂无可显示的作业'}
                    description={
                      hasAnyFilter
                        ? '请调整课程或关键词筛选后再试。'
                        : coverage?.kind === 'confirmed_empty'
                          ? '本学期各活动课程均返回空作业列表。'
                          : '点击右上角刷新作业获取最新数据。'
                    }
                    action={
                      hasAnyFilter ? (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => onViewStateChange({ courseId: null, search: '' })}
                        >
                          清除筛选
                        </Button>
                      ) : undefined
                    }
                  />
                )
              ) : (
                <div className="grid gap-6 pb-6">
                  {/* 近期分组按上海自然日细分：今天 / 明天 / 未来 7 天 */}
                  <AssignmentGroupSection
                    title="今天截止"
                    count={viewModel.upcomingToday.length}
                    entries={viewModel.upcomingToday}
                    nowMs={nowMs}
                    onOpen={openDetail}
                  />
                  <AssignmentGroupSection
                    title="明天截止"
                    count={viewModel.upcomingTomorrow.length}
                    entries={viewModel.upcomingTomorrow}
                    nowMs={nowMs}
                    onOpen={openDetail}
                  />
                  <AssignmentGroupSection
                    title="未来 7 天"
                    count={viewModel.upcomingWithin7Days.length}
                    entries={viewModel.upcomingWithin7Days}
                    nowMs={nowMs}
                    onOpen={openDetail}
                  />

                  {/* 已过截止独立分组（最近过期在前） */}
                  <div ref={overdueSectionRef}>
                    <AssignmentGroupSection
                      id="assignments-overdue"
                      title="已过截止"
                      tone="danger"
                      count={viewModel.groups.overdue.length}
                      entries={viewModel.groups.overdue}
                      nowMs={nowMs}
                      onOpen={openDetail}
                    />
                  </div>

                  {/* 关闭「近 7 天」时展示其余非近期未完成与核对组 */}
                  {!viewState.sevenDaysOnly && (
                    <>
                      <AssignmentGroupSection
                        title="7 天之后"
                        count={viewModel.groups.later.length}
                        entries={viewModel.groups.later}
                        nowMs={nowMs}
                        onOpen={openDetail}
                      />
                      <AssignmentGroupSection
                        title="尚未开放"
                        count={viewModel.groups.not_yet_open.length}
                        entries={viewModel.groups.not_yet_open}
                        nowMs={nowMs}
                        onOpen={openDetail}
                      />
                      <AssignmentGroupSection
                        title="暂不可用"
                        tone="warning"
                        count={viewModel.groups.unavailable.length}
                        entries={viewModel.groups.unavailable}
                        nowMs={nowMs}
                        onOpen={openDetail}
                      />
                      <AssignmentGroupSection
                        title="待确认"
                        tone="warning"
                        count={viewModel.groups.needs_check.length}
                        entries={viewModel.groups.needs_check}
                        nowMs={nowMs}
                        onOpen={openDetail}
                      />
                      <AssignmentGroupSection
                        title="日期异常"
                        tone="warning"
                        count={viewModel.groups.invalid_date.length}
                        entries={viewModel.groups.invalid_date}
                        nowMs={nowMs}
                        onOpen={openDetail}
                      />
                      <AssignmentGroupSection
                        title="无截止日期"
                        count={viewModel.groups.no_due.length}
                        entries={viewModel.groups.no_due}
                        nowMs={nowMs}
                        onOpen={openDetail}
                      />
                      <CollapsibleAssignmentGroup
                        title="已关闭"
                        entries={viewModel.groups.closed}
                        open={viewState.closedOpen}
                        onOpenChange={(next) => onViewStateChange({ closedOpen: next })}
                        nowMs={nowMs}
                        onOpen={openDetail}
                      />
                    </>
                  )}

                  {/* 已完成分组默认折叠 */}
                  <CollapsibleAssignmentGroup
                    title="已完成"
                    entries={viewModel.groups.done}
                    open={viewState.doneOpen}
                    onOpenChange={(next) => onViewStateChange({ doneOpen: next })}
                    nowMs={nowMs}
                    onOpen={openDetail}
                  />
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
