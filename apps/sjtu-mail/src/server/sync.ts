import type { ImapFlow } from 'imapflow';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { MailAddress, MailResult } from '../contract';
import {
  addressJson,
  collectAttachments,
  downloadMessageBody,
  makeSnippet,
  pickTextPart,
  toIso,
  type TextPart,
} from './parse';
import {
  applyTrashRetention,
  connectImap,
  friendlyError,
  IDLE,
  mailAccountSchema,
  type Mailbox,
  orderFolders,
  type FolderRow,
} from './store';

export const SYNC_WINDOW = 300;
const BODY_PRELOAD = 30;

async function syncFolder(
  mail: Mailbox,
  client: ImapFlow,
  folder: FolderRow,
  generation: number,
): Promise<void> {
  const { db } = mail;
  const isStale = () => generation !== mail.generation;
  const status = await client.status(folder.path, {
    messages: true,
    uidValidity: true,
    uidNext: true,
  });
  if (isStale()) return;
  if (!status || status.messages === undefined) {
    throw new Error(`无法获取邮件文件夹「${folder.path}」的状态`);
  }
  const uidValidity = status.uidValidity !== undefined ? String(status.uidValidity) : null;
  if (folder.uid_validity && uidValidity && folder.uid_validity !== uidValidity) {
    db.prepare('DELETE FROM mail_messages WHERE folder_id = ?').run(folder.id);
    db.prepare('DELETE FROM mail_hidden WHERE folder_id=?').run(folder.id);
  }
  // 未读数从本地表统计（排除本地已删除行），不盲信服务器计数。
  db.prepare(
    `UPDATE mail_folders SET uid_validity = ?, total = ?,
      unread = (SELECT COUNT(*) FROM mail_messages
        WHERE folder_id = mail_folders.id AND deleted_at IS NULL AND seen = 0),
      synced_at = ?
     WHERE id = ?`,
  ).run(uidValidity, status.messages, new Date().toISOString(), folder.id);
  if (status.messages === 0) {
    db.prepare('DELETE FROM mail_messages WHERE folder_id = ? AND deleted_at IS NULL').run(
      folder.id,
    );
    db.prepare('UPDATE mail_folders SET unread = 0 WHERE id = ?').run(folder.id);
    return;
  }

  const uidNext = status.uidNext !== undefined ? Number(status.uidNext) : 1;
  const highest = Math.max(1, uidNext - 1);
  const start = Math.max(1, highest - SYNC_WINDOW + 1);

  const lock = await client.getMailboxLock(folder.path);
  try {
    const rawHeaders = await client.fetchAll(
      { uid: `${start}:*` },
      {
        uid: true,
        flags: true,
        envelope: true,
        internalDate: true,
        size: true,
        bodyStructure: true,
      },
      { uid: true },
    );
    if (isStale()) return;
    db.prepare('DELETE FROM mail_hidden WHERE folder_id=? AND uid<?').run(folder.id, start);
    const hidden = new Set(
      db
        .prepare('SELECT uid FROM mail_hidden WHERE folder_id=?')
        .all(folder.id)
        .map((row) => row.uid),
    );
    const headers = rawHeaders.filter((h) => !hidden.has(h.uid));
    mail.updateSync({ folderPath: folder.path, processed: 0, total: headers.length });
    const upsert = db.prepare(
      `INSERT INTO mail_messages
        (folder_id, uid, message_id, subject, sender_name, sender_address, to_addresses, cc_addresses,
         date, seen, flagged, has_attachments, attachments, size)
       VALUES
        (@folderId, @uid, @messageId, @subject, @senderName, @senderAddress, @toAddresses, @ccAddresses,
         @date, @seen, @flagged, @hasAttachments, @attachments, @size)
       ON CONFLICT(folder_id, uid) DO UPDATE SET
        message_id = excluded.message_id,
        subject = excluded.subject,
        sender_name = excluded.sender_name,
        sender_address = excluded.sender_address,
        to_addresses = excluded.to_addresses,
        cc_addresses = excluded.cc_addresses,
        date = excluded.date,
        seen = excluded.seen,
        flagged = excluded.flagged,
        has_attachments = excluded.has_attachments,
        attachments = excluded.attachments,
        size = excluded.size`,
    );
    const textParts: Array<TextPart | null> = [];
    let processed = 0;
    for (const message of headers) {
      if (isStale()) return;
      const envelope = message.envelope;
      const from = envelope?.from?.[0];
      const textPart = pickTextPart(message.bodyStructure);
      const attachments = collectAttachments(message.bodyStructure);
      upsert.run({
        folderId: folder.id,
        uid: message.uid,
        messageId: envelope?.messageId ?? null,
        subject: envelope?.subject ?? null,
        senderName: from?.name ?? null,
        senderAddress: from?.address ?? null,
        toAddresses: addressJson(envelope?.to as MailAddress[] | undefined),
        ccAddresses: addressJson(envelope?.cc as MailAddress[] | undefined),
        date: toIso(message.internalDate ?? envelope?.date),
        seen: message.flags?.has('\\Seen') ? 1 : 0,
        flagged: message.flags?.has('\\Flagged') ? 1 : 0,
        hasAttachments: attachments.length > 0 ? 1 : 0,
        attachments: attachments.length > 0 ? JSON.stringify(attachments) : null,
        size: message.size ?? null,
      });
      textParts.push(textPart);
      processed += 1;
      if (processed % 25 === 0) mail.updateSync({ processed });
    }
    // 仅清理服务器上已移除或移出窗口的缓存。回收站里的本地邮件按保留天数清理。
    db.prepare(
      'DELETE FROM mail_messages WHERE folder_id = ? AND deleted_at IS NULL AND uid NOT IN (SELECT value FROM json_each(?))',
    ).run(folder.id, JSON.stringify(headers.map((m) => m.uid)));
    db.prepare(
      `UPDATE mail_folders SET unread =
        (SELECT COUNT(*) FROM mail_messages
         WHERE folder_id = mail_folders.id AND deleted_at IS NULL AND seen = 0)
       WHERE id = ?`,
    ).run(folder.id);

    const hasBody = db.prepare(
      'SELECT 1 FROM mail_messages WHERE folder_id=? AND uid=? AND (body_text IS NOT NULL OR body_html IS NOT NULL)',
    );
    const updateBody = db.prepare(
      `UPDATE mail_messages
       SET body_text = ?, body_html = ?, snippet = COALESCE(?, snippet)
       WHERE folder_id = ? AND uid = ?`,
    );
    for (
      let index = headers.length - 1;
      index >= Math.max(0, headers.length - BODY_PRELOAD);
      index -= 1
    ) {
      if (isStale()) return;
      const uid = headers[index]?.uid;
      const textPart = textParts[index];
      if (uid === undefined || !textPart || hasBody.get(folder.id, uid)) continue;
      try {
        const body = await downloadMessageBody(
          client,
          uid,
          textPart,
          headers[index]?.bodyStructure,
        );
        if (isStale()) return;
        updateBody.run(body.text, body.html, makeSnippet(body.text), folder.id, uid);
      } catch {
        // 单封正文获取失败不阻塞同步；打开邮件时会再次尝试。
      }
    }
    if (!isStale()) mail.updateSync({ processed });
  } finally {
    lock.release();
  }
}

async function runSync(mail: Mailbox): Promise<void> {
  const { db, generation } = mail;
  const isStale = () => generation !== mail.generation;
  mail.updateSync({
    ...IDLE,
    phase: 'connecting',
    startedAt: new Date().toISOString(),
  });
  let client: ImapFlow | undefined;
  try {
    const credentials = await mail.credentials();
    if (isStale()) return;
    const account = mail.account;
    if (!account) throw new Error('请先连接邮箱');
    client = connectImap(credentials);
    mail.syncingClient = client;
    await client.connect();
    if (isStale()) return;
    mail.updateSync({ phase: 'syncing' });
    const listed = await client.list();
    if (isStale()) return;
    // 草稿和回收站只在本地管理，同步时保留服务器上的原件。
    const folders = orderFolders(
      listed.filter(
        (folder) =>
          !folder.flags.has('\\Noselect') &&
          folder.specialUse !== '\\Drafts' &&
          folder.specialUse !== '\\Trash',
      ),
    );
    const upsertFolder = db.prepare(
      `INSERT INTO mail_folders (account_id, path, name, special_use)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(account_id, path) DO UPDATE SET
        name = excluded.name,
        special_use = excluded.special_use`,
    );
    const keptPaths = new Set<string>();
    const folderRows: FolderRow[] = [];
    for (const folder of folders) {
      upsertFolder.run(account.id, folder.path, folder.name, folder.specialUse ?? null);
      keptPaths.add(folder.path);
      const row = db
        .prepare(
          'SELECT id, path, name, special_use, uid_validity FROM mail_folders WHERE account_id = ? AND path = ?',
        )
        .get(account.id, folder.path) as FolderRow | undefined;
      if (row) folderRows.push(row);
    }
    // 过滤后 keptPaths 可能为空（服务器只有草稿箱/已删除时），此时清空该账号的文件夹。
    if (keptPaths.size > 0) {
      const placeholders = [...keptPaths].map(() => '?').join(', ');
      db.prepare(
        `DELETE FROM mail_folders WHERE account_id = ? AND path NOT IN (${placeholders})`,
      ).run(account.id, ...keptPaths);
    } else {
      db.prepare('DELETE FROM mail_folders WHERE account_id = ?').run(account.id);
    }

    for (const folderRow of folderRows) {
      if (isStale()) return;
      await syncFolder(mail, client, folderRow, generation);
    }
    if (isStale()) return;
    applyTrashRetention(db);
    db.prepare('UPDATE mail_accounts SET last_synced_at = ? WHERE id = ?').run(
      new Date().toISOString(),
      account.id,
    );
    mail.updateSync({
      phase: 'idle',
      folderPath: null,
      processed: 0,
      total: null,
      error: null,
      finishedAt: new Date().toISOString(),
    });
  } catch (error) {
    if (isStale()) return;
    mail.updateSync({
      phase: 'error',
      folderPath: null,
      error: friendlyError(error),
      finishedAt: new Date().toISOString(),
    });
  } finally {
    client?.close();
    if (!isStale()) mail.syncingClient = null;
  }
}

/** 凭据与服务器一起密封保管，改密码不能把旧密码发到任意新服务器。 */
async function connect(mail: Mailbox, input: unknown): Promise<MailResult> {
  const parsed = mailAccountSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: '请检查邮箱地址、密码和服务器信息' };
  const credential = parsed.data;
  const existing = mail.account;
  if (existing && existing.address !== credential.address)
    return { ok: false, error: '请先退出当前邮箱' };
  const client = connectImap(credential);
  try {
    await client.connect();
  } catch (error) {
    return { ok: false, error: friendlyError(error) };
  } finally {
    client.close();
  }
  mail.stopSync();
  await mail.context.secrets.set('account', JSON.stringify(credential));
  if (!existing) {
    try {
      mail.db
        .prepare('INSERT INTO mail_accounts (address,identity,created_at) VALUES (?,?,?)')
        .run(credential.address, randomUUID(), new Date().toISOString());
    } catch (error) {
      await mail.context.secrets.delete('account');
      throw error;
    }
  }
  mail.updateSync(IDLE);
  return { ok: true };
}

export async function changeAccount(
  mail: Mailbox,
  method: 'configure' | 'updatePassword' | 'disconnect',
  input: unknown,
): Promise<MailResult> {
  if (mail.changingAccount || mail.sending)
    return { ok: false, error: '正在处理邮箱操作，请稍后重试' };
  mail.changingAccount = true;
  let result: MailResult;
  try {
    if (method === 'disconnect') {
      if (
        !(await mail.context.dialogs.confirm(
          '退出邮箱？',
          '将从本机移除此邮箱的凭据、已同步邮件、回收站和所有未发送的本地草稿（含附件）。服务器上的邮件会保留。',
        ))
      )
        return { ok: false, error: '已取消退出' };
      mail.stopSync();
      const directory = await mail.context.storage.directory();
      await rm(join(directory, 'agent-attachments'), { recursive: true, force: true });
      await mail.context.secrets.delete('account');
      mail.upload = undefined;
      mail.db.prepare('DELETE FROM mail_accounts').run();
      mail.updateSync(IDLE);
      result = { ok: true };
    } else if (method === 'updatePassword') {
      const saved = await mail.context.secrets.get('account');
      if (!saved) return { ok: false, error: '未找到原邮箱配置，请重新连接' };
      const previous = mailAccountSchema.parse(JSON.parse(saved));
      result = await connect(mail, {
        ...previous,
        password: z.string().min(1).max(512).parse(input),
      });
    } else {
      if (mail.account) return { ok: false, error: '请先退出当前邮箱' };
      result = await connect(mail, input);
    }
  } catch {
    return { ok: false, error: '无法更新邮箱凭据或本地缓存，请检查应用权限后重试' };
  } finally {
    mail.changingAccount = false;
  }
  if (result.ok) await mail.context.refresh('account');
  return result;
}

/** 通知刷新和页面共用一次同步。pull 本身不会触发新的通知刷新。 */
export function sync(mail: Mailbox): Promise<void> {
  if (mail.activeSync) return mail.activeSync;
  if (!mail.account || mail.changingAccount) return Promise.resolve();
  const generation = mail.generation;
  mail.activeSync = runSync(mail).finally(() => {
    if (mail.generation === generation) mail.activeSync = null;
  });
  return mail.activeSync;
}
