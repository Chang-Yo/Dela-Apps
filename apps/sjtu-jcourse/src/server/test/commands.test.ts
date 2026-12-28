import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { serverContext, type Call } from '@dela-agent/sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { community } from '../api';
import { backend } from '../backend';
import { commands } from '../commands';
import { tools } from '../tools';
import manifest from '../../../dela.app.json';

const request = vi.fn<typeof fetch>();
const credentials = new Map<string, string>();
const writeCredential = vi.fn((key: string, value: string) => {
  credentials.set(key, value);
});
const confirm = vi.fn<(title: string, text: string) => Promise<boolean>>();
const host = vi.fn(async (method: string, payload?: unknown) => {
  const { key, value } = (payload ?? {}) as { key: string; value: string };
  switch (method) {
    case 'permissions.query':
      return manifest.permissions.includes(String(payload));
    case 'secrets.get':
      return credentials.get(key) ?? null;
    case 'secrets.has':
      return credentials.has(key);
    case 'secrets.set':
      return writeCredential(key, value);
    case 'secrets.delete':
      credentials.delete(key);
      return;
    case 'dialogs.confirm': {
      const { title, detail } = payload as { title: string; detail: string };
      return confirm(title, detail);
    }
    case 'connections.call': {
      const { name, input } = payload as {
        name: string;
        input: RequestInit & { url: string; interactive: boolean; encoding: string };
      };
      expect(name).toBe('sjtu.campus/teaching.read');
      expect(new URL(input.url).origin).toBe('https://i.sjtu.edu.cn');
      expect(input.encoding).toBe('utf8');
      expect(new Headers(input.headers).has('Authorization')).toBe(false);
      const response = await request(input.url, input);
      return { status: response.status, headers: {}, body: await response.text() };
    }
    case 'app.refresh':
      return;
    case 'workbench.openExternal':
      return;
    default:
      throw new Error('Unexpected SDK operation');
  }
});
const context = serverContext(
  { ...manifest, capabilities: ['library', 'notifications'] },
  host as Call,
  new AbortController().signal,
  () => {},
  () => () => {},
);
const { connect: connectJcourse, jcourseUser } = community(context);
const jcourseCommands = commands(context);
const call = backend(context);

beforeEach(() => {
  credentials.clear();
  credentials.set('jcourse-key', 'test-key');
  writeCredential.mockClear();
  host.mockClear();
  confirm.mockReset().mockResolvedValue(true);
  request.mockReset().mockImplementation(async () => Response.json({ message: 'ok' }));
  vi.stubGlobal('fetch', request);
});
afterEach(() => vi.unstubAllGlobals());

it('验证新 Key 失败时不覆盖旧凭据或回显服务端内容', async () => {
  request.mockResolvedValueOnce(new Response('candidate-key', { status: 401 }));
  await expect(connectJcourse('candidate-key')).rejects.toMatchObject({
    message: expect.not.stringContaining('candidate-key'),
  });
  expect(request.mock.calls[0]?.[1]?.headers).toMatchObject({
    Authorization: 'Bearer candidate-key',
  });
  request.mockResolvedValueOnce(Response.json(null));
  await expect(connectJcourse('candidate-key')).rejects.toThrow();
  expect(writeCredential).not.toHaveBeenCalled();
});

it('手动登记接口不可用时提示使用官网同步，避免误报成功', async () => {
  request.mockResolvedValueOnce(new Response(null, { status: 404 }));
  const input = { course_id: 1, semester: '2025-2026-1', confirmed: true };
  await expect(jcourseCommands.add_enrollment.execute(input)).rejects.toThrow(
    'course.sjtu.plus/course/mine',
  );
});

it('查询参数按社区约定编码，密钥只随请求头发往选课社区', async () => {
  await jcourseCommands.courses.execute({
    q: '数据结构 & 算法',
    categories: ['CORE', 'ELECTIVE'],
    has_review: false,
  });
  const [address, options] = request.mock.calls[0]!;
  const url = new URL(String(address));
  expect(url.origin + url.pathname).toBe('https://course.sjtu.plus/api/course/');
  expect([...url.searchParams]).toEqual([
    ['q', '数据结构 & 算法'],
    ['categories', 'CORE'],
    ['categories', 'ELECTIVE'],
    ['has_review', '0'],
  ]);
  expect(options).toMatchObject({
    headers: { Authorization: 'Bearer test-key' },
    redirect: 'error',
  });
});

const review = { rating: 4, content: '课程评价', semester: '2025-2026-1', score: 'A' };
it.each([
  ['set_notification', { course_id: 1, level: 2 }, 'POST', 'course/1/notification', { level: 2 }],
  ['create_review', { course_id: 1, ...review }, 'POST', 'review/', { course_id: 1, ...review }],
  ['update_review', { review_id: 2, ...review }, 'PUT', 'review/2', review],
  ['delete_review', { review_id: 2 }, 'DELETE', 'review/2', undefined],
  ['vote', { review_id: 2, vote_type: -1 }, 'POST', 'review/2/vote', { vote_type: -1 }],
  [
    'add_enrollment',
    { course_id: 1, semester: review.semester },
    'POST',
    'course/1/enrollment',
    { semester: review.semester },
  ],
  ['delete_enrollment', { enrollment_id: 3 }, 'DELETE', 'course/enrollment/3', undefined],
] as const)('%s 需要确认且只提交对应的字段', async (name, input, method, path, body) => {
  const command = jcourseCommands[name];
  expect(() => command.execute(input)).toThrow();
  expect(request).not.toHaveBeenCalled();
  await command.execute({ ...input, confirmed: true });
  expect(request).toHaveBeenCalledTimes(1);
  expect(confirm).toHaveBeenCalledTimes(1);
  const [address, options] = request.mock.calls[0]!;
  expect(String(address)).toBe(`https://course.sjtu.plus/api/${path}`);
  expect(options?.method).toBe(method);
  expect(options?.body && JSON.parse(String(options.body))).toEqual(body);
});

it('queries official sections with campus credentials only and hides staff numbers', async () => {
  request.mockResolvedValueOnce(
    Response.json({
      totalResult: 40,
      totalPage: 2,
      items: [
        {
          kcdm: 'CS01',
          kcmc: '模拟课',
          xkrs: 0,
          rkjs: '12345|教师',
          jsxx: 'private',
          kcap: '周四<br>教室',
        },
      ],
    }),
  );
  const result = await jcourseCommands.offerings.execute({
    course: '模拟课',
    semester: '2024-2025-2',
    generalEducation: false,
  });
  expect(result).toMatchObject({
    nextPage: 2,
    items: [{ teacher: '教师', enrolled: 0, schedule: '周四\n教室' }],
  });
  expect(JSON.stringify(result)).not.toMatch(/12345|private/);
  const [url, init] = request.mock.calls[0]!;
  expect(new URL(String(url)).origin).toBe('https://i.sjtu.edu.cn');
  expect(new Headers(init?.headers).has('Authorization')).toBe(false);
  expect(Object.fromEntries(new URLSearchParams(String(init?.body)))).toMatchObject({
    xnm: '2024',
    xqm: '12',
    kcdm: '模拟课',
    sftsk: '否',
  });
});

it('reads chapter and book rows even when the syllabus grid reports zero total', async () => {
  request
    .mockResolvedValueOnce(
      new Response(
        '<input id="xnm" value="2026"><input id="xqm" value="3"><input id="kch_id" value="private"><input id="kcmc_cx" value="模拟课"><input id="khfs" value="&lt;p&gt;考试 60%&lt;/p&gt;">',
      ),
    )
    .mockResolvedValueOnce(
      Response.json({
        totalResult: 0,
        items: [{ zj: '一', jxnr: '<b>导论</b><script>private</script>' }],
      }),
    )
    .mockResolvedValueOnce(Response.json({ items: [{ jcmc: '课本', jczz: '作者' }] }));
  const result = await jcourseCommands.syllabus.execute({ syllabusId: 'syllabus-1' });
  expect(result).toMatchObject({
    assessment: '考试 60%',
    chapters: [{ chapter: '一', content: '导论' }],
    textbooks: [{ title: '课本', authors: '作者' }],
  });
  expect(JSON.stringify(result)).not.toContain('private');
  expect(() => jcourseCommands.syllabus.execute({ syllabusId: 'https://example.com' })).toThrow();
});

it('单个密钥可以连接、更新、断开和重新连接，连接状态从不传回密钥', async () => {
  credentials.clear();
  request.mockImplementation(async () =>
    Response.json({ id: 1, username: 'student', email: 'private' }),
  );
  expect(await call('configured')).toBe(false);
  expect(await call('connect', ' first ')).toBe(true);
  expect(await call('configured')).toBe(true);
  expect(credentials.get('jcourse-key')).toBe('first');
  await call('connect', 'second');
  expect(credentials.size).toBe(1);
  expect(credentials.get('jcourse-key')).toBe('second');
  expect(await call('disconnect')).toBe(false);
  expect(await call('configured')).toBe(false);
  await expect(jcourseUser()).rejects.toThrow('API Key');
  await call('connect', 'third');
  expect(await jcourseUser()).toEqual({ id: 1, username: 'student' });
  await expect(call('secrets.get', 'jcourse-key')).rejects.toThrow('未知');
});

it('宿主弹窗显示准确内容，拒绝或等待期间凭据更新时不提交', async () => {
  confirm.mockResolvedValueOnce(false);
  const submit = () =>
    jcourseCommands.create_review.execute({ confirmed: true, course_id: 12, ...review });
  await expect(submit()).rejects.toThrow('取消');
  expect(confirm.mock.calls[0]?.[1]).toContain('课程 12');
  expect(confirm.mock.calls[0]?.[1]).toContain(review.content);
  expect(confirm.mock.calls[0]?.[1]).not.toContain('test-key');
  confirm.mockImplementationOnce(async () => {
    credentials.set('jcourse-key', 'updated');
    return true;
  });
  await expect(submit()).rejects.toThrow('连接已更新');
  expect(request).not.toHaveBeenCalled();
  await expect(
    call('create_review', { confirmed: true, course_id: 12, ...review }),
  ).rejects.toThrow('未知');
});

it('社区密钥未绑定时仍可使用官方开课、大纲和教学进度查询', async () => {
  credentials.clear();
  request
    .mockResolvedValueOnce(
      Response.json({
        items: [{ kcdm: 'CS1', kcmc: '课程', rkjs: '12345|教师' }],
        totalResult: 1,
        totalPage: 1,
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        items: [{ kcdg_id: 'intro', kch: 'CS1', kcmc: '课程' }],
        totalResult: 1,
        totalPage: 1,
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        items: [{ kch: 'CS1', kcmc: '课程', rlztmc: '已发布' }],
        totalResult: 1,
        totalPage: 1,
      }),
    );
  const input = { query: 'CS1', page: 1 };
  await expect(call('query', { ...input, section: 'offerings' })).resolves.toMatchObject({
    items: [{ code: 'CS1', metadata: '教师' }],
  });
  await expect(call('query', { ...input, section: 'syllabi' })).resolves.toMatchObject({
    items: [{ syllabusId: 'intro' }],
  });
  await expect(call('query', { ...input, section: 'teaching_progress' })).resolves.toMatchObject({
    items: [{ description: '已发布' }],
  });
  expect(host.mock.calls.every(([method]) => method === 'connections.call')).toBe(true);
  for (const [, payload] of host.mock.calls)
    expect(payload).toMatchObject({ input: { interactive: true } });
});

it('页面只传递本人查询所需的课程与评价字段，不接受任意请求地址', async () => {
  request
    .mockResolvedValueOnce(
      Response.json({
        items: [
          {
            id: 2,
            code: 'CS',
            name: '课程',
            main_teacher: { id: 3, name: '教师' },
            credit: 2,
            rating: { avg: 4.2, count: 6 },
            internal: 'private',
          },
        ],
        page: 1,
        page_size: 20,
        total: 27,
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        items: [{ rating: 5, content: '课程体验', semester: '2025-2026-2', score: 'private' }],
        page: 1,
        page_size: 10,
        total: 1,
      }),
    );
  const query = await call('query', { section: 'community', query: '课程', page: 1 });
  expect(query).toMatchObject({
    nextPage: 2,
    items: [{ id: 2, code: 'CS', metadata: '教师 · 2 学分', rating: '4.2 / 5 · 6 人评价' }],
  });
  const detail = await call('detail', { id: 2, page: 1 });
  expect(detail).toMatchObject({ nextPage: null, items: [{ text: '课程体验' }] });
  expect(JSON.stringify([query, detail])).not.toContain('private');
  await expect(
    call('query', {
      section: 'community',
      query: 'test',
      page: 1,
      url: 'https://external.example',
    }),
  ).rejects.toThrow();
  await expect(call('openCourse', 'https://external.example')).rejects.toThrow();
  expect(request).toHaveBeenCalledTimes(2);
});

it('托管 MCP 注册 26 个操作，工具查询教务网时不弹交互登录，变更必须显式确认', async () => {
  const server = tools(manifest.version, jcourseCommands);
  const client = new Client({ name: 'test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  try {
    const inventory = (await client.listTools()).tools;
    expect(inventory).toHaveLength(26);
    expect(
      inventory.every((item) => item.name.startsWith('jcourse_') && item.name.length <= 40),
    ).toBe(true);
    expect(inventory.filter((item) => item.annotations?.destructiveHint)).toHaveLength(7);
    const invalid = await client.callTool({
      name: 'jcourse_delete_review',
      arguments: { review_id: 1 },
    });
    expect(invalid.isError).toBe(true);
    expect(request).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    request.mockResolvedValueOnce(
      Response.json({ items: [{ kcdm: 'CS', kcmc: '课程' }], totalResult: 1, totalPage: 1 }),
    );
    const result = await client.callTool({
      name: 'jcourse_offerings',
      arguments: { course: 'CS' },
    });
    expect(result.structuredContent).toMatchObject({ items: [{ courseName: '课程' }] });
    expect(host.mock.calls[0]?.[1]).toMatchObject({ input: { interactive: false } });
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
});

it('预取消的 signal 会阻止 jcourse 变更确认和网络请求', async () => {
  const controller = new AbortController();
  controller.abort(new Error('request-cancelled'));
  await expect(
    jcourseCommands.delete_review.execute({ confirmed: true, review_id: 1 }, controller.signal),
  ).rejects.toThrow('request-cancelled');
  expect(confirm).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});

it('读取响应体时取消会保留原始取消原因', async () => {
  const controller = new AbortController();
  const reason = new Error('body-cancelled');
  request.mockResolvedValueOnce({
    ok: true,
    status: 200,
    json: async () => {
      controller.abort(reason);
      throw reason;
    },
  } as unknown as Response);
  await expect(jcourseCommands.me.execute({}, controller.signal)).rejects.toBe(reason);
});

it('syllabus 首次请求期间取消不会继续请求章节或教材', async () => {
  const controller = new AbortController();
  request.mockImplementationOnce(async () => {
    controller.abort(new Error('syllabus-cancelled'));
    return new Response(
      '<input id="kch_id" value="1"><input id="xnm" value="2026"><input id="xqm" value="3"><input id="kcmc_cx" value="课">',
    );
  });
  await expect(
    jcourseCommands.syllabus.execute({ syllabusId: 's1' }, controller.signal),
  ).rejects.toThrow('syllabus-cancelled');
  expect(request).toHaveBeenCalledTimes(1);
});
