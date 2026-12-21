import { serverContext, type Call } from '@dela-agent/sdk';
import { libraryEntry, notice, searchHit, task, taskGroup } from '@dela-agent/sdk/contributions';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import manifest from '../../../dela.app.json';
import { canvasClient, canvasNextPage, origin } from '../api';
import { canvas, type CanvasBackend } from '../backend';
import { diskName, markdown } from '../files';
import { canvasTodoStatus } from '../tasks';
import { tools } from '../tools';

const timestamp = '2026-10-12T02:00:00Z';
const assignment = {
  id: 45,
  name: '实验报告',
  published: true,
  due_at: timestamp,
  html_url: origin + '/courses/1/assignments/45',
  description: '<p>请完成 <a href="/courses/1/files/77">实验</a>。</p>',
  submission: {
    workflow_state: 'submitted',
    submitted_at: timestamp,
    attachments: [{ id: 88, display_name: '报告.pdf' }],
  },
};
const course = { id: 1, name: '操作系统', term: { name: '2026 秋' }, course_code: 'CS260' };
const mockFile = {
  id: 77,
  folder_id: 12,
  display_name: '课件.pdf',
  size: 5,
  updated_at: timestamp,
};
const announcement = {
  id: 900,
  title: '期中考试安排',
  message: '<p>下周期中考试</p>',
  posted_at: timestamp,
};
const ticket = origin + '/login/otp?session_token=simulated';
const storageUrl = 'https://files.s3.jcloud.sjtu.edu.cn/content?signature=simulated';

function fixture(root: string) {
  const credentials = new Map<string, string>();
  const storage = new Map<string, string>();
  const remote = {
    denyList: false,
    denyFiles: false,
    fileTitle: mockFile.display_name,
    fileUpdatedAt: mockFile.updated_at,
    redirect: storageUrl,
    download: '%PDF-',
    destination: null as string | null,
  };
  const requests: { url: URL; auth: string | null }[] = [];
  const published = vi.fn();
  const calls = vi.fn(async (method: string, input?: unknown) => {
    const { key, value } = (input ?? {}) as { key: string; value: string };
    switch (method) {
      case 'secrets.get':
        return credentials.get(key) ?? null;
      case 'secrets.store':
        credentials.set(key, value);
        return;
      case 'secrets.delete':
        credentials.delete(key);
        return;
      case 'storage.directory':
        return root;
      case 'storage.get':
        return storage.get(key) ?? null;
      case 'storage.set':
        storage.set(key, value);
        return;
      case 'workspace.chooseDirectory':
        return remote.destination;
      case 'editor.openFile':
      case 'app.invalidate':
        return;
      case 'workbench.link':
        return 'dela://fixture';
      case 'agent.file':
        return { type: 'app-file', id: 'fixture' };
      default:
        throw new Error('Unexpected host operation ' + method);
    }
  });
  const context = serverContext(manifest, calls as Call, new AbortController().signal, published);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: URL, init?: RequestInit) => {
      const url = new URL(path);
      requests.push({ url, auth: new Headers(init?.headers).get('Authorization') });
      if (url.href === storageUrl) return new Response(remote.download);
      if (url.origin !== origin) throw new Error('Unexpected host');
      switch (url.pathname.replace('/api/v1/', '')) {
        case 'users/self/profile':
          return Response.json({ id: 10 });
        case 'courses':
          return remote.denyList ? new Response(null, { status: 403 }) : Response.json([course]);
        case 'courses/1/folders':
          return Response.json([
            { id: 11, parent_folder_id: null },
            { id: 12, parent_folder_id: 11, name: '第三章' },
          ]);
        case 'courses/1/files':
          return remote.denyFiles
            ? new Response(null, { status: 403 })
            : Response.json([
                { ...mockFile, display_name: remote.fileTitle, updated_at: remote.fileUpdatedAt },
              ]);
        case 'courses/1/assignments':
          return Response.json([assignment, { id: 46, published: false, name: '未发布' }]);
        case 'courses/1/discussion_topics':
          return Response.json(url.searchParams.has('only_announcements') ? [announcement] : []);
        case 'courses/1/modules':
          return Response.json([{ id: 6, name: '导学' }]);
        case 'courses/1/modules/6/items':
          return Response.json([
            { id: 101, type: 'File', content_id: 77, title: '模块引用' },
            { id: 102, type: 'Page', title: '课程大纲', page_url: 'intro' },
          ]);
        case 'courses/1/pages/intro':
          return Response.json({ body: '<h2>大纲</h2>' });
        case 'courses/1/tabs':
          return Response.json([
            { label: '课堂视频（旧版）', html_url: '/courses/1/old' },
            { label: '课堂视频', html_url: '/courses/1/external_tools/3' },
          ]);
        case '/login/session_token':
          return Response.json({ session_url: ticket });
        case 'files/77':
          return Response.json({ ...mockFile, url: origin + '/courses/1/files/77/download' });
        case 'files/79':
          return Response.json({
            ...mockFile,
            id: 79,
            display_name: '补充.pdf',
            url: origin + '/courses/1/files/79/download',
          });
        case '/courses/1/files/77/download':
        case '/courses/1/files/79/download':
          return new Response(null, { status: 302, headers: { location: remote.redirect } });
        default:
          throw new Error('Unexpected request ' + url.pathname);
      }
    }),
  );
  return { credentials, storage, remote, requests, published, calls, context };
}

let root: string;
let host: ReturnType<typeof fixture>;
let app: CanvasBackend;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'sjtu-canvas-'));
  host = fixture(root);
  app = await canvas(host.context);
});
afterEach(() => {
  app.dispose();
  vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true });
});

async function connect() {
  await app.call('connect', ' fixture-access-token ');
  await app.session().courses.syncCanvasCourse(1);
  await vi.waitFor(() => expect(host.published).toHaveBeenLastCalledWith('sync', null));
}

it('验证成功后只写 SDK 密钥，错误的更新保留当前连接，重启时可离线读目录', async () => {
  expect(await app.provide('account')).toBeNull();
  await connect();
  const account = await app.provide('account');
  expect(account).toMatch(/^[0-9a-f]{64}$/);
  expect(host.credentials.size).toBe(1);
  expect(
    JSON.stringify([app.state(), host.published.mock.calls, [...host.storage.values()]]),
  ).not.toContain('fixture-access-token');
  host.remote.denyList = true;
  await expect(app.call('connect', 'bad-replacement')).rejects.toThrow('403');
  expect(host.requests.at(-1)?.auth).toBe('Bearer bad-replacement');
  expect(host.credentials.get('canvas')).toContain('fixture-access-token');
  const count = host.requests.length;
  app.dispose();
  app = await canvas(host.context);
  expect(await app.provide('account')).toBe(account);
  expect(app.state().items.length).toBeGreaterThan(5);
  expect(host.requests).toHaveLength(count);
  await app.call('disconnect');
  expect(host.credentials.size).toBe(0);
  expect(await app.call('state')).toEqual({
    connected: false,
    syncedAt: null,
    courses: [],
    items: [],
  });
  await expect(app.call('page', 'canvas-assignment:45')).rejects.toThrow('连接');
});

it('目录按分区增量更新，单个分区失败时保留文件、提交附件、公告与按需读取的页面', async () => {
  await connect();
  host.remote.denyFiles = true;
  await app.call('syncCourse', 1);
  const state = app.state();
  expect(state.courses[0]?.error).toContain('403');
  expect(state.items.some((item) => item.sourceId === 'canvas-assignment:46')).toBe(false);
  expect(state.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ sourceId: 'canvas-file:77', parentId: 'folder:12' }),
      expect.objectContaining({
        sourceId: 'canvas-file:88',
        parentId: 'canvas-assignment:45:submission',
      }),
      expect.objectContaining({ sourceId: 'canvas-discussion:1:900' }),
    ]),
  );
  await expect(app.call('page', 'canvas-page:1:intro')).resolves.toMatchObject({
    text: '<h2>大纲</h2>',
  });
  await app.call('archive', { id: 1, archived: true });
  expect(await app.provide('tasks.groups')).toEqual([]);
  await app.call('syncCourses');
  expect(app.state().courses[0]?.archived).toBe(true);
});

it('作业和公告遵守 SDK 输出约束，Dela 已读状态不写回 Canvas', async () => {
  await connect();
  const groups = z.array(taskGroup).parse(await app.provide('tasks.groups'));
  const tasks = z.array(task).parse(await app.provide('tasks.list', groups[0]));
  expect(tasks).toHaveLength(1);
  expect(tasks[0]).toMatchObject({
    externalId: '1:45',
    status: 'done',
    time: { kind: 'due', at: timestamp },
  });
  const pull = async () =>
    z.array(notice).parse(await app.provide('notifications.pull', { force: true }));
  const notices = await pull();
  expect(notices[0]).toMatchObject({
    title: '期中考试安排',
    readAt: null,
    params: { courseId: 1, sourceId: 'canvas-discussion:1:900' },
  });
  const count = host.requests.length;
  await app.provide('notifications.read', { id: notices[0]!.id });
  expect(host.requests).toHaveLength(count);
  expect((await pull())[0]?.readAt).toBeTruthy();
});

it('课堂登录地址只签发给宿主认证的课堂连接，不允许页面或其他应用调用', async () => {
  await connect();
  const params = { name: 'classroom.ticket', caller: 'sjtu.campus' };
  await expect(app.call('connection.call', params)).rejects.toThrow('未知');
  await expect(
    app.provide('connection.call', { ...params, caller: 'example.other' }),
  ).rejects.toThrow('未授权');
  expect(await app.provide('connection.call', params)).toBe(ticket);
  expect(host.requests.at(-1)?.url.searchParams.get('return_to')).toBe(
    origin + '/courses/1/external_tools/3',
  );
  expect(JSON.stringify(host.published.mock.calls)).not.toContain(ticket);
});

it('资料库可读取 Markdown 和课件，文件下载去重且不会向对象存储转发令牌', async () => {
  await connect();
  const entries = z.array(libraryEntry).parse(await app.provide('library.list', { force: false }));
  expect(manifest.contributes.library.linkOrigins).toEqual([origin]);
  expect(entries.find((item) => item.name === '课件.pdf')?.links).toEqual([
    origin + '/courses/1/files/77',
    origin + '/files/77',
  ]);
  expect(entries.find((item) => item.name === '实验报告.md')?.links).toBeUndefined();
  expect(entries.filter((item) => item.links?.includes(origin + '/files/77'))).toHaveLength(1);
  expect(entries.every((entry) => entry.kind === 'file' || !entry.links)).toBe(true);
  const ids = new Set(entries.map((entry) => entry.id));
  expect(ids.size).toBe(entries.length);
  expect(entries.every((entry) => !entry.parentId || ids.has(entry.parentId))).toBe(true);
  const read = async (name: string) => {
    const id = entries.find((item) => item.name === name && item.kind === 'file')?.id;
    return z
      .object({ path: z.string(), name: z.string() })
      .parse(await app.provide('library.read', { id }));
  };
  const page = await read('实验报告.md');
  expect(readFileSync(join(root, page.path), 'utf8')).toContain(
    '[实验](https://oc.sjtu.edu.cn/courses/1/files/77)',
  );
  const [a, b] = await Promise.all([read('课件.pdf'), read('模块引用')]);
  expect(a.path).toBe(b.path);
  expect(a.path).not.toContain(root);
  expect(readFileSync(join(root, a.path), 'utf8')).toBe('%PDF-');
  const storage = host.requests.filter((item) => item.url.href === storageUrl);
  expect(storage).toHaveLength(1);
  expect(storage[0]?.auth).toBeNull();
  const count = host.requests.length;
  for (const link of ['/courses/1/files/77?verifier=fixture#file', '/files/77']) {
    await app.call('openLink', link);
    expect(host.calls).toHaveBeenLastCalledWith('editor.openFile', a.path);
  }
  for (const link of [
    'https://other.example/files/77',
    '/courses/2/files/77',
    '/files/77/unrelated',
  ]) {
    expect(await app.session().courses.linkedCanvasFile(new URL(link, origin))).toBeNull();
  }
  expect(host.requests).toHaveLength(count);
  await expect(app.provide('library.read', { id: '../canvas.sqlite' })).rejects.toThrow(
    '资料不可用',
  );
});

it('@ 候选只列当前连接实际缓存的课件，不下载、不重复模块引用，也不把路径发送给 Agent', async () => {
  const references = () => app.provide('library.references');
  expect(manifest.contributes.library.references).toBe(true);
  expect(await references()).toEqual([]);
  await connect();
  const session = app.session();
  await session.files.read(session.courses.getSource('canvas-assignment:45'));
  const requests = host.requests.length;
  expect(await references()).toEqual([]);
  expect(host.requests).toHaveLength(requests);
  const file = await session.files.read(session.courses.getSource('canvas-file:77'));
  expect(file.path.startsWith(session.account + '/materials/')).toBe(true);
  const expected = [{ path: file.path, title: '操作系统/第三章/课件.pdf' }];
  const downloaded = host.requests.length;
  expect(await references()).toEqual(expected);
  await expect(app.call('library.references')).rejects.toThrow('未知');
  app.dispose();
  app = await canvas(host.context);
  expect(await references()).toEqual(expected);
  await app.call('archive', { id: 1, archived: true });
  expect(await references()).toEqual([]);
  await app.call('archive', { id: 1, archived: false });
  expect(await references()).toEqual(expected);
  await app.call('disconnect');
  expect(await references()).toEqual([]);
  expect(host.requests).toHaveLength(downloaded);
  expect(host.calls.mock.calls.some(([method]) => method === 'agent.file')).toBe(false);
  expect(JSON.stringify(host.published.mock.calls)).not.toContain(file.path);
});

it('正文里没有目录项的文件也能从已缓存版本重新定位，不保存原链接中的临时参数', async () => {
  await connect();
  await app.call('openLink', '/courses/1/files/79/download?verifier=example');
  const count = host.requests.length;
  const file = host.calls.mock.calls.at(-1)?.[1];
  expect(file).toEqual(expect.stringContaining('补充.pdf'));
  expect(await app.provide('library.references')).toEqual([
    { title: '操作系统/补充.pdf', path: file },
  ]);
  await app.call('openLink', '/files/79');
  expect(host.calls).toHaveBeenLastCalledWith('editor.openFile', file);
  expect(JSON.stringify(app.session().courses.getSource('canvas-file:79'))).not.toContain(
    'verifier',
  );
  expect(host.requests).toHaveLength(count);
});

it('课件换版或新学期开始后，不再推荐原有缓存', async () => {
  await connect();
  const references = () => app.provide('library.references');
  await app.call('openFile', 'canvas-file:77');
  expect(await references()).toHaveLength(1);
  host.remote.fileUpdatedAt = '2026-10-15T01:00:00Z';
  await app.call('syncCourse', 1);
  expect(await references()).toEqual([]);
  await app.call('openFile', 'canvas-file:77');
  expect(await references()).toHaveLength(1);
  app.session().courses.storeCanvasCourses([{ ...course, id: 2, term: { name: '2027 春' } }]);
  expect(await references()).toEqual([]);
});

it('本地文件丢失、截断或缓存目录被替换为链接时，跳过该候选且不自动修复', async () => {
  await connect();
  const { courses, files } = app.session();
  const file = await files.read(courses.getSource('canvas-file:77'));
  const path = join(root, file.path);
  const count = host.requests.length;
  writeFileSync(path, 'bad');
  expect(await app.provide('library.references')).toEqual([]);
  rmSync(path);
  expect(await app.provide('library.references')).toEqual([]);
  const outside = join(root, 'other');
  renameSync(dirname(path), outside);
  writeFileSync(join(outside, file.name), '%PDF-');
  symlinkSync(outside, dirname(path), process.platform === 'win32' ? 'junction' : 'dir');
  expect(await app.provide('library.references')).toEqual([]);
  expect(host.requests).toHaveLength(count);
});

it('下载拒绝陌生存储域，文件长度错误不落盘，重试可恢复', async () => {
  await connect();
  host.remote.redirect = 'https://wrong.example/path';
  await expect(app.call('openFile', 'canvas-file:77')).rejects.toThrow('重定向');
  expect(host.requests.every((req) => req.url.origin === origin)).toBe(true);
  host.remote.redirect = storageUrl;
  host.remote.download = 'bad';
  await expect(app.call('openFile', 'canvas-file:77')).rejects.toThrow('不完整');
  host.remote.download = '%PDF-';
  await app.call('openFile', 'canvas-file:77');
  expect(
    readdirSync(root, { recursive: true }).some((file) => String(file).endsWith('.part')),
  ).toBe(false);
});

it('批量导出只含文件分区，重名不覆盖，软链接或目录联接均不能跨出用户选择的目录', async () => {
  await connect();
  expect(await app.call('exportCourses', [1])).toBe(false);
  const folder = join(root, 'exported');
  const outside = join(root, 'other');
  mkdirSync(join(folder, course.name, '第三章'), { recursive: true });
  mkdirSync(outside);
  const original = join(folder, course.name, '第三章', '课件.pdf');
  writeFileSync(original, 'original');
  host.remote.destination = folder;
  expect(await app.call('exportCourses', [1])).toBe(true);
  await vi.waitFor(async () =>
    expect(await app.call('exportStatus')).toMatchObject({
      stage: 'done',
      result: { exported: 1, failed: [] },
    }),
  );
  expect(readFileSync(original, 'utf8')).toBe('original');
  expect(readFileSync(join(folder, course.name, '第三章', '课件 (1).pdf'), 'utf8')).toBe('%PDF-');
  const target = join(root, 'linked');
  mkdirSync(target);
  symlinkSync(
    outside,
    join(target, course.name),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const { failed } = await app.session().files.exportCourses([1], target);
  expect(failed[0]).toContain('链接');
  expect(readdirSync(outside)).toEqual([]);
});

it('托管 MCP 真实握手、检索、页码、文件引用、目录选择与作业过滤', async () => {
  await connect();
  const server = tools(app, host.context);
  const client = new Client({ name: 'test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  try {
    const registered = (await client.listTools()).tools;
    expect(registered).toHaveLength(9);
    expect(registered.every((item) => item.name.length <= 40)).toBe(true);
    const run = async (name: string, args: Record<string, unknown>) => {
      const response = await client.callTool({ name, arguments: args });
      expect(response.isError).not.toBe(true);
      return response.structuredContent;
    };
    expect(await run('get_canvas_status', {})).toMatchObject({ connected: true, courses: 1 });
    expect(await run('list_canvas_courses', { query: 'CS260' })).toMatchObject({ total: 1 });
    expect(await run('search_canvas_sources', { kind: 'file', limit: 1 })).toMatchObject({
      total: 2,
      nextOffset: 1,
    });
    expect(await run('read_canvas_source', { sourceId: 'canvas-file:77' })).toMatchObject({
      ref: { type: 'app-file', id: 'fixture' },
    });
    expect(
      await run('read_canvas_source', { sourceId: 'canvas-assignment:45', length: 2 }),
    ).toMatchObject({ nextOffset: 2 });
    expect(await run('link_canvas_source', { sourceId: 'canvas-file:77' })).toMatchObject({
      cancelled: true,
    });
    expect(await run('query_assignments', { completed: true })).toMatchObject({ total: 1 });
    expect(await run('query_assignments', { completed: false })).toMatchObject({ total: 0 });
    expect(await run('refresh_assignments', {})).toMatchObject({ total: 1, errors: [] });
    expect(await run('refresh_canvas_courses', {})).toMatchObject({ courses: 1 });
    expect(await run('refresh_canvas_course', { courseId: 1 })).toMatchObject({
      course: { id: 1 },
    });
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
});

it('分页只允许 Canvas API，拒绝重复下一页', async () => {
  expect(() => canvasNextPage('<https://outside.example/api/v1/users>; rel="next"')).toThrow(
    '无效',
  );
  expect(() => canvasNextPage('</login/session_token>; rel="next"')).toThrow('无效');
  vi.stubGlobal('fetch', async () =>
    Response.json([], { headers: { link: '</api/v1/courses>; rel="next"' } }),
  );
  await expect(
    canvasClient('fixture', new AbortController().signal).list('courses'),
  ).rejects.toThrow('重复分页');
});

it('分数与提交分开处理，线下及重交任务不误判', () => {
  expect(canvasTodoStatus({ submission: { score: 0, workflow_state: 'graded' } }).status).toBe(
    'open',
  );
  expect(canvasTodoStatus({ submission: { score: 0, submitted_at: timestamp } }).status).toBe(
    'done',
  );
  expect(
    canvasTodoStatus({ submission: { redo_request: true, submitted_at: timestamp } }).status,
  ).toBe('open');
  expect(canvasTodoStatus({ submission: {}, submission_types: ['on_paper'] }).status).toBe(
    'unknown',
  );
  expect(canvasTodoStatus({ submission: { excused: true } }).status).toBe('done');
});

it('导出清理无效文件名、嵌入脚本和非文档链接', () => {
  expect(diskName('..')).toBe('未命名');
  expect(diskName('a'.repeat(190) + '.longextension123').length).toBeLessThanOrEqual(180);
  expect(diskName('CON.txt')).toBe('_CON.txt');
  expect(diskName('../../foo\\bar')).not.toMatch(/[\\/]/);
  const text = markdown({
    title: '示例',
    text: '<style>bad</style><script>bad</script><a href="javascript:bad()">hello</a>',
  });
  expect(text).toContain('hello');
  expect(text).not.toContain('bad');
});

it('全局搜索只查本地文件名，按原文处理 % _ !，结果携带课程及资料标识', async () => {
  const query = async (query: string, limit = 10) =>
    z.array(searchHit).parse(await app.provide('search.query', { query, limit }));
  expect(await query('')).toEqual([]);
  host.remote.fileTitle = 'Lecture_50%!期末.pdf';
  await connect();
  const requests = host.requests.length;
  for (const value of ['_', '%', '!', '_50%!', 'lecture']) {
    expect(await query(value)).toEqual([
      {
        id: 'canvas-file:77',
        title: host.remote.fileTitle,
        subtitle: course.name,
        params: { courseId: 1, sourceId: 'canvas-file:77' },
      },
    ]);
  }
  expect(await query('实验报告')).toEqual([]);
  expect(await query('期中考试')).toEqual([]);
  expect(await query('操作系统')).toEqual([]);
  expect(await query('pdf')).toHaveLength(2);
  expect(await query('', 1)).toHaveLength(1);
  expect(await query('', 0)).toEqual([]);
  expect(host.requests).toHaveLength(requests);
  await app.call('disconnect');
  expect(await query('Lecture')).toEqual([]);
});
