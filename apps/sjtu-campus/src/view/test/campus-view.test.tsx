// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PageContext } from '@dela-agent/sdk/client';
import { CANVAS_TICKET_CONNECTION, mountCampusApp, type CampusState } from '../main';

function createApi(
  callImpl: (method: string) => Promise<CampusState>,
  onSubscribe?: (listener: () => void) => () => void,
) {
  const listeners = new Set<() => void>();
  const unsubscribeSpies: Array<ReturnType<typeof vi.fn>> = [];
  const call = vi.fn(async (method: string) => callImpl(method));
  const subscribe = vi.fn((topic: string, listener: () => void) => {
    if (topic === 'state') listeners.add(listener);
    const customOff = onSubscribe ? onSubscribe(listener) : undefined;
    const off = vi.fn(() => {
      if (topic === 'state') listeners.delete(listener);
      customOff?.();
    });
    unsubscribeSpies.push(off);
    return off;
  });
  const api = {
    backend: { call, subscribe },
  } as unknown as PageContext;
  const emitState = () => {
    for (const listener of [...listeners]) listener();
  };
  return { api, call, subscribe, emitState, unsubscribeSpies };
}

function flush() {
  return act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

let container: HTMLDivElement | null = null;
let mounted: ReturnType<typeof mountCampusApp> | null = null;

beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });
  container = document.createElement('div');
  document.body.appendChild(container);
});

afterEach(() => {
  if (mounted) {
    act(() => {
      mounted?.unmount();
    });
    mounted = null;
  }
  container?.remove();
  container = null;
  vi.restoreAllMocks();
});

it('首屏立即渲染加载状态并在请求完成后显示真实会话信息', async () => {
  let resolveState!: (value: CampusState) => void;
  const { api } = createApi(
    () =>
      new Promise<CampusState>((resolve) => {
        resolveState = resolve;
      }),
  );
  await act(async () => {
    mounted = mountCampusApp(api, container!);
  });
  expect(container!.textContent).toContain('校园登录');
  expect(container!.textContent).toContain('正在检查校园登录状态');
  const button = container!.querySelector('button')!;
  expect(button.disabled).toBe(true);
  expect(button.textContent).toContain('正在检查');

  await act(async () => {
    resolveState({ connected: true, connections: [CANVAS_TICKET_CONNECTION] });
    await Promise.resolve();
  });
  expect(container!.textContent).toContain('已保存校园会话');
  expect(container!.textContent).toContain('退出登录');
  expect(container!.textContent).toContain('已关联 Canvas 自动续票');
  expect(button.disabled).toBe(false);
});

it('初始状态读取失败时展示错误并支持重试恢复', async () => {
  let fail = true;
  const { api, call } = createApi(async () => {
    if (fail) throw new Error('宿主暂时不可用');
    return { connected: false, connections: [] };
  });
  await act(async () => {
    mounted = mountCampusApp(api, container!);
  });
  await flush();
  const alert = container!.querySelector('[role="alert"]');
  expect(alert?.textContent).toContain('宿主暂时不可用');
  const button = container!.querySelector('button')!;
  expect(button.textContent).toContain('重试');

  fail = false;
  await act(async () => {
    button.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(call).toHaveBeenCalledTimes(2);
  expect(container!.querySelector('[role="alert"]')).toBeNull();
  expect(container!.textContent).toContain('登录 jAccount');
  expect(container!.textContent).toContain('未关联 Canvas 自动续票');
});

it('登录与退出切换状态并处理操作失败提示', async () => {
  let current: CampusState = { connected: false, connections: [] };
  let failNext = false;
  const { api } = createApi(async (method) => {
    if (failNext) {
      failNext = false;
      throw new Error('操作已取消');
    }
    if (method === 'login') current = { connected: true, connections: [] };
    if (method === 'logout') current = { connected: false, connections: [] };
    return current;
  });
  await act(async () => {
    mounted = mountCampusApp(api, container!);
  });
  await flush();
  expect(container!.textContent).toContain('登录 jAccount');

  failNext = true;
  await act(async () => {
    container!.querySelector('button')!.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container!.querySelector('[role="alert"]')?.textContent).toContain('操作已取消');
  expect(container!.textContent).toContain('登录 jAccount');

  await act(async () => {
    container!.querySelector('button')!.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container!.textContent).toContain('已保存校园会话');
  expect(container!.textContent).toContain('退出登录');

  await act(async () => {
    container!.querySelector('button')!.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container!.textContent).toContain('登录 jAccount');
});

it('收到 state 事件时自动刷新连接与会话状态', async () => {
  let current: CampusState = { connected: false, connections: [] };
  const { api, emitState } = createApi(async () => current);
  await act(async () => {
    mounted = mountCampusApp(api, container!);
  });
  await flush();
  expect(container!.textContent).toContain('未关联 Canvas 自动续票');

  current = {
    connected: true,
    connections: [CANVAS_TICKET_CONNECTION, 'sjtu.example/extra'],
  };
  await act(async () => {
    emitState();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container!.textContent).toContain('已保存校园会话');
  expect(container!.textContent).toContain('已关联 Canvas 自动续票');
  expect(container!.textContent).toContain('已授权外部连接：sjtu.example/extra');
});

it('卸载时取消订阅并忽略晚到的状态响应', async () => {
  let resolveLate!: (value: CampusState) => void;
  const { api, unsubscribeSpies } = createApi(
    () =>
      new Promise<CampusState>((resolve) => {
        resolveLate = resolve;
      }),
  );
  await act(async () => {
    mounted = mountCampusApp(api, container!);
  });
  expect(unsubscribeSpies).toHaveLength(1);
  act(() => {
    mounted!.unmount();
  });
  mounted = null;
  expect(unsubscribeSpies[0]).toHaveBeenCalledTimes(1);
  await act(async () => {
    resolveLate({ connected: true, connections: [] });
    await Promise.resolve();
  });
  expect(container!.innerHTML).toBe('');
});

it('R1-09: 登录过程中收到 state 事件刷新后，原登录失败提示仍正确保留', async () => {
  let rejectLogin!: (error: Error) => void;
  const { api, emitState } = createApi(async (method) => {
    if (method === 'login') {
      return new Promise<CampusState>((_, reject) => {
        rejectLogin = reject;
      });
    }
    return { connected: false, connections: [] };
  });
  await act(async () => {
    mounted = mountCampusApp(api, container!);
  });
  await flush();

  const button = container!.querySelector('button')!;
  await act(async () => {
    button.click();
    await Promise.resolve();
  });
  expect(button.disabled).toBe(true);

  await act(async () => {
    emitState();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(button.disabled).toBe(true);

  await act(async () => {
    rejectLogin(new Error('认证窗口已关闭'));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(button.disabled).toBe(false);
  expect(button.textContent).toContain('登录 jAccount');
  expect(container!.querySelector('[role="alert"]')?.textContent).toContain('认证窗口已关闭');
});

it('R1-09: 登录成功后才返回的旧 state 同步响应不会覆盖已登录状态', async () => {
  let callIndex = 0;
  let resolveStaleSync!: (value: CampusState) => void;
  const { api, emitState } = createApi(async (method) => {
    if (method === 'login') return { connected: true, connections: [] };
    callIndex++;
    if (callIndex === 2) {
      return new Promise<CampusState>((resolve) => {
        resolveStaleSync = resolve;
      });
    }
    return { connected: false, connections: [] };
  });
  await act(async () => {
    mounted = mountCampusApp(api, container!);
  });
  await flush();

  await act(async () => {
    emitState();
    await Promise.resolve();
  });
  await act(async () => {
    container!.querySelector('button')!.click();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container!.textContent).toContain('已保存校园会话');

  await act(async () => {
    resolveStaleSync({ connected: false, connections: [] });
    await Promise.resolve();
  });
  expect(container!.textContent).toContain('已保存校园会话');
  expect(container!.textContent).toContain('退出登录');
});

it('R2-07: 登录期间状态同步失败，登录成功后清除旧的同步错误提示', async () => {
  let resolveLogin!: (value: CampusState) => void;
  let stateCalls = 0;
  const { api, emitState } = createApi(async (method) => {
    if (method === 'login') {
      return new Promise<CampusState>((resolve) => {
        resolveLogin = resolve;
      });
    }
    stateCalls++;
    if (stateCalls === 2) throw new Error('同步失败');
    return { connected: false, connections: [] };
  });
  await act(async () => {
    mounted = mountCampusApp(api, container!);
  });
  await flush();

  await act(async () => {
    container!.querySelector('button')!.click();
    await Promise.resolve();
  });
  await act(async () => {
    emitState();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container!.querySelector('[role="alert"]')?.textContent).toContain('同步失败');

  await act(async () => {
    resolveLogin({ connected: true, connections: [] });
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container!.textContent).toContain('已保存校园会话');
  expect(container!.querySelector('[role="alert"]')).toBeNull();
});

it('R2-07: 登录期间状态事件已带来新连接列表时，登录返回值不会回退连接状态', async () => {
  let resolveLogin!: (value: CampusState) => void;
  let stateCalls = 0;
  const { api, emitState } = createApi(async (method) => {
    if (method === 'login') {
      return new Promise<CampusState>((resolve) => {
        resolveLogin = resolve;
      });
    }
    stateCalls++;
    if (stateCalls === 2) return { connected: true, connections: [CANVAS_TICKET_CONNECTION] };
    return { connected: false, connections: [] };
  });
  await act(async () => {
    mounted = mountCampusApp(api, container!);
  });
  await flush();

  await act(async () => {
    container!.querySelector('button')!.click();
    await Promise.resolve();
  });
  await act(async () => {
    emitState();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container!.textContent).toContain('已关联 Canvas 自动续票');

  await act(async () => {
    resolveLogin({ connected: true, connections: [] });
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container!.textContent).toContain('已关联 Canvas 自动续票');
});

it('R2-07: 登录期间状态事件已切到已登录时，旧登录拒绝不显示矛盾的失败提示', async () => {
  let rejectLogin!: (error: Error) => void;
  let stateCalls = 0;
  const { api, emitState } = createApi(async (method) => {
    if (method === 'login') {
      return new Promise<CampusState>((_, reject) => {
        rejectLogin = reject;
      });
    }
    stateCalls++;
    if (stateCalls === 2) return { connected: true, connections: [] };
    return { connected: false, connections: [] };
  });
  await act(async () => {
    mounted = mountCampusApp(api, container!);
  });
  await flush();

  await act(async () => {
    container!.querySelector('button')!.click();
    await Promise.resolve();
  });
  await act(async () => {
    emitState();
    await Promise.resolve();
    await Promise.resolve();
  });
  await act(async () => {
    rejectLogin(new Error('请先退出当前校园登录'));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container!.textContent).toContain('已保存校园会话');
  expect(container!.querySelector('[role="alert"]')).toBeNull();
});

it('R3-05: 操作期间触发的状态事件若晚于操作完成返回，仍正确更新连接列表', async () => {
  let resolveLogin!: (value: CampusState) => void;
  let resolveEventSync!: (value: CampusState) => void;
  let stateCalls = 0;
  let current: CampusState = { connected: false, connections: [] };
  const { api, emitState } = createApi(async (method) => {
    if (method === 'login') {
      return new Promise<CampusState>((resolve) => {
        resolveLogin = resolve;
      });
    }
    stateCalls++;
    if (stateCalls === 2) {
      return new Promise<CampusState>((resolve) => {
        resolveEventSync = resolve;
      });
    }
    return current;
  });
  await act(async () => {
    mounted = mountCampusApp(api, container!);
  });
  await flush();

  await act(async () => {
    container!.querySelector('button')!.click();
    await Promise.resolve();
  });
  current = { connected: true, connections: [CANVAS_TICKET_CONNECTION] };
  await act(async () => {
    emitState();
    await Promise.resolve();
  });
  await act(async () => {
    resolveLogin({ connected: true, connections: [] });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container!.textContent).toContain('已保存校园会话');
  expect(container!.textContent).toContain('已关联 Canvas 自动续票');

  // 旧的未结算同步随后返回也不得回退状态。
  await act(async () => {
    resolveEventSync({ connected: false, connections: [] });
    await Promise.resolve();
  });
  expect(container!.textContent).toContain('已保存校园会话');
  expect(container!.textContent).toContain('已关联 Canvas 自动续票');
});

it.each(['login', 'logout'] as const)(
  'R4-04 场景 A: %s 完成后才返回的过时相反状态响应不得回退页面状态',
  async (action) => {
    const startConnected = action === 'logout';
    const endConnected = !startConnected;
    let resolveAction!: (value: CampusState) => void;
    let resolveLateEventSync!: (value: CampusState) => void;
    let stateCalls = 0;
    const { api, emitState } = createApi(async (method) => {
      if (method === action) {
        return new Promise<CampusState>((resolve) => {
          resolveAction = resolve;
        });
      }
      stateCalls++;
      if (stateCalls === 2) {
        return new Promise<CampusState>((resolve) => {
          resolveLateEventSync = resolve;
        });
      }
      return { connected: stateCalls === 1 ? startConnected : endConnected, connections: [] };
    });
    await act(async () => {
      mounted = mountCampusApp(api, container!);
    });
    await flush();

    await act(async () => {
      container!.querySelector('button')!.click();
      await Promise.resolve();
    });
    await act(async () => {
      emitState();
      await Promise.resolve();
    });
    await act(async () => {
      resolveAction({ connected: endConnected, connections: [] });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      resolveLateEventSync({ connected: startConnected, connections: [] });
      await Promise.resolve();
    });

    if (endConnected) {
      expect(container!.textContent).toContain('已保存校园会话');
      expect(container!.textContent).toContain('退出登录');
    } else {
      expect(container!.textContent).toContain('登录 jAccount');
    }
  },
);

it('R4-04 场景 B: 操作期间连续两个事件，第一个已完成第二个仍在途时仍收敛到最新连接列表', async () => {
  let resolveLogin!: (value: CampusState) => void;
  let resolveSecondSync!: (value: CampusState) => void;
  let stateCalls = 0;
  let current: CampusState = { connected: false, connections: [] };
  const { api, emitState } = createApi(async (method) => {
    if (method === 'login') {
      return new Promise<CampusState>((resolve) => {
        resolveLogin = resolve;
      });
    }
    stateCalls++;
    if (stateCalls === 3) {
      return new Promise<CampusState>((resolve) => {
        resolveSecondSync = resolve;
      });
    }
    return current;
  });
  await act(async () => {
    mounted = mountCampusApp(api, container!);
  });
  await flush();

  await act(async () => {
    container!.querySelector('button')!.click();
    await Promise.resolve();
  });
  // 第一个事件已完成（连接仍为空）。
  current = { connected: true, connections: [] };
  await act(async () => {
    emitState();
    await Promise.resolve();
    await Promise.resolve();
  });
  // 第二个事件仍在途（后端已更新为含 Canvas 连接）。
  current = { connected: true, connections: [CANVAS_TICKET_CONNECTION] };
  await act(async () => {
    emitState();
    await Promise.resolve();
  });
  await act(async () => {
    resolveLogin({ connected: true, connections: [] });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container!.textContent).toContain('已关联 Canvas 自动续票');

  // 第二个事件旧响应晚到也不得覆盖。
  await act(async () => {
    resolveSecondSync({ connected: true, connections: [] });
    await Promise.resolve();
  });
  expect(container!.textContent).toContain('已关联 Canvas 自动续票');
});
