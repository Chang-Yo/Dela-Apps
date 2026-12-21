import { useState } from 'react';
import type { PageContext } from '@dela-agent/sdk/client';
import { Button } from '@dela-agent/ui/button';
import { EmptyState } from '@dela-agent/ui/empty-state';
import { useViewportWidth } from '@dela-agent/ui/hooks/use-viewport-width';
import { Input } from '@dela-agent/ui/input';
import { cn } from '@dela-agent/ui/lib/cn';
import { PanelHeader } from '@dela-agent/ui/panel-header';
import { showToast } from '@dela-agent/ui/toast';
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
  Search,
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
  const sync = useQuery({
    queryKey: ['sync'],
    queryFn: () => api.backend.call<SyncStatus>('initialize'),
  });
  const action = useMutation({
    mutationFn: ({ method, input }: { method: string; input?: unknown }) =>
      api.backend.call(method, input),
    onError: (error) => showToast({ variant: 'error', title: error.message }),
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
            <Account
              api={api}
              onChange={() => {
                setSelection({});
                setDetail(false);
                setArchived(false);
                setSearch('');
                setCourseSearch('');
              }}
            />
          </PanelHeader>
          <div className="relative m-3">
            <Search
              aria-hidden
              className="pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2 text-ink-3"
            />
            <Input
              type="search"
              aria-label="查找课程"
              placeholder="课程名称、课程号或学期"
              className="ps-8"
              value={courseSearch}
              onChange={(event) => setCourseSearch(event.target.value)}
            />
          </div>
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
                  <button
                    type="button"
                    key={c.id}
                    aria-current={c.id === course?.id ? 'page' : undefined}
                    title={c.name}
                    onClick={() => choose(c)}
                    className={cn(
                      'flex w-full items-center gap-2 rounded-control px-2.5 py-2 text-start',
                      c.id === course?.id
                        ? 'bg-accent-tint text-accent-ink'
                        : 'text-ink-2 hover:bg-hover hover:text-ink',
                    )}
                  >
                    <BookOpen aria-hidden className="size-4 shrink-0" />
                    <span className="min-w-0 flex-1 truncate">{c.name}</span>
                    {!!c.error && !c.archived && (
                      <TriangleAlert
                        className="size-3.5 shrink-0 text-warning"
                        aria-label="同步异常"
                      />
                    )}
                  </button>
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
                  <Source key={sourceId} api={api} sourceId={sourceId} item={selected} />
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
    <nav aria-label="当前目录" className="mt-4 flex min-h-8 flex-wrap items-center gap-1 text-sm">
      <button type="button" className="font-medium hover:text-accent-ink" onClick={() => choose()}>
        课程资料
      </button>
      {path.map((item) => (
        <span key={item.id} className="flex min-w-0 max-w-full items-center gap-1">
          <ChevronRight className="size-3 shrink-0 text-ink-3" aria-hidden />
          <button
            type="button"
            title={item.name}
            className="min-w-0 truncate text-ink-2 hover:text-accent-ink"
            onClick={() => choose(item)}
          >
            {item.name}
          </button>
        </span>
      ))}
    </nav>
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
        <Input
          type="search"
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
            <li key={item.id}>
              <button
                type="button"
                className="flex w-full items-center gap-3 px-1 py-3 text-start hover:bg-hover sm:px-2"
                onClick={() => choose(item)}
              >
                <Icon
                  aria-hidden
                  className={cn('size-4 shrink-0', folder ? 'text-accent-ink' : 'text-ink-3')}
                />
                <span className="flex min-w-0 flex-1 flex-col gap-1 sm:flex-row sm:items-center sm:gap-4">
                  <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{item.name}</span>
                  <span className="text-xs text-ink-3">{metadata}</span>
                </span>
                <ChevronRight aria-hidden className="size-3.5 shrink-0 text-ink-3" />
              </button>
            </li>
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
