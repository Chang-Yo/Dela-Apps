import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ready } from '@dela-agent/sdk/client';
import { Toaster } from '@dela-agent/ui/toast';
import { Tooltip } from 'radix-ui';
import { z } from 'zod';
import { PanView } from './PanView';
import type { PanState } from '../contract';
import './style.css';

const client = new QueryClient({
  defaultOptions: { queries: { retry: false, staleTime: Infinity, refetchOnWindowFocus: false } },
});
void ready.then((api) => {
  const media = matchMedia('(prefers-color-scheme: dark)');
  const theme = () => document.documentElement.classList.toggle('dark', media.matches);
  theme();
  media.addEventListener('change', theme);
  api.backend.subscribe('state', (value) => {
    const state = value as PanState;
    client.setQueryData(['pan', 'state'], state);
    if (!state.busy) void client.invalidateQueries({ queryKey: ['pan', 'projects'] });
  });
  const target = z.object({ projectId: z.string() }).safeParse(api.params).data;
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <Tooltip.Provider>
          <PanView projectId={target?.projectId} />
          <Toaster />
        </Tooltip.Provider>
      </QueryClientProvider>
    </StrictMode>,
  );
});
