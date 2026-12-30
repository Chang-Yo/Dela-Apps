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

it('收藏和私信支持同源分页，取消收藏可遍历后续分页并拒绝越权分页地址', async () => {
  const { call, api, fetch } = setup();
  fetch
    .mockResolvedValueOnce(
      Response.json({
        user_bookmark_list: {
          bookmarks: [{ id: 1, topic_id: 10, title: '第一页' }],
          more_bookmarks_url: '/u/sample/bookmarks.json?page=1',
        },
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        user_bookmark_list: {
          bookmarks: [{ id: 2, topic_id: 20, title: '第二页' }],
          more_bookmarks_url: null,
        },
      }),
    );
  const firstBookmarks = await call('bookmarks', undefined);
  expect(firstBookmarks).toMatchObject({
    bookmarks: [{ id: 1, topicId: 10 }],
    moreUrl: '/u/sample/bookmarks.json?page=1',
  });
  expect(await call('bookmarks', { moreUrl: '/u/sample/bookmarks.json?page=1' })).toMatchObject({
    bookmarks: [{ id: 2, topicId: 20 }],
    moreUrl: null,
  });
  await expect(call('bookmarks', { moreUrl: '/u/other/bookmarks.json?page=1' })).rejects.toThrow();

  // 取消位于第二页的收藏
  fetch
    .mockResolvedValueOnce(
      Response.json({
        user_bookmark_list: {
          bookmarks: [{ id: 1, topic_id: 10, title: '第一页' }],
          more_bookmarks_url: '/u/sample/bookmarks.json?page=1',
        },
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        user_bookmark_list: {
          bookmarks: [{ id: 2, topic_id: 20, title: '第二页' }],
          more_bookmarks_url: null,
        },
      }),
    )
    .mockResolvedValueOnce(Response.json({}));
  expect(await api.setBookmarked(20, false)).toBe(false);
  expect(fetch.mock.calls.at(-1)?.[0]).toBe('https://shuiyuan.sjtu.edu.cn/bookmarks/2');

  // 私信分页与越权路径拒绝
  fetch.mockResolvedValueOnce(
    Response.json({
      topic_list: {
        topics: [{ id: 30, title: '私信一' }],
        more_topics_url: '/topics/private-messages/sample.json?page=1',
      },
    }),
  );
  expect(
    await call('messages', { moreUrl: '/topics/private-messages/sample.json?page=1' }),
  ).toMatchObject({ topics: [{ id: 30 }], moreUrl: '/topics/private-messages/sample.json?page=1' });
  await expect(
    call('messages', { moreUrl: '/topics/private-messages/other.json?page=1' }),
  ).rejects.toThrow();
  await expect(
    call('bookmarks', { moreUrl: '/u/%2e%2e/u/sample/bookmarks.json?page=1' }),
  ).rejects.toThrow();
});

it('取消收藏只删除 Topic 类型记录，并在游标循环或超出上限时报错而非假成功', async () => {
  const { api, fetch } = setup();
  fetch
    .mockResolvedValueOnce(
      Response.json({
        user_bookmark_list: {
          bookmarks: [
            { id: 8, bookmarkable_type: 'Post', bookmarkable_id: 999, topic_id: 5, title: '回帖' },
            { id: 9, bookmarkable_type: 'Topic', bookmarkable_id: 5, topic_id: 5, title: '主题' },
          ],
          more_bookmarks_url: null,
        },
      }),
    )
    .mockResolvedValueOnce(Response.json({}));
  expect(await api.setBookmarked(5, false)).toBe(false);
  expect(fetch.mock.calls.at(-1)?.[0]).toBe('https://shuiyuan.sjtu.edu.cn/bookmarks/9');

  fetch
    .mockResolvedValueOnce(
      Response.json({
        user_bookmark_list: {
          bookmarks: [],
          more_bookmarks_url: '/u/sample/bookmarks.json?page=1',
        },
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        user_bookmark_list: {
          bookmarks: [],
          more_bookmarks_url: '/u/sample/bookmarks.json?page=1',
        },
      }),
    );
  await expect(api.setBookmarked(5, false)).rejects.toThrow('分页异常');

  for (let i = 0; i < 20; i++) {
    fetch.mockResolvedValueOnce(
      Response.json({
        user_bookmark_list: {
          bookmarks: [],
          more_bookmarks_url: `/u/sample/bookmarks.json?page=${i + 1}`,
        },
      }),
    );
  }
  await expect(api.setBookmarked(5, false)).rejects.toThrow('收藏记录过多');
});

it('取消收藏优先匹配显式 Topic，忽略或拒绝歧义旧版无类型记录', async () => {
  const { api, fetch } = setup();
  // 同页：歧义旧记录在显式 Topic 之前，必须删除显式 Topic
  fetch
    .mockResolvedValueOnce(
      Response.json({
        user_bookmark_list: {
          bookmarks: [
            { id: 8, topic_id: 5, bookmarkable_id: 99, linked_post_number: 3, title: '旧歧义' },
            { id: 9, bookmarkable_type: 'Topic', bookmarkable_id: 5, topic_id: 5, title: '主题' },
          ],
          more_bookmarks_url: null,
        },
      }),
    )
    .mockResolvedValueOnce(Response.json({}));
  expect(await api.setBookmarked(5, false)).toBe(false);
  expect(fetch.mock.calls.at(-1)?.[0]).toBe('https://shuiyuan.sjtu.edu.cn/bookmarks/9');

  // 跨页：第一页只有歧义旧记录，第二页有显式 Topic，必须扫描到第二页并删除显式 Topic
  fetch
    .mockResolvedValueOnce(
      Response.json({
        user_bookmark_list: {
          bookmarks: [
            { id: 10, topic_id: 5, bookmarkable_id: 99, linked_post_number: 3, title: '旧歧义' },
          ],
          more_bookmarks_url: '/u/sample/bookmarks.json?page=2',
        },
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        user_bookmark_list: {
          bookmarks: [
            { id: 11, bookmarkable_type: 'Topic', bookmarkable_id: 5, topic_id: 5, title: '主题' },
          ],
          more_bookmarks_url: null,
        },
      }),
    )
    .mockResolvedValueOnce(Response.json({}));
  expect(await api.setBookmarked(5, false)).toBe(false);
  expect(fetch.mock.calls.at(-1)?.[0]).toBe('https://shuiyuan.sjtu.edu.cn/bookmarks/11');

  // 仅存在歧义旧记录时不得删除，应抛出明确错误
  const callsBefore = fetch.mock.calls.length;
  fetch.mockResolvedValueOnce(
    Response.json({
      user_bookmark_list: {
        bookmarks: [
          { id: 12, topic_id: 5, bookmarkable_id: 99, linked_post_number: 3, title: '旧歧义' },
        ],
        more_bookmarks_url: null,
      },
    }),
  );
  await expect(api.setBookmarked(5, false)).rejects.toThrow('类型不明');
  expect(fetch.mock.calls.length).toBe(callsBefore + 1);
});

it('分页地址拒绝反斜杠点段，且上传等待凭据期间解绑不会发出请求', async () => {
  const { api, context, fetch } = setup();
  await expect(api.bookmarks('/u/other/..\\sample/bookmarks.json')).rejects.toThrow('分页地址无效');
  await expect(api.messages('/topics/private-messages/other/..\\sample.json')).rejects.toThrow(
    '分页地址无效',
  );
  expect(fetch).not.toHaveBeenCalled();

  let releaseSecret!: (value: string | null) => void;
  let readStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    readStarted = resolve;
  });
  const stored = JSON.stringify({
    key: 'synthetic-key',
    clientId: 'test-client',
    username: 'sample',
    boundAt: '2026-12-01T00:00:00Z',
  });
  vi.mocked(context.secrets.get).mockImplementationOnce(() => {
    readStarted();
    return new Promise((resolve) => {
      releaseSecret = resolve;
    });
  });
  const uploadPromise = api.upload('a.png', Buffer.from('x').toString('base64'));
  await started;
  fetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
  expect(await api.unbind()).toBe(true);
  releaseSecret(stored);
  await expect(uploadPromise).rejects.toThrow();
  expect(fetch.mock.calls.some(([url]) => String(url).includes('/uploads.json'))).toBe(false);
});

it('同时缺少类型与 topic_id 的旧收藏不得仅凭 bookmarkable_id 删除', async () => {
  const { api, fetch } = setup();
  // 只有 bookmarkable_id=5 时拒绝删除，0 次 DELETE
  fetch.mockResolvedValueOnce(
    Response.json({
      user_bookmark_list: {
        bookmarks: [{ id: 8, bookmarkable_id: 5 }],
        more_bookmarks_url: null,
      },
    }),
  );
  await expect(api.setBookmarked(5, false)).rejects.toThrow('类型不明');
  expect(fetch).toHaveBeenCalledTimes(1);

  // 第 1 页无归属证据，第 2 页有显式 Topic -> 必须删除第 2 页显式 Topic
  fetch
    .mockResolvedValueOnce(
      Response.json({
        user_bookmark_list: {
          bookmarks: [{ id: 8, bookmarkable_id: 5 }],
          more_bookmarks_url: '/u/sample/bookmarks.json?page=2',
        },
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        user_bookmark_list: {
          bookmarks: [{ id: 9, bookmarkable_type: 'Topic', bookmarkable_id: 5, topic_id: 5 }],
          more_bookmarks_url: null,
        },
      }),
    )
    .mockResolvedValueOnce(Response.json({}));
  expect(await api.setBookmarked(5, false)).toBe(false);
  expect(fetch.mock.calls.at(-1)?.[0]).toBe('https://shuiyuan.sjtu.edu.cn/bookmarks/9');

  // 仅包含原始 topic_id=5（无冲突与楼层）时允许作为无歧义旧记录删除
  fetch
    .mockResolvedValueOnce(
      Response.json({
        user_bookmark_list: {
          bookmarks: [{ id: 10, topic_id: 5 }],
          more_bookmarks_url: null,
        },
      }),
    )
    .mockResolvedValueOnce(Response.json({}));
  expect(await api.setBookmarked(5, false)).toBe(false);
  expect(fetch.mock.calls.at(-1)?.[0]).toBe('https://shuiyuan.sjtu.edu.cn/bookmarks/10');
});

it('分页地址拒绝控制字符点段且保留合法中文标签，上传响应解析期间失效会中止', async () => {
  const { api, fetch } = setup();
  for (const bad of [
    '/u/other/.\t./sample/bookmarks.json',
    '/u/other/.\r./sample/bookmarks.json',
    '/u/other/.%09./sample/bookmarks.json',
  ]) {
    await expect(api.bookmarks(bad)).rejects.toThrow('分页地址无效');
  }
  for (const bad of [
    '/topics/private-messages/other/.\t./sample.json',
    '/topics/private-messages/other/.\r./sample.json',
    '/topics/private-messages/other/.%09./sample.json',
  ]) {
    await expect(api.messages(bad)).rejects.toThrow('分页地址无效');
  }
  expect(fetch).not.toHaveBeenCalled();

  fetch.mockResolvedValueOnce(Response.json({ topic_list: { topics: [], more_topics_url: null } }));
  expect(await api.topics({ kind: 'tag', tag: '精品' }, '/tag/精品.json?page=2')).toEqual({
    topics: [],
    moreUrl: null,
  });

  // response.json() 待决期间执行 unbind() 或 dispose() 必须中止
  for (const mode of ['unbind', 'dispose'] as const) {
    const f = setup();
    let resolveJson!: (value: unknown) => void;
    let jsonStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      jsonStarted = resolve;
    });
    f.fetch.mockImplementationOnce(async (input) => {
      if (String(input).includes('/uploads.json')) {
        return {
          ok: true,
          status: 200,
          json: () => {
            jsonStarted();
            return new Promise((resolve) => {
              resolveJson = resolve;
            });
          },
        } as unknown as Response;
      }
      return new Response(null, { status: 204 });
    });
    const pendingUpload = f.api.upload('late.png', Buffer.from('x').toString('base64'));
    await started;
    if (mode === 'unbind') {
      f.fetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
      expect(await f.api.unbind()).toBe(true);
    } else {
      await f.api.dispose();
    }
    resolveJson({ short_url: 'upload://late', url: '/uploads/late.png' });
    await expect(pendingUpload).rejects.toThrow();
  }
});

it('跨页同一收藏 ID 出现 Post 冲突或显式 Topic 主题冲突时拒绝删除', async () => {
  const { api, fetch } = setup();
  // 第 1 页无类型 topic_id=5，第 2 页同 id=8 明确为 Post -> 拒绝删除，0 次 DELETE
  fetch
    .mockResolvedValueOnce(
      Response.json({
        user_bookmark_list: {
          bookmarks: [{ id: 8, topic_id: 5 }],
          more_bookmarks_url: '/u/sample/bookmarks.json?page=2',
        },
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        user_bookmark_list: {
          bookmarks: [
            {
              id: 8,
              bookmarkable_type: 'Post',
              bookmarkable_id: 99,
              topic_id: 5,
              linked_post_number: 2,
            },
          ],
          more_bookmarks_url: null,
        },
      }),
    );
  await expect(api.setBookmarked(5, false)).rejects.toThrow('类型不明');
  expect(fetch).toHaveBeenCalledTimes(2);

  // 显式 Topic 但 bookmarkable_id=5 与 topic_id=7 冲突 -> 拒绝删除
  fetch.mockResolvedValueOnce(
    Response.json({
      user_bookmark_list: {
        bookmarks: [{ id: 9, bookmarkable_type: 'Topic', bookmarkable_id: 5, topic_id: 7 }],
        more_bookmarks_url: null,
      },
    }),
  );
  await expect(api.setBookmarked(5, false)).rejects.toThrow('类型不明');
  expect(fetch).toHaveBeenCalledTimes(3);

  // 显式 Topic 在第 1 页，同 id=8 的明确 Post 反证在第 2 页 -> 必须扫完全部页面后拒绝，0 DELETE
  fetch
    .mockResolvedValueOnce(
      Response.json({
        user_bookmark_list: {
          bookmarks: [{ id: 8, bookmarkable_type: 'Topic', bookmarkable_id: 5 }],
          more_bookmarks_url: '/u/sample/bookmarks.json?page=2',
        },
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        user_bookmark_list: {
          bookmarks: [
            {
              id: 8,
              bookmarkable_type: 'Post',
              bookmarkable_id: 99,
              topic_id: 5,
              linked_post_number: 2,
            },
          ],
          more_bookmarks_url: null,
        },
      }),
    );
  await expect(api.setBookmarked(5, false)).rejects.toThrow('类型不明');
  expect(fetch).toHaveBeenCalledTimes(5);

  // 旧候选在第 1 页，缺少 topic_id 但含 bookmarkable_id=99/楼层 2 的反证在第 2 页 -> 拒绝删除，0 DELETE
  fetch
    .mockResolvedValueOnce(
      Response.json({
        user_bookmark_list: {
          bookmarks: [{ id: 12, topic_id: 5 }],
          more_bookmarks_url: '/u/sample/bookmarks.json?page=2',
        },
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        user_bookmark_list: {
          bookmarks: [{ id: 12, bookmarkable_id: 99, linked_post_number: 2 }],
          more_bookmarks_url: null,
        },
      }),
    );
  await expect(api.setBookmarked(5, false)).rejects.toThrow('类型不明');
  expect(fetch).toHaveBeenCalledTimes(7);

  // Post 在第 1 页，同 id=13 显式 Topic 在第 2 页 -> 拒绝删除，0 DELETE
  fetch
    .mockResolvedValueOnce(
      Response.json({
        user_bookmark_list: {
          bookmarks: [
            {
              id: 13,
              bookmarkable_type: 'Post',
              bookmarkable_id: 99,
              topic_id: 5,
              linked_post_number: 2,
            },
          ],
          more_bookmarks_url: '/u/sample/bookmarks.json?page=2',
        },
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        user_bookmark_list: {
          bookmarks: [{ id: 13, bookmarkable_type: 'Topic', bookmarkable_id: 5 }],
          more_bookmarks_url: null,
        },
      }),
    );
  await expect(api.setBookmarked(5, false)).rejects.toThrow('类型不明');
  expect(fetch).toHaveBeenCalledTimes(9);
});
