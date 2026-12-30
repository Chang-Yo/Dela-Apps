import type { AppContext } from '@dela-agent/sdk';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { z } from 'zod';

const VIDEO_HOME = 'https://v.sjtu.edu.cn/jy-application-resourcemanage-ui/';
const BASE = 'https://v.sjtu.edu.cn/jy-application-resourcemanage/v1';
// 官方页面自用的身份接口；Canvas LTI 取得的会话 Cookie 只作用于该路径，/cloud-rbac 不认。
const ME = 'https://v.sjtu.edu.cn/jy-application-resourcemanage/authority/me';
const loginError = () => new Error('校园会话已失效，请登录交大视频');

const object = z.record(z.string(), z.unknown());
const id = z.coerce.number().int().positive();
class LoginRequired extends Error {}
const resource = z
  .string()
  .max(1024)
  .refine((value) => {
    const url = new URL(value, BASE + '/');
    if (
      url.origin !== 'https://v.sjtu.edu.cn' ||
      !url.href.startsWith(BASE + '/') ||
      url.href !== value
    )
      return false;
    const name = url.pathname.slice(new URL(BASE).pathname.length + 1);
    const allowed = new Set([
      'list/termYear',
      'myself/curriculum',
      'group_subject_vod_list/t-1',
      'subject_vod_list_new',
    ]);
    if (!allowed.has(name) && !/^course\/ai\/translate\/\d+$/.test(name)) return false;
    const keys = new Set([
      'acteId',
      'courBeginTime',
      'courEndTime',
      'teclIds',
      'page.pageIndex',
      'page.pageSize',
      'page.orders[0].asc',
      'page.orders[0].field',
      'useOriginal',
    ]);
    return (
      !url.hash &&
      [...url.searchParams].every(
        ([k, v]) => keys.has(k) && /^(?:\d{1,16}|true|false|courBeginTime)?$/.test(v),
      )
    );
  }, '课堂视频接口不在授权范围内');
export function parseStreams(
  payload: unknown,
): Array<{ url: string; view: number; duration: number }> {
  const parsed = z
    .object({
      courseVodViewList: z.array(
        z.object({
          url: z.string(),
          viewNum: id,
          vodTime: z.coerce.number().nonnegative().nullish(),
        }),
      ),
    })
    .safeParse(payload);
  if (!parsed.success) throw new Error('暂未获取到可播放录像，请稍后重试', { cause: parsed.error });
  return parsed.data.courseVodViewList.map((stream) => {
    const url = new URL(stream.url);
    if (
      url.protocol !== 'https:' ||
      url.hostname !== 'live.sjtu.edu.cn' ||
      (url.port && url.port !== '443') ||
      url.username ||
      url.password ||
      !url.pathname.toLowerCase().endsWith('.mp4')
    )
      throw new Error('交大视频返回了不支持的媒体地址');
    return { url: url.href, view: stream.viewNum, duration: stream.vodTime ?? 0 };
  });
}

const selected = z.object({ owner: z.string(), videoId: id, view: id });
export function video(
  ctx: AppContext,
  markSignedIn: (videoOwner: string) => Promise<void>,
  open: (
    options: Parameters<AppContext['browser']['open']>[0],
    check: () => Promise<boolean>,
  ) => Promise<string | null>,
) {
  async function request(url: string): Promise<unknown> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await ctx.browser.request(url, {
        headers: { Accept: 'application/json', Referer: VIDEO_HOME },
      });
      const { status } = response;
      if (
        [401, 403].includes(status) ||
        (url === ME && status === 500) ||
        (status >= 300 && status < 400)
      )
        throw new LoginRequired(loginError().message);
      if (attempt === 0 && [408, 500, 502, 503, 504].includes(status)) {
        await delay(250);
        continue;
      }
      if (status !== 200) throw new Error('交大视频未能响应，请稍后重试');
      try {
        return JSON.parse(response.body);
      } catch {
        throw new Error('交大视频返回了无效数据');
      }
    }
    throw new Error('交大视频暂时不可用');
  }
  async function identity() {
    const parsed = z
      .object({ code: z.coerce.string(), result: z.object({ user: object }) })
      .safeParse(await request(ME));
    if (!parsed.success || parsed.data.code !== '0') throw new LoginRequired(loginError().message);
    const user = parsed.data.result.user;
    const identifier = user.code ?? user.id ?? user.userId ?? user.userCode;
    if (
      (typeof identifier !== 'string' && typeof identifier !== 'number') ||
      !String(identifier).trim()
    )
      throw new Error('无法核对当前校园账号');
    return createHash('sha256').update(String(identifier)).digest('hex');
  }

  let checking: Promise<string> | undefined;
  let renewed: Promise<string> | undefined;
  let cached: { until: number; owner: string } | undefined;
  const reset = () => {
    cached = undefined;
  };
  const remember = async (owner: string) => {
    await markSignedIn(owner);
    cached = { owner, until: Date.now() + 10000 };
    return owner;
  };
  async function login(url: string, hidden: boolean) {
    reset();
    const address = await open(
      { url, title: '登录课堂视频', background: hidden },
      async () => !!(await identity()),
    );
    if (!address) throw loginError();
    return remember(await identity());
  }
  async function renew() {
    const name = 'sjtu.canvas/classroom.ticket';
    if (!(await ctx.connections.list()).includes(name)) throw loginError();
    const ticket = await ctx.connections.call<string | null>(name);
    if (!ticket) throw loginError();
    const url = new URL(ticket);
    if (url.origin !== 'https://oc.sjtu.edu.cn' || url.username || url.password) throw loginError();
    return login(url.href, true);
  }
  async function account(force = false) {
    if (force) reset();
    const snapshot = cached;
    if (!force && snapshot && snapshot.until > Date.now()) {
      const stored = await ctx.storage.get('video.owner');
      if (cached === snapshot && stored === snapshot.owner) return snapshot.owner;
      if (cached === snapshot) cached = undefined;
    }
    checking ??= identity()
      .then(remember)
      .catch(async (error: unknown) => {
        if (!(error instanceof LoginRequired)) throw error;
        reset();
        await ctx.browser.hasCookies();
        renewed ??= renew().finally(() => {
          renewed = undefined;
        });
        return renewed.catch((renewError: unknown) => {
          if (renewError instanceof Error && renewError.message.includes('退出')) throw renewError;
          throw loginError();
        });
      })
      .finally(() => {
        checking = undefined;
      });
    return checking;
  }
  async function checked(url: string, owner: string) {
    const value = await request(url).catch(async (error: unknown) => {
      if (!(error instanceof LoginRequired)) throw error;
      reset();
      if ((await account(true)) !== owner) throw new Error('登录已变化，请重新打开课堂视频');
      return request(url).catch(async (retryError: unknown) => {
        if (retryError instanceof LoginRequired) {
          reset();
          await ctx.browser.hasCookies().catch(() => {});
        }
        throw retryError;
      });
    });
    if ((await account()) !== owner) throw new Error('登录已变化，请重新打开课堂视频');
    return value;
  }
  const streams = async (videoId: number, owner: string) => {
    const data = object.parse(
      await checked(BASE + '/course_vod_urls_new?courseId=' + videoId, owner),
    );
    return parseStreams(data.result ?? data.data);
  };
  return {
    reset,
    async read(input: unknown, skipAccountCheck = false) {
      if (input === 'login') {
        if (skipAccountCheck) {
          await login(VIDEO_HOME, false);
          return { ok: true };
        }
        await account().catch(async () => {
          await ctx.browser.hasCookies();
          return login(VIDEO_HOME, false);
        });
        return { ok: true };
      }
      const url = resource.parse(input);
      return checked(url, await account());
    },
    async media(input: unknown, recipient: string) {
      const request =
        typeof input === 'object'
          ? z.strictObject({ download: id, view: id }).parse(input)
          : undefined;
      const videoId = request?.download ?? id.parse(input);
      const owner = await account();
      const current = await streams(videoId, owner);
      if (!current.length) throw new Error('暂未获取到可播放录像，请稍后重试');
      if (request) {
        const item = current.find((item) => item.view === request.view);
        if (!item) throw new Error('未找到此画面');
        return item.url;
      }
      return Promise.all(
        current.map(async ({ url, view, duration }) => ({
          view,
          duration,
          playbackUrl: (
            await ctx.resources.url({ url, recipient, refresh: { owner, videoId, view } })
          ).url,
        })),
      );
    },
    async refresh(input: unknown) {
      const { owner, videoId, view } = selected.parse(input);
      if ((await ctx.storage.get('video.owner')) !== owner || (await account(true)) !== owner)
        throw loginError();
      const item = (await streams(videoId, owner)).find((item) => item.view === view);
      if (!item) throw new Error('没有找到对应画面');
      return item.url;
    },
    async check(input: unknown) {
      const { owner } = selected.parse(input);
      return (
        (await ctx.storage.get('video.owner')) === owner &&
        owner === (await account().catch(() => null))
      );
    },
  };
}
