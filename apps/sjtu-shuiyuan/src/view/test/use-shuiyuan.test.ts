// @vitest-environment jsdom
import { QueryClient } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ShuiyuanPost, ShuiyuanTopicDetail } from '../../contract';

const api = vi.hoisted((): Record<string, (input: never) => Promise<unknown>> => ({}));
vi.mock('../bridge', () => ({
  shuiyuanClient: api,
  errorMessage: (error: unknown) => String(error),
}));
const toast = vi.hoisted(() => vi.fn());
vi.mock('../../../../../shared/feedback', () => ({ showToast: toast }));
import { loadMorePosts, loadPostWindow, setPostLiked, submitReply, topicOf } from '../use-shuiyuan';

function makePost(id: number, liked = false): ShuiyuanPost {
  return {
    id,
    postNumber: id,
    username: 'user',
    name: null,
    avatarTemplate: null,
    createdAt: '2026-01-01T00:00:00Z',
    cooked: '<p>楼层</p>',
    replyToPostNumber: null,
    likeCount: liked ? 1 : 0,
    liked,
    yours: false,
  };
}

function makeDetail(id: number, posts: ShuiyuanPost[]): ShuiyuanTopicDetail {
  return {
    id,
    title: `主题${id}`,
    categoryId: null,
    tags: [],
    postsCount: posts.length,
    highestPostNumber: posts.at(-1)?.postNumber ?? 0,
    likeCount: null,
    views: null,
    createdAt: '2026-01-01T00:00:00Z',
    lastPostedAt: null,
    closed: false,
    archetype: 'regular',
    bookmarked: false,
    stream: posts.map((p) => p.id),
    posts,
  };
}

const reading = { topicId: 1, postNumber: 35 };
let queryClient: QueryClient;

function openDeepLinked() {
  const all = Array.from({ length: 60 }, (_, index) => makePost(index + 1));
  queryClient.setQueryData(['shuiyuan', 'topic', 1, 35], {
    ...makeDetail(1, all.slice(29, 40)),
    stream: all.map((post) => post.id),
  });
}

beforeEach(() => {
  queryClient = new QueryClient();
  toast.mockClear();
  openDeepLinked();
});

describe('楼层分段加载', () => {
  beforeEach(() => {
    api.posts = async ({ postIds }: { postIds: number[] }) => postIds.map((id) => makePost(id));
  });

  it('深链进入后向下补楼取已加载段之后的楼层，而不是从首楼开始', async () => {
    const posts = vi.spyOn(api, 'posts');
    await loadMorePosts(queryClient, reading, 'after');
    expect(posts.mock.calls[0]?.[0]).toMatchObject({
      postIds: Array.from({ length: 20 }, (_, i) => 41 + i),
    });
    expect(topicOf(queryClient, reading)?.posts.map((post) => post.postNumber)).toEqual(
      Array.from({ length: 31 }, (_, i) => 30 + i),
    );
  });

  it('已加载段未到末尾时，新回复只登记进 stream，不跨断档追加', async () => {
    api.reply = async () => makePost(61);
    await submitReply(queryClient, reading, '回复');
    const detail = topicOf(queryClient, reading);
    expect(detail?.posts.at(-1)?.postNumber).toBe(40);
    expect(detail?.stream.at(-1)).toBe(61);
    expect(detail?.highestPostNumber).toBe(61);
  });

  it('跳楼请求期间离开帖子则丢弃返回的楼层段', async () => {
    let resolveTopic: (detail: ShuiyuanTopicDetail) => void = () => {};
    api.topic = () => new Promise((resolve) => (resolveTopic = resolve));
    const jumping = loadPostWindow(queryClient, reading, 55);
    queryClient.removeQueries({ queryKey: ['shuiyuan', 'topic', 1] });
    resolveTopic(makeDetail(1, [makePost(55)]));
    await jumping;
    expect(topicOf(queryClient, reading)).toBeUndefined();
  });
});

it('点赞失败只回滚本楼层，期间补进的楼层保留', async () => {
  let fail: (error: unknown) => void = () => {};
  api.setLiked = () => new Promise((_, reject) => (fail = reject));
  const liking = setPostLiked(queryClient, reading, 30, true);
  expect(topicOf(queryClient, reading)?.posts[0]).toMatchObject({ liked: true, likeCount: 1 });
  api.posts = async ({ postIds }: { postIds: number[] }) => postIds.map((id) => makePost(id));
  await loadMorePosts(queryClient, reading, 'after');
  fail(new Error('network down'));
  await liking;
  const posts = topicOf(queryClient, reading)?.posts ?? [];
  expect(posts).toHaveLength(31);
  expect(posts[0]).toMatchObject({ liked: false, likeCount: 0 });
  expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: '点赞失败' }));
});

it('并发跳楼时旧响应不会覆盖新目标窗口，失败返回 false', async () => {
  let resolveFirst: (detail: ShuiyuanTopicDetail) => void = () => {};
  let resolveSecond: (detail: ShuiyuanTopicDetail) => void = () => {};
  let calls = 0;
  api.topic = () =>
    new Promise((resolve) => {
      calls += 1;
      if (calls === 1) resolveFirst = resolve;
      else resolveSecond = resolve;
    });
  const first = loadPostWindow(queryClient, reading, 10);
  const second = loadPostWindow(queryClient, reading, 50);
  resolveSecond(makeDetail(1, [makePost(50)]));
  expect(await second).toBe(true);
  resolveFirst(makeDetail(1, [makePost(10)]));
  expect(await first).toBe(false);
  expect(topicOf(queryClient, reading)?.posts.map((p) => p.postNumber)).toEqual([50]);

  api.topic = async () => {
    throw new Error('jump failed');
  };
  expect(await loadPostWindow(queryClient, reading, 5)).toBe(false);
});

it('补楼按 post.id 去重并从 stream 裁剪确认缺失的已删楼层', async () => {
  const detail = topicOf(queryClient, reading)!;
  queryClient.setQueryData(['shuiyuan', 'topic', 1, 35], {
    ...detail,
    stream: [30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42],
  });
  api.posts = async () => [makePost(40), makePost(42)];
  await loadMorePosts(queryClient, reading, 'after');
  const next = topicOf(queryClient, reading)!;
  expect(next.posts.filter((p) => p.id === 40)).toHaveLength(1);
  expect(next.stream).not.toContain(41);
  expect(next.stream).toContain(42);
});

it('跳楼与补楼交叉时丢弃旧补楼（两种先后顺序），重开同一主题时丢弃旧跳楼', async () => {
  let resolveMore: (posts: ShuiyuanPost[]) => void = () => {};
  let resolveJump: (detail: ShuiyuanTopicDetail) => void = () => {};
  api.posts = () => new Promise((resolve) => (resolveMore = resolve));
  api.topic = () => new Promise((resolve) => (resolveJump = resolve));
  const more = loadMorePosts(queryClient, reading, 'after');
  const jump = loadPostWindow(queryClient, reading, 55);
  resolveJump(makeDetail(1, [makePost(55)]));
  expect(await jump).toBe(true);
  resolveMore([makePost(41), makePost(42)]);
  await more;
  expect(topicOf(queryClient, reading)?.posts.map((p) => p.postNumber)).toEqual([55]);

  // 跳楼先发起 -> 补楼后从旧窗口发起 -> 跳楼先提交 -> 旧补楼后返回：必须丢弃以免产生断档
  let resolveJumpFirst: (detail: ShuiyuanTopicDetail) => void = () => {};
  let resolveMoreSecond: (posts: ShuiyuanPost[]) => void = () => {};
  api.topic = () => new Promise((resolve) => (resolveJumpFirst = resolve));
  api.posts = () => new Promise((resolve) => (resolveMoreSecond = resolve));
  const jumpFirst = loadPostWindow(queryClient, reading, 100);
  const moreSecond = loadMorePosts(queryClient, reading, 'after');
  resolveJumpFirst(makeDetail(1, [makePost(100)]));
  expect(await jumpFirst).toBe(true);
  resolveMoreSecond([makePost(21), makePost(22)]);
  await moreSecond;
  expect(topicOf(queryClient, reading)?.posts.map((p) => p.postNumber)).toEqual([100]);

  // 发起跳楼 -> 移除并重新写入查询缓存 -> 旧跳楼返回必须丢弃
  let resolveLateJump: (detail: ShuiyuanTopicDetail) => void = () => {};
  api.topic = () => new Promise((resolve) => (resolveLateJump = resolve));
  const staleJump = loadPostWindow(queryClient, reading, 80);
  queryClient.removeQueries({ queryKey: ['shuiyuan', 'topic', 1, 35], exact: true });
  queryClient.setQueryData(['shuiyuan', 'topic', 1, 35], makeDetail(1, [makePost(1)]));
  resolveLateJump(makeDetail(1, [makePost(80)]));
  expect(await staleJump).toBe(false);
  expect(topicOf(queryClient, reading)?.posts.map((p) => p.postNumber)).toEqual([1]);
});

it('补楼对同一响应内的重复 post.id 也进行去重', async () => {
  const detail = topicOf(queryClient, reading)!;
  queryClient.setQueryData(['shuiyuan', 'topic', 1, 35], {
    ...detail,
    stream: [...detail.stream.slice(0, 40), 41],
  });
  api.posts = async () => [makePost(41), makePost(41)];
  await loadMorePosts(queryClient, reading, 'after');
  expect(topicOf(queryClient, reading)?.posts.filter((p) => p.id === 41)).toHaveLength(1);
});
