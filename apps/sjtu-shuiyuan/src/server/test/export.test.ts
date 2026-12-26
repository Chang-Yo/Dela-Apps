import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { writeTopicMarkdown } from '../export';
import { setup } from './fixture';

const parent = resolve(import.meta.dirname, '../../..');
const folders: string[] = [];
async function directory() {
  const folder = await mkdtemp(join(parent, '.test-export-'));
  folders.push(folder);
  return folder;
}

afterEach(async () => {
  vi.unstubAllGlobals();
  for (const path of folders.splice(0)) {
    if (dirname(path) === parent && path.startsWith(join(parent, '.test-export-')))
      await rm(path, { recursive: true, force: true });
  }
});

it('用用户选择的目录导出所有楼层和去重后的附件，保留原有同名文件', async () => {
  const folder = await directory();
  await writeFile(join(folder, '水源.md'), '已有内容');
  const { context, call, fetch } = setup();
  vi.mocked(context.dialogs.openDirectory).mockResolvedValueOnce(folder);
  const first = {
    id: 1,
    username: 'alice',
    post_number: 1,
    cooked: '<p>第一楼</p><img src="/secure-uploads/a.jpg"><img src="/secure-uploads/a.jpg">',
  };
  const second = {
    ...first,
    id: 2,
    post_number: 2,
    cooked: '<p>第二楼</p><a href="javascript:foo()">危险</a>',
    reply_to_post_number: 1,
  };
  fetch
    .mockResolvedValueOnce(
      Response.json({ id: 42, title: '水源', post_stream: { stream: [1, 2], posts: [first] } }),
    )
    .mockResolvedValueOnce(Response.json({ post_stream: { posts: [second] } }))
    .mockResolvedValueOnce(new Response('image', { headers: { 'content-type': 'image/jpeg' } }));
  expect(await call('exportToProject', { topicId: 42, target: { kind: 'folder' } })).toEqual({
    name: '水源 (2).md',
  });
  expect(await readFile(join(folder, '水源.md'), 'utf8')).toBe('已有内容');
  const result = await readFile(join(folder, '水源 (2).md'), 'utf8');
  expect(result).toContain('第一楼');
  expect(result).toContain('第二楼');
  expect(result).toContain('#第-1-楼');
  expect(result).not.toContain('javascript:');
  expect(result).not.toContain('synthetic-key');
  const asset = result.match(/shuiyuan-42-[\w-]+\/[a-f0-9]+\.jpg/g)!;
  expect(asset).toHaveLength(2);
  expect(new Set(asset).size).toBe(1);
  expect(await readFile(join(folder, asset[0]!), 'utf8')).toBe('image');
  expect(fetch).toHaveBeenCalledTimes(3);
});

it('论坛标题不能跳出用户选择目录，失败时清除本次新建的附件目录', async () => {
  const folder = await directory();
  const post = {
    username: 'sample',
    createdAt: '2026-09-24',
    postNumber: 1,
    replyToPostNumber: null,
    cooked: '<p>hello</p>',
  };
  const path = await writeTopicMarkdown(
    42,
    folder,
    { title: '../../escape', posts: [post] },
    async () => null,
  );
  expect(dirname(path)).toBe(folder);
  const before = await readdir(folder);
  await expect(
    writeTopicMarkdown(
      42,
      folder,
      { title: 'error', posts: [{ ...post, cooked: '<img src="/a"><img src="/b">' }] },
      async (url) => {
        if (url.pathname === '/b') throw new Error('network');
        return { bytes: Buffer.from('a'), ext: 'png' };
      },
    ),
  ).rejects.toThrow('network');
  expect(await readdir(folder)).toEqual(before);
});

it('页面只收到项目名和编号，后端按项目编号取得导出位置', async () => {
  const folder = await directory();
  const { context, fetch, call } = setup();
  const project = { id: 'sample-project', name: '课程资料', path: folder };
  context.workspace.listProjects = vi.fn(async () => [project]);
  context.workspace.projectDirectory = vi.fn(async () => folder);
  context.workspace.createProject = vi.fn(async () => project);
  expect(await call('projects', undefined)).toEqual([{ id: 'sample-project', name: '课程资料' }]);
  const post = { id: 1, username: 'alice', post_number: 1, cooked: '<p>期末总结</p>' };
  const data = { id: 42, title: '../../课程', post_stream: { stream: [1], posts: [post] } };
  fetch.mockResolvedValueOnce(Response.json(data)).mockResolvedValueOnce(Response.json(data));
  const file = (await call('exportToProject', {
    topicId: 42,
    target: { kind: 'project', id: project.id },
  })) as { name: string };
  expect(file.name).not.toMatch(/[\\/]/);
  expect(await readFile(join(folder, file.name), 'utf8')).toContain('期末总结');
  expect(context.workspace.projectDirectory).toHaveBeenCalledWith(project.id);
  expect(context.workspace.createProject).not.toHaveBeenCalled();
  const copy = (await call('exportToProject', {
    topicId: 42,
    target: { kind: 'new', name: ' 课程资料 ' },
  })) as { name: string };
  expect(copy.name).toMatch(/\(2\)\.md$/);
  expect(context.workspace.createProject).toHaveBeenCalledWith('课程资料');
  expect(context.workspace.projectDirectory).toHaveBeenCalledTimes(2);
  expect(context.dialogs.openDirectory).not.toHaveBeenCalled();
});

it('目录取消、项目删除、伪造路径或异常名称都不会下载帖子或写入项目', async () => {
  const { context, fetch, call } = setup();
  context.workspace.projectDirectory = vi.fn(async () => {
    throw Error('本地项目不存在');
  });
  context.workspace.createProject = vi.fn(async () => {
    throw Error('意外的新建项目');
  });
  const run = (target: unknown) => call('exportToProject', { topicId: 42, target });
  expect(await run({ kind: 'folder' })).toBeNull();
  await expect(run({ kind: 'project', id: 'removed' })).rejects.toThrow('不存在');
  await expect(run({ kind: 'project', id: 'project', path: '../escape' })).rejects.toThrow();
  await expect(run({ kind: 'folder', path: '../escape' })).rejects.toThrow();
  for (const name of ['../escape', '.hidden', '..', 'foo\\bar', 'C:temp'])
    await expect(run({ kind: 'new', name })).rejects.toThrow();
  expect(context.workspace.createProject).not.toHaveBeenCalled();
  expect(context.dialogs.openDirectory).toHaveBeenCalledTimes(1);
  expect(fetch).not.toHaveBeenCalled();
});

it('读取帖子失败时不创建空项目', async () => {
  const { context, fetch, call } = setup();
  context.workspace.createProject = vi.fn(async () => {
    throw Error('意外的新建项目');
  });
  fetch.mockResolvedValueOnce(new Response('未找到', { status: 404 }));
  await expect(
    call('exportToProject', { topicId: 42, target: { kind: 'new', name: '课程资料' } }),
  ).rejects.toThrow();
  expect(context.workspace.createProject).not.toHaveBeenCalled();
});
