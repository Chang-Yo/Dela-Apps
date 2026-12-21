import { createHash } from 'node:crypto';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { load } from 'cheerio';
import TurndownService from 'turndown';
import type { AppContext } from '@dela-agent/sdk';
import type { ShuiyuanPost, ShuiyuanExportTarget } from '../contract';
import { imageExtensions, readBytes } from './media';
import { shuiyuanTopicUrl, type Shuiyuan, SHUIYUAN_ORIGIN } from './api';

async function onlineTopic(api: Shuiyuan, topicId: number, signal: AbortSignal) {
  const detail = await api.topic(topicId, undefined, signal);
  const posts = new Map(detail.posts.map((post) => [post.id, post]));
  const missing = detail.stream.filter((id) => !posts.has(id));
  for (let i = 0; i < missing.length; i += 100) {
    for (const post of await api.posts(topicId, missing.slice(i, i + 100), signal))
      posts.set(post.id, post);
  }
  if (detail.stream.some((id) => !posts.has(id))) throw new Error('有楼层未能读取，请重试导出');
  return {
    title: detail.title,
    posts: [...posts.values()].sort((a, b) => a.postNumber - b.postNumber),
  };
}

// 文件名来自论坛标题，既不能跳出所选目录，也不能覆盖同名文件。
async function openMarkdown(parent: string, title: string, topicId: number) {
  const clean = title
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/\p{Cc}/gu, ' ')
    .trim()
    .replace(/^[. ]+|[. ]+$/g, '');
  let name = '水源-' + topicId;
  if (clean && !/^(?:con|aux|nul|prn|com[0-9]|lpt[0-9])(?:\.|$)/i.test(clean)) {
    name = Array.from(clean).slice(0, 60).join('');
  }
  for (let copy = 1; copy <= 1000; copy++) {
    const path = join(parent, name + (copy === 1 ? '' : ' (' + copy + ')') + '.md');
    try {
      return { path, file: await open(path, 'wx', 0o600) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  throw new Error('同名文件过多，请更换导出目录');
}

const attachmentExtensions: Record<string, string> = {
  'application/pdf': 'pdf',
  'application/zip': 'zip',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'text/plain': 'txt',
  'audio/mpeg': 'mp3',
  'video/mp4': 'mp4',
};

export async function exportTopic(
  context: AppContext,
  api: Shuiyuan,
  topicId: number,
  target: ShuiyuanExportTarget,
  cancel?: AbortSignal,
) {
  const signal = cancel ? AbortSignal.any([api.signal, cancel]) : api.signal;
  signal.throwIfAborted();
  // 路径只信任宿主返回的目录。导出时再核对一次项目，避免使用已移除的项目。
  let parent: string | null = null;
  if (target.kind === 'folder') {
    parent = await context.workspace.chooseDirectory();
    if (!parent) return null;
  } else if (target.kind === 'project') {
    const project = (await context.projects.list()).find((item) => item.id === target.id);
    if (!project) throw new Error('本地项目不存在，请重新选择');
    parent = project.path;
  }
  signal.throwIfAborted();
  const topic = await onlineTopic(api, topicId, signal);
  signal.throwIfAborted();
  if (target.kind === 'new') parent = (await context.projects.create(target.name)).path;
  if (!parent || !isAbsolute(parent)) throw new Error('导出位置无效');
  const path = await writeTopicMarkdown(
    topicId,
    parent,
    topic,
    async (url, attachment) => {
      signal.throwIfAborted();
      const asset = await api.asset(url, signal);
      if (!asset) return null;
      const { response, type } = asset;
      const ext = Object.hasOwn(imageExtensions, type)
        ? imageExtensions[type]
        : attachment && Object.hasOwn(attachmentExtensions, type)
          ? attachmentExtensions[type]
          : null;
      if (!ext) {
        await response.body?.cancel();
        return null;
      }
      const bytes = await readBytes(response, 32 * 1024 * 1024);
      return bytes ? { bytes, ext } : null;
    },
    signal,
  );
  if (target.kind !== 'folder') await context.projects.changed();
  return path;
}

export async function writeTopicMarkdown(
  topicId: number,
  parent: string,
  topic: {
    title: string;
    posts: Pick<
      ShuiyuanPost,
      'username' | 'postNumber' | 'createdAt' | 'replyToPostNumber' | 'cooked'
    >[];
  },
  getAsset: (url: URL, attachment: boolean) => Promise<{ bytes: Buffer; ext: string } | null>,
  signal?: AbortSignal,
) {
  if (!topic.posts.length) throw new Error('没有可导出的楼层');
  const url = shuiyuanTopicUrl(topicId);
  const markdown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' });
  const sections = [
    '# ' + markdown.escape(topic.title.replace(/[\r\n]+/g, ' ')),
    '[水源原帖](' + url + ')',
  ];
  const floors = new Set(topic.posts.map((post) => post.postNumber));
  const files = new Map<string, string>();
  const missing = new Set<string>();
  let assets: string | undefined;
  try {
    for (const post of topic.posts) {
      signal?.throwIfAborted();
      const $ = load(post.cooked, null, false);
      $('script, style, iframe, svg, img.avatar, .lightbox .meta, .quote-controls').remove();
      for (const el of $('a.lightbox').toArray()) {
        const a = $(el),
          img = a.find('img').first();
        if (!img.length) continue;
        if (a.attr('href')) img.attr('src', a.attr('href')!);
        a.replaceWith(img);
      }
      for (const el of $('img[src], a.attachment[href], a.lightbox[href]').toArray()) {
        const tag = $(el);
        const attr = el.tagName === 'img' ? 'src' : 'href';
        const raw = tag.attr(attr)!;
        const address = URL.parse(raw, SHUIYUAN_ORIGIN);
        if (!address) {
          tag.removeAttr(attr);
          continue;
        }
        let path = files.get(address.href);
        if (!path) {
          const asset = missing.has(address.href)
            ? null
            : await getAsset(address, tag.hasClass('attachment'));
          if (asset) {
            assets ??= await mkdtemp(join(parent, 'shuiyuan-' + topicId + '-'));
            const name =
              createHash('sha256').update(address.href).digest('hex').slice(0, 32) +
              '.' +
              asset.ext;
            await writeFile(join(assets, name), asset.bytes, { flag: 'wx' });
            path = basename(assets) + '/' + name;
            files.set(address.href, path);
          }
        }
        if (path) tag.attr(attr, path);
        else if (['https:', 'http:'].includes(address.protocol)) {
          missing.add(address.href);
          tag.attr(attr, address.href);
          if (attr === 'src')
            tag.replaceWith(
              $('<a>')
                .attr('href', address.href)
                .text(tag.attr('alt') || '在线图片'),
            );
        } else throw new Error('无法读取帖子中的本地资源');
      }
      for (const el of $('a[href]').toArray()) {
        const a = $(el),
          href = a.attr('href')!;
        if (assets && href.startsWith(basename(assets) + '/')) continue;
        const dest = URL.parse(href, SHUIYUAN_ORIGIN);
        if (dest && ['https:', 'http:', 'mailto:'].includes(dest.protocol))
          a.attr('href', dest.href);
        else a.removeAttr('href');
      }
      for (const el of $('aside.quote').toArray()) {
        const q = $(el),
          f = Number(q.attr('data-post')),
          t = Number(q.attr('data-topic'));
        if (f > 0 && t > 0)
          q.find('.title')
            .first()
            .replaceWith(
              $('<p>').append(
                $('<a>')
                  .attr(
                    'href',
                    t === topicId && floors.has(f)
                      ? '#第-' + f + '-楼'
                      : shuiyuanTopicUrl(t) + '/' + f,
                  )
                  .text(
                    '引用 ' +
                      (q.attr('data-display-name') || q.find('.title').text().trim()) +
                      ' · 第 ' +
                      f +
                      ' 楼',
                  ),
              ),
            );
      }
      const n = post.postNumber;
      const reply = post.replyToPostNumber;
      sections.push(
        '## 第 ' + n + ' 楼',
        [
          post.username,
          post.createdAt,
          reply
            ? '[回复第 ' +
              reply +
              ' 楼](' +
              (floors.has(reply) ? '#第-' + reply + '-楼' : url + '/' + reply) +
              ')'
            : '',
          '[原楼](' + url + '/' + n + ')',
        ]
          .filter(Boolean)
          .join(' · '),
        markdown.turndown($.html()),
      );
    }
    if (missing.size) sections.splice(2, 0, '有 ' + missing.size + ' 个资源仅保留在线链接。');
    signal?.throwIfAborted();
    const { path, file } = await openMarkdown(parent, topic.title, topicId);
    try {
      try {
        await file.writeFile(sections.join('\n\n') + '\n');
      } finally {
        await file.close();
      }
    } catch (error) {
      await rm(path, { force: true });
      throw error;
    }
    return path;
  } catch (error) {
    if (assets && basename(assets).startsWith('shuiyuan-' + topicId + '-'))
      await rm(assets, { recursive: true, force: true });
    throw error;
  }
}
