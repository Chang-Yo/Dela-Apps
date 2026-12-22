import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ready } from '@dela-agent/sdk/client';
import { Toaster } from '../../../../shared/feedback';
import { z } from 'zod';
import { PanView } from './PanView';
import type { PanState } from '../contract';
import { applyTheme } from '../../../../shared/theme';
import './style.css';

const client = new QueryClient({
  defaultOptions: { queries: { retry: false, staleTime: Infinity, refetchOnWindowFocus: false } },
});
void ready.then((api) => {
  applyTheme();
  api.backend.subscribe('state', (value) => {
    const state = value as PanState;
    client.setQueryData(['pan', 'state'], state);
    if (!state.busy) void client.invalidateQueries({ queryKey: ['pan', 'projects'] });
  });
  const target = z.object({ projectId: z.string() }).safeParse(api.params).data;
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <PanView projectId={target?.projectId} />
        <Toaster />
      </QueryClientProvider>
    </StrictMode>,
  );
});
