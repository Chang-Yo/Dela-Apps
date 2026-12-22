import { Item } from '@kynthos/ui/Item';
import { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query';
import { ready } from '@dela-agent/sdk/client';
import { Button } from '@kynthos/ui/Button';
import { SearchInput } from '@kynthos/ui/SearchInput';
import { Toaster, showToast } from '../../../../shared/feedback';
import { EmptyState } from '@kynthos/ui/EmptyState';
import { Alert } from '@kynthos/ui/Alert';
import { CheckCheck, RefreshCw } from 'lucide-react';
import { z } from 'zod';
import { noticeId, filterNotices } from '../contract';
import { JwcNoticeView } from './JwcNoticeView';
import { jwcClient, errorMessage } from './client';
import { applyTheme } from '../../../../shared/theme';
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
      showToast({ tone: 'danger', title: '刷新通知失败', description: errorMessage(error) });
    } finally {
      setRefreshing(false);
    }
  };
  const read = async (id: string | null) => {
    if (id) setReading(id);
    try {
      await jwcClient.read(id);
    } catch (error) {
      showToast({ tone: 'danger', title: '标记已读失败', description: errorMessage(error) });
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
              <Item
                as="li"
                key={item.id}
                density="spacious"
                align="start"
                onClick={() => void read(item.id)}
                label={
                  <span className="flex items-start gap-3">
                    <span
                      className={
                        'mt-2 size-1.5 shrink-0 rounded-full ' +
                        (item.readAt ? 'bg-transparent' : 'bg-accent')
                      }
                      aria-label={item.readAt ? '已读' : '未读'}
                    />
                    <span className="flex min-w-0 flex-1 flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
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
                  </span>
                }
                description={
                  item.body && (
                    <span className="mt-1.5 ml-4.5 line-clamp-2 text-sm leading-relaxed">
                      {item.body}
                    </span>
                  )
                }
              />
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
  applyTheme();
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
