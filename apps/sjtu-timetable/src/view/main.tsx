import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ready } from '@dela-agent/sdk/client';
import { Toaster } from '../../../../shared/feedback';
import { TimetableView } from './TimetableView';
import { applyTheme } from '../../../../shared/theme';
import './style.css';

const client = new QueryClient({
  defaultOptions: { queries: { retry: false, refetchOnWindowFocus: true } },
});
void ready.then(() => {
  applyTheme();
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <TimetableView />
        <Toaster />
      </QueryClientProvider>
    </StrictMode>,
  );
});
