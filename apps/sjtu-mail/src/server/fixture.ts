import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serverContext } from '@dela-agent/sdk';
import { onTestFinished, vi } from 'vitest';
import { Mailbox } from './store';

export const credential = {
  address: 'reader@example.com',
  password: 'mock-password',
  server: {
    imapHost: 'imap.example.com',
    imapPort: 993,
    smtpHost: 'smtp.example.com',
    smtpPort: 465,
  },
};
export function testMail() {
  const directory = mkdtempSync(join(tmpdir(), 'sjtu-mail-'));
  const context = serverContext(
    { name: '邮箱', id: 'sjtu.mail', version: '2.0.0', capabilities: [] },
    async (method) => {
      throw new Error(`Unexpected host call ${method}`);
    },
    new AbortController().signal,
    vi.fn(),
    () => () => {},
  );
  context.storage.directory = async () => directory;
  context.dialogs.confirm = vi.fn(async () => true);
  context.workbench.createLink = vi.fn(
    async (_view, params) => 'dela://app/' + JSON.stringify(params),
  );
  context.permissions.query = vi.fn(async (name) => name === 'notifications');
  context.refresh = vi.fn(async () => {});
  let secret: string | null = JSON.stringify(credential);
  context.secrets = {
    has: vi.fn(async () => secret !== null),
    get: vi.fn(async () => secret),
    set: vi.fn(async (_key: string, value: string) => {
      secret = value;
    }),
    delete: vi.fn(async () => {
      secret = null;
    }),
  };
  const mail = new Mailbox(context, ':memory:');
  mail.db
    .prepare(
      'INSERT INTO mail_accounts (address,identity,created_at,last_synced_at) VALUES (?,?,?,?)',
    )
    .run(credential.address, 'identity', '2026-09-13T00:00:00.000Z', new Date().toISOString());
  onTestFinished(() => {
    mail.close();
    rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  return mail;
}

export function inbox(mail: Mailbox) {
  mail.db
    .prepare(
      "INSERT INTO mail_folders(account_id,path,name,special_use,unread) VALUES(1,'INBOX','INBOX','\\Inbox',1)",
    )
    .run();
  mail.db
    .prepare(`INSERT INTO mail_messages(folder_id,uid,subject,sender_address,date,body_text,body_html,attachments)
    VALUES (1,1,?,?,?,?,?,?)`)
    .run(
      '考试',
      'sender@example.com',
      '2026-09-13T01:00:00.000Z',
      '下周三测验',
      '<p>下周三测验</p>',
      JSON.stringify([{ filename: 'exam.pdf', part: '2' }]),
    );
}
