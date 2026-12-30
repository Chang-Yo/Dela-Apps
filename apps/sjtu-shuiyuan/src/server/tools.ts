import { basename } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z, ZodError } from 'zod';
import type { AppContext } from '@dela-agent/sdk';
import type { ShuiyuanPost, ShuiyuanTopicSummary } from '../contract';
import { ShuiyuanInputError, shuiyuanTopicUrl, type Shuiyuan } from './api';
import { exportTopic } from './export';
import { cookedToMarkdown, stripHtmlText } from './markdown';

const id = z.int().positive();
const nextCursor = z.string().min(1).max(500).optional();
const readOnly = { readOnlyHint: true };
const freshness = { kind: 'realtime' };

const MAX_POST_CHARS = 6000;
const MAX_EXCERPT_CHARS = 400;
const MAX_STREAM_ITEMS = 200;
const MAX_ERROR_CHARS = 300;

function truncateText(text: string, limit: number) {
  const chars = Array.from(text);
  if (chars.length <= limit) {
    return { text, truncated: false, originalLength: chars.length };
  }
  return {
    text: chars.slice(0, limit).join(''),
    truncated: true,
    originalLength: chars.length,
  };
}

function slimTopicSummary(topic: ShuiyuanTopicSummary) {
  const excerpt = topic.excerpt
    ? truncateText(stripHtmlText(topic.excerpt), MAX_EXCERPT_CHARS).text
    : null;
  return {
    url: shuiyuanTopicUrl(topic.id),
    id: topic.id,
    title: topic.title,
    excerpt,
    categoryId: topic.categoryId,
    tags: topic.tags,
    postsCount: topic.postsCount,
    views: topic.views,
    likeCount: topic.likeCount,
    createdAt: topic.createdAt,
    lastPostedAt: topic.lastPostedAt,
    pinned: topic.pinned,
    closed: topic.closed,
    authorUsername: topic.authorUsername,
    lastPosterUsername: topic.lastPosterUsername,
  };
}

function slimPost(post: ShuiyuanPost) {
  const markdown = cookedToMarkdown(post.cooked);
  const content = truncateText(markdown, MAX_POST_CHARS);
  return {
    id: post.id,
    postNumber: post.postNumber,
    username: post.username,
    createdAt: post.createdAt,
    content: content.text,
    ...(content.truncated ? { truncated: true, originalLength: content.originalLength } : {}),
    replyToPostNumber: post.replyToPostNumber,
    likeCount: post.likeCount,
    yours: post.yours,
  };
}

class ArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArgumentError';
  }
}

const POSIX_ROOT_PREFIX_RE =
  /^\/(?:Users|home|tmp|var|etc|app|opt|root|srv|mnt|media|proc|sys|usr|lib|bin|sbin|run|data)(?:\/|$)/;
const POSIX_MULTI_SEGMENT_RE = /^\/[^/\r\n]+\/[^/\r\n]+\//;
const URL_RE = /https?:\/\/[^\s"'`<>，。；：、！？（）【】《》「」『』“”‘’]+/g;
const POSIX_START_BOUNDARY_RE = /[\s([{"'`=:,;，。；：、！？（）【】《》「」『』“”‘’]/;
const QUOTE_CLOSE_NEXT_RE = /[\s,;:.)\]}\r\n，。；：、！？（）【】《》「」『』“”‘’]/;
const POSIX_ROOT_FILE_FIRST_BAD_RE = /[\s/"'`<>:]/;
const POSIX_ROOT_PREFIX_Y =
  /\/(?:Users|home|tmp|var|etc|app|opt|root|srv|mnt|media|proc|sys|usr|lib|bin|sbin|run|data)(?:\/|$)/y;
const POSIX_UNQUOTED_TWO_SEG_Y = /\/[^\s/][^/\r\n"`<>:]*\/[^/\r\n"`<>:]+/y;

function isPosixStartAt(text: string, pos: number): boolean {
  if (pos >= text.length || text[pos] !== '/') return false;
  POSIX_ROOT_PREFIX_Y.lastIndex = pos;
  if (POSIX_ROOT_PREFIX_Y.test(text)) return true;
  POSIX_UNQUOTED_TWO_SEG_Y.lastIndex = pos;
  if (POSIX_UNQUOTED_TWO_SEG_Y.test(text)) return true;
  return hasPosixRootFile(text, pos);
}
const QUOTED_POSIX_ROOT_FILE_RE = /^\/[^/\r\n"`<>:]+\.[A-Za-z0-9]{1,16}(?=['"`]|$)/;
const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:[\\/]/;
const HARD_PATH_DELIM_RE = /["`<>\r\n\uE000]/;
const TRAILING_EXT_RE = /\.[A-Za-z0-9]{1,16}$/;
const SAFE_ASCII_STATUS =
  'failed|error|timeout|denied|refused|missing|unavailable|busy|locked|corrupted|invalid|aborted|cancelled|canceled|closed|rejected|retry|enoent|eacces|eperm|enospc|ebusy|eisdir|eio';
const SAFE_CJK_STATUS =
  '权限不足|不存在|无法访问|无法读取|无法打开|已拒绝|拒绝访问|超时|失败|只读|已损坏|无效|错误|被占用|占用|已取消|已中止|未找到|不可用';
const STATUS_SUFFIX_RE = new RegExp(`^\\s+(?:${SAFE_ASCII_STATUS}|${SAFE_CJK_STATUS})$`, 'i');
const CJK_TRAILING_PUNCT_RE = /[，。；：、！？）】【》」』]/;
const CJK_STATUS_SUFFIX_RE = new RegExp(
  `^[，。；：、！？）】【》」』]\\s*(?:[0-9]{1,8}(?:[:：][0-9]{1,8})?|${SAFE_ASCII_STATUS}|${SAFE_CJK_STATUS})$`,
  'i',
);
const SAFE_STATUS_EXACT_RE = new RegExp(`^(?:${SAFE_ASCII_STATUS}|${SAFE_CJK_STATUS})$`, 'i');
const SAFE_LINE_COL_PREFIX_RE = /^:[0-9]{1,8}(?:[:：][0-9]{1,8})?/;

function isSafeColonSuffix(remainder: string): boolean {
  if (!remainder.startsWith(':')) return false;
  const lineCol = SAFE_LINE_COL_PREFIX_RE.exec(remainder);
  if (lineCol) {
    const afterNum = remainder.slice(lineCol[0].length);
    if (!afterNum) return true;
    if (CJK_TRAILING_PUNCT_RE.test(afterNum[0]!)) {
      return SAFE_STATUS_EXACT_RE.test(afterNum.slice(1).trim());
    }
    if (/\s/.test(afterNum[0]!)) {
      const trimmed = afterNum.trim();
      return !trimmed || SAFE_STATUS_EXACT_RE.test(trimmed);
    }
    return false;
  }
  return SAFE_STATUS_EXACT_RE.test(remainder.slice(1).trim());
}
const ADJACENT_WIN_PATH_RE = /[,;](?:[A-Za-z]:[\\/]|\\\\)/;

function hasPosixRootFile(text: string, start: number): boolean {
  const first = start + 1 < text.length ? text[start + 1]! : '';
  if (!first || POSIX_ROOT_FILE_FIRST_BAD_RE.test(first)) return false;
  for (let p = start + 1; p < text.length; p++) {
    const ch = text[p]!;
    if (ch === '.') {
      let q = p + 1;
      while (q < text.length && q - p - 1 < 16 && /[A-Za-z0-9]/.test(text[q]!)) q++;
      const extLen = q - p - 1;
      if (extLen >= 1) {
        const next = q < text.length ? text[q]! : '';
        if (
          !next ||
          QUOTE_CLOSE_NEXT_RE.test(next) ||
          next === "'" ||
          next === '"' ||
          next === '`' ||
          next === ':'
        ) {
          return true;
        }
      }
      continue;
    }
    if (ch === '/' || HARD_PATH_DELIM_RE.test(ch) || ch === ':') return false;
  }
  return false;
}

function isDriveAt(text: string, index: number): boolean {
  return (
    index + 2 < text.length &&
    /[A-Za-z]/.test(text[index]!) &&
    text[index + 1] === ':' &&
    (text[index + 2] === '\\' || text[index + 2] === '/')
  );
}

function isUncAt(text: string, index: number): boolean {
  return (
    index + 2 < text.length &&
    text[index] === '\\' &&
    text[index + 1] === '\\' &&
    !/[\s\\/"'`<>:]/.test(text[index + 2]!)
  );
}

function isQuotedPathContent(inner: string): boolean {
  return (
    WINDOWS_DRIVE_PREFIX_RE.test(inner) ||
    inner.startsWith('\\\\') ||
    POSIX_ROOT_PREFIX_RE.test(inner) ||
    POSIX_MULTI_SEGMENT_RE.test(inner) ||
    QUOTED_POSIX_ROOT_FILE_RE.test(inner)
  );
}

function splitTailExtensionAndProse(tail: string): { pathLen: number } | null {
  if (TRAILING_EXT_RE.test(tail)) return null;
  let lastMatch: { pathLen: number } | null = null;
  for (let i = 0; i < tail.length; i++) {
    if (tail[i] !== '.') continue;
    let j = i + 1;
    while (j < tail.length && j - i - 1 < 16 && /[A-Za-z0-9]/.test(tail[j]!)) j++;
    const extLen = j - i - 1;
    if (
      extLen >= 1 &&
      j < tail.length &&
      (/\s/.test(tail[j]!) || CJK_TRAILING_PUNCT_RE.test(tail[j]!) || tail[j] === ':')
    ) {
      lastMatch = { pathLen: j };
    }
  }
  if (!lastMatch) return null;
  const remainder = tail.slice(lastMatch.pathLen);
  return STATUS_SUFFIX_RE.test(remainder) ||
    CJK_STATUS_SUFFIX_RE.test(remainder) ||
    isSafeColonSuffix(remainder)
    ? lastMatch
    : null;
}

function redactPaths(message: string): string {
  // Strip control characters and private-use sentinels used to mask URLs.
  const stripped = message.replace(/\p{Cc}+/gu, ' ').replace(/[\uE000\uE001]/g, '');
  const urls: string[] = [];
  const masked = stripped.replace(URL_RE, (url) => {
    const adjacent = ADJACENT_WIN_PATH_RE.exec(url);
    if (adjacent) {
      const prefix = url.slice(0, adjacent.index);
      const token = `\uE000${urls.length}\uE001`;
      urls.push(prefix);
      return token + url.slice(adjacent.index);
    }
    const token = `\uE000${urls.length}\uE001`;
    urls.push(url);
    return token;
  });

  // Pass 1: strictly O(n) monotonic scan replacing quoted paths (handles apostrophes in names/dirs).
  const quoteCursors: Record<string, number> = { "'": -1, '"': -1, '`': -1 };
  let afterQuotes = '';
  for (let i = 0; i < masked.length;) {
    const ch = masked[i]!;
    if (ch === "'" || ch === '"' || ch === '`') {
      const startPreview = masked.slice(i + 1, i + 512);
      if (isQuotedPathContent(startPreview) && quoteCursors[ch] !== -2) {
        let searchFrom = Math.max(i + 1, quoteCursors[ch]!);
        let foundClose = -1;
        while (searchFrom < masked.length) {
          const pos = masked.indexOf(ch, searchFrom);
          if (pos < 0) {
            quoteCursors[ch] = -2;
            break;
          }
          quoteCursors[ch] = pos + 1;
          const next = pos + 1 < masked.length ? masked[pos + 1]! : '';
          if (!next || QUOTE_CLOSE_NEXT_RE.test(next)) {
            if (ch === "'" && next === ' ') {
              const peekSlice = masked.slice(pos + 1, pos + 257);
              const relPeek = peekSlice.indexOf("'");
              if (relPeek > 0) {
                const peekEnd = pos + 1 + relPeek;
                const afterPeek = peekEnd + 1 < masked.length ? masked[peekEnd + 1]! : '';
                const segment = peekSlice.slice(0, relPeek);
                const closesCleanly = !afterPeek || QUOTE_CLOSE_NEXT_RE.test(afterPeek);
                if (
                  closesCleanly &&
                  (segment.includes('\\') || segment.includes('/') || TRAILING_EXT_RE.test(segment))
                ) {
                  searchFrom = pos + 1;
                  continue;
                }
              }
            }
            foundClose = pos;
            break;
          }
          searchFrom = pos + 1;
        }
        if (foundClose > i + 1) {
          afterQuotes += `${ch}[path]${ch}`;
          i = foundClose + 1;
          continue;
        }
      }
    }
    afterQuotes += ch;
    i += 1;
  }

  // Pass 2: linear scan replacing unquoted Windows drive, UNC, and POSIX absolute paths.
  let out = '';
  for (let i = 0; i < afterQuotes.length;) {
    const ch = afterQuotes[i]!;
    const prev = i > 0 ? afterQuotes[i - 1]! : '';
    const isDriveStart =
      /[A-Za-z]/.test(ch) &&
      i + 2 < afterQuotes.length &&
      afterQuotes[i + 1] === ':' &&
      (afterQuotes[i + 2] === '\\' || afterQuotes[i + 2] === '/') &&
      !/[A-Za-z0-9]/.test(prev);
    const isUncStart =
      ch === '\\' &&
      i + 2 < afterQuotes.length &&
      afterQuotes[i + 1] === '\\' &&
      !/[\s\\/"'`<>:]/.test(afterQuotes[i + 2]!);
    const isPosixBoundary = !prev || POSIX_START_BOUNDARY_RE.test(prev);
    const isPosixStart = ch === '/' && isPosixBoundary && isPosixStartAt(afterQuotes, i);

    if (isDriveStart || isUncStart || isPosixStart) {
      let end = isDriveStart ? i + 3 : isUncStart ? i + 2 : i + 1;
      while (end < afterQuotes.length) {
        const c = afterQuotes[end]!;
        if (HARD_PATH_DELIM_RE.test(c)) break;
        if (
          c === ':' &&
          end + 1 < afterQuotes.length &&
          (afterQuotes[end + 1] === '\uE000' ||
            isDriveAt(afterQuotes, end + 1) ||
            isUncAt(afterQuotes, end + 1))
        ) {
          break;
        }
        if (end > i && isDriveAt(afterQuotes, end) && !/[A-Za-z0-9]/.test(afterQuotes[end - 1]!)) {
          break;
        }
        if (
          (c === "'" || c === ',' || c === ';' || c === '，' || c === '；' || c === '：') &&
          end + 1 < afterQuotes.length &&
          (isDriveAt(afterQuotes, end + 1) ||
            isUncAt(afterQuotes, end + 1) ||
            isPosixStartAt(afterQuotes, end + 1))
        ) {
          break;
        }
        end += 1;
      }
      const span = afterQuotes.slice(i, end);
      const lastSep = Math.max(span.lastIndexOf('\\'), span.lastIndexOf('/'));
      const tail = lastSep >= 0 ? span.slice(lastSep + 1) : span;
      const split = splitTailExtensionAndProse(tail);
      if (split && lastSep >= 0) {
        out += '[path]' + tail.slice(split.pathLen);
      } else {
        out += '[path]';
      }
      i = end;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out.replace(/\uE000(\d+)\uE001/g, (_m, idx) => urls[Number(idx)] ?? '');
}

function sanitizeErrorDetail(message: string): string {
  const clean = redactPaths(message).replace(/\s+/g, ' ').trim();
  if (!clean) return '水源请求失败，请在水源社区页面检查登录状态或重试。';
  return truncateText(clean, MAX_ERROR_CHARS).text;
}

function errorCode(error: unknown, signal?: AbortSignal) {
  if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
    return 'CANCELLED';
  }
  if (error instanceof ArgumentError || error instanceof ShuiyuanInputError) return 'INVALID_INPUT';
  if (error instanceof ZodError) return 'UPSTREAM_ERROR';
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes('分页地址无效')) return 'INVALID_INPUT';
  if (message.includes('尚未绑定水源社区') || message.includes('授权记录损坏')) {
    return 'NOT_CONFIGURED';
  }
  if (message.includes('限流')) return 'RATE_LIMITED';
  if (/HTTP 40[13]/.test(message)) return 'AUTH_EXPIRED';
  if (message.includes('无法连接水源')) return 'NETWORK_ERROR';
  if (message.includes('不存在') || message.includes('404')) return 'NOT_FOUND';
  return 'UPSTREAM_ERROR';
}

async function result(work: () => Promise<Record<string, unknown>>, signal?: AbortSignal) {
  signal?.throwIfAborted();
  try {
    const data = await work();
    signal?.throwIfAborted();
    return {
      content: [{ type: 'text' as const, text: JSON.stringify(data) }],
      structuredContent: data,
    };
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error;
    const code = errorCode(error, signal);
    const rawMessage = error instanceof Error ? error.message : '水源请求失败';
    const detail = code === 'CANCELLED' ? '请求已取消' : sanitizeErrorDetail(rawMessage);
    return { isError: true, content: [{ type: 'text' as const, text: code + ' ' + detail }] };
  }
}

export function tools(api: Shuiyuan, context: AppContext) {
  const server = new McpServer({ name: 'sjtu.shuiyuan', version: context.app.version });
  server.registerTool(
    'shuiyuan_status',
    {
      description:
        '检查水源社区是否已授权。Check local Shuiyuan connection status without contacting the forum.',
      inputSchema: z.strictObject({}),
      annotations: readOnly,
    },
    async (_args, extra) =>
      result(async () => {
        extra.signal.throwIfAborted();
        return { connected: (await api.state()).connected };
      }, extra.signal),
  );
  server.registerTool(
    'list_shuiyuan_categories',
    {
      description:
        '查看交大水源论坛的分类和标签。List category IDs and tags for list_shuiyuan_topics.',
      inputSchema: z.strictObject({}),
      annotations: readOnly,
    },
    async (_args, extra) =>
      result(async () => {
        extra.signal.throwIfAborted();
        const structure = await api.siteStructure({ signal: extra.signal });
        extra.signal.throwIfAborted();
        return {
          categories: structure.categories.map(({ id, name, slug, parentId, topicCount }) => ({
            id,
            name,
            slug,
            parentId,
            topicCount,
          })),
          tags: structure.tags,
          freshness,
        };
      }, extra.signal),
  );
  server.registerTool(
    'list_shuiyuan_topics',
    {
      description:
        '浏览水源最新、精品、特定板块或标签下的主题。Browse latest, featured, category or tag feeds. Supply categoryId only for category, tag only for tag. Pass nextCursor unchanged.',
      inputSchema: z.strictObject({
        kind: z.enum(['latest', 'featured', 'category', 'tag']),
        categoryId: id.optional(),
        tag: z.string().trim().min(1).max(60).optional(),
        nextCursor,
      }),
      annotations: readOnly,
    },
    async ({ kind, categoryId, tag, nextCursor }, extra) =>
      result(async () => {
        extra.signal.throwIfAborted();
        if ((kind === 'category') !== (categoryId !== undefined))
          throw new ArgumentError('Use categoryId exactly when kind=category.');
        if ((kind === 'tag') !== (tag !== undefined))
          throw new ArgumentError('Use tag exactly when kind=tag.');
        const feed =
          kind === 'category' ? { kind, categoryId } : kind === 'tag' ? { kind, tag } : { kind };
        const page = await api.topics(feed, nextCursor, { signal: extra.signal });
        extra.signal.throwIfAborted();
        return { items: page.topics.map(slimTopicSummary), nextCursor: page.moreUrl, freshness };
      }, extra.signal),
  );
  server.registerTool(
    'search_shuiyuan_topics',
    {
      description:
        '搜索交大水源论坛帖子和讨论。Search Shuiyuan topics by keyword. Use topicId with read_shuiyuan_topic or pass nextCursor unchanged.',
      inputSchema: z.strictObject({ query: z.string().trim().min(1).max(200), nextCursor }),
      annotations: readOnly,
    },
    async ({ query, nextCursor }, extra) =>
      result(async () => {
        extra.signal.throwIfAborted();
        const page = await api.topics({ kind: 'search', query }, nextCursor, {
          signal: extra.signal,
        });
        extra.signal.throwIfAborted();
        return { items: page.topics.map(slimTopicSummary), nextCursor: page.moreUrl, freshness };
      }, extra.signal),
  );
  server.registerTool(
    'read_shuiyuan_topic',
    {
      description:
        '阅读水源主题和指定楼层附近的回复，返回清洗后的 Markdown content。Read a Shuiyuan topic as cleaned Markdown content, then pass continuation.nextPostIds to read_shuiyuan_posts. Cite the topic link.',
      inputSchema: z.strictObject({ topicId: id, postNumber: id.optional() }),
      annotations: readOnly,
    },
    async ({ topicId, postNumber }, extra) =>
      result(async () => {
        extra.signal.throwIfAborted();
        const detail = await api.topic(topicId, postNumber, { signal: extra.signal });
        extra.signal.throwIfAborted();
        const link = await context.workbench.createLink('main', { topicId, postNumber });
        extra.signal.throwIfAborted();
        const loaded = new Set(detail.posts.map((post) => post.id));
        const firstLoadedIndex = detail.stream.findIndex((postId) => loaded.has(postId));
        const lastLoadedIndex = detail.stream.findLastIndex((postId) => loaded.has(postId));
        const remainingAll = detail.stream.filter((postId) => !loaded.has(postId));
        const remainingAfter =
          lastLoadedIndex >= 0
            ? detail.stream.slice(lastLoadedIndex + 1).filter((postId) => !loaded.has(postId))
            : remainingAll;
        const remainingInside =
          firstLoadedIndex >= 0 && lastLoadedIndex > firstLoadedIndex
            ? detail.stream
                .slice(firstLoadedIndex + 1, lastLoadedIndex)
                .filter((postId) => !loaded.has(postId))
            : [];
        const remainingBefore =
          firstLoadedIndex > 0
            ? detail.stream.slice(0, firstLoadedIndex).filter((postId) => !loaded.has(postId))
            : [];
        const streamTruncated = detail.stream.length > MAX_STREAM_ITEMS;
        const windowStart =
          streamTruncated && firstLoadedIndex >= 0
            ? Math.max(0, Math.min(firstLoadedIndex - 20, detail.stream.length - MAX_STREAM_ITEMS))
            : 0;
        const stream = streamTruncated
          ? detail.stream.slice(windowStart, windowStart + MAX_STREAM_ITEMS)
          : detail.stream;
        // 深链到后部楼层时优先向后继续，其次补齐已加载区间内缺口，最后向前补齐（取靠近当前窗口的末尾 50 条）。
        const nextPostIds =
          remainingAfter.length > 0
            ? remainingAfter.slice(0, 50)
            : remainingInside.length > 0
              ? remainingInside.slice(0, 50)
              : remainingBefore.length > 0
                ? remainingBefore.slice(-50)
                : remainingAll.slice(0, 50);
        return {
          ...detail,
          stream,
          ...(streamTruncated
            ? {
                streamTotal: detail.stream.length,
                streamTruncated: true,
                windowStart,
                remainingBeforeCount: remainingBefore.length,
                remainingAfterCount: remainingAfter.length,
              }
            : {}),
          url: shuiyuanTopicUrl(topicId) + (postNumber ? '/' + postNumber : ''),
          link,
          posts: detail.posts.map(slimPost),
          continuation: remainingAll.length
            ? { nextPostIds, remainingCount: remainingAll.length }
            : null,
          freshness,
        };
      }, extra.signal),
  );
  server.registerTool(
    'read_shuiyuan_posts',
    {
      description:
        '按帖子 ID 续读主题楼层，返回清洗后的 Markdown content。Read up to 50 Shuiyuan posts by ID as cleaned Markdown content. Check missingPostIds for unavailable posts.',
      inputSchema: z.strictObject({ topicId: id, postIds: z.array(id).min(1).max(50) }),
      annotations: readOnly,
    },
    async ({ topicId, postIds }, extra) =>
      result(async () => {
        extra.signal.throwIfAborted();
        const posts = await api.posts(topicId, postIds, { signal: extra.signal });
        extra.signal.throwIfAborted();
        const found = new Set(posts.map((post) => post.id));
        const missingPostIds = postIds.filter((postId) => !found.has(postId));
        return {
          topicId,
          posts: posts.map(slimPost),
          ...(missingPostIds.length ? { missingPostIds } : {}),
          freshness,
        };
      }, extra.signal),
  );
  server.registerTool(
    'link_shuiyuan_topic',
    {
      description:
        '将水源帖子和附件保存到用户选择的本地文件夹。Export a topic to Markdown and assets in a user-selected directory. Existing files are preserved.',
      inputSchema: z.strictObject({ topicId: id }),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ topicId }, extra) =>
      result(async () => {
        const path = await exportTopic(context, api, topicId, { kind: 'folder' }, extra.signal);
        return { topicId, name: path ? basename(path) : null, cancelled: path === null };
      }, extra.signal),
  );
  return server;
}
