import { useState } from 'react';
import type { PageContext } from '@dela-agent/sdk/client';
import { Button } from '@kynthos/ui/Button';
import { EmptyState } from '@kynthos/ui/EmptyState';
import { useViewportWidth } from '../../../../shared/viewport';
import { Breadcrumbs, BreadcrumbItem } from '@kynthos/ui/Breadcrumbs';
import { Item } from '@kynthos/ui/Item';
import { SearchInput } from '@kynthos/ui/SearchInput';
import { SegmentedControl } from '@kynthos/ui/SegmentedControl';
import { twMerge as cn } from 'tailwind-merge';
import { PanelHeader } from '@kynthos/ui/PanelHeader';
import { showToast } from '../../../../shared/feedback';
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  BookOpen,
  ChevronDown,
  ChevronRight,
  ClipboardList,
  File,
  FileText,
  Folder,
  Layers,
  Link2,
  MessageSquare,
  PanelLeft,
  RefreshCw,
  TriangleAlert,
} from 'lucide-react';
import { z } from 'zod';
import {
  groupCanvasCoursesByTerm,
  type CanvasCourse,
  type CanvasState,
  type PageParams,
  type SourceItem,
  type SyncStatus,
} from '../contract';
import { Account, Connect } from './account';
import {
  AssignmentsView,
  INITIAL_ASSIGNMENTS_VIEW_STATE,
  type AssignmentsViewState,
} from './AssignmentsView';
import { evaluateCourseAssignmentStatus, fetchAllAssignments } from './assignments-model';
import { ExportDialog } from './ExportDialog';
import { formatTime, Source } from './Source';

const target = z.object({
  courseId: z.int().positive().optional(),
  sourceId: z.string().min(1).max(512).optional(),
});
const icons = {
  folder: Folder,
  module: Layers,
  file: File,
  assignment: ClipboardList,
  page: FileText,
  discussion: MessageSquare,
  link: Link2,
};
const labels = {
  folder: '文件夹',
  module: '模块',
  file: '文件',
  assignment: '作业',
  page: '页面',
  discussion: '讨论',
  link: '链接',
};

export function CanvasView({ api }: { api: PageContext }) {
  const state = useQuery({
    queryKey: ['canvas'],
    queryFn: () => api.backend.call<CanvasState>('state'),
  });
  if (!state.data)
    return (
      <div className="grid h-full place-content-center justify-items-center gap-2 text-sm text-ink-3">
        {state.error ? (
          <>
            <p role="alert" className="text-danger">
              {state.error.message}
            </p>
            <Button variant="outline" onClick={() => void state.refetch()}>
              重试
            </Button>
          </>
        ) : (
          '正在读取课程…'
        )}
      </div>
    );
  if (!state.data.connected) return <Connect api={api} />;
  return <Workspace api={api} state={state.data} />;
}

function Workspace({ api, state }: { api: PageContext; state: CanvasState }) {
  // 默认保持「课程资料」视图；传入 courseId 或 sourceId 深链接时同样停留在原课程资料路径（B11）。
  const [mode, setMode] = useState<'courses' | 'assignments'>('courses');
  const [assignmentsViewState, setAssignmentsViewState] = useState<AssignmentsViewState>(
    INITIAL_ASSIGNMENTS_VIEW_STATE,
  );
  const [selection, setSelection] = useState<PageParams & { itemId?: string }>(
    () => target.safeParse(api.params).data ?? {},
  );
  const [courseSearch, setCourseSearch] = useState('');
  const [search, setSearch] = useState('');
  const [archived, setArchived] = useState(() =>
    Boolean(state.courses.find((c) => c.id === selection.courseId)?.archived),
  );
  const [collapsed, setCollapsed] = useState(false);
  const [detail, setDetail] = useState(Boolean(selection.courseId || selection.sourceId));
  const narrow = useViewportWidth() < 720;
  const resetForAccountChange = () => {
    setMode('courses');
    setAssignmentsViewState(INITIAL_ASSIGNMENTS_VIEW_STATE);
    setSelection({});
    setDetail(false);
    setArchived(false);
    setSearch('');
    setCourseSearch('');
  };
  const updateAssignmentsViewState = (patch: Partial<AssignmentsViewState>) => {
    setAssignmentsViewState((prev) => ({ ...prev, ...patch }));
  };
  const openInCourseTree = (courseId: number, targetSourceId: string) => {
    const matchedCourse = state.courses.find((c) => c.id === courseId);
    const matchedItem = state.items.find(
      (i) => i.courseId === courseId && i.sourceId === targetSourceId,
    );
    setArchived(Boolean(matchedCourse?.archived));
    setSelection({ courseId, itemId: matchedItem?.id, sourceId: targetSourceId });
    setSearch('');
    setDetail(true);
    setMode('courses');
  };
  const sync = useQuery({
    queryKey: ['sync'],
    queryFn: () => api.backend.call<SyncStatus>('initialize'),
  });
  const action = useMutation({
    mutationFn: ({ method, input }: { method: string; input?: unknown }) =>
      api.backend.call(method, input),
    onError: (error) => showToast({ tone: 'danger', title: error.message }),
  });
  const grouped = groupCanvasCoursesByTerm(state.courses);
  const currentId =
    selection.courseId ??
    (selection.sourceId
      ? state.items.find((item) => item.sourceId === selection.sourceId)?.courseId
      : undefined);
  const course =
    state.courses.find((c) => c.id === currentId) ??
    grouped.flatMap((g) => g.courses).find((c) => Boolean(c.archived) === archived);
  const current = state.items.filter((i) => i.courseId === course?.id);
  const selected = selection.itemId
    ? current.find((i) => i.id === selection.itemId)
    : selection.sourceId
      ? current.find((i) => i.sourceId === selection.sourceId)
      : undefined;
  const sourceId = selected?.sourceId ?? selection.sourceId;

  // 仅在课程目录/深链接访问未归档课程的作业来源、且缺失 `${courseId}:assignments` 主节点时才按课核对；
  // 正常作业节点存在时保持 enabled=false，绝不增加额外 IPC 请求（兼容 B11 深链接回归）。
  const isAssignmentSource = Boolean(sourceId?.startsWith('canvas-assignment:'));
  const hasPrimaryAssignmentNode =
    isAssignmentSource &&
    course !== undefined &&
    state.items.some(
      (i) =>
        i.courseId === course.id &&
        i.parentId === `${course.id}:assignments` &&
        i.sourceId === sourceId,
    );
  const needsCourseAssignmentCheck =
    mode === 'courses' &&
    isAssignmentSource &&
    course !== undefined &&
    !course.archived &&
    !hasPrimaryAssignmentNode;

  const courseAssignmentCheck = useQuery({
    queryKey: ['canvas', 'assignments', 'course-check', course?.id ?? null],
    queryFn: () => fetchAllAssignments(api, { courseId: course!.id }),
    enabled: needsCourseAssignmentCheck,
  });

  if (mode === 'assignments') {
    return (
      <AssignmentsView
        api={api}
        stateCourses={state.courses}
        stateItems={state.items}
        viewState={assignmentsViewState}
        onViewStateChange={updateAssignmentsViewState}
        onSwitchMode={setMode}
        onOpenInCourseTree={openInCourseTree}
        onAccountChange={resetForAccountChange}
      />
    );
  }
  const assignmentQualification =
    isAssignmentSource && sourceId && course
      ? evaluateCourseAssignmentStatus({
          courseId: course.id,
          sourceId,
          courseArchived: Boolean(course.archived),
          stateItems: state.items,
          courseCheck: courseAssignmentCheck.data,
          courseCheckError: courseAssignmentCheck.isError,
        })
      : isAssignmentSource && sourceId && !selected
        ? 'historical'
        : 'active';
  const busy = sync.data?.stage === 'running';
  const choose = (next: CanvasCourse, item?: SourceItem) => {
    setSearch('');
    setDetail(true);
    setSelection({ courseId: next.id, itemId: item?.id, sourceId: item?.sourceId ?? undefined });
    if (!next.syncedAt && !next.archived && !busy)
      action.mutate({ method: 'syncCourse', input: next.id });
  };
  const query = courseSearch.trim().toLowerCase();
  const visible = groupCanvasCoursesByTerm(
    state.courses.filter(
      (c) =>
        Boolean(c.archived) === archived &&
        [c.name, c.code, c.term].join(' ').toLowerCase().includes(query),
    ),
  );
  const toggleArchive = () => {
    setSelection({});
    setArchived(!archived);
    setCourseSearch('');
    setSearch('');
  };
  const showCourses = narrow ? !detail : !collapsed;
  const showMain = !narrow || detail;
  return (
    <div className="flex h-full min-h-0 min-w-0 bg-surface text-sm">
      {showCourses && (
        <aside
          aria-label="课程列表"
          className={cn(
            'flex min-h-0 flex-col border-r border-line bg-inset',
            narrow ? 'w-full' : 'w-[clamp(15rem,26vw,19rem)] shrink-0',
          )}
        >
          <PanelHeader size="lg">
            <h1 className="min-w-0 flex-1 truncate font-semibold">Canvas</h1>
            <Button
              title="同步课程清单和最新学期"
              aria-label="同步课程清单和最新学期"
              size="icon-sm"
              variant="ghost"
              disabled={busy || action.isPending}
              onClick={() => action.mutate({ method: 'refresh' })}
            >
              <RefreshCw className={cn(busy && 'animate-spin')} />
            </Button>
            <Account api={api} onChange={resetForAccountChange} />
          </PanelHeader>
          <div className="px-3 pt-3">
            <SegmentedControl
              className="w-full"
              size="sm"
              aria-label="视图切换"
              value="courses"
              onValueChange={(value) => {
                if (value === 'assignments') setMode('assignments');
              }}
              options={[
                { value: 'courses', label: '课程资料', icon: BookOpen },
                { value: 'assignments', label: '作业', icon: ClipboardList },
              ]}
            />
          </div>
          <SearchInput
            className="m-3"
            aria-label="查找课程"
            placeholder="课程名称、课程号或学期"
            value={courseSearch}
            onChange={(event) => setCourseSearch(event.target.value)}
          />
          {sync.data?.stage === 'running' && (
            <p className="truncate px-4 pb-2 text-xs text-ink-3" role="status">
              {sync.data.course
                ? `同步 ${sync.data.done + 1}/${sync.data.total} · ${sync.data.course}`
                : '正在同步课程…'}
            </p>
          )}
          {sync.data?.stage === 'error' && (
            <p role="alert" className="px-4 pb-2 text-xs text-danger">
              {sync.data.message}
            </p>
          )}
          <nav className="min-h-0 flex-1 overflow-y-auto px-2 pb-4">
            {visible.map(({ term, courses }, index) => (
              <details
                key={term}
                open={!!query || index === 0 || term === course?.term}
                className="group mb-2"
              >
                <summary className="flex cursor-pointer list-none items-center gap-1 rounded px-1.5 py-2 text-xs font-medium text-ink-3 hover:text-ink">
                  <ChevronDown aria-hidden className="size-3 -rotate-90 group-open:rotate-0" />
                  <span className="flex-1 truncate">{term}</span>
                  <span className="pe-2">{courses.length}</span>
                </summary>
                {courses.map((c) => (
                  <Item
                    key={c.id}
                    title={c.name}
                    isSelected={c.id === course?.id}
                    onClick={() => choose(c)}
                    label={
                      <span className="flex items-center gap-2">
                        <BookOpen aria-hidden className="size-4 shrink-0" />
                        <span className="truncate">{c.name}</span>
                        {!!c.error && !c.archived && (
                          <TriangleAlert
                            className="size-3.5 shrink-0 text-warning"
                            aria-label="同步异常"
                          />
                        )}
                      </span>
                    }
                  />
                ))}
              </details>
            ))}
            {!visible.length && (
              <p className="p-3 text-center text-sm text-ink-3">
                {query ? '没有匹配的课程' : archived ? '还没有归档课程' : '暂无课程'}
              </p>
            )}
          </nav>
          <footer className="flex items-center justify-between gap-1 border-t border-line p-2">
            <Button size="sm" variant="ghost" onClick={toggleArchive}>
              {archived ? (
                <>
                  <ArrowLeft />
                  返回课程
                </>
              ) : (
                <>
                  <Archive />
                  已归档
                </>
              )}
            </Button>
            <ExportDialog api={api} state={state} current={course?.id} />
          </footer>
        </aside>
      )}
      {showMain && (
        <main className="flex min-w-0 flex-1 flex-col">
          <PanelHeader size="lg">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={narrow ? '返回课程' : '切换课程列表'}
              title={narrow ? '返回课程' : '切换课程列表'}
              onClick={() => (narrow ? setDetail(false) : setCollapsed(!collapsed))}
            >
              {narrow ? <ArrowLeft /> : <PanelLeft />}
            </Button>
            <h2 title={course?.name} className="min-w-0 flex-1 truncate font-semibold">
              {course?.name || '课程资料'}
            </h2>
            {!narrow && collapsed && (
              <Button variant="outline" size="sm" onClick={() => setMode('assignments')}>
                <ClipboardList />
                作业
              </Button>
            )}
            {course && (
              <>
                <Button
                  aria-label="同步本课程"
                  title="同步本课程"
                  variant="ghost"
                  size="icon-sm"
                  disabled={action.isPending || busy}
                  onClick={() => action.mutate({ method: 'syncCourse', input: course.id })}
                >
                  <RefreshCw className={cn(action.isPending && 'animate-spin')} />
                </Button>
                <Button
                  aria-label={course.archived ? '取消归档' : '归档课程'}
                  title={course.archived ? '取消归档' : '归档课程'}
                  variant="ghost"
                  size="icon-sm"
                  disabled={action.isPending}
                  onClick={() =>
                    action.mutate({
                      method: 'archive',
                      input: { id: course.id, archived: !course.archived },
                    })
                  }
                >
                  {course.archived ? <ArchiveRestore /> : <Archive />}
                </Button>
              </>
            )}
          </PanelHeader>
          {!course && !sourceId ? (
            <EmptyState
              className="my-auto"
              icon={BookOpen}
              title="暂无课程"
              description="同步课程清单后，在这里浏览课件与作业。"
            />
          ) : (
            <div
              key={`${course?.id}:${selected?.id ?? sourceId ?? ''}`}
              className="min-h-0 flex-1 overflow-y-auto"
            >
              <div className="mx-auto max-w-5xl px-4 py-4 sm:px-7 lg:px-10">
                {course && (
                  <>
                    <div className="flex flex-wrap items-center gap-2 text-xs text-ink-3">
                      <span>{course.term}</span>
                      {course.code && course.code !== course.name && <span>{course.code}</span>}
                      {course.syncedAt && <span>同步于 {formatTime(course.syncedAt)}</span>}
                      {course.archived && <span>已归档，暂停自动同步</span>}
                    </div>
                    {course.error && !course.archived && (
                      <details className="mt-3 rounded border border-line px-3 py-2 text-xs text-warning">
                        <summary className="cursor-pointer">
                          部分目录同步失败，已保留上次的内容
                        </summary>
                        <p className="mt-1 whitespace-pre-line">{course.error}</p>
                      </details>
                    )}
                    <Trail
                      items={current}
                      selected={selected}
                      choose={(item) => choose(course, item)}
                    />
                  </>
                )}
                {sourceId && (
                  <>
                    {assignmentQualification === 'historical' && (
                      <div className="mb-3 rounded border border-line bg-inset px-3 py-2 text-xs text-warning">
                        历史作业资料：该条目已移出当前课程作业列表或所属课程已归档，仅保留来源内容供查阅。
                      </div>
                    )}
                    {assignmentQualification === 'unconfirmed' && (
                      <div className="mb-3 rounded border border-line bg-inset px-3 py-2 text-xs text-ink-2">
                        尚未完成该课程作业核对，暂无法确认本作业是否仍在当前作业列表中。
                      </div>
                    )}
                    <Source
                      key={sourceId}
                      api={api}
                      sourceId={sourceId}
                      item={selected}
                      summaryStatus={
                        assignmentQualification === 'historical' ? 'historical' : undefined
                      }
                    />
                  </>
                )}
                {course &&
                  (!sourceId || current.some((item) => item.parentId === selected?.id)) && (
                    <Contents
                      items={current}
                      selected={selected}
                      search={search}
                      setSearch={setSearch}
                      choose={(item) => choose(course, item)}
                      busy={action.isPending || busy}
                      synced={!!course.syncedAt}
                      sync={() => action.mutate({ method: 'syncCourse', input: course.id })}
                    />
                  )}
              </div>
            </div>
          )}
        </main>
      )}
    </div>
  );
}

function Trail({
  items,
  selected,
  choose,
}: {
  items: SourceItem[];
  selected?: SourceItem;
  choose: (item?: SourceItem) => void;
}) {
  const byId = new Map(items.map((item) => [item.id, item]));
  const seen = new Set<string>();
  const path: SourceItem[] = [];
  for (
    let entry = selected;
    entry && !seen.has(entry.id);
    entry = entry.parentId ? byId.get(entry.parentId) : undefined
  ) {
    seen.add(entry.id);
    path.unshift(entry);
  }
  return (
    <Breadcrumbs
      label="当前目录"
      className="mt-4 min-h-8"
      separator={<ChevronRight className="size-3" />}
    >
      <BreadcrumbItem onClick={() => choose()}>课程资料</BreadcrumbItem>
      {path.map((item) => (
        <BreadcrumbItem key={item.id} className="max-w-full" onClick={() => choose(item)}>
          <span title={item.name}>{item.name}</span>
        </BreadcrumbItem>
      ))}
    </Breadcrumbs>
  );
}

function Contents({
  items,
  selected,
  search,
  setSearch,
  choose,
  busy,
  synced,
  sync,
}: {
  items: SourceItem[];
  selected?: SourceItem;
  search: string;
  setSearch: (text: string) => void;
  choose: (item: SourceItem) => void;
  busy: boolean;
  synced: boolean;
  sync: () => void;
}) {
  const counts = new Map<string | null, number>();
  for (const item of items) counts.set(item.parentId, (counts.get(item.parentId) ?? 0) + 1);
  const query = search.trim().toLowerCase();
  const shown = query
    ? [
        ...new Map(
          items
            .filter((item) => item.sourceId && item.name.toLowerCase().includes(query))
            .map((item) => [item.sourceId, item]),
        ).values(),
      ]
    : items.filter((item) => item.parentId === (selected?.id ?? null));
  if (!synced && !items.length)
    return (
      <EmptyState
        className="py-16"
        icon={Folder}
        title={busy ? '正在同步课程…' : '这门课还未同步'}
        action={
          !busy && (
            <Button variant="outline" size="sm" onClick={sync}>
              同步目录
            </Button>
          )
        }
      />
    );
  return (
    <div className="mt-3">
      {!selected?.sourceId && (
        <SearchInput
          aria-label="在本课程中查找"
          placeholder="查找本课程的课件、作业或公告"
          className="mb-4 max-w-sm"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
      )}
      <ul className="divide-y divide-line border-y border-line">
        {shown.map((item) => {
          const Icon = icons[item.kind];
          const folder = !item.sourceId;
          const metadata = folder
            ? `${counts.get(item.id) ?? 0} 项`
            : [item.statusLabel, item.dueAt && `截止 ${formatTime(item.dueAt)}`]
                .filter(Boolean)
                .join(' · ') || labels[item.kind];
          return (
            <Item
              as="li"
              key={item.id}
              density="spacious"
              onClick={() => choose(item)}
              label={
                <span className="flex items-center gap-3">
                  <Icon
                    aria-hidden
                    className={cn('size-4 shrink-0', folder ? 'text-accent-ink' : 'text-ink-3')}
                  />
                  <span className="flex min-w-0 flex-1 flex-col gap-1 sm:flex-row sm:items-center sm:gap-4">
                    <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{item.name}</span>
                    <span className="text-xs text-ink-3">{metadata}</span>
                  </span>
                  <ChevronRight aria-hidden className="size-3.5 shrink-0 text-ink-3" />
                </span>
              }
            />
          );
        })}
      </ul>
      {!shown.length && (
        <p className="p-8 text-center text-sm text-ink-3">
          {query ? '没有匹配的资料' : '该目录为空'}
        </p>
      )}
    </div>
  );
}
