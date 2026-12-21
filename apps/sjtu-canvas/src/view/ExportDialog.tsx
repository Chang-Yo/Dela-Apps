import type { PageContext } from '@dela-agent/sdk/client';
import { Button } from '@dela-agent/ui/button';
import { Checkbox } from '@dela-agent/ui/checkbox';
import {
  Dialog,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogContent,
  DialogFooter,
  DialogClose,
} from '@dela-agent/ui/dialog';
import { useMutation, useQuery } from '@tanstack/react-query';
import { FolderDown } from 'lucide-react';
import { useState } from 'react';
import { groupCanvasCoursesByTerm, type CanvasState, type ExportStatus } from '../contract';

export function ExportDialog({
  api,
  state,
  current,
}: {
  api: PageContext;
  state: CanvasState;
  current?: number;
}) {
  const [open, setOpen] = useState(false);
  const [selection, setSelection] = useState<number[]>([]);
  const available = new Set(
    state.items
      .filter(
        (item) =>
          item.kind === 'file' &&
          item.sourceId &&
          !item.id.startsWith('canvas-module-item:') &&
          !item.parentId?.endsWith(':submission'),
      )
      .map((item) => item.courseId),
  );
  const status = useQuery({
    queryKey: ['export'],
    queryFn: () => api.backend.call<ExportStatus>('exportStatus'),
  }).data;
  const save = useMutation({
    mutationFn: () => api.backend.call<boolean>('exportCourses', selection),
  });
  const busy = save.isPending || status?.stage === 'running';
  function select(ids: number[], checked: boolean) {
    setSelection((previous) =>
      checked ? [...new Set([...previous, ...ids])] : previous.filter((id) => !ids.includes(id)),
    );
  }
  return (
    <>
      <Button
        variant="outline"
        size="sm"
        onClick={() => {
          setSelection(current && available.has(current) ? [current] : []);
          setOpen(true);
        }}
      >
        <FolderDown /> {status?.stage === 'running' ? `${status.done}/${status.total}` : '批量导出'}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent size="md" scroll>
          <DialogHeader>
            <DialogTitle>批量导出课件</DialogTitle>

            <DialogClose />
          </DialogHeader>
          <DialogDescription className="mb-3">
            只导出已同步课程中「文件」下的课件。保留原目录，遇到同名文件会自动改名。
          </DialogDescription>
          <div className="max-h-[42vh] space-y-4 overflow-y-auto py-2 text-sm">
            {groupCanvasCoursesByTerm(state.courses).map(({ term, courses }) => {
              const ids = courses.map((course) => course.id).filter((id) => available.has(id));
              const count = ids.filter((id) => selection.includes(id)).length;
              return (
                <section key={term} className="space-y-2">
                  <label className="flex items-center gap-2 font-medium">
                    <Checkbox
                      disabled={!ids.length || busy}
                      checked={count === 0 ? false : count === ids.length ? true : 'indeterminate'}
                      onCheckedChange={(checked) => select(ids, !!checked)}
                    />
                    {term}
                  </label>
                  {courses.map((course) => (
                    <label key={course.id} className="flex items-center gap-2 ps-5 text-ink-2">
                      <Checkbox
                        disabled={!available.has(course.id) || busy}
                        checked={selection.includes(course.id)}
                        onCheckedChange={(checked) => select([course.id], !!checked)}
                      />
                      {course.name}{' '}
                      {!available.has(course.id) && (
                        <span className="text-xs text-ink-3">
                          {course.syncedAt ? '暂无课件' : '尚未同步'}
                        </span>
                      )}
                    </label>
                  ))}
                </section>
              );
            })}
          </div>
          {status?.stage === 'running' && (
            <p role="status" className="text-sm">
              已处理 {status.done} / {status.total} 个文件
            </p>
          )}
          {status?.stage === 'done' && (
            <div className="text-sm">
              <p>上次导出成功 {status.result.exported} 个文件</p>
              {!!status.result.failed.length && (
                <details className="text-danger">
                  <summary>查看 {status.result.failed.length} 条异常</summary>
                  <p className="max-h-28 overflow-auto whitespace-pre-line">
                    {status.result.failed.join('\n')}
                  </p>
                </details>
              )}
            </div>
          )}
          {(status?.stage === 'error' || save.error) && (
            <p role="alert" className="text-sm text-danger">
              {save.error?.message || (status?.stage === 'error' ? status.message : '')}
            </p>
          )}
          <DialogFooter>
            <Button variant="ghost" onClick={() => setOpen(false)}>
              关闭
            </Button>
            <Button disabled={busy || !selection.length} onClick={() => save.mutate()}>
              选择导出目录（{selection.length}）
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
