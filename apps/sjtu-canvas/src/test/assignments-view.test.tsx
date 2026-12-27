// @vitest-environment jsdom
import type { PageContext } from '@dela-agent/sdk/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AssignmentQueryInput,
  AssignmentQueryResult,
  AssignmentScopeSummary,
  CanvasAssignmentSummary,
  CanvasPage,
  CanvasState,
} from '../contract';
import { CanvasView } from '../view/CanvasView';

// 启用 React 19 act 测试环境标记，避免控制台警告
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BASE_NOW = Date.parse('2026-12-27T04:00:00Z'); // 上海 2026-12-27 12:00:00

function makeSummary(overrides: Partial<CanvasAssignmentSummary> = {}): CanvasAssignmentSummary {
  const id = overrides.assignmentId ?? 101;
  const courseId = overrides.courseId ?? 1;
  return {
    externalId: `${courseId}:${id}`,
    assignmentId: id,
    sourceId: `canvas-assignment:${id}`,
    title: `测试作业 ${id}`,
    time: { kind: 'due', at: '2026-12-27T15:59:59Z' },
    dueAt: '2026-12-27T15:59:59Z',
    dueAtInvalid: false,
    status: 'open',
    statusLabel: '未完成',
    completedAt: null,
    url: `https://oc.sjtu.edu.cn/courses/${courseId}/assignments/${id}`,
    createdAt: '2026-12-01T00:00:00Z',
    courseId,
    course: `课程 ${courseId}`,
    syncedAt: '2026-12-27T02:00:00Z',
    ...overrides,
  };
}

function makeScope(overrides: Partial<AssignmentScopeSummary> = {}): AssignmentScopeSummary {
  return {
    status: 'confirmed',
    requestedScope: 'currentTerm',
    selectedTermKey: 'id:202601',
    selectedTermId: 202601,
    selectedTermName: '2026-2027 Fall',
    rosterFetchedAt: '2026-12-27T02:00:00Z',
    rosterError: null,
    rosterStale: false,
    targetCourseIds: [1, 2],
    candidateTerms: [
      {
        key: 'id:202601',
        termId: 202601,
        name: '2026-2027 Fall',
        startAt: '2026-09-01T00:00:00Z',
        endAt: '2027-02-01T00:00:00Z',
        courseIds: [1, 2],
        status: 'active',
      },
    ],
    unverifiedTermCourseIds: [],
    lastFullSyncAt: '2026-12-27T02:00:00Z',
    courses: [
      {
        courseId: 1,
        courseName: '课程 1',
        termKey: 'id:202601',
        lastAttemptAt: '2026-12-27T02:00:00Z',
        lastSuccessAt: '2026-12-27T02:00:00Z',
        lastError: null,
        hasCache: true,
        cachedCount: 1,
        emptyConfirmed: false,
      },
      {
        courseId: 2,
        courseName: '课程 2',
        termKey: 'id:202601',
        lastAttemptAt: '2026-12-27T02:00:00Z',
        lastSuccessAt: '2026-12-27T02:00:00Z',
        lastError: null,
        hasCache: true,
        cachedCount: 1,
        emptyConfirmed: false,
      },
    ],
    ...overrides,
  };
}

function makeCanvasState(): CanvasState {
  return {
    connected: true,
    syncedAt: '2026-12-27T02:00:00Z',
    courses: [
      {
        id: 1,
        name: '课程 1',
        term: '2026-2027 Fall',
        termId: 202601,
        code: 'CS101',
        syncedAt: '2026-12-27T02:00:00Z',
        error: null,
      },
    ],
    items: [
      {
        id: '1:assignments',
        parentId: null,
        courseId: 1,
        name: '作业',
        kind: 'folder',
        sourceId: null,
      },
      {
        id: 'canvas-assignment:101',
        parentId: '1:assignments',
        courseId: 1,
        name: '测试作业 101',
        kind: 'assignment',
        sourceId: 'canvas-assignment:101',
        dueAt: '2026-12-27T15:59:59Z',
        statusLabel: '未完成',
      },
    ],
  };
}

function createMockApi({
  params = {},
  onCall,
}: {
  params?: Record<string, unknown>;
  onCall: (method: string, input?: unknown) => Promise<unknown>;
}) {
  const callSpy = vi.fn(onCall);
  const api = {
    params,
    backend: {
      call: callSpy,
      subscribe: vi.fn(() => () => {}),
    },
  } as unknown as PageContext;
  return { api, callSpy };
}

let fakeClockTimers = false;

async function flushMicrotasks(times = 5) {
  for (let i = 0; i < times; i++) {
    await act(async () => {
      if (fakeClockTimers) {
        // A13 启用假 setTimeout 时推进 0ms，让 TanStack Query 通知队列按预期派发
        await vi.advanceTimersByTimeAsync(0);
      } else {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
      await Promise.resolve();
    });
  }
}

describe('AssignmentsView 与 CanvasView 集成测试（PR 2）', () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    // 非时钟推进用例仅伪造 Date，保持真实事件循环定时器，避免干扰 TanStack Query 通知调度
    fakeClockTimers = false;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(BASE_NOW);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false, refetchOnWindowFocus: false, staleTime: Infinity },
      },
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    queryClient.clear();
    container.remove();
    fakeClockTimers = false;
    vi.useRealTimers();
  });

  async function renderView(api: PageContext) {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <CanvasView api={api} />
        </QueryClientProvider>,
      );
    });
    await flushMicrotasks();
  }

  function findButtonByText(text: string): HTMLButtonElement {
    const btn = Array.from(container.querySelectorAll('button')).find((el) =>
      el.textContent?.includes(text),
    );
    if (!btn) {
      throw new Error(`未找到包含文本「${text}」的按钮。当前页面文本：${container.textContent}`);
    }
    return btn;
  }

  async function click(el: HTMLElement) {
    await act(async () => {
      el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    await flushMicrotasks();
  }

  it('B11：默认停留在课程资料页，深链接直达对应详情而不被作业页劫持', async () => {
    const state = makeCanvasState();
    const { api, callSpy } = createMockApi({
      params: { courseId: 1, sourceId: 'canvas-assignment:101' },
      onCall: async (method) => {
        if (method === 'state') return state;
        if (method === 'initialize') return null;
        if (method === 'page') {
          return {
            title: '测试作业 101',
            text: '<p>正文内容</p>',
            dueAt: '2026-12-27T15:59:59Z',
            url: 'https://oc.sjtu.edu.cn/courses/1/assignments/101',
          } satisfies CanvasPage;
        }
        return null;
      },
    });

    await renderView(api);
    await vi.waitFor(async () => {
      await flushMicrotasks(1);
      expect(container.textContent).toContain('测试作业 101');
      expect(container.textContent).toContain('正文内容');
    });
    // 默认未切到作业页时不应发起 assignmentsQuery
    expect(callSpy.mock.calls.some(([m]) => m === 'assignmentsQuery')).toBe(false);
  });

  it('多页拉取、A09 详情 dueAt=null 不回退旧日期、A14 返回恢复筛选/滚动/焦点及 Escape 返回', async () => {
    const state = makeCanvasState();
    const item1 = makeSummary({
      assignmentId: 101,
      title: '即将截止实验',
      dueAt: '2026-12-27T15:59:59Z',
      time: { kind: 'due', at: '2026-12-27T15:59:59Z' },
    });
    const item2 = makeSummary({
      assignmentId: 102,
      courseId: 2,
      course: '课程 2',
      title: '第二页作业',
      dueAt: '2026-12-29T15:59:59Z',
      time: { kind: 'due', at: '2026-12-29T15:59:59Z' },
    });

    const { api, callSpy } = createMockApi({
      onCall: async (method, input) => {
        if (method === 'state') return state;
        if (method === 'initialize') return null;
        if (method === 'assignmentsSyncStatus') return null;
        if (method === 'assignmentsQuery') {
          const query = (input ?? {}) as AssignmentQueryInput;
          // 模拟两页分页：第一页返回 nextOffset: 1，第二页返回 null
          if ((query.offset ?? 0) === 0) {
            return {
              items: [item1],
              total: 2,
              nextOffset: 1,
              scope: makeScope(),
            } satisfies AssignmentQueryResult;
          }
          return {
            items: [item2],
            total: 2,
            nextOffset: null,
            scope: makeScope(),
          } satisfies AssignmentQueryResult;
        }
        if (method === 'page') {
          // 模拟服务端已显式取消截止日期（dueAt: null），验证详情页不会回退到列表旧时间
          return {
            title: '即将截止实验',
            text: '<p>已取消截止日期的作业说明</p>',
            dueAt: null,
            url: 'https://oc.sjtu.edu.cn/courses/1/assignments/101',
          } satisfies CanvasPage;
        }
        return null;
      },
    });

    await renderView(api);
    await click(findButtonByText('作业'));

    // 确认已自动跟随 nextOffset 拼接两页且列表不含正文 HTML
    const queryCalls = callSpy.mock.calls.filter(([m]) => m === 'assignmentsQuery');
    expect(queryCalls).toHaveLength(2);
    expect(container.textContent).toContain('即将截止实验');
    expect(container.textContent).toContain('第二页作业');
    expect(container.textContent).not.toContain('已取消截止日期的作业说明');

    // 模拟滚动位置后点击第一项进入详情
    const scroller = container.querySelector('.overflow-y-auto') as HTMLDivElement;
    Object.defineProperty(scroller, 'scrollTop', { value: 240, writable: true });
    const rowBtn = container.querySelector(
      'button[data-assignment-id="1:101"]',
    ) as HTMLButtonElement;
    await click(rowBtn);

    // A09：服务端返回 dueAt: null 时详情必须显示「无截止日期」，绝不回退到 2026-12-27 23:59:59
    expect(container.textContent).toContain('无截止日期');
    expect(container.textContent).not.toContain('2026-12-27 23:59:59');
    expect(container.textContent).toContain('已取消截止日期的作业说明');

    // A14：按 Escape 返回列表并恢复滚动位置与焦点
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await flushMicrotasks();

    const restoredScroller = container.querySelector('.overflow-y-auto') as HTMLDivElement;
    const restoredBtn = container.querySelector(
      'button[data-assignment-id="1:101"]',
    ) as HTMLButtonElement;
    expect(restoredScroller.scrollTop).toBe(240);
    expect(document.activeElement).toBe(restoredBtn);
  });

  it('A04 / A19 / A08：部分失败可按失败课程重试，多学期歧义可显式选择，详情失败仍保留原站入口', async () => {
    const state = makeCanvasState();
    let mode: 'partial' | 'ambiguous' = 'ambiguous';

    const { api, callSpy } = createMockApi({
      onCall: async (method, input) => {
        if (method === 'state') return state;
        if (method === 'initialize') return null;
        if (method === 'assignmentsSyncStatus') return null;
        if (method === 'assignmentsQuery') {
          const q = (input ?? {}) as AssignmentQueryInput;
          if (q.termId === 202601 || q.termKey === 'id:202601') mode = 'partial';
          if (mode === 'ambiguous') {
            return {
              items: [],
              total: 0,
              nextOffset: null,
              scope: makeScope({
                status: 'ambiguous',
                targetCourseIds: [],
                candidateTerms: [
                  {
                    key: 'id:202601',
                    termId: 202601,
                    name: '2026-2027 Fall',
                    startAt: null,
                    endAt: null,
                    courseIds: [1, 2],
                    status: 'undated',
                  },
                  {
                    key: 'id:202602',
                    termId: 202602,
                    name: '2026-2027 Spring',
                    startAt: null,
                    endAt: null,
                    courseIds: [3],
                    status: 'undated',
                  },
                ],
              }),
            } satisfies AssignmentQueryResult;
          }
          return {
            items: [makeSummary({ assignmentId: 201, title: '可降级作业' })],
            total: 1,
            nextOffset: null,
            scope: makeScope({
              lastFullSyncAt: null,
              courses: [
                {
                  courseId: 1,
                  courseName: '课程 1',
                  termKey: 'id:202601',
                  lastAttemptAt: '2026-12-27T02:00:00Z',
                  lastSuccessAt: '2026-12-27T02:00:00Z',
                  lastError: null,
                  hasCache: true,
                  cachedCount: 1,
                  emptyConfirmed: false,
                },
                {
                  courseId: 2,
                  courseName: '课程 2',
                  termKey: 'id:202601',
                  lastAttemptAt: '2026-12-27T02:00:00Z',
                  lastSuccessAt: null,
                  lastError: '503',
                  hasCache: false,
                  cachedCount: 0,
                  emptyConfirmed: false,
                },
              ],
            }),
          } satisfies AssignmentQueryResult;
        }
        if (method === 'page') {
          throw new Error('离线无法读取正文');
        }
        return null;
      },
    });

    await renderView(api);
    await click(findButtonByText('作业'));

    // A19：歧义时不猜学期，展示显式选择按钮
    expect(container.textContent).toContain('存在多个候选学期');
    await click(findButtonByText('选择「2026-2027 Fall」'));

    // A04：展示失败课程名称并只针对失败课程 ID=[2] 发起重试
    expect(container.textContent).toContain('部分课程失败');
    await click(findButtonByText('重试失败课程'));
    expect(callSpy).toHaveBeenCalledWith('assignmentsRefresh', { courseIds: [2] });

    // A08：详情读取失败仍展示「在 Canvas 中打开」与重试读取正文按钮
    const rowBtn = container.querySelector(
      'button[data-assignment-id="1:201"]',
    ) as HTMLButtonElement;
    await click(rowBtn);
    expect(container.textContent).toContain('离线无法读取正文');
    expect(container.textContent).toContain('在 Canvas 中打开');
    expect(container.textContent).toContain('重试读取正文');
  });

  it('A13：本地时钟推进跨过截止时刻时自动重分组，且不触发任何额外网络请求', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(BASE_NOW);
    fakeClockTimers = true;
    const state = makeCanvasState();
    const soonItem = makeSummary({
      assignmentId: 301,
      title: '两秒后截止',
      dueAt: '2026-12-27T04:00:02Z',
      time: { kind: 'due', at: '2026-12-27T04:00:02Z' },
    });

    const { api, callSpy } = createMockApi({
      onCall: async (method) => {
        if (method === 'state') return state;
        if (method === 'initialize') return null;
        if (method === 'assignmentsSyncStatus') return null;
        if (method === 'assignmentsQuery') {
          return {
            items: [soonItem],
            total: 1,
            nextOffset: null,
            scope: makeScope(),
          } satisfies AssignmentQueryResult;
        }
        return null;
      },
    });

    await renderView(api);
    await click(findButtonByText('作业'));
    expect(container.textContent).toContain('今天截止');
    expect(container.textContent).not.toContain('有 1 项作业已过截止时间');

    const callCountBefore = callSpy.mock.calls.length;
    await act(async () => {
      vi.advanceTimersByTime(2500);
    });
    await flushMicrotasks();

    // 已经自动迁移至「已过截止」且零额外请求
    expect(container.textContent).toContain('有 1 项作业已过截止时间');
    expect(callSpy.mock.calls.length).toBe(callCountBefore);
  });

  it('A11：断开连接后立即清除作业查询缓存并退出作业视图', async () => {
    const state = makeCanvasState();
    const { api } = createMockApi({
      onCall: async (method) => {
        if (method === 'state') return state;
        if (method === 'initialize') return null;
        if (method === 'assignmentsSyncStatus') return null;
        if (method === 'assignmentsQuery') {
          return {
            items: [makeSummary({ assignmentId: 401, title: '旧账号秘密作业' })],
            total: 1,
            nextOffset: null,
            scope: makeScope(),
          } satisfies AssignmentQueryResult;
        }
        if (method === 'disconnect') {
          return { connected: false, syncedAt: null, courses: [], items: [] } satisfies CanvasState;
        }
        return null;
      },
    });

    await renderView(api);
    await click(findButtonByText('作业'));
    expect(container.textContent).toContain('旧账号秘密作业');

    // 打开连接管理弹窗 -> 点击断开连接 -> 确认断开
    const manageBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="管理 Canvas 连接"]',
    )!;
    await click(manageBtn);
    const disconnectBtns = Array.from(document.body.querySelectorAll('button')).filter((el) =>
      el.textContent?.includes('断开连接'),
    );
    await click(disconnectBtns[0]!);
    const confirmBtns = Array.from(document.body.querySelectorAll('button')).filter((el) =>
      el.textContent?.includes('断开连接'),
    );
    await click(confirmBtns.at(-1)!);

    expect(container.textContent).not.toContain('旧账号秘密作业');
    expect(
      queryClient.getQueryData(['canvas', 'assignments', { scope: 'currentTerm' }]),
    ).toBeUndefined();
  });

  it('P1-2：详情保持打开时收到刷新事件立即更新标题、已提交、提交时间、重交与取消截止，不混用新旧快照', async () => {
    const state = makeCanvasState();
    const listeners = new Map<string, Set<(data: unknown) => void>>();
    const emit = async (event: string, data?: unknown) => {
      await act(async () => {
        for (const fn of listeners.get(event) ?? []) fn(data);
      });
      await flushMicrotasks();
    };

    let currentItem = makeSummary({
      assignmentId: 501,
      title: '旧标题',
      status: 'open',
      statusLabel: '未完成',
      completedAt: null,
      dueAt: '2026-12-28T15:59:59Z',
      time: { kind: 'due', at: '2026-12-28T15:59:59Z' },
      updatedAt: '2026-12-27T01:00:00Z',
    });
    let currentPage: CanvasPage = {
      title: '旧标题',
      text: '<p>初始说明</p>',
      dueAt: '2026-12-28T15:59:59Z',
      updatedAt: '2026-12-27T01:00:00Z',
      url: 'https://oc.sjtu.edu.cn/courses/1/assignments/501',
    };

    const callSpy = vi.fn(async (method: string) => {
      if (method === 'state') return state;
      if (method === 'initialize') return null;
      if (method === 'assignmentsSyncStatus') return null;
      if (method === 'assignmentsQuery') {
        return {
          items: [currentItem],
          total: 1,
          nextOffset: null,
          scope: makeScope(),
        } satisfies AssignmentQueryResult;
      }
      if (method === 'page') return currentPage;
      return null;
    });
    const api = {
      params: {},
      backend: {
        call: callSpy,
        subscribe: vi.fn((event: string, handler: (data: unknown) => void) => {
          const set = listeners.get(event) ?? new Set();
          set.add(handler);
          listeners.set(event, set);
          return () => set.delete(handler);
        }),
      },
    } as unknown as PageContext;

    await renderView(api);
    await click(findButtonByText('作业'));
    await click(container.querySelector('button[data-assignment-id="1:501"]')!);
    expect(container.textContent).toContain('旧标题');
    expect(container.textContent).toContain('未完成');

    // 不关闭详情，模拟同一作业改标题、变为已提交、写入 completedAt 并取消截止（先更新 assignmentsQuery，page 仍滞后）
    currentItem = makeSummary({
      assignmentId: 501,
      title: '新标题已提交',
      status: 'done',
      statusLabel: '已提交',
      completedAt: '2026-12-27T03:30:00Z',
      dueAt: null,
      time: null,
      updatedAt: '2026-12-27T03:35:00Z',
    });
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['canvas', 'assignments'] });
    });
    await emit('assignmentsSync', null);

    expect(container.textContent).toContain('新标题已提交');
    expect(container.textContent).toContain('已提交');
    expect(container.textContent).toContain('2026-12-27 11:30:00');
    expect(container.textContent).toContain('无截止日期');

    // 模拟被要求重交
    currentItem = makeSummary({
      assignmentId: 501,
      title: '新标题需重交',
      status: 'open',
      statusLabel: '需重新提交',
      completedAt: '2026-12-27T03:30:00Z',
      redoRequest: true,
      dueAt: '2026-12-30T15:59:59Z',
      time: { kind: 'due', at: '2026-12-30T15:59:59Z' },
      updatedAt: '2026-12-27T04:00:00Z',
    });
    currentPage = { ...currentPage, title: '旧标题', updatedAt: '2026-12-27T01:00:00Z' };
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['canvas', 'assignments'] });
    });
    await flushMicrotasks();
    expect(container.textContent).toContain('新标题需重交');
    expect(container.textContent).toContain('需重新提交');
  });

  it('P1-2 历史态与焦点回退：作业被移出当前范围时展示历史警示且不冒充当前作业，返回时焦点回退', async () => {
    const state = makeCanvasState();
    let removed = false;
    const api = {
      params: {},
      backend: {
        call: vi.fn(async (method: string) => {
          if (method === 'state') return state;
          if (method === 'initialize') return null;
          if (method === 'assignmentsSyncStatus') return null;
          if (method === 'assignmentsQuery') {
            return {
              items: removed
                ? [makeSummary({ assignmentId: 602, title: '剩余作业' })]
                : [
                    makeSummary({ assignmentId: 601, title: '将被移除作业' }),
                    makeSummary({ assignmentId: 602, title: '剩余作业' }),
                  ],
              total: removed ? 1 : 2,
              nextOffset: null,
              scope: makeScope(),
            } satisfies AssignmentQueryResult;
          }
          if (method === 'page') {
            return {
              title: '将被移除作业',
              text: '<p>历史正文</p>',
              dueAt: null,
              url: 'https://oc.sjtu.edu.cn/courses/1/assignments/601',
            } satisfies CanvasPage;
          }
          return null;
        }),
        subscribe: vi.fn(() => () => {}),
      },
    } as unknown as PageContext;

    await renderView(api);
    await click(findButtonByText('作业'));
    await click(container.querySelector('button[data-assignment-id="1:601"]')!);
    expect(container.textContent).toContain('将被移除作业');

    removed = true;
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['canvas', 'assignments'] });
    });
    await flushMicrotasks();
    expect(container.textContent).toContain('已移出当前作业范围');

    await click(findButtonByText('返回作业列表'));
    expect(document.activeElement).not.toBe(document.body);
  });

  it('P1-3 UI 与 P2-3 UI：未核对课程补拉入口、无数值 termId 学期手选及 P2-4 异常日期显示', async () => {
    const state = makeCanvasState();
    let selectedKey: string | null = null;
    let c2Checked = false;

    const callSpy = vi.fn(async (method: string, input?: unknown) => {
      if (method === 'state') return state;
      if (method === 'initialize') return null;
      if (method === 'assignmentsSyncStatus') return null;
      if (method === 'assignmentsQuery') {
        const q = (input ?? {}) as Record<string, unknown>;
        selectedKey = (q.termKey as string | undefined) ?? null;
        if (!selectedKey) {
          return {
            items: [],
            total: 0,
            nextOffset: null,
            scope: makeScope({
              status: 'ambiguous',
              targetCourseIds: [],
              candidateTerms: [
                {
                  key: 'name:学期 A',
                  termId: null,
                  name: '学期 A',
                  startAt: null,
                  endAt: null,
                  courseIds: [1, 2],
                  status: 'undated',
                },
                {
                  key: 'name:学期 B',
                  termId: null,
                  name: '学期 B',
                  startAt: null,
                  endAt: null,
                  courseIds: [3],
                  status: 'undated',
                },
              ],
            }),
          } satisfies AssignmentQueryResult;
        }
        return {
          items: [
            makeSummary({
              assignmentId: 701,
              title: '损坏日期作业',
              dueAt: null,
              time: null,
              dueAtInvalid: true,
            }),
          ],
          total: 1,
          nextOffset: null,
          scope: makeScope({
            selectedTermKey: selectedKey,
            selectedTermId: null,
            selectedTermName: selectedKey === 'name:学期 A' ? '学期 A' : '学期 B',
            targetCourseIds: [1, 2],
            lastFullSyncAt: null,
            courses: [
              {
                courseId: 1,
                courseName: '课程 1',
                termKey: 'name:学期 A',
                lastAttemptAt: '2026-12-27T02:00:00Z',
                lastSuccessAt: '2026-12-27T02:00:00Z',
                lastError: null,
                hasCache: true,
                cachedCount: 1,
                emptyConfirmed: false,
              },
              {
                courseId: 2,
                courseName: '未核对课程 2',
                termKey: 'name:学期 A',
                lastAttemptAt: c2Checked ? '2026-12-27T02:05:00Z' : null,
                lastSuccessAt: c2Checked ? '2026-12-27T02:05:00Z' : null,
                lastError: null,
                hasCache: c2Checked,
                cachedCount: 0,
                emptyConfirmed: c2Checked,
              },
            ],
          }),
        } satisfies AssignmentQueryResult;
      }
      if (method === 'page') {
        return {
          title: '损坏日期作业',
          text: '<p>内容</p>',
          dueAt: 'not-a-valid-date',
          url: 'https://oc.sjtu.edu.cn/courses/1/assignments/701',
        } satisfies CanvasPage;
      }
      return null;
    });
    const api = {
      params: {},
      backend: { call: callSpy, subscribe: vi.fn(() => () => {}) },
    } as unknown as PageContext;

    await renderView(api);
    await click(findButtonByText('作业'));

    // P2-3：无数值 termId 学期仍可显式点击选择
    await click(findButtonByText('选择「学期 A」'));
    expect(callSpy).toHaveBeenCalledWith(
      'assignmentsQuery',
      expect.objectContaining({ scope: 'currentTerm', termKey: 'name:学期 A' }),
    );

    // P1-3：明确显示已核对 1/2 并列出未核对课程 2 与补拉按钮
    expect(container.textContent).toContain('1/2');
    expect(container.textContent).toContain('未核对课程 2');
    await click(findButtonByText('补拉未核对课程'));
    expect(callSpy).toHaveBeenCalledWith('assignmentsRefresh', { courseIds: [2] });
    c2Checked = true;
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['canvas', 'assignments'] });
    });
    await flushMicrotasks();
    expect(container.textContent).toContain('已覆盖 2 门课程');

    // P2-4：详情中损坏日期必须显示「截止日期异常」，不得出现「截止 （北京时间）」
    await click(container.querySelector('button[data-assignment-id="1:701"]')!);
    expect(container.textContent).toContain('截止日期异常');
    expect(container.textContent).not.toContain('截止 （北京时间）');
  });
});
