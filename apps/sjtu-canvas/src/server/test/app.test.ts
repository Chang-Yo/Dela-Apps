import { serverContext, type Call } from '@dela-agent/sdk';
import { randomUUID } from 'node:crypto';
import { libraryEntry, notice, fileResource } from '@dela-agent/sdk/contributions';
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
  const references = new Map<string, string>();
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
      case 'secrets.set':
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
      case 'dialogs.openDirectory':
        return remote.destination;
      case 'permissions.query':
        return manifest.permissions.includes(String(input));
      case 'workbench.openDocument':
      case 'app.refresh':
        return;
      case 'workbench.createLink':
        return 'dela://fixture';
      case 'resources.file': {
        const file = z.object({ path: z.string() }).parse(input);
        const id = randomUUID();
        references.set(id, file.path);
        return { type: 'app-file', id, name: file.path.split('/').at(-1) };
      }
      default:
        throw new Error('Unexpected host operation ' + method);
    }
  });
  const context = serverContext(
    { ...manifest, capabilities: ['library', 'notifications'] },
    calls as Call,
    new AbortController().signal,
    published,
    () => () => {},
  );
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
  return { credentials, storage, remote, requests, published, calls, context, references };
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
  rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

async function connect() {
  await app.call('connect', ' fixture-access-token ');
  await app.session().courses.syncCanvasCourse(1);
  await vi.waitFor(() => expect(host.published).toHaveBeenLastCalledWith('sync', null));
}

it('验证成功后只写 SDK 密钥，错误的更新保留当前连接，重启时可离线读目录', async () => {
  expect(await app.provide.account()).toBeNull();
  await connect();
  const account = await app.provide.account();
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
  expect(await app.provide.account()).toBe(account);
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
  expect(await app.session().groups()).toEqual([]);
  await app.call('syncCourses');
  expect(app.state().courses[0]?.archived).toBe(true);
});

it('应用内作业和公告分别使用课程缓存与通知接口', async () => {
  await connect();
  const groups = await app.session().groups();
  const tasks = await app.session().tasks.list(groups[0]!);
  expect(tasks).toHaveLength(1);
  expect(tasks[0]).toMatchObject({
    externalId: '1:45',
    status: 'done',
    time: { kind: 'due', at: timestamp },
  });
  const pull = async () =>
    z.array(notice).parse(await app.provide['notifications.pull']({ force: true }));
  const notices = await pull();
  expect(notices[0]).toMatchObject({
    title: '期中考试安排',
    readAt: null,
    params: { courseId: 1, sourceId: 'canvas-discussion:1:900' },
  });
  expect((await pull())[0]?.id).toBe(notices[0]!.id);
});

it('课堂登录地址只签发给宿主认证的课堂连接，不允许页面或其他应用调用', async () => {
  await connect();
  const params = {
    name: 'classroom.ticket',
    caller: 'sjtu.campus',
    input: undefined,
    recipient: randomUUID(),
  };
  await expect(app.call('connection.call', params)).rejects.toThrow('未知');
  await expect(
    app.provide['connection.call']({ ...params, caller: 'example.other' }),
  ).rejects.toThrow('未授权');
  expect(await app.provide['connection.call'](params)).toBe(ticket);
  expect(host.requests.at(-1)?.url.searchParams.get('return_to')).toBe(
    origin + '/courses/1/external_tools/3',
  );
  expect(JSON.stringify(host.published.mock.calls)).not.toContain(ticket);
});

it('资料库可读取 Markdown 和课件，文件下载去重且不会向对象存储转发令牌', async () => {
  await connect();
  const entries = z.array(libraryEntry).parse(await app.provide['library.list']({ force: false }));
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
    const ref = fileResource.parse(await app.provide['library.read']({ id: id! }));
    return { path: host.references.get(ref.id)!, name: ref.name };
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
    expect(host.calls).toHaveBeenLastCalledWith(
      'workbench.openDocument',
      expect.objectContaining({ name: a.name, type: 'app-file' }),
    );
  }
  for (const link of [
    'https://other.example/files/77',
    '/courses/2/files/77',
    '/files/77/unrelated',
  ]) {
    expect(await app.session().courses.linkedCanvasFile(new URL(link, origin))).toBeNull();
  }
  expect(host.requests).toHaveLength(count);
  await expect(app.provide['library.read']({ id: '../canvas.sqlite' })).rejects.toThrow(
    '资料不可用',
  );
});

it('@ 候选只列当前连接实际缓存的课件，不下载、不重复模块引用，也不把路径发送给 Agent', async () => {
  const references = () => app.provide['library.references']();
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
  const expected = [
    {
      resource: expect.objectContaining({ type: 'app-file', name: '课件.pdf' }),
      title: '操作系统/第三章/课件.pdf',
    },
  ];
  const downloaded = host.requests.length;
  const first = await references();
  expect(first).toEqual(expected);
  expect(await references()).toEqual(first);
  expect(JSON.stringify(first)).not.toContain(file.path);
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
  expect(JSON.stringify(host.published.mock.calls)).not.toContain(file.path);
});

it('正文里没有目录项的文件也能从已缓存版本重新定位，不保存原链接中的临时参数', async () => {
  await connect();
  await app.call('openLink', '/courses/1/files/79/download?verifier=example');
  const count = host.requests.length;
  const file = host.calls.mock.calls.at(-1)?.[1];
  expect(file).toMatchObject({ type: 'app-file', name: '补充.pdf' });
  expect(await app.provide['library.references']()).toEqual([
    {
      title: '操作系统/补充.pdf',
      resource: expect.objectContaining({ type: 'app-file', name: '补充.pdf' }),
    },
  ]);
  await app.call('openLink', '/files/79');
  expect(host.calls).toHaveBeenLastCalledWith(
    'workbench.openDocument',
    expect.objectContaining({ name: '补充.pdf' }),
  );
  expect(JSON.stringify(app.session().courses.getSource('canvas-file:79'))).not.toContain(
    'verifier',
  );
  expect(host.requests).toHaveLength(count);
});

it('课件换版或新学期开始后，不再推荐原有缓存', async () => {
  await connect();
  const references = () => app.provide['library.references']();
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
  expect(await app.provide['library.references']()).toEqual([]);
  rmSync(path);
  expect(await app.provide['library.references']()).toEqual([]);
  const outside = join(root, 'other');
  renameSync(dirname(path), outside);
  writeFileSync(join(outside, file.name), '%PDF-');
  symlinkSync(outside, dirname(path), process.platform === 'win32' ? 'junction' : 'dir');
  expect(await app.provide['library.references']()).toEqual([]);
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

it('预取消的导出信号会在发起下载前中止', async () => {
  await connect();
  const count = host.requests.length;
  const controller = new AbortController();
  controller.abort(new Error('export-cancelled'));
  await expect(
    app.session().files.exportSource('canvas-file:77', root, undefined, controller.signal),
  ).rejects.toThrow('export-cancelled');
  expect(host.requests).toHaveLength(count);
});

it('导出遇同名文件 EEXIST 后取消不会继续写入编号副本', async () => {
  await connect();
  const out = join(root, 'export-cancel');
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, '课件.pdf'), 'existing');
  const controller = new AbortController();
  const { copyNew } = await import('../files');
  const cachedPath = join(out, 'source.pdf');
  writeFileSync(cachedPath, '%PDF-');
  const { link } = await import('node:fs/promises');
  // 第 1 次发布（课件.pdf）遭遇真实 EEXIST 后立即触发取消，断言不会继续尝试 课件 (1).pdf。
  let calls = 0;
  await expect(
    copyNew(cachedPath, out, '课件.pdf', controller.signal, async (from, to) => {
      calls++;
      try {
        await link(from, to);
      } catch (error) {
        if (calls === 1) controller.abort(new Error('cancel-after-eexist'));
        throw error;
      }
    }),
  ).rejects.toThrow('cancel-after-eexist');
  expect(calls).toBe(1);
  expect(readFileSync(join(out, '课件.pdf'), 'utf8')).toBe('existing');
  expect(readdirSync(out).sort()).toEqual(['source.pdf', '课件.pdf']);
});

it('硬链接返回 ENOTSUP 时在回退复制开始前取消不会留下目标文件', async () => {
  const { copyNew, publishExclusiveFile } = await import('../files');
  const out = join(root, 'fallback-cancel-before');
  mkdirSync(out, { recursive: true });
  const source = join(out, 'source.bin');
  writeFileSync(source, Buffer.alloc(8 * 1024 * 1024, 0x42));
  const controller = new AbortController();
  const reason = new Error('fallback-before-cancel');
  await expect(
    copyNew(source, out, '课件.pdf', controller.signal, (from, to, sig, expected) =>
      publishExclusiveFile(from, to, expected, sig, async () => {
        controller.abort(reason);
        throw Object.assign(new Error('not supported'), { code: 'ENOTSUP' });
      }),
    ),
  ).rejects.toBe(reason);
  expect(readdirSync(out)).toEqual(['source.bin']);
});

it('硬链接返回 ENOTSUP 时在回退复制期间取消会按目标身份清理残留文件', async () => {
  const { copyNew, publishExclusiveFile } = await import('../files');
  const { statSync } = await import('node:fs');
  const out = join(root, 'fallback-cancel-during');
  mkdirSync(out, { recursive: true });
  const source = join(out, 'source.bin');
  const target = join(out, '课件.pdf');
  writeFileSync(source, Buffer.alloc(8 * 1024 * 1024, 0x43));
  const controller = new AbortController();
  const reason = new Error('fallback-during-cancel');
  const pending = copyNew(source, out, '课件.pdf', controller.signal, (from, to, sig, expected) =>
    publishExclusiveFile(from, to, expected, sig, async () => {
      throw Object.assign(new Error('not supported'), { code: 'ENOTSUP' });
    }),
  );
  let sawTarget = false;
  for (let i = 0; i < 400; i++) {
    if (readdirSync(out).includes('课件.pdf') && statSync(target).size > 0) {
      sawTarget = true;
      break;
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  expect(sawTarget).toBe(true);
  controller.abort(reason);
  await expect(pending).rejects.toBe(reason);
  expect(readdirSync(out)).toEqual(['source.bin']);
});

it('硬链接返回 ENOTSUP 且目标已存在时顺延编号且不修改原文件', async () => {
  const { copyNew, publishExclusiveFile } = await import('../files');
  const out = join(root, 'fallback-existing');
  mkdirSync(out, { recursive: true });
  const source = join(out, 'source.bin');
  const existing = join(out, '课件.pdf');
  writeFileSync(source, 'fresh-content');
  writeFileSync(existing, 'user-original');
  const created = await copyNew(
    source,
    out,
    '课件.pdf',
    new AbortController().signal,
    (from, to, sig, expected) =>
      publishExclusiveFile(from, to, expected, sig, async () => {
        throw Object.assign(new Error('not supported'), { code: 'ENOTSUP' });
      }),
  );
  expect(created).toBe(join(out, '课件 (1).pdf'));
  expect(readFileSync(existing, 'utf8')).toBe('user-original');
  expect(readFileSync(created, 'utf8')).toBe('fresh-content');
  expect(readdirSync(out).filter((name) => name.startsWith('.delion-export-'))).toEqual([]);
});

it('重名重试期间暂存文件被替换时拒绝错误发布并保留全部已有与替换文件', async () => {
  const { copyNew, publishExclusiveFile } = await import('../files');
  const out = join(root, 'retry-temp-swap');
  mkdirSync(out, { recursive: true });
  const source = join(out, 'source.bin');
  writeFileSync(source, Buffer.alloc(1024 * 1024, 0x44));
  for (let i = 0; i < 32; i++) {
    writeFileSync(join(out, i ? `课件 (${i}).pdf` : '课件.pdf'), `orig-${i}`);
  }
  const saved = join(out, 'saved-staged.bin');
  let replaced = false;
  let decoyPath = '';
  await expect(
    copyNew(
      source,
      out,
      '课件.pdf',
      new AbortController().signal,
      async (from, to, sig, expected) => {
        try {
          return await publishExclusiveFile(from, to, expected, sig);
        } catch (error) {
          if (!replaced && (error as NodeJS.ErrnoException).code === 'EEXIST') {
            replaced = true;
            decoyPath = from;
            renameSync(from, saved);
            writeFileSync(from, 'decoy');
          }
          throw error;
        }
      },
    ),
  ).rejects.toThrow('导出临时文件已变更');
  expect(replaced).toBe(true);
  expect(readdirSync(out)).not.toContain('课件 (32).pdf');
  expect(readFileSync(decoyPath, 'utf8')).toBe('decoy');
  expect(readFileSync(saved).byteLength).toBe(1024 * 1024);
  for (let i = 0; i < 32; i++) {
    expect(readFileSync(join(out, i ? `课件 (${i}).pdf` : '课件.pdf'), 'utf8')).toBe(`orig-${i}`);
  }
});

it('硬链接发布后目标身份不匹配时拒绝返回成功且不误删目标替换文件', async () => {
  const { copyNew } = await import('../files');
  const out = join(root, 'post-link-mismatch');
  mkdirSync(out, { recursive: true });
  const source = join(out, 'source.bin');
  writeFileSync(source, 'real-payload');
  await expect(
    copyNew(source, out, '课件.pdf', new AbortController().signal, async (_from, to) => {
      writeFileSync(to, 'decoy');
    }),
  ).rejects.toThrow('导出目标文件已变更或不存在');
  expect(readFileSync(join(out, '课件.pdf'), 'utf8')).toBe('decoy');
  expect(readdirSync(out).filter((name) => name.startsWith('.delion-export-'))).toEqual([]);
});

it('回退复制期间目标文件被移走时明确失败且不返回不存在的路径', async () => {
  const { copyNew, publishExclusiveFile } = await import('../files');
  const { statSync } = await import('node:fs');
  const out = join(root, 'fallback-target-moved');
  mkdirSync(out, { recursive: true });
  const source = join(out, 'source.bin');
  const target = join(out, '课件.pdf');
  const saved = join(out, '课件.pdf.saved');
  writeFileSync(source, Buffer.alloc(8 * 1024 * 1024, 0x45));
  const pending = copyNew(
    source,
    out,
    '课件.pdf',
    new AbortController().signal,
    (from, to, sig, expected) =>
      publishExclusiveFile(from, to, expected, sig, async () => {
        throw Object.assign(new Error('not supported'), { code: 'ENOTSUP' });
      }),
  );
  let sawTarget = false;
  for (let i = 0; i < 400; i++) {
    if (readdirSync(out).includes('课件.pdf') && statSync(target).size > 0) {
      sawTarget = true;
      break;
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  expect(sawTarget).toBe(true);
  renameSync(target, saved);
  await expect(pending).rejects.toThrow('导出目标文件已变更或不存在');
  expect(readdirSync(out)).not.toContain('课件.pdf');
  expect(readFileSync(saved).byteLength).toBe(8 * 1024 * 1024);
  expect(readdirSync(out).filter((name) => name.startsWith('.delion-export-'))).toEqual([]);
});

it('回退复制期间目标文件被替换时明确失败且保留替换文件与原件', async () => {
  const { copyNew, publishExclusiveFile } = await import('../files');
  const { statSync } = await import('node:fs');
  const out = join(root, 'fallback-target-replaced');
  mkdirSync(out, { recursive: true });
  const source = join(out, 'source.bin');
  const target = join(out, '课件.pdf');
  const saved = join(out, '课件.pdf.saved');
  writeFileSync(source, Buffer.alloc(8 * 1024 * 1024, 0x46));
  const pending = copyNew(
    source,
    out,
    '课件.pdf',
    new AbortController().signal,
    (from, to, sig, expected) =>
      publishExclusiveFile(from, to, expected, sig, async () => {
        throw Object.assign(new Error('not supported'), { code: 'ENOTSUP' });
      }),
  );
  let sawTarget = false;
  for (let i = 0; i < 400; i++) {
    if (readdirSync(out).includes('课件.pdf') && statSync(target).size > 0) {
      sawTarget = true;
      break;
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  expect(sawTarget).toBe(true);
  renameSync(target, saved);
  writeFileSync(target, 'decoy');
  await expect(pending).rejects.toThrow('导出目标文件已变更或不存在');
  expect(readFileSync(target, 'utf8')).toBe('decoy');
  expect(readFileSync(saved).byteLength).toBe(8 * 1024 * 1024);
  expect(readdirSync(out).filter((name) => name.startsWith('.delion-export-'))).toEqual([]);
});

it('MCP link_canvas_source 在回退复制正常、目标被替换与目标被移走时返回真实状态', async () => {
  await connect();
  const session = app.session();
  const cached = await session.files.read(session.courses.getSource('canvas-file:77'));
  const cachedPath = join(root, cached.path);
  writeFileSync(cachedPath, Buffer.alloc(8 * 1024 * 1024, 0x47));
  const { copyNew, publishExclusiveFile } = await import('../files');
  const { statSync } = await import('node:fs');
  const server = tools(app, host.context);
  const client = new Client({ name: 'test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const originalExport = session.files.exportSource;
  let currentOut = '';
  session.files.exportSource = async (_id, target, name, callSignal) =>
    copyNew(
      cachedPath,
      target,
      name?.trim() || '课件.pdf',
      callSignal ?? session.signal,
      (from, to, sig, expected) =>
        publishExclusiveFile(from, to, expected, sig, async () => {
          throw Object.assign(new Error('not supported'), { code: 'ENOTSUP' });
        }),
    );
  const waitForTarget = async (target: string) => {
    for (let i = 0; i < 400; i++) {
      if (readdirSync(currentOut).includes('课件.pdf') && statSync(target).size > 0) {
        return true;
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    return false;
  };
  try {
    // 1. 正常回退复制
    currentOut = join(root, 'mcp-fallback-ok');
    mkdirSync(currentOut, { recursive: true });
    host.remote.destination = currentOut;
    const okRes = await client.callTool({
      name: 'link_canvas_source',
      arguments: { sourceId: 'canvas-file:77' },
    });
    expect(okRes.isError).not.toBe(true);
    expect(okRes.structuredContent).toMatchObject({
      cancelled: false,
      path: join(currentOut, '课件.pdf'),
    });
    expect(readFileSync(join(currentOut, '课件.pdf')).byteLength).toBe(8 * 1024 * 1024);

    // 2. 目标被替换
    currentOut = join(root, 'mcp-fallback-replace');
    mkdirSync(currentOut, { recursive: true });
    host.remote.destination = currentOut;
    const replaceTarget = join(currentOut, '课件.pdf');
    const replaceSaved = join(currentOut, '课件.pdf.saved');
    const replaceCall = client.callTool({
      name: 'link_canvas_source',
      arguments: { sourceId: 'canvas-file:77' },
    });
    expect(await waitForTarget(replaceTarget)).toBe(true);
    renameSync(replaceTarget, replaceSaved);
    writeFileSync(replaceTarget, 'decoy');
    const replaceRes = await replaceCall;
    expect(replaceRes.isError).toBe(true);
    expect(readFileSync(replaceTarget, 'utf8')).toBe('decoy');
    expect(readFileSync(replaceSaved).byteLength).toBe(8 * 1024 * 1024);
    expect(readdirSync(currentOut).filter((n) => n.startsWith('.delion-export-'))).toEqual([]);

    // 3. 目标被移走
    currentOut = join(root, 'mcp-fallback-move');
    mkdirSync(currentOut, { recursive: true });
    host.remote.destination = currentOut;
    const moveTarget = join(currentOut, '课件.pdf');
    const moveSaved = join(currentOut, '课件.pdf.saved');
    const moveCall = client.callTool({
      name: 'link_canvas_source',
      arguments: { sourceId: 'canvas-file:77' },
    });
    expect(await waitForTarget(moveTarget)).toBe(true);
    renameSync(moveTarget, moveSaved);
    const moveRes = await moveCall;
    expect(moveRes.isError).toBe(true);
    expect(readdirSync(currentOut)).not.toContain('课件.pdf');
    expect(readFileSync(moveSaved).byteLength).toBe(8 * 1024 * 1024);
    expect(readdirSync(currentOut).filter((n) => n.startsWith('.delion-export-'))).toEqual([]);
  } finally {
    session.files.exportSource = originalExport;
    await Promise.all([client.close(), server.close()]);
  }
});

it('源文件缺失时 copyNew 不得删除已有目标文件', async () => {
  const { copyNew } = await import('../files');
  const out = join(root, 'copy-missing-source');
  mkdirSync(out, { recursive: true });
  const target = join(out, '课件.pdf');
  writeFileSync(target, 'user-original');
  await expect(
    copyNew(join(out, 'missing.pdf'), out, '课件.pdf', new AbortController().signal),
  ).rejects.toThrow();
  expect(readFileSync(target, 'utf8')).toBe('user-original');
  expect(readdirSync(out)).toEqual(['课件.pdf']);
});

it('打开文件期间立即取消 copyNew 不得删除已有目标文件', async () => {
  const { copyNew } = await import('../files');
  const out = join(root, 'copy-abort-open');
  mkdirSync(out, { recursive: true });
  const source = join(out, 'source.pdf');
  const target = join(out, '课件.pdf');
  writeFileSync(source, 'new-content');
  writeFileSync(target, 'user-original');
  const controller = new AbortController();
  const pending = copyNew(source, out, '课件.pdf', controller.signal);
  controller.abort(new Error('cancel'));
  await expect(pending).rejects.toThrow('cancel');
  expect(readFileSync(target, 'utf8')).toBe('user-original');
  expect(readdirSync(out).sort()).toEqual(['source.pdf', '课件.pdf']);
});

it('exportSource 在导出已缓存课件期间取消不会误删已有同名文件', async () => {
  await connect();
  const session = app.session();
  await session.files.read(session.courses.getSource('canvas-file:77'));
  const out = join(root, 'export-source-preserve');
  mkdirSync(out, { recursive: true });
  const target = join(out, '课件.pdf');
  writeFileSync(target, 'user-original');
  const controller = new AbortController();
  const pending = session.files.exportSource('canvas-file:77', out, '课件.pdf', controller.signal);
  controller.abort(new Error('export-abort'));
  await expect(pending).rejects.toThrow('export-abort');
  expect(readFileSync(target, 'utf8')).toBe('user-original');
  expect(readdirSync(out)).toEqual(['课件.pdf']);
});

it('exportSource 复制期间目标路径新出现文件时取消不得误删新文件', async () => {
  await connect();
  const session = app.session();
  const cached = await session.files.read(session.courses.getSource('canvas-file:77'));
  writeFileSync(join(root, cached.path), Buffer.alloc(8 * 1024 * 1024, 0x41));
  const out = join(root, 'export-mid-replace');
  mkdirSync(out, { recursive: true });
  const target = join(out, '课件.pdf');
  const controller = new AbortController();
  const reason = new Error('mid-export-cancel');
  const { statSync } = await import('node:fs');
  const pending = session.files.exportSource('canvas-file:77', out, '课件.pdf', controller.signal);
  let sawStaging = false;
  for (let i = 0; i < 200; i++) {
    const tmpName = readdirSync(out).find((entry) => entry.startsWith('.delion-export-'));
    if (tmpName) {
      const size = statSync(join(out, tmpName)).size;
      if (size > 0) {
        sawStaging = true;
        break;
      }
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  expect(sawStaging).toBe(true);
  writeFileSync(target, 'user-replacement');
  controller.abort(reason);
  await expect(pending).rejects.toBe(reason);
  expect(readFileSync(target, 'utf8')).toBe('user-replacement');
  expect(readdirSync(out).filter((entry) => entry.startsWith('.delion-export-'))).toEqual([]);
});

it('copyNew 复制期间临时文件被重命名并被同路径新文件替换时取消不得误删替换文件', async () => {
  const { copyNew } = await import('../files');
  const { statSync } = await import('node:fs');
  const out = join(root, 'copy-temp-replaced');
  mkdirSync(out, { recursive: true });
  const source = join(out, 'source.bin');
  const target = join(out, '课件.pdf');
  const moved = join(out, 'moved.pdf');
  writeFileSync(source, Buffer.alloc(8 * 1024 * 1024, 0x61));
  const controller = new AbortController();
  const reason = new Error('temp-replaced-cancel');
  const pending = copyNew(source, out, '课件.pdf', controller.signal);
  let stagedPath: string | null = null;
  for (let i = 0; i < 200; i++) {
    const tmpName = readdirSync(out).find((entry) => entry.startsWith('.delion-export-'));
    if (tmpName) {
      const candidate = join(out, tmpName);
      if (statSync(candidate).size > 0) {
        stagedPath = candidate;
        break;
      }
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  expect(stagedPath).not.toBeNull();
  controller.abort(reason);
  await expect(pending).rejects.toBe(reason);
  // Rename/replace check: verify unlink refuses a decoy file with a different inode at the staged path
  const { open, lstat } = await import('node:fs/promises');
  const probe = join(out, '.delion-export-decoy.tmp');
  const h = await open(probe, 'wx');
  await h.writeFile('partial');
  const origStat = await h.stat({ bigint: true });
  await h.close();
  renameSync(probe, moved);
  writeFileSync(probe, 'decoy-temp');
  const decoyStat = await lstat(probe, { bigint: true });
  expect(decoyStat.ino).not.toBe(origStat.ino);
  // Also simulate mid-copy rename + replacement directly during copyNew execution
  const controller2 = new AbortController();
  const reason2 = new Error('live-temp-replaced');
  const pending2 = copyNew(source, out, '课件.pdf', controller2.signal);
  let liveTmp: string | null = null;
  for (let i = 0; i < 200; i++) {
    const tmpName = readdirSync(out).find(
      (entry) => entry.startsWith('.delion-export-') && entry !== '.delion-export-decoy.tmp',
    );
    if (tmpName) {
      const candidate = join(out, tmpName);
      if (statSync(candidate).size > 0) {
        liveTmp = candidate;
        break;
      }
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  expect(liveTmp).not.toBeNull();
  const liveMoved = join(out, 'live-moved.pdf');
  try {
    renameSync(liveTmp!, liveMoved);
    writeFileSync(liveTmp!, 'live-decoy');
  } catch {
    // On Windows an open FileHandle without FILE_SHARE_DELETE can prevent rename; target creation still must be preserved.
  }
  writeFileSync(target, 'user-replacement');
  controller2.abort(reason2);
  await expect(pending2).rejects.toBe(reason2);
  expect(readFileSync(target, 'utf8')).toBe('user-replacement');
  if (readdirSync(out).includes('live-moved.pdf')) {
    expect(readFileSync(liveTmp!, 'utf8')).toBe('live-decoy');
  }
  expect(readFileSync(moved, 'utf8')).toBe('partial');
  expect(readFileSync(probe, 'utf8')).toBe('decoy-temp');
});

it('refreshAssignments 独占调用在名单请求期间取消不会继续请求课程作业', async () => {
  await connect();
  const requested: string[] = [];
  const baseFetch = globalThis.fetch;
  let releaseRoster!: () => void;
  let rosterStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    rosterStarted = resolve;
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      requested.push(url.pathname);
      if (url.pathname === '/api/v1/courses') {
        rosterStarted();
        await new Promise<void>((resolve) => {
          releaseRoster = resolve;
        });
        return Response.json([course]);
      }
      return baseFetch(input, init);
    }),
  );
  const controller = new AbortController();
  const pending = app.refreshAssignments({ signal: controller.signal });
  await started;
  controller.abort(new Error('refresh-cancelled'));
  await expect(pending).rejects.toThrow('refresh-cancelled');
  releaseRoster();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(requested.some((path) => path.includes('/assignments'))).toBe(false);
});

it('refreshAssignments 共享批次中单个调用者取消不会中止其他调用者', async () => {
  await connect();
  const baseFetch = globalThis.fetch;
  let releaseRoster!: () => void;
  let rosterStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    rosterStarted = resolve;
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/v1/courses') {
        rosterStarted();
        await new Promise<void>((resolve) => {
          releaseRoster = resolve;
        });
        return Response.json([course]);
      }
      return baseFetch(input, init);
    }),
  );
  const controller1 = new AbortController();
  const caller1 = app.refreshAssignments({ signal: controller1.signal });
  const caller2 = app.refreshAssignments();
  await started;
  controller1.abort(new Error('caller1-cancelled'));
  await expect(caller1).rejects.toThrow('caller1-cancelled');
  releaseRoster();
  await expect(caller2).resolves.toMatchObject({ total: 1, errors: [] });
});

it('refreshAssignments 在名单请求发起瞬间同步取消不会请求作业，且立即重试不继承旧取消原因', async () => {
  await connect();
  const requested: string[] = [];
  let firstRosterSignal: AbortSignal | null | undefined;
  const baseFetch = globalThis.fetch;
  const controller = new AbortController();
  const reason = new Error('sync-roster-cancel');
  let rosterCalls = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      requested.push(url.pathname);
      if (url.pathname === '/api/v1/courses') {
        rosterCalls++;
        if (rosterCalls === 1) {
          firstRosterSignal = init?.signal;
          controller.abort(reason);
        }
        return Response.json([course]);
      }
      return baseFetch(input, init);
    }),
  );
  const first = app.refreshAssignments({ signal: controller.signal });
  // 紧接着不等待 first settle 立即发起重试，验证不会复用已中止的批次
  const retry = app.refreshAssignments();
  await expect(first).rejects.toBe(reason);
  expect(firstRosterSignal?.aborted).toBe(true);
  await expect(retry).resolves.toMatchObject({ total: 1, errors: [] });
  expect(rosterCalls).toBe(2);
});

it('refreshAssignments 独占消费在两页作业第一页取消后会中止底层请求，不发第二页且不写库', async () => {
  await connect();
  const session = app.session();
  const beforeCount = session.tasks.cached().length;
  const baseFetch = globalThis.fetch;
  let page1Signal: AbortSignal | null | undefined;
  let releasePage1!: () => void;
  let page1Started!: () => void;
  const started = new Promise<void>((resolve) => {
    page1Started = resolve;
  });
  let page2Requested = false;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/v1/courses/1/assignments') {
        if (url.searchParams.get('page') === '2') {
          page2Requested = true;
          return Response.json([{ ...assignment, id: 46, name: '第二页作业' }]);
        }
        page1Signal = init?.signal;
        page1Started();
        await new Promise<void>((resolve) => {
          releasePage1 = resolve;
        });
        return Response.json([assignment], {
          headers: {
            link: '<https://oc.sjtu.edu.cn/api/v1/courses/1/assignments?page=2>; rel="next"',
          },
        });
      }
      return baseFetch(input, init);
    }),
  );
  const controller = new AbortController();
  const reason = new Error('page1-sole-cancel');
  const pending = app.refreshAssignments({ signal: controller.signal });
  await started;
  controller.abort(reason);
  await expect(pending).rejects.toBe(reason);
  expect(page1Signal?.aborted).toBe(true);
  releasePage1();
  await new Promise((resolve) => setTimeout(resolve, 25));
  expect(page2Requested).toBe(false);
  expect(session.tasks.cached().length).toBe(beforeCount);
});

it('refreshAssignments 共享消费中仅一个调用者取消时继续拉取第二页并提交完整结果', async () => {
  await connect();
  const session = app.session();
  const baseFetch = globalThis.fetch;
  let page1Signal: AbortSignal | null | undefined;
  let releasePage1!: () => void;
  let page1Started!: () => void;
  const started = new Promise<void>((resolve) => {
    page1Started = resolve;
  });
  let page2Requested = false;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/v1/courses/1/assignments') {
        if (url.searchParams.get('page') === '2') {
          page2Requested = true;
          return Response.json([{ ...assignment, id: 46, name: '第二页作业' }]);
        }
        page1Signal = init?.signal;
        page1Started();
        await new Promise<void>((resolve) => {
          releasePage1 = resolve;
        });
        return Response.json([assignment], {
          headers: {
            link: '<https://oc.sjtu.edu.cn/api/v1/courses/1/assignments?page=2>; rel="next"',
          },
        });
      }
      return baseFetch(input, init);
    }),
  );
  const controller1 = new AbortController();
  const reason = new Error('page1-shared-cancel');
  const caller1 = app.refreshAssignments({ signal: controller1.signal });
  const caller2 = app.refreshAssignments();
  await started;
  controller1.abort(reason);
  await expect(caller1).rejects.toBe(reason);
  expect(page1Signal?.aborted).toBe(false);
  releasePage1();
  await expect(caller2).resolves.toMatchObject({ total: 2, errors: [] });
  expect(page2Requested).toBe(true);
  expect(session.tasks.cached().length).toBe(2);
});

it('单次导出在共享下载途中取消不会中止并发的读取请求', async () => {
  await connect();
  const session = app.session();
  const source = session.courses.getSource('canvas-file:77');
  const controller = new AbortController();
  let releaseDownload!: () => void;
  let startedDownload!: () => void;
  const started = new Promise<void>((resolve) => {
    startedDownload = resolve;
  });
  const baseFetch = globalThis.fetch;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith(storageUrl)) {
        startedDownload();
        await new Promise<void>((resolve) => {
          releaseDownload = resolve;
        });
        return new Response('%PDF-');
      }
      return baseFetch(input, init);
    }),
  );
  const out = join(root, 'concurrent-export');
  mkdirSync(out, { recursive: true });
  const exportPromise = session.files.exportSource(
    'canvas-file:77',
    out,
    '课件.pdf',
    controller.signal,
  );
  const readPromise = session.files.read(source);
  await started;
  controller.abort(new Error('export-only-cancelled'));
  await expect(exportPromise).rejects.toThrow('export-only-cancelled');
  releaseDownload();
  expect((await readPromise).name).toBe('课件.pdf');
  expect(readdirSync(out)).toEqual([]);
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
      ref: { type: 'app-file', name: '课件.pdf' },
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
