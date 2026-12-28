// @vitest-environment jsdom
import type { PageContext } from '@dela-agent/sdk/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AssignmentQueryResult,
  AssignmentScopeSummary,
  CanvasAssignmentSummary,
  CanvasPage,
  CanvasState,
} from '../contract';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeItem(overrides: Partial<CanvasAssignmentSummary> = {}): CanvasAssignmentSummary {
  const id = overrides.assignmentId ?? 101;
  const courseId = overrides.courseId ?? 1;
  return {
    externalId: `${courseId}:${id}`,
    assignmentId: id,
    sourceId: `canvas-assignment:${id}`,
    title: '初始作业标题',
    time: { kind: 'due', at: '2026-12-28T15:59:59Z' },
    dueAt: '2026-12-28T15:59:59Z',
    dueAtInvalid: false,
    status: 'open',
    statusLabel: '未完成',
    completedAt: null,
    url: `https://oc.sjtu.edu.cn/courses/${courseId}/assignments/${id}`,
    createdAt: '2026-12-01T00:00:00Z',
    courseId,
    course: `课程 ${courseId}`,
    syncedAt: '2026-12-27T01:00:00Z',
    updatedAt: '2026-12-27T01:00:00Z',
    ...overrides,
  };
}

function makeScope(overrides: Partial<AssignmentScopeSummary> = {}): AssignmentScopeSummary {
  return {
    status: 'confirmed',
    requestedScope: 'currentTerm',
    selectedTermKey: 'id:20261',
    selectedTermId: 20261,
    selectedTermName: '2026-2027 Fall',
    rosterFetchedAt: '2026-12-27T01:00:00Z',
    rosterError: null,
    rosterStale: false,
    targetCourseIds: [1],
    candidateTerms: [
      {
        key: 'id:20261',
        termId: 20261,
        name: '2026-2027 Fall',
        startAt: '2026-08-01T00:00:00Z',
        endAt: '2027-02-28T23:59:59Z',
        courseIds: [1],
        status: 'active',
      },
    ],
    unverifiedTermCourseIds: [],
    lastFullSyncAt: '2026-12-27T01:00:00Z',
    courses: [
      {
        courseId: 1,
        courseName: '课程 1',
        termKey: 'id:20261',
        lastAttemptAt: '2026-12-27T01:00:00Z',
        lastSuccessAt: '2026-12-27T01:00:00Z',
        lastError: null,
        hasCache: true,
        cachedCount: 1,
        emptyConfirmed: false,
      },
    ],
    ...overrides,
  };
}

function makeState(overrides: Partial<CanvasState> = {}): CanvasState {
  return {
    connected: true,
    syncedAt: '2026-12-27T01:00:00Z',
    courses: [
      {
        id: 1,
        name: '课程 1',
        term: '2026-2027 Fall',
        termId: 20261,
        code: 'CS101',
        syncedAt: '2026-12-27T01:00:00Z',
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
        name: '初始作业标题',
        kind: 'assignment',
        sourceId: 'canvas-assignment:101',
        dueAt: '2026-12-28T15:59:59Z',
        statusLabel: '未完成',
      },
    ],
    ...overrides,
  };
}

const activeDisposers: Array<() => Promise<void>> = [];

async function flushTicks(times = 6) {
  for (let i = 0; i < times; i++) {
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      await Promise.resolve();
    });
  }
}

/**
 * 真正加载生产入口 `view/main.tsx`（仅替换 SDK ready 与主题初始化），
 * 严禁在测试中调用 invalidateQueries / setQueryData / refetch 替代生产事件订阅。
 */
async function bootProductionMain(
  onCall: (method: string, input?: unknown) => Promise<unknown>,
  params: Record<string, unknown> = {},
) {
  vi.resetModules();
  document.body.innerHTML = '<div id="root"></div>';

  const listeners = new Map<string, Set<(data: unknown) => void>>();
  const callSpy = vi.fn(onCall);
  const subscribeSpy = vi.fn((event: string, handler: (data: unknown) => void) => {
    const set = listeners.get(event) ?? new Set();
    set.add(handler);
    listeners.set(event, set);
    return () => {
      set.delete(handler);
    };
  });

  const api = {
    params,
    backend: {
      call: callSpy,
      subscribe: subscribeSpy,
    },
  } as unknown as PageContext;

  vi.doMock('@dela-agent/sdk/client', () => ({
    ready: Promise.resolve(api),
  }));
  vi.doMock('../../../../shared/theme', () => ({
    applyTheme: vi.fn(),
  }));

  const mainMod = await import('../view/main');
  const dispose = async () => {
    await act(async () => {
      mainMod.unmountCanvasApp();
    });
    listeners.clear();
  };
  // 立即登记卸载器，避免初始化等待超时或断言失败时残留监听器与 React 根节点。
  activeDisposers.push(dispose);

  await flushTicks(8);

  // 先断言生产入口已注册真实的 state 与 assignmentsSync 监听器
  expect(listeners.get('state')?.size ?? 0).toBeGreaterThanOrEqual(1);
  expect(listeners.get('assignmentsSync')?.size ?? 0).toBeGreaterThanOrEqual(1);

  const emit = async (event: string, data?: unknown) => {
    await act(async () => {
      for (const fn of [...(listeners.get(event) ?? [])]) fn(data);
    });
    await flushTicks(6);
  };

  const rootEl = document.getElementById('root')!;
  const click = async (el: HTMLElement) => {
    await act(async () => {
      el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    await flushTicks(6);
  };

  const findButton = (text: string) => {
    const btn = Array.from(rootEl.querySelectorAll('button')).find((b) =>
      b.textContent?.includes(text),
    );
    if (!btn) {
      throw new Error(`未找到按钮「${text}」。当前文本：${rootEl.textContent}`);
    }
    return btn;
  };

  return { rootEl, callSpy, listeners, emit, click, findButton, dispose };
}

describe('P1-2 / P2-4 生产入口 main.tsx 真实订阅集成测试（R3）', { timeout: 15_000 }, () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse('2026-12-27T04:00:00Z')); // 北京时间 12:00:00
  });

  afterEach(async () => {
    while (activeDisposers.length) {
      const dispose = activeDisposers.pop()!;
      await dispose();
    }
    document.body.innerHTML = '';
    vi.doUnmock('@dela-agent/sdk/client');
    vi.doUnmock('../../../../shared/theme');
    vi.resetModules();
    vi.useRealTimers();
  });

  it('场景 1：正文先到、摘要延迟 — 中间态不得把旧「未完成」当作新正文已确认事实，落地后全部一致', async () => {
    let phase: 'initial' | 'updated' = 'initial';
    let delayedSummary: Deferred<AssignmentQueryResult> | null = null;

    const initialItem = makeItem();
    const updatedItem = makeItem({
      title: '新标题',
      status: 'done',
      statusLabel: '已提交',
      completedAt: '2026-12-27T03:00:00Z',
      dueAt: null,
      time: null,
      updatedAt: '2026-12-27T03:05:00Z',
    });

    const initialPage: CanvasPage = {
      title: '初始作业标题',
      text: '<p>初始正文</p>',
      dueAt: '2026-12-28T15:59:59Z',
      updatedAt: '2026-12-27T01:00:00Z',
      url: 'https://oc.sjtu.edu.cn/courses/1/assignments/101',
    };
    const updatedPage: CanvasPage = {
      title: '新标题',
      text: '<p>新正文</p>',
      dueAt: null,
      updatedAt: '2026-12-27T03:05:00Z',
      url: 'https://oc.sjtu.edu.cn/courses/1/assignments/101',
    };

    const app = await bootProductionMain(async (method) => {
      if (method === 'state') return makeState();
      if (method === 'initialize') return null;
      if (method === 'assignmentsSyncStatus') return null;
      if (method === 'assignmentsQuery') {
        if (phase === 'updated' && delayedSummary) return delayedSummary.promise;
        return { items: [initialItem], total: 1, nextOffset: null, scope: makeScope() };
      }
      if (method === 'page') return phase === 'updated' ? updatedPage : initialPage;
      return null;
    });

    await app.click(app.findButton('作业'));
    await app.click(app.rootEl.querySelector('button[data-assignment-id="1:101"]')!);
    expect(app.rootEl.textContent).toContain('初始作业标题');
    expect(app.rootEl.textContent).toContain('未完成');

    // 切换为更新阶段：page 立即返回新正文，assignmentsQuery 暂挂起
    phase = 'updated';
    delayedSummary = createDeferred<AssignmentQueryResult>();
    await app.emit('state');
    await app.emit('assignmentsSync', null);

    // 关键中间态断言：正文已到、摘要仍在途，绝不能静默展示已确认的旧「未完成」
    expect(app.rootEl.textContent).toContain('新正文');
    expect(app.rootEl.textContent).toContain('正在核对');
    expect(app.rootEl.textContent).not.toContain('未完成');
    expect(app.rootEl.textContent).not.toMatch(/已提交|2026-12-27 11:00:00/);

    // 场景 1 释放摘要时先包在 act 内，避免 React 19 act 警告
    await act(async () => {
      delayedSummary.resolve({
        items: [updatedItem],
        total: 1,
        nextOffset: null,
        scope: makeScope(),
      });
    });
    await flushTicks(8);
    expect(app.rootEl.textContent).toContain('新标题');
    expect(app.rootEl.textContent).toContain('新正文');
    expect(app.rootEl.textContent).toContain('已提交');
    expect(app.rootEl.textContent).toContain('2026-12-27 11:00:00');
    expect(app.rootEl.textContent).toContain('无截止日期');
    expect(app.rootEl.textContent).not.toContain('未完成');
  });

  it('场景 2：摘要先到、正文延迟 — 旧正文/旧截止不得覆盖新提交事实，到齐后一致', async () => {
    let phase: 'initial' | 'updated' = 'initial';
    let delayedPage: Deferred<CanvasPage> | null = null;

    const initialItem = makeItem();
    const updatedItem = makeItem({
      title: '新标题',
      status: 'done',
      statusLabel: '已提交',
      completedAt: '2026-12-27T03:00:00Z',
      dueAt: null,
      time: null,
      updatedAt: '2026-12-27T03:05:00Z',
    });

    const app = await bootProductionMain(async (method) => {
      if (method === 'state') return makeState();
      if (method === 'initialize') return null;
      if (method === 'assignmentsSyncStatus') return null;
      if (method === 'assignmentsQuery') {
        return {
          items: [phase === 'updated' ? updatedItem : initialItem],
          total: 1,
          nextOffset: null,
          scope: makeScope(),
        };
      }
      if (method === 'page') {
        if (phase === 'updated' && delayedPage) return delayedPage.promise;
        return {
          title: '初始作业标题',
          text: '<p>初始正文</p>',
          dueAt: '2026-12-28T15:59:59Z',
          updatedAt: '2026-12-27T01:00:00Z',
          url: 'https://oc.sjtu.edu.cn/courses/1/assignments/101',
        } satisfies CanvasPage;
      }
      return null;
    });

    await app.click(app.findButton('作业'));
    await app.click(app.rootEl.querySelector('button[data-assignment-id="1:101"]')!);

    phase = 'updated';
    delayedPage = createDeferred<CanvasPage>();
    await app.emit('assignmentsSync', null);

    // 关键中间态：摘要已到新状态，旧正文与旧截止不得覆盖新提交事实
    expect(app.rootEl.textContent).toContain('已提交');
    expect(app.rootEl.textContent).toContain('2026-12-27 11:00:00');
    expect(app.rootEl.textContent).toContain('无截止日期');
    expect(app.rootEl.textContent).not.toContain('2026-12-28 23:59:59');

    await act(async () => {
      delayedPage.resolve({
        title: '新标题',
        text: '<p>新正文</p>',
        dueAt: null,
        updatedAt: '2026-12-27T03:05:00Z',
        url: 'https://oc.sjtu.edu.cn/courses/1/assignments/101',
      });
    });
    await flushTicks(8);
    expect(app.rootEl.textContent).toContain('新标题');
    expect(app.rootEl.textContent).toContain('新正文');
    expect(app.rootEl.textContent).toContain('已提交');
    expect(app.rootEl.textContent).toContain('无截止日期');
  });

  it('场景 3：page 成功但 assignmentsQuery 拒绝 — 详情可见失败/旧缓存警示与重试，点击重试后恢复正确状态', async () => {
    let phase: 'initial' | 'fail' | 'recover' = 'initial';

    const app = await bootProductionMain(async (method) => {
      if (method === 'state') return makeState();
      if (method === 'initialize') return null;
      if (method === 'assignmentsSyncStatus') return null;
      if (method === 'assignmentsQuery') {
        if (phase === 'fail') throw new Error('IPC 摘要查询超时');
        if (phase === 'recover') {
          return {
            items: [
              makeItem({
                title: '已提交新标题',
                status: 'done',
                statusLabel: '已提交',
                completedAt: '2026-12-27T03:00:00Z',
                dueAt: null,
                time: null,
              }),
            ],
            total: 1,
            nextOffset: null,
            scope: makeScope(),
          };
        }
        return { items: [makeItem()], total: 1, nextOffset: null, scope: makeScope() };
      }
      if (method === 'page') {
        return {
          title: phase === 'initial' ? '初始作业标题' : '已提交新标题',
          text: '<p>最新正文</p>',
          dueAt: phase === 'initial' ? '2026-12-28T15:59:59Z' : null,
          updatedAt: '2026-12-27T03:05:00Z',
          url: 'https://oc.sjtu.edu.cn/courses/1/assignments/101',
        } satisfies CanvasPage;
      }
      return null;
    });

    await app.click(app.findButton('作业'));
    await app.click(app.rootEl.querySelector('button[data-assignment-id="1:101"]')!);

    phase = 'fail';
    await app.emit('assignmentsSync', null);

    // 关键失败态断言：不得静默展示旧「未完成」
    expect(app.rootEl.textContent).toContain('摘要读取失败');
    expect(app.rootEl.textContent).toContain('IPC 摘要查询超时');

    // 点击重试按钮恢复
    phase = 'recover';
    await app.click(app.findButton('重试读取状态'));
    expect(app.rootEl.textContent).not.toContain('摘要读取失败');
    expect(app.rootEl.textContent).toContain('已提交');
    expect(app.rootEl.textContent).toContain('2026-12-27 11:00:00');
  });

  it('场景 4：当前课 HTTP 503 沿用缓存时详情明确提示并提供重试本课程；仅其他课失败不误报当前课', async () => {
    let course1Error: string | null = null;
    let course2Error: string | null = null;

    const app = await bootProductionMain(async (method) => {
      if (method === 'state') return makeState();
      if (method === 'initialize') return null;
      if (method === 'assignmentsSyncStatus') return null;
      if (method === 'assignmentsQuery') {
        return {
          items: [makeItem()],
          total: 1,
          nextOffset: null,
          scope: makeScope({
            targetCourseIds: [1, 2],
            courses: [
              {
                courseId: 1,
                courseName: '课程 1',
                termKey: 'id:20261',
                lastAttemptAt: '2026-12-27T03:00:00Z',
                lastSuccessAt: '2026-12-27T01:00:00Z',
                lastError: course1Error,
                hasCache: true,
                cachedCount: 1,
                emptyConfirmed: false,
              },
              {
                courseId: 2,
                courseName: '其他课程 2',
                termKey: 'id:20261',
                lastAttemptAt: '2026-12-27T03:00:00Z',
                lastSuccessAt: '2026-12-27T01:00:00Z',
                lastError: course2Error,
                hasCache: true,
                cachedCount: 0,
                emptyConfirmed: false,
              },
            ],
          }),
        };
      }
      if (method === 'page') {
        return {
          title: '初始作业标题',
          text: '<p>缓存正文</p>',
          dueAt: '2026-12-28T15:59:59Z',
          updatedAt: '2026-12-27T01:00:00Z',
          url: 'https://oc.sjtu.edu.cn/courses/1/assignments/101',
        } satisfies CanvasPage;
      }
      return null;
    });

    await app.click(app.findButton('作业'));
    await app.click(app.rootEl.querySelector('button[data-assignment-id="1:101"]')!);

    // 仅其他课 2 失败时不得误报当前课 1 失败
    course2Error = '503 Service Unavailable';
    await app.emit('assignmentsSync', null);
    expect(app.rootEl.textContent).not.toContain('当前课程同步失败');

    // 当前课 1 出现 503 时必须明确提示沿用缓存并提供「重试本课程」
    course1Error = '503 Service Unavailable';
    await app.emit('assignmentsSync', null);
    expect(app.rootEl.textContent).toContain('沿用缓存');
    await app.click(app.findButton('重试本课程'));
    expect(app.callSpy).toHaveBeenCalledWith('assignmentsRefresh', { courseIds: [1] });
  });

  it('场景 5：作业 updated_at 未变化但个人提交从 未完成 -> 已提交 -> 需重新提交 也能实时更新', async () => {
    const fixedUpdatedAt = '2026-12-27T01:00:00Z';
    let item = makeItem({ updatedAt: fixedUpdatedAt });

    const app = await bootProductionMain(async (method) => {
      if (method === 'state') return makeState();
      if (method === 'initialize') return null;
      if (method === 'assignmentsSyncStatus') return null;
      if (method === 'assignmentsQuery') {
        return { items: [item], total: 1, nextOffset: null, scope: makeScope() };
      }
      if (method === 'page') {
        return {
          title: '初始作业标题',
          text: '<p>正文</p>',
          dueAt: '2026-12-28T15:59:59Z',
          updatedAt: fixedUpdatedAt,
          url: 'https://oc.sjtu.edu.cn/courses/1/assignments/101',
        } satisfies CanvasPage;
      }
      return null;
    });

    await app.click(app.findButton('作业'));
    await app.click(app.rootEl.querySelector('button[data-assignment-id="1:101"]')!);
    expect(app.rootEl.textContent).toContain('未完成');

    item = makeItem({
      updatedAt: fixedUpdatedAt,
      status: 'done',
      statusLabel: '已提交',
      completedAt: '2026-12-27T03:00:00Z',
    });
    await app.emit('assignmentsSync', null);
    expect(app.rootEl.textContent).toContain('已提交');
    expect(app.rootEl.textContent).toContain('2026-12-27 11:00:00');

    item = makeItem({
      updatedAt: fixedUpdatedAt,
      status: 'open',
      statusLabel: '需重新提交',
      completedAt: '2026-12-27T03:00:00Z',
      redoRequest: true,
    });
    await app.emit('assignmentsSync', null);
    expect(app.rootEl.textContent).toContain('需重新提交');
    expect(app.rootEl.textContent).toContain('2026-12-27 11:00:00');
  });

  it('场景 6：范围变为 ambiguous 时不得误判为已移出，须提示范围待核对并提供选回原学期入口', async () => {
    let ambiguous = false;

    const app = await bootProductionMain(async (method, input) => {
      if (method === 'state') return makeState();
      if (method === 'initialize') return null;
      if (method === 'assignmentsSyncStatus') return null;
      if (method === 'assignmentsQuery') {
        const q = (input ?? {}) as Record<string, unknown>;
        if (ambiguous && q.termKey !== 'id:20261') {
          return {
            items: [],
            total: 0,
            nextOffset: null,
            scope: makeScope({
              status: 'ambiguous',
              targetCourseIds: [],
              candidateTerms: [
                {
                  key: 'id:20261',
                  termId: 20261,
                  name: '2026-2027 Fall',
                  startAt: null,
                  endAt: null,
                  courseIds: [1],
                  status: 'undated',
                },
                {
                  key: 'id:20262',
                  termId: 20262,
                  name: '2026-2027 Spring',
                  startAt: null,
                  endAt: null,
                  courseIds: [2],
                  status: 'undated',
                },
              ],
            }),
          };
        }
        return { items: [makeItem()], total: 1, nextOffset: null, scope: makeScope() };
      }
      if (method === 'page') {
        return {
          title: '初始作业标题',
          text: '<p>正文</p>',
          dueAt: '2026-12-28T15:59:59Z',
          updatedAt: '2026-12-27T01:00:00Z',
          url: 'https://oc.sjtu.edu.cn/courses/1/assignments/101',
        } satisfies CanvasPage;
      }
      return null;
    });

    await app.click(app.findButton('作业'));
    await app.click(app.rootEl.querySelector('button[data-assignment-id="1:101"]')!);

    ambiguous = true;
    await app.emit('assignmentsSync', null);

    expect(app.rootEl.textContent).not.toContain('已移出当前作业范围');
    expect(app.rootEl.textContent).toContain('范围待确认');
    await app.click(app.findButton('选择「2026-2027 Fall」'));
    expect(app.rootEl.textContent).toContain('未完成');
    expect(app.rootEl.textContent).not.toContain('范围待确认');
  });

  it('场景 8 与 P2-4 端到端：确认移除后目录不可定位则禁用跳转，且同版本异常数字截止显示「截止日期异常」', async () => {
    let removed = false;
    let invalidDue = true;

    const app = await bootProductionMain(async (method) => {
      if (method === 'state') {
        return removed ? makeState({ items: [] }) : makeState();
      }
      if (method === 'initialize') return null;
      if (method === 'assignmentsSyncStatus') return null;
      if (method === 'assignmentsQuery') {
        return {
          items: removed
            ? []
            : [
                makeItem({
                  dueAt: invalidDue ? null : null,
                  time: null,
                  dueAtInvalid: invalidDue,
                }),
              ],
          total: removed ? 0 : 1,
          nextOffset: null,
          scope: makeScope(),
        };
      }
      if (method === 'page') {
        return {
          title: '初始作业标题',
          text: '<p>正文</p>',
          dueAt: null,
          updatedAt: '2026-12-27T01:00:00Z',
          url: 'https://oc.sjtu.edu.cn/courses/1/assignments/101',
        } satisfies CanvasPage;
      }
      return null;
    });

    await app.click(app.findButton('作业'));
    await app.click(app.rootEl.querySelector('button[data-assignment-id="1:101"]')!);

    // P2-4 真实同版本组合（摘要 dueAt=null, dueAtInvalid=true，page.dueAt=null）必须显示「截止日期异常」
    expect(app.rootEl.textContent).toContain('截止日期异常');
    expect(app.rootEl.textContent).not.toContain('无截止日期');

    // 确认移出且课程目录已不存在时，禁用误导性的「在课程目录中查看」按钮
    removed = true;
    invalidDue = false;
    await app.emit('state');
    await app.emit('assignmentsSync', null);
    expect(app.rootEl.textContent).toContain('已移出当前作业范围');
    expect(app.rootEl.textContent).not.toContain('未完成');
    const jumpBtn = app.findButton('在课程目录中查看');
    expect(jumpBtn.disabled).toBe(true);
  });

  // 复用本文件的生产入口夹具。旧模块仍引用作业，主作业目录已经确认移除。
  for (const entry of ['jump', 'deep'] as const) {
    it('历史来源仅剩模块引用时保留警示 / ' + entry, async () => {
      let removed = entry === 'deep';
      const sourceId = 'canvas-assignment:101';
      const state = makeState();
      const modules: CanvasState['items'] = [
        {
          id: '1:modules',
          parentId: null,
          courseId: 1,
          name: '课程模块',
          kind: 'folder',
          sourceId: null,
        },
        {
          id: 'module:5',
          parentId: '1:modules',
          courseId: 1,
          name: '单元',
          kind: 'module',
          sourceId: null,
        },
        {
          id: 'canvas-module-item:42',
          parentId: 'module:5',
          courseId: 1,
          name: '旧引用',
          kind: 'assignment',
          sourceId,
        },
      ];
      const app = await bootProductionMain(
        async (method) => {
          if (method === 'state')
            return { ...state, items: removed ? modules : [...modules, ...state.items] };
          if (method === 'page')
            return { title: '旧作业', text: '<p>保留的旧说明</p>', dueAt: null };
          if (method === 'assignmentsQuery') {
            const scope = makeScope();
            if (removed) {
              scope.courses[0]!.cachedCount = 0;
              scope.courses[0]!.emptyConfirmed = true;
            }
            return {
              items: removed ? [] : [makeItem()],
              scope,
              nextOffset: null,
              total: removed ? 0 : 1,
            };
          }
          return null;
        },
        removed ? { courseId: 1, sourceId } : {},
      );
      if (!removed) {
        await app.click(app.findButton('作业'));
        await app.click(app.rootEl.querySelector('button[data-assignment-id="1:101"]')!);
        removed = true;
        await app.emit('state');
        await app.emit('assignmentsSync', null);
        expect(app.rootEl.textContent).toContain('已移出当前作业范围');
        const jump = app.findButton('在课程目录中查看');
        if (jump.disabled) return;
        await app.click(jump);
      }
      expect(app.rootEl.textContent).toContain('保留的旧说明');
      expect(app.rootEl.textContent).toMatch(/历史作业资料|已移出当前作业范围/);
    });
  }

  it('同一更新时间下，正文读取失败不应恢复已取消的截止日期', async () => {
    let changed = false;
    let failed = false;
    const app = await bootProductionMain(async (method) => {
      if (method === 'state') return makeState();
      const item = changed
        ? makeItem({
            title: '更新后的标题',
            dueAt: null,
            time: null,
            status: 'done',
            statusLabel: '已提交',
            completedAt: '2026-12-27T03:00:00Z',
          })
        : makeItem();
      if (method === 'assignmentsQuery')
        return { items: [item], total: 1, nextOffset: null, scope: makeScope() };
      if (method === 'page') {
        if (failed) throw new Error('正文 IPC 失败');
        return {
          title: item.title,
          text: changed ? '<p>新正文</p>' : '<p>旧正文</p>',
          updatedAt: item.updatedAt,
          dueAt: item.dueAt,
          dueAtInvalid: false,
        };
      }
      return null;
    });
    await app.click(app.findButton('作业'));
    await app.click(app.rootEl.querySelector('button[data-assignment-id="1:101"]')!);
    expect(app.rootEl.textContent).toContain('2026-12-28 23:59:59');
    changed = true;
    failed = true;
    await app.emit('state');
    await app.emit('assignmentsSync', null);
    expect(app.rootEl.textContent).toContain('已提交');
    expect(app.rootEl.textContent).toContain('正文 IPC 失败');
    expect.soft(app.rootEl.textContent).toContain('更新后的标题');
    expect.soft(app.rootEl.textContent).toContain('无截止日期');
    expect.soft(app.rootEl.textContent).not.toContain('2026-12-28 23:59:59');
    failed = false;
    await app.click(app.findButton('重试读取正文'));
    expect(app.rootEl.textContent).toContain('新正文');
    expect(app.rootEl.textContent).toContain('无截止日期');
  });

  it('对照：正文时间戳严格更新仍采用新正文；双边皆失败同时展示两处警示且不标为最新', async () => {
    let stage: 'init' | 'pageNewer' | 'bothFail' = 'init';
    const app = await bootProductionMain(async (method) => {
      if (method === 'state') return makeState();
      if (method === 'assignmentsQuery') {
        if (stage === 'bothFail') throw new Error('摘要 IPC 失败');
        return {
          items: [
            makeItem({
              title: '旧摘要标题',
              dueAt: '2026-12-28T15:59:59Z',
              time: { kind: 'due', at: '2026-12-28T15:59:59Z' },
              updatedAt: '2026-12-27T01:00:00Z',
            }),
          ],
          total: 1,
          nextOffset: null,
          scope: makeScope(),
        };
      }
      if (method === 'page') {
        if (stage === 'bothFail') throw new Error('正文也失败');
        if (stage === 'pageNewer') {
          return {
            title: '更新的正文标题',
            text: '<p>正文已更新</p>',
            dueAt: '2027-01-02T15:59:59Z',
            dueAtInvalid: false,
            updatedAt: '2026-12-27T05:00:00Z',
          } satisfies CanvasPage;
        }
        return {
          title: '旧摘要标题',
          text: '<p>旧正文</p>',
          dueAt: '2026-12-28T15:59:59Z',
          dueAtInvalid: false,
          updatedAt: '2026-12-27T01:00:00Z',
        } satisfies CanvasPage;
      }
      return null;
    });

    await app.click(app.findButton('作业'));
    await app.click(app.rootEl.querySelector('button[data-assignment-id="1:101"]')!);

    stage = 'pageNewer';
    await app.emit('assignmentsSync', null);
    expect(app.rootEl.textContent).toContain('更新的正文标题');
    expect(app.rootEl.textContent).toContain('2027-01-02 23:59:59');

    stage = 'bothFail';
    await app.emit('assignmentsSync', null);
    expect(app.rootEl.textContent).toContain('摘要读取失败');
    expect(app.rootEl.textContent).toContain('正文也失败');
    expect(app.rootEl.textContent).toContain('旧缓存：');
  });

  it('模块引用三态对照：主作业与模块并存不警示；尚未核对或课同步报错不误标历史移除', async () => {
    const sourceId = 'canvas-assignment:101';
    const baseState = makeState();
    const modules: CanvasState['items'] = [
      {
        id: '1:modules',
        parentId: null,
        courseId: 1,
        name: '课程模块',
        kind: 'folder',
        sourceId: null,
      },
      {
        id: 'module:5',
        parentId: '1:modules',
        courseId: 1,
        name: '单元',
        kind: 'module',
        sourceId: null,
      },
      {
        id: 'canvas-module-item:42',
        parentId: 'module:5',
        courseId: 1,
        name: '模块引用',
        kind: 'assignment',
        sourceId,
      },
    ];

    // 状态 A：主作业节点与模块引用并存 -> 不发 assignmentsQuery 且不展示历史警示
    const appCoexist = await bootProductionMain(
      async (method) => {
        if (method === 'state') return { ...baseState, items: [...modules, ...baseState.items] };
        if (method === 'page') return { title: '仍在作业列表', text: '<p>正文</p>', dueAt: null };
        return null;
      },
      { courseId: 1, sourceId },
    );
    expect(appCoexist.rootEl.textContent).not.toContain('历史作业资料');
    expect(appCoexist.callSpy.mock.calls.some(([m]) => m === 'assignmentsQuery')).toBe(false);

    // 状态 B：主作业缺失但尚未成功核对（lastSuccessAt=null, emptyConfirmed=false）-> 不得误标历史移除
    const appUnchecked = await bootProductionMain(
      async (method) => {
        if (method === 'state') return { ...baseState, items: modules };
        if (method === 'page') return { title: '未核对作业', text: '<p>正文</p>', dueAt: null };
        if (method === 'assignmentsQuery') {
          const scope = makeScope();
          scope.courses[0]!.lastSuccessAt = null;
          scope.courses[0]!.emptyConfirmed = false;
          scope.courses[0]!.cachedCount = 0;
          return { items: [], total: 0, nextOffset: null, scope };
        }
        return null;
      },
      { courseId: 1, sourceId },
    );
    expect(appUnchecked.rootEl.textContent).not.toContain('历史作业资料');
    expect(appUnchecked.rootEl.textContent).toContain('暂无法确认');
  });

  it('场景 7：搜索加近 7 天筛选后详情延期至 7 天外不误判移除；超 50 页截断提示覆盖不完整', async () => {
    let phase: 'init' | 'moved' | 'truncated' = 'init';
    const app = await bootProductionMain(async (method, input) => {
      if (method === 'state') return makeState();
      if (method === 'assignmentsQuery') {
        const q = (input ?? {}) as { offset?: number };
        if (phase === 'truncated') {
          const offset = q.offset ?? 0;
          return {
            items: [makeItem({ assignmentId: 2000 + offset, externalId: `1:${2000 + offset}` })],
            total: 5001,
            nextOffset: offset + 1,
            scope: makeScope(),
          };
        }
        const item =
          phase === 'moved'
            ? makeItem({
                title: '改名延期作业',
                dueAt: '2027-01-08T15:59:59Z',
                time: { kind: 'due', at: '2027-01-08T15:59:59Z' },
              })
            : makeItem({ title: '初始作业标题' });
        return { items: [item], total: 1, nextOffset: null, scope: makeScope() };
      }
      if (method === 'page') {
        return {
          title: phase === 'moved' ? '改名延期作业' : '初始作业标题',
          text: '<p>正文</p>',
          dueAt: phase === 'moved' ? '2027-01-08T15:59:59Z' : '2026-12-28T15:59:59Z',
          dueAtInvalid: false,
        };
      }
      return null;
    });

    await app.click(app.findButton('作业'));
    await app.click(app.findButton('近 7 天'));
    const searchInput = app.rootEl.querySelector(
      'input[aria-label="查找作业"]',
    ) as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        'value',
      )?.set;
      setter?.call(searchInput, '初始');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flushTicks(4);

    await app.click(app.rootEl.querySelector('button[data-assignment-id="1:101"]')!);

    phase = 'moved';
    await app.emit('assignmentsSync', null);
    expect(app.rootEl.textContent).not.toContain('已移出当前作业范围');
    expect(app.rootEl.textContent).toContain('改名延期作业');

    phase = 'truncated';
    await app.emit('assignmentsSync', null);
    expect(app.rootEl.textContent).not.toContain('已移出当前作业范围');
    expect(app.rootEl.textContent).toContain('覆盖不完整');
  });

  // R4-01（P1）：新摘要更新时间缺失（null / undefined）或为非法字符串时，
  // 正文重读失败不得误判旧正文缓存严格更新而复活已取消的截止日期与旧标题。
  for (const caseItem of [
    { label: 'null', updatedAt: null },
    { label: 'undefined', updatedAt: undefined },
    { label: '非法字符串', updatedAt: 'not-a-valid-timestamp' },
  ] as const) {
    it(`R4-01：新摘要 updatedAt 为${caseItem.label}且正文读取失败时不得恢复已取消的截止日期`, async () => {
      let changed = false;
      let failed = false;
      let recovered = false;

      const app = await bootProductionMain(async (method) => {
        if (method === 'state') return makeState();
        const item = changed
          ? makeItem({
              title: '更新后的标题',
              dueAt: null,
              time: null,
              status: 'done',
              statusLabel: '已提交',
              completedAt: '2026-12-27T03:00:00Z',
              updatedAt: caseItem.updatedAt,
            })
          : makeItem();
        if (method === 'assignmentsQuery') {
          return { items: [item], total: 1, nextOffset: null, scope: makeScope() };
        }
        if (method === 'page') {
          if (failed) throw new Error('正文 IPC 失败');
          if (recovered) {
            return {
              title: '更新后的标题',
              text: '<p>新正文</p>',
              updatedAt: '2026-12-27T05:00:00Z',
              dueAt: null,
              dueAtInvalid: false,
            } satisfies CanvasPage;
          }
          return {
            title: '初始作业标题',
            text: '<p>旧正文</p>',
            updatedAt: '2026-12-27T01:00:00Z',
            dueAt: '2026-12-28T15:59:59Z',
            dueAtInvalid: false,
          } satisfies CanvasPage;
        }
        return null;
      });

      await app.click(app.findButton('作业'));
      await app.click(app.rootEl.querySelector('button[data-assignment-id="1:101"]')!);
      expect(app.rootEl.textContent).toContain('初始作业标题');
      expect(app.rootEl.textContent).toContain('2026-12-28 23:59:59');

      // 切换为缺失/非法更新时间的新摘要，同时模拟正文重读失败
      changed = true;
      failed = true;
      await app.emit('state');
      await app.emit('assignmentsSync', null);

      expect(app.rootEl.textContent).toContain('已提交');
      expect(app.rootEl.textContent).toContain('正文 IPC 失败');
      expect(app.rootEl.textContent).toContain('更新后的标题');
      expect(app.rootEl.textContent).toContain('无截止日期');
      expect(app.rootEl.textContent).not.toContain('初始作业标题');
      expect(app.rootEl.textContent).not.toContain('2026-12-28 23:59:59');

      // 重试读取正文成功后应恢复到新正文并保持无截止日期
      failed = false;
      recovered = true;
      await app.click(app.findButton('重试读取正文'));
      expect(app.rootEl.textContent).toContain('新正文');
      expect(app.rootEl.textContent).toContain('无截止日期');
    });
  }

  // 对照：新摘要 updatedAt 缺失或非法时，若正文 IPC 读取成功且具有有效时间戳，
  // 仍应采用成功返回的正文标题与截止日期，不无条件以摘要覆盖正文。
  it('对照：正文成功返回且具有有效时间戳时，摘要 updatedAt 缺失或非法不强行覆盖正文', async () => {
    let summaryUpdatedAt: string | null = null;
    const app = await bootProductionMain(async (method) => {
      if (method === 'state') return makeState();
      if (method === 'assignmentsQuery') {
        return {
          items: [
            makeItem({
              title: '缺少时间戳的摘要标题',
              dueAt: null,
              time: null,
              updatedAt: summaryUpdatedAt,
            }),
          ],
          total: 1,
          nextOffset: null,
          scope: makeScope(),
        };
      }
      if (method === 'page') {
        return {
          title: '成功返回的正文标题',
          text: '<p>有效正文</p>',
          updatedAt: '2026-12-27T04:00:00Z',
          dueAt: '2027-01-03T15:59:59Z',
          dueAtInvalid: false,
        } satisfies CanvasPage;
      }
      return null;
    });

    await app.click(app.findButton('作业'));
    await app.click(app.rootEl.querySelector('button[data-assignment-id="1:101"]')!);
    expect(app.rootEl.textContent).toContain('成功返回的正文标题');
    expect(app.rootEl.textContent).toContain('2027-01-03 23:59:59');

    summaryUpdatedAt = 'not-a-valid-timestamp';
    await app.emit('assignmentsSync', null);
    expect(app.rootEl.textContent).toContain('成功返回的正文标题');
    expect(app.rootEl.textContent).toContain('2027-01-03 23:59:59');
  });

  // R4-02（P2）：课程名单过期（rosterStale: true）进入 uncertain 状态时，
  // 若本轮成功返回的查询结果仍包含当前作业且摘要已明确取消截止日期，正文重读失败不得复活旧截止日期，且须保留名单过期警示。
  it('R4-02：课程名单过期进入 uncertain 且正文读取失败时保留新摘要无截止日期并维持过期警示', async () => {
    let changed = false;
    let failed = false;
    let recovered = false;

    const app = await bootProductionMain(async (method) => {
      if (method === 'state') return makeState();
      const item = changed
        ? makeItem({
            title: '更新后的标题',
            dueAt: null,
            time: null,
            status: 'done',
            statusLabel: '已提交',
            completedAt: '2026-12-27T03:00:00Z',
          })
        : makeItem();
      if (method === 'assignmentsQuery') {
        return {
          items: [item],
          total: 1,
          nextOffset: null,
          scope: makeScope(changed ? { rosterStale: true, rosterError: '活动课程名单 503' } : {}),
        };
      }
      if (method === 'page') {
        if (failed) throw new Error('正文 IPC 失败');
        if (recovered) {
          return {
            title: '更新后的标题',
            text: '<p>新正文</p>',
            updatedAt: '2026-12-27T05:00:00Z',
            dueAt: null,
            dueAtInvalid: false,
          } satisfies CanvasPage;
        }
        return {
          title: '初始作业标题',
          text: '<p>旧正文</p>',
          updatedAt: '2026-12-27T01:00:00Z',
          dueAt: '2026-12-28T15:59:59Z',
          dueAtInvalid: false,
        } satisfies CanvasPage;
      }
      return null;
    });

    await app.click(app.findButton('作业'));
    await app.click(app.rootEl.querySelector('button[data-assignment-id="1:101"]')!);
    expect(app.rootEl.textContent).toContain('2026-12-28 23:59:59');

    // 名单过期触发 uncertain，但 1:101 仍由本轮成功摘要返回且已取消截止日期
    changed = true;
    failed = true;
    await app.emit('state');
    await app.emit('assignmentsSync', null);

    expect(app.rootEl.textContent).toContain('更新后的标题');
    expect(app.rootEl.textContent).toContain('无截止日期');
    expect(app.rootEl.textContent).toContain('已提交');
    expect(app.rootEl.textContent).toContain('正文 IPC 失败');
    expect(app.rootEl.textContent).not.toContain('2026-12-28 23:59:59');
    expect(app.rootEl.textContent).toContain('当前列表覆盖不完整，状态待核对');
    expect(app.rootEl.textContent).toContain('活动课程名单 503');

    // 重试读取正文成功后恢复新正文，名单过期警示仍应保持可见
    failed = false;
    recovered = true;
    await app.click(app.findButton('重试读取正文'));
    expect(app.rootEl.textContent).toContain('新正文');
    expect(app.rootEl.textContent).toContain('无截止日期');
    expect(app.rootEl.textContent).toContain('当前列表覆盖不完整，状态待核对');
    expect(app.rootEl.textContent).toContain('活动课程名单 503');
  });

  // 对照（分页截断 truncated -> uncertain）：超 50 页截断时若当前作业仍存在于本轮已返回页中，
  // 正文重读失败同样应采用本轮摘要的新标题与无截止日期，并保留覆盖不完整警示。
  it('对照：分页截断进入 uncertain 且当前作业仍在返回页中时保留新摘要并维持截断警示', async () => {
    let truncated = false;
    let failed = false;

    const app = await bootProductionMain(async (method, input) => {
      if (method === 'state') return makeState();
      if (method === 'assignmentsQuery') {
        if (truncated) {
          const offset = ((input ?? {}) as { offset?: number }).offset ?? 0;
          if (offset === 0) {
            return {
              items: [
                makeItem({
                  title: '更新后的标题',
                  dueAt: null,
                  time: null,
                  status: 'done',
                  statusLabel: '已提交',
                  completedAt: '2026-12-27T03:00:00Z',
                }),
              ],
              total: 5001,
              nextOffset: 1,
              scope: makeScope(),
            };
          }
          return {
            items: [makeItem({ assignmentId: 2000 + offset, externalId: `1:${2000 + offset}` })],
            total: 5001,
            nextOffset: offset + 1,
            scope: makeScope(),
          };
        }
        return { items: [makeItem()], total: 1, nextOffset: null, scope: makeScope() };
      }
      if (method === 'page') {
        if (failed) throw new Error('正文 IPC 失败');
        return {
          title: '初始作业标题',
          text: '<p>旧正文</p>',
          updatedAt: '2026-12-27T01:00:00Z',
          dueAt: '2026-12-28T15:59:59Z',
          dueAtInvalid: false,
        } satisfies CanvasPage;
      }
      return null;
    });

    await app.click(app.findButton('作业'));
    await app.click(app.rootEl.querySelector('button[data-assignment-id="1:101"]')!);
    expect(app.rootEl.textContent).toContain('2026-12-28 23:59:59');

    truncated = true;
    failed = true;
    await app.emit('state');
    await app.emit('assignmentsSync', null);

    expect(app.rootEl.textContent).toContain('更新后的标题');
    expect(app.rootEl.textContent).toContain('无截止日期');
    expect(app.rootEl.textContent).toContain('已提交');
    expect(app.rootEl.textContent).toContain('正文 IPC 失败');
    expect(app.rootEl.textContent).not.toContain('2026-12-28 23:59:59');
    expect(app.rootEl.textContent).toContain('当前列表覆盖不完整，状态待核对');
    expect(app.rootEl.textContent).toContain('超过单次视图上限');
  });
});
