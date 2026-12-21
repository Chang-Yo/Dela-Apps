import { Readable } from 'node:stream';
import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ImapFlow, ListResponse, MessageStructureObject } from 'imapflow';
import {
  deleteMailMessage,
  listMailMessages,
  listMailTrash,
  markMailSeen,
  purgeMailMessage,
  restoreMailMessage,
  safeName,
} from './api';
import { downloadHtmlImages } from './parse';
import {
  applyTrashRetention,
  getMailTrashRetention,
  setMailTrashRetention,
  type Mailbox,
} from './store';
import { changeAccount, sync } from './sync';
import { backend } from './backend';
import { testMail, credential } from './fixture';

// ImapFlow 桩：行为由 imapHarness 驱动，只覆盖 runSync 走到的路径。
const imapHarness = vi.hoisted(() => {
  type StatusResult = {
    messages: number;
    unseen?: number;
    uidValidity?: string;
    uidNext?: number;
  };
  return {
    folders: [] as ListResponse[],
    options: [] as unknown[],
    status: (_path: string): StatusResult | false => ({
      messages: 0,
      unseen: 0,
      uidValidity: '1',
      uidNext: 1,
    }),
    fetchAllResult: [] as unknown[],
    deletions: [] as unknown[],
    lockedPaths: [] as string[],
    flagAdds: [] as Array<{ range: unknown; flags: string[] }>,
  };
});

vi.mock('imapflow', () => ({
  ImapFlow: class {
    constructor(options: unknown) {
      imapHarness.options.push(options);
    }
    on() {}
    async connect() {}
    close() {}
    async list() {
      return imapHarness.folders;
    }
    async status(path: string) {
      return imapHarness.status(path);
    }
    async getMailboxLock(path: string) {
      imapHarness.lockedPaths.push(path);
      return { release: () => {} };
    }
    async messageDelete(range: unknown) {
      imapHarness.deletions.push(range);
      return true;
    }
    async messageFlagsAdd(range: unknown, flags: string[]) {
      imapHarness.flagAdds.push({ range, flags });
      return true;
    }
    async fetchAll() {
      return imapHarness.fetchAllResult;
    }
  },
}));

it('keeps attachment names valid for host export without losing the extension', () => {
  expect(safeName('folder/CON.pdf')).toBe('_CON.pdf');
  expect(safeName('C:\\folder\\lpt3.notes.txt')).toBe('_lpt3.notes.txt');
  expect(safeName('报告?.pdf. ')).toBe('报告_.pdf');
  expect(safeName('...')).toBe('附件');
  const long = safeName('a'.repeat(180) + '.pdf');
  expect(long).toMatch(/^a+\.pdf$/);
  expect(long.length).toBeLessThanOrEqual(180);
  const unicode = safeName('📚'.repeat(100) + '.docx');
  expect(unicode).toMatch(/^📚+\.docx$/u);
  expect(Buffer.byteLength(unicode)).toBeLessThanOrEqual(255);
});

describe('mail MIME rendering', () => {
  it('resolves encoded CID references once, without downloading unrelated attachments', async () => {
    const download = vi.fn(async () => ({ content: Readable.from([Buffer.from('image')]) }));
    const client = { download } as unknown as ImapFlow;
    const structure: MessageStructureObject = {
      type: 'multipart/related',
      childNodes: [
        { type: 'image/png', id: '<logo@example>', part: '2', size: 5 },
        { type: 'image/png', id: '<other>', part: '3', size: 5 },
        { type: 'image/png', id: '<attachment>', part: '4', size: 5, disposition: 'attachment' },
      ],
    };
    const output = await downloadHtmlImages(
      client,
      1,
      structure,
      '<img src="cid:logo%40example"><div style="background:url(cid:logo@example)"></div>',
    );
    expect(output.match(/data:image\/png;base64,aW1hZ2U=/g)).toHaveLength(2);
    expect(download).toHaveBeenCalledTimes(1);
  });

  it('keeps text readable when inline images fail or exceed the size limit', async () => {
    const download = vi.fn(async () => {
      throw new Error('offline');
    });
    const client = { download } as unknown as ImapFlow;
    const structure: MessageStructureObject = {
      type: 'multipart/related',
      childNodes: [
        { type: 'image/png', id: '<large>', part: '2', size: 3_000_000 },
        { type: 'image/png', id: '<missing>', part: '3', size: 5 },
      ],
    };
    const html = '<p>正文</p><img src="cid:large"><img src="cid:missing">';
    expect(await downloadHtmlImages(client, 1, structure, html)).toBe(html);
    expect(download).toHaveBeenCalledTimes(1);
  });
});

function insertFolder(
  db: DatabaseSync,
  path: string,
  specialUse: string | null,
  unread: number | null = null,
): number {
  return Number(
    db
      .prepare(
        'INSERT INTO mail_folders (account_id, path, name, special_use, unread) VALUES (1, ?, ?, ?, ?)',
      )
      .run(path, path, specialUse, unread).lastInsertRowid,
  );
}

function insertMessage(
  db: DatabaseSync,
  folderId: number,
  uid: number,
  seen = 1,
  deletedAt: string | null = null,
): number {
  return Number(
    db
      .prepare(
        `INSERT INTO mail_messages (folder_id, uid, subject, sender_address, date, seen, deleted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        folderId,
        uid,
        `Subject ${uid}`,
        'sender@example.com',
        '2026-09-12T00:00:00Z',
        seen,
        deletedAt,
      ).lastInsertRowid,
  );
}

const asFolder = (path: string, specialUse: string | null) =>
  ({ path, name: path, specialUse, flags: new Set<string>() }) as unknown as ListResponse;

const folderPaths = (db: DatabaseSync) =>
  (db.prepare('SELECT path FROM mail_folders ORDER BY path').all() as { path: string }[]).map(
    (row) => row.path,
  );

const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

describe('mail local trash and folder sync', () => {
  let db: DatabaseSync;
  let mail: Mailbox;
  beforeEach(() => {
    mail = testMail();
    db = mail.db;
    imapHarness.folders = [];
    imapHarness.fetchAllResult = [];
    imapHarness.deletions = [];
    imapHarness.lockedPaths = [];
    imapHarness.flagAdds = [];
    imapHarness.status = () => ({ messages: 0, unseen: 0, uidValidity: '1', uidNext: 1 });
  });

  it('reports credential failure as sync state without throwing or losing cached mail', async () => {
    const folderId = insertFolder(db, 'INBOX', '\\Inbox');
    insertMessage(db, folderId, 10);
    vi.mocked(mail.context.secrets.get).mockRejectedValueOnce(new Error('sensitive-value'));
    await sync(mail);
    expect(mail.status.phase).toBe('error');
    expect(mail.status.error).not.toContain('sensitive-value');
    expect(listMailMessages(mail, folderId)).toHaveLength(1);
  });

  it('preserves server drafts when retrying a failed sync', async () => {
    imapHarness.folders = [asFolder('草稿箱', '\\Drafts'), asFolder('INBOX', '\\Inbox')];
    imapHarness.status = () => false;

    await sync(mail);
    expect(mail.status.phase).toBe('error');

    imapHarness.status = (path) => ({ messages: path === '草稿箱' ? 4 : 0 });
    await sync(mail);
    expect(mail.status.phase).toBe('idle');
    expect(imapHarness.deletions).toEqual([]);
    expect(folderPaths(db)).toEqual(['INBOX']);
  });

  it('keeps cached mail and reports a failed folder status instead of syncing an empty folder', async () => {
    const id = insertFolder(db, 'INBOX', '\\Inbox');
    insertMessage(db, id, 10);
    imapHarness.folders = [asFolder('INBOX', '\\Inbox')];
    imapHarness.status = () => false;

    await sync(mail);

    expect(mail.status.phase).toBe('error');
    expect(listMailMessages(mail, id)).toHaveLength(1);
    expect(db.prepare('SELECT synced_at FROM mail_folders WHERE id = ?').get(id)).toEqual({
      synced_at: null,
    });
  });

  it('skips server drafts and trash on every sync and removes only stale local cache rows', async () => {
    imapHarness.folders = [
      asFolder('INBOX', '\\Inbox'),
      asFolder('Drafts', '\\Drafts'),
      asFolder('Trash', '\\Trash'),
    ];
    imapHarness.status = (path) =>
      path === 'Drafts'
        ? { messages: 4 }
        : { messages: 0, unseen: 0, uidValidity: '1', uidNext: 1 };
    // 已缓存文件夹被服务器标记为草稿箱后，也应清理本地记录。
    const draftsFolderId = insertFolder(db, 'Drafts', '\\Drafts');
    insertMessage(db, draftsFolderId, 10);

    await sync(mail);
    expect(mail.status.phase).toBe('idle');

    expect(imapHarness.deletions).toEqual([]);
    expect(imapHarness.lockedPaths).not.toContain('Drafts');
    expect(folderPaths(db)).toEqual(['INBOX']);
    expect(
      db.prepare('SELECT COUNT(*) AS c FROM mail_messages WHERE folder_id = ?').get(draftsFolderId),
    ).toEqual({ c: 0 });

    await sync(mail);
    expect(mail.status.phase).toBe('idle');
    expect(imapHarness.deletions).toEqual([]);
  });

  it('keeps deleted_at on re-synced messages and counts unread from the local table', async () => {
    imapHarness.folders = [asFolder('INBOX', '\\Inbox')];
    imapHarness.status = () => ({ messages: 2, unseen: 99, uidValidity: '1', uidNext: 3 });
    imapHarness.fetchAllResult = [
      {
        uid: 1,
        flags: new Set<string>(),
        envelope: {
          messageId: '<1@example.com>',
          subject: 'Subject 1',
          from: [{ name: '发件人', address: 'sender@example.com' }],
          to: [],
          cc: [],
        },
        internalDate: new Date('2026-09-12T00:00:00Z'),
        size: 100,
      },
      {
        uid: 2,
        flags: new Set<string>(),
        envelope: {
          messageId: '<2@example.com>',
          subject: 'Subject 2',
          from: [{ name: '发件人', address: 'sender@example.com' }],
          to: [],
          cc: [],
        },
        internalDate: new Date('2026-09-12T01:00:00Z'),
        size: 100,
      },
    ];
    const folderId = insertFolder(db, 'INBOX', '\\Inbox', 7);
    insertMessage(db, folderId, 1, 1, daysAgo(1));

    await sync(mail);

    const deletedRow = db
      .prepare('SELECT deleted_at, seen FROM mail_messages WHERE folder_id = ? AND uid = 1')
      .get(folderId) as { deleted_at: string; seen: number };
    expect(deletedRow.deleted_at).not.toBeNull();
    // 服务器报 99 未读；本地统计 = 未删除且未读的 uid2 一封。
    expect(db.prepare('SELECT unread FROM mail_folders WHERE id = ?').get(folderId)).toEqual({
      unread: 1,
    });
    expect(listMailMessages(mail, folderId, 100).map((item) => item.uid)).toEqual([2]);
  });

  it('delete/restore/purge lifecycle updates unread counts and the message list', () => {
    const folderId = insertFolder(db, 'INBOX', '\\Inbox', 2);
    const unreadId = insertMessage(db, folderId, 1, 0);
    const readId = insertMessage(db, folderId, 2, 1);

    expect(deleteMailMessage(mail, unreadId)).toEqual({ ok: true });
    expect(db.prepare('SELECT unread FROM mail_folders WHERE id = ?').get(folderId)).toEqual({
      unread: 1,
    });
    // 重复删除视为不存在，不重复扣减未读数。
    expect(deleteMailMessage(mail, unreadId)).toEqual({ ok: false, error: '邮件不存在' });
    expect(deleteMailMessage(mail, readId)).toEqual({ ok: true });
    expect(listMailMessages(mail, folderId, 100)).toEqual([]);

    db.prepare('UPDATE mail_messages SET deleted_at = ? WHERE id = ?').run(daysAgo(2), readId);
    const trash = listMailTrash(mail);
    expect(trash.map((item) => item.uid)).toEqual([1, 2]);
    expect(trash.map((item) => item.folderName)).toEqual(['INBOX', 'INBOX']);
    expect(trash[0]!.deletedAt >= trash[1]!.deletedAt).toBe(true);

    expect(restoreMailMessage(mail, unreadId)).toEqual({ ok: true });
    expect(db.prepare('SELECT unread FROM mail_folders WHERE id = ?').get(folderId)).toEqual({
      unread: 2,
    });
    expect(restoreMailMessage(mail, unreadId)).toEqual({ ok: true });
    expect(db.prepare('SELECT unread FROM mail_folders WHERE id = ?').get(folderId)).toEqual({
      unread: 2,
    });
    expect(listMailMessages(mail, folderId, 100).map((item) => item.uid)).toEqual([1]);

    expect(purgeMailMessage(mail, readId)).toEqual({ ok: true });
    expect(purgeMailMessage(mail, readId).ok).toBe(false);
    expect(deleteMailMessage(mail, unreadId)).toEqual({ ok: true });
    expect(purgeMailMessage(mail, null)).toEqual({ ok: true });
    expect(db.prepare('SELECT COUNT(*) AS c FROM mail_messages').get()).toEqual({ c: 0 });
  });

  it('markMailSeen flags the server once and returns early for already-seen mail', async () => {
    const folderId = insertFolder(db, 'INBOX', '\\Inbox', 1);
    const unreadId = insertMessage(db, folderId, 5, 0);
    const readId = insertMessage(db, folderId, 6, 1);

    expect(await markMailSeen(mail, unreadId)).toEqual({ ok: true });
    expect(imapHarness.flagAdds).toEqual([{ range: { uid: '5' }, flags: ['\\Seen'] }]);
    expect(db.prepare('SELECT seen FROM mail_messages WHERE id = ?').get(unreadId)).toEqual({
      seen: 1,
    });
    expect(db.prepare('SELECT unread FROM mail_folders WHERE id = ?').get(folderId)).toEqual({
      unread: 0,
    });

    // 已读邮件（通知跳转与阅读器都会触发标记）直接返回，不再建立 IMAP 连接。
    imapHarness.flagAdds = [];
    expect(await markMailSeen(mail, readId)).toEqual({ ok: true });
    expect(await markMailSeen(mail, unreadId)).toEqual({ ok: true });
    expect(imapHarness.flagAdds).toHaveLength(0);
  });

  it('markAllMailSeen flags only inbox unread rows and notifies cache listeners', async () => {
    const inboxId = insertFolder(db, 'INBOX', '\\Inbox', 2);
    const archiveId = insertFolder(db, 'Archive', '\\Archive', 1);
    const unreadInbox = insertMessage(db, inboxId, 1, 0);
    insertMessage(db, inboxId, 2, 1);
    const deletedInbox = insertMessage(db, inboxId, 3, 0, daysAgo(1));
    const unreadArchive = insertMessage(db, archiveId, 1, 0);
    const host = backend(mail);
    await host.provide!('notifications.read', { id: null });
    expect(imapHarness.flagAdds).toEqual([{ range: { uid: '1' }, flags: ['\\Seen'] }]);
    expect(imapHarness.lockedPaths).toEqual(['INBOX']);
    expect(db.prepare('SELECT seen FROM mail_messages WHERE id = ?').get(unreadInbox)).toEqual({
      seen: 1,
    });
    expect(db.prepare('SELECT seen FROM mail_messages WHERE id = ?').get(deletedInbox)).toEqual({
      seen: 0,
    });
    expect(db.prepare('SELECT seen FROM mail_messages WHERE id = ?').get(unreadArchive)).toEqual({
      seen: 0,
    });
    expect(db.prepare('SELECT unread FROM mail_folders WHERE id = ?').get(inboxId)).toEqual({
      unread: 0,
    });
    expect(db.prepare('SELECT unread FROM mail_folders WHERE id = ?').get(archiveId)).toEqual({
      unread: 1,
    });
    expect(mail.context.publish).toHaveBeenCalledWith('cacheChanged');

    imapHarness.flagAdds = [];
    await host.provide!('notifications.read', { id: null });
    expect(imapHarness.flagAdds).toHaveLength(0);
  });

  it('trash retention defaults to 30, validates values, and expires old entries', () => {
    expect(getMailTrashRetention(db)).toBe(30);
    expect(setMailTrashRetention(db, 90)).toBe(90);
    expect(db.prepare('SELECT value FROM mail_settings').get()?.value).toBe('90');
    expect(() => setMailTrashRetention(db, 5)).toThrow();

    const folderId = insertFolder(db, 'INBOX', '\\Inbox');
    insertMessage(db, folderId, 1, 1, daysAgo(8));
    insertMessage(db, folderId, 2, 1, daysAgo(1));
    setMailTrashRetention(db, 7);
    applyTrashRetention(db);
    expect(db.prepare('SELECT uid FROM mail_messages ORDER BY uid').all()).toEqual([{ uid: 2 }]);

    insertMessage(db, folderId, 3, 1, daysAgo(400));
    setMailTrashRetention(db, 0);
    applyTrashRetention(db);
    expect(db.prepare('SELECT COUNT(*) AS c FROM mail_messages').get()).toEqual({ c: 2 });
  });
});

describe('mail server settings', () => {
  it('更新密码沿用原账号与服务器，保留已同步邮件', async () => {
    const mail = testMail();
    const folder = insertFolder(mail.db, 'INBOX', '\\Inbox');
    insertMessage(mail.db, folder, 1);
    await expect(changeAccount(mail, 'updatePassword', 'updated')).resolves.toEqual({ ok: true });
    expect(imapHarness.options.at(-1)).toMatchObject({
      host: 'imap.example.com',
      auth: { user: credential.address, pass: 'updated' },
    });
    await expect(mail.credentials()).resolves.toEqual({ ...credential, password: 'updated' });
    expect(listMailMessages(mail, folder, 10)).toHaveLength(1);
  });
  it('移除密码失败时保留账号和缓存，允许重试退出', async () => {
    const mail = testMail();
    const folder = insertFolder(mail.db, 'INBOX', '\\Inbox');
    insertMessage(mail.db, folder, 1);
    vi.mocked(mail.context.secrets.delete).mockRejectedValueOnce(new Error('failed'));
    expect((await changeAccount(mail, 'disconnect', undefined)).ok).toBe(false);
    expect(listMailMessages(mail, folder, 10)).toHaveLength(1);
    expect((await changeAccount(mail, 'disconnect', undefined)).ok).toBe(true);
    expect(mail.account).toBeUndefined();
    expect(folderPaths(mail.db)).toEqual([]);
  });
  it('首次连接只把密码和服务器写入宿主的密钥存储', async () => {
    const mail = testMail();
    mail.db.prepare('DELETE FROM mail_accounts').run();
    expect(await changeAccount(mail, 'configure', credential)).toEqual({ ok: true });
    expect(imapHarness.options.at(-1)).toMatchObject({
      host: credential.server.imapHost,
      port: 993,
      secure: true,
      auth: { user: credential.address, pass: credential.password },
    });
    expect(mail.context.secrets.store).toHaveBeenCalledWith('account', JSON.stringify(credential));
    expect(JSON.stringify(mail.account)).not.toContain('mock-password');
    expect(JSON.stringify(mail.account)).not.toContain('smtp.example.com');
    expect(mail.context.invalidate).toHaveBeenCalledTimes(1);
  });
});
