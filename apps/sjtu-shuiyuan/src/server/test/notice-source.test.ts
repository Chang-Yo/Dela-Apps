import { notice } from '@dela-agent/sdk/contributions';
import { afterEach, expect, it, vi } from 'vitest';
import { setup } from './fixture';

afterEach(() => vi.unstubAllGlobals());

it('通知保留帖子定位、互动次数和站点已读时间', async () => {
  const { fetch, provide, call, context } = setup();
  const base = {
    id: 1,
    notification_type: 5,
    topic_id: 42,
    post_number: 8,
    created_at: '2026-09-17T00:00:00.000Z',
    fancy_title: '我的帖子',
    data: { display_username: '同学' },
  };
  fetch.mockResolvedValueOnce(
    Response.json({
      notifications: [
        base,
        {
          ...base,
          id: 2,
          notification_type: 19,
          topic_id: null,
          data: { display_username: '同学', count: 3, original_post_id: 15 },
        },
        { ...base, id: 3, notification_type: 1, read: true },
        { ...base, id: 4, notification_type: 6 },
        { ...base, id: 5, notification_type: 2 },
        { ...base, id: 6, topic_id: null },
      ],
    }),
  );
  await expect(call('notifications.pull', { force: true })).rejects.toThrow('未知');
  expect(await provide.account()).toBe('sample');
  expect(fetch).not.toHaveBeenCalled();
  const items = notice.array().parse(await provide['notifications.pull']());
  expect(items).toHaveLength(5);
  expect(items[0]).toMatchObject({
    id: '1',
    params: { topicId: 42, postNumber: 8 },
    readAt: null,
  });
  expect(items[1]).toMatchObject({
    id: '2',
    params: { postId: 15 },
    count: 3,
    body: '同学 赞了你的 3 个帖子',
  });
  expect(items[2]).toMatchObject({ id: '3', readAt: expect.any(String) });
  expect(items.slice(3).map((item) => item.id)).toEqual(['4', '5']);
  expect(context.refresh).not.toHaveBeenCalled();
});

it('在水源页面主动标记已读后通知宿主刷新', async () => {
  const { fetch, call, context } = setup();
  fetch.mockResolvedValueOnce(Response.json({ success: true }));
  await call('markNotificationsRead', undefined);
  expect(fetch.mock.calls[0]?.[1]).toMatchObject({ method: 'PUT' });
  expect(context.publish).toHaveBeenCalledWith('notificationsRead', { id: null });
  expect(context.refresh).toHaveBeenCalledWith('notifications');
});

it('支持按单条通知编号标为已读并发布对应事件', async () => {
  const { fetch, call, context } = setup();
  fetch.mockResolvedValueOnce(Response.json({ success: true }));
  await call('markNotificationsRead', { id: 88 });
  expect(fetch.mock.calls[0]?.[1]).toMatchObject({
    method: 'PUT',
    body: JSON.stringify({ id: 88 }),
  });
  expect(context.publish).toHaveBeenCalledWith('notificationsRead', { id: '88' });
  expect(context.refresh).toHaveBeenCalledWith('notifications');
  await expect(call('markNotificationsRead', {})).rejects.toThrow();
});

it('未连接时不联网', async () => {
  const { fetch, provide } = setup(false);
  expect(await provide.account()).toBeNull();
  expect(await provide['notifications.pull']()).toEqual([]);
  expect(fetch).not.toHaveBeenCalled();
});
