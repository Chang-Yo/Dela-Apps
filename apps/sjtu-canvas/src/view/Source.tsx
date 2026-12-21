import type { PageContext } from '@dela-agent/sdk/client';
import type { HostFile } from '@dela-agent/sdk';
import { Button } from '@dela-agent/ui/button';
import { EmptyState } from '@dela-agent/ui/empty-state';
import { showToast } from '@dela-agent/ui/toast';
import { useMutation, useQuery } from '@tanstack/react-query';
import DOMPurify from 'dompurify';
import { ArrowUpRight, Download, FileText, FolderOpen, SquareArrowOutUpRight } from 'lucide-react';
import type { CanvasPage, SourceItem } from '../contract';

export function formatTime(value?: string | null) {
  if (!value || Number.isNaN(Date.parse(value))) return '';
  return new Date(value).toLocaleString('zh-CN', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function Body({ text, url, open }: { text: string; url?: string; open: (url: string) => void }) {
  const html = DOMPurify.sanitize(text, {
    ALLOWED_TAGS: [
      'p',
      'div',
      'span',
      'b',
      'i',
      'strong',
      'em',
      'u',
      's',
      'sup',
      'sub',
      'br',
      'hr',
      'a',
      'ol',
      'ul',
      'li',
      'dl',
      'dd',
      'dt',
      'h1',
      'h2',
      'h3',
      'h4',
      'h5',
      'h6',
      'pre',
      'code',
      'blockquote',
      'table',
      'thead',
      'tbody',
      'tfoot',
      'th',
      'tr',
      'td',
      'caption',
    ],
    ALLOWED_ATTR: ['href', 'title', 'colspan', 'rowspan'],
    ALLOW_DATA_ATTR: false,
  });
  return (
    <article
      className="canvas-body text-sm"
      dangerouslySetInnerHTML={{ __html: html }}
      onClick={(event) => {
        const anchor = event.target instanceof Element ? event.target.closest('a') : null;
        if (!anchor) return;
        event.preventDefault();
        const href = anchor.getAttribute('href');
        const link = href ? URL.parse(href, url || 'https://oc.sjtu.edu.cn') : null;
        if (link?.protocol === 'https:') open(link.href);
        else showToast({ variant: 'warning', title: '仅支持打开 HTTPS 链接' });
      }}
    />
  );
}

export function Source({
  api,
  sourceId,
  item,
}: {
  api: PageContext;
  sourceId: string;
  item?: SourceItem;
}) {
  const file = item?.kind === 'file' || sourceId.startsWith('canvas-file:');
  const page = useQuery({
    queryKey: ['canvas', 'page', sourceId],
    queryFn: () => api.backend.call<CanvasPage>('page', sourceId),
    enabled: !file,
  });
  const save = useMutation({
    mutationFn: () => api.backend.call<HostFile | null>('export', sourceId),
    onSuccess: (result) => {
      if (result) showToast({ variant: 'success', title: '已保存 ' + result.name });
    },
  });
  const open = useMutation({
    mutationFn: (url?: string) =>
      url ? api.backend.call('openLink', url) : api.backend.call('openFile', sourceId),
  });
  const error = save.error || open.error || page.error;
  const data = page.data;
  const dueAt = data?.dueAt || item?.dueAt;
  if (!file && page.isPending) return <p className="py-4 text-sm text-ink-3">正在读取正文…</p>;
  return (
    <section className="grid gap-4 py-5">
      {file ? (
        <EmptyState
          icon={FileText}
          title={item?.name || '课程文件'}
          description="使用 Dela 编辑器预览，或另存到本地。"
          action={
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button size="sm" disabled={open.isPending} onClick={() => open.mutate(undefined)}>
                <FolderOpen />
                {open.isPending ? '正在打开…' : '在编辑器中打开'}
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={save.isPending}
                onClick={() => save.mutate()}
              >
                <Download />
                另存为
              </Button>
            </div>
          }
        />
      ) : (
        <>
          <div className="grid gap-2">
            <h2 className="text-xl font-semibold tracking-tight break-words">
              {data?.title || item?.name || '课程资料'}
            </h2>
            <div className="flex flex-wrap items-center gap-3 text-xs text-ink-3">
              {dueAt && <span>截止 {formatTime(dueAt)}</span>}
              {item?.statusLabel && <span className="text-accent-ink">{item.statusLabel}</span>}
              {data?.updatedAt && <span>更新于 {formatTime(data.updatedAt)}</span>}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {data?.url && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={open.isPending}
                  onClick={() => open.mutate(data.url)}
                >
                  <SquareArrowOutUpRight />{' '}
                  {item?.kind === 'link' ? '打开链接' : '在 Canvas 中打开'}
                </Button>
              )}
              <Button
                variant="ghost"
                size="sm"
                disabled={save.isPending || !data}
                onClick={() => save.mutate()}
              >
                <Download />
                导出 Markdown
              </Button>
            </div>
          </div>
          {data?.text ? (
            <Body text={data.text} url={data.url} open={(url) => open.mutate(url)} />
          ) : (
            data?.url && <EmptyState icon={ArrowUpRight} title="请打开原页面查看内容" />
          )}
        </>
      )}
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error.message}
        </p>
      )}
    </section>
  );
}
