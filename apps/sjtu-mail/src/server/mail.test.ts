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

const imapHooks = vi.hoisted(() => ({
  onDownload: null as null | (() => Promise<Readable>),
  onLockRelease: null as null | (() => void),
}));

vi.mock('imapflow', () => ({
  ImapFlow: class {
    on() {}
    async connect() {}
    async getMailboxLock() {
      return {
        release() {
          imapHooks.onLockRelease?.();
        },
      };
    }
    async download() {
      if (imapHooks.onDownload) {
        return { content: await imapHooks.onDownload() };
      }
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

it('取消进行中的 read_mail_message 不会生成工作台链接', async () => {
  const { mail, client } = await connect();
  try {
    inbox(mail);
    let releaseLink!: (value: string) => void;
    let linkCalled!: () => void;
    const started = new Promise<void>((resolve) => {
      linkCalled = resolve;
    });
    mail.context.workbench.createLink = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          releaseLink = resolve;
          linkCalled();
        }),
    );
    const controller = new AbortController();
    const pending = client.callTool(
      { name: 'read_mail_message', arguments: { messageId: 1 } },
      undefined,
      { signal: controller.signal },
    );
    await started;
    controller.abort(new Error('client-cancelled'));
    await expect(pending).rejects.toThrow();
    releaseLink('dela://late');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mail.db.prepare('SELECT seen FROM mail_messages').get()?.seen).toBe(0);
  } finally {
    await client.close();
  }
});

it('get_mail_attachment 在 resources.file 期间取消会释放资源并删除临时附件', async () => {
  const { mail, client } = await connect();
  try {
    inbox(mail);
    const directory = await mail.context.storage.directory();
    const controller = new AbortController();
    const ref = { type: 'app-file' as const, id: 'att-ref', name: 'exam.pdf' };
    const release = vi.fn(async () => {});
    mail.context.resources.release = release;
    mail.context.resources.file = vi.fn(async () => {
      controller.abort(new Error('att-cancelled'));
      return ref;
    });
    await expect(
      client.callTool(
        { name: 'get_mail_attachment', arguments: { messageId: 1, part: '2' } },
        undefined,
        { signal: controller.signal },
      ),
    ).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith(ref);
    expect(
      (await readdir(join(directory, 'agent-attachments', 'identity'))).filter((n) => n !== '.'),
    ).toEqual([]);
  } finally {
    await client.close();
  }
});

it('prepare_email 在附件下载期间取消不会写入 mail_drafts 或 mail_files，也不发布 draftsChanged', async () => {
  const { mail, client } = await connect();
  try {
    inbox(mail);
    const publish = vi.spyOn(mail.context, 'publish');
    const controller = new AbortController();
    imapHooks.onDownload = async () => {
      controller.abort(new Error('prepare-cancelled'));
      return Readable.from([Buffer.from('mock PDF bytes')]);
    };
    await expect(
      client.callTool(
        {
          name: 'prepare_email',
          arguments: {
            to: ['to@example.com'],
            subject: '取消草稿',
            text: '正文',
            attachments: [{ messageId: 1, part: '2' }],
          },
        },
        undefined,
        { signal: controller.signal },
      ),
    ).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mail.db.prepare('SELECT COUNT(*) AS count FROM mail_drafts').get()?.count).toBe(0);
    expect(mail.db.prepare('SELECT COUNT(*) AS count FROM mail_files').get()?.count).toBe(0);
    expect(publish).not.toHaveBeenCalledWith('draftsChanged');
  } finally {
    imapHooks.onDownload = null;
    await client.close();
  }
});

it('prepare_email 在 addFile 插入后、withAttachment 返回前取消会完整回滚 mail_files 且不写草稿', async () => {
  const { prepareEmail } = await import('./drafts');
  const mail = testMail();
  inbox(mail);
  const publish = vi.spyOn(mail.context, 'publish');
  const controller = new AbortController();
  const reason = new Error('after-insert-cancel');
  let sawInsertedFile = false;
  imapHooks.onLockRelease = () => {
    const count = mail.db.prepare('SELECT COUNT(*) AS count FROM mail_files').get()?.count;
    if (count === 1) {
      sawInsertedFile = true;
      controller.abort(reason);
    }
  };
  try {
    await expect(
      prepareEmail(
        mail,
        {
          to: ['to@example.com'],
          subject: '回滚测试',
          text: '正文',
          attachments: [{ messageId: 1, part: '2' }],
        },
        controller.signal,
      ),
    ).rejects.toBe(reason);
    expect(sawInsertedFile).toBe(true);
    expect(mail.db.prepare('SELECT COUNT(*) AS count FROM mail_files').get()?.count).toBe(0);
    expect(mail.db.prepare('SELECT COUNT(*) AS count FROM mail_drafts').get()?.count).toBe(0);
    expect(publish).not.toHaveBeenCalledWith('draftsChanged');
  } finally {
    imapHooks.onLockRelease = null;
  }
});
