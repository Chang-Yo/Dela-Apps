import { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query';
import { ready } from '@dela-agent/sdk/client';
import { Button } from '@dela-agent/ui/button';
import { SearchInput } from '@dela-agent/ui/search-input';
import { Toaster, showToast } from '@dela-agent/ui/toast';
import { EmptyState } from '@dela-agent/ui/empty-state';
import { Alert } from '@dela-agent/ui/alert';
import { CheckCheck, RefreshCw } from 'lucide-react';
import { z } from 'zod';
import { noticeId, filterNotices } from '../contract';
import { JwcNoticeView } from './JwcNoticeView';
import { jwcClient, errorMessage } from './client';
import './style.css';

const key = ['jwc', 'list'];
const date = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  month: '2-digit',
  day: '2-digit',
  year: 'numeric',
});
function Notices({ initial }: { initial: string | null }) {
  const [reading, setReading] = useState(initial);
  const [text, setText] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const client = useQueryClient();
  const query = useQuery({
    queryKey: key,
    queryFn: () => jwcClient.list(),
    enabled: !reading,
    staleTime: 20 * 60_000,
  });
  if (reading) return <JwcNoticeView noticeId={reading} back={() => setReading(null)} />;
  const refresh = async () => {
    setRefreshing(true);
    try {
      client.setQueryData(key, await jwcClient.list(true));
    } catch (error) {
      showToast({ variant: 'error', title: '刷新通知失败', description: errorMessage(error) });
    } finally {
      setRefreshing(false);
    }
  };
  const read = async (id: string | null) => {
    if (id) setReading(id);
    try {
      await jwcClient.read(id);
    } catch (error) {
      showToast({ variant: 'error', title: '标记已读失败', description: errorMessage(error) });
    }
  };
  const items = filterNotices(query.data ?? [], text);
  const unread = query.data?.some((item) => !item.readAt);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="border-b border-line px-4 py-3">
        <div className="mx-auto flex max-w-4xl flex-wrap items-center gap-2">
          <h1 className="mr-auto text-base font-semibold">教务通知</h1>
          <SearchInput
            aria-label="搜索通知"
            type="search"
            placeholder="搜索标题和摘要"
            value={text}
            onChange={(event) => setText(event.target.value)}
            className="min-w-36 max-w-56 flex-1"
          />
          <Button
            disabled={!unread}
            variant="ghost"
            size="sm"
            aria-label="全部已读"
            onClick={() => void read(null)}
          >
            <CheckCheck />
            <span className="max-sm:hidden">全部已读</span>
          </Button>
          <Button
            disabled={refreshing || query.isFetching}
            variant="ghost"
            size="icon-md"
            aria-label="刷新通知"
            title="刷新通知"
            onClick={() => void refresh()}
          >
            <RefreshCw className={refreshing || query.isFetching ? 'animate-spin' : ''} />
          </Button>
        </div>
      </header>
      <main className="min-h-0 flex-1 overflow-y-auto px-4">
        <div className="mx-auto max-w-4xl">
          {query.error ? (
            <Alert role="alert" className="mt-4">
              {errorMessage(query.error)}
            </Alert>
          ) : query.isPending ? (
            <p role="status" className="py-10 text-center text-sm text-ink-3">
              正在读取教务通知…
            </p>
          ) : !items.length ? (
            <EmptyState title={text.trim() ? '没有匹配的通知' : '暂无通知'} />
          ) : null}
          <ul className="divide-y divide-line">
            {items.map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  className="flex w-full items-start gap-3 rounded-control px-2 py-4 text-left hover:bg-hover"
                  onClick={() => void read(item.id)}
                >
                  <span
                    className={
                      'mt-2 size-1.5 shrink-0 rounded-full ' +
                      (item.readAt ? 'bg-transparent' : 'bg-accent')
                    }
                    aria-label={item.readAt ? '已读' : '未读'}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                      <span className={item.readAt ? 'font-medium text-ink-2' : 'font-semibold'}>
                        {item.title}
                      </span>
                      <time
                        className="shrink-0 text-xs tabular-nums text-ink-3"
                        dateTime={item.createdAt}
                      >
                        {date.format(new Date(item.createdAt))}
                      </time>
                    </span>
                    {item.body ? (
                      <span className="mt-1.5 line-clamp-2 text-sm leading-relaxed text-ink-3">
                        {item.body}
                      </span>
                    ) : null}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      </main>
    </div>
  );
}
void ready.then(({ params, backend }) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  });
  const target = z.object({ noticeId }).safeParse(params);
  const media = matchMedia('(prefers-color-scheme: dark)');
  const theme = () => document.documentElement.classList.toggle('dark', media.matches);
  theme();
  media.addEventListener('change', theme);
  backend.subscribe('notices', (items) => client.setQueryData(key, items));
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <Notices initial={target.success ? target.data.noticeId : null} />
        <Toaster />
      </QueryClientProvider>
    </StrictMode>,
  );
});
