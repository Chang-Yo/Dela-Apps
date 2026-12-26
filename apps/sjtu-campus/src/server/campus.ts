import { randomUUID } from 'node:crypto';
import type { AppContext } from '@dela-agent/sdk';
import { z } from 'zod';
import { video } from './video';
import { teachingSite } from './teaching';

const origin = 'https://pan.sjtu.edu.cn';
const loginUrl = `${origin}/user/v1/sign-in/sso-login-redirect/xpw8ou8y?auto_redirect=true&from=web&custom_state=4ycSqbzfqM9mPuzOKmvTUQ%25253D%25253D`;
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
  let opening = false;
  let marking = Promise.resolve();
  let generation = 0;
  let closing = false;
  let hadCookies = false;
  function session(at: number) {
    function ensureActive() {
      if (closing || generation !== at) throw new Error('校园登录已退出');
    }
    const markSignedIn = async (videoOwner?: string) => {
      ensureActive();
      // 串行更新身份。退出会等待最后一次写入，旧请求不能在清理后覆盖新身份。
      marking = marking
        .catch(() => {})
        .then(async () => {
          ensureActive();
          if (!(await ctx.storage.get('session'))) {
            ensureActive();
            await ctx.storage.set('session', randomUUID());
          }
          if (videoOwner && (await ctx.storage.get('video.owner')) !== videoOwner) {
            ensureActive();
            await ctx.storage.set('video.owner', videoOwner);
          }
          ensureActive();
        });
      return marking;
    };
    async function open(
      options: Parameters<AppContext['browser']['open']>[0],
      check?: () => Promise<boolean>,
    ) {
      ensureActive();
      if (opening) throw new Error('另一个登录窗口正在使用，请先完成该登录');
      opening = true;
      let address: string | null = null;
      let busy = false;
      let closed = false;
      let finish!: (address: string | null) => void;
      const result = new Promise<string | null>((resolve) => {
        finish = resolve;
      });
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
        const target = new URL(value);
        if (!check) {
          if (target.origin === origin && target.searchParams.get('code')) finish(value);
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
      try {
        const loading = ctx.browser.open(options);
        await Promise.race([loading, result]);
        return await result;
      } finally {
        off();
        clearTimeout(timer);
        clearInterval(poll);
        ctx.signal.removeEventListener('abort', stop);
        if (!closed && !ctx.signal.aborted && generation === at)
          await ctx.browser.close().catch(() => {});
        opening = false;
      }
    }
    const active: AppContext = {
      ...ctx,
      browser: {
        ...ctx.browser,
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
    async function account(name?: string) {
      if (!(await ctx.browser.hasCookies())) return null;
      const key = name?.startsWith('classroom.') ? 'video.owner' : 'session';
      const value = await ctx.storage.get<string>(key);
      return closing || at !== generation ? null : value;
    }
    async function authorize(interactive: boolean) {
      if (!interactive && !(await account())) throw new Error('请先在校园登录应用中登录');
      ensureActive();
      const address = await open({
        url: loginUrl,
        title: '连接交大云盘',
        background: !interactive,
      });
      if (!address) throw new Error('未完成云盘授权');
      const target = new URL(address);
      const code = target.searchParams.get('code');
      if (target.origin !== origin || !code) throw new Error('云盘登录未返回有效授权');
      await markSignedIn();
      return code;
    }
    return { classroom, teaching, account, authorize };
  }
  let current = session(generation);
  const state = async () => ({
    connected: !!(await current.account()),
    connections: await ctx.connections.list(),
  });
  async function logout() {
    if (closing) throw new Error('正在退出校园登录');
    closing = true;
    generation++;
    try {
      await ctx.browser.clear();
      await marking.catch(() => {});
      await ctx.storage.delete('session');
      await ctx.storage.delete('video.owner');
    } finally {
      hadCookies = false;
      current = session(generation);
      closing = false;
    }
    await ctx.refresh('account');
  }
  // 登录站点的第一次请求就可能写入匿名 Cookie。先检查上次会话，过期时连同
  // 缓存的视频身份和仍在进行的旧请求一起作废。正常的站点续票沿用当前标记。
  let checking: Promise<typeof current> | undefined;
  function activeSession() {
    if (closing) throw new Error('正在退出校园登录');
    checking ??= (async () => {
      const before = current;
      const cookies = await ctx.browser.hasCookies();
      // 第一次身份请求也可能仍在路上，此时旧标记还没写入。
      const expired =
        !cookies &&
        (hadCookies ||
          (await ctx.storage.get('session')) ||
          (await ctx.storage.get('video.owner')));
      if (closing || before !== current) throw new Error('校园登录已退出');
      if (expired) await logout();
      else hadCookies = cookies;
      return current;
    })().finally(() => {
      checking = undefined;
    });
    return checking;
  }
  return {
    async call(method: string) {
      switch (method) {
        case 'state':
          return state();
        case 'login': {
          const { account, teaching } = await activeSession();
          if (await account()) throw new Error('请先退出当前校园登录');
          await teaching.login();
          await ctx.refresh('account');
          return state();
        }
        case 'logout':
          if (
            await ctx.dialogs.confirm(
              '退出校园登录？',
              '这会清除本应用的网页登录状态。使用此连接的应用需要重新登录，已导出的文件将保留。',
            )
          )
            await logout();
          return state();
        default:
          throw new Error('不支持的校园登录操作');
      }
    },
    provide: {
      account: (request?: { name: string }) => (closing ? null : current.account(request?.name)),
      async 'resources.check'(input: unknown) {
        return !closing && (await activeSession()).classroom.check(input);
      },
      async 'resources.refresh'(input: unknown) {
        return (await activeSession()).classroom.refresh(input);
      },
      async 'connection.call'(input: unknown) {
        const { name, caller, input: payload, recipient } = connection.parse(input);
        if (!allowed[caller]?.includes(name)) throw new Error('此应用没有使用该校园连接的权限');
        const { account, classroom, teaching, authorize } = await activeSession();
        const at = generation;
        async function invoke() {
          if (name === 'classroom.read') return classroom.read(payload);
          if (name === 'classroom.media') return classroom.media(payload, recipient);
          if (name === 'pan.authorize')
            return authorize(z.object({ interactive: z.boolean() }).parse(payload).interactive);
          if (payload === 'account') return account(name);
          return teaching.read(caller, name === 'graduate.read', payload);
        }
        const result = await invoke();
        if (generation !== at) throw new Error('校园登录已退出');
        return result;
      },
    },
  };
}
