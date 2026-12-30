import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const fsHooks = vi.hoisted(() => ({
  openOverride: null as
    | ((...args: unknown[]) => Promise<{
        path?: string;
        writeFile: (data: string) => Promise<void>;
        close: () => Promise<void>;
      }>)
    | null,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: (...args: unknown[]) =>
      fsHooks.openOverride
        ? fsHooks.openOverride(...args)
        : (actual.open as (...a: unknown[]) => unknown)(...args),
  };
});

vi.mock('turndown', async () => {
  const { createRequire } = await import('node:module');
  const req = createRequire(import.meta.url);
  return { default: req('turndown/lib/turndown.browser.cjs.js') };
});

import { marked } from 'marked';
import { writeTopicMarkdown } from '../export';
import { cookedToMarkdown } from '../markdown';
import { setup } from './fixture';

const folders: string[] = [];
async function directory() {
  const folder = await mkdtemp(join(tmpdir(), 'dela-shuiyuan-export-'));
  folders.push(folder);
  return folder;
}

afterEach(async () => {
  fsHooks.openOverride = null;
  vi.unstubAllGlobals();
  for (const path of folders.splice(0)) {
    if (dirname(path) === tmpdir() && basename(path).startsWith('dela-shuiyuan-export-'))
      await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

it('用用户选择的目录导出所有楼层和去重后的附件，保留原有同名文件', async () => {
  expect(globalThis.document).toBeUndefined();
  const folder = await directory();
  await writeFile(join(folder, '水源.md'), '已有内容');
  const { context, call, fetch } = setup();
  vi.mocked(context.dialogs.openDirectory).mockResolvedValueOnce(folder);
  const first = {
    id: 1,
    username: 'alice',
    post_number: 1,
    cooked:
      '<h3>标题</h3><p>第一楼</p><pre><code class="language-ts">const x = 1;</code></pre><ul><li>甲</li><li>乙</li></ul><img src="/secure-uploads/a.jpg"><img src="/secure-uploads/a.jpg">',
  };
  const second = {
    ...first,
    id: 2,
    post_number: 2,
    cooked:
      '<blockquote><p>引用正文</p></blockquote><p>第二楼</p><a href="javascript:foo()">危险</a>',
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
  expect(result).toContain('### 标题');
  expect(result).toContain('```ts\nconst x = 1;\n```');
  expect(result).toContain('第一楼');
  expect(result).toContain('第二楼');
  expect(result).toContain('> 引用正文');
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

it('已删楼层和 data:/file:/javascript: 资源不会中断导出', async () => {
  const folder = await directory();
  const { context, call, fetch } = setup();
  vi.mocked(context.dialogs.openDirectory).mockResolvedValueOnce(folder);
  fetch
    .mockResolvedValueOnce(
      Response.json({
        id: 7,
        title: '容错测试',
        post_stream: {
          stream: [1, 2, 3],
          posts: [
            {
              id: 1,
              username: 'alice',
              post_number: 1,
              cooked:
                '<p>正常</p><img src="data:image/png;base64,AAAA" alt="内嵌图"><img src="file:///etc/passwd"><a href="javascript:alert(1)">脚本</a><a class="attachment" href="data:text/plain,secret">附件</a>',
            },
          ],
        },
      }),
    )
    .mockResolvedValueOnce(Response.json({ post_stream: { posts: [] } }));
  const exported = (await call('exportToProject', {
    topicId: 7,
    target: { kind: 'folder' },
  })) as { name: string };
  const text = await readFile(join(folder, exported.name), 'utf8');
  expect(text).toContain('正常');
  expect(text).toContain('2 个楼层');
  expect(text).toContain('3 个非网页资源');
  expect(text).toContain('\\[图片：内嵌图\\]');
  expect(text).not.toContain('data:image/png');
  expect(text).not.toContain('file:///etc/passwd');
  expect(text).not.toContain('javascript:');
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('所有楼层均不可读时抛出没有可导出的楼层且不创建新项目', async () => {
  const { context, fetch, call } = setup();
  context.workspace.createProject = vi.fn(async () => {
    throw Error('意外的新建项目');
  });
  fetch
    .mockResolvedValueOnce(
      Response.json({ id: 8, title: '空帖', post_stream: { stream: [1], posts: [] } }),
    )
    .mockResolvedValueOnce(Response.json({ post_stream: { posts: [] } }));
  await expect(
    call('exportToProject', { topicId: 8, target: { kind: 'new', name: '课程资料' } }),
  ).rejects.toThrow('没有可导出的楼层');
  expect(context.workspace.createProject).not.toHaveBeenCalled();
});

it('抓取附件失败时不创建空的新项目', async () => {
  const { context, fetch, call } = setup();
  context.workspace.createProject = vi.fn(async () => {
    throw Error('意外的新建项目');
  });
  fetch
    .mockResolvedValueOnce(
      Response.json({
        id: 9,
        title: '带图帖',
        post_stream: {
          stream: [1],
          posts: [
            {
              id: 1,
              username: 'alice',
              post_number: 1,
              cooked: '<img src="/secure-uploads/a.png">',
            },
          ],
        },
      }),
    )
    .mockRejectedValueOnce(new Error('network down'));
  await expect(
    call('exportToProject', { topicId: 9, target: { kind: 'new', name: '课程资料' } }),
  ).rejects.toThrow();
  expect(context.workspace.createProject).not.toHaveBeenCalled();
});

it('截断后含尾随点空格的标题与 Windows 保留名生成安全文件名', async () => {
  const folder = await directory();
  const post = {
    username: 'sample',
    createdAt: '2026-09-24',
    postNumber: 1,
    replyToPostNumber: null,
    cooked: '<p>safe</p>',
  };
  const longTitle = 'a'.repeat(58) + '. .extra';
  const longPath = await writeTopicMarkdown(
    42,
    folder,
    { title: longTitle, posts: [post] },
    async () => null,
  );
  expect(basename(longPath)).toBe('a'.repeat(58) + '.md');
  const reservedPath = await writeTopicMarkdown(
    42,
    folder,
    { title: 'CON.test', posts: [post] },
    async () => null,
  );
  expect(basename(reservedPath)).toBe('水源-42.md');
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

it('实体编码的 HTML 与极深嵌套不会还原为原始 HTML 或栈溢出', async () => {
  const folder = await directory();
  const entityHtml =
    '<p>&lt;a href="file:///example"&gt;f&lt;/a&gt; &lt;script&gt;example&lt;/script&gt;</p><pre><code>&lt;div&gt;code&lt;/div&gt;</code></pre>';
  const md = cookedToMarkdown(entityHtml);
  expect(md).not.toContain('<a href="file:');
  expect(md).not.toContain('<script>');
  expect(md).toContain('&lt;a href="file:///example"&gt;');
  expect(md).toContain('<div>code</div>');

  const path = await writeTopicMarkdown(
    42,
    folder,
    {
      title: '<script>title</script>',
      posts: [
        {
          username: 'u',
          createdAt: '2026-12-01',
          postNumber: 1,
          replyToPostNumber: null,
          cooked: entityHtml,
        },
      ],
    },
    async () => null,
  );
  const exported = await readFile(path, 'utf8');
  expect(exported).not.toContain('<script>');
  expect(exported).not.toContain('<a href="file:');

  const deep = '<div>'.repeat(4000) + 'deep-leaf' + '</div>'.repeat(4000);
  expect(cookedToMarkdown(deep)).toContain('deep-leaf');
});

it('超过 64 MB 导出附件总预算时保留已下载资源并降级后续资源为在线链接', async () => {
  const folder = await directory();
  const buf24 = Buffer.alloc(24 * 1024 * 1024, 1);
  const path = await writeTopicMarkdown(
    42,
    folder,
    {
      title: '大附件',
      posts: [
        {
          username: 'u',
          createdAt: '2026-12-01',
          postNumber: 1,
          replyToPostNumber: null,
          cooked: '<img src="/a.png"><img src="/b.png"><img src="/c.png">',
        },
      ],
    },
    async () => ({ bytes: buf24, ext: 'png' }),
  );
  const text = await readFile(path, 'utf8');
  expect(text).toContain('1 个资源超过 64 MB 导出体积上限');
  expect(text).toContain('https://shuiyuan.sjtu.edu.cn/c.png');

  const buf32 = Buffer.alloc(32 * 1024 * 1024, 1);
  const getAsset = vi.fn(async () => ({ bytes: buf32, ext: 'png' }));
  await writeTopicMarkdown(
    43,
    folder,
    {
      title: '停止下载',
      posts: [
        {
          username: 'u',
          createdAt: '2026-12-01',
          postNumber: 1,
          replyToPostNumber: null,
          cooked: '<img src="/1.png"><img src="/2.png"><img src="/3.png">',
        },
      ],
    },
    getAsset,
  );
  expect(getAsset).toHaveBeenCalledTimes(2);
});

it('缩进反引号不会提前结束代码围栏并在 Markdown 二次解析中生成 HTML 链接', async () => {
  const html = '<pre><code>alpha\n ```\n&lt;a href="file:///example"&gt;f&lt;/a&gt;\n</code></pre>';
  const md = cookedToMarkdown(html);
  const reparsed = await marked.parse(md);
  expect(reparsed).not.toContain('<a ');
  expect(reparsed).toContain('<pre><code>');
  expect(reparsed).toContain('&lt;a href=&quot;file:///example&quot;&gt;f&lt;/a&gt;');
});

it('Markdown 写入失败保留原始异常并回滚附件目录，写入期间中止同样回滚', async () => {
  const folder = await directory();
  const realFs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  const post = {
    username: 'u',
    createdAt: '2026-12-01',
    postNumber: 1,
    replyToPostNumber: null,
    cooked: '<img src="/a.png">',
  };

  const enospc = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  const eio = Object.assign(new Error('EIO: close failed'), { code: 'EIO' });
  fsHooks.openOverride = async (...args: unknown[]) => {
    const handle = await (
      realFs.open as (...a: unknown[]) => Promise<import('node:fs/promises').FileHandle>
    )(...args);
    return {
      writeFile: async () => {
        throw enospc;
      },
      close: async () => {
        await handle.close();
        throw eio;
      },
    };
  };
  await expect(
    writeTopicMarkdown(44, folder, { title: 'write-fail', posts: [post] }, async () => ({
      bytes: Buffer.from('a'),
      ext: 'png',
    })),
  ).rejects.toThrow('ENOSPC');
  expect(await readdir(folder)).toEqual([]);

  const controller = new AbortController();
  fsHooks.openOverride = async (...args: unknown[]) => {
    const handle = await (
      realFs.open as (...a: unknown[]) => Promise<import('node:fs/promises').FileHandle>
    )(...args);
    return {
      writeFile: async (data: string) => {
        await handle.writeFile(data);
        controller.abort();
      },
      close: async () => handle.close(),
    };
  };
  await expect(
    writeTopicMarkdown(
      45,
      folder,
      { title: 'write-abort', posts: [post] },
      async () => ({ bytes: Buffer.from('a'), ext: 'png' }),
      controller.signal,
    ),
  ).rejects.toThrow();
  expect(await readdir(folder)).toEqual([]);
});

it('多个 code 子节点与前置空白包裹的 pre 代码块均完整保留内容、语言与换行', async () => {
  const multi = cookedToMarkdown('<pre><code>one</code><code>two</code></pre>');
  expect(multi).toContain('onetwo');
  const reparsedMulti = await marked.parse(multi);
  expect(reparsedMulti).toContain('<pre><code>onetwo');

  const spaced = cookedToMarkdown('<pre> <code class="language-js">one\ntwo</code></pre>');
  expect(spaced).toContain('```js\none\ntwo\n```');
  const reparsedSpaced = await marked.parse(spaced);
  expect(reparsedSpaced).toContain('<code class="language-js">one\ntwo');

  const brCode = cookedToMarkdown(
    '<pre><code class="language-js"><span>a</span><br><span>b</span></code></pre>',
  );
  const reparsedBr = await marked.parse(brCode);
  expect(reparsedBr).toContain('<code class="language-js">a\nb');

  const blankCode = cookedToMarkdown('<pre><code class="language-js">   \n   </code></pre>');
  expect(blankCode).toContain('```js');
  const reparsedBlank = await marked.parse(blankCode);
  expect(reparsedBlank).toContain('<code class="language-js">');

  // 外层 div 与 blockquote 包裹纯空白 pre/code 仍保留代码块
  const divBlank = cookedToMarkdown(
    '<div><pre><code class="language-js">   \n   </code></pre></div>',
  );
  expect(divBlank).toContain('```js\n   \n   \n```');
  expect(await marked.parse(divBlank)).toContain('<code class="language-js">');

  const quoteBlank = cookedToMarkdown(
    '<blockquote><pre><code class="language-js">   \n   </code></pre></blockquote>',
  );
  expect(quoteBlank).toContain('> ```js');
  expect(await marked.parse(quoteBlank)).toContain('<blockquote>');

  // 嵌套容器 div > blockquote > pre > code 仍保留引用层级与代码块
  const nestedQuoteBlank = cookedToMarkdown(
    '<div><blockquote><pre><code>   </code></pre></blockquote></div>',
  );
  const reparsedNestedQuote = await marked.parse(nestedQuoteBlank);
  expect(reparsedNestedQuote).toContain('<blockquote>');
  expect(reparsedNestedQuote).toContain('<pre><code>');

  const doubleQuoteBlank = cookedToMarkdown(
    '<blockquote><div><blockquote><pre><code>   </code></pre></blockquote></div></blockquote>',
  );
  const reparsedDoubleQuote = await marked.parse(doubleQuoteBlank);
  expect(reparsedDoubleQuote.match(/<blockquote>/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
  expect(reparsedDoubleQuote).toContain('<pre><code>');

  // 显式波浪号围栏清理语言标签中的 ~
  const { createMarkdownService, cheerioToMarkdown } = await import('../markdown');
  const { load } = await import('cheerio');
  const tildeService = createMarkdownService();
  tildeService.options.fence = '~~~';
  const tildeMd = cheerioToMarkdown(
    load('<pre><code class="language-~~~js">~~~\n</code></pre>', null, false),
    tildeService,
  );
  expect(tildeMd).not.toContain('~~~~~~js');
  const reparsedTilde = await marked.parse(tildeMd);
  expect(reparsedTilde).not.toContain('~~~~');
});
