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
    () => {},
    events.on,
  );
  const app = campus(ctx);
  const invoke = (caller: string, name: string, input: unknown) =>
    app.provide['connection.call']({ caller, name, input, recipient });
  const read = (input: unknown) => invoke('sjtu.classroom', 'classroom.read', input);
  const media = () => invoke('sjtu.classroom', 'classroom.media', 12);
  return { browser, request, open, issue, exchange, call, saved, app, ctx, invoke, read, media };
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
      if (service === 'pan') return pan + '?code=fresh';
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
  open.mockResolvedValueOnce(base).mockResolvedValueOnce(pan + '?code=renewed');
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
  host.open.mockResolvedValueOnce(pan + '?code=fixture&state=private');
  expect(await authorize(true)).toBe('fixture');
  host.open.mockResolvedValueOnce(pan + '?code=renewed');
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
