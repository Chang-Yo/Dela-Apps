import { ready } from '@dela-agent/sdk/client';
import { Toaster } from '../../../../shared/feedback';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { JCourseView } from './JCourseView';
import { applyTheme } from '../../../../shared/theme';
import './style.css';

const client = new QueryClient({
  defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, staleTime: 5 * 60_000 } },
});
void ready.then((api) => {
  applyTheme();
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <JCourseView api={api} />
        <Toaster />
      </QueryClientProvider>
    </StrictMode>,
  );
});
