import { notice } from '@dela-agent/sdk/contributions';
import { afterEach, expect, it, vi } from 'vitest';
import { setup } from './fixture';

afterEach(() => vi.unstubAllGlobals());

it('通知按主题聚合点赞，保留合并点赞的帖子定位，单独标识提及、私信和站点已读时间', async () => {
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
  expect(await provide('account', {})).toBe('sample');
  expect(fetch).not.toHaveBeenCalled();
  const items = notice.array().parse(await provide('notifications.pull', { force: true }));
  expect(items).toHaveLength(5);
  expect(items[0]).toMatchObject({
    id: '1',
    category: 'like',
    group: 'topic:42',
    params: { topicId: 42, postNumber: 8 },
    readAt: null,
  });
  expect(items[1]).toMatchObject({
    id: '2',
    category: 'like',
    params: { postId: 15 },
    count: 3,
    body: '同学 赞了你的 3 个帖子',
  });
  expect(items[1]).not.toHaveProperty('group');
  expect(items[2]).toMatchObject({ id: '3', category: 'mention', readAt: expect.any(String) });
  expect(items[3]?.category).toBe('message');
  expect(items[4]?.category).toBe('reply');
  expect(context.invalidate).not.toHaveBeenCalled();
});

it('宿主单条已读只更新该通知，全部已读需要显式传入 null', async () => {
  const { fetch, provide, context } = setup();
  fetch
    .mockResolvedValueOnce(Response.json({ success: true }))
    .mockResolvedValueOnce(Response.json({ success: true }));
  await expect(provide('notifications.read', {})).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
  await provide('notifications.read', { id: '23' });
  expect(fetch.mock.calls[0]?.[1]).toMatchObject({ method: 'PUT', body: '{"id":23}' });
  expect(context.publish).toHaveBeenCalledWith('notificationsRead', { id: '23' });
  await provide('notifications.read', { id: null });
  expect(fetch.mock.calls[1]?.[1]?.body).toBeUndefined();
  expect(context.invalidate).not.toHaveBeenCalled();
});

it('未连接时不联网', async () => {
  const { fetch, provide } = setup(false);
  expect(await provide('account', {})).toBeNull();
  expect(await provide('notifications.pull', { force: true })).toEqual([]);
  expect(fetch).not.toHaveBeenCalled();
});
