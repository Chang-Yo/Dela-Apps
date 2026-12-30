import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ready } from '@dela-agent/sdk/client';
import { Toaster } from '../../../../shared/feedback';
import { z } from 'zod';
import type { ShuiyuanNotificationItem } from '../contract';
import { openTopic, restoreReadMarks } from './store';
import { openPost } from './use-shuiyuan';
import { handleMediaReleased } from './ShuiyuanHtmlBody';
import { ShuiyuanView } from './ShuiyuanView';
import { applyTheme } from '../../../../shared/theme';
import './style.css';

const id = z.int().positive();
const target = z.union([
  z.object({ topicId: id, postNumber: id.optional() }),
  z.object({ postId: id }),
]);
const client = new QueryClient({
  defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
});
void ready.then(async ({ params, host, backend }) => {
  applyTheme();
  await restoreReadMarks(host.storage);
  const location = target.safeParse(params);
  if (location.success) {
    if ('postId' in location.data) openPost(location.data.postId);
    else openTopic(location.data.topicId, location.data.postNumber);
  }
  backend.subscribe('notificationsRead', (data) => {
    const { id } = z.object({ id: z.string().nullable() }).parse(data);
    client.setQueryData<ShuiyuanNotificationItem[]>(['shuiyuan', 'notifications'], (items) =>
      items?.map((item) =>
        id === null || String(item.id) === id ? { ...item, read: true } : item,
      ),
    );
    void client.invalidateQueries({ queryKey: ['shuiyuan', 'counts'] });
  });
  backend.subscribe('mediaReleased', (data) => {
    handleMediaReleased(client, data);
  });
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <ShuiyuanView />
        <Toaster />
      </QueryClientProvider>
    </StrictMode>,
  );
});
