import { basename } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { AppContext } from '@dela-agent/sdk';
import type { ShuiyuanPost, ShuiyuanTopicSummary } from '../contract';
import { shuiyuanTopicUrl, type Shuiyuan } from './api';
import { exportTopic } from './export';

const id = z.int().positive();
const nextCursor = z.string().min(1).max(500).optional();
const readOnly = { readOnlyHint: true };
const freshness = { kind: 'realtime' };

function slimTopicSummary(topic: ShuiyuanTopicSummary) {
  return {
    url: shuiyuanTopicUrl(topic.id),
    id: topic.id,
    title: topic.title,
    excerpt: topic.excerpt,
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
  return {
    id: post.id,
    postNumber: post.postNumber,
    username: post.username,
    createdAt: post.createdAt,
    cooked: post.cooked,
    replyToPostNumber: post.replyToPostNumber,
    likeCount: post.likeCount,
    yours: post.yours,
  };
}

function errorCode(message: string) {
  if (message.includes('尚未绑定水源社区')) return 'NOT_CONFIGURED';
  if (message.includes('限流')) return 'RATE_LIMITED';
  if (/HTTP 40[13]/.test(message)) return 'AUTH_EXPIRED';
  if (message.includes('无法连接水源')) return 'NETWORK_ERROR';
  if (message.includes('不存在') || message.includes('404')) return 'NOT_FOUND';
  return 'UPSTREAM_ERROR';
}

async function result(work: () => Promise<Record<string, unknown>>, signal: AbortSignal) {
  signal.throwIfAborted();
  try {
    const data = await work();
    signal.throwIfAborted();
    return {
      content: [{ type: 'text' as const, text: JSON.stringify(data) }],
      structuredContent: data,
    };
  } catch (error) {
    if (signal.aborted) throw signal.reason ?? error;
    const message = error instanceof Error ? error.message : '水源请求失败';
    const code = errorCode(message);
    const detail =
      code === 'UPSTREAM_ERROR' ? '水源请求失败，请在水源社区页面检查登录状态或重试。' : message;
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
        const structure = await api.siteStructure(extra.signal);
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
    async ({ kind, categoryId, tag, nextCursor }, extra) => {
      extra.signal.throwIfAborted();
      if ((kind === 'category') !== (categoryId !== undefined))
        throw new Error('Use categoryId exactly when kind=category.');
      if ((kind === 'tag') !== (tag !== undefined))
        throw new Error('Use tag exactly when kind=tag.');
      return result(async () => {
        const feed =
          kind === 'category' ? { kind, categoryId } : kind === 'tag' ? { kind, tag } : { kind };
        const page = await api.topics(feed, nextCursor, extra.signal);
        extra.signal.throwIfAborted();
        return { items: page.topics.map(slimTopicSummary), nextCursor: page.moreUrl, freshness };
      }, extra.signal);
    },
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
        const page = await api.topics({ kind: 'search', query }, nextCursor, extra.signal);
        extra.signal.throwIfAborted();
        return { items: page.topics.map(slimTopicSummary), nextCursor: page.moreUrl, freshness };
      }, extra.signal),
  );
  server.registerTool(
    'read_shuiyuan_topic',
    {
      description:
        '阅读水源主题和指定楼层附近的回复。Read a Shuiyuan topic, then pass continuation.nextPostIds to read_shuiyuan_posts. Cite the topic link.',
      inputSchema: z.strictObject({ topicId: id, postNumber: id.optional() }),
      annotations: readOnly,
    },
    async ({ topicId, postNumber }, extra) =>
      result(async () => {
        extra.signal.throwIfAborted();
        const detail = await api.topic(topicId, postNumber, undefined, extra.signal);
        extra.signal.throwIfAborted();
        const link = await context.workbench.createLink('main', { topicId, postNumber });
        extra.signal.throwIfAborted();
        const loaded = new Set(detail.posts.map((post) => post.id));
        const remaining = detail.stream.filter((id) => !loaded.has(id));
        return {
          ...detail,
          url: shuiyuanTopicUrl(topicId) + (postNumber ? '/' + postNumber : ''),
          link,
          posts: detail.posts.map(slimPost),
          continuation: remaining.length
            ? { nextPostIds: remaining.slice(0, 50), remainingCount: remaining.length }
            : null,
          freshness,
        };
      }, extra.signal),
  );
  server.registerTool(
    'read_shuiyuan_posts',
    {
      description:
        '按帖子 ID 续读主题楼层。Read up to 50 Shuiyuan posts by ID. Check missingPostIds for unavailable posts.',
      inputSchema: z.strictObject({ topicId: id, postIds: z.array(id).min(1).max(50) }),
      annotations: readOnly,
    },
    async ({ topicId, postIds }, extra) =>
      result(async () => {
        extra.signal.throwIfAborted();
        const posts = await api.posts(topicId, postIds, undefined, extra.signal);
        extra.signal.throwIfAborted();
        const found = new Set(posts.map((post) => post.id));
        const missingPostIds = postIds.filter((id) => !found.has(id));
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
