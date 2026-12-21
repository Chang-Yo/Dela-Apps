import { ready } from '@dela-agent/sdk/client';
import { Toaster } from '@dela-agent/ui/toast';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { JCourseView } from './JCourseView';
import './style.css';

const client = new QueryClient({
  defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, staleTime: 5 * 60_000 } },
});
void ready.then((api) => {
  const media = matchMedia('(prefers-color-scheme: dark)');
  const theme = () => document.documentElement.classList.toggle('dark', media.matches);
  theme();
  media.addEventListener('change', theme);
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <JCourseView api={api} />
        <Toaster />
      </QueryClientProvider>
    </StrictMode>,
  );
});
