import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { load } from 'cheerio';
import type { AppContext } from '@dela-agent/sdk';
import type { ShuiyuanExportTarget, ShuiyuanPost } from '../contract';
import { imageExtensions, readBytes } from './media';
import { shuiyuanTopicUrl, type Shuiyuan, SHUIYUAN_ORIGIN } from './api';
import { cheerioToMarkdown, createMarkdownService } from './markdown';

const MAX_TOTAL_ASSET_BYTES = 64 * 1024 * 1024;

type ExportPost = Pick<
  ShuiyuanPost,
  'username' | 'postNumber' | 'createdAt' | 'replyToPostNumber' | 'cooked'
>;

interface ExportTopicInput {
  title: string;
  posts: ExportPost[];
  missingPostCount?: number;
}

interface PreparedExport {
  markdownText: string;
  assetDirToken: string;
  assets: Map<string, Buffer>;
}

// HBR-02：独立收口本机项目目录解析，保留发布版 @dela-agent/sdk@5.0.0 契约，便于未来宿主替换。
async function resolveProjectDirectory(context: AppContext, projectId: string): Promise<string> {
  return context.workspace.projectDirectory(projectId);
}

async function onlineTopic(api: Shuiyuan, topicId: number, signal: AbortSignal) {
  const detail = await api.topic(topicId, undefined, signal);
  const posts = new Map(detail.posts.map((post) => [post.id, post]));
  const missing = detail.stream.filter((id) => !posts.has(id));
  for (let i = 0; i < missing.length; i += 100) {
    for (const post of await api.posts(topicId, missing.slice(i, i + 100), signal))
      posts.set(post.id, post);
  }
  const missingPostCount = detail.stream.filter((id) => !posts.has(id)).length;
  if (posts.size === 0) throw new Error('没有可导出的楼层');
  return {
    title: detail.title,
    posts: [...posts.values()].sort((a, b) => a.postNumber - b.postNumber),
    missingPostCount,
  };
}

function safeBaseName(title: string, topicId: number): string {
  const clean = title
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/\p{Cc}/gu, ' ')
    .trim()
    .replace(/^[. ]+|[. ]+$/g, '');
  const sliced = Array.from(clean)
    .slice(0, 60)
    .join('')
    .trim()
    .replace(/^[. ]+|[. ]+$/g, '');
  if (sliced && !/^(?:con|aux|nul|prn|com[0-9]|lpt[0-9])(?:\.|$)/i.test(sliced)) {
    return sliced;
  }
  return '水源-' + topicId;
}

// 文件名来自论坛标题，既不能跳出所选目录，也不能覆盖同名文件。
async function openMarkdown(parent: string, title: string, topicId: number) {
  const name = safeBaseName(title, topicId);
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

async function prepareTopicMarkdown(
  topicId: number,
  topic: ExportTopicInput,
  getAsset: (url: URL, attachment: boolean) => Promise<{ bytes: Buffer; ext: string } | null>,
  signal?: AbortSignal,
): Promise<PreparedExport> {
  if (!topic.posts.length) throw new Error('没有可导出的楼层');
  const url = shuiyuanTopicUrl(topicId);
  const markdown = createMarkdownService();
  const sections = [
    '# ' + markdown.escape(topic.title.replace(/[\r\n]+/g, ' ')),
    '[水源原帖](' + url + ')',
  ];
  const floors = new Set(topic.posts.map((post) => post.postNumber));
  const assetDirToken = '__dela_assets_' + randomBytes(12).toString('hex') + '__';
  const files = new Map<string, string>();
  const assets = new Map<string, Buffer>();
  const missingOnline = new Set<string>();
  const budgetSkipped = new Set<string>();
  let totalAssetBytes = 0;
  let omittedNonHttpCount = 0;

  for (const post of topic.posts) {
    signal?.throwIfAborted();
    const $ = load(post.cooked, null, false);
    $('script, style, iframe, svg, img.avatar, .lightbox .meta, .quote-controls').remove();
    for (const el of $('a.lightbox').toArray()) {
      const a = $(el);
      const img = a.find('img').first();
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
      if (!['https:', 'http:'].includes(address.protocol)) {
        omittedNonHttpCount += 1;
        if (el.tagName === 'img') {
          const alt = tag.attr('alt')?.trim();
          tag.replaceWith($('<span>').text(alt ? '[图片：' + alt + ']' : '[图片已省略]'));
        } else {
          tag.removeAttr(attr);
        }
        continue;
      }
      let relativePath = files.get(address.href);
      if (!relativePath) {
        if (totalAssetBytes >= MAX_TOTAL_ASSET_BYTES) {
          budgetSkipped.add(address.href);
        } else {
          const asset =
            missingOnline.has(address.href) || budgetSkipped.has(address.href)
              ? null
              : await getAsset(address, tag.hasClass('attachment'));
          if (asset) {
            if (totalAssetBytes + asset.bytes.byteLength > MAX_TOTAL_ASSET_BYTES) {
              budgetSkipped.add(address.href);
            } else {
              const fileName =
                createHash('sha256').update(address.href).digest('hex').slice(0, 32) +
                '.' +
                asset.ext;
              totalAssetBytes += asset.bytes.byteLength;
              assets.set(fileName, asset.bytes);
              relativePath = assetDirToken + '/' + fileName;
              files.set(address.href, relativePath);
            }
          }
        }
      }
      if (relativePath) tag.attr(attr, relativePath);
      else {
        if (!budgetSkipped.has(address.href)) missingOnline.add(address.href);
        tag.attr(attr, address.href);
        if (attr === 'src') {
          tag.replaceWith(
            $('<a>')
              .attr('href', address.href)
              .text(tag.attr('alt') || '在线图片'),
          );
        }
      }
    }
    for (const el of $('a[href]').toArray()) {
      const a = $(el);
      const href = a.attr('href')!;
      if (href.startsWith(assetDirToken + '/')) continue;
      const dest = URL.parse(href, SHUIYUAN_ORIGIN);
      if (dest && ['https:', 'http:', 'mailto:'].includes(dest.protocol)) a.attr('href', dest.href);
      else a.removeAttr('href');
    }
    for (const el of $('aside.quote').toArray()) {
      const q = $(el);
      const f = Number(q.attr('data-post'));
      const t = Number(q.attr('data-topic'));
      if (Number.isSafeInteger(f) && f > 0 && Number.isSafeInteger(t) && t > 0) {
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
      cheerioToMarkdown($, markdown),
    );
  }

  const notices: string[] = [];
  if (topic.missingPostCount && topic.missingPostCount > 0) {
    notices.push('有 ' + topic.missingPostCount + ' 个楼层已删除或不可见，已跳过。');
  }
  if (missingOnline.size > 0) {
    notices.push('有 ' + missingOnline.size + ' 个资源仅保留在线链接。');
  }
  if (budgetSkipped.size > 0) {
    notices.push('有 ' + budgetSkipped.size + ' 个资源超过 64 MB 导出体积上限，仅保留在线链接。');
  }
  if (omittedNonHttpCount > 0) {
    notices.push('有 ' + omittedNonHttpCount + ' 个非网页资源已省略。');
  }
  if (notices.length > 0) {
    sections.splice(2, 0, notices.join(' '));
  }

  return {
    markdownText: sections.join('\n\n') + '\n',
    assetDirToken,
    assets,
  };
}

async function writePreparedTopicMarkdown(
  topicId: number,
  parent: string,
  title: string,
  prepared: PreparedExport,
  signal?: AbortSignal,
): Promise<string> {
  if (!parent || !isAbsolute(parent)) throw new Error('导出位置无效');
  signal?.throwIfAborted();
  let createdAssetsDir: string | null = null;
  let createdMarkdownPath: string | null = null;
  try {
    let markdownText = prepared.markdownText;
    if (prepared.assets.size > 0) {
      // 仅在 mkdtemp 原子创建成功后登记回滚路径，杜绝误删已有目录。
      createdAssetsDir = await mkdtemp(join(parent, 'shuiyuan-' + topicId + '-'));
      const assetsDirName = basename(createdAssetsDir);
      for (const [fileName, bytes] of prepared.assets) {
        signal?.throwIfAborted();
        await writeFile(join(createdAssetsDir, fileName), bytes, { flag: 'wx' });
      }
      markdownText = markdownText.replaceAll(prepared.assetDirToken + '/', assetsDirName + '/');
    }
    signal?.throwIfAborted();
    const opened = await openMarkdown(parent, title, topicId);
    createdMarkdownPath = opened.path;
    let writeError: unknown = null;
    let closeError: unknown = null;
    try {
      await opened.file.writeFile(markdownText);
    } catch (error) {
      writeError = error;
    } finally {
      try {
        await opened.file.close();
      } catch (error) {
        closeError = error;
      }
    }
    if (writeError !== null) throw writeError;
    if (closeError !== null) throw closeError;
    signal?.throwIfAborted();
    return createdMarkdownPath;
  } catch (error) {
    // 清理失败不得遮蔽原始导出错误，且两项清理彼此独立执行。
    if (createdMarkdownPath) {
      await rm(createdMarkdownPath, { force: true, maxRetries: 3, retryDelay: 50 }).catch(() => {});
    }
    if (createdAssetsDir) {
      await rm(createdAssetsDir, {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 50,
      }).catch(() => {});
    }
    throw error;
  }
}

export async function exportTopic(
  context: AppContext,
  api: Shuiyuan,
  topicId: number,
  target: ShuiyuanExportTarget,
  cancel?: AbortSignal,
) {
  const signal = cancel ? AbortSignal.any([api.signal, cancel]) : api.signal;
  signal.throwIfAborted();
  // 路径只信任宿主返回的目录。导出时先核对已选目录或已有项目，避免无谓下载。
  let parent: string | null = null;
  if (target.kind === 'folder') {
    parent = await context.dialogs.openDirectory();
    if (!parent) return null;
  } else if (target.kind === 'project') {
    parent = await resolveProjectDirectory(context, target.id);
    if (!parent || !isAbsolute(parent)) throw new Error('导出位置无效');
  }
  signal.throwIfAborted();
  const topic = await onlineTopic(api, topicId, signal);
  signal.throwIfAborted();
  const prepared = await prepareTopicMarkdown(
    topicId,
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
        await response.body?.cancel().catch(() => {});
        return null;
      }
      const bytes = await readBytes(response, 32 * 1024 * 1024);
      return bytes ? { bytes, ext } : null;
    },
    signal,
  );
  signal.throwIfAborted();
  // 新建项目延后到抓取、下载附件与转换全部成功后，防止失败留下空项目。
  if (target.kind === 'new') {
    const project = await context.workspace.createProject(target.name);
    parent = await resolveProjectDirectory(context, project.id);
  }
  if (!parent || !isAbsolute(parent)) throw new Error('导出位置无效');
  return writePreparedTopicMarkdown(topicId, parent, topic.title, prepared, signal);
}

export async function writeTopicMarkdown(
  topicId: number,
  parent: string,
  topic: ExportTopicInput,
  getAsset: (url: URL, attachment: boolean) => Promise<{ bytes: Buffer; ext: string } | null>,
  signal?: AbortSignal,
) {
  const prepared = await prepareTopicMarkdown(topicId, topic, getAsset, signal);
  return writePreparedTopicMarkdown(topicId, parent, topic.title, prepared, signal);
}
