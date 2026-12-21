import type { AppNotice, AppBackend } from '@dela-agent/sdk';
import { z } from 'zod';
import {
  applyTrashRetention,
  getMailTrashRetention,
  type Mailbox,
  setMailTrashRetention,
} from './store';
import { changeAccount, sync } from './sync';
import {
  deleteMailMessage,
  downloadAttachment,
  listMailFolders,
  listMailMessages,
  listMailTrash,
  markMailSeen,
  purgeMailMessage,
  readMailMessage,
  restoreMailMessage,
  searchMail,
} from './api';
import {
  deleteLocalDraft,
  listLocalDrafts,
  openEmailDraft,
  releaseComposeFiles,
  saveLocalDraft,
  uploadChunk,
} from './drafts';
import { sendMessage } from './send';

const messageId = z.int().positive();
const REFRESH_INTERVAL = 5 * 60_000;

async function notifications(mail: Mailbox, force: boolean): Promise<AppNotice[]> {
  const { db, account } = mail;
  if (!account) return [];
  if (
    force ||
    !account.last_synced_at ||
    Date.now() - Date.parse(account.last_synced_at) > REFRESH_INTERVAL
  ) {
    await sync(mail);
    if (mail.status.phase === 'error') throw new Error(mail.status.error ?? '邮件同步失败');
  }
  if (mail.account?.id !== account.id) return [];
  db.prepare(`UPDATE mail_messages SET notified=1 WHERE seen=0 AND deleted_at IS NULL
      AND folder_id IN (SELECT id FROM mail_folders WHERE special_use='\\Inbox')`).run();
  const rows = db
    .prepare(`SELECT id,subject,sender_name,sender_address,date,seen FROM mail_messages
    WHERE notified=1 AND deleted_at IS NULL ORDER BY seen ASC,date DESC,id DESC LIMIT 200`)
    .all() as {
    id: number;
    subject: string | null;
    sender_name: string | null;
    sender_address: string | null;
    date: string | null;
    seen: number;
  }[];
  // 通知中心只保留主题和发件人，正文与附件留在邮箱内。
  return rows.map((row) => ({
    id: String(row.id),
    title: row.subject?.trim().slice(0, 512) || '无主题邮件',
    body: (row.sender_name || row.sender_address || '新邮件').slice(0, 512),
    createdAt: row.date ?? account.created_at,
    params: { messageId: row.id },
    readAt: row.seen ? (row.date ?? account.created_at) : null,
    category: 'message',
  }));
}

export function backend(mail: Mailbox): AppBackend {
  const { db, context } = mail;
  return {
    async provide(method, input) {
      switch (method) {
        case 'account':
          return mail.account?.identity ?? null;
        case 'search.query': {
          if (!mail.account || mail.changingAccount) return [];
          const args = z
            .strictObject({ query: z.string().max(500), limit: z.int().min(1).max(100) })
            .parse(input);
          return searchMail(mail, args).items.map((row) => ({
            id: String(row.id),
            title: row.subject?.trim().slice(0, 512) || '(无主题)',
            subtitle:
              (row.senderName?.trim() || row.senderAddress?.trim() || row.snippet?.trim())?.slice(
                0,
                512,
              ) || null,
            params: { messageId: row.id },
          }));
        }
        case 'notifications.pull':
          return notifications(mail, z.object({ force: z.boolean() }).parse(input).force);
        case 'notifications.read': {
          const { id } = z
            .object({
              id: z
                .string()
                .regex(/^[1-9]\d*$/)
                .nullable(),
            })
            .parse(input);
          const result = await markMailSeen(mail, id === null ? null : messageId.parse(Number(id)));
          if (!result.ok) throw new Error(result.error);
          context.publish('cacheChanged');
          return;
        }
        default:
          throw new Error('未知的宿主请求');
      }
    },
    async call(method, input) {
      switch (method) {
        case 'state': {
          const account = mail.account;
          if (account) applyTrashRetention(db);
          return {
            account: account
              ? { address: account.address, lastSyncedAt: account.last_synced_at }
              : null,
            sync: mail.status,
          };
        }
        case 'configure':
        case 'disconnect':
        case 'updatePassword':
          return changeAccount(mail, method, input);
        case 'sync':
          if (!mail.activeSync && mail.account)
            void sync(mail)
              .then(() => context.invalidate())
              .catch(() => {});
          return;
        case 'folders':
          return listMailFolders(mail);
        case 'messages': {
          const { folderId, limit } = z
            .object({ folderId: messageId, limit: z.int().min(1).max(500) })
            .parse(input);
          return listMailMessages(mail, folderId, limit);
        }
        case 'message':
          return readMailMessage(mail, messageId.parse(input));
        case 'markSeen':
        case 'deleteMessage':
        case 'restoreMessage': {
          const id = messageId.parse(input);
          const result =
            method === 'markSeen'
              ? await markMailSeen(mail, id)
              : method === 'deleteMessage'
                ? deleteMailMessage(mail, id)
                : restoreMailMessage(mail, id);
          if (result.ok) await context.invalidate();
          return result;
        }
        case 'trash':
          return listMailTrash(mail);
        case 'purgeMessage':
        case 'emptyTrash': {
          const title = method === 'purgeMessage' ? '彻底删除这封邮件？' : '清空全部已删除邮件？';
          if (
            !(await context.dialog.confirm(title, '本地缓存删除后无法恢复，服务器上的邮件将保留。'))
          )
            return null;
          return purgeMailMessage(mail, method === 'purgeMessage' ? messageId.parse(input) : null);
        }
        case 'trashRetention':
          return getMailTrashRetention(db);
        case 'setTrashRetention':
          return setMailTrashRetention(db, input);
        case 'downloadAttachment': {
          const { messageId: id, part } = z
            .object({ messageId, part: z.string().max(100) })
            .parse(input);
          return downloadAttachment(mail, id, part);
        }
        case 'uploadChunk':
          return uploadChunk(mail, input);
        case 'releaseComposeFiles':
          return releaseComposeFiles(mail, input);
        case 'drafts':
          return listLocalDrafts(mail);
        case 'openDraft':
          return openEmailDraft(mail, input);
        case 'saveDraft':
          return saveLocalDraft(mail, input);
        case 'deleteDraft':
          if (
            !(await context.dialog.confirm('删除这份本地草稿？', '该草稿和附件将从本机永久移除。'))
          )
            return false;
          deleteLocalDraft(mail, input);
          return true;
        case 'send':
          return sendMessage(mail, input);
        default:
          throw new Error('未知的页面操作');
      }
    },
  };
}
