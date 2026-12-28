import { subscriptions } from '@dela-agent/sdk/channel';
import { serverContext, type AppContext, type Call } from '@dela-agent/sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import manifest from '../../../dela.app.json';
import { campus } from '../campus';
import { parseStreams } from '../video';

const base = 'https://v.sjtu.edu.cn/jy-application-resourcemanage';
const me = base + '/authority/me';
const resources = base + '/v1/';
const streamList = resources + 'course_vod_urls_new?courseId=12';
const mediaHost = 'https://live.sjtu.edu.cn/';
const ticketName = 'sjtu.canvas/classroom.ticket';
const ticket = 'https://oc.sjtu.edu.cn/login/otp?session_token=fixture';
const recipient = '3d2bfdd8-e205-46d1-b625-33569f3941b5';
const timetable = 'https://i.sjtu.edu.cn/kbcx/xskbcx_cxXsgrkb.html?gnmkdm=N2151';
const graduate = 'https://yjs.sjtu.edu.cn/gsapp/sys/wdkbapp/modules/xskcb/xspkjgcx.do';
const pan = 'https://pan.sjtu.edu.cn/';
const stream = (view: number, version = 'fixture') => ({
  url: `${mediaHost}lecture-${view}.mp4?sign=${version}`,
  viewNum: view,
  vodTime: 3000 + view,
});
function response(body: unknown, status = 200) {
  return {
    status,
    body: typeof body === 'string' ? body : JSON.stringify(body),
    headers: {},
    url: '',
  };
}
const identity = () =>
  response({ code: 0, result: { user: { code: 'student-fixture', displayName: 'private' } } });
type RequestOptions = Parameters<AppContext['browser']['request']>[1] & { url: string };
type OpenOptions = Parameters<AppContext['browser']['open']>[0];
type Issue = Parameters<AppContext['resources']['url']>[0] & {
  url: string;
  refresh: { owner: string; videoId: number; view: number };
};

// 使用实际 SDK 的消息格式，只有宿主响应由本测试替代。任何未预期的网络请求都直接失败。
function fixture() {
  const saved = new Map<string, unknown>();
  const browser = { cookies: false, connected: [] as string[], confirm: true };
  const request = vi
    .fn<(args: RequestOptions) => Promise<ReturnType<typeof response>>>()
    .mockImplementation(async ({ url }) => {
      if (url === me) return identity();
      if (url === streamList)
        return response({ result: { courseVodViewList: [stream(1), stream(5)] } });
      if (url.startsWith(resources)) return response({ result: [] });
      if (url === timetable) return response({ kbList: [] });
      if (url === graduate) return response({ rows: [] });
      throw new Error('Unexpected browser request');
    });
  const events = subscriptions();
  const publish = vi.fn();
  let windowId = 0;
  const open = vi.fn<(args: OpenOptions) => Promise<string | null>>().mockResolvedValue(null);
  const issue = vi.fn(
    async (args: Issue) => 'dela-resource://apps/page/fixture-' + args.refresh.view,
  );
  const exchange = vi.fn(async () => ticket);
  const call = vi.fn(async (method: string, payload?: unknown) => {
    const { key, value } = (payload ?? {}) as { key: string; value: unknown };
    switch (method) {
      case 'storage.get':
        return saved.get(key) ?? null;
      case 'storage.set':
        saved.set(key, value);
        return;
      case 'storage.delete':
        saved.delete(key);
        return;
      case 'browser.hasCookies':
        return browser.cookies;
      case 'browser.clear':
        browser.cookies = false;
        return;
      case 'browser.request':
        return request(payload as RequestOptions);
      case 'browser.open': {
        const window = ++windowId;
        const address = await open(payload as OpenOptions);
        if (window !== windowId) return;
        events.emit('browser.navigation', address);
        if (address)
          setImmediate(() => {
            if (window === windowId) events.emit('browser.navigation', null);
          });
        return;
      }
      case 'browser.close':
        windowId++;
        events.emit('browser.navigation', null);
        return;
      case 'resources.url':
        return { type: 'app-url', id: crypto.randomUUID(), url: await issue(payload as Issue) };
      case 'dialogs.confirm':
        return browser.confirm;
      case 'connections.list':
        return browser.connected;
      case 'connections.call':
        expect(payload).toMatchObject({ name: ticketName });
        return exchange();
      case 'app.refresh':
        return;
      default:
        throw new Error('Unexpected SDK operation ' + method);
    }
  });
  const ctx = serverContext(
    { ...manifest, capabilities: [] },
    call as Call,
    new AbortController().signal,
    publish,
    events.on,
  );
  const app = campus(ctx);
  const invoke = (caller: string, name: string, input: unknown) =>
    app.provide['connection.call']({ caller, name, input, recipient });
  const read = (input: unknown) => invoke('sjtu.classroom', 'classroom.read', input);
  const media = () => invoke('sjtu.classroom', 'classroom.media', 12);
  return {
    browser,
    request,
    open,
    issue,
    exchange,
    call,
    saved,
    app,
    ctx,
    events,
    publish,
    invoke,
    read,
    media,
  };
}
let host: ReturnType<typeof fixture>;
beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      throw new Error('No live network access');
    }),
  );
  host = fixture();
});
afterEach(() => {
  try {
    expect(globalThis.fetch).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it('不向页面提供宿主专用连接，只接受清单中列出的应用和操作组合', async () => {
  const allowed: Record<string, string[]> = {
    'sjtu.classroom': ['classroom.read', 'classroom.media'],
    'sjtu.academics': ['teaching.read'],
    'sjtu.jcourse': ['teaching.read'],
    'sjtu.timetable': ['teaching.read', 'graduate.read'],
    'sjtu.pan': ['pan.authorize'],
    'example.unrelated': [],
  };
  expect(new Set(Object.values(allowed).flat())).toEqual(new Set(manifest.contributes.connections));
  for (const [caller, names] of Object.entries(allowed)) {
    for (const name of [...manifest.contributes.connections, 'unknown']) {
      if (!names.includes(name))
        await expect(host.invoke(caller, name, 'login')).rejects.toThrow('权限');
    }
  }
  for (const method of ['connection.call', 'resources.check', 'resources.refresh', 'account']) {
    await expect(host.app.call(method)).rejects.toThrow('不支持');
  }
  await expect(
    host.app.provide['connection.call']({
      caller: 'sjtu.classroom',
      name: 'classroom.read',
      input: 'login',
    }),
  ).rejects.toThrow();
  expect(host.call).not.toHaveBeenCalled();
});

it('校园登录通过课表探测确认，取消退出不清除会话，确认退出后撤回身份并通知宿主', async () => {
  const { app, browser, saved, open, request, call, invoke } = host;
  expect(await app.call('state')).toEqual({ connected: false, connections: [] });
  open.mockImplementationOnce(async (options) => {
    expect(options).toMatchObject({
      url: 'https://i.sjtu.edu.cn/jaccountlogin',
      background: false,
    });
    browser.cookies = true;
    return 'https://i.sjtu.edu.cn/';
  });
  expect(await app.call('login')).toMatchObject({ connected: true });
  expect(request).toHaveBeenCalledWith(expect.objectContaining({ url: timetable, method: 'POST' }));
  const owner = await app.provide.account();
  expect(owner).toBeTruthy();
  expect(await invoke('sjtu.timetable', 'teaching.read', 'account')).toBe(owner);
  expect(await campus(host.ctx).provide['account']({ name: 'teaching.read' })).toBe(owner);
  await expect(app.call('login')).rejects.toThrow('退出');
  browser.confirm = false;
  expect(await app.call('logout')).toMatchObject({ connected: true });
  expect(saved.get('session')).toBe(owner);
  expect(call).not.toHaveBeenCalledWith('browser.clear');
  browser.confirm = true;
  expect(await app.call('logout')).toMatchObject({ connected: false });
  expect(saved.size).toBe(0);
  expect(await app.provide.account()).toBeNull();
  expect(call.mock.calls.filter(([method]) => method === 'app.refresh')).toHaveLength(2);
});

it('无课表的响应不能作为登录凭据，取消后可重试，并发重试只启动一个窗口', async () => {
  host.request.mockResolvedValueOnce(response({ error: 'not authorized' }));
  host.open.mockResolvedValueOnce('https://i.sjtu.edu.cn/');
  await expect(host.app.call('login')).rejects.toThrow('未完成');
  expect(host.saved.size).toBe(0);
  host.open.mockClear().mockImplementationOnce(async () => {
    host.browser.cookies = true;
    return 'https://i.sjtu.edu.cn/';
  });
  const results = await Promise.all([host.app.call('login'), host.app.call('login')]);
  expect(results).toMatchObject([{ connected: true }, { connected: true }]);
  expect(host.open).toHaveBeenCalledTimes(1);
});

it.each(['login', 'teaching', 'graduate', 'pan', 'video'])(
  '%s 登录前清理自然过期的校园身份，不能沿用旧课表或旧视频标记',
  async (service) => {
    const { saved, browser, request, app, invoke, read, open } = host;
    saved.set('session', 'expired-session');
    saved.set('video.owner', 'expired-video');
    expect(await app.call('state')).toMatchObject({ connected: false });
    open.mockImplementationOnce(async (options) => {
      expect(options.background).toBe(false);
      expect(saved.size).toBe(0);
      browser.cookies = true;
      expect(await app.provide['account']({ name: 'teaching.read' })).toBeNull();
      expect(await app.provide['account']({ name: 'classroom.read' })).toBeNull();
      if (service === 'pan') {
        const nonce = new URL(options.url).searchParams.get('custom_state') ?? '';
        return `${pan}?code=fresh&state=oauth_v1_web_${encodeURIComponent(nonce)}`;
      }
      return options.url;
    });
    if (service === 'login') await app.call('login');
    else if (service === 'pan') await invoke('sjtu.pan', 'pan.authorize', { interactive: true });
    else if (service === 'video') {
      request.mockResolvedValueOnce(response('', 401));
      await read('login');
    } else {
      request
        .mockImplementationOnce(async () => {
          // 即使登录页写下匿名 Cookie，也不能让已经失效的登录标记再次可见。
          browser.cookies = true;
          return response('<html>login</html>');
        })
        .mockResolvedValueOnce(response(service === 'graduate' ? { rows: [] } : { kbList: [] }));
      await invoke('sjtu.timetable', service + '.read', {
        url: service === 'graduate' ? graduate : timetable,
        method: 'POST',
        interactive: true,
      });
    }
    expect(open).toHaveBeenCalledTimes(1);
    expect(saved.get('session')).toBeTruthy();
    expect(saved.get('session')).not.toBe('expired-session');
    if (service === 'video') {
      expect(saved.get('video.owner')).toBeTruthy();
      expect(saved.get('video.owner')).not.toBe('expired-video');
    } else expect(saved.has('video.owner')).toBe(false);
  },
);

it.each([true, false])(
  '旧视频请求不能在重登后恢复此前身份或签发播放地址（已有标记 %s）',
  async (stored) => {
    const { browser, saved, request, media, open, app, issue } = host;
    browser.cookies = true;
    if (stored) {
      saved.set('session', 'expired-session');
      saved.set('video.owner', 'expired-video');
    }
    let resolve!: (value: ReturnType<typeof response>) => void;
    request.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const pending = media();
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    browser.cookies = false;
    open.mockImplementationOnce(async () => {
      browser.cookies = true;
      return 'https://i.sjtu.edu.cn/';
    });
    await Promise.all([app.call('login'), app.call('login')]);
    expect(open).toHaveBeenCalledTimes(1);
    const fresh = saved.get('session');
    expect(fresh).toBeTruthy();
    expect(fresh).not.toBe('expired-session');
    resolve(identity());
    await expect(pending).rejects.toThrow('退出');
    expect(saved.get('session')).toBe(fresh);
    expect(saved.has('video.owner')).toBe(false);
    expect(issue).not.toHaveBeenCalled();
  },
);

it('现有校园会话静默续票不改变课表和视频缓存的身份', async () => {
  const { browser, saved, call, read, request, open, invoke } = host;
  browser.cookies = true;
  browser.connected = [ticketName];
  saved.set('session', 'current-session');
  request.mockResolvedValueOnce(response('', 401));
  open.mockResolvedValueOnce(base).mockImplementationOnce(async (options) => {
    const nonce = new URL(options.url).searchParams.get('custom_state') ?? '';
    return `${pan}?code=renewed&state=oauth_v1_web_${encodeURIComponent(nonce)}`;
  });
  await read('login');
  const owner = saved.get('video.owner');
  expect(owner).toBeTruthy();
  await invoke('sjtu.pan', 'pan.authorize', { interactive: false });
  await invoke('sjtu.timetable', 'teaching.read', { url: timetable, method: 'POST' });
  expect(saved.get('session')).toBe('current-session');
  expect(saved.get('video.owner')).toBe(owner);
  expect(call).not.toHaveBeenCalledWith('browser.clear');
});

it('课表查询遇到登录过期时只在允许交互的场景打开登录，并按原参数重试', async () => {
  const invoke = (interactive: boolean) =>
    host.invoke('sjtu.timetable', 'teaching.read', {
      url: timetable,
      method: 'POST',
      body: 'xnm=2026&xqm=3',
      interactive,
    });
  host.request.mockResolvedValueOnce(response('', 901)).mockResolvedValueOnce(response('', 302));
  await expect(invoke(false)).rejects.toThrow('登录');
  expect(host.open).not.toHaveBeenCalled();
  host.open.mockImplementationOnce(async (options) => {
    host.browser.cookies = true;
    expect(options.background).toBe(false);
    return 'https://i.sjtu.edu.cn/';
  });
  await expect(invoke(true)).resolves.toMatchObject({ status: 200, body: '{"kbList":[]}' });
  expect(host.request.mock.calls[2]?.[0]).toMatchObject({
    url: timetable,
    method: 'POST',
    body: expect.stringContaining('kzlx=ck'),
  });
  expect(host.request.mock.calls[1]).toEqual(host.request.mock.calls[3]);
  expect(await host.invoke('sjtu.timetable', 'teaching.read', 'account')).toBeTruthy();
});

it('研究生查询探活使用原站点，登录页不冒充课表 JSON，成功后只回传原查询结果', async () => {
  host.browser.cookies = true;
  host.saved.set('session', 'current-session');
  host.request
    .mockResolvedValueOnce(response('<html>login</html>'))
    .mockResolvedValueOnce(response({ rows: [] }))
    .mockResolvedValueOnce(response({ rows: [1] }));
  host.open.mockImplementationOnce(async (options) => {
    expect(options.url).toContain('https://yjs.sjtu.edu.cn/');
    expect(options).toMatchObject({ background: true });
    host.browser.cookies = true;
    return graduate;
  });
  await expect(
    host.invoke('sjtu.timetable', 'graduate.read', {
      url: graduate,
      method: 'POST',
      interactive: false,
    }),
  ).resolves.toMatchObject({ body: '{"rows":[1]}' });
  expect(host.request.mock.calls.map(([args]) => args.url)).toEqual([graduate, graduate, graduate]);
});

it('云盘静默续期要求存在登录态，交互授权只返回可信回跳地址的临时代码', async () => {
  const authorize = (interactive: boolean) =>
    host.invoke('sjtu.pan', 'pan.authorize', { interactive });
  await expect(authorize(false)).rejects.toThrow('登录');
  expect(host.open).not.toHaveBeenCalled();
  host.open
    .mockResolvedValueOnce('https://outside.example/?code=ignored')
    .mockResolvedValueOnce(pan + '?no_code=1');
  await expect(authorize(true)).rejects.toThrow('授权');
  await expect(authorize(true)).rejects.toThrow('授权');
  host.browser.cookies = true;
  host.open.mockImplementationOnce(async (options) => {
    const nonce = new URL(options.url).searchParams.get('custom_state') ?? '';
    return `${pan}?code=fixture&state=oauth_v1_web_${encodeURIComponent(nonce)}`;
  });
  expect(await authorize(true)).toBe('fixture');
  host.open.mockImplementationOnce(async (options) => {
    const nonce = new URL(options.url).searchParams.get('custom_state') ?? '';
    return `${pan}?code=renewed&state=${encodeURIComponent(nonce)}`;
  });
  expect(await authorize(false)).toBe('renewed');
  expect(host.open).toHaveBeenLastCalledWith(expect.objectContaining({ background: true }));
  expect(JSON.stringify([...host.saved.values()])).not.toMatch(/fixture|private|renewed/);
});

it('退出后迟到的教务响应不会恢复本地登录标记', async () => {
  host.browser.cookies = true;
  host.saved.set('session', 'old-session');
  let resolve: (reply: ReturnType<typeof response>) => void = () => {};
  host.request.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const pending = host.invoke('sjtu.timetable', 'teaching.read', {
    url: timetable,
    method: 'POST',
    interactive: false,
  });
  await vi.waitFor(() => expect(host.request).toHaveBeenCalledTimes(1));
  await host.app.call('logout');
  resolve(response({ kbList: [] }));
  await expect(pending).rejects.toThrow();
  expect(host.saved.size).toBe(0);
});

it('只接受课堂客户端实际使用的课程、录像分页和文稿路径；账号探测合并，签名接口单独授权', async () => {
  const urls = [
    'list/termYear',
    'myself/curriculum?acteId=1&courBeginTime=&courEndTime=&page.pageIndex=1&page.pageSize=1000',
    'group_subject_vod_list/t-1?page.orders%5B0%5D.asc=false&page.orders%5B0%5D.field=courBeginTime&page.pageIndex=1&page.pageSize=1000',
    'subject_vod_list_new?teclIds=42&page.orders%5B0%5D.asc=false&page.orders%5B0%5D.field=courBeginTime&page.pageIndex=2&page.pageSize=1000',
    'course/ai/translate/12?useOriginal=true',
  ].map((path) => resources + path);
  host.browser.cookies = true;
  await Promise.all(urls.map((url) => host.read(url)));
  expect(host.request.mock.calls.map(([args]) => args.url)).toEqual([me, ...urls]);
  const count = host.request.mock.calls.length;
  for (const url of [
    streamList,
    me,
    resources + 'list/termYear?next=https://outside.example',
    resources + 'course/ai/translate/12?useOriginal=abc',
    resources + 'list/termYear#fragment',
    'https://outside.example/list/termYear',
  ]) {
    await expect(host.read(url)).rejects.toThrow();
  }
  expect(host.request).toHaveBeenCalledTimes(count);
  const owner = await host.app.provide['account']({ name: 'classroom.read' });
  expect(owner).toBeTruthy();
  expect(await host.app.provide['account']({ name: 'classroom.media' })).toEqual(owner);
  expect(JSON.stringify([...host.saved.values()])).not.toContain('student-fixture');
});

it('无法续票时可手动打开视频站，教务登录不能替换正在使用的身份探测', async () => {
  host.request.mockResolvedValueOnce(response('', 401));
  host.open.mockImplementationOnce(async (options) => {
    expect(options).toMatchObject({
      url: 'https://v.sjtu.edu.cn/jy-application-resourcemanage-ui/',
      background: false,
    });
    await expect(host.app.call('login')).rejects.toThrow('另一个登录窗口');
    host.browser.cookies = true;
    return base;
  });
  await expect(host.read('login')).resolves.toEqual({ ok: true });
  expect(host.request.mock.calls.map(([args]) => args.url)).toEqual([me, me, me]);
  expect(host.open).toHaveBeenCalledTimes(1);
  expect(host.saved.get('video.owner')).toBeTruthy();
});

it('Canvas 续票只请求一次，登录成功以视频站身份探测为准，签名和票据不落到应用存储', async () => {
  host.browser.connected = [ticketName];
  host.request.mockResolvedValueOnce(response('', 401));
  host.open.mockImplementationOnce(async (options) => {
    expect(options).toMatchObject({ url: ticket, background: true });
    host.browser.cookies = true;
    return base;
  });
  const results = await Promise.all([host.read('login'), host.read('login')]);
  expect(results).toEqual([{ ok: true }, { ok: true }]);
  expect(host.exchange).toHaveBeenCalledTimes(1);
  expect(host.open).toHaveBeenCalledTimes(1);
  expect(host.saved.get('video.owner')).toBeTruthy();
  expect(JSON.stringify([...host.saved.values()])).not.toMatch(
    /student-fixture|session_token|sign=|private/,
  );
});

it('拒绝来自非 Canvas 域的换票链接，后台读取不能自动弹出交互登录窗口', async () => {
  host.browser.connected = [ticketName];
  host.exchange.mockResolvedValueOnce('https://elsewhere.example/?ticket=fixture');
  host.request.mockResolvedValueOnce(response('', 401));
  await expect(host.read(resources + 'list/termYear')).rejects.toThrow('登录');
  expect(host.open).not.toHaveBeenCalled();
});

it('课堂视频为两路画面分别申请宿主播放地址，刷新时按原画面编号重新选择', async () => {
  host.browser.cookies = true;
  const playback = await host.media();
  expect(playback).toEqual([
    { view: 1, duration: 3001, playbackUrl: 'dela-resource://apps/page/fixture-1' },
    { view: 5, duration: 3005, playbackUrl: 'dela-resource://apps/page/fixture-5' },
  ]);
  const issued = host.issue.mock.calls[1]![0];
  expect(issued).toMatchObject({
    recipient,
    url: stream(5).url,
    refresh: { videoId: 12, view: 5 },
  });
  expect(JSON.stringify([playback, ...host.saved.values()])).not.toContain('sign=');
  expect(await host.app.provide['resources.check'](issued.refresh)).toBe(true);
  expect(await host.app.provide['resources.check']({ ...issued.refresh, owner: 'stale' })).toBe(
    false,
  );
  host.request
    .mockResolvedValueOnce(identity())
    .mockResolvedValueOnce(
      response({ data: { courseVodViewList: [stream(5, 'fresh'), stream(1)] } }),
    );
  expect(await host.app.provide['resources.refresh'](issued.refresh)).toBe(stream(5, 'fresh').url);
  await expect(
    host.app.provide['resources.refresh']({ ...issued.refresh, owner: 'stale' }),
  ).rejects.toThrow();
  await expect(
    host.app.provide['resources.refresh']({ ...issued.refresh, view: 9 }),
  ).rejects.toThrow('画面');
});

it('退出登录后旧播放地址不再通过校验，也不能触发云端自动续票', async () => {
  host.browser.cookies = true;
  host.browser.connected = [ticketName];
  await host.media();
  const { refresh } = host.issue.mock.calls[0]![0];
  await host.app.call('logout');
  host.request.mockResolvedValue(response('', 401));
  expect(await host.app.provide['resources.check'](refresh)).toBe(false);
  await expect(host.app.provide['resources.refresh'](refresh)).rejects.toThrow();
  expect(host.exchange).not.toHaveBeenCalled();
  expect(host.saved.size).toBe(0);
});

it('拒绝非受信任的媒体主机、端口、文件类型和非法画面号，无效地址不交给宿主', async () => {
  for (const url of [
    'http://live.sjtu.edu.cn/test.mp4',
    'https://outside.example/test.mp4',
    'https://live.sjtu.edu.cn:8443/test.mp4',
    'https://viewer@live.sjtu.edu.cn/test.mp4',
    mediaHost + 'test.html',
  ]) {
    expect(() => parseStreams({ courseVodViewList: [{ url, viewNum: 1 }] })).toThrow('地址');
  }
  expect(() => parseStreams({ courseVodViewList: [{ url: stream(1).url, viewNum: 0 }] })).toThrow();
  host.request.mockResolvedValueOnce(identity()).mockResolvedValueOnce(
    response({
      data: {
        courseVodViewList: [stream(1), { url: 'https://outside.example/x.mp4', viewNum: 2 }],
      },
    }),
  );
  await expect(host.media()).rejects.toThrow('地址');
  expect(host.issue).not.toHaveBeenCalled();
});

it('退出时先等待进行中的标识写入再清理，新登录的身份不被旧请求覆盖', async () => {
  host.browser.cookies = true;
  let release!: () => void;
  const writing = new Promise<void>((done) => {
    release = done;
  });
  const set = host.ctx.storage.set;
  const write = vi.spyOn(host.ctx.storage, 'set').mockImplementationOnce(async (key, value) => {
    await writing;
    await set(key, value);
  });
  const pending = host.media();
  await vi.waitFor(() => expect(write).toHaveBeenCalledWith('session', expect.any(String)));
  const closing = host.app.call('logout');
  await vi.waitFor(() => expect(host.call).toHaveBeenCalledWith('browser.clear'));
  expect(host.call.mock.calls.some(([method]) => method === 'storage.delete')).toBe(false);
  release();
  await expect(pending).rejects.toThrow('退出');
  await expect(closing).resolves.toMatchObject({ connected: false });
  expect(host.saved.size).toBe(0);
  expect(host.issue).not.toHaveBeenCalled();
  host.browser.cookies = true;
  await host.media();
  expect(host.saved.get('video.owner')).toBeTruthy();
  expect(host.saved.get('session')).not.toBe(write.mock.calls[0]![1]);
});

it('迟到的视频身份不会在退出后签发播放地址或留下缓存', async () => {
  let resolve!: (reply: ReturnType<typeof response>) => void;
  host.request.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  host.browser.cookies = true;
  const pending = host.media();
  await vi.waitFor(() => expect(host.request).toHaveBeenCalledTimes(1));
  await host.app.call('logout');
  resolve(identity());
  await expect(pending).rejects.toThrow('退出');
  expect(host.issue).not.toHaveBeenCalled();
  expect(host.request).toHaveBeenCalledTimes(1);
  expect(host.saved.size).toBe(0);
});

it('上游缺少身份字段或视频列表为空时不签发任何播放地址', async () => {
  host.request.mockResolvedValueOnce(response({ code: '0', result: { user: {} } }));
  await expect(host.media()).rejects.toThrow('核对');
  expect(host.saved.size).toBe(0);
  host.request
    .mockResolvedValueOnce(identity())
    .mockResolvedValueOnce(response({ result: { courseVodViewList: [] } }));
  await expect(host.media()).rejects.toThrow('可播放录像');
  expect(host.issue).not.toHaveBeenCalled();
});

it('普通接口返回未授权后重新核对身份并仅重试一次，不再播放失效签名', async () => {
  host.browser.cookies = true;
  host.request
    .mockResolvedValueOnce(identity())
    .mockResolvedValueOnce(response('', 403))
    .mockResolvedValueOnce(identity())
    .mockResolvedValueOnce(response({ result: { courseVodViewList: [stream(5, 'rotated')] } }));
  await expect(host.media()).resolves.toEqual([
    { view: 5, duration: 3005, playbackUrl: 'dela-resource://apps/page/fixture-5' },
  ]);
  expect(host.request.mock.calls.map(([args]) => args.url)).toEqual([
    me,
    streamList,
    me,
    streamList,
  ]);
  expect(host.issue.mock.calls[0]?.[0].url).toBe(stream(5, 'rotated').url);
  expect(host.issue).toHaveBeenCalledTimes(1);
});

it('C01/C02: Cookie 失效后立即清理历史身份，匿名 Cookie 不得重新激活', async () => {
  const { browser, saved, app, open } = host;
  browser.cookies = true;
  saved.set('session', 'old-session');
  saved.set('video.owner', 'old-video');
  expect(await app.call('state')).toMatchObject({ connected: true });
  expect(await app.provide.account({ name: 'teaching.read' })).toBe('old-session');

  browser.cookies = false;
  expect(await app.call('state')).toMatchObject({ connected: false });
  expect(saved.size).toBe(0);

  // 随后出现匿名 Cookie（期间无重新认证），历史身份不得复活。
  browser.cookies = true;
  expect(await app.call('state')).toMatchObject({ connected: false });
  expect(await app.provide.account({ name: 'teaching.read' })).toBeNull();
  expect(await app.provide.account({ name: 'classroom.read' })).toBeNull();
  expect(open).not.toHaveBeenCalled();

  // 从 provide.account() 直接触发过期清理（不先调用 state()）。
  saved.set('session', 'old-session-2');
  saved.set('video.owner', 'old-video-2');
  browser.cookies = false;
  expect(await app.provide.account({ name: 'classroom.read' })).toBeNull();
  expect(saved.size).toBe(0);
  browser.cookies = true;
  expect(await app.call('state')).toMatchObject({ connected: false });
  expect(await app.provide.account()).toBeNull();
  expect(open).not.toHaveBeenCalled();
});

it('C01/C02: 视频 10 秒内缓存不会在存储被清空后继续返回旧身份', async () => {
  host.browser.cookies = true;
  await host.read(resources + 'list/termYear');
  expect(host.saved.get('video.owner')).toBeTruthy();
  const requestsAfterFirst = host.request.mock.calls.length;

  // 外部直接清空 video.owner，未超过 10 秒缓存期仍应重新核对身份。
  host.saved.delete('video.owner');
  await host.read(resources + 'list/termYear');
  expect(host.request.mock.calls.length).toBeGreaterThan(requestsAfterFirst);
  expect(host.saved.get('video.owner')).toBeTruthy();
});

it('C03: 退出立即中止进行中的登录窗口、吞掉晚到拒绝并允许立即重新登录', async () => {
  let rejectOpen!: (error: Error) => void;
  host.open.mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        rejectOpen = reject;
      }),
  );
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const pendingLogin = host.app.call('login');
    await vi.waitFor(() => expect(host.open).toHaveBeenCalledTimes(1));

    const closing = host.app.call('logout');
    await expect(pendingLogin).rejects.toThrow('退出');
    await expect(closing).resolves.toMatchObject({ connected: false });
    expect(host.call).toHaveBeenCalledWith('browser.close');
    expect(host.call).toHaveBeenCalledWith('browser.clear');

    rejectOpen(new Error('late-open-failure'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(unhandled).toHaveLength(0);

    host.open.mockImplementationOnce(async () => {
      host.browser.cookies = true;
      return 'https://i.sjtu.edu.cn/';
    });
    await expect(host.app.call('login')).resolves.toMatchObject({ connected: true });
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

it('C03: 并发过期检查共享同一清理流程且不相互抛出正在退出错误', async () => {
  host.browser.cookies = false;
  host.saved.set('session', 'stale-session');
  host.saved.set('video.owner', 'stale-video');

  const [stateResult, teachingOwner, videoOwner] = await Promise.all([
    host.app.call('state'),
    host.app.provide.account({ name: 'teaching.read' }),
    host.app.provide.account({ name: 'classroom.read' }),
  ]);
  expect(stateResult).toMatchObject({ connected: false });
  expect(teachingOwner).toBeNull();
  expect(videoOwner).toBeNull();
  expect(host.saved.size).toBe(0);
  expect(host.call.mock.calls.filter(([method]) => method === 'browser.clear')).toHaveLength(1);
});

it('C04: 前台交互登录可抢占后台静默续期窗口（教务与研究生）', async () => {
  host.browser.cookies = true;
  host.saved.set('session', 'current-session');
  host.request
    .mockResolvedValueOnce(response('', 401))
    .mockResolvedValueOnce(response('', 401))
    .mockResolvedValueOnce(response({ kbList: [] }))
    .mockResolvedValueOnce(response({ kbList: [] }));
  let resolveBackground!: (value: string | null) => void;
  host.open
    .mockImplementationOnce((options) => {
      expect(options.background).toBe(true);
      return new Promise((resolve) => {
        resolveBackground = resolve;
      });
    })
    .mockImplementationOnce(async (options) => {
      expect(options.background).toBe(false);
      return 'https://i.sjtu.edu.cn/';
    });

  const bg = host.invoke('sjtu.timetable', 'teaching.read', {
    url: timetable,
    method: 'POST',
    interactive: false,
  });
  await vi.waitFor(() => expect(host.open).toHaveBeenCalledTimes(1));

  const fg = host.invoke('sjtu.timetable', 'teaching.read', {
    url: timetable,
    method: 'POST',
    interactive: true,
  });
  await expect(bg).rejects.toThrow('登录');
  await expect(fg).resolves.toMatchObject({ status: 200 });
  resolveBackground(null);
  expect(host.open).toHaveBeenCalledTimes(2);
  expect(host.open.mock.calls[1]?.[0]).toMatchObject({ background: false });

  // 研究生分支：后台挂起时，前台交互请求可以抢占后台窗口。
  host.request
    .mockResolvedValueOnce(response('<html>login</html>'))
    .mockResolvedValueOnce(response('<html>login</html>'))
    .mockResolvedValueOnce(response({ rows: [1] }))
    .mockResolvedValueOnce(response({ rows: [2] }));
  let resolveGradBg!: (value: string | null) => void;
  host.open
    .mockImplementationOnce((options) => {
      expect(options.background).toBe(true);
      return new Promise((resolve) => {
        resolveGradBg = resolve;
      });
    })
    .mockImplementationOnce(async (options) => {
      expect(options.background).toBe(false);
      return graduate;
    });

  const gradBg = host.invoke('sjtu.timetable', 'graduate.read', {
    url: graduate,
    method: 'POST',
    interactive: false,
  });
  await vi.waitFor(() => expect(host.open).toHaveBeenCalledTimes(3));

  const gradFg = host.invoke('sjtu.timetable', 'graduate.read', {
    url: graduate,
    method: 'POST',
    interactive: true,
  });
  await expect(gradBg).rejects.toThrow('取消');
  await expect(gradFg).resolves.toMatchObject({ status: 200 });
  resolveGradBg(null);
  expect(host.open).toHaveBeenCalledTimes(4);
});

it('C04: 后台静默续期不得加入或关闭正在进行的前台交互登录窗口', async () => {
  host.browser.cookies = true;
  host.saved.set('session', 'current-session');
  host.request
    .mockResolvedValueOnce(response('', 401))
    .mockResolvedValueOnce(response('', 401))
    .mockResolvedValueOnce(response({ kbList: [] }));
  let resolveForeground!: (value: string | null) => void;
  host.open.mockImplementationOnce((options) => {
    expect(options.background).toBe(false);
    return new Promise((resolve) => {
      resolveForeground = resolve;
    });
  });

  const fg = host.invoke('sjtu.timetable', 'teaching.read', {
    url: timetable,
    method: 'POST',
    interactive: true,
  });
  await vi.waitFor(() => expect(host.open).toHaveBeenCalledTimes(1));

  await expect(
    host.invoke('sjtu.timetable', 'teaching.read', {
      url: timetable,
      method: 'POST',
      interactive: false,
    }),
  ).rejects.toThrow('另一个登录窗口');

  resolveForeground('https://i.sjtu.edu.cn/');
  await expect(fg).resolves.toMatchObject({ status: 200 });
  expect(host.open).toHaveBeenCalledTimes(1);
});

it('C05: 研究生后台请求在无 Cookie 时直接拒绝且不打开隐藏窗口', async () => {
  host.browser.cookies = false;
  host.request.mockResolvedValueOnce(response('<html>login</html>'));
  await expect(
    host.invoke('sjtu.timetable', 'graduate.read', {
      url: graduate,
      method: 'POST',
      interactive: false,
    }),
  ).rejects.toThrow('登录');
  expect(host.open).not.toHaveBeenCalled();
});

it('C06: 云盘 OAuth 使用每次随机 custom_state 并拒绝缺失或篡改的 state 回调', async () => {
  const authorize = (interactive: boolean) =>
    host.invoke('sjtu.pan', 'pan.authorize', { interactive });
  const sentStates: string[] = [];

  host.open.mockImplementationOnce(async (options) => {
    const nonce = new URL(options.url).searchParams.get('custom_state') ?? '';
    sentStates.push(nonce);
    return `${pan}?code=stolen`;
  });
  await expect(authorize(true)).rejects.toThrow('授权');

  host.open.mockImplementationOnce(async (options) => {
    const nonce = new URL(options.url).searchParams.get('custom_state') ?? '';
    sentStates.push(nonce);
    return `${pan}?code=stolen&state=oauth_v1_web_wrong`;
  });
  await expect(authorize(true)).rejects.toThrow('授权');

  host.open.mockImplementationOnce(async (options) => {
    const nonce = new URL(options.url).searchParams.get('custom_state') ?? '';
    sentStates.push(nonce);
    return `${pan}?code=stolen&state=evil_${encodeURIComponent(nonce)}`;
  });
  await expect(authorize(true)).rejects.toThrow('授权');

  host.open.mockImplementationOnce(async (options) => {
    const nonce = new URL(options.url).searchParams.get('custom_state') ?? '';
    sentStates.push(nonce);
    return `https://outside.example/?code=stolen&state=oauth_v1_web_${encodeURIComponent(nonce)}`;
  });
  await expect(authorize(true)).rejects.toThrow('授权');

  host.browser.cookies = true;
  host.open.mockImplementationOnce(async (options) => {
    const nonce = new URL(options.url).searchParams.get('custom_state') ?? '';
    sentStates.push(nonce);
    return `${pan}?code=valid-code&state=oauth_v1_web_${encodeURIComponent(nonce)}`;
  });
  expect(await authorize(true)).toBe('valid-code');
  expect(new Set(sentStates).size).toBe(sentStates.length);
  expect(sentStates.every((s) => s.length >= 16)).toBe(true);
  expect(JSON.stringify([...host.saved.values()])).not.toMatch(/valid-code|stolen/);
  for (const nonce of sentStates) {
    expect(JSON.stringify([...host.saved.values()])).not.toContain(nonce);
  }
});

it('C07: browserOrigins 移除未使用的 jwc 源并保留精确的 8 个源', () => {
  expect(manifest.browserOrigins).not.toContain('https://jwc.sjtu.edu.cn');
  expect(new Set(manifest.browserOrigins)).toEqual(
    new Set([
      'https://jaccount.sjtu.edu.cn',
      'https://i.sjtu.edu.cn',
      'https://v.sjtu.edu.cn',
      'https://pan.sjtu.edu.cn',
      'https://yjs.sjtu.edu.cn',
      'https://oc.sjtu.edu.cn',
      'https://id.sjtu.edu.cn',
      'https://sso.sjtu.edu.cn',
    ]),
  );
  expect(manifest.browserOrigins).toHaveLength(8);
});

it('C08: 登录、退出、过期清理与连接变化均发布 state 事件', async () => {
  host.open.mockImplementationOnce(async () => {
    host.browser.cookies = true;
    return 'https://i.sjtu.edu.cn/';
  });
  await host.app.call('login');
  const afterLogin = host.publish.mock.calls.filter(([topic]) => topic === 'state').length;
  expect(afterLogin).toBeGreaterThanOrEqual(1);

  host.events.emit('connections.changed', undefined);
  const afterConnChange = host.publish.mock.calls.filter(([topic]) => topic === 'state').length;
  expect(afterConnChange).toBe(afterLogin + 1);

  host.browser.cookies = false;
  await host.app.call('state');
  const afterExpiry = host.publish.mock.calls.filter(([topic]) => topic === 'state').length;
  expect(afterExpiry).toBe(afterConnChange + 1);

  host.open.mockImplementationOnce(async () => {
    host.browser.cookies = true;
    return 'https://i.sjtu.edu.cn/';
  });
  await host.app.call('login');
  const beforeLogout = host.publish.mock.calls.filter(([topic]) => topic === 'state').length;
  await host.app.call('logout');
  const afterLogout = host.publish.mock.calls.filter(([topic]) => topic === 'state').length;
  expect(afterLogout).toBe(beforeLogout + 1);
});

it.each([2, 3])(
  'R1-01: state() 第 %i 次 hasCookies 返回 false 时立即清理身份，匿名 Cookie 不得复活旧身份',
  async (failCall) => {
    const { browser, saved, call, app, open, request } = host;
    browser.cookies = true;
    saved.set('session', 'S');
    saved.set('video.owner', 'V');

    let cookieCalls = 0;
    const baseCall = call.getMockImplementation()!;
    call.mockImplementation(async (method, payload) => {
      if (method === 'browser.hasCookies') {
        cookieCalls++;
        if (cookieCalls === failCall) {
          browser.cookies = false;
          return false;
        }
        return browser.cookies;
      }
      return baseCall(method, payload);
    });

    expect(await app.call('state')).toMatchObject({ connected: false });
    expect(cookieCalls).toBeGreaterThanOrEqual(failCall);
    expect(saved.size).toBe(0);

    // 随后出现匿名 Cookie（无重新认证），历史身份不得复活。
    browser.cookies = true;
    expect(await app.call('state')).toMatchObject({ connected: false });
    expect(await app.provide.account({ name: 'teaching.read' })).toBeNull();
    expect(await app.provide.account({ name: 'classroom.read' })).toBeNull();
    expect(open).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  },
);

it.each(['browser.clear', 'delete.session', 'delete.video'] as const)(
  'R1-02: %s 失败时仍尝试其余清理、隔离残留身份且可在故障解除后恢复',
  async (fault) => {
    const { browser, saved, call, app } = host;
    browser.cookies = false;
    saved.set('session', 'S');
    saved.set('video.owner', 'V');

    let activeFault: typeof fault | null = fault;
    const attempted: string[] = [];
    const baseCall = call.getMockImplementation()!;
    call.mockImplementation(async (method, payload) => {
      const key = (payload as { key?: string } | undefined)?.key;
      if (method === 'browser.clear') {
        attempted.push('browser.clear');
        if (activeFault === 'browser.clear') throw new Error('clear-failed');
      }
      if (method === 'storage.delete' && key === 'session') {
        attempted.push('delete.session');
        if (activeFault === 'delete.session') throw new Error('delete-session-failed');
      }
      if (method === 'storage.delete' && key === 'video.owner') {
        attempted.push('delete.video');
        if (activeFault === 'delete.video') throw new Error('delete-video-failed');
      }
      return baseCall(method, payload);
    });

    expect(await app.call('state')).toMatchObject({ connected: false });
    expect(attempted).toContain('browser.clear');
    expect(attempted).toContain('delete.session');
    expect(attempted).toContain('delete.video');

    // 故障持续期间即使出现匿名 Cookie，残留的教务与视频身份均不得复活。
    browser.cookies = true;
    expect(await app.call('state')).toMatchObject({ connected: false });
    expect(await app.provide.account({ name: 'teaching.read' })).toBeNull();
    expect(await app.provide.account({ name: 'classroom.read' })).toBeNull();

    // 故障恢复后再次检查即可完成全部清理。
    activeFault = null;
    expect(await app.call('state')).toMatchObject({ connected: false });
    expect(saved.size).toBe(0);
  },
);

it.each(['login', 'graduate'] as const)(
  'R1-03: 显式退出升级正在进行的自动过期清理，原 %s 请求不得继续打开窗口或写入登录',
  async (kind) => {
    const { browser, saved, call, app, open, invoke } = host;
    browser.cookies = false;
    saved.set('session', 'expired-session');
    saved.set('video.owner', 'expired-video');

    let releaseClear!: () => void;
    let clearStarted!: () => void;
    const clearReady = new Promise<void>((resolve) => {
      clearStarted = resolve;
    });
    const baseCall = call.getMockImplementation()!;
    let pauseNextClear = true;
    call.mockImplementation(async (method, payload) => {
      if (method === 'browser.clear' && pauseNextClear) {
        pauseNextClear = false;
        clearStarted();
        await new Promise<void>((resolve) => {
          releaseClear = resolve;
        });
      }
      return baseCall(method, payload);
    });

    const original =
      kind === 'login'
        ? app.call('login')
        : invoke('sjtu.timetable', 'graduate.read', {
            url: graduate,
            method: 'POST',
            interactive: true,
          });
    await clearReady;

    const explicitLogout = app.call('logout');
    releaseClear();

    await expect(explicitLogout).resolves.toMatchObject({ connected: false });
    await expect(original).rejects.toThrow('退出');
    expect(open).not.toHaveBeenCalled();
    expect(saved.size).toBe(0);
  },
);

it('R1-04: 最后一次异步 hasCookies 检查挂起期间退出后，旧 account() 返回 null', async () => {
  const { browser, saved, call, app } = host;
  browser.cookies = true;
  saved.set('session', 'S');
  saved.set('video.owner', 'V');

  let cookieCalls = 0;
  let releaseFinalCookie!: (value: boolean) => void;
  let finalCookieStarted!: () => void;
  const finalCookieReady = new Promise<void>((resolve) => {
    finalCookieStarted = resolve;
  });
  const baseCall = call.getMockImplementation()!;
  call.mockImplementation(async (method, payload) => {
    if (method === 'browser.hasCookies') {
      cookieCalls++;
      if (cookieCalls === 3) {
        finalCookieStarted();
        return new Promise<boolean>((resolve) => {
          releaseFinalCookie = resolve;
        });
      }
      return browser.cookies;
    }
    return baseCall(method, payload);
  });

  const pending = app.provide.account({ name: 'classroom.read' });
  await finalCookieReady;
  await expect(app.call('logout')).resolves.toMatchObject({ connected: false });
  expect(saved.size).toBe(0);

  releaseFinalCookie(true);
  expect(await pending).toBeNull();
});

it('R1-05: 视频 10 秒缓存核对期间并发退出抛出受控退出错误而非 TypeError', async () => {
  const { browser, call, read, app } = host;
  browser.cookies = true;
  await read(resources + 'list/termYear');

  let ownerGetStarted!: () => void;
  let releaseOwnerGet!: (value: unknown) => void;
  const ownerGetReady = new Promise<void>((resolve) => {
    ownerGetStarted = resolve;
  });
  const baseCall = call.getMockImplementation()!;
  let ownerGetCalls = 0;
  call.mockImplementation(async (method, payload) => {
    const key = (payload as { key?: string } | undefined)?.key;
    if (method === 'storage.get' && key === 'video.owner') {
      ownerGetCalls++;
      // 第 1 次发生在 activeSession() 检查，第 2 次发生在 video.ts 的 10 秒缓存核对。
      if (ownerGetCalls === 2) {
        ownerGetStarted();
        return new Promise((resolve) => {
          releaseOwnerGet = resolve;
        });
      }
    }
    return baseCall(method, payload);
  });

  const pendingRead = read(resources + 'list/termYear');
  await ownerGetReady;
  const oldOwner = host.saved.get('video.owner');
  await expect(app.call('logout')).resolves.toMatchObject({ connected: false });
  releaseOwnerGet(oldOwner);
  await expect(pendingRead).rejects.toThrow('退出');
});

it.each(['graduate', 'teaching'] as const)(
  'R1-06: %s 后台请求初始无 Cookie 且首次 401 写入匿名 Cookie 时不打开隐藏登录窗口',
  async (kind) => {
    host.browser.cookies = false;
    host.request.mockImplementationOnce(async () => {
      host.browser.cookies = true;
      return response('', 401);
    });
    await expect(
      host.invoke('sjtu.timetable', kind + '.read', {
        url: kind === 'graduate' ? graduate : timetable,
        method: 'POST',
        interactive: false,
      }),
    ).rejects.toThrow('登录');
    expect(host.open).not.toHaveBeenCalled();
  },
);

it('R1-07: 伪装为 HTML 注释开头的 Base64 附件不能通过校验或建立登录标记', async () => {
  host.browser.cookies = true;
  host.request.mockResolvedValueOnce({
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
    body: Buffer.from('<!-- comment --><html><title>统一身份认证</title></html>').toString(
      'base64',
    ),
    url: '',
  });
  await expect(
    host.invoke('sjtu.academics', 'teaching.read', {
      url: 'https://i.sjtu.edu.cn/xtgl/file_cxDownFile.html?gnmkdm=N153540',
      method: 'POST',
      encoding: 'base64',
      body: 'fjm=plan.pdf&fjsclj=fixture',
      interactive: false,
    }),
  ).rejects.toThrow();
  expect(host.saved.size).toBe(0);
  expect(await host.app.call('state')).toMatchObject({ connected: false });
});

it('R1-08: 云盘 OAuth 回调拒绝重复 code、重复 state 及冲突参数，接受一致且 URL 编码参数', async () => {
  const authorize = (interactive: boolean) =>
    host.invoke('sjtu.pan', 'pan.authorize', { interactive });

  host.open.mockImplementationOnce(async (options) => {
    const nonce = new URL(options.url).searchParams.get('custom_state') ?? '';
    return `${pan}?code=first&code=second&state=oauth_v1_web_${encodeURIComponent(nonce)}`;
  });
  await expect(authorize(true)).rejects.toThrow('授权');

  host.open.mockImplementationOnce(async (options) => {
    const nonce = new URL(options.url).searchParams.get('custom_state') ?? '';
    return `${pan}?code=fixture&state=oauth_v1_web_${encodeURIComponent(nonce)}&state=wrong`;
  });
  await expect(authorize(true)).rejects.toThrow('授权');

  host.open.mockImplementationOnce(async (options) => {
    const nonce = new URL(options.url).searchParams.get('custom_state') ?? '';
    return `${pan}?code=fixture&state=oauth_v1_web_${encodeURIComponent(nonce)}&custom_state=wrong`;
  });
  await expect(authorize(true)).rejects.toThrow('授权');

  host.browser.cookies = true;
  host.open.mockImplementationOnce(async (options) => {
    const nonce = new URL(options.url).searchParams.get('custom_state') ?? '';
    return `${pan}?code=encoded-ok&state=oauth_v1_web_${encodeURIComponent(nonce)}&custom_state=${encodeURIComponent(nonce)}`;
  });
  expect(await authorize(true)).toBe('encoded-ok');
});

it.each(['teaching-first', 'graduate-first'] as const)(
  'R2-01: 并发业务请求中一个观察到 Cookie 消失、另一个写入匿名 Cookie 时仍撤销旧身份（%s）',
  async (order) => {
    const { browser, saved, call, request, app, invoke, open } = host;
    browser.cookies = true;
    saved.set('session', 'S');
    saved.set('video.owner', 'V');

    let releaseFirst!: (reply: ReturnType<typeof response>) => void;
    let releaseSecond!: (reply: ReturnType<typeof response>) => void;
    let started = 0;
    let bothStarted!: () => void;
    const ready = new Promise<void>((resolve) => {
      bothStarted = resolve;
    });

    request
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseFirst = resolve;
            if (++started === 2) bothStarted();
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseSecond = resolve;
            if (++started === 2) bothStarted();
          }),
      );

    const first =
      order === 'teaching-first'
        ? invoke('sjtu.timetable', 'teaching.read', {
            url: timetable,
            method: 'POST',
            interactive: false,
          })
        : invoke('sjtu.timetable', 'graduate.read', {
            url: graduate,
            method: 'POST',
            interactive: false,
          });
    const second =
      order === 'teaching-first'
        ? invoke('sjtu.timetable', 'graduate.read', {
            url: graduate,
            method: 'POST',
            interactive: false,
          })
        : invoke('sjtu.timetable', 'teaching.read', {
            url: timetable,
            method: 'POST',
            interactive: false,
          });
    await ready;

    // 第一个返回 401 且 Cookie 消失；待其失败后第二个返回 500 并写入匿名 Cookie。
    browser.cookies = false;
    releaseFirst(response('', 401));
    await expect(first).rejects.toThrow();

    browser.cookies = true;
    releaseSecond(response('', 500));
    await expect(second).rejects.toThrow();

    expect(call.mock.calls.filter(([method]) => method === 'browser.clear').length).toBeGreaterThan(
      0,
    );
    expect(open).not.toHaveBeenCalled();
    expect(await app.call('state')).toMatchObject({ connected: false });
    expect(await app.provide.account({ name: 'teaching.read' })).toBeNull();
    expect(await app.provide.account({ name: 'classroom.read' })).toBeNull();
    expect(saved.size).toBe(0);
  },
);

it('R2-02: 首次读取历史存储失败时隔离身份，存储恢复且出现匿名 Cookie 后不得复活旧身份', async () => {
  const { browser, saved, call, app, open } = host;
  browser.cookies = false;
  saved.set('session', 'S');
  saved.set('video.owner', 'V');

  let failGet = true;
  const baseCall = call.getMockImplementation()!;
  call.mockImplementation(async (method, payload) => {
    if (method === 'storage.get' && failGet) throw new Error('storage-unavailable');
    return baseCall(method, payload);
  });

  expect(await app.call('state')).toMatchObject({ connected: false });

  failGet = false;
  browser.cookies = true;
  expect(await app.call('state')).toMatchObject({ connected: false });
  expect(await app.provide.account({ name: 'teaching.read' })).toBeNull();
  expect(await app.provide.account({ name: 'classroom.read' })).toBeNull();
  expect(saved.size).toBe(0);
  expect(open).not.toHaveBeenCalled();
});

it.each(['browser.clear', 'delete.session', 'delete.video'] as const)(
  'R2-03: %s 失败后重建新 campus 实例仍隔离残余身份且在故障恢复后清理完毕',
  async (fault) => {
    const { browser, saved, call, app, ctx } = host;
    browser.cookies = false;
    saved.set('session', 'S');
    saved.set('video.owner', 'V');

    let activeFault: typeof fault | null = fault;
    const baseCall = call.getMockImplementation()!;
    call.mockImplementation(async (method, payload) => {
      const key = (payload as { key?: string } | undefined)?.key;
      if (method === 'browser.clear' && activeFault === 'browser.clear')
        throw new Error('clear-failed');
      if (method === 'storage.delete' && key === 'session' && activeFault === 'delete.session')
        throw new Error('delete-session-failed');
      if (method === 'storage.delete' && key === 'video.owner' && activeFault === 'delete.video')
        throw new Error('delete-video-failed');
      return baseCall(method, payload);
    });

    expect(await app.call('state')).toMatchObject({ connected: false });

    // 模拟应用实例重建（共享同一份持久化 storage），匿名 Cookie 出现。
    const restarted = campus(ctx);
    browser.cookies = true;
    expect(await restarted.call('state')).toMatchObject({ connected: false });
    expect(await restarted.provide.account({ name: 'teaching.read' })).toBeNull();
    expect(await restarted.provide.account({ name: 'classroom.read' })).toBeNull();

    // 故障解除后，新实例应完成全部清理。
    activeFault = null;
    expect(await restarted.call('state')).toMatchObject({ connected: false });
    expect(saved.size).toBe(0);
    restarted.dispose();
  },
);

it.each(['teaching', 'graduate'] as const)(
  'R2-04: 连续两次 %s 后台请求在无有效登录标记时即使存在匿名 Cookie 也不打开隐藏窗口',
  async (kind) => {
    host.browser.cookies = false;
    host.request
      .mockImplementationOnce(async () => {
        host.browser.cookies = true;
        return response('', 401);
      })
      .mockResolvedValueOnce(response('', 401));

    const callOnce = () =>
      host.invoke('sjtu.timetable', kind + '.read', {
        url: kind === 'graduate' ? graduate : timetable,
        method: 'POST',
        interactive: false,
      });

    await expect(callOnce()).rejects.toThrow('登录');
    await expect(callOnce()).rejects.toThrow('登录');
    expect(host.open).not.toHaveBeenCalled();
  },
);

it.each([
  ['bare-pdf', Buffer.from('%PDF-')],
  ['bare-zip', Buffer.from([0x50, 0x4b, 0x03, 0x04])],
  ['bare-ole2', Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])],
  [
    'plain-zip',
    Buffer.concat([
      Buffer.from([0x50, 0x4b, 0x03, 0x04]),
      Buffer.alloc(64, 0x41),
      Buffer.from([0x50, 0x4b, 0x05, 0x06]),
      Buffer.alloc(18, 0),
    ]),
  ],
])('R2-05: 截断魔数或普通 ZIP 附件 (%s) 不能通过校验或建立登录标记', async (_label, bytes) => {
  host.browser.cookies = true;
  host.request.mockResolvedValueOnce({
    status: 200,
    headers: { 'Content-Type': 'application/octet-stream' },
    body: bytes.toString('base64'),
    url: '',
  });
  await expect(
    host.invoke('sjtu.academics', 'teaching.read', {
      url: 'https://i.sjtu.edu.cn/xtgl/file_cxDownFile.html?gnmkdm=N153540',
      method: 'POST',
      encoding: 'base64',
      body: 'fjm=plan.pdf&fjsclj=fixture',
      interactive: false,
    }),
  ).rejects.toThrow();
  expect(host.saved.size).toBe(0);
  expect(await host.app.call('state')).toMatchObject({ connected: false });
});

it('R2-06: window.location.replace 认证跳转页面不能通过校验或建立登录标记', async () => {
  host.browser.cookies = true;
  host.request.mockResolvedValueOnce(
    response(
      '<script>window.location.replace("https://jaccount.sjtu.edu.cn/jaccount/jalogin")</script>',
    ),
  );
  await expect(
    host.invoke('sjtu.academics', 'teaching.read', {
      url: 'https://i.sjtu.edu.cn/cjcx/cjcx_cxXsgrcj.html?gnmkdm=N305005',
      method: 'POST',
      interactive: false,
    }),
  ).rejects.toThrow();
  expect(host.saved.size).toBe(0);
  expect(await host.app.call('state')).toMatchObject({ connected: false });
});

it('R2-08: 退出清理完成后即使 ctx.refresh 失败仍发布 state 事件', async () => {
  host.browser.cookies = true;
  host.saved.set('session', 'S');
  const baseCall = host.call.getMockImplementation()!;
  host.call.mockImplementation(async (method, payload) => {
    if (method === 'app.refresh') throw new Error('refresh-failed');
    return baseCall(method, payload);
  });
  const before = host.publish.mock.calls.filter(([topic]) => topic === 'state').length;
  await expect(host.app.call('logout')).rejects.toThrow('refresh-failed');
  expect(host.saved.size).toBe(0);
  expect(host.publish.mock.calls.filter(([topic]) => topic === 'state').length).toBe(before + 1);
});

it('R2-09: 点击登录期间检测到自动过期时无需第二次点击即可完成清理并打开登录窗口', async () => {
  const { browser, saved, call, app, open } = host;
  browser.cookies = true;
  saved.set('session', 'expired-S');

  let cookieCalls = 0;
  const baseCall = call.getMockImplementation()!;
  call.mockImplementation(async (method, payload) => {
    if (method === 'browser.hasCookies') {
      cookieCalls++;
      if (cookieCalls === 2) {
        browser.cookies = false;
        return false;
      }
      return browser.cookies;
    }
    return baseCall(method, payload);
  });
  open.mockImplementationOnce(async () => {
    browser.cookies = true;
    return 'https://i.sjtu.edu.cn/';
  });

  await expect(app.call('login')).resolves.toMatchObject({ connected: true });
  expect(open).toHaveBeenCalledTimes(1);
  expect(saved.get('session')).toBeTruthy();
  expect(saved.get('session')).not.toBe('expired-S');
});

function buildStoredZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt32LE(entry.data.length, 18);
    localHeader.writeUInt32LE(entry.data.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localParts.push(localHeader, nameBuf, entry.data);

    const cdHeader = Buffer.alloc(46);
    cdHeader.writeUInt32LE(0x02014b50, 0);
    cdHeader.writeUInt16LE(20, 4);
    cdHeader.writeUInt16LE(20, 6);
    cdHeader.writeUInt32LE(entry.data.length, 20);
    cdHeader.writeUInt32LE(entry.data.length, 24);
    cdHeader.writeUInt16LE(nameBuf.length, 28);
    cdHeader.writeUInt32LE(offset, 42);
    cdParts.push(cdHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + entry.data.length;
  }
  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

it.each(['teaching', 'graduate'] as const)(
  'R3-01: %s 前台交互登录遇 401 且 Cookie 消失后取消，旧身份及视频标记必须被撤销',
  async (kind) => {
    const { browser, saved, request, open, app, invoke } = host;
    browser.cookies = true;
    saved.set('session', 'S');
    saved.set('video.owner', 'V');
    request.mockImplementationOnce(async () => {
      browser.cookies = false;
      return response('', 401);
    });
    open.mockImplementationOnce(async () => {
      browser.cookies = true;
      return null;
    });

    await expect(
      invoke('sjtu.timetable', kind + '.read', {
        url: kind === 'graduate' ? graduate : timetable,
        method: 'POST',
        interactive: true,
      }),
    ).rejects.toThrow();
    expect(open).toHaveBeenCalledTimes(1);
    expect(saved.size).toBe(0);
    expect(await app.call('state')).toMatchObject({ connected: false });
    expect(await app.provide.account({ name: 'teaching.read' })).toBeNull();
    expect(await app.provide.account({ name: 'classroom.read' })).toBeNull();
  },
);

it.each(['teaching', 'graduate'] as const)(
  'R3-01: %s 前台交互登录遇 401 且 Cookie 消失后重新登录成功，必须生成新 session 且不沿用旧视频标记',
  async (kind) => {
    const { browser, saved, request, open, invoke } = host;
    browser.cookies = true;
    saved.set('session', 'S');
    saved.set('video.owner', 'V');
    request
      .mockImplementationOnce(async () => {
        browser.cookies = false;
        return response('', 401);
      })
      .mockResolvedValue(response(kind === 'graduate' ? { rows: [1] } : { kbList: [] }));
    open.mockImplementationOnce(async (options) => {
      expect(options.background).toBe(false);
      browser.cookies = true;
      return kind === 'graduate' ? graduate : 'https://i.sjtu.edu.cn/';
    });

    await expect(
      invoke('sjtu.timetable', kind + '.read', {
        url: kind === 'graduate' ? graduate : timetable,
        method: 'POST',
        interactive: true,
      }),
    ).resolves.toMatchObject({ status: 200 });
    expect(saved.get('session')).toBeTruthy();
    expect(saved.get('session')).not.toBe('S');
    expect(saved.has('video.owner')).toBe(false);
  },
);

it('R3-01: 视频交互登录取消以及教务前台取消后旧 resources.check 均返回 false', async () => {
  const { browser, saved, request, open, app, invoke, media, read, issue } = host;
  browser.cookies = true;
  saved.set('session', 'S');
  await media();
  const { refresh } = issue.mock.calls[0]![0];
  expect(await app.provide['resources.check'](refresh)).toBe(true);

  request.mockImplementationOnce(async () => {
    browser.cookies = false;
    return response('', 401);
  });
  open.mockImplementationOnce(async () => {
    browser.cookies = true;
    return null;
  });
  await expect(
    invoke('sjtu.timetable', 'teaching.read', {
      url: timetable,
      method: 'POST',
      interactive: true,
    }),
  ).rejects.toThrow();
  expect(saved.size).toBe(0);
  expect(await app.provide['resources.check'](refresh)).toBe(false);

  // 视频自身交互登录取消路径。
  browser.cookies = true;
  saved.set('session', 'S2');
  saved.set('video.owner', 'V2');
  request.mockImplementationOnce(async () => {
    browser.cookies = false;
    return response('', 401);
  });
  open.mockImplementationOnce(async () => {
    browser.cookies = true;
    return null;
  });
  await expect(read('login')).rejects.toThrow();
  expect(saved.size).toBe(0);
  expect(await app.call('state')).toMatchObject({ connected: false });
  expect(await app.provide.account({ name: 'classroom.read' })).toBeNull();
});

it('R3-02: 上一代会话迟到的存储读取异常不能写入 cleanup.pending 或清除新登录', async () => {
  const { browser, saved, call, app, open } = host;
  browser.cookies = false;
  saved.set('session', 'old-S');

  let getStarted!: () => void;
  let rejectOldGet!: (error: Error) => void;
  const getReady = new Promise<void>((resolve) => {
    getStarted = resolve;
  });
  const baseCall = call.getMockImplementation()!;
  let intercept = true;
  call.mockImplementation(async (method, payload) => {
    const key = (payload as { key?: string } | undefined)?.key;
    if (method === 'storage.get' && key === 'session' && intercept) {
      intercept = false;
      getStarted();
      return new Promise((_, reject) => {
        rejectOldGet = reject;
      });
    }
    return baseCall(method, payload);
  });

  const staleState = app.call('state');
  await getReady;

  await expect(app.call('logout')).resolves.toMatchObject({ connected: false });
  open.mockImplementationOnce(async () => {
    browser.cookies = true;
    return 'https://i.sjtu.edu.cn/';
  });
  await expect(app.call('login')).resolves.toMatchObject({ connected: true });
  const freshSession = saved.get('session');
  expect(freshSession).toBeTruthy();

  rejectOldGet(new Error('late-storage-failure'));
  await staleState;

  expect(saved.has('cleanup.pending')).toBe(false);
  expect(saved.get('session')).toBe(freshSession);
  expect(await app.call('state')).toMatchObject({ connected: true });
});

it('R3-03: 主动登录期间读取身份存储异常时拒绝登录，不得打开重复登录窗口或覆盖旧身份', async () => {
  const { browser, saved, call, app, open } = host;
  browser.cookies = true;
  saved.set('session', 'S');
  saved.set('video.owner', 'V');

  let sessionGetCalls = 0;
  const baseCall = call.getMockImplementation()!;
  call.mockImplementation(async (method, payload) => {
    const key = (payload as { key?: string } | undefined)?.key;
    if (method === 'storage.get' && key === 'session') {
      sessionGetCalls++;
      // 第 1 次为 activeSession() 检查，第 2 次为 strict account() 检查。
      if (sessionGetCalls === 2) throw new Error('storage-read-error');
    }
    return baseCall(method, payload);
  });

  await expect(app.call('login')).rejects.toThrow('无法核对');
  expect(open).not.toHaveBeenCalled();
  expect(saved.get('session')).toBe('S');
  expect(saved.get('video.owner')).toBe('V');
});

it('R3-04: 截断 PDF 与嵌套真实 DOCX 的普通 ZIP 均不得建立登录标记', async () => {
  host.browser.cookies = true;
  const truncatedPdf = Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n');
  const innerDocx = buildStoredZip([
    { name: '[Content_Types].xml', data: Buffer.from('<Types/>') },
    { name: 'word/document.xml', data: Buffer.from('<document/>') },
  ]);
  const outerZip = buildStoredZip([{ name: 'nested.docx', data: innerDocx }]);

  for (const bytes of [truncatedPdf, outerZip]) {
    host.request.mockResolvedValueOnce({
      status: 200,
      headers: { 'Content-Type': 'application/octet-stream' },
      body: bytes.toString('base64'),
      url: '',
    });
    await expect(
      host.invoke('sjtu.academics', 'teaching.read', {
        url: 'https://i.sjtu.edu.cn/xtgl/file_cxDownFile.html?gnmkdm=N153540',
        method: 'POST',
        encoding: 'base64',
        body: 'fjm=plan.pdf&fjsclj=fixture',
        interactive: false,
      }),
    ).rejects.toThrow();
    expect(host.saved.size).toBe(0);
    expect(await host.app.call('state')).toMatchObject({ connected: false });
  }
});

it('R4-01: 视频业务与身份接口均返回 401 且存在残余 Cookie 时立即撤销视频缓存', async () => {
  const { browser, saved, request, open, app, media, read, issue } = host;
  browser.cookies = true;
  saved.set('session', 'S');
  await media();
  const { refresh } = issue.mock.calls[0]![0];
  expect(await app.provide['resources.check'](refresh)).toBe(true);

  const reqCountBefore = request.mock.calls.length;
  // list/termYear 返回 401，强制重新核验身份也返回 401，但匿名 Cookie 仍存在。
  request.mockResolvedValueOnce(response('', 401)).mockResolvedValueOnce(response('', 401));
  await expect(read(resources + 'list/termYear')).rejects.toThrow('失效');

  // 不推进时钟（10 秒缓存期内），resources.check 必须重新核验并返回 false。
  request.mockResolvedValueOnce(response('', 401));
  expect(await app.provide['resources.check'](refresh)).toBe(false);
  expect(request.mock.calls.length).toBeGreaterThan(reqCountBefore + 2);

  // 无关的校园教务会话不应在仍存在 Cookie 时被误清。
  expect(saved.get('session')).toBe('S');

  // 随后调用 read('login') 不得命中旧缓存直接成功，必须打开交互登录窗口。
  request.mockResolvedValueOnce(response('', 401));
  open.mockImplementationOnce(async (options) => {
    expect(options.background).toBe(false);
    return null;
  });
  await expect(read('login')).rejects.toThrow();
  expect(open).toHaveBeenCalledTimes(1);
});

it('R4-02: 自动过期或并发显式退出后，已撤销会话不得调用 Canvas 续票', async () => {
  const { browser, saved, call, request, open, exchange, app, read } = host;
  browser.cookies = true;
  browser.connected = [ticketName];
  saved.set('session', 'S');

  // 场景 A：自动过期。
  request.mockImplementationOnce(async () => {
    browser.cookies = false;
    return response('', 401);
  });
  await expect(read(resources + 'list/termYear')).rejects.toThrow();
  expect(exchange).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
  expect(saved.size).toBe(0);

  // 场景 B：存储删除期间显式退出撞车视频 401。
  browser.cookies = true;
  saved.set('session', 'S2');
  saved.set('video.owner', 'V2');
  let clearStarted!: () => void;
  let releaseClear!: () => void;
  const clearReady = new Promise<void>((resolve) => {
    clearStarted = resolve;
  });
  const baseCall = call.getMockImplementation()!;
  let pauseClear = true;
  call.mockImplementation(async (method, payload) => {
    if (method === 'browser.clear' && pauseClear) {
      pauseClear = false;
      clearStarted();
      await new Promise<void>((resolve) => {
        releaseClear = resolve;
      });
    }
    return baseCall(method, payload);
  });
  request.mockImplementationOnce(async () => {
    browser.cookies = false;
    return response('', 401);
  });
  const pendingVideo = read(resources + 'list/termYear');
  await clearReady;
  const logoutPromise = app.call('logout');
  releaseClear();
  await expect(logoutPromise).resolves.toMatchObject({ connected: false });
  await expect(pendingVideo).rejects.toThrow();
  expect(exchange).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
});

it.each(['teaching+graduate', 'teaching+teaching'] as const)(
  'R4-03: 并发交互请求中用户取消一次登录后，迟到失败的旧请求不得再次弹窗（%s）',
  async (pair) => {
    const { browser, saved, request, open, invoke } = host;
    browser.cookies = true;
    saved.set('session', 'S');
    saved.set('video.owner', 'V');

    let releaseA!: (reply: ReturnType<typeof response>) => void;
    let releaseB!: (reply: ReturnType<typeof response>) => void;
    let started = 0;
    let bothStarted!: () => void;
    const ready = new Promise<void>((resolve) => {
      bothStarted = resolve;
    });

    request
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseA = resolve;
            if (++started === 2) bothStarted();
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseB = resolve;
            if (++started === 2) bothStarted();
          }),
      );

    const reqA = invoke('sjtu.timetable', 'teaching.read', {
      url: timetable,
      method: 'POST',
      interactive: true,
    });
    const reqB = invoke(
      'sjtu.timetable',
      pair === 'teaching+graduate' ? 'graduate.read' : 'teaching.read',
      {
        url: pair === 'teaching+graduate' ? graduate : timetable,
        method: 'POST',
        interactive: true,
      },
    );
    await ready;

    // 请求 B 先返回 401 并清除 Cookie，触发登录窗口，用户取消。
    open.mockImplementationOnce(async () => {
      browser.cookies = true;
      return null;
    });
    browser.cookies = false;
    releaseB(response('', 401));
    await expect(reqB).rejects.toThrow();
    expect(open).toHaveBeenCalledTimes(1);

    // 随后请求 A 返回迟到的 HTTP 500 或 401，不得再次弹出登录窗口。
    releaseA(response('', 500));
    await expect(reqA).rejects.toThrow();
    expect(open).toHaveBeenCalledTimes(1);
  },
);

it.each(['classroom.read', 'classroom.media', 'resources.refresh'] as const)(
  'R5-01: %s 重试再次返回 401 后立即撤销新建立的视频缓存且不误清教务会话',
  async (entry) => {
    const { browser, saved, request, open, app, media, read, issue } = host;
    browser.cookies = true;
    saved.set('session', 'S');
    await media();
    const { refresh } = issue.mock.calls[0]![0];
    expect(await app.provide['resources.check'](refresh)).toBe(true);

    // 1. resources.refresh 入口会先调用 account(true) 核验 /me；随后三个入口均执行 401 -> /me 200 -> 重试 401。
    if (entry === 'resources.refresh') {
      request
        .mockResolvedValueOnce(identity())
        .mockResolvedValueOnce(response('', 401))
        .mockResolvedValueOnce(identity())
        .mockResolvedValueOnce(response('', 401));
    } else {
      request
        .mockResolvedValueOnce(response('', 401))
        .mockResolvedValueOnce(identity())
        .mockResolvedValueOnce(response('', 401));
    }

    const runEntry = () => {
      if (entry === 'classroom.read') return read(resources + 'list/termYear');
      if (entry === 'classroom.media') return media();
      return app.provide['resources.refresh'](refresh);
    };
    await expect(runEntry()).rejects.toThrow();

    // 10 秒内不推进时钟，resources.check 必须重新请求 /me 并返回 false。
    const reqBeforeCheck = request.mock.calls.length;
    request.mockResolvedValueOnce(response('', 401));
    expect(await app.provide['resources.check'](refresh)).toBe(false);
    expect(request.mock.calls.length).toBe(reqBeforeCheck + 1);
    expect(request.mock.calls[reqBeforeCheck]?.[0]).toMatchObject({ url: me });

    // read('login') 不得命中旧缓存直接成功，必须打开交互登录窗口。
    request.mockResolvedValueOnce(response('', 401));
    open.mockImplementationOnce(async (options) => {
      expect(options.background).toBe(false);
      return null;
    });
    await expect(read('login')).rejects.toThrow();
    expect(open).toHaveBeenCalledTimes(1);

    // 仍存在 Cookie 时不得误清无关的教务会话。
    expect(saved.get('session')).toBe('S');
  },
);

it('R5-01: classroom.read 重试 401 后先调用 read(login) 再调用 resources.check 均正确重新核验', async () => {
  const { browser, saved, request, open, app, media, read, issue } = host;
  browser.cookies = true;
  saved.set('session', 'S');
  await media();
  const { refresh } = issue.mock.calls[0]![0];

  request
    .mockResolvedValueOnce(response('', 401))
    .mockResolvedValueOnce(identity())
    .mockResolvedValueOnce(response('', 401));
  await expect(read(resources + 'list/termYear')).rejects.toThrow();

  request.mockResolvedValueOnce(response('', 401));
  open.mockImplementationOnce(async (options) => {
    expect(options.background).toBe(false);
    return null;
  });
  await expect(read('login')).rejects.toThrow();
  expect(open).toHaveBeenCalledTimes(1);

  request.mockResolvedValueOnce(response('', 401));
  expect(await app.provide['resources.check'](refresh)).toBe(false);
  expect(saved.get('session')).toBe('S');
});

it.each(['classroom.read', 'classroom.media', 'resources.refresh'] as const)(
  'R5-01 对照: %s 重试返回 200 后保留有效视频缓存',
  async (entry) => {
    const { browser, saved, request, app, media, read, issue } = host;
    browser.cookies = true;
    saved.set('session', 'S');
    await media();
    const { refresh } = issue.mock.calls[0]![0];

    if (entry === 'classroom.read') {
      request
        .mockResolvedValueOnce(response('', 401))
        .mockResolvedValueOnce(identity())
        .mockResolvedValueOnce(response({ result: ['term'] }));
      await expect(read(resources + 'list/termYear')).resolves.toEqual({ result: ['term'] });
    } else if (entry === 'classroom.media') {
      request
        .mockResolvedValueOnce(response('', 401))
        .mockResolvedValueOnce(identity())
        .mockResolvedValueOnce(response({ result: { courseVodViewList: [stream(1)] } }));
      await expect(media()).resolves.toHaveLength(1);
    } else {
      request
        .mockResolvedValueOnce(identity())
        .mockResolvedValueOnce(response('', 401))
        .mockResolvedValueOnce(identity())
        .mockResolvedValueOnce(response({ result: { courseVodViewList: [stream(1, 'new')] } }));
      await expect(app.provide['resources.refresh'](refresh)).resolves.toBe(stream(1, 'new').url);
    }

    const reqCountAfterSuccess = request.mock.calls.length;
    expect(await app.provide['resources.check'](refresh)).toBe(true);
    expect(request.mock.calls.length).toBe(reqCountAfterSuccess);
  },
);
