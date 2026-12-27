import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ready } from '@dela-agent/sdk/client';
import { Toaster, showToast } from '../../../../shared/feedback';
import { CanvasView } from './CanvasView';
import { applyTheme } from '../../../../shared/theme';
import './style.css';

/** 创建 Canvas 应用的 React Query 客户端（保留生产缓存策略供入口与集成测试共用）。 */
export function createCanvasQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, staleTime: Infinity } },
  });
}

/** 注册生产事件订阅：state 变更失效课程与详情查询，assignmentsSync 终态失效作业摘要与详情缓存。 */
export function subscribeCanvasEvents(
  api: Parameters<typeof CanvasView>[0]['api'],
  client: QueryClient,
) {
  const unsubs = [
    api.backend.subscribe('state', () => {
      void client.invalidateQueries({ queryKey: ['canvas'] });
    }),
    api.backend.subscribe('sync', (data) => client.setQueryData(['sync'], data)),
    // 订阅作业后台刷新进度事件：结束（null）或失败（error）时主动失效作业列表与已打开详情缓存（P1-2）。
    api.backend.subscribe('assignmentsSync', (data) => {
      client.setQueryData(['assignmentsSync'], data);
      const isTerminal =
        data === null ||
        (data !== null && typeof data === 'object' && 'stage' in data && data.stage === 'error');
      if (isTerminal) {
        void client.invalidateQueries({ queryKey: ['canvas', 'assignments'] });
        void client.invalidateQueries({ queryKey: ['canvas', 'page'] });
      }
    }),
    api.backend.subscribe('export', (data) => {
      client.setQueryData(['export'], data);
      if (data && typeof data === 'object' && 'stage' in data && data.stage === 'done') {
        showToast({ tone: 'success', title: '课件导出结束，可在批量导出中查看结果' });
      }
    }),
  ];
  return () => {
    for (const unsub of unsubs) {
      if (typeof unsub === 'function') unsub();
    }
  };
}

/** 挂载 Canvas 应用并返回显式清理函数（卸载 React 根节点并取消全部订阅）。 */
export function mountCanvasApp(api: Parameters<typeof CanvasView>[0]['api'], container: Element) {
  const appClient = createCanvasQueryClient();
  const unsubscribe = subscribeCanvasEvents(api, appClient);
  const root = createRoot(container);
  root.render(
    <StrictMode>
      <QueryClientProvider client={appClient}>
        <CanvasView api={api} />
        <Toaster />
      </QueryClientProvider>
    </StrictMode>,
  );
  return {
    client: appClient,
    unmount: () => {
      unsubscribe();
      root.unmount();
      appClient.clear();
    },
  };
}

let activeMount: ReturnType<typeof mountCanvasApp> | null = null;

/** 供集成测试清理生产入口挂载状态（卸载根节点并取消订阅，避免跨用例残留）。 */
export function unmountCanvasApp() {
  activeMount?.unmount();
  activeMount = null;
}

void ready.then((api) => {
  applyTheme();
  const container = document.getElementById('root');
  if (!container) return;
  activeMount?.unmount();
  activeMount = mountCanvasApp(api, container);
});
