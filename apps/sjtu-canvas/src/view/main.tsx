import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ready } from '@dela-agent/sdk/client';
import { Toaster, showToast } from '@dela-agent/ui/toast';
import { CanvasView } from './CanvasView';
import './style.css';

const client = new QueryClient({
  defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, staleTime: Infinity } },
});
void ready.then((api) => {
  const media = matchMedia('(prefers-color-scheme: dark)');
  const theme = () => document.documentElement.classList.toggle('dark', media.matches);
  theme();
  media.addEventListener('change', theme);
  api.backend.subscribe('state', () => {
    void client.invalidateQueries({ queryKey: ['canvas'] });
  });
  api.backend.subscribe('sync', (data) => client.setQueryData(['sync'], data));
  api.backend.subscribe('export', (data) => {
    client.setQueryData(['export'], data);
    if (data && typeof data === 'object' && 'stage' in data && data.stage === 'done') {
      showToast({ variant: 'success', title: '课件导出结束，可在批量导出中查看结果' });
    }
  });
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <CanvasView api={api} />
        <Toaster />
      </QueryClientProvider>
    </StrictMode>,
  );
});
