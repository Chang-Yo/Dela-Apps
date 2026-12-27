import type { PageContext } from '@dela-agent/sdk/client';
import { Badge } from '@kynthos/ui/Badge';
import { Button } from '@kynthos/ui/Button';
import { EmptyState } from '@kynthos/ui/EmptyState';
import { showToast } from '../../../../shared/feedback';
import { useMutation, useQuery } from '@tanstack/react-query';
import DOMPurify from 'dompurify';
import { ArrowUpRight, Download, FileText, FolderOpen, SquareArrowOutUpRight } from 'lucide-react';
import { useState } from 'react';
import {
  classifyAssignment,
  type CanvasAssignmentSummary,
  type CanvasPage,
  type SourceItem,
} from '../contract';
import { formatShanghaiExact, resolveDueDisplay } from './assignments-model';
import { extractEquationImages, restoreEquations } from './canvas-math';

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
  // 先提取 Canvas 公式图片与普通图片为惰性占位符/安全链接，
  // 再交由原样保留的严格 DOMPurify 白名单净化，最后还原受控公式 HTML。
  // 这样既避免 iframe CSP 拦图导致公式变空白，也不放宽任何 HTML 净化规则。
  const prepared = extractEquationImages(text, url || 'https://oc.sjtu.edu.cn');
  const sanitized = DOMPurify.sanitize(prepared.html, {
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
  const html = restoreEquations(sanitized, prepared.equations);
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
        else showToast({ tone: 'neutral', title: '仅支持打开 HTTPS 链接' });
      }}
    />
  );
}

/** 校验仅允许打开合法 HTTPS 链接（默认按交大 Canvas 源站解析相对地址）。 */
function safeHttpsUrl(raw?: string | null): string | null {
  if (!raw) return null;
  const parsed = URL.parse(raw, 'https://oc.sjtu.edu.cn');
  return parsed?.protocol === 'https:' && !parsed.username && !parsed.password ? parsed.href : null;
}

/** 详情页关联作业摘要的可信状态（P1-2：严格区分已确认、核对中、失败与历史态）。 */
export type AssignmentSummaryStatus =
  | 'fresh'
  | 'refreshing'
  | 'query_error'
  | 'course_error'
  | 'scope_unresolved'
  | 'uncertain'
  | 'historical';

export function Source({
  api,
  sourceId,
  item,
  assignment,
  historical,
  summaryStatus,
  nowMs,
}: {
  api: PageContext;
  sourceId: string;
  item?: SourceItem;
  /** 从作业总览进入详情时传入的实时作业事实（必须由完整查询结果派生，P1-2）。 */
  assignment?: CanvasAssignmentSummary;
  /** 当原作业已确认移出当前范围时传入的历史过渡信息（不冒充当前提交状态）。 */
  historical?: { title: string; url?: string };
  /** 当前摘要状态：用于防止正文先到、摘要延迟或失败时把旧提交状态误标为最新事实。 */
  summaryStatus?: AssignmentSummaryStatus;
  /** 观察时刻（毫秒），用于与列表一致的本地可用性提示计算。 */
  nowMs?: number;
}) {
  const file = item?.kind === 'file' || sourceId.startsWith('canvas-file:');
  const page = useQuery({
    queryKey: ['canvas', 'page', sourceId],
    queryFn: () => api.backend.call<CanvasPage>('page', sourceId),
    enabled: !file,
  });
  const save = useMutation({
    mutationFn: () => api.backend.call<{ name: string } | null>('export', sourceId),
    onSuccess: (result) => {
      if (result) showToast({ tone: 'success', title: '已保存 ' + result.name });
    },
  });
  const open = useMutation({
    mutationFn: (url?: string) =>
      url ? api.backend.call('openLink', url) : api.backend.call('openFile', sourceId),
  });
  const error = save.error || open.error || page.error;
  const data = page.data;

  // P1-2 与 R5（R4-01 / R4-02）修复：
  // 1) 摘要正在核对（refreshing）时，正文可能已经更新而摘要仍在途，不把旧状态当作最新已确认事实；
  // 2) 当 page 正在重新拉取（isFetching）或摘要 updatedAt 严格更新时，优先采用新摘要；
  // 3) R4-01：只有当旧正文与本轮摘要的 updatedAt 均解析为有限时间戳，且正文时间严格大于摘要时间时，
  //    才能证明旧正文缓存严格更新；若摘要 updatedAt 缺失（null/undefined）或非法，不得误判旧正文更新；
  // 4) R4-02：当本轮摘要已成功返回且包含当前作业（summaryStatus 为 fresh 或 uncertain，
  //    例如名单过期或分页截断但当前项仍在本轮已返回页中），而正文重读失败（page.isError）且旧正文无严格更新证据时，
  //    标题与截止均保留本轮摘要值（含明确的 null「无截止日期」），并保留外层的覆盖不完整/名单过期警示；
  //    双边都失败或正文严格更新时保持原择新逻辑。
  const pageUpdatedMs = data?.updatedAt ? Date.parse(data.updatedAt) : Number.NaN;
  const assignmentUpdatedMs = assignment?.updatedAt ? Date.parse(assignment.updatedAt) : Number.NaN;
  const assignmentIsNewer =
    Boolean(assignment) &&
    Number.isFinite(assignmentUpdatedMs) &&
    (!Number.isFinite(pageUpdatedMs) || assignmentUpdatedMs > pageUpdatedMs);
  const pageIsStrictlyNewer =
    Boolean(data) &&
    Number.isFinite(pageUpdatedMs) &&
    Number.isFinite(assignmentUpdatedMs) &&
    pageUpdatedMs > assignmentUpdatedMs;
  const preferSummaryDue =
    Boolean(assignment) &&
    summaryStatus !== 'refreshing' &&
    (page.isFetching ||
      assignmentIsNewer ||
      (page.isError &&
        (summaryStatus === 'fresh' || summaryStatus === 'uncertain') &&
        !pageIsStrictlyNewer));
  const preferPage = !preferSummaryDue;
  const sameVersion =
    Boolean(assignment) &&
    Boolean(data) &&
    (!Number.isFinite(pageUpdatedMs) ||
      !Number.isFinite(assignmentUpdatedMs) ||
      pageUpdatedMs === assignmentUpdatedMs);

  // P2-4 修复：透传 CanvasPage.dueAtInvalid 与 sameVersion，保留非字符串异常语义并避免旧异常覆盖后续明确 null。
  const dueDisplay = resolveDueDisplay({
    pageDueAt: data?.dueAt,
    pageDueAtInvalid: data?.dueAtInvalid,
    assignmentDueAt: assignment?.dueAt,
    assignmentDueAtInvalid: assignment?.dueAtInvalid,
    itemDueAt: item?.dueAt,
    preferPage,
    sameVersion,
  });

  const displayTitle =
    (preferSummaryDue ? assignment?.title : data?.title) ||
    data?.title ||
    assignment?.title ||
    historical?.title ||
    item?.name ||
    '课程资料';
  const effectiveUrl =
    safeHttpsUrl(data?.url) ?? safeHttpsUrl(assignment?.url) ?? safeHttpsUrl(historical?.url);
  // 未由作业列表传入观察时刻时在挂载期捕获一次时间戳，避免在 render 中直接调用 impure Date.now()
  const [fallbackNowMs] = useState(() => Date.now());
  const effectiveNowMs = nowMs ?? fallbackNowMs;
  const isSummaryStale = summaryStatus === 'query_error' || summaryStatus === 'course_error';
  const isSummaryRefreshing = summaryStatus === 'refreshing';
  const hideCurrentStatus =
    Boolean(historical) || summaryStatus === 'historical' || summaryStatus === 'scope_unresolved';
  const classification =
    assignment && !hideCurrentStatus ? classifyAssignment(assignment, effectiveNowMs) : null;
  const statusTone =
    assignment?.status === 'done'
      ? 'success'
      : assignment?.status === 'open'
        ? 'accent'
        : 'neutral';
  const rawStatusText = hideCurrentStatus
    ? undefined
    : assignment?.statusLabel || item?.statusLabel;
  // 刷新中显示「正在核对」，失败或课同步错误时显式标注为旧缓存待核对，杜绝静默展示误导状态
  const statusText =
    assignment && isSummaryRefreshing
      ? undefined
      : assignment && isSummaryStale && rawStatusText
        ? `旧缓存：${rawStatusText}（待核对）`
        : rawStatusText;
  const availabilityText =
    classification?.availability === 'not_yet_open'
      ? assignment?.unlockAt
        ? `尚未开放（${formatShanghaiExact(assignment.unlockAt)} 开放）`
        : '尚未开放'
      : classification?.availability === 'closed'
        ? assignment?.lockAt
          ? `已关闭（${formatShanghaiExact(assignment.lockAt)} 关闭）`
          : '已关闭'
        : classification?.availability === 'locked_stale'
          ? '锁定状态可能已过期，建议刷新核对'
          : classification?.availability === 'locked_unknown'
            ? '暂不可用（原因未知）'
            : classification?.availability === 'time_conflict'
              ? '开放与关闭时间矛盾，请核对'
              : null;
  if (!file && page.isPending) return <p className="py-4 text-sm text-ink-3">正在读取正文…</p>;
  return (
    <section className="grid gap-4 py-5">
      {file ? (
        <EmptyState
          icon={FileText}
          title={item?.name || '课程文件'}
          description="使用 Delion 编辑器预览，或另存到本地。"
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
            <h2 className="text-xl font-semibold tracking-tight break-words">{displayTitle}</h2>
            <div className="flex flex-wrap items-center gap-2 text-xs text-ink-3">
              {dueDisplay.kind === 'cleared' ? (
                <span>无截止日期</span>
              ) : dueDisplay.kind === 'invalid' ? (
                <span className="text-warning">截止日期异常</span>
              ) : dueDisplay.kind === 'valid' ? (
                <span>
                  截止{' '}
                  {assignment ? formatShanghaiExact(dueDisplay.iso) : formatTime(dueDisplay.iso)}
                  {assignment ? '（北京时间）' : ''}
                </span>
              ) : null}
              {assignment && isSummaryRefreshing && (
                <Badge tone="neutral" size="2xs">
                  正在核对提交状态…
                </Badge>
              )}
              {statusText &&
                (assignment ? (
                  <Badge tone={isSummaryStale ? 'warning' : statusTone} size="2xs">
                    {statusText}
                  </Badge>
                ) : (
                  <span className="text-accent-ink">{statusText}</span>
                ))}
              {assignment &&
                !hideCurrentStatus &&
                !isSummaryRefreshing &&
                assignment.missing === true && (
                  <Badge tone="danger" size="2xs">
                    缺交
                  </Badge>
                )}
              {assignment &&
                !hideCurrentStatus &&
                !isSummaryRefreshing &&
                assignment.late === true && (
                  <Badge tone="warning" size="2xs">
                    迟交
                  </Badge>
                )}
              {assignment &&
                !hideCurrentStatus &&
                !isSummaryRefreshing &&
                assignment.redoRequest === true && (
                  <Badge tone="warning" size="2xs">
                    需重新提交
                  </Badge>
                )}
              {assignment?.isQuizAssignment === true && (
                <Badge tone="neutral" size="2xs">
                  测验
                </Badge>
              )}
              {assignment &&
                !hideCurrentStatus &&
                !isSummaryRefreshing &&
                assignment.completedAt && (
                  <span>提交于 {formatShanghaiExact(assignment.completedAt)}</span>
                )}
              {data?.updatedAt && (
                <span>
                  更新于{' '}
                  {assignment ? formatShanghaiExact(data.updatedAt) : formatTime(data.updatedAt)}
                </span>
              )}
            </div>
            {availabilityText && <p className="text-xs text-warning">{availabilityText}</p>}
            <div className="flex flex-wrap items-center gap-2">
              {effectiveUrl && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={open.isPending}
                  onClick={() => open.mutate(effectiveUrl)}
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
              {page.error && (
                <Button variant="outline" size="sm" onClick={() => void page.refetch()}>
                  重试读取正文
                </Button>
              )}
            </div>
          </div>
          {data?.text ? (
            <>
              {page.isError && (
                <p className="rounded border border-line bg-inset px-3 py-2 text-xs text-warning">
                  正文重读失败，以下为上次缓存的正文；可点击「重试读取正文」重新获取。
                </p>
              )}
              <Body text={data.text} url={data.url} open={(url) => open.mutate(url)} />
            </>
          ) : (
            effectiveUrl &&
            !page.error && <EmptyState icon={ArrowUpRight} title="请打开原页面查看内容" />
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
