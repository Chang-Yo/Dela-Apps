import { saveFile } from '../../../../shared/save-file';
import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { ImapFlow } from 'imapflow';
import { z } from 'zod';
import type { MailMessageDetail, MailMessageSummary, MailResult, MailTrashItem } from '../contract';
import {
  downloadMessageBody,
  makeSnippet,
  parseAddresses,
  parseAttachments,
  pickTextPart,
} from './parse';
import {
  connectImap,
  friendlyError,
  type Mailbox,
  purgeDeleted,
  inTransaction,
  SPECIAL_USE_LABELS,
  specialUseRank,
  toSummary,
  type FolderRow,
  type MessageRow,
} from './store';
import { SYNC_WINDOW } from './sync';
import { MAX_FILE_BYTES } from '../contract';

function assertCurrent(
  mail: Mailbox,
  folder: { id: number; uid_validity: string | null },
  client: ImapFlow,
) {
  if (!mail.db.prepare('SELECT 1 FROM mail_folders WHERE id=?').get(folder.id))
    throw new Error('文件夹已过期，请重新同步');
  if (
    folder.uid_validity &&
    client.mailbox &&
    String(client.mailbox.uidValidity) !== folder.uid_validity
  )
    throw new Error('服务器文件夹已重建，请重新同步');
}

function getMessageRow(
  db: Mailbox['db'],
  id: number,
): (MessageRow & { folder_path: string; uid_validity: string | null }) | undefined {
  return db
    .prepare(
      `SELECT m.*, f.path AS folder_path, f.uid_validity FROM mail_messages m
       JOIN mail_folders f ON f.id = m.folder_id WHERE m.id = ?`,
    )
    .get(id) as (MessageRow & { folder_path: string; uid_validity: string | null }) | undefined;
}

async function fetchMissingBody(
  mail: Mailbox,
  row: MessageRow & { folder_path: string; uid_validity: string | null },
): Promise<void> {
  const client = connectImap(await mail.credentials());
  try {
    await client.connect();
    const lock = await client.getMailboxLock(row.folder_path);
    try {
      assertCurrent(mail, { id: row.folder_id, uid_validity: row.uid_validity }, client);
      const message = await client.fetchOne(
        String(row.uid),
        { uid: true, bodyStructure: true },
        { uid: true },
      );
      const textPart = message ? pickTextPart(message.bodyStructure) : null;
      if (!message || !textPart) throw new Error('邮件没有可显示的正文');
      const body = await downloadMessageBody(client, row.uid, textPart, message.bodyStructure);
      assertCurrent(mail, { id: row.folder_id, uid_validity: row.uid_validity }, client);
      mail.db
        .prepare(
          `UPDATE mail_messages
           SET body_text = ?, body_html = ?, snippet = COALESCE(?, snippet)
           WHERE id = ?`,
        )
        .run(body.text, body.html, makeSnippet(body.text), row.id);
      row.body_html = body.html;
      row.body_text = body.text;
    } finally {
      lock.release();
    }
  } finally {
    client.close();
  }
}

export const mailSearchSchema = z
  .object({
    query: z.string().max(500).default(''),
    from: z.string().max(320).optional(),
    folderId: z.number().int().positive().optional(),
    startAt: z.string().datetime().optional(),
    endAt: z.string().datetime().optional(),
    offset: z.number().int().min(0).default(0),
    limit: z.number().int().min(1).max(100).default(30),
  })
  .strict();

export function searchMail(mail: Mailbox, input: unknown) {
  const args = mailSearchSchema.parse(input);
  const conditions = [
    'deleted_at IS NULL',
    "(instr(lower(coalesce(subject, '')), lower(?)) > 0 OR instr(lower(coalesce(snippet, '')), lower(?)) > 0 OR instr(lower(coalesce(body_text, '')),lower(?)) > 0 OR instr(lower(coalesce(sender_name,'')||' '||coalesce(sender_address,'')),lower(?)) > 0)",
  ];
  const values: (string | number)[] = [args.query, args.query, args.query, args.query];
  if (args.from !== undefined) {
    conditions.push(
      "instr(lower(coalesce(sender_address, '') || ' ' || coalesce(sender_name, '')), lower(?)) > 0",
    );
    values.push(args.from);
  }
  if (args.folderId !== undefined) {
    conditions.push('folder_id = ?');
    values.push(args.folderId);
  }
  if (args.startAt !== undefined) {
    conditions.push('julianday(date) >= julianday(?)');
    values.push(args.startAt);
  }
  if (args.endAt !== undefined) {
    conditions.push('julianday(date) < julianday(?)');
    values.push(args.endAt);
  }
  const db = mail.db;
  const rows = db
    .prepare(
      `SELECT id, subject, sender_name AS senderName, sender_address AS senderAddress,
    date, snippet, folder_id AS folderId FROM mail_messages WHERE ${conditions.join(' AND ')}
    ORDER BY (date IS NULL), date DESC, id DESC LIMIT ? OFFSET ?`,
    )
    .all(...values, args.limit + 1, args.offset) as {
    id: number;
    subject: string | null;
    senderName: string | null;
    senderAddress: string | null;
    date: string | null;
    snippet: string | null;
    folderId: number;
  }[];
  const folders = db
    .prepare(
      `SELECT id, name, synced_at AS syncedAt FROM mail_folders
    ${args.folderId === undefined ? '' : 'WHERE id = ?'}`,
    )
    .all(...(args.folderId === undefined ? [] : [args.folderId]));
  return {
    items: rows.slice(0, args.limit),
    nextOffset: rows.length > args.limit ? args.offset + args.limit : null,
    coverage: {
      scope: 'cached_subjects_senders_and_bodies',
      uidWindowPerFolder: SYNC_WINDOW,
      completeMailbox: false,
      folders,
    },
  };
}

export function listMailMessages(
  mail: Mailbox,
  folderId: unknown,
  limit: unknown = 100,
): MailMessageSummary[] {
  const parsedFolderId = z.number().int().positive().safeParse(folderId);
  const parsedLimit = z
    .number()
    .int()
    .positive()
    .max(500)
    .safeParse(limit ?? 100);
  if (!parsedFolderId.success || !parsedLimit.success) throw new Error('参数无效');
  const rows = mail.db
    .prepare(
      `SELECT * FROM mail_messages WHERE folder_id = ? AND deleted_at IS NULL
       ORDER BY (date IS NULL), date DESC, uid DESC LIMIT ?`,
    )
    .all(parsedFolderId.data, parsedLimit.data) as MessageRow[];
  return rows.map(toSummary);
}

export async function readMailMessage(
  mail: Mailbox,
  messageId: unknown,
): Promise<MailMessageDetail> {
  const parsed = z.number().int().positive().safeParse(messageId);
  if (!parsed.success) throw new Error('参数无效');
  const db = mail.db;
  const row = getMessageRow(db, parsed.data);
  if (!row) throw new Error('邮件不存在');
  if (row.body_text === null && row.body_html === null) await fetchMissingBody(mail, row);
  return {
    ...toSummary(row),
    folderId: row.folder_id,
    to: parseAddresses(row.to_addresses),
    cc: parseAddresses(row.cc_addresses),
    bodyText: row.body_text,
    bodyHtml: row.body_html,
    attachments: parseAttachments(row.attachments),
  };
}

export function mailAttachment(mail: Mailbox, messageId: unknown, part: unknown) {
  const parsedMessageId = z.number().int().positive().safeParse(messageId);
  const parsedPart = z
    .string()
    .regex(/^\d+(?:\.\d+)*$/)
    .safeParse(part);
  if (!parsedMessageId.success || !parsedPart.success) throw new Error('参数无效');
  const row = getMessageRow(mail.db, parsedMessageId.data);
  const attachment = row
    ? parseAttachments(row.attachments).find((item) => item.part === parsedPart.data)
    : null;
  if (!row || !attachment) throw new Error('附件不存在，请先同步邮件');
  return { row, attachment, part: parsedPart.data };
}

export function safeName(raw: string) {
  const clean =
    (raw.split(/[\\/]/).pop() ?? '')
      .replace(/[\p{Cc}<>:"|?*\u202A-\u202E\u2066-\u2069]/gu, '_')
      .replace(/^[.\s]+|[.\s]+$/g, '') || '附件';
  const suffix = extname(clean);
  const ext = suffix.length <= 16 ? suffix : '';
  // 宿主限 180 个 UTF-16 单元。保留扩展名并给设备名转义留一位，按码点截断。
  let stem = '';
  for (const ch of basename(clean, ext)) {
    const next = stem + ch + ext;
    if (next.length > 179 || Buffer.byteLength(next) > 254) break;
    stem += ch;
  }
  const name = (stem.replace(/[.\s]+$/g, '') || '附件') + ext;
  return /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(name) ? '_' + name : name;
}

/** 只根据本地已同步的 MIME 分段读取。调用方无法指定本机路径或远程 URL。 */
export async function withAttachment<T>(
  mail: Mailbox,
  messageId: unknown,
  part: unknown,
  receive: (name: string, data: AsyncIterable<Buffer>) => Promise<T>,
  requestSignal?: AbortSignal,
): Promise<T> {
  const signal = requestSignal
    ? AbortSignal.any([mail.context.signal, requestSignal])
    : mail.context.signal;
  signal.throwIfAborted();
  const { row, attachment, part: attachmentPart } = mailAttachment(mail, messageId, part);
  const credentials = await mail.credentials();
  signal.throwIfAborted();
  const client = connectImap(credentials);
  const onAbort = () => {
    try {
      client.close();
    } catch {
      // ignore close errors during cancellation
    }
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    await client.connect();
    signal.throwIfAborted();
    const lock = await client.getMailboxLock(row.folder_path);
    try {
      signal.throwIfAborted();
      const check = () =>
        assertCurrent(mail, { id: row.folder_id, uid_validity: row.uid_validity }, client);
      check();
      const { content } = await client.download(row.uid, attachmentPart, {
        uid: true,
        maxBytes: MAX_FILE_BYTES + 1,
      });
      signal.throwIfAborted();
      if (!content) throw new Error('附件无法下载');
      const stream = content;
      async function* verified() {
        let length = 0;
        signal.throwIfAborted();
        for await (const chunk of stream) {
          signal.throwIfAborted();
          const data = Buffer.from(chunk);
          length += data.length;
          if (length > MAX_FILE_BYTES) throw new Error('附件超过 70 MB');
          yield data;
        }
        signal.throwIfAborted();
        check();
      }
      const result = await receive(safeName(attachment.filename), verified());
      signal.throwIfAborted();
      return result;
    } finally {
      lock.release();
    }
  } catch (error) {
    if (signal.aborted) throw signal.reason ?? error;
    throw error;
  } finally {
    signal.removeEventListener('abort', onAbort);
    client.close();
  }
}

export async function downloadAttachment(
  mail: Mailbox,
  messageId: unknown,
  part: unknown,
): Promise<MailResult> {
  const name = `attachment-${randomUUID()}.tmp`;
  const file = join(await mail.context.storage.directory(), name);
  try {
    const filename = await withAttachment(mail, messageId, part, async (filename, data) => {
      await pipeline(data, createWriteStream(file, { flags: 'wx', mode: 0o600 }));
      return filename;
    });
    await saveFile(mail.context, filename, { path: name });
    return { ok: true };
  } catch {
    return { ok: false, error: '无法保存此附件，请检查权限和网络，并确认附件未超过 70 MB' };
  } finally {
    await rm(file, { force: true });
  }
}

export function listMailFolders(mail: Mailbox) {
  const account = mail.account;
  if (!account) return [];
  const rows = mail.db
    .prepare(
      `SELECT id, path, name, special_use, uid_validity, total, unread, synced_at
       FROM mail_folders WHERE account_id = ?`,
    )
    .all(account.id) as Array<
    FolderRow & { total: number | null; unread: number | null; synced_at: string | null }
  >;
  return rows
    .map((row) => ({
      id: row.id,
      path: row.path,
      name: row.special_use ? (SPECIAL_USE_LABELS[row.special_use] ?? row.name) : row.name,
      specialUse: row.special_use,
      total: row.total,
      unread: row.unread,
      lastSyncedAt: row.synced_at,
    }))
    .sort((a, b) => {
      const rankA = specialUseRank(a.specialUse);
      const rankB = specialUseRank(b.specialUse);
      if (rankA !== rankB) return rankA - rankB;
      return a.path.localeCompare(b.path);
    });
}

export async function markMailSeen(mail: Mailbox, messageId: number): Promise<MailResult> {
  const { db } = mail;
  const row = getMessageRow(db, messageId);
  if (!row || row.deleted_at) return { ok: false, error: '邮件不存在' };
  if (row.seen) return { ok: true };
  const client = connectImap(await mail.credentials());
  const folder = { id: row.folder_id, uid_validity: row.uid_validity };
  try {
    await client.connect();
    const lock = await client.getMailboxLock(row.folder_path);
    try {
      assertCurrent(mail, folder, client);
      const ok = await client.messageFlagsAdd({ uid: String(row.uid) }, ['\\Seen'], { uid: true });
      if (!ok) throw new Error('写入已读标志失败');
      assertCurrent(mail, folder, client);
      inTransaction(db, () => {
        db.prepare('UPDATE mail_messages SET seen=1 WHERE id=? AND folder_id=? AND uid=?').run(
          messageId,
          folder.id,
          row.uid,
        );
        db.prepare(
          'UPDATE mail_folders SET unread=(SELECT COUNT(*) FROM mail_messages WHERE folder_id=? AND seen=0 AND deleted_at IS NULL) WHERE id=?',
        ).run(folder.id, folder.id);
      });
    } finally {
      lock.release();
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: friendlyError(error) };
  } finally {
    client.close();
  }
}

/** 本地删除：只把缓存行标记进回收站，绝不改动服务器。 */
export function deleteMailMessage(mail: Mailbox, messageId: unknown): MailResult {
  const parsed = z.number().int().positive().safeParse(messageId);
  if (!parsed.success) return { ok: false, error: '参数无效' };
  const db = mail.db;
  const row = db
    .prepare('SELECT id, folder_id, seen, deleted_at FROM mail_messages WHERE id = ?')
    .get(parsed.data) as
    | { id: number; folder_id: number; seen: number; deleted_at: string | null }
    | undefined;
  if (!row || row.deleted_at !== null) return { ok: false, error: '邮件不存在' };
  inTransaction(db, () => {
    db.prepare('UPDATE mail_messages SET deleted_at = ? WHERE id = ?').run(
      new Date().toISOString(),
      row.id,
    );
    if (row.seen === 0) {
      db.prepare(
        `UPDATE mail_folders
         SET unread = CASE WHEN unread IS NULL THEN NULL ELSE MAX(unread - 1, 0) END
         WHERE id = ?`,
      ).run(row.folder_id);
    }
  });
  // 删除会让对应邮件通知从列表消失（派生查询按未删除过滤）。
  return { ok: true };
}

export function restoreMailMessage(mail: Mailbox, messageId: unknown): MailResult {
  const parsed = z.number().int().positive().safeParse(messageId);
  if (!parsed.success) return { ok: false, error: '参数无效' };
  const db = mail.db;
  const row = db
    .prepare('SELECT id, folder_id, seen, deleted_at FROM mail_messages WHERE id = ?')
    .get(parsed.data) as
    | { id: number; folder_id: number; seen: number; deleted_at: string | null }
    | undefined;
  if (!row) return { ok: false, error: '邮件不存在' };
  const folder = db.prepare('SELECT id FROM mail_folders WHERE id = ?').get(row.folder_id);
  if (!folder) return { ok: false, error: '原文件夹已不存在，无法恢复' };
  if (row.deleted_at === null) return { ok: true };
  inTransaction(db, () => {
    db.prepare('UPDATE mail_messages SET deleted_at = NULL WHERE id = ?').run(row.id);
    if (row.seen === 0) {
      db.prepare(
        `UPDATE mail_folders
         SET unread = CASE WHEN unread IS NULL THEN NULL ELSE unread + 1 END
         WHERE id = ?`,
      ).run(row.folder_id);
    }
  });
  return { ok: true };
}

export function purgeMailMessage(mail: Mailbox, id: number | null): MailResult {
  const changes = purgeDeleted(mail.db, id);
  if (id !== null && !changes) return { ok: false, error: '回收站里没有这封邮件' };
  return { ok: true };
}

export function listMailTrash(mail: Mailbox): MailTrashItem[] {
  const rows = mail.db
    .prepare(
      `SELECT m.*, f.name AS folder_name FROM mail_messages m
       LEFT JOIN mail_folders f ON f.id = m.folder_id
       WHERE m.deleted_at IS NOT NULL
       ORDER BY m.deleted_at DESC`,
    )
    .all() as (MessageRow & { folder_name: string | null })[];
  return rows.map((row) => ({
    ...toSummary(row),
    folderName: row.folder_name,
    deletedAt: row.deleted_at!,
  }));
}
