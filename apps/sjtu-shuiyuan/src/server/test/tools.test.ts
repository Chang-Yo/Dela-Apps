import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, expect, it, vi } from 'vitest';
import { setup } from './fixture';
import { tools } from '../tools';

const clients = new Set<Client>();
async function connect(connected = true) {
  const fixture = setup(connected);
  const server = tools(fixture.api, fixture.context);
  const client = new Client({ name: 'test', version: '1.0.0' });
  clients.add(client);
  const [front, back] = InMemoryTransport.createLinkedPair();
  await server.connect(back);
  await client.connect(front);
  return {
    ...fixture,
    client,
    invoke: (name: string, args: Record<string, unknown> = {}) =>
      client.callTool({ name, arguments: args }),
  };
}
afterEach(async () => {
  for (const client of clients) await client.close();
  clients.clear();
  vi.unstubAllGlobals();
});

it('托管 MCP 提供六个只读工具与一项用户选目录的导出，不暴露凭据、回复或发私信接口', async () => {
  const { client, invoke, fetch, context } = await connect();
  const list = (await client.listTools()).tools;
  expect(list.map((item) => item.name).sort()).toEqual([
    'link_shuiyuan_topic',
    'list_shuiyuan_categories',
    'list_shuiyuan_topics',
    'read_shuiyuan_posts',
    'read_shuiyuan_topic',
    'search_shuiyuan_topics',
    'shuiyuan_status',
  ]);
  expect(list.filter((item) => !item.annotations?.readOnlyHint).map((item) => item.name)).toEqual([
    'link_shuiyuan_topic',
  ]);
  expect((await invoke('shuiyuan_status')).structuredContent).toEqual({ connected: true });
  expect((await invoke('link_shuiyuan_topic', { topicId: 9, directory: 'unsafe' })).isError).toBe(
    true,
  );
  expect(context.dialogs.openDirectory).not.toHaveBeenCalled();
  expect((await invoke('link_shuiyuan_topic', { topicId: 9 })).structuredContent).toEqual({
    cancelled: true,
    name: null,
    topicId: 9,
  });
  expect(context.dialogs.openDirectory).toHaveBeenCalledOnce();
  expect(fetch).not.toHaveBeenCalled();
});
it('主题阅读返回工作台链接、剩余楼层编号和遗漏提示', async () => {
  const { invoke, fetch, context } = await connect();
  const post = { id: 101, username: 'tester', post_number: 1, cooked: '<p>楼层</p>' };
  fetch
    .mockResolvedValueOnce(
      Response.json({
        id: 42,
        title: '长帖',
        post_stream: { stream: Array.from({ length: 60 }, (_, i) => 101 + i), posts: [post] },
      }),
    )
    .mockResolvedValueOnce(
      Response.json({ post_stream: { posts: [{ ...post, id: 103, post_number: 3 }] } }),
    );
  const first = await invoke('read_shuiyuan_topic', { topicId: 42, postNumber: 1 });
  expect(first.structuredContent).toMatchObject({
    id: 42,
    url: 'https://shuiyuan.sjtu.edu.cn/t/topic/42/1',
    link: 'https://app.dela.invalid/sjtu.shuiyuan/main/topic-link',
    continuation: {
      remainingCount: 59,
      nextPostIds: Array.from({ length: 50 }, (_, i) => 102 + i),
    },
    posts: [{ id: 101, content: '楼层' }],
  });
  expect(
    (first.structuredContent as { posts: Array<Record<string, unknown>> }).posts[0],
  ).not.toHaveProperty('cooked');
  expect(context.workbench.createLink).toHaveBeenCalledWith('main', { topicId: 42, postNumber: 1 });
  expect(
    (await invoke('read_shuiyuan_posts', { topicId: 42, postIds: [102, 103] })).structuredContent,
  ).toMatchObject({ topicId: 42, missingPostIds: [102], posts: [{ id: 103, postNumber: 3 }] });
});

it('清洗 HTML 摘要与超长正文、裁剪超长 stream 并保留脱敏上游错误', async () => {
  const { invoke, fetch } = await connect();
  const longText = '中'.repeat(6500);
  const bigStream = Array.from({ length: 350 }, (_, i) => 1001 + i);
  fetch
    .mockResolvedValueOnce(
      Response.json({
        topic_list: {
          topics: [{ id: 1, title: '摘要', excerpt: '<p>含 <b>HTML</b> &amp; 换行</p>' }],
        },
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        id: 77,
        title: '超长帖',
        post_stream: {
          stream: bigStream,
          posts: [
            {
              id: 1001,
              username: 'u',
              post_number: 1,
              cooked: `<script>evil()</script><p>${longText}</p>`,
            },
          ],
        },
      }),
    )
    .mockResolvedValueOnce(Response.json({ errors: ['该板块暂时只读'] }, { status: 503 }));

  const list = await invoke('list_shuiyuan_topics', { kind: 'latest' });
  expect((list.structuredContent as { items: Array<{ excerpt: string }> }).items[0]?.excerpt).toBe(
    '含 HTML & 换行',
  );

  const topic = await invoke('read_shuiyuan_topic', { topicId: 77 });
  const body = topic.structuredContent as {
    stream: number[];
    streamTotal: number;
    streamTruncated: boolean;
    posts: Array<{ content: string; truncated: boolean; originalLength: number }>;
    continuation: { remainingCount: number; nextPostIds: number[] };
  };
  expect(body.stream.length).toBeLessThanOrEqual(200);
  expect(body.streamTotal).toBe(350);
  expect(body.streamTruncated).toBe(true);
  expect(body.continuation.remainingCount).toBe(349);
  expect(body.posts[0]?.truncated).toBe(true);
  expect(body.posts[0]?.originalLength).toBe(6500);
  expect(body.posts[0]?.content).not.toContain('evil()');
  expect(Array.from(body.posts[0]?.content ?? '').length).toBe(6000);

  const upstream = await invoke('search_shuiyuan_topics', { query: 'test' });
  expect(upstream).toMatchObject({
    isError: true,
    content: [{ text: expect.stringContaining('该板块暂时只读') }],
  });
});

it('只读 MCP 工具响应 extra.signal 取消', async () => {
  const { client, fetch } = await connect();
  let observedSignal: AbortSignal | undefined;
  fetch.mockImplementationOnce(
    (_url, init) =>
      new Promise((_resolve, reject) => {
        observedSignal = init?.signal as AbortSignal;
        observedSignal.addEventListener('abort', () => reject(observedSignal!.reason), {
          once: true,
        });
      }),
  );
  const controller = new AbortController();
  const promise = client.callTool(
    { name: 'search_shuiyuan_topics', arguments: { query: 'cancel' } },
    undefined,
    { signal: controller.signal },
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  controller.abort();
  await expect(promise).rejects.toThrow();
  expect(observedSignal?.aborted).toBe(true);
});

it('分类与标签冲突参数在结果中返回 INVALID_INPUT 错误', async () => {
  const { invoke, fetch } = await connect();
  const bad = await invoke('list_shuiyuan_topics', { kind: 'latest', tag: 'oops' });
  expect(bad).toMatchObject({
    isError: true,
    content: [{ text: expect.stringContaining('INVALID_INPUT') }],
  });
  expect(fetch).not.toHaveBeenCalled();
});

it('深链超长帖续读不跳回第 1 楼，取消与路径脱敏覆盖异步边界', async () => {
  const { invoke, fetch, context } = await connect();
  const bigStream = Array.from({ length: 350 }, (_, i) => 1 + i);
  fetch.mockResolvedValueOnce(
    Response.json({
      id: 99,
      title: '深链长帖',
      post_stream: {
        stream: bigStream,
        posts: [
          {
            id: 300,
            username: 'alice',
            post_number: 300,
            cooked: '<p>&lt;a href="file:///secret"&gt;bad&lt;/a&gt;</p>',
          },
        ],
      },
    }),
  );
  const res = await invoke('read_shuiyuan_topic', { topicId: 99, postNumber: 300 });
  const data = res.structuredContent as {
    windowStart: number;
    remainingBeforeCount: number;
    remainingAfterCount: number;
    continuation: { nextPostIds: number[]; remainingCount: number };
    posts: Array<{ content: string }>;
  };
  expect(data.windowStart).toBe(150);
  expect(data.remainingBeforeCount).toBe(299);
  expect(data.remainingAfterCount).toBe(50);
  expect(data.continuation.nextPostIds[0]).toBe(301);
  expect(data.continuation.remainingCount).toBe(349);
  expect(data.posts[0]?.content).not.toContain('<a href="file:');

  // 宿主 I/O 错误中的本地路径必须完整脱敏，同时保留正常 URL
  const longSeg = 'a'.repeat(81);
  const deepWin = `C:\\${Array.from({ length: 13 }, (_, i) => `d${i}`).join('\\')}\\private.txt`;
  for (const rawMsg of [
    'ENOENT C:\\Users\\alice\\secret.json',
    'ENOENT C:\\Users\\My User\\My File.txt failed',
    'EACCES \\\\server\\share\\dir name\\secret.txt failed',
    'ENOENT /srv/demo/file.txt',
    'EACCES \\\\server\\Shared Docs\\private.txt',
    "ENOENT '/srv/Team Alpha/private.txt'",
    'ENOENT C:\\Work Docs\\Alice private folder',
    'ENOENT C:\\work\\a b c d e f.txt',
    `ENOENT ${deepWin}`,
    `ENOENT C:\\${longSeg}\\private.txt`,
    'ENOENT /build/private.txt',
    'ENOENT path=/srv/Team Alpha/private.txt',
    'ENOENT C:\\work\\draft.v1 Alice.txt failed',
    "open 'C:\\Users\\O'Brien\\private.txt'",
    'ENOENT C:\\work\\alpha,beta\\private.txt failed',
    'ENOENT /custom root/Team Docs/private.txt',
    'Failed https://example.org/ok,C:\\work\\private.txt',
    "ENOENT C:\\Users\\O'Brien\\private.txt failed",
    'ENOENT C:\\work\\alpha;beta\\private.txt failed',
    "open 'C:\\Users\\James' Documents\\private.txt'",
    "ENOENT /srv/O'Brien/private.txt",
    'ENOENT /private.txt',
    'ENOENT C:\\work\\foo.v2 Alice failed',
    'Failed https://example.org/ok;C:\\work\\secret.txt',
    "open '/private file.txt'",
    "open '/O'Brien.txt'",
    'open /alpha;beta.txt',
    "open 'C:/Users/James' Notes.txt'",
    "'C:/confidential".repeat(4),
    'open /private.txt:12',
    'open /private.txt:12:3',
    'open "/private file.txt',
    'open `/private file.txt',
    'open /private.txt，权限不足',
    'open /private.txt：12',
    'open /private file.txt',
    'Failed https://example.org/ok，C:\\work\\private.txt',
    'Failed https://example.org/ok，/private.txt',
    'open /private，file.txt',
    `open /${'a'.repeat(122)}.txt，权限不足`,
    'open C:\\work\\项目，private.txt',
    'open /home/项目，private.txt',
    'Failed https://example.org/ok，/，private.txt',
    'open /项目.txt，机密',
    'open /项目.txt 机密',
    'open /项目.txt:机密',
    'open /，private.txt:机密',
    'open /项目.txt:12机密',
    'open /项目.txt:12:机密',
    'open /项目.txt:12：机密',
    'open /项目.txt:12.机密.txt',
    'open /项目.txt:12，机密/private.txt',
    'open /项目.txt:12:3，机密',
    'open /项目.txt:' + ' '.repeat(57) + 'ENOENT机密',
    'open /项目.txt:12:3，权限不足',
    'open /项目.txt:12，/机密',
    'open /srv/team,/private-payroll',
    'open /项目.txt:12，/机密.txt',
    'open /srv/team,/opt/secret',
  ]) {
    vi.mocked(context.secrets.get).mockRejectedValueOnce(new Error(rawMsg));
    const ioErr = (await invoke('shuiyuan_status')) as {
      isError: boolean;
      content: Array<{ text: string }>;
    };
    expect(ioErr.isError).toBe(true);
    expect(ioErr.content[0]?.text).not.toMatch(
      /alice|My User|My File|\\\\server|\/srv\/demo|Shared Docs|Team Alpha|Alice private|private\.txt|secret\.txt|private file|private，file|private-payroll|项目|机密|a{40,}|confidential|a b c d e f|O'Brien|Brien|James|Notes\.txt|alpha[,;]beta|custom root|draft\.v1|foo\.v2/i,
    );
    expect(ioErr.content[0]?.text).toContain('[path]');
    if (rawMsg === 'open /private.txt:12') {
      expect(ioErr.content[0]?.text).toContain(':12');
    }
    if (rawMsg === 'open /private.txt:12:3') {
      expect(ioErr.content[0]?.text).toContain(':12:3');
    }
    if (rawMsg === 'open /项目.txt:12:3，权限不足') {
      expect(ioErr.content[0]?.text).toContain(':12:3，权限不足');
    }
    if (rawMsg === 'open /项目.txt:12，/机密.txt') {
      expect(ioErr.content[0]?.text).toContain(':12，[path]');
    }
    if (rawMsg.includes('，权限不足')) {
      expect(ioErr.content[0]?.text).toContain('，权限不足');
    }
    if (rawMsg.includes('：12')) {
      expect(ioErr.content[0]?.text).toContain('：12');
    }
    if (rawMsg.includes('https://example.org/ok')) {
      expect(ioErr.content[0]?.text).toContain('https://example.org/ok');
    }
  }
  for (const urlMsg of [
    'Failed https://example.org/srv/demo/file.txt',
    'Failed https://example.org/home/foo',
    'Failed https://example.org/a,/srv/demo/file.txt',
    'Failed https://example.org/a?path=/srv/demo/file.txt',
  ]) {
    vi.mocked(context.secrets.get).mockRejectedValueOnce(new Error(urlMsg));
    const urlErr = (await invoke('shuiyuan_status')) as {
      isError: boolean;
      content: Array<{ text: string }>;
    };
    expect(urlErr.isError).toBe(true);
    expect(urlErr.content[0]?.text).toContain(urlMsg.replace('Failed ', ''));
  }

  // 重复未闭合引号输入不得触发二次复杂度
  const start = performance.now();
  vi.mocked(context.secrets.get).mockRejectedValueOnce(new Error("'C:/a".repeat(20_000)));
  const hugeErr = (await invoke('shuiyuan_status')) as {
    isError: boolean;
    content: Array<{ text: string }>;
  };
  expect(hugeErr.isError).toBe(true);
  expect(performance.now() - start).toBeLessThan(1000);
  expect(hugeErr.content[0]?.text.length).toBeLessThanOrEqual(320);
  expect(hugeErr.content[0]?.text).not.toContain(':/a');

  // 非法调用方游标返回 INVALID_INPUT
  const badCursor = await invoke('list_shuiyuan_topics', { kind: 'latest', nextCursor: 'bad' });
  expect(badCursor).toMatchObject({
    isError: true,
    content: [{ text: expect.stringContaining('INVALID_INPUT') }],
  });

  // 末尾深链 350/350 返回靠近末尾的 300..349
  fetch.mockResolvedValueOnce(
    Response.json({
      id: 100,
      title: '末尾深链',
      post_stream: {
        stream: bigStream,
        posts: [{ id: 350, username: 'alice', post_number: 350, cooked: '<p>last</p>' }],
      },
    }),
  );
  const tailRes = await invoke('read_shuiyuan_topic', { topicId: 100, postNumber: 350 });
  const tailData = tailRes.structuredContent as { continuation: { nextPostIds: number[] } };
  expect(tailData.continuation.nextPostIds).toHaveLength(50);
  expect(tailData.continuation.nextPostIds[0]).toBe(300);
  expect(tailData.continuation.nextPostIds.at(-1)).toBe(349);

  // 非连续已加载窗口 [1, 3] 在 [1, 2, 3] 中优先续读内部缺口 [2]
  fetch.mockResolvedValueOnce(
    Response.json({
      id: 101,
      title: '非连续窗口',
      post_stream: {
        stream: [1, 2, 3],
        posts: [
          { id: 1, username: 'a', post_number: 1, cooked: '<p>1</p>' },
          { id: 3, username: 'b', post_number: 3, cooked: '<p>3</p>' },
        ],
      },
    }),
  );
  const gapRes = await invoke('read_shuiyuan_topic', { topicId: 101 });
  const gapData = gapRes.structuredContent as {
    continuation: { nextPostIds: number[]; remainingCount: number };
  };
  expect(gapData.continuation).toEqual({ nextPostIds: [2], remainingCount: 1 });

  // 上游 schema 错误不得误判为 INVALID_INPUT
  fetch.mockResolvedValueOnce(Response.json({ topic_list: { topics: [{ id: 'bad' }] } }));
  const schemaErr = await invoke('list_shuiyuan_topics', { kind: 'latest' });
  expect(schemaErr).toMatchObject({
    isError: true,
    content: [{ text: expect.stringContaining('UPSTREAM_ERROR') }],
  });

  // 直接调用服务端工具 handler 验证 secrets.get() 与 createLink() 等待期间取消会重新抛出取消错误
  const handlers = new Map<
    string,
    (
      args: Record<string, unknown>,
      extra: { signal: AbortSignal },
    ) => Promise<{
      isError?: boolean;
      content: Array<{ text: string }>;
    }>
  >();
  const spy = vi.spyOn(McpServer.prototype, 'registerTool').mockImplementation(function (
    this: McpServer,
    name: string,
    _meta: unknown,
    cb: unknown,
  ) {
    handlers.set(name, cb as typeof handlers extends Map<string, infer V> ? V : never);
    return {} as ReturnType<McpServer['registerTool']>;
  });
  try {
    const directFixture = setup(true);
    tools(directFixture.api, directFixture.context);
    const statusAbort = new AbortController();
    vi.mocked(directFixture.context.secrets.get).mockImplementationOnce(async () => {
      statusAbort.abort();
      return null;
    });
    await expect(
      handlers.get('shuiyuan_status')!({}, { signal: statusAbort.signal }),
    ).rejects.toThrow();

    const linkAbort = new AbortController();
    vi.mocked(directFixture.context.workbench.createLink).mockImplementationOnce(async () => {
      linkAbort.abort();
      return 'https://app.dela.invalid/late';
    });
    directFixture.fetch.mockResolvedValueOnce(
      Response.json({ id: 1, title: 't', post_stream: { stream: [1], posts: [] } }),
    );
    await expect(
      handlers.get('read_shuiyuan_topic')!({ topicId: 1 }, { signal: linkAbort.signal }),
    ).rejects.toThrow();
  } finally {
    spy.mockRestore();
  }
});
it('列表保留服务器提供的分页标记，拒绝缺少分类编号和冲突的标签', async () => {
  const { invoke, fetch } = await connect();
  for (const args of [{ kind: 'category' }, { kind: 'tag' }, { kind: 'latest', tag: 'test' }]) {
    expect((await invoke('list_shuiyuan_topics', args)).isError).toBe(true);
  }
  expect(fetch).not.toHaveBeenCalled();
  fetch.mockResolvedValueOnce(
    Response.json({
      topic_list: {
        topics: [{ id: 12, title: '分类帖' }],
        more_topics_url: '/tag/test.json?page=2',
      },
    }),
  );
  const page = await invoke('list_shuiyuan_topics', { kind: 'tag', tag: 'test' });
  expect(page.structuredContent).toMatchObject({
    items: [{ id: 12, title: '分类帖' }],
    nextCursor: '/tag/test.json?page=2',
    freshness: { kind: 'realtime' },
  });
  expect(page.structuredContent).not.toHaveProperty('total');
});
it('未连接和触发频率限制时向工具调用方报告相应错误', async () => {
  const { invoke } = await connect(false);
  const unbound = await invoke('search_shuiyuan_topics', { query: 'test' });
  expect(unbound).toMatchObject({
    isError: true,
    content: [{ text: expect.stringContaining('NOT_CONFIGURED') }],
  });
  const second = await connect();
  second.fetch.mockResolvedValueOnce(new Response(null, { status: 429 }));
  expect(await second.invoke('search_shuiyuan_topics', { query: 'test' })).toMatchObject({
    isError: true,
    content: [{ text: expect.stringContaining('RATE_LIMITED') }],
  });
});

it('取消进行中的 read_shuiyuan_topic 会中止底层 fetch 信号，不会触发 createLink 或误报 UPSTREAM_ERROR', async () => {
  const { client, fetch, context } = await connect();
  let resolveFetch!: (value: Response) => void;
  let fetchStarted!: () => void;
  let capturedSignal: AbortSignal | null | undefined;
  const started = new Promise<void>((resolve) => {
    fetchStarted = resolve;
  });
  fetch.mockImplementationOnce(
    (_input, init) =>
      new Promise<Response>((resolve) => {
        capturedSignal = init?.signal;
        resolveFetch = resolve;
        fetchStarted();
      }),
  );
  const controller = new AbortController();
  const pending = client.callTool(
    { name: 'read_shuiyuan_topic', arguments: { topicId: 42 } },
    undefined,
    { signal: controller.signal },
  );
  await started;
  controller.abort(new Error('client-cancelled'));
  await expect(pending).rejects.toThrow();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(capturedSignal?.aborted).toBe(true);
  resolveFetch(
    Response.json({ id: 42, title: '迟到响应', post_stream: { stream: [], posts: [] } }),
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(context.workbench.createLink).not.toHaveBeenCalled();
});

it('HTTP 502 错误响应体读取期间取消会保留原始取消原因而非返回 502', async () => {
  const { client, fetch } = await connect();
  const controller = new AbortController();
  const reason = new Error('signal-reason');
  fetch.mockResolvedValueOnce({
    ok: false,
    status: 502,
    headers: new Headers(),
    json: async () => {
      controller.abort(reason);
      throw reason;
    },
  } as unknown as Response);
  await expect(
    client.callTool({ name: 'read_shuiyuan_topic', arguments: { topicId: 42 } }, undefined, {
      signal: controller.signal,
    }),
  ).rejects.toThrow();
  await expect(
    (async () => {
      const { api } = setup(true);
      const localController = new AbortController();
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => ({
          ok: false,
          status: 502,
          headers: new Headers(),
          json: async () => {
            localController.abort(reason);
            throw reason;
          },
        })),
      );
      await api.topic(42, undefined, undefined, localController.signal);
    })(),
  ).rejects.toBe(reason);
});
