import { afterEach, expect, it, vi } from 'vitest';
import { setup } from './fixture';

afterEach(() => vi.unstubAllGlobals());

it('搜索使用字符串页码续页，并且禁止任意地址用作分页', async () => {
  const { api, fetch } = setup();
  fetch
    .mockResolvedValueOnce(
      Response.json({
        topics: [{ id: 9, title: '选课' }],
        posts: [{ topic_id: 9, blurb: '攻略' }],
        grouped_search_result: { more_full_page_results: true },
      }),
    )
    .mockResolvedValueOnce(Response.json({ topics: [{ id: 10, title: '宿舍' }] }));
  const feed = { kind: 'search', query: '选课' };
  const first = await api.topics(feed);
  expect(first.topics[0]).toMatchObject({ id: 9, excerpt: '攻略' });
  expect((await api.topics(feed, first.moreUrl)).topics[0]?.id).toBe(10);
  expect(fetch.mock.calls[1]?.[0]).toBe(
    'https://shuiyuan.sjtu.edu.cn/search.json?q=' + encodeURIComponent('选课') + '&page=2',
  );
  for (const url of [
    '//example.com',
    '/session/current.json',
    '/notifications',
    'https://example.com/',
  ]) {
    await expect(api.topics({ kind: 'latest' }, url)).rejects.toThrow();
  }
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('私信跳转用主题编号，回复、收藏和点赞都由独立的页面调用触发', async () => {
  const { call, fetch } = setup();
  const post = { id: 982, topic_id: 42, post_number: 2, username: 'sample', cooked: '<p>样例</p>' };
  fetch
    .mockResolvedValueOnce(Response.json(post))
    .mockResolvedValueOnce(Response.json(post))
    .mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(Response.json({}));
  expect(await call('message', { to: ['student'], title: '样例', raw: '正文' })).toBe(42);
  expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toMatchObject({
    archetype: 'private_message',
    target_usernames: ['student'],
  });
  expect(await call('reply', { topicId: 42, raw: '样例', replyToPostNumber: 1 })).toMatchObject({
    id: 982,
  });
  expect(JSON.parse(String(fetch.mock.calls[1]?.[1]?.body))).toMatchObject({
    topic_id: 42,
    reply_to_post_number: 1,
  });
  expect(await call('setBookmarked', { topicId: 42, on: true })).toBe(true);
  await call('setLiked', { postId: 982, liked: true });
  expect(
    fetch.mock.calls.every(([, opts]) => opts?.method === 'POST' && opts.redirect === 'error'),
  ).toBe(true);
});

it('分类树在后台缓存，可定位子分类并按标签浏览', async () => {
  const { api, fetch } = setup();
  fetch
    .mockResolvedValueOnce(
      Response.json({
        categories: [{ id: 8, slug: 'course', name: '选课', parent_category_id: 2 }],
        custom_emoji: [{ name: '1', url: '/1.png' }],
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        topic_list: { topics: [{ id: 12, title: '帖子', tags: [{ name: '分享' }] }] },
      }),
    );
  expect((await api.siteStructure()).categories[0]?.parentId).toBe(2);
  expect((await api.topics({ kind: 'category', categoryId: 8 })).topics[0]?.tags).toEqual(['分享']);
  expect(fetch.mock.calls[1]?.[0]).toBe('https://shuiyuan.sjtu.edu.cn/c/course/8.json');
  expect(fetch).toHaveBeenCalledTimes(2);
});
