import { randomUUID } from 'node:crypto';
import { beforeEach, expect, it, vi } from 'vitest';
import { backend } from './backend';
import { credential, testMail } from './fixture';
import { openEmailDraft, prepareEmail, saveLocalDraft, uploadChunk } from './drafts';

const smtp = vi.hoisted(() => ({
  create: vi.fn(),
  send: vi.fn(async (_value: unknown) => ({ accepted: ['to@example.com'], rejected: [] })),
  append: vi.fn(async () => true),
}));
vi.mock('nodemailer', async (importOriginal) => {
  const real = await importOriginal<typeof import('nodemailer')>();
  return {
    default: {
      createTransport: (options: { streamTransport?: boolean }) => {
        // 使用真实 Nodemailer 生成 MIME。SMTP 传输层为测试替身，绝不连接邮件服务器。
        if (options.streamTransport)
          return real.default.createTransport({ streamTransport: true, buffer: true });
        smtp.create(options);
        return { sendMail: smtp.send, close: () => {} };
      },
    },
  };
});
vi.mock('imapflow', () => ({
  ImapFlow: class {
    on() {}
    async connect() {}
    async list() {
      return [{ path: 'Sent', specialUse: '\\Sent' }];
    }
    append = smtp.append;
    close() {}
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
});
const input = { to: ['to@example.com'], subject: '课程问题', text: '请问上课时间？' };

it('发送前确认展示真实收件人和主题，取消时草稿保留且从未创建 SMTP 连接', async () => {
  const mail = testMail();
  const { draftId } = await prepareEmail(mail, input);
  const host = backend(mail);
  vi.mocked(mail.context.dialogs.confirm).mockResolvedValueOnce(false);
  const result = await host.call('send', { id: draftId, account: credential.address });
  expect(result).toMatchObject({ ok: false });
  const detail = vi.mocked(mail.context.dialogs.confirm).mock.calls[0]![1];
  expect(detail).toContain(input.to[0]);
  expect(detail).toContain('课程问题');
  expect(detail).not.toContain(credential.password);
  expect(smtp.create).not.toHaveBeenCalled();
  expect(openEmailDraft(mail, draftId).text).toBe(input.text);
});

it('保存分块附件和内联图片，确认后上传同一份 MIME 到已发送，草稿不能重复发送', async () => {
  const mail = testMail();
  const host = backend(mail);
  const id = randomUUID();
  const first = {
    id,
    name: '../../test.txt',
    size: 4,
    kind: 'attachment',
    offset: 0,
    data: 'YWI=',
  };
  expect(uploadChunk(mail, first)).toBeNull();
  const attachment = uploadChunk(mail, { ...first, data: 'Y2Q=', offset: 2 })!;
  const image = uploadChunk(mail, {
    id: randomUUID(),
    name: 'image.png',
    kind: 'inline',
    offset: 0,
    size: 2,
    data: 'YWI=',
  })!;
  const { id: draftId } = saveLocalDraft(mail, {
    recipientText: 'to@example.com',
    account: credential.address,
    subject: input.subject,
    text: input.text,
    html: `<b>正文</b><img src="cid:${image.id}@dela">`,
    attachmentIds: [attachment.id],
    inlineImageIds: [image.id],
  });
  await host.call('releaseComposeFiles', [attachment.id, image.id]);
  expect(openEmailDraft(mail, draftId).files).toMatchObject([
    { name: 'test.txt' },
    { previewUrl: 'data:image/png;base64,YWI=' },
  ]);
  const send = () => host.call('send', { id: draftId, account: credential.address });
  await expect(send()).resolves.toMatchObject({ ok: true });
  expect(smtp.create).toHaveBeenCalledWith(
    expect.objectContaining({
      host: credential.server.smtpHost,
      secure: true,
      disableFileAccess: true,
      disableUrlAccess: true,
    }),
  );
  const request = smtp.send.mock.calls[0]![0] as { raw: Buffer; envelope: { to: string[] } };
  expect(request.envelope.to).toEqual(input.to);
  expect(request.raw.toString()).toContain('YWJjZA==');
  expect(request.raw.toString()).toContain(`Content-ID: <${image.id}@dela>`);
  expect(smtp.append).toHaveBeenCalledWith('Sent', request.raw, ['\\Seen']);
  expect(mail.db.prepare('SELECT 1 FROM mail_files').get()).toBeUndefined();
  await expect(send()).rejects.toThrow('草稿已发送或已删除');
  expect(smtp.send).toHaveBeenCalledOnce();
});

it('已发送但副本失败时明确提示，并保留单次发送的语义', async () => {
  const mail = testMail();
  const { draftId } = await prepareEmail(mail, input);
  smtp.append.mockRejectedValueOnce(new Error('offline'));
  expect(
    await backend(mail).call('send', { id: draftId, account: credential.address }),
  ).toMatchObject({ ok: true, warning: expect.stringContaining('邮件已发送') });
  expect(() => openEmailDraft(mail, draftId)).toThrow('草稿已发送或已删除');
});

it('附件失效时不发信，拒绝任意文件路径', async () => {
  const mail = testMail();
  await expect(
    prepareEmail(mail, { ...input, attachments: [{ path: 'C:\\test.txt' }] }),
  ).rejects.toThrow();
  expect(() =>
    saveLocalDraft(mail, {
      account: credential.address,
      recipientText: input.to[0],
      subject: input.subject,
      text: input.text,
      html: '',
      attachmentIds: [randomUUID()],
      inlineImageIds: [],
    }),
  ).toThrow('附件已失效');
  expect(smtp.send).not.toHaveBeenCalled();
});
