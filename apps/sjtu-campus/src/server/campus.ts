import { randomBytes, randomUUID } from 'node:crypto';
import type { AppContext } from '@dela-agent/sdk';
import { z } from 'zod';
import { video } from './video';
import { teachingSite } from './teaching';

const origin = 'https://pan.sjtu.edu.cn';
const panAuthorizeBase = `${origin}/user/v1/sign-in/sso-login-redirect/xpw8ou8y`;
const CLEANUP_KEY = 'cleanup.pending';

class AutoExpiredOpenError extends Error {}

export function createPanLoginUrl(nonce: string) {
  const url = new URL(panAuthorizeBase);
  url.searchParams.set('auto_redirect', 'true');
  url.searchParams.set('from', 'web');
  url.searchParams.set('custom_state', nonce);
  return url.href;
}

function matchesPanNonce(value: string, expectedNonce: string): boolean {
  return value === expectedNonce || value === `oauth_v1_web_${expectedNonce}`;
}

export function isValidPanCallback(address: string, expectedNonce: string): boolean {
  if (!expectedNonce) return false;
  try {
    const target = new URL(address);
    if (target.origin !== origin) return false;
    const codes = target.searchParams.getAll('code');
    if (codes.length !== 1) return false;
    const code = codes[0]?.trim();
    if (!code) return false;
    const states = target.searchParams.getAll('state');
    const customStates = target.searchParams.getAll('custom_state');
    if (states.length > 1 || customStates.length > 1) return false;
    if (states.length === 0 && customStates.length === 0) return false;
    if (states.length === 1 && !matchesPanNonce(states[0]!, expectedNonce)) return false;
    if (customStates.length === 1 && !matchesPanNonce(customStates[0]!, expectedNonce))
      return false;
    return true;
  } catch {
    return false;
  }
}

const allowed: Record<string, string[]> = {
  'sjtu.classroom': ['classroom.read', 'classroom.media'],
  'sjtu.jcourse': ['teaching.read'],
  'sjtu.academics': ['teaching.read'],
  'sjtu.timetable': ['teaching.read', 'graduate.read'],
  'sjtu.pan': ['pan.authorize'],
};
const connection = z.object({
  name: z.string(),
  caller: z.string(),
  input: z.unknown(),
  recipient: z.uuid(),
});

export function campus(ctx: AppContext) {
  let activeOpen: { background: boolean; cancel: () => void; done: Promise<void> } | null = null;
  let marking = Promise.resolve();
  let generation = 0;
  let explicitLogoutCount = 0;
  let closing = false;
  let cleanupPending = false;
  let closingReason: 'explicit' | 'expiry' | undefined;
  let closingTask: Promise<void> | undefined;
  let hadCookies = false;
  function session(at: number) {
    const sessionAbort = new AbortController();
    const sessionExplicitAt = explicitLogoutCount;
    let autoExpired = false;
    let retryConsumed = false;
    function ensureActive() {
      if (closing || cleanupPending || generation !== at) throw new Error('校园登录已退出');
    }
    const markSignedIn = async (videoOwner?: string) => {
      ensureActive();
      // 串行更新身份。退出会等待最后一次写入，旧请求不能在清理后覆盖新身份。
      marking = marking
        .catch(() => {})
        .then(async () => {
          ensureActive();
          let changed = false;
          if (!(await ctx.storage.get('session'))) {
            ensureActive();
            await ctx.storage.set('session', randomUUID());
            changed = true;
          }
          if (videoOwner && (await ctx.storage.get('video.owner')) !== videoOwner) {
            ensureActive();
            await ctx.storage.set('video.owner', videoOwner);
            changed = true;
          }
          ensureActive();
          if (changed) ctx.publish('state');
        });
      return marking;
    };
    async function open(
      options: Parameters<AppContext['browser']['open']>[0],
      check?: () => Promise<boolean>,
      match?: (address: string) => boolean,
    ) {
      if (autoExpired && !closing && sessionExplicitAt === explicitLogoutCount) {
        throw new AutoExpiredOpenError('校园登录已自动过期');
      }
      ensureActive();
      if (activeOpen) {
        if (!options.background && activeOpen.background) {
          const prev = activeOpen;
          prev.cancel();
          await prev.done.catch(() => {});
          ensureActive();
        }
        if (activeOpen) throw new Error('另一个登录窗口正在使用，请先完成该登录');
      }
      let address: string | null = null;
      let busy = false;
      let closed = false;
      let settled = false;
      let finish!: (value: string | null) => void;
      const result = new Promise<string | null>((resolve) => {
        finish = (value) => {
          if (settled) return;
          settled = true;
          resolve(value);
        };
      });
      let resolveDone!: () => void;
      const done = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      const slot = {
        background: Boolean(options.background),
        cancel: () => finish(null),
        done,
      };
      if (ctx.signal.aborted || sessionAbort.signal.aborted) {
        finish(null);
        ensureActive();
        return null;
      }
      activeOpen = slot;
      const inspect = async () => {
        if (!check || busy || !address || closed || closing || generation !== at) return;
        busy = true;
        try {
          if (await check()) finish(address);
        } catch {
          // 未登录的站点可能返回登录页，继续等待有效身份或用户关闭窗口。
        } finally {
          busy = false;
        }
      };
      const off = ctx.browser.onNavigation((value) => {
        if (value === null) {
          closed = true;
          finish(null);
          return;
        }
        let target: URL;
        try {
          target = new URL(value);
        } catch {
          return;
        }
        if (!check) {
          const matched = match
            ? match(value)
            : target.origin === origin && Boolean(target.searchParams.get('code'));
          if (matched) finish(value);
          return;
        }
        address =
          target.origin === new URL(options.url).origin || target.origin === 'https://v.sjtu.edu.cn'
            ? value
            : null;
        void inspect();
      });
      const stop = () => finish(null);
      const timer = setTimeout(stop, options.background ? 20000 : 110000);
      const poll = check ? setInterval(() => void inspect(), 800) : undefined;
      ctx.signal.addEventListener('abort', stop, { once: true });
      sessionAbort.signal.addEventListener('abort', stop, { once: true });
      try {
        const loading = ctx.browser.open(options);
        // 晚于 result 结算的拒绝不能变成未处理拒绝；早到拒绝仍会通过 Promise.race 抛出。
        void loading.catch(() => {});
        await Promise.race([loading, result]);
        const outcome = await result;
        ensureActive();
        return outcome;
      } finally {
        off();
        clearTimeout(timer);
        clearInterval(poll);
        ctx.signal.removeEventListener('abort', stop);
        sessionAbort.signal.removeEventListener('abort', stop);
        if (!closed && !ctx.signal.aborted && activeOpen === slot)
          await ctx.browser.close().catch(() => {});
        if (activeOpen === slot) activeOpen = null;
        resolveDone();
      }
    }
    async function handleMissingCookies() {
      if (closing || generation !== at) return;
      let hasStale = hadCookies;
      if (!hasStale) {
        try {
          const [s, v, p] = await Promise.all([
            ctx.storage.get('session'),
            ctx.storage.get('video.owner'),
            ctx.storage.get(CLEANUP_KEY),
          ]);
          hasStale = Boolean(s || v || p);
        } catch {
          // 观察到 Cookie 消失却无法确认历史存储是否为空时，必须先隔离。
          // 但旧会话迟到的存储异常绝对不得污染或撤销新会话。
          if (closing || generation !== at) return;
          cleanupPending = true;
          await ctx.storage.set(CLEANUP_KEY, '1').catch(() => {});
          return;
        }
      }
      if (closing || generation !== at || !hasStale) return;
      autoExpired = true;
      await logout('expiry').catch(() => {});
    }
    async function observeCookies(url?: string): Promise<boolean> {
      const has = await ctx.browser.hasCookies(url);
      if (!has && !url) await handleMissingCookies();
      return has;
    }
    const active: AppContext = {
      ...ctx,
      storage: {
        ...ctx.storage,
        get: async <T = unknown>(key: string) => {
          ensureActive();
          const value = await ctx.storage.get<T>(key);
          ensureActive();
          return value;
        },
      },
      connections: {
        ...ctx.connections,
        list: async () => {
          ensureActive();
          const items = await ctx.connections.list();
          ensureActive();
          return items;
        },
        call: async <T = unknown>(name: string, input?: unknown) => {
          ensureActive();
          const value = await ctx.connections.call<T>(name, input);
          ensureActive();
          return value;
        },
      },
      browser: {
        ...ctx.browser,
        hasCookies: (url?: string) => observeCookies(url),
        request: async (...args) => {
          ensureActive();
          const response = await ctx.browser.request(...args);
          ensureActive();
          return response;
        },
      },
    };
    const classroom = video(active, markSignedIn, open);
    const teaching = teachingSite(active, markSignedIn, open);
    async function account(name?: string, options?: { strict?: boolean }) {
      if (closing || cleanupPending || at !== generation) return null;
      if (!(await observeCookies())) return null;
      if (closing || cleanupPending || at !== generation) return null;
      const isVideo = Boolean(name?.startsWith('classroom.'));
      let pending: unknown;
      let sessionVal: string | null;
      let videoVal: string | null;
      try {
        [pending, sessionVal, videoVal] = await Promise.all([
          ctx.storage.get(CLEANUP_KEY),
          ctx.storage.get<string>('session'),
          isVideo ? ctx.storage.get<string>('video.owner') : Promise.resolve(null),
        ]);
      } catch (error) {
        if (options?.strict) {
          throw new Error('无法核对当前校园登录状态，请稍后重试', { cause: error });
        }
        return null;
      }
      if (pending || (!sessionVal && Boolean(videoVal))) {
        if (!closing && generation === at) {
          cleanupPending = true;
          autoExpired = true;
          await logout('expiry').catch(() => {});
        }
        return null;
      }
      if (closing || cleanupPending || at !== generation) return null;
      if (!(await observeCookies())) return null;
      if (closing || cleanupPending || at !== generation) return null;
      return isVideo ? videoVal : sessionVal;
    }
    async function authorize(interactive: boolean) {
      if (!interactive && !(await account())) throw new Error('请先在校园登录应用中登录');
      ensureActive();
      const nonce = randomBytes(16).toString('base64url');
      const address = await open(
        {
          url: createPanLoginUrl(nonce),
          title: '连接交大云盘',
          background: !interactive,
        },
        undefined,
        (value) => isValidPanCallback(value, nonce),
      );
      if (!address) throw new Error('未完成云盘授权');
      if (!isValidPanCallback(address, nonce)) throw new Error('云盘登录未返回有效授权');
      const code = new URL(address).searchParams.get('code')!.trim();
      await markSignedIn();
      return code;
    }
    function dispose() {
      sessionAbort.abort(new Error('校园登录已退出'));
      classroom.reset();
    }
    return {
      classroom,
      teaching,
      account,
      authorize,
      dispose,
      claimAutoExpiryRetry() {
        if (!autoExpired || retryConsumed || sessionExplicitAt !== explicitLogoutCount)
          return false;
        retryConsumed = true;
        return true;
      },
    };
  }
  let current = session(generation);
  const offConnections = ctx.connections.onDidChange(() => {
    ctx.publish('state');
  });
  const cleanup = () => {
    offConnections();
    current.dispose();
  };
  ctx.signal.addEventListener('abort', cleanup, { once: true });
  async function readAccount(name?: string): Promise<string | null> {
    if (closing) {
      if (closingReason === 'expiry' && closingTask) await closingTask.catch(() => {});
      else return null;
    }
    try {
      const active = await activeSession();
      return await active.account(name);
    } catch {
      return null;
    }
  }
  const state = async () => ({
    connected: !!(await readAccount()),
    connections: await ctx.connections.list(),
  });
  async function logout(reason: 'explicit' | 'expiry' = 'explicit') {
    if (closing) {
      if (reason === 'explicit') {
        if (closingReason === 'explicit') throw new Error('正在退出校园登录');
        closingReason = 'explicit';
        explicitLogoutCount++;
      }
      return closingTask!;
    }
    closing = true;
    closingReason = reason;
    cleanupPending = true;
    if (reason === 'explicit') explicitLogoutCount++;
    let succeeded = false;
    closingTask = (async () => {
      try {
        const previous = current;
        generation++;
        checking = undefined;
        previous.dispose();
        if (activeOpen) {
          activeOpen.cancel();
          await activeOpen.done.catch(() => {});
        }
        await ctx.storage.set(CLEANUP_KEY, '1').catch(() => {});
        const errors: unknown[] = [];
        try {
          await ctx.browser.clear();
        } catch (error) {
          errors.push(error);
        }
        await marking.catch(() => {});
        try {
          await ctx.storage.delete('session');
        } catch (error) {
          errors.push(error);
        }
        try {
          await ctx.storage.delete('video.owner');
        } catch (error) {
          errors.push(error);
        }
        if (errors.length === 0) {
          try {
            await ctx.storage.delete(CLEANUP_KEY);
          } catch (error) {
            errors.push(error);
          }
        }
        if (errors.length > 0) {
          await ctx.storage.set(CLEANUP_KEY, '1').catch(() => {});
          throw errors[0];
        }
        cleanupPending = false;
        succeeded = true;
      } finally {
        hadCookies = false;
        current = session(generation);
        closing = false;
        closingReason = undefined;
        closingTask = undefined;
      }
      if (succeeded) {
        try {
          await ctx.refresh('account');
        } finally {
          ctx.publish('state');
        }
      }
    })();
    return closingTask;
  }
  // 登录站点的第一次请求就可能写入匿名 Cookie。先检查上次会话，过期时连同
  // 缓存的视频身份和仍在进行的旧请求一起作废。正常的站点续票沿用当前标记。
  let checking: Promise<typeof current> | undefined;
  async function activeSession() {
    const callerExplicitAt = explicitLogoutCount;
    if (closing) {
      if (closingReason === 'expiry' && closingTask) {
        await closingTask;
        if (callerExplicitAt !== explicitLogoutCount) throw new Error('校园登录已退出');
        if (cleanupPending) throw new Error('校园登录清理未完成，请重试');
        return current;
      }
      throw new Error('正在退出校园登录');
    }
    let task = checking;
    if (!task) {
      const created = (async () => {
        const before = current;
        const checkExplicitAt = explicitLogoutCount;
        if (cleanupPending) {
          await logout('expiry');
          if (checkExplicitAt !== explicitLogoutCount) throw new Error('校园登录已退出');
          return current;
        }
        const cookies = await ctx.browser.hasCookies();
        let sessionVal: unknown = null;
        let videoVal: unknown = null;
        let persistedPending: unknown = null;
        try {
          [sessionVal, videoVal, persistedPending] = await Promise.all([
            ctx.storage.get('session'),
            ctx.storage.get('video.owner'),
            ctx.storage.get(CLEANUP_KEY),
          ]);
        } catch (error) {
          if (
            !cookies &&
            !closing &&
            before === current &&
            checkExplicitAt === explicitLogoutCount
          ) {
            cleanupPending = true;
            await ctx.storage.set(CLEANUP_KEY, '1').catch(() => {});
          }
          throw error;
        }
        const inconsistent = Boolean(persistedPending) || (!sessionVal && Boolean(videoVal));
        // 第一次身份请求也可能仍在路上，此时旧标记还没写入。
        const expired = !cookies && (hadCookies || Boolean(sessionVal) || Boolean(videoVal));
        if ((closing && closingReason === 'explicit') || checkExplicitAt !== explicitLogoutCount)
          throw new Error('校园登录已退出');
        if (before !== current) return current;
        if (inconsistent || expired) {
          await logout('expiry');
          if (checkExplicitAt !== explicitLogoutCount) throw new Error('校园登录已退出');
        } else {
          hadCookies = cookies;
        }
        return current;
      })().finally(() => {
        if (checking === created) checking = undefined;
      });
      checking = created;
      task = created;
    }
    const active = await task;
    if (callerExplicitAt !== explicitLogoutCount) throw new Error('校园登录已退出');
    if (cleanupPending) throw new Error('校园登录清理未完成，请重试');
    return active;
  }
  return {
    dispose: cleanup,
    async call(method: string) {
      switch (method) {
        case 'state':
          return state();
        case 'login': {
          const explicitAt = explicitLogoutCount;
          let active = await activeSession();
          if (await active.account(undefined, { strict: true }))
            throw new Error('请先退出当前校园登录');
          if (explicitAt !== explicitLogoutCount) throw new Error('校园登录已退出');
          if (active !== current) {
            active = await activeSession();
            if (explicitAt !== explicitLogoutCount) throw new Error('校园登录已退出');
            if (await active.account(undefined, { strict: true }))
              throw new Error('请先退出当前校园登录');
          }
          await active.teaching.login();
          try {
            await ctx.refresh('account');
          } finally {
            ctx.publish('state');
          }
          return state();
        }
        case 'logout':
          if (
            await ctx.dialogs.confirm(
              '退出校园登录？',
              '这会清除本应用的网页登录状态。使用此连接的应用需要重新登录，已导出的文件将保留。',
            )
          )
            await logout('explicit');
          return state();
        default:
          throw new Error('不支持的校园登录操作');
      }
    },
    provide: {
      account: (request?: { name: string }) => readAccount(request?.name),
      async 'resources.check'(input: unknown) {
        if (closing && closingReason === 'explicit') return false;
        try {
          return await (await activeSession()).classroom.check(input);
        } catch {
          return false;
        }
      },
      async 'resources.refresh'(input: unknown) {
        return (await activeSession()).classroom.refresh(input);
      },
      async 'connection.call'(input: unknown) {
        const { name, caller, input: payload, recipient } = connection.parse(input);
        if (!allowed[caller]?.includes(name)) throw new Error('此应用没有使用该校园连接的权限');
        const explicitAt = explicitLogoutCount;
        const isInteractiveCall =
          (name === 'classroom.read' && payload === 'login') ||
          ((name === 'teaching.read' || name === 'graduate.read') &&
            typeof payload === 'object' &&
            payload !== null &&
            (payload as { interactive?: unknown }).interactive === true);
        let active = await activeSession();
        let at = generation;
        const invoke = (target: typeof active, skipInitialCheck: boolean) => {
          if (name === 'classroom.read') return target.classroom.read(payload, skipInitialCheck);
          if (name === 'classroom.media') return target.classroom.media(payload, recipient);
          if (name === 'pan.authorize')
            return target.authorize(
              z.object({ interactive: z.boolean() }).parse(payload).interactive,
            );
          if (payload === 'account') return target.account(name);
          return target.teaching.read(caller, name === 'graduate.read', payload, skipInitialCheck);
        };
        let result: unknown;
        try {
          result = await invoke(active, false);
        } catch (error) {
          if (
            isInteractiveCall &&
            error instanceof AutoExpiredOpenError &&
            explicitAt === explicitLogoutCount &&
            active.claimAutoExpiryRetry()
          ) {
            active = await activeSession();
            if (explicitAt !== explicitLogoutCount) throw new Error('校园登录已退出');
            at = generation;
            result = await invoke(active, true);
          } else {
            throw error instanceof AutoExpiredOpenError ? new Error('校园登录已退出') : error;
          }
        }
        if (generation !== at || explicitAt !== explicitLogoutCount)
          throw new Error('校园登录已退出');
        return result;
      },
    },
  };
}
