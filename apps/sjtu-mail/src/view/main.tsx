import { createRoot } from 'react-dom/client';
import { StrictMode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ready } from '@dela-agent/sdk/client';
import { Toaster } from '../../../../shared/feedback';
import { z } from 'zod';
import { MailView } from './MailView';
import { draftsKey, mailBoxKey, mailStateKey } from './use-mail';
import type { MailSyncStatus, MailState } from '../contract';
import { applyTheme } from '../../../../shared/theme';
import './style.css';

const client = new QueryClient({
  defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, staleTime: Infinity } },
});
const target = z.object({ messageId: z.int().positive().optional(), draftId: z.uuid().optional() });

void ready.then(async (api) => {
  applyTheme();
  const refresh = () => client.invalidateQueries({ queryKey: mailBoxKey });
  api.backend.subscribe('syncStatus', (data) => {
    const sync = data as MailSyncStatus;
    client.setQueryData<MailState>(mailStateKey, (prev) => prev && { ...prev, sync });
    if (sync.finishedAt) {
      void client.invalidateQueries({ queryKey: mailStateKey });
      void refresh();
    }
  });
  api.backend.subscribe('cacheChanged', () => void refresh());
  api.backend.subscribe(
    'draftsChanged',
    () => void client.invalidateQueries({ queryKey: draftsKey }),
  );
  const openRequest = target.safeParse(api.params).data;
  const collapsed = await api.host.storage.get('foldersCollapsed').catch(() => false);
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <MailView openRequest={openRequest} defaultCollapsed={collapsed === true} />
        <Toaster />
      </QueryClientProvider>
    </StrictMode>,
  );
});
