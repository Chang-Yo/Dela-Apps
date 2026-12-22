import type { PageContext } from '@dela-agent/sdk/client';
import { Button } from '@kynthos/ui/Button';
import {
  Dialog,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogContent,
} from '@kynthos/ui/Dialog';
import { EmptyState } from '@kynthos/ui/EmptyState';
import { Input } from '@kynthos/ui/Input';
import { PanelHeader } from '@kynthos/ui/PanelHeader';
import { SegmentedControl } from '@kynthos/ui/SegmentedControl';
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  BookOpen,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  KeyRound,
  Search,
  Star,
} from 'lucide-react';
import { useState } from 'react';
import { sections, type Course, type CoursePage, type Detail, type Section } from '../contract';
import { Connect, Key } from './Key';

const labels = {
  community: '社区评价',
  offerings: '开课',
  syllabi: '大纲',
  teaching_progress: '教学进度',
};
const help = {
  community: '查找课程、授课教师和同学评价。',
  offerings: '查询教务网公布的教学班、授课教师和上课地点。',
  syllabi: '查阅教务网公布的课程目标、考核、章节和教材。',
  teaching_progress: '按课程代码查询教学班、授课形式和学时。',
};
const semester = /^\d{4}-\d{4}-[123]$/;

export function JCourseView({ api }: { api: PageContext }) {
  const [section, setSection] = useState<Section>('community');
  const [manage, setManage] = useState(false);
  const configured = useQuery({
    queryKey: ['configured'],
    queryFn: () => api.backend.call<boolean>('configured'),
  });
  return (
    <div className="flex h-full min-h-0 flex-col bg-surface text-sm">
      <PanelHeader size="lg">
        <h1 className="min-w-0 flex-1 truncate font-semibold">选课社区</h1>
        <Button variant="ghost" size="sm" onClick={() => setManage(true)}>
          <KeyRound />
          {configured.data ? '管理连接' : '连接社区'}
        </Button>
      </PanelHeader>
      <main className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto grid max-w-4xl gap-5 px-4 py-5 sm:px-8">
          <SegmentedControl
            options={sections.map((value) => ({ value, label: labels[value] }))}
            value={section}
            onValueChange={(value) => {
              const next = sections.find((option) => option === value);
              if (next) setSection(next);
            }}
            className="max-w-full justify-self-start"
            aria-label="查询内容"
          />
          {section === 'community' && !configured.data ? (
            configured.isPending ? (
              <p className="text-ink-3">正在检查连接…</p>
            ) : configured.error ? (
              <p role="alert" className="text-danger">
                {configured.error.message}
              </p>
            ) : (
              <div className="pt-5 sm:pt-9">
                <Connect api={api} />
              </div>
            )
          ) : (
            <SearchPanel api={api} section={section} key={section} />
          )}
        </div>
      </main>
      <Dialog open={manage} onOpenChange={setManage}>
        <DialogContent closeLabel="关闭" className="max-w-sm">
          <DialogHeader>
            <DialogTitle>管理选课社区连接</DialogTitle>
          </DialogHeader>
          <DialogDescription className="mb-4">
            社区密钥仅用于选课社区，官方课程信息通过校园账号查询。
          </DialogDescription>
          <Key api={api} configured={!!configured.data} done={() => setManage(false)} />
        </DialogContent>
      </Dialog>
    </div>
  );
}

function Pagination({
  page,
  nextPage,
  onChange,
}: {
  page: number;
  nextPage: number | null;
  onChange: (page: number) => void;
}) {
  if (page === 1 && !nextPage) return null;
  return (
    <div className="flex items-center justify-center gap-3">
      <Button
        variant="outline"
        size="icon-sm"
        aria-label="上一页"
        disabled={page === 1}
        onClick={() => onChange(page - 1)}
      >
        <ChevronLeft />
      </Button>
      <span className="text-xs text-ink-2">第 {page} 页</span>
      <Button
        variant="outline"
        size="icon-sm"
        aria-label="下一页"
        disabled={!nextPage}
        onClick={() => {
          if (nextPage) onChange(nextPage);
        }}
      >
        <ChevronRight />
      </Button>
    </div>
  );
}

function SearchPanel({ api, section }: { api: PageContext; section: Section }) {
  const [text, setText] = useState('');
  const [term, setTerm] = useState('');
  const [query, setQuery] = useState<{ query: string; semester?: string; page: number } | null>(
    null,
  );
  const [course, setCourse] = useState<Course | null>(null);
  const community = section === 'community';
  const codeOnly = section === 'teaching_progress';
  const inputName = codeOnly ? '课程代码' : '课程名称或代码';
  const invalid =
    !!term && (!semester.test(term) || Number(term.slice(5, 9)) !== Number(term.slice(0, 4)) + 1);
  const search = useQuery({
    queryKey: [section, 'query', query],
    queryFn: () => api.backend.call<CoursePage>('query', { section, ...query }),
    enabled: !!query,
  });
  const submit = () => {
    if (!text.trim() || invalid || search.isFetching) return;
    if (query?.query === text.trim() && query.semester === (term || undefined) && query.page === 1)
      void search.refetch();
    else setQuery({ query: text.trim(), semester: term || undefined, page: 1 });
  };
  const result = search.data;
  return (
    <div className="grid gap-4">
      <div className="grid gap-2">
        <p className="text-sm text-ink-2">{help[section]}</p>
        <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2 sm:flex">
          <Input
            className={community ? 'min-w-0 flex-1' : 'col-span-2 min-w-0 flex-1'}
            aria-label={inputName}
            placeholder={inputName}
            value={text}
            maxLength={200}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) submit();
            }}
          />
          {!community && (
            <Input
              className="min-w-0 sm:w-40"
              aria-label="学期"
              placeholder="学期，默认当前学期"
              value={term}
              maxLength={11}
              onChange={(event) => setTerm(event.target.value.trim())}
              onKeyDown={(event) => {
                if (event.key === 'Enter') submit();
              }}
            />
          )}
          <Button disabled={!text.trim() || invalid || search.isFetching} onClick={submit}>
            <Search />
            查询
          </Button>
        </div>
        {!community && (
          <p className={invalid ? 'text-xs text-danger' : 'text-xs text-ink-3'}>
            学期示例 2025-2026-2，末位 1 为秋季、2 为春季、3 为夏季。
          </p>
        )}
      </div>
      {search.isFetching && (
        <p className="text-ink-3" role="status">
          正在查询…
        </p>
      )}
      {search.error && (
        <p className="text-danger" role="alert">
          {search.error.message}
        </p>
      )}
      {!query && (
        <EmptyState
          className="py-12"
          icon={BookOpen}
          title={`输入${inputName}查询`}
          description={
            community ? '数据来自 jCourse 选课社区' : '数据来自教学信息服务网，使用校园账号登录。'
          }
        />
      )}
      {result && (
        <>
          <p className="text-xs text-ink-3">
            {[result.semester, `共 ${result.total} 条结果`].filter(Boolean).join(' · ')}
          </p>
          {!result.items.length && (
            <EmptyState
              icon={Search}
              title="没有找到匹配的课程"
              description="请核对课程代码、名称或学期。"
            />
          )}
          <ul className="divide-y divide-line border-y border-line">
            {result.items.map((item, i) => (
              <li
                key={`${item.code}-${i}`}
                className="flex flex-wrap items-center justify-between gap-3 py-4"
              >
                <div className="grid min-w-0 flex-1 gap-1.5">
                  <h2 className="font-semibold break-words">
                    {item.name}{' '}
                    <span className="ms-1 text-xs font-normal text-ink-3">{item.code}</span>
                  </h2>
                  {item.metadata && <p className="text-ink-2">{item.metadata}</p>}
                  {item.rating && (
                    <p className="flex items-center gap-1 text-xs text-ink-2">
                      <Star className="size-3.5 text-warning" aria-hidden />
                      {item.rating}
                    </p>
                  )}
                  {item.description && (
                    <p className="text-xs leading-relaxed whitespace-pre-line text-ink-3">
                      {item.description}
                    </p>
                  )}
                </div>
                {(item.id || item.syllabusId) && (
                  <Button size="sm" variant="outline" onClick={() => setCourse(item)}>
                    {item.id ? '查看评价' : '查看大纲'}
                    <ChevronRight />
                  </Button>
                )}
              </li>
            ))}
          </ul>
          <Pagination
            page={result.page}
            nextPage={result.nextPage}
            onChange={(page) => {
              if (query) setQuery({ ...query, page });
            }}
          />
        </>
      )}
      {course && <CourseDialog api={api} course={course} close={() => setCourse(null)} />}
    </div>
  );
}

function CourseDialog({
  api,
  course,
  close,
}: {
  api: PageContext;
  course: Course;
  close: () => void;
}) {
  const [page, setPage] = useState(1);
  const details = useQuery({
    queryKey: [course.id ? 'community' : 'syllabi', 'detail', course.id ?? course.syllabusId, page],
    queryFn: () =>
      api.backend.call<Detail>(
        'detail',
        course.id ? { id: course.id, page } : { syllabusId: course.syllabusId },
      ),
  });
  const open = useMutation({ mutationFn: () => api.backend.call('openCourse', course.id) });
  return (
    <Dialog
      open
      onOpenChange={(visible) => {
        if (!visible) close();
      }}
    >
      <DialogContent closeLabel="关闭" className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{course.name}</DialogTitle>
        </DialogHeader>
        <DialogDescription>
          {[course.code, course.metadata, course.rating].filter(Boolean).join(' · ')}
        </DialogDescription>
        {details.isPending && <p className="mt-3 text-sm text-ink-3">正在读取…</p>}
        {(details.error || open.error) && (
          <p role="alert" className="mt-3 text-sm text-danger">
            {(details.error || open.error)?.message}
          </p>
        )}
        {details.data && (
          <>
            <div
              className="mt-4 max-h-[50vh] divide-y divide-line overflow-y-auto text-sm"
              key={page}
            >
              {details.data.items.map((item, i) => (
                <section className="space-y-2 py-3" key={`${i}-${item.title}`}>
                  <h3 className="font-semibold">{item.title}</h3>
                  <p className="leading-relaxed whitespace-pre-line text-ink-2 [overflow-wrap:anywhere]">
                    {item.text}
                  </p>
                </section>
              ))}
              {!details.data.items.length && (
                <p className="py-3 text-ink-3">{course.id ? '暂无评价' : '暂未公布大纲内容'}</p>
              )}
            </div>
            <Pagination page={page} nextPage={details.data.nextPage} onChange={setPage} />
          </>
        )}
        {course.id && (
          <footer className="mt-6 flex flex-wrap justify-end gap-2">
            <Button variant="outline" size="sm" onClick={() => open.mutate()}>
              前往选课社区
              <ExternalLink />
            </Button>
          </footer>
        )}
      </DialogContent>
    </Dialog>
  );
}
