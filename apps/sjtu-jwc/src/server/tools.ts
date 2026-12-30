import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AppContext } from '@dela-agent/sdk';
import { load } from 'cheerio';
import { z } from 'zod';
import { noticeId, filterNotices } from '../contract';
import type { Jwc } from './jwc';

function response(data: Record<string, unknown>) {
  return {
    structuredContent: data,
    content: [{ type: 'text' as const, text: JSON.stringify(data) }],
  };
}
const offset = z.int().min(0).default(0);
const annotations = { readOnlyHint: true };

export function tools(context: AppContext, api: Jwc) {
  const server = new McpServer({ name: 'sjtu.jwc', version: context.app.version });
  server.registerTool(
    'list_jwc_notices',
    {
      description:
        '查询交大教务处面向学生的公开通知，按标题和摘要搜索。Search recent public SJTU academic affairs announcements for students.',
      inputSchema: z.strictObject({
        query: z.string().trim().max(200).default(''),
        offset,
        limit: z.int().min(1).max(50).default(20),
      }),
      annotations,
    },
    async ({ query, offset, limit }, extra) => {
      extra.signal.throwIfAborted();
      const matches = filterNotices(await api.list(false, extra.signal), query);
      extra.signal.throwIfAborted();
      const items = matches
        .slice(offset, offset + limit)
        .map(({ id, title, body, createdAt, url }) => ({
          id,
          title,
          summary: body,
          publishedAt: createdAt,
          url,
        }));
      return response({
        total: matches.length,
        items,
        nextOffset: offset + items.length < matches.length ? offset + items.length : null,
      });
    },
  );
  server.registerTool(
    'read_jwc_notice',
    {
      description:
        '阅读教务处通知正文、发布日期和附件清单。Read a public announcement by its noticeId. File downloads require direct user action in the app.',
      inputSchema: z.strictObject({
        noticeId,
        offset,
        limit: z.int().min(1).max(12000).default(6000),
      }),
      annotations,
    },
    async ({ noticeId, offset, limit }, extra) => {
      extra.signal.throwIfAborted();
      const { id, title, publishedAt, url, html, attachments } = await api.notice(
        noticeId,
        extra.signal,
      );
      extra.signal.throwIfAborted();
      const $ = load(html, null, false);
      $('br,p,div,li,h1,h2,h3,h4,tr').after('\n');
      $('td,th').after('\t');
      const text = $.root()
        .text()
        .replace(/\n\s*\n/g, '\n')
        .trim();
      const link = await context.workbench.createLink('main', { noticeId });
      extra.signal.throwIfAborted();
      return response({
        id,
        title,
        publishedAt,
        url,
        link,
        attachments: attachments.map((file) => file.name),
        text: text.slice(offset, offset + limit),
        nextOffset: offset + limit < text.length ? offset + limit : null,
      });
    },
  );
  return server;
}
