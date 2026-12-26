import nodemailer from 'nodemailer';
import { z } from 'zod';
import type { MailResult } from '../contract';
import { connectImap, type Mailbox, type MailCredential } from './store';
import { loadDraft } from './drafts';

async function appendSent(
  mail: Mailbox,
  credential: MailCredential,
  message: Buffer,
): Promise<string | null> {
  const client = connectImap(credential);
  try {
    await client.connect();
    const cached = mail.db
      .prepare("SELECT path FROM mail_folders WHERE special_use='\\Sent' LIMIT 1")
      .get();
    const path =
      typeof cached?.path === 'string'
        ? cached.path
        : (await client.list()).find((folder) => folder.specialUse === '\\Sent')?.path;
    if (!path) return '邮件已发送，但未找到“已发送”文件夹';
    if (!(await client.append(path, message, ['\\Seen'])))
      return '邮件已发送，但服务器没有保存副本';
    return null;
  } catch {
    return '邮件已发送，但未能保存到“已发送”文件夹';
  } finally {
    client.close();
  }
}

function cleanLabel(value: string) {
  return value.replace(/[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu, ' ');
}

/** 只由前端的发送按钮调用。确认框展示与 SMTP 信封完全相同的收件人。 */
export async function sendMessage(mail: Mailbox, input: unknown): Promise<MailResult> {
  const { id, account } = z.strictObject({ id: z.uuid(), account: z.email() }).parse(input);
  if (mail.sending || mail.changingAccount)
    return { ok: false, error: '正在处理邮箱操作，请稍后重试' };
  if (mail.account?.address !== account)
    return { ok: false, error: '发件账号已变化，请重新打开草稿' };
  mail.sending = true;
  try {
    const draft = loadDraft(mail, id);
    const recipients = z
      .array(z.email())
      .min(1)
      .max(50)
      .safeParse([
        ...new Set(
          draft.recipientText
            .split(/[\s,;，；]+/)
            .map((address) => address.trim().toLowerCase())
            .filter(Boolean),
        ),
      ]);
    if (!recipients.success) return { ok: false, error: '请检查收件人地址，最多填写 50 位' };
    const subject = cleanLabel(draft.subject).trim() || '(无主题)';
    const to = recipients.data;
    const files = mail.db
      .prepare('SELECT id,name,kind,content FROM mail_files WHERE draft_id=?')
      .all(id) as {
      id: string;
      name: string;
      kind: 'attachment' | 'inline';
      content: Uint8Array;
    }[];
    const credential = await mail.credentials();
    const { server } = credential;
    const detail = [
      `发件人：${account} (${server.smtpHost})`,
      `收件人：${to.join(', ')}`,
      `主题：${subject}`,
      `附件与图片：${files.length ? files.map((file) => cleanLabel(file.name)).join('、') : '无'}`,
      '',
      cleanLabel(draft.text.slice(0, 240)) + (draft.text.length > 240 ? '…' : ''),
    ].join('\n');
    if (!(await mail.context.dialogs.confirm('确认发送这封邮件？', detail))) {
      return { ok: false, error: '已取消发送，邮件已保存为本地草稿' };
    }
    if (mail.context.signal.aborted) return { ok: false, error: '邮箱应用已停用' };
    const transporter = nodemailer.createTransport({
      host: server.smtpHost,
      port: server.smtpPort,
      secure: true,
      auth: { user: account, pass: credential.password },
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
      socketTimeout: 30_000,
      disableFileAccess: true,
      disableUrlAccess: true,
    });
    try {
      const composer = nodemailer.createTransport({ streamTransport: true, buffer: true });
      const built = await composer.sendMail({
        from: account,
        to,
        subject,
        text: draft.text,
        html: draft.html || undefined,
        disableFileAccess: true,
        disableUrlAccess: true,
        attachments: files.map((file) => ({
          filename: file.name,
          content: Buffer.from(file.content),
          ...(file.kind === 'inline' ? { cid: `${file.id}@dela` } : {}),
        })),
      });
      if (!Buffer.isBuffer(built.message)) return { ok: false, error: '邮件内容生成失败' };
      const info = await transporter.sendMail({
        envelope: { from: account, to },
        raw: built.message,
      });
      if (!info.accepted.length) return { ok: false, error: '发件服务器没有接受任何收件人' };
      const warnings: string[] = [];
      if (info.rejected.length)
        warnings.push(`服务器拒绝了 ${info.rejected.length} 个收件地址，其他地址已发送`);
      try {
        mail.db.prepare('DELETE FROM mail_drafts WHERE id=?').run(id);
      } catch {
        warnings.push('本地草稿未能删除，请勿重复发送');
      }
      const warning = await appendSent(mail, credential, built.message);
      if (warning) warnings.push(warning);
      return { ok: true, warning: warnings.join('。') || undefined };
    } catch {
      return {
        ok: false,
        error: '未能确认发信结果。请先检查发件服务器和已发送邮件，再决定是否重试。',
      };
    } finally {
      transporter.close();
    }
  } finally {
    mail.sending = false;
  }
}
