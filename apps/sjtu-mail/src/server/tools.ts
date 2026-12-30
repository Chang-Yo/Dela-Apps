import { mkdir, rm } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  listMailFolders,
  mailAttachment,
  mailSearchSchema,
  readMailMessage,
  searchMail,
  withAttachment,
} from './api';
import { emailDraftSchema, prepareEmail } from './drafts';
import type { Mailbox } from './store';

const messageId = z.int().positive();
const offset = z.int().min(0).default(0);
const limit = z.int().min(1).max(20_000).default(6000);
const readOnly = { readOnlyHint: true };

function response(data: Record<string, unknown>) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data) }],
    structuredContent: data,
  };
}

function excerpt(text: string, offset: number, limit: number) {
  return {
    text: text.slice(offset, offset + limit),
    nextOffset: offset + limit < text.length ? offset + limit : null,
  };
}

export function tools(mail: Mailbox) {
  const { context } = mail;
  const server = new McpServer({ name: 'sjtu.mail', version: context.app.version });
  const requireAccount = () => {
    if (!mail.account) throw new Error('请先在 Delion 邮箱页面连接账号');
  };
  server.registerTool(
    'list_mail_folders',
    {
      description: '列出邮箱文件夹、未读数量和上次同步时间。List cached mail folders.',
      inputSchema: {},
      annotations: readOnly,
    },
    async (_args, extra) => {
      extra.signal.throwIfAborted();
      requireAccount();
      return response({ items: listMailFolders(mail) });
    },
  );
  server.registerTool(
    'search_mail',
    {
      description:
        '搜索已缓存的邮件主题、发件人、摘要与正文。Search cached email by keyword, sender, folder and UTC time range [startAt,endAt).',
      inputSchema: mailSearchSchema,
      annotations: readOnly,
    },
    async (input, extra) => {
      extra.signal.throwIfAborted();
      requireAccount();
      return response(searchMail(mail, input));
    },
  );
  server.registerTool(
    'read_mail_message',
    {
      description:
        '分段读取邮件纯文本、收发件人和附件目录，不标为已读。Read plain text without marking a message seen. Returns a local link.',
      inputSchema: { messageId, offset, limit },
      annotations: readOnly,
    },
    async ({ messageId, offset, limit }, extra) => {
      extra.signal.throwIfAborted();
      requireAccount();
      if (
        !mail.db
          .prepare('SELECT id FROM mail_messages WHERE id=? AND deleted_at IS NULL')
          .get(messageId)
      )
        throw new Error('邮件不存在');
      const msg = await readMailMessage(mail, messageId);
      extra.signal.throwIfAborted();
      const link = await context.workbench.createLink('main', { messageId });
      extra.signal.throwIfAborted();
      return response({
        messageId,
        subject: msg.subject,
        sender: msg.sender,
        to: msg.to,
        cc: msg.cc,
        date: msg.date,
        ...excerpt(msg.bodyText ?? '', offset, limit),
        attachments: msg.attachments,
        link,
      });
    },
  );

  server.registerTool(
    'get_mail_attachment',
    {
      description:
        '按邮件 ID 和 MIME 分段缓存附件，返回可传给 read_document 或 copy_file_to_project 的文件引用。Get a mail attachment reference.',
      inputSchema: { messageId, part: z.string().regex(/^\d+(?:\.\d+)*$/) },
      annotations: readOnly,
    },
    async ({ messageId, part }, extra) => {
      const signal = AbortSignal.any([context.signal, extra.signal]);
      signal.throwIfAborted();
      requireAccount();
      const account = mail.account;
      if (!account || mailAttachment(mail, messageId, part).row.deleted_at)
        throw new Error('附件不存在');
      const directory = await context.storage.directory();
      signal.throwIfAborted();
      const folder = `agent-attachments/${account.identity}/${randomUUID()}`;
      const destination = join(directory, folder);
      let ref: Awaited<ReturnType<typeof context.resources.file>> | undefined;
      try {
        const name = await withAttachment(
          mail,
          messageId,
          part,
          async (name, data) => {
            signal.throwIfAborted();
            await mkdir(destination, { recursive: true });
            await pipeline(
              data,
              createWriteStream(join(destination, name), { flags: 'wx', mode: 0o600 }),
              { signal },
            );
            return name;
          },
          signal,
        );
        signal.throwIfAborted();
        if (account.id !== mail.account?.id) throw new Error('邮箱已变更');
        ref = await context.resources.file({ path: `${folder}/${name}`, name });
        signal.throwIfAborted();
        if (account.id !== mail.account?.id) throw new Error('邮箱已变更');
        return response({ name, ref });
      } catch (error) {
        if (ref) await context.resources.release(ref).catch(() => {});
        await rm(destination, {
          recursive: true,
          force: true,
          maxRetries: 3,
          retryDelay: 50,
        }).catch(() => {});
        if (extra.signal.aborted) throw extra.signal.reason ?? error;
        if (context.signal.aborted) throw context.signal.reason ?? error;
        throw new Error('无法读取邮件附件，请检查网络、附件大小和 Agent 文件授权');
      }
    },
  );
  server.registerTool(
    'prepare_email',
    {
      description:
        '新建待本人审阅的本地邮件草稿，可引用现有邮件附件。Create a local plain-text draft for review. Never sends mail.',
      inputSchema: emailDraftSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (input, extra) => {
      const signal = AbortSignal.any([context.signal, extra.signal]);
      signal.throwIfAborted();
      const result = await prepareEmail(mail, input, signal);
      signal.throwIfAborted();
      const link = await context.workbench.createLink('main', { draftId: result.draftId });
      signal.throwIfAborted();
      return response({ ...result, link });
    },
  );
  return server;
}
