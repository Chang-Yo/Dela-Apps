import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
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
    posts: [{ id: 101, cooked: '<p>楼层</p>' }],
  });
  expect(context.workbench.createLink).toHaveBeenCalledWith('main', { topicId: 42, postNumber: 1 });
  expect(
    (await invoke('read_shuiyuan_posts', { topicId: 42, postIds: [102, 103] })).structuredContent,
  ).toMatchObject({ topicId: 42, missingPostIds: [102], posts: [{ id: 103, postNumber: 3 }] });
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
