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
  let probe: (() => Promise<boolean>) | undefined;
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
    const open = async (
      options: Parameters<AppContext['browser']['open']>[0],
      check: () => Promise<boolean>,
    ) => {
      ensureActive();
      if (probe) throw new Error('另一个登录窗口正在使用，请先完成该登录');
      probe = check;
      try {
        return await ctx.browser.open(options);
      } finally {
        if (probe === check) probe = undefined;
      }
    };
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
      const address = await ctx.browser.open({
        url: loginUrl,
        title: '连接交大云盘',
        capture: ['code'],
        finish: [origin + '/'],
        hidden: !interactive,
      });
      if (!address) throw new Error('未完成云盘登录');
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
    probe = undefined;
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
    await ctx.invalidate();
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
          await ctx.invalidate();
          return state();
        }
        case 'logout':
          if (
            await ctx.dialog.confirm(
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
    async provide(method: string, input: unknown) {
      if (closing && method === 'account') return null;
      if (closing && method === 'media.check') return false;
      if (closing) throw new Error('正在退出校园登录');
      switch (method) {
        case 'account':
          return current.account(z.object({ name: z.string() }).optional().parse(input)?.name);
        case 'browser.check':
          return probe?.() ?? false;
        case 'media.check':
          return (await activeSession()).classroom.check(input);
        case 'media.refresh':
          return (await activeSession()).classroom.refresh(input);
        case 'connection.call': {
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
        }
        default:
          throw new Error('不支持的校园连接操作');
      }
    },
  };
}
