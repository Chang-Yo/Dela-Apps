import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi, onTestFinished } from 'vitest';
import { serverContext } from '@dela-agent/sdk';
import { notice as appNotice } from '@dela-agent/sdk/contributions';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import manifest from '../../../dela.app.json';
import { origin } from '../../contract';
import { parseJwcList, jwc } from '../jwc';
import { handlers } from '../handlers';
import { tools } from '../tools';

const request = vi.fn<typeof fetch>();
const row = (id: number, day = '28', month = '2026.10', dynamic = false) =>
  `<li><div class="sj"><h2>${day}</h2><p>${month}</p></div><div class="wz"><a href="${dynamic ? `/content.jsp?urltype=news.NewsContentUrl&wbnewsid=${id}` : `/info/1222/${id}.htm`}"><h2>通知 ${id}</h2></a><p>摘要 &amp; 内容</p></div></li>`;
const list = (rows: string, next = '') =>
  `<div class="ny_right_con"><div class="Newslist"><ul>${rows}</ul></div></div>${next ? `<span class="p_next"><a href="${next}">下页</a></span>` : ''}`;
const page = (html: string) => new Response(html, { headers: { ETag: '"v1"' } });

beforeEach(() => {
  request.mockReset();
  vi.stubGlobal('fetch', request);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-02T04:00:00Z'));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function setup() {
  const session = new AbortController();
  const publish = vi.fn();
  const context = serverContext(
    { ...manifest, capabilities: [] },
    async (method) => {
      throw Error('意外的宿主调用 ' + method);
    },
    session.signal,
    publish,
    () => () => {},
  );
  const storage = new Map<string, unknown>();
  context.storage.get = async <T>(key: string) => (storage.get(key) ?? null) as T | null;
  context.storage.set = async (key, value) => {
    storage.set(key, structuredClone(value));
  };
  context.permissions.query = vi.fn(async (name) => name === 'notifications');
  context.refresh = vi.fn(async () => {});
  const folder = mkdtempSync(join(tmpdir(), 'delion-export-'));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  context.dialogs.saveFile = vi.fn(async (name: string) => join(folder, name));
  context.workbench.createLink = vi.fn(async () => 'https://app.dela.invalid/sjtu.jwc/main/notice');
  context.resources.url = vi.fn(async () => ({
    type: 'app-url' as const,
    id: crypto.randomUUID(),
    url: 'dela-media://issued',
  }));
  const api = jwc(context);
  return { context, storage, session, publish, api, ...handlers(context, api) };
}
it('识别两种文章地址、日期、摘要与真实下页地址', () => {
  const result = parseJwcList(
    list(row(1) + row(2, '28', '2026.10', true), 'mxxsdtz/98.htm'),
    `${origin}/index/mxxsdtz.htm`,
  );
  expect(result.items.map((item) => item.id)).toEqual(['jwc:1', 'jwc:2']);
  expect(result.items[0]).toMatchObject({
    createdAt: '2026-10-27T16:00:00.000Z',
    body: '摘要 & 内容',
  });
  expect(result.next).toBe(`${origin}/index/mxxsdtz/98.htm`);
  expect(() => parseJwcList('<html>维护中</html>', origin)).toThrow('未能读取');
});

it('学校列表中的公众号外链沿用学校文章 ID，不阻断其他通知', () => {
  const html =
    list(row(3).replace('/info/1222/3.htm', 'https://mp.weixin.qq.com/s/example')) +
    `<script>_showDynClickBatch(['dynclicks_u9_3'],[3],"wbnews",1707467176)</script>`;
  expect(parseJwcList(html, origin).items[0]).toMatchObject({
    id: 'jwc:3',
    url: 'https://mp.weixin.qq.com/s/example',
  });
});

it('北京时间刚跨日时按当地日期保留近两个月通知，宿主和应用共用已读状态', async () => {
  vi.setSystemTime(new Date('2026-11-01T16:30:00Z'));
  const { provide, call, context, publish } = setup();
  request
    .mockResolvedValueOnce(page(list(row(10), 'mxxsdtz/98.htm')))
    .mockResolvedValueOnce(page(list(row(9, '02', '2026.09') + row(8, '01', '2026.09'), '97.htm')));
  const items = appNotice.array().parse(await provide['notifications.pull']({ force: false }));
  expect(items.map((i) => i.id)).toEqual(['jwc:10', 'jwc:9']);
  expect(items[0]?.params).toEqual({ noticeId: 'jwc:10' });
  expect(context.refresh).not.toHaveBeenCalled();
  expect(publish).toHaveBeenCalledWith(
    'notices',
    expect.arrayContaining([expect.objectContaining({ id: 'jwc:9' })]),
  );
  expect(request).toHaveBeenCalledTimes(2);
  await call('read', 'jwc:9');
  expect(await call('list', false)).toMatchObject([
    { readAt: null },
    { readAt: '2026-11-01T16:30:00.000Z' },
  ]);
  await call('read', null);
  expect(context.refresh).toHaveBeenCalledTimes(2);
  expect(await provide['notifications.pull']({ force: false })).toMatchObject([
    { readAt: expect.any(String) },
    { readAt: expect.any(String) },
  ]);
  expect(request).toHaveBeenCalledTimes(2);
  await expect(call('notifications.pull', { force: true })).rejects.toThrow('未知');
});

it('同日新增文章只收集一次，刷新和已读同时到达不丢失，304 保留已读', async () => {
  const { api, call } = setup();
  request
    .mockResolvedValueOnce(page(list(row(1))))
    .mockResolvedValueOnce(page(list(row(2) + row(2) + row(1))))
    .mockResolvedValueOnce(new Response(null, { status: 304 }));
  await api.list();
  await Promise.all([call('list', true), call('read', 'jwc:1')]);
  const items = await api.list(true);
  expect(items).toMatchObject([
    { id: 'jwc:2', readAt: null },
    { id: 'jwc:1', readAt: expect.any(String) },
  ]);
  expect(request.mock.calls[2]?.[1]?.headers).toMatchObject({ 'If-None-Match': '"v1"' });
  expect(await api.list()).toEqual(items);
  expect(request).toHaveBeenCalledTimes(3);
});

it('列表解析失败不清除已有记录，分页不能访问外部域名', async () => {
  const { api, storage } = setup();
  request
    .mockResolvedValueOnce(page(list(row(1))))
    .mockResolvedValueOnce(page('<h1>服务不可用</h1>'))
    .mockResolvedValueOnce(page(list(row(2), 'https://external.invalid/next')))
    .mockResolvedValueOnce(page(list(row(3) + row(1))));
  await api.list();
  const baseline = structuredClone(storage);
  await expect(api.list(true)).rejects.toThrow('未能读取');
  await expect(api.list(true)).rejects.toThrow('分页地址');
  expect(storage).toEqual(baseline);
  expect(await api.list(true)).toMatchObject([{ id: 'jwc:3' }, { id: 'jwc:1' }]);
  expect(request).toHaveBeenCalledTimes(4);
});

it('公众号外链由用户主动打开，后台只申请教务处的图片', async () => {
  const { call, context } = setup();
  request.mockResolvedValueOnce(
    page(
      list(row(3).replace('/info/1222/3.htm', 'https://mp.weixin.qq.com/s/example')) +
        '<script>_showDynClickBatch(["dynclicks_u9_3"])</script>',
    ),
  );
  expect(await call('notice', 'jwc:3')).toMatchObject({
    url: 'https://mp.weixin.qq.com/s/example',
    attachments: [],
  });
  expect(await call('media', '/images/notice.png')).toBe('dela-media://issued');
  await expect(call('media', 'https://example.com/image')).rejects.toThrow('图片地址');
  await expect(call('media', 'https://sender@jwc.sjtu.edu.cn/copy')).rejects.toThrow('图片地址');
  expect(context.resources.url).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledTimes(1);
});

const attachment = { noticeId: 'jwc:991', attachmentId: 'ABC' };
function article(filename = '说明.pdf') {
  request
    .mockResolvedValueOnce(page(list(row(991))))
    .mockResolvedValueOnce(
      page(
        '<div class="v_news_content"><script>removeMe()</script><table><tr><td>考试</td></tr></table><img src="/image.png"></div><div class="Newslist2"><a href="/system/_content/download.jsp?wbfileid=ABC">' +
          filename +
          '</a><a href="https://foreign.invalid/system/_content/download.jsp?wbfileid=other">外部</a></div>',
      ),
    );
}
function challenge() {
  request
    .mockResolvedValueOnce(
      new Response('验证码页面', {
        headers: { 'Set-Cookie': 'JSESSIONID=synthetic; Path=/; HttpOnly' },
      }),
    )
    .mockResolvedValueOnce(
      new Response(new Uint8Array([255, 216, 255]), {
        headers: { 'Content-Type': 'image/jpeg', 'Set-Cookie': 'other=synthetic2; Path=/' },
      }),
    );
}
function file() {
  request.mockResolvedValueOnce(
    new Response('%PDF-1.7\n%%EOF', {
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': 'attachment; filename=guide.pdf',
      },
    }),
  );
}

it('保留正文表格图片，下载仅使用后台一次性会话，错误的验证码必须手动重试', async () => {
  const { context, call, storage } = setup();
  article();
  const result = await call('notice', 'jwc:991');
  expect(result).toMatchObject({
    attachments: [{ id: 'ABC', name: '说明.pdf' }],
    html: expect.stringContaining('<table>'),
  });
  expect(JSON.stringify(result)).toContain('/image.png');
  expect(JSON.stringify(result)).not.toContain('removeMe');
  challenge();
  const first = (await call('captcha', attachment)) as { image: string; token: string };
  expect(first.image).toContain('data:image/jpeg;base64,');
  expect(JSON.stringify(first)).not.toContain('synthetic');
  expect(request.mock.calls.at(-1)?.[1]?.headers).toMatchObject({ Cookie: 'JSESSIONID=synthetic' });
  await expect(call('download', { token: first.token, code: 'ABCD' })).rejects.toThrow('四位');
  expect(request).toHaveBeenCalledTimes(4);
  request.mockResolvedValueOnce(
    new Response('验证码错误', { headers: { 'Content-Type': 'text/html' } }),
  );
  expect(await call('download', { token: first.token, code: '0000' })).toEqual({
    status: 'invalid-code',
  });
  await expect(call('download', { token: first.token, code: '0000' })).rejects.toThrow('已过期');
  expect(context.dialogs.saveFile).not.toHaveBeenCalled();
  challenge();
  const second = (await call('captcha', attachment)) as { token: string };
  file();
  expect(await call('download', { token: second.token, code: '1234' })).toEqual({
    status: 'saved',
  });
  expect(request.mock.calls.at(-1)?.[0]).toContain('codeValue=1234');
  expect(request.mock.calls.at(-1)?.[1]).toMatchObject({
    redirect: 'error',
    headers: { Cookie: 'JSESSIONID=synthetic; other=synthetic2' },
  });
  expect(context.dialogs.saveFile).toHaveBeenCalledWith('说明.pdf');
  expect(
    readFileSync((await vi.mocked(context.dialogs.saveFile).mock.results[0]!.value)!, 'utf8'),
  ).toBe('%PDF-1.7\n%%EOF');
  expect(JSON.stringify([...storage])).not.toMatch(/synthetic|1234|codeValue/);
});

it('换图、过期或关闭应用都会使之前的验证码失效', async () => {
  const { api, session } = setup();
  article();
  const get = () => {
    challenge();
    return api.captcha('jwc:991', 'ABC');
  };
  const first = await get();
  const second = await get();
  await expect(api.download(first.token, '0000')).rejects.toThrow('已过期');
  vi.setSystemTime(Date.now() + 301000);
  await expect(api.download(second.token, '0000')).rejects.toThrow('已过期');
  const third = await get();
  session.abort();
  await expect(api.download(third.token, '0000')).rejects.toThrow('已过期');
  expect(request).toHaveBeenCalledTimes(8);
});

it('拒绝未知附件与超大响应，导出名不能包含路径或伪装可执行文件', async () => {
  const { api, context } = setup();
  article('../../资料.exe');
  await expect(api.captcha('jwc:991', 'other')).rejects.toThrow('附件不存在');
  challenge();
  const first = await api.captcha('jwc:991', 'ABC');
  request.mockResolvedValueOnce(
    new Response('too big', {
      headers: { 'Content-Disposition': 'attachment', 'Content-Length': '150000000' },
    }),
  );
  await expect(api.download(first.token, '0000')).rejects.toThrow('过大');
  expect(context.dialogs.saveFile).not.toHaveBeenCalled();
  challenge();
  const second = await api.captcha('jwc:991', 'ABC');
  file();
  await api.download(second.token, '0000');
  const name = vi.mocked(context.dialogs.saveFile).mock.calls[0]![0];
  expect(name).not.toMatch(/[/\\]/);
  expect(name).toMatch(/\.exe\.bin$/);
});

it('托管 MCP 仅检索和阅读，正文以纯文本和工作台链接返回，不开放验证码、已读或下载', async () => {
  const { api, context } = setup();
  article();
  const server = tools(context, api);
  const client = new Client({ name: 'test', version: '1.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  try {
    const capabilities = (await client.listTools()).tools;
    expect(capabilities.map((item) => item.name)).toEqual(['list_jwc_notices', 'read_jwc_notice']);
    expect(capabilities.every((item) => item.annotations?.readOnlyHint)).toBe(true);
    const list = await client.callTool({ name: 'list_jwc_notices', arguments: { query: '摘要' } });
    expect(list.structuredContent).toMatchObject({ total: 1, items: [{ id: 'jwc:991' }] });
    const notice = await client.callTool({
      name: 'read_jwc_notice',
      arguments: { noticeId: 'jwc:991' },
    });
    expect(notice.structuredContent).toMatchObject({
      text: '考试',
      attachments: ['说明.pdf'],
      link: 'https://app.dela.invalid/sjtu.jwc/main/notice',
    });
    expect(context.workbench.createLink).toHaveBeenCalledWith('main', { noticeId: 'jwc:991' });
    expect((await api.list())[0]?.readAt).toBeNull();
    expect(request).toHaveBeenCalledTimes(2);
  } finally {
    await client.close();
    await server.close();
  }
});

it('用户取消保存时原验证码作废，不会自动再次下载', async () => {
  const { context, api } = setup();
  article();
  challenge();
  const { token } = await api.captcha('jwc:991', 'ABC');
  file();
  vi.mocked(context.dialogs.saveFile).mockResolvedValueOnce(null);
  expect(await api.download(token, '1234')).toEqual({ status: 'canceled' });
  await expect(api.download(token, '1234')).rejects.toThrow('已过期');
  expect(context.dialogs.saveFile).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledTimes(5);
});

it('预取消的 signal 会阻止列表和正文请求发起网络调用', async () => {
  const { api } = setup();
  const controller = new AbortController();
  controller.abort(new Error('request-cancelled'));
  await expect(api.list(true, controller.signal)).rejects.toThrow('request-cancelled');
  await expect(api.notice('jwc:991', controller.signal)).rejects.toThrow('request-cancelled');
  expect(request).not.toHaveBeenCalled();
});

it('304 响应到达时取消不会更新缓存 checkedAt', async () => {
  const { api, context } = setup();
  request.mockResolvedValueOnce(page(list(row(991))));
  await api.list(true);
  const setSpy = vi.spyOn(context.storage, 'set');
  const controller = new AbortController();
  request.mockImplementationOnce(async () => {
    controller.abort(new Error('cancel-on-304'));
    return new Response(null, { status: 304 });
  });
  await expect(api.list(true, controller.signal)).rejects.toThrow('cancel-on-304');
  expect(setSpy).not.toHaveBeenCalled();
});

it('串行队列取消中间请求不会破坏后续刷新', async () => {
  const { api } = setup();
  const controller = new AbortController();
  controller.abort(new Error('middle-cancelled'));
  request.mockResolvedValueOnce(page(list(row(991)))).mockResolvedValueOnce(page(list(row(992))));
  const [first, second, third] = await Promise.allSettled([
    api.list(true),
    api.list(true, controller.signal),
    api.list(true),
  ]);
  expect(first.status).toBe('fulfilled');
  expect(second.status).toBe('rejected');
  expect(third.status).toBe('fulfilled');
});
