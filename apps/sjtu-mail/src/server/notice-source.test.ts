import { searchHit } from '@dela-agent/sdk/contributions';
import { expect, it } from 'vitest';
import { backend } from './backend';
import { inbox, testMail } from './fixture';

it('通知只显示未读收件箱的主题和发件人，已读时间与本地删除跟随邮件缓存', async () => {
  const mail = testMail();
  inbox(mail);
  const host = backend(mail);
  const pull = () => host.provide!('notifications.pull', { force: false });
  expect(await host.provide!('account', undefined)).toBe('identity');
  const result = await pull();
  expect(result).toMatchObject([
    { id: '1', title: '考试', body: 'sender@example.com', params: { messageId: 1 }, readAt: null },
  ]);
  expect(JSON.stringify(result)).not.toContain('下周三测验');
  expect(mail.context.invalidate).not.toHaveBeenCalled();
  mail.db.prepare('UPDATE mail_messages SET seen=1').run();
  expect(await pull()).toMatchObject([{ readAt: '2026-09-13T01:00:00.000Z' }]);
  await host.call('deleteMessage', 1);
  expect(await pull()).toEqual([]);
  expect(mail.context.invalidate).toHaveBeenCalledOnce();
  await host.call('restoreMessage', 1);
  expect(await pull()).toHaveLength(1);
});

it('宿主专属通知接口不允许从前端调用', async () => {
  const host = backend(testMail());
  await expect(host.call('notifications.read', { id: null })).rejects.toThrow('未知的页面操作');
});

it('全局搜索仅读本地缓存，按原文匹配通配符，排除已删除邮件', async () => {
  const mail = testMail();
  inbox(mail);
  mail.db.prepare('UPDATE mail_accounts SET last_synced_at=NULL').run();
  mail.db
    .prepare(`INSERT INTO mail_messages(folder_id,uid,subject,sender_name,snippet,date)
    VALUES(1,2,'100%_!','教务老师','周末补课','2026-09-14T01:00:00.000Z')`)
    .run();
  const host = backend(mail);
  const search = async (query: string, limit = 10) =>
    searchHit
      .array()
      .max(limit)
      .parse(await host.provide!('search.query', { query, limit }));
  const recent = [{ id: '2', title: '100%_!', subtitle: '教务老师', params: { messageId: 2 } }];
  expect(await search('', 1)).toEqual(recent);
  for (const query of ['%', '_', '!', '100%_!', '老师', '周末'])
    expect(await search(query)).toEqual(recent);
  for (const query of ['考试', 'SENDER@', '测验'])
    expect(await search(query)).toEqual([
      { id: '1', title: '考试', subtitle: 'sender@example.com', params: { messageId: 1 } },
    ]);
  mail.db
    .prepare("UPDATE mail_messages SET subject=' ',sender_name=' ',snippet=' ' WHERE id=2")
    .run();
  expect(await search('', 1)).toEqual([
    { id: '2', title: '(无主题)', subtitle: null, params: { messageId: 2 } },
  ]);
  await host.call('deleteMessage', 2);
  expect(await search('周末')).toEqual([]);
  expect(await search('')).toHaveLength(1);
  expect(mail.context.secrets.get).not.toHaveBeenCalled();
  await expect(host.call('search.query', { query: '考试', limit: 1 })).rejects.toThrow(
    '未知的页面操作',
  );
  mail.db.prepare('DELETE FROM mail_accounts').run();
  expect(await search('')).toEqual([]);
});
