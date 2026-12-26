import { z } from 'zod';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { expect, it, vi } from 'vitest';
import { tools } from './tools';
import { inbox, testMail } from './fixture';
import { openEmailDraft } from './drafts';
import { downloadAttachment } from './api';

vi.mock('imapflow', () => ({
  ImapFlow: class {
    on() {}
    async connect() {}
    async getMailboxLock() {
      return { release() {} };
    }
    async download() {
      return { content: Readable.from([Buffer.from('mock PDF bytes')]) };
    }
    close() {}
  },
}));

async function connect() {
  const mail = testMail();
  const server = tools(mail);
  const client = new Client({ name: 'test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), server.connect(b)]);
  return { mail, server, client };
}

it('MCP 仅开放检索、只读、附件和草稿，未连接时不执行搜索', async () => {
  const { mail, client } = await connect();
  try {
    mail.db.prepare('DELETE FROM mail_accounts').run();
    expect((await client.listTools()).tools.map((tool) => tool.name).sort()).toEqual([
      'get_mail_attachment',
      'list_mail_folders',
      'prepare_email',
      'read_mail_message',
      'search_mail',
    ]);
    const result = await client.callTool({ name: 'search_mail', arguments: { query: 'exam' } });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('请先在 Delion 邮箱页面连接账号');
    expect((await client.callTool({ name: 'send', arguments: {} })).isError).toBe(true);
  } finally {
    await client.close();
  }
});

it('缓存检索标注范围，分段读信不返回 HTML、不标已读，草稿链接仅打开审阅页', async () => {
  const { mail, client } = await connect();
  try {
    inbox(mail);
    const search = await client.callTool({ name: 'search_mail', arguments: { query: '测验' } });
    expect(search.structuredContent).toMatchObject({
      items: [{ id: 1, subject: '考试' }],
      coverage: { uidWindowPerFolder: 300, completeMailbox: false, folders: [{ id: 1 }] },
    });
    const read = await client.callTool({
      name: 'read_mail_message',
      arguments: { messageId: 1, limit: 2 },
    });
    expect(read.structuredContent).toMatchObject({
      text: '下周',
      nextOffset: 2,
      attachments: [{ part: '2' }],
    });
    expect(JSON.stringify(read)).not.toContain('<p>');
    expect(mail.db.prepare('SELECT seen FROM mail_messages').get()?.seen).toBe(0);
    const draft = await client.callTool({
      name: 'prepare_email',
      arguments: {
        to: ['to@example.com'],
        subject: '主题',
        text: '正文',
        attachments: [{ messageId: 1, part: '2' }],
      },
    });
    expect(draft.structuredContent).toMatchObject({
      status: 'draft',
      sent: false,
      attachmentCount: 1,
      link: expect.stringContaining('draftId'),
    });
    const { draftId } = z.object({ draftId: z.uuid() }).parse(draft.structuredContent);
    expect(openEmailDraft(mail, draftId).files[0]?.name).toBe('exam.pdf');
    expect(mail.context.dialogs.confirm).not.toHaveBeenCalled();
  } finally {
    await client.close();
  }
});

it('附件通过宿主引用交给 Agent，界面另存使用私有临时文件并清理', async () => {
  const { mail, client } = await connect();
  try {
    inbox(mail);
    const directory = await mail.context.storage.directory();
    mail.context.resources.file = vi.fn(async ({ path, name }: { path: string; name?: string }) => {
      expect(await readFile(join(directory, path), 'utf8')).toBe('mock PDF bytes');
      return { type: 'app-file' as const, id: 'safe-id', name: name! };
    });
    const ref = await client.callTool({
      name: 'get_mail_attachment',
      arguments: { messageId: 1, part: '2' },
    });
    expect(ref.structuredContent).toEqual({
      name: 'exam.pdf',
      ref: { type: 'app-file', id: 'safe-id', name: 'exam.pdf' },
    });
    expect(JSON.stringify(ref)).not.toContain(directory);
    const invalid = await client.callTool({
      name: 'get_mail_attachment',
      arguments: { messageId: 1, part: '4' },
    });
    expect(invalid.isError).toBe(true);
    expect(mail.context.resources.file).toHaveBeenCalledOnce();
    const dest = join(directory, 'exam.pdf');
    mail.context.dialogs.saveFile = vi.fn(async (name: string) => join(directory, name));
    expect(await downloadAttachment(mail, 1, '2')).toEqual({ ok: true });
    expect(await readFile(dest, 'utf8')).toBe('mock PDF bytes');
    expect((await readdir(directory)).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  } finally {
    await client.close();
  }
});
