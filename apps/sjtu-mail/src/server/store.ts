import { ImapFlow } from 'imapflow';
import type { ListResponse } from 'imapflow';
import { z } from 'zod';
import type { AppContext } from '@dela-agent/sdk';
import { DatabaseSync } from 'node:sqlite';
import type { MailMessageSummary, MailSyncStatus, MailTrashRetention } from '../contract';

export const IDLE: MailSyncStatus = {
  phase: 'idle',
  folderPath: null,
  processed: 0,
  total: null,
  error: null,
  startedAt: null,
  finishedAt: null,
};

export class Mailbox {
  readonly db: DatabaseSync;
  status = IDLE;
  generation = 0;
  activeSync: Promise<void> | null = null;
  syncingClient: ImapFlow | null = null;
  changingAccount = false;
  sending = false;
  upload?: {
    id: string;
    accountId: number;
    name: string;
    kind: 'attachment' | 'inline';
    size: number;
    length: number;
    chunks: Buffer[];
  };

  constructor(
    readonly context: AppContext,
    path: string,
  ) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA foreign_keys=ON;
      PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS mail_accounts (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            address TEXT NOT NULL UNIQUE,
            identity TEXT NOT NULL UNIQUE,
            created_at TEXT NOT NULL,
            last_synced_at TEXT
          );
      CREATE TABLE IF NOT EXISTS mail_folders (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            account_id INTEGER NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
            path TEXT NOT NULL,
            name TEXT NOT NULL,
            special_use TEXT,
            uid_validity TEXT,
            total INTEGER,
            unread INTEGER,
            synced_at TEXT,
            UNIQUE(account_id, path)
          );
      CREATE TABLE IF NOT EXISTS mail_messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            folder_id INTEGER NOT NULL REFERENCES mail_folders(id) ON DELETE CASCADE,
            uid INTEGER NOT NULL,
            message_id TEXT,
            subject TEXT,
            sender_name TEXT,
            sender_address TEXT,
            to_addresses TEXT,
            cc_addresses TEXT,
            date TEXT,
            seen INTEGER NOT NULL DEFAULT 0,
            notified INTEGER NOT NULL DEFAULT 0,
            flagged INTEGER NOT NULL DEFAULT 0,
            has_attachments INTEGER NOT NULL DEFAULT 0,
            snippet TEXT,
            body_text TEXT,
            body_html TEXT,
            attachments TEXT,
            size INTEGER,
            deleted_at TEXT,
            UNIQUE(folder_id, uid)
          );
      CREATE INDEX IF NOT EXISTS idx_mail_messages_folder_date ON mail_messages(folder_id, date DESC);

      CREATE TABLE IF NOT EXISTS mail_hidden (
        folder_id INTEGER NOT NULL REFERENCES mail_folders(id) ON DELETE CASCADE,
        uid INTEGER NOT NULL,
        PRIMARY KEY(folder_id,uid)
      );
      CREATE TABLE IF NOT EXISTS mail_settings (
        key TEXT PRIMARY KEY, value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mail_drafts (
        id TEXT PRIMARY KEY,
        account_id INTEGER NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
        recipient_text TEXT NOT NULL,
        subject TEXT NOT NULL,
        text TEXT NOT NULL,
        html TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mail_files (
        id TEXT PRIMARY KEY,
        account_id INTEGER NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
        draft_id TEXT REFERENCES mail_drafts(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('attachment', 'inline')),
        name TEXT NOT NULL,
        content BLOB NOT NULL
      );

      DELETE FROM mail_files WHERE draft_id IS NULL;`);
  }

  get account(): AccountRow | undefined {
    return this.db.prepare('SELECT * FROM mail_accounts LIMIT 1').get() as AccountRow | undefined;
  }

  async credentials() {
    const account = this.account;
    if (!account) throw new Error('请先连接邮箱');
    const saved = await this.context.secrets.get('account');
    if (!saved) throw new Error('邮箱凭据不可用，请重新连接');
    const parsed = mailAccountSchema.safeParse(JSON.parse(saved));
    if (
      !parsed.success ||
      parsed.data.address !== account.address ||
      account.id !== this.account?.id ||
      this.changingAccount
    )
      throw new Error('邮箱账号已变化，请重新连接');
    return parsed.data;
  }

  updateSync(patch: Partial<MailSyncStatus>) {
    this.status = { ...this.status, ...patch };
    this.context.publish('syncStatus', this.status);
  }

  stopSync() {
    this.generation++;
    this.syncingClient?.close();
    this.syncingClient = null;
    this.activeSync = null;
  }

  close() {
    this.stopSync();
    this.db.close();
  }
}

const port = z.int().min(1).max(65535);
const host = z.hostname().max(253);
export const mailAccountSchema = z.strictObject({
  address: z.string().trim().toLowerCase().pipe(z.email().max(320)),
  password: z.string().min(1).max(512),
  server: z.strictObject({ imapHost: host, imapPort: port, smtpHost: host, smtpPort: port }),
});
export type MailCredential = z.infer<typeof mailAccountSchema>;

export const SPECIAL_USE_LABELS: Record<string, string> = {
  '\\Inbox': '收件箱',
  '\\Flagged': '重要',
  '\\Drafts': '草稿箱',
  '\\Sent': '已发送',
  '\\Junk': '垃圾邮件',
  '\\Trash': '已删除',
  '\\Archive': '归档',
};

const SPECIAL_USE_ORDER: Record<string, number> = {
  '\\Inbox': 0,
  '\\Drafts': 1,
  '\\Sent': 2,
  '\\Junk': 3,
  '\\Trash': 4,
  '\\Archive': 5,
};

export type AccountRow = {
  id: number;
  address: string;
  identity: string;
  created_at: string;
  last_synced_at: string | null;
};

export type FolderRow = {
  id: number;
  path: string;
  name: string;
  special_use: string | null;
  uid_validity: string | null;
};

export type MessageRow = {
  id: number;
  folder_id: number;
  uid: number;
  message_id: string | null;
  subject: string | null;
  sender_name: string | null;
  sender_address: string | null;
  to_addresses: string | null;
  cc_addresses: string | null;
  date: string | null;
  seen: number;
  flagged: number;
  has_attachments: number;
  snippet: string | null;
  body_text: string | null;
  body_html: string | null;
  attachments: string | null;
  size: number | null;
  deleted_at: string | null;
};

export function friendlyError(error: unknown): string {
  if (error instanceof Error) {
    const message = error.message;
    if (/auth|login|password|credential|invalid/i.test(message)) {
      return '登录被拒绝：请检查邮箱地址与密码';
    }
    if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|ECONNRESET|certificate|TLS|SSL/i.test(message)) {
      return '无法安全连接邮件服务器，请检查网络、地址和端口';
    }
  }
  return '邮件服务器操作失败，请稍后重试';
}

export function connectImap({ address, password, server }: MailCredential): ImapFlow {
  const client = new ImapFlow({
    host: server.imapHost,
    port: server.imapPort,
    secure: true,
    auth: { user: address, pass: password },
    logger: false,
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 30000,
  });
  client.on('error', () => {
    // 连接错误通过调用方 Promise 传递；此处仅避免未处理事件导致进程退出。
  });
  return client;
}

const trashRetentionSchema = z.union([z.literal(7), z.literal(30), z.literal(90), z.literal(0)]);

export function getMailTrashRetention(db: DatabaseSync): MailTrashRetention {
  const row = db.prepare("SELECT value FROM mail_settings WHERE key='trash-retention'").get();
  return trashRetentionSchema.catch(30).parse(Number(row?.value));
}

export function setMailTrashRetention(db: DatabaseSync, retention: unknown): MailTrashRetention {
  const days = trashRetentionSchema.parse(retention);
  db.prepare("INSERT OR REPLACE INTO mail_settings VALUES ('trash-retention', ?)").run(
    String(days),
  );
  return days;
}

export function inTransaction(db: DatabaseSync, write: () => void): void {
  db.prepare('BEGIN').run();
  try {
    write();
    db.prepare('COMMIT').run();
  } catch (error) {
    db.prepare('ROLLBACK').run();
    throw error;
  }
}

export function applyTrashRetention(db: DatabaseSync): void {
  const retention = getMailTrashRetention(db);
  if (retention === 0) return;
  const cutoff = new Date(Date.now() - retention * 24 * 60 * 60 * 1000).toISOString();
  purgeDeleted(db, null, cutoff);
}

/** 仅保留不可见的 UID 标记，防止下一次同步将用户清空的邮件重新放回收件箱。 */
export function purgeDeleted(db: DatabaseSync, id: number | null, before: string | null = null) {
  const where = 'deleted_at IS NOT NULL AND (? IS NULL OR id=?) AND (? IS NULL OR deleted_at<?)';
  let changes: number | bigint = 0;
  inTransaction(db, () => {
    db.prepare(
      `INSERT OR IGNORE INTO mail_hidden SELECT folder_id,uid FROM mail_messages WHERE ${where}`,
    ).run(id, id, before, before);
    changes = db
      .prepare(`DELETE FROM mail_messages WHERE ${where}`)
      .run(id, id, before, before).changes;
  });
  return changes;
}

export function toSummary(row: MessageRow): MailMessageSummary {
  return {
    id: row.id,
    uid: row.uid,
    subject: row.subject,
    sender:
      row.sender_address || row.sender_name
        ? { name: row.sender_name, address: row.sender_address }
        : null,
    date: row.date,
    seen: row.seen === 1,
    flagged: row.flagged === 1,
    hasAttachments: row.has_attachments === 1,
    snippet: row.snippet,
    size: row.size,
  };
}

export function specialUseRank(specialUse: string | false | null | undefined): number {
  return specialUse ? (SPECIAL_USE_ORDER[specialUse] ?? 90) : 90;
}

export function orderFolders(folders: ListResponse[]): ListResponse[] {
  return [...folders].sort((a, b) => {
    const rankA = specialUseRank(a.specialUse);
    const rankB = specialUseRank(b.specialUse);
    if (rankA !== rankB) return rankA - rankB;
    return a.path.localeCompare(b.path);
  });
}
