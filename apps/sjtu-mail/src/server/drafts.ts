import { randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import { z } from 'zod';
import {
  MAX_FILE_BYTES,
  type MailComposeFile,
  type MailComposeFileKind,
  type MailDraftSummary,
  type PreparedEmail,
} from '../contract';
import { type Mailbox, inTransaction } from './store';
import { mailAttachment, safeName, withAttachment } from './api';

const id = z.uuid();
const kind = z.enum(['attachment', 'inline']);
const draftSchema = z.strictObject({
  id: id.optional(),
  account: z.string().max(320),
  recipientText: z.string().max(20_000),
  subject: z.string().max(500),
  text: z.string().max(2_000_000),
  html: z.string().max(2_000_000),
  attachmentIds: z.array(id).max(30),
  inlineImageIds: z.array(id).max(20),
});

type FileRow = {
  id: string;
  name: string;
  kind: MailComposeFileKind;
  size: number;
  content: Uint8Array | null;
};

function fileInfo(row: FileRow): MailComposeFile {
  const file = { id: row.id, kind: row.kind, name: row.name, size: row.size };
  if (file.kind === 'attachment') return { ...file, previewUrl: null };
  const ext = extname(file.name).slice(1).toLowerCase();
  if (!['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(ext) || !row.content)
    throw new Error('请选择 PNG、JPEG、GIF 或 WebP 图片');
  return {
    ...file,
    previewUrl: `data:image/${ext === 'jpg' ? 'jpeg' : ext};base64,${Buffer.from(row.content).toString('base64')}`,
  };
}

function addFile(
  mail: Mailbox,
  accountId: number,
  name: string,
  kind: MailComposeFileKind,
  content: Buffer,
) {
  if (content.length > MAX_FILE_BYTES) throw new Error('单个附件不能超过 70 MB');
  if (mail.account?.id !== accountId) throw new Error('请重新连接邮箱');
  const file = fileInfo({
    id: randomUUID(),
    name: safeName(name),
    kind,
    content,
    size: content.length,
  });
  mail.db
    .prepare('INSERT INTO mail_files (id,account_id,kind,name,content) VALUES (?,?,?,?,?)')
    .run(file.id, accountId, kind, file.name, content);
  return file;
}

const chunkSchema = z.strictObject({
  id,
  offset: z.int().min(0).max(MAX_FILE_BYTES),
  size: z.int().min(0).max(MAX_FILE_BYTES),
  name: z.string().min(1).max(1000),
  kind,
  data: z.string().max(3_000_000).pipe(z.base64()),
});

/** 每次仅通过页面消息传输一小块，整个应用同时只暂存一个上传。 */
export function uploadChunk(mail: Mailbox, input: unknown): MailComposeFile | null {
  const chunk = chunkSchema.parse(input);
  const account = mail.account;
  if (!account) throw new Error('请先连接邮箱');
  if (!chunk.offset) {
    mail.upload = {
      id: chunk.id,
      accountId: account.id,
      name: chunk.name,
      kind: chunk.kind,
      size: chunk.size,
      length: 0,
      chunks: [],
    };
  }
  const upload = mail.upload;
  if (
    !upload ||
    upload.id !== chunk.id ||
    upload.length !== chunk.offset ||
    upload.accountId !== account.id
  )
    throw new Error('上传已中断，请重新添加附件');
  const bytes = Buffer.from(chunk.data, 'base64');
  upload.length += bytes.length;
  if (upload.length > upload.size || (upload.length < upload.size && !bytes.length)) {
    mail.upload = undefined;
    throw new Error('附件大小有误，请重新添加');
  }
  upload.chunks.push(bytes);
  if (upload.length !== upload.size) return null;
  mail.upload = undefined;
  return addFile(mail, account.id, upload.name, upload.kind, Buffer.concat(upload.chunks));
}

export function releaseComposeFiles(mail: Mailbox, input: unknown) {
  const ids = z.array(id).max(50).parse(input);
  mail.db
    .prepare(
      'DELETE FROM mail_files WHERE draft_id IS NULL AND id IN (SELECT value FROM json_each(?))',
    )
    .run(JSON.stringify(ids));
}

export function saveLocalDraft(mail: Mailbox, input: unknown): MailDraftSummary {
  const args = draftSchema.parse(input);
  const account = mail.account;
  if (!account || args.account !== account.address) throw new Error('邮箱已变更，无法保存草稿');
  const key = args.id ?? randomUUID();
  const updatedAt = new Date().toISOString();
  const { db } = mail;
  const ids = [...args.attachmentIds, ...args.inlineImageIds];
  const metadata = db
    .prepare(`SELECT id,kind,length(content) AS size FROM mail_files
    WHERE account_id=? AND (draft_id IS NULL OR draft_id=?) AND id IN (SELECT value FROM json_each(?))`)
    .all(account.id, key, JSON.stringify(ids)) as {
    id: string;
    kind: MailComposeFileKind;
    size: number;
  }[];
  if (
    metadata.length !== ids.length ||
    metadata.some((file) => (file.kind === 'inline') !== args.inlineImageIds.includes(file.id))
  )
    throw new Error('附件已失效，请重新添加');
  if (metadata.reduce((n, file) => n + file.size, 0) > MAX_FILE_BYTES)
    throw new Error('附件总大小超过 70 MB');
  if (
    metadata.reduce((n, file) => n + (file.kind === 'inline' ? file.size : 0), 0) >
    30 * 1024 * 1024
  )
    throw new Error('正文图片过大，请改用附件发送');
  if (mail.sending) throw new Error('邮件正在发送，请稍后重试');
  inTransaction(db, () => {
    db.prepare(`INSERT INTO mail_drafts(id,account_id,recipient_text,subject,text,html,updated_at) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET recipient_text=excluded.recipient_text,subject=excluded.subject,text=excluded.text,html=excluded.html,updated_at=excluded.updated_at`).run(
      key,
      account.id,
      args.recipientText,
      args.subject,
      args.text,
      args.html,
      updatedAt,
    );
    db.prepare(
      'DELETE FROM mail_files WHERE draft_id=? AND id NOT IN (SELECT value FROM json_each(?))',
    ).run(key, JSON.stringify(ids));
    db.prepare('UPDATE mail_files SET draft_id=? WHERE id IN (SELECT value FROM json_each(?))').run(
      key,
      JSON.stringify(ids),
    );
  });
  return { id: key, subject: args.subject, recipientText: args.recipientText, updatedAt };
}

export function listLocalDrafts(mail: Mailbox): MailDraftSummary[] {
  return mail.db
    .prepare(`SELECT id,recipient_text AS recipientText,subject,updated_at AS updatedAt
    FROM mail_drafts ORDER BY updated_at DESC`)
    .all() as MailDraftSummary[];
}

export function deleteLocalDraft(mail: Mailbox, input: unknown) {
  if (mail.sending) throw new Error('邮件正在发送，请稍后重试');
  mail.db.prepare('DELETE FROM mail_drafts WHERE id=?').run(id.parse(input));
}

export function loadDraft(mail: Mailbox, input: unknown) {
  const draft = mail.db
    .prepare(
      `SELECT id,recipient_text AS recipientText,subject,text,html FROM mail_drafts WHERE id=?`,
    )
    .get(id.parse(input)) as
    | { id: string; recipientText: string; subject: string; text: string; html: string }
    | undefined;
  if (!draft) throw new Error('草稿已发送或已删除');
  return draft;
}

export function openEmailDraft(mail: Mailbox, input: unknown): PreparedEmail {
  const draft = loadDraft(mail, input);
  const files = mail.db
    .prepare(
      `SELECT id,name,kind,length(content) AS size, CASE WHEN kind='inline' THEN content END AS content FROM mail_files WHERE draft_id=?`,
    )
    .all(draft.id) as FileRow[];
  return { ...draft, to: [], savedLocally: true, files: files.map(fileInfo) };
}

export const emailDraftSchema = z.strictObject({
  to: z.array(z.email()).min(1).max(50),
  subject: z.string().max(500),
  text: z.string().max(1_000_000),
  attachments: z
    .array(
      z.strictObject({ messageId: z.int().positive(), part: z.string().regex(/^\d+(?:\.\d+)*$/) }),
    )
    .max(30)
    .default([]),
});

/** Agent 只能写入纯文本草稿，附件由已同步的邮件分段引用，绝不解释文件系统路径。 */
export async function prepareEmail(mail: Mailbox, input: unknown, requestSignal?: AbortSignal) {
  const signal = requestSignal
    ? AbortSignal.any([mail.context.signal, requestSignal])
    : mail.context.signal;
  signal.throwIfAborted();
  const args = emailDraftSchema.parse(input);
  const account = mail.account;
  if (!account) throw new Error('请先连接邮箱');
  const attachmentIds: string[] = [];
  let size = 0;
  try {
    for (const item of args.attachments) {
      signal.throwIfAborted();
      if (mailAttachment(mail, item.messageId, item.part).row.deleted_at)
        throw new Error('无法使用已删除邮件的附件');
      await withAttachment(
        mail,
        item.messageId,
        item.part,
        async (name, data) => {
          const chunks: Buffer[] = [];
          for await (const chunk of data) {
            signal.throwIfAborted();
            size += chunk.length;
            if (size > MAX_FILE_BYTES) throw new Error('附件总大小超过 70 MB');
            chunks.push(chunk);
          }
          signal.throwIfAborted();
          const file = addFile(mail, account.id, name, 'attachment', Buffer.concat(chunks));
          attachmentIds.push(file.id);
          signal.throwIfAborted();
          return file;
        },
        signal,
      );
      signal.throwIfAborted();
    }
    signal.throwIfAborted();
    const draft = saveLocalDraft(mail, {
      account: account.address,
      recipientText: args.to.join(', '),
      subject: args.subject,
      text: args.text,
      html: '',
      attachmentIds,
      inlineImageIds: [],
    });
    mail.context.publish('draftsChanged');
    return {
      draftId: draft.id,
      status: 'draft',
      sent: false,
      to: args.to,
      subject: args.subject,
      attachmentCount: args.attachments.length,
    };
  } catch (error) {
    releaseComposeFiles(mail, attachmentIds);
    if (signal.aborted) throw signal.reason ?? error;
    throw error;
  }
}
