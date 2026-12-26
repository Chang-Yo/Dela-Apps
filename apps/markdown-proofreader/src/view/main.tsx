import type { AgentRun, Call } from '@dela-agent/sdk';
import { ready } from '@dela-agent/sdk/client';
import { Button } from '@kynthos/ui/Button';
import { Textarea } from '@kynthos/ui/Textarea';
import { Spinner } from '@kynthos/ui/Spinner';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { Check, FileText, ScanText, SpellCheck, Sparkles, Square, Undo2 } from 'lucide-react';
import { diffChars } from 'diff';
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { applyTheme } from '../../../../shared/theme';
import './style.css';

type Source = { id: string; name: string; text: string; readOnly: boolean; whole: boolean };
const modes = [
  ['proofread', '纠错'],
  ['shorten', '精简'],
  ['clarify', '理顺语句'],
] as const;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const host = await ready;
const call: Call = host.backend.call;

function Comparison({ before, after }: { before: string; after: string }) {
  const parts = diffChars(before, after, { maxEditLength: 1800, timeout: 70 });
  return (
    <section className="grid gap-2" aria-label="修改对照">
      <div className="flex flex-wrap items-center gap-2 text-xs text-ink-3">
        <strong className="mr-auto font-medium text-ink">修改对照</strong>
        <del className="text-danger">删除</del>
        <ins className="text-success">新增</ins>
      </div>
      <div className="compare rounded-card border border-line p-3 text-sm leading-6">
        {parts ? (
          parts.map(({ added, removed, value }, index) =>
            added ? (
              <ins key={index}>{value}</ins>
            ) : removed ? (
              <del key={index}>{value}</del>
            ) : (
              value
            ),
          )
        ) : (
          <>
            <del>{before}</del>
            {'\n'}
            <ins>{after}</ins>
          </>
        )}
      </div>
    </section>
  );
}

function Proofreader() {
  const [source, setSource] = useState<Source>();
  const [draft, setDraft] = useState<string>();
  const [previous, setPrevious] = useState<string>();
  const [mode, setMode] = useState('proofread');
  const [task, setTask] = useState<string>();
  const [pending, setPending] = useState('');
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  const agent = host.host.capabilities.has('agent');
  const result = useQuery({
    queryKey: ['review', source?.id, task],
    queryFn: () => call<AgentRun>('observe', { id: source?.id, task }),
    enabled: !!task,
    refetchInterval: (query) =>
      !query.state.error && query.state.data?.status === 'running' ? 700 : false,
    refetchOnWindowFocus: false,
    retry: false,
    gcTime: 0,
  });
  const active =
    !!task && !result.isError && (result.isPending || result.data?.status === 'running');
  const busy = !!pending || active;
  const text = draft ?? result.data?.result ?? previous ?? source?.text ?? '';
  const changed = !!source && source.text !== text;
  const status = result.data?.status;
  const fault =
    error ||
    result.error?.message ||
    (status === 'failed' ? '校对失败，原文未改动。' : status === 'stopped' ? '校对已停止。' : '');
  async function action(method: string, input?: unknown) {
    setPending(method);
    setError('');
    try {
      if (method === 'read') {
        const next = await call<Source>('read', input);
        setSource(next);
        setPrevious(undefined);
        setTask(undefined);
        setDraft(undefined);
        setDone(false);
      } else if (method === 'review') {
        const next = await call<string>('review', { id: source?.id, mode });
        setPrevious(text);
        setTask(next);
        setDraft(undefined);
      } else if (method === 'cancel') {
        await call('cancel', { id: source?.id, task });
      } else if (method === 'apply') {
        await call('apply', { id: source?.id, text });
        setTask(undefined);
        setSource(undefined);
        setPrevious(undefined);
        setDraft(undefined);
        setDone(true);
      }
    } catch (reason) {
      setError(message(reason));
    } finally {
      setPending('');
    }
  }
  return (
    <main className="flex h-full min-w-0 flex-col text-sm">
      <header className="grid gap-3 border-b border-line p-4">
        <h1 className="flex items-center gap-2 text-base font-semibold">
          <SpellCheck className="size-5 text-accent" />
          Markdown 校对
        </h1>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="secondary"
            size="sm"
            className="flex-1"
            disabled={busy}
            onClick={() => void action('read', 'selection')}
          >
            <ScanText />
            读取选区
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="flex-1"
            disabled={busy}
            onClick={() => void action('read', 'document')}
          >
            <FileText />
            读取全文
          </Button>
        </div>
      </header>
      <div className="min-h-0 flex-1 overflow-auto p-4">
        {fault && (
          <p role="alert" className="mb-3 text-sm text-danger">
            {fault}
          </p>
        )}
        {!source ? (
          <section className="mx-auto mt-8 grid max-w-72 justify-items-center gap-3 text-center">
            <span className="grid size-12 place-items-center rounded-card bg-accent-tint text-accent">
              {done ? <Check /> : <ScanText />}
            </span>
            <h2 className="font-semibold" role="status">
              {done ? '已应用修改' : '从一段文字开始'}
            </h2>
            <p className="leading-6 text-ink-3">
              {done
                ? '回到文档可撤销整次修改。继续选中文字，再读取选区。'
                : 'Markdown 文档请先点击右上角的「切换到代码」。选中文字后读取选区，也可以读取全文，校对未保存的草稿。'}
            </p>
          </section>
        ) : (
          <div className="mx-auto grid max-w-2xl gap-4">
            <div className="grid min-w-0 gap-1">
              <span className="truncate font-medium" title={source.name}>
                {source.name}
              </span>
              <span className="text-xs text-ink-3">
                {source.whole ? '全文' : '选区'} · {source.text.length} 个字符
                {source.readOnly ? ' · 只读' : ''}
              </span>
            </div>
            {agent ? (
              <div className="grid gap-2">
                <div className="flex flex-wrap gap-1" role="group" aria-label="校对方式">
                  {modes.map(([value, title]) => (
                    <Button
                      key={value}
                      size="xs"
                      variant={value === mode ? 'secondary' : 'ghost'}
                      aria-pressed={value === mode}
                      disabled={busy}
                      onClick={() => setMode(value)}
                    >
                      {title}
                    </Button>
                  ))}
                </div>
                {active ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!!pending}
                    onClick={() => void action('cancel')}
                  >
                    <Square />
                    停止校对
                  </Button>
                ) : (
                  <Button size="sm" disabled={busy} onClick={() => void action('review')}>
                    {pending === 'review' ? <Spinner /> : <Sparkles />}
                    {changed ? '重新校对原文' : '让 Agent 校对'}
                  </Button>
                )}
                <p className="text-xs leading-5 text-ink-3" role="status">
                  {active
                    ? '正在等待 Agent 返回建议。'
                    : changed
                      ? '重新校对会用新建议替换这里的修改。'
                      : status === 'completed' && !fault && draft === undefined
                        ? '校对完成，未发现需要修改的地方。'
                        : '确认后会把读取的原文发给当前模型。也可直接在下方修改。'}
                </p>
              </div>
            ) : (
              <p className="text-xs text-ink-3">Agent 接入已关闭。仍可手动校对并查看差异。</p>
            )}
            <label className="grid gap-2">
              <span className="text-xs font-medium">修订稿</span>
              <Textarea
                aria-label="修订稿"
                className="min-h-36 resize-y text-sm leading-6"
                value={text}
                maxLength={24000}
                disabled={busy}
                onChange={(e) => setDraft(e.target.value)}
              />
            </label>
            {changed && <Comparison before={source.text} after={text} />}
          </div>
        )}
      </div>
      {source && (
        <footer className="flex flex-wrap justify-end gap-2 border-t border-line p-3">
          <Button
            variant="ghost"
            size="sm"
            disabled={busy || !changed}
            onClick={() => {
              setTask(undefined);
              setPrevious(undefined);
              setDraft(undefined);
              setError('');
            }}
          >
            <Undo2 />
            还原
          </Button>
          <Button
            size="sm"
            disabled={busy || source.readOnly || !changed || !text.trim() || text.length > 24000}
            onClick={() => void action('apply')}
          >
            <Check />
            {source.whole ? '应用到全文' : '替换选区'}
          </Button>
        </footer>
      )}
    </main>
  );
}

applyTheme();
createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={new QueryClient()}>
    <Proofreader />
  </QueryClientProvider>,
);
