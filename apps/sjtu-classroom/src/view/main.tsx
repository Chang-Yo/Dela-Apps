import { createRoot } from 'react-dom/client';
import { StrictMode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ready } from '@dela-agent/sdk/client';
import { Toaster, showToast } from '@dela-agent/ui/toast';
import { ClassroomView } from './ClassroomView';
import { useClassroom } from './store';
import { z } from 'zod';
import './style.css';

const client = new QueryClient({
  defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, staleTime: Infinity } },
});
const target = z.object({
  courseId: z.int().positive(),
  videoId: z.int().positive(),
  seconds: z.number().nonnegative(),
});
void ready.then((api) => {
  const location = target.safeParse(api.params);
  if (location.success) {
    const { courseId, videoId, seconds } = location.data;
    useClassroom.getState().selectVideo(courseId, videoId);
    useClassroom.getState().seekTo(videoId, seconds);
  }
  const media = matchMedia('(prefers-color-scheme: dark)');
  const theme = () => document.documentElement.classList.toggle('dark', media.matches);
  theme();
  media.addEventListener('change', theme);
  api.backend.subscribe('downloads', (data) =>
    client.setQueryData(['classroom', 'downloads'], data),
  );
  api.backend.subscribe('downloadEnded', (data) => {
    const result = z.object({ state: z.string(), name: z.string() }).parse(data);
    if (result.state === 'cancelled') return;
    const ok = result.state === 'completed';
    showToast({
      variant: ok ? 'success' : 'error',
      title: ok ? '下载完成' : '下载中断，请检查文件名和网络',
      description: result.name,
    });
  });
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <ClassroomView />
        <Toaster />
      </QueryClientProvider>
    </StrictMode>,
  );
});
