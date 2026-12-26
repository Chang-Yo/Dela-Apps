import { expect, it } from 'vitest';
import { backend } from './backend';
import { inbox, testMail } from './fixture';

it('通知只显示未读收件箱的主题和发件人，已读时间与本地删除跟随邮件缓存', async () => {
  const mail = testMail();
  inbox(mail);
  const host = backend(mail);
  const pull = () => host.provide['notifications.pull']({ force: false });
  expect(await host.provide.account()).toBe('identity');
  const result = await pull();
  expect(result).toMatchObject([
    { id: '1', title: '考试', body: 'sender@example.com', params: { messageId: 1 }, readAt: null },
  ]);
  expect(JSON.stringify(result)).not.toContain('下周三测验');
  expect(mail.context.refresh).not.toHaveBeenCalled();
  mail.db.prepare('UPDATE mail_messages SET seen=1').run();
  expect(await pull()).toMatchObject([{ readAt: '2026-09-13T01:00:00.000Z' }]);
  await host.call('deleteMessage', 1);
  expect(await pull()).toEqual([]);
  expect(mail.context.refresh).toHaveBeenCalledOnce();
  mail.context.permissions.query = async () => false;
  await host.call('restoreMessage', 1);
  expect(await pull()).toHaveLength(1);
  expect(mail.context.refresh).toHaveBeenCalledOnce();
});

it('宿主专属通知接口不允许从前端调用', async () => {
  const host = backend(testMail());
  await expect(host.call('notifications.pull', { force: true })).rejects.toThrow('未知的页面操作');
});
