import { useEffect } from 'react';
import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
} from '@tanstack/react-query';
import { shuiyuanClient, errorMessage } from './bridge';
import { showToast } from '../../../../shared/feedback';
import {
  type ShuiyuanFeed,
  type ShuiyuanNotificationItem,
  type ShuiyuanPost,
  type ShuiyuanTopicDetail,
  type ShuiyuanTopicPage,
} from '../contract';
import {
  markTopicRead,
  openTopic,
  useShuiyuan,
  getSessionEpoch,
  isCurrentSession,
  type ListSelection,
  type Reading,
} from './store';

export { shuiyuanClient };

/** 读取失败时保留错误状态供页面展示重试出口，不伪装成未绑定。 */
export function useShuiyuanState() {
  return useQuery({
    queryKey: ['shuiyuan', 'state'],
    queryFn: async () => {
      try {
        return await shuiyuanClient.state();
      } catch (error) {
        showToast({
          tone: 'danger',
          title: '水源状态加载失败',
          description: errorMessage(error),
        });
        throw error;
      }
    },
  });
}

export function useSiteStructure() {
  return (
    useQuery({
      queryKey: ['shuiyuan', 'siteStructure'],
      queryFn: () => shuiyuanClient.siteStructure(),
      staleTime: Infinity,
    }).data ?? null
  );
}

export function useCounts() {
  return (
    useQuery({ queryKey: ['shuiyuan', 'counts'], queryFn: () => shuiyuanClient.counts() }).data ??
    null
  );
}

export type FeedSelection = ShuiyuanFeed | { kind: 'messages' };

export function listKey(list: ListSelection) {
  return list.kind === 'bookmarks' || list.kind === 'notifications'
    ? ['shuiyuan', list.kind]
    : ['shuiyuan', 'feed', list];
}

function nextUniqueCursor(
  lastPage: { moreUrl: string | null },
  allPages: ReadonlyArray<{ moreUrl: string | null }>,
): string | undefined {
  if (!lastPage.moreUrl) return undefined;
  for (let i = 0; i < allPages.length - 1; i++) {
    if (allPages[i]?.moreUrl === lastPage.moreUrl) return undefined;
  }
  return lastPage.moreUrl;
}

const MAX_KNOWN_BOOKMARKS = 512;
const bookmarkSeq = new WeakMap<QueryClient, number>();
const knownTopicBookmarks = new WeakMap<
  QueryClient,
  Map<number, { bookmarked: boolean; epoch: number; seq: number }>
>();
const lastAuthoritativeTopicSeq = new WeakMap<
  QueryClient,
  Map<number, { epoch: number; seq: number }>
>();

function recordAuthoritativeTopicSeq(
  queryClient: QueryClient,
  topicId: number,
  epoch: number,
  seq: number,
) {
  if (!isCurrentSession(epoch)) return;
  let map = lastAuthoritativeTopicSeq.get(queryClient);
  if (!map) {
    map = new Map();
    lastAuthoritativeTopicSeq.set(queryClient, map);
  }
  map.delete(topicId);
  map.set(topicId, { epoch, seq });
  while (map.size > MAX_KNOWN_BOOKMARKS) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function currentBookmarkSeq(queryClient: QueryClient): number {
  return bookmarkSeq.get(queryClient) ?? 0;
}

function nextBookmarkSeq(queryClient: QueryClient): number {
  const next = currentBookmarkSeq(queryClient) + 1;
  bookmarkSeq.set(queryClient, next);
  return next;
}

const bookmarkSubscribedClients = new WeakSet<QueryClient>();
const normalizingBookmarks = new WeakSet<QueryClient>();

function normalizeFeedPages(
  queryClient: QueryClient,
  data: InfiniteData<ShuiyuanTopicPage>,
): InfiniteData<ShuiyuanTopicPage> | null {
  const map = knownTopicBookmarks.get(queryClient);
  if (!map || map.size === 0 || !data?.pages) return null;
  const epoch = getSessionEpoch();
  let changed = false;
  const pages = data.pages.map((page) => {
    if (!page?.topics) return page;
    let pageChanged = false;
    const topics = page.topics.map((topic) => {
      const known = map.get(topic.id);
      if (!known) return topic;
      if (known.epoch !== epoch) {
        map.delete(topic.id);
        return topic;
      }
      if (known.bookmarked === topic.bookmarked) return topic;
      pageChanged = true;
      return { ...topic, bookmarked: known.bookmarked };
    });
    if (!pageChanged) return page;
    changed = true;
    return { ...page, topics };
  });
  return changed ? { ...data, pages } : null;
}

function ensureBookmarkCacheGuard(queryClient: QueryClient): void {
  if (bookmarkSubscribedClients.has(queryClient)) return;
  bookmarkSubscribedClients.add(queryClient);
  queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== 'updated' || normalizingBookmarks.has(queryClient)) return;
    const key = event.query.queryKey;
    if (key[0] !== 'shuiyuan') return;
    if (key[1] === 'feed') {
      const data = event.query.state.data as InfiniteData<ShuiyuanTopicPage> | undefined;
      if (!data) return;
      const normalized = normalizeFeedPages(queryClient, data);
      if (!normalized) return;
      normalizingBookmarks.add(queryClient);
      try {
        queryClient.setQueryData(key, normalized);
      } finally {
        normalizingBookmarks.delete(queryClient);
      }
      return;
    }
    if (key[1] === 'topic') {
      const detail = event.query.state.data as ShuiyuanTopicDetail | undefined;
      if (!detail) return;
      const map = knownTopicBookmarks.get(queryClient);
      const known = map?.get(detail.id);
      if (!known) return;
      if (known.epoch !== getSessionEpoch()) {
        map?.delete(detail.id);
        return;
      }
      if (known.bookmarked === detail.bookmarked) return;
      normalizingBookmarks.add(queryClient);
      try {
        queryClient.setQueryData<ShuiyuanTopicDetail>(key, {
          ...detail,
          bookmarked: known.bookmarked,
        });
      } finally {
        normalizingBookmarks.delete(queryClient);
      }
    }
  });
}

function recordKnownBookmarkAt(
  queryClient: QueryClient,
  topicId: number,
  bookmarked: boolean,
  epoch: number,
  seq: number,
) {
  if (!isCurrentSession(epoch)) return;
  ensureBookmarkCacheGuard(queryClient);
  let map = knownTopicBookmarks.get(queryClient);
  if (!map) {
    map = new Map();
    knownTopicBookmarks.set(queryClient, map);
  }
  map.delete(topicId);
  map.set(topicId, { bookmarked, epoch, seq });
  while (map.size > MAX_KNOWN_BOOKMARKS) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function syncFeedCaches(queryClient: QueryClient, topicId: number, bookmarked: boolean) {
  queryClient.setQueriesData<InfiniteData<ShuiyuanTopicPage>>(
    { queryKey: ['shuiyuan', 'feed'] },
    (data) => {
      if (!data) return undefined;
      let changed = false;
      const pages = data.pages.map((page) => {
        if (!page?.topics) return page;
        let pageChanged = false;
        const topics = page.topics.map((topic) => {
          if (topic.id !== topicId || topic.bookmarked === bookmarked) return topic;
          pageChanged = true;
          return { ...topic, bookmarked };
        });
        if (!pageChanged) return page;
        changed = true;
        return { ...page, topics };
      });
      return changed ? { ...data, pages } : undefined;
    },
  );
}

function applyKnownBookmarks(
  queryClient: QueryClient,
  page: ShuiyuanTopicPage,
  startedSeq: number,
  startedEpoch: number,
): ShuiyuanTopicPage {
  if (!isCurrentSession(startedEpoch)) return page;
  const map = knownTopicBookmarks.get(queryClient);
  let changed = false;
  const topics = page.topics.map((topic) => {
    const known = map?.get(topic.id);
    if (known && known.epoch === startedEpoch && known.seq > startedSeq) {
      if (known.bookmarked === topic.bookmarked) return topic;
      changed = true;
      return { ...topic, bookmarked: known.bookmarked };
    }
    recordKnownBookmarkAt(queryClient, topic.id, topic.bookmarked, startedEpoch, startedSeq);
    if (known && known.epoch === startedEpoch && known.bookmarked !== topic.bookmarked) {
      syncFeedCaches(queryClient, topic.id, topic.bookmarked);
    }
    syncTopicDetailCaches(queryClient, topic.id, topic.bookmarked);
    return topic;
  });
  return changed ? { ...page, topics } : page;
}

// 列表只在切换或刷新时重读：返回信息流时保留已加载的页与滚动位置。
export function useFeed(list: FeedSelection) {
  const queryClient = useQueryClient();
  ensureBookmarkCacheGuard(queryClient);
  return useInfiniteQuery({
    queryKey: listKey(list),
    queryFn: async ({ pageParam }) => {
      const startedEpoch = getSessionEpoch();
      const startedSeq = nextBookmarkSeq(queryClient);
      const page =
        list.kind === 'messages'
          ? await shuiyuanClient.messages(pageParam)
          : await shuiyuanClient.topics({ feed: list, moreUrl: pageParam });
      return applyKnownBookmarks(queryClient, page, startedSeq, startedEpoch);
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: nextUniqueCursor,
    staleTime: Infinity,
  });
}

export function useBookmarks() {
  return useInfiniteQuery({
    queryKey: ['shuiyuan', 'bookmarks'],
    queryFn: ({ pageParam }) => shuiyuanClient.bookmarks(pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: nextUniqueCursor,
    staleTime: Infinity,
  });
}

export function useNotifications() {
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: ['shuiyuan', 'notifications'],
    queryFn: async () => {
      const items = await shuiyuanClient.notifications();
      void queryClient.invalidateQueries({ queryKey: ['shuiyuan', 'counts'] });
      return items;
    },
    staleTime: Infinity,
  });
}

export function useSelectList() {
  const queryClient = useQueryClient();
  return (list: ListSelection) => {
    void queryClient.resetQueries({ queryKey: listKey(list), exact: true });
    useShuiyuan.setState({ list });
  };
}

export function useMarkNotificationsRead() {
  const queryClient = useQueryClient();
  const key = ['shuiyuan', 'notifications'];
  return async (id?: number) => {
    queryClient.setQueryData<ShuiyuanNotificationItem[]>(key, (items) =>
      items?.map((item) => (id === undefined || item.id === id ? { ...item, read: true } : item)),
    );
    try {
      await shuiyuanClient.markNotificationsRead(id);
      void queryClient.invalidateQueries({ queryKey: ['shuiyuan', 'counts'] });
    } catch (error) {
      void queryClient.invalidateQueries({ queryKey: key });
      showToast({
        tone: 'danger',
        title: id === undefined ? '全部标为已读失败' : '标记已读失败',
        description: errorMessage(error),
      });
    }
  };
}

export function openPost(postId: number): void {
  void shuiyuanClient.locatePost(postId).then(
    (link) => openTopic(link.topicId, link.postNumber),
    (error: unknown) =>
      showToast({ tone: 'danger', title: '打开帖子失败', description: errorMessage(error) }),
  );
}

function topicKey(reading: Reading) {
  return ['shuiyuan', 'topic', reading.topicId, reading.postNumber];
}

function readingEpochKey(reading: Reading) {
  return `${reading.topicId}:${reading.postNumber ?? ''}`;
}

const topicJumpSeq = new WeakMap<QueryClient, Map<string, number>>();
const topicWindowVersion = new WeakMap<QueryClient, Map<string, number>>();

function getCounter(
  store: WeakMap<QueryClient, Map<string, number>>,
  queryClient: QueryClient,
  reading: Reading,
): number {
  return store.get(queryClient)?.get(readingEpochKey(reading)) ?? 0;
}

function bumpCounter(
  store: WeakMap<QueryClient, Map<string, number>>,
  queryClient: QueryClient,
  reading: Reading,
): number {
  let map = store.get(queryClient);
  if (!map) {
    map = new Map();
    store.set(queryClient, map);
  }
  const key = readingEpochKey(reading);
  const next = (map.get(key) ?? 0) + 1;
  map.set(key, next);
  return next;
}

export function invalidateTopicReading(queryClient: QueryClient, reading: Reading): void {
  bumpCounter(topicJumpSeq, queryClient, reading);
  bumpCounter(topicWindowVersion, queryClient, reading);
}

export function cancelPendingJump(queryClient: QueryClient, reading: Reading): void {
  bumpCounter(topicJumpSeq, queryClient, reading);
}

export function topicWindowVersionOf(queryClient: QueryClient, reading: Reading): number {
  return getCounter(topicWindowVersion, queryClient, reading);
}

function syncTopicDetailCaches(queryClient: QueryClient, topicId: number, bookmarked: boolean) {
  queryClient.setQueriesData<ShuiyuanTopicDetail>(
    { queryKey: ['shuiyuan', 'topic', topicId] },
    (detail) =>
      detail && detail.bookmarked !== bookmarked ? { ...detail, bookmarked } : undefined,
  );
}

function setFeedBookmarked(
  queryClient: QueryClient,
  topicId: number,
  bookmarked: boolean,
  epoch = getSessionEpoch(),
  seq = nextBookmarkSeq(queryClient),
) {
  if (!isCurrentSession(epoch)) return;
  recordKnownBookmarkAt(queryClient, topicId, bookmarked, epoch, seq);
  syncFeedCaches(queryClient, topicId, bookmarked);
  syncTopicDetailCaches(queryClient, topicId, bookmarked);
}

// 每次打开都重读；阅读期间的补楼、跳楼、回复与点赞直接改写这份缓存，关闭即丢弃。
export function useTopic(reading: Reading) {
  const queryClient = useQueryClient();
  ensureBookmarkCacheGuard(queryClient);
  const query = useQuery({
    queryKey: topicKey(reading),
    queryFn: async () => {
      const startedEpoch = getSessionEpoch();
      const startedSeq = nextBookmarkSeq(queryClient);
      bumpCounter(topicJumpSeq, queryClient, reading);
      bumpCounter(topicWindowVersion, queryClient, reading);
      const detail = await shuiyuanClient.topic({
        id: reading.topicId,
        postNumber: reading.postNumber ?? undefined,
      });
      if (!isCurrentSession(startedEpoch)) return detail;
      const lastAuth = lastAuthoritativeTopicSeq.get(queryClient)?.get(detail.id);
      if (lastAuth && lastAuth.epoch === startedEpoch && lastAuth.seq > startedSeq) {
        const known = knownTopicBookmarks.get(queryClient)?.get(detail.id);
        return known && known.epoch === startedEpoch && known.bookmarked !== detail.bookmarked
          ? { ...detail, bookmarked: known.bookmarked }
          : detail;
      }
      recordAuthoritativeTopicSeq(queryClient, detail.id, startedEpoch, startedSeq);
      setFeedBookmarked(queryClient, detail.id, detail.bookmarked, startedEpoch);
      return detail;
    },
    staleTime: Infinity,
    gcTime: 0,
  });
  const detail = query.data;
  useEffect(() => {
    if (!detail) return;
    markTopicRead(detail.id, detail.lastPostedAt || detail.createdAt || new Date().toISOString());
  }, [detail]);
  return query;
}

export function topicOf(queryClient: QueryClient, reading: Reading) {
  return queryClient.getQueryData<ShuiyuanTopicDetail>(topicKey(reading));
}

function updateTopic(
  queryClient: QueryClient,
  reading: Reading,
  change: (detail: ShuiyuanTopicDetail) => ShuiyuanTopicDetail,
) {
  queryClient.setQueryData<ShuiyuanTopicDetail>(
    topicKey(reading),
    (detail) => detail && change(detail),
  );
}

/** 已加载楼层在 stream 中的首尾下标：深链或跳转后，已加载段可能位于 stream 中部。 */
export function loadedSpan(detail: ShuiyuanTopicDetail): { first: number; last: number } {
  const loaded = new Set(detail.posts.map((post) => post.id));
  return {
    first: detail.stream.findIndex((id) => loaded.has(id)),
    last: detail.stream.findLastIndex((id) => loaded.has(id)),
  };
}

export async function loadMorePosts(
  queryClient: QueryClient,
  reading: Reading,
  direction: 'before' | 'after',
  targetPostNumber?: number,
): Promise<void> {
  const detail = topicOf(queryClient, reading);
  if (!detail || detail.stream.length === 0) return;
  const { first, last } = loadedSpan(detail);
  let postIds: number[];
  if (first < 0 || last < 0) {
    if (direction === 'before') return;
    const target = targetPostNumber ?? reading.postNumber;
    const estimatedIndex =
      target && target > 1
        ? detail.highestPostNumber > detail.stream.length
          ? Math.floor(((target - 1) * detail.stream.length) / detail.highestPostNumber)
          : target - 1
        : 0;
    const start = Math.max(0, Math.min(estimatedIndex, detail.stream.length - 20));
    postIds = detail.stream.slice(start, start + 20);
  } else {
    postIds =
      direction === 'after'
        ? detail.stream.slice(last + 1, last + 21)
        : detail.stream.slice(Math.max(0, first - 20), Math.max(0, first));
  }
  if (postIds.length === 0) return;
  const winVer = getCounter(topicWindowVersion, queryClient, reading);
  try {
    const posts = await shuiyuanClient.posts({ topicId: detail.id, postIds });
    if (getCounter(topicWindowVersion, queryClient, reading) !== winVer) return;
    const foundIds = new Set(posts.map((post) => post.id));
    const missingIds = new Set(postIds.filter((id) => !foundIds.has(id)));
    if (posts.length === 0 && missingIds.size === 0) return;
    updateTopic(queryClient, reading, (current) => {
      if (current.id !== detail.id) return current;
      const existingIds = new Set(current.posts.map((post) => post.id));
      const additions: ShuiyuanPost[] = [];
      for (const post of posts) {
        if (existingIds.has(post.id)) continue;
        existingIds.add(post.id);
        additions.push(post);
      }
      const nextStream =
        missingIds.size > 0 ? current.stream.filter((id) => !missingIds.has(id)) : current.stream;
      const streamChanged = nextStream.length !== current.stream.length;
      if (additions.length === 0 && !streamChanged) return current;
      return {
        ...current,
        stream: streamChanged ? nextStream : current.stream,
        posts:
          additions.length > 0
            ? [...current.posts, ...additions].sort((a, b) => a.postNumber - b.postNumber)
            : current.posts,
      };
    });
  } catch (error) {
    showToast({ tone: 'danger', title: '加载更多失败', description: errorMessage(error) });
  }
}

/** 以目标楼层附近的一段整体替换：合并会让已加载段在 stream 中断档，前后补楼无法续接。 */
export async function loadPostWindow(
  queryClient: QueryClient,
  reading: Reading,
  postNumber: number,
): Promise<boolean> {
  const beforeEntry = queryClient
    .getQueryCache()
    .find({ queryKey: topicKey(reading), exact: true });
  const seq = bumpCounter(topicJumpSeq, queryClient, reading);
  try {
    const detail = await shuiyuanClient.topic({ id: reading.topicId, postNumber });
    if (getCounter(topicJumpSeq, queryClient, reading) !== seq) return false;
    const currentEntry = queryClient
      .getQueryCache()
      .find({ queryKey: topicKey(reading), exact: true });
    if (!beforeEntry || currentEntry !== beforeEntry || !topicOf(queryClient, reading)) {
      return false;
    }
    // 仅在跳楼真正提交新窗口时推进 windowVersion，使此前（含跳楼等待期间）从旧窗口发出的补楼全部失效。
    bumpCounter(topicWindowVersion, queryClient, reading);
    updateTopic(queryClient, reading, () => detail);
    return true;
  } catch (error) {
    if (getCounter(topicJumpSeq, queryClient, reading) !== seq) return false;
    showToast({ tone: 'danger', title: '跳转楼层失败', description: errorMessage(error) });
    return false;
  }
}

export async function submitReply(
  queryClient: QueryClient,
  reading: Reading,
  raw: string,
  replyToPostNumber?: number,
): Promise<number> {
  const epoch = getSessionEpoch();
  const post = await shuiyuanClient.reply({ topicId: reading.topicId, raw, replyToPostNumber });
  if (!isCurrentSession(epoch)) return post.postNumber;
  // 已加载段没到末尾时只登记进 stream，由向下补楼按序加载，避免新楼跨过未加载的断档；按 ID 去重防止重开快照重复插入。
  updateTopic(queryClient, reading, (detail) => {
    const atEnd = loadedSpan(detail).last === detail.stream.length - 1;
    const nextStream = detail.stream.includes(post.id)
      ? detail.stream
      : [...detail.stream, post.id];
    const nextPosts = !atEnd
      ? detail.posts
      : detail.posts.some((item) => item.id === post.id)
        ? detail.posts.map((item) => (item.id === post.id ? post : item))
        : [...detail.posts, post].sort((a, b) => a.postNumber - b.postNumber);
    return {
      ...detail,
      highestPostNumber: Math.max(detail.highestPostNumber, post.postNumber),
      posts: nextPosts,
      stream: nextStream,
    };
  });
  return post.postNumber;
}

/** 站点限制：API Key 无法取消已点的赞。失败时只还原这一楼。 */
export async function setPostLiked(
  queryClient: QueryClient,
  reading: Reading,
  postId: number,
  liked: boolean,
): Promise<void> {
  const before = topicOf(queryClient, reading)?.posts.find((post) => post.id === postId);
  if (!before) return;
  const replace = (next: ShuiyuanPost) =>
    updateTopic(queryClient, reading, (detail) => ({
      ...detail,
      posts: detail.posts.map((post) => (post.id === postId ? next : post)),
    }));
  replace({ ...before, liked, likeCount: Math.max(0, (before.likeCount ?? 0) + (liked ? 1 : -1)) });
  try {
    await shuiyuanClient.setLiked({ postId, liked });
  } catch (error) {
    showToast({ tone: 'danger', title: '点赞失败', description: errorMessage(error) });
    replace(before);
  }
}

export function useToggleBookmark() {
  const queryClient = useQueryClient();
  ensureBookmarkCacheGuard(queryClient);
  return async (topicId: number, current: boolean) => {
    const epoch = getSessionEpoch();
    const apply = (bookmarked: boolean) => {
      if (!isCurrentSession(epoch)) return;
      const seq = nextBookmarkSeq(queryClient);
      recordAuthoritativeTopicSeq(queryClient, topicId, epoch, seq);
      setFeedBookmarked(queryClient, topicId, bookmarked, epoch, seq);
    };
    apply(!current);
    try {
      const next = await shuiyuanClient.setBookmarked({ topicId, on: !current });
      if (!isCurrentSession(epoch)) return;
      apply(next);
      void queryClient.invalidateQueries({ queryKey: ['shuiyuan', 'bookmarks'] });
    } catch (error) {
      if (!isCurrentSession(epoch)) return;
      showToast({ tone: 'danger', title: '收藏失败', description: errorMessage(error) });
      apply(current);
    }
  };
}
