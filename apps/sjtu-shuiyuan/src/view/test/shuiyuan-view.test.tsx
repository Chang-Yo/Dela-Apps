// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MEDIA_RELEASED_ERROR_MESSAGE,
  type ShuiyuanBookmarkPage,
  type ShuiyuanNotificationItem,
  type ShuiyuanPost,
  type ShuiyuanState,
  type ShuiyuanTopicDetail,
  type ShuiyuanTopicPage,
} from '../../contract';
import { clearSession, saveDraft, useShuiyuan } from '../store';

const api = vi.hoisted(() => ({
  state: vi.fn<() => Promise<ShuiyuanState>>(),
  siteStructure: vi.fn(async () => ({ categories: [], tags: [], customEmoji: [] })),
  counts: vi.fn(async () => ({ notifications: 1, messages: 0 })),
  topics: vi.fn<(input: { feed: unknown; moreUrl?: string }) => Promise<ShuiyuanTopicPage>>(),
  topic: vi.fn<() => Promise<ShuiyuanTopicDetail>>(),
  posts: vi.fn<(input: { topicId: number; postIds: number[] }) => Promise<ShuiyuanPost[]>>(
    async () => [],
  ),
  bookmarks: vi.fn<(moreUrl?: string) => Promise<ShuiyuanBookmarkPage>>(),
  messages: vi.fn<(moreUrl?: string) => Promise<ShuiyuanTopicPage>>(),
  notifications: vi.fn<() => Promise<ShuiyuanNotificationItem[]>>(),
  markNotificationsRead: vi.fn<(id?: number) => Promise<void>>(async () => {}),
  setBookmarked: vi.fn(async () => true),
  setLiked: vi.fn(async () => {}),
  reply: vi.fn(),
  upload: vi.fn(),
  openInBrowser: vi.fn(async () => {}),
  openExternal: vi.fn(async () => {}),
  media: vi.fn<(url: string) => Promise<string | null>>(async () => null),
  projects: vi.fn(async () => []),
  exportToProject: vi.fn(async () => null),
  startAuth: vi.fn(async () => {}),
  bind: vi.fn(),
  unbind: vi.fn(async () => true),
  locatePost: vi.fn(),
}));

vi.mock('../bridge', () => ({
  shuiyuanClient: api,
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
}));
vi.mock('../../../../../shared/feedback', () => ({
  showToast: vi.fn(),
}));

import { ShuiyuanView } from '../ShuiyuanView';
import { TextEditor } from '../ComposerEditor';
import { ReplyComposer } from '../ReplyComposer';
import { handleMediaReleased, ShuiyuanImage } from '../ShuiyuanHtmlBody';
import { undo } from '@codemirror/commands';
import { EditorView } from '@codemirror/view';

class MockIntersectionObserver {
  callback: IntersectionObserverCallback;
  static instances: MockIntersectionObserver[] = [];
  constructor(callback: IntersectionObserverCallback) {
    this.callback = callback;
    MockIntersectionObserver.instances.push(this);
  }
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
}

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

async function waitFor<T>(fn: () => T | null | undefined | false, timeoutMs = 1000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error('等待条件超时');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

function render(node: React.ReactNode) {
  act(() => {
    root.render(<QueryClientProvider client={queryClient}>{node}</QueryClientProvider>);
  });
}

const originalScrollIntoView = Element.prototype.scrollIntoView;

beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  MockIntersectionObserver.instances = [];
  vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
  });
  useShuiyuan.setState(useShuiyuan.getInitialState(), true);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  Object.values(api).forEach((fn) => fn.mockReset());
  api.siteStructure.mockResolvedValue({ categories: [], tags: [], customEmoji: [] });
  api.counts.mockResolvedValue({ notifications: 1, messages: 0 });
  api.topics.mockResolvedValue({ topics: [], moreUrl: null });
  api.markNotificationsRead.mockResolvedValue(undefined);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  Element.prototype.scrollIntoView = originalScrollIntoView;
  vi.unstubAllGlobals();
});

describe('ShuiyuanView 状态与交互', () => {
  it('宿主读取 state 失败时显示重试告警而非伪装成未绑定页', async () => {
    api.state.mockRejectedValueOnce(new Error('宿主通信失败')).mockResolvedValueOnce({
      connected: false,
      username: null,
      boundAt: null,
    });
    render(<ShuiyuanView />);
    const alert = await waitFor(() => container.querySelector('[role="alert"]'));
    expect(alert.textContent).toContain('宿主通信失败');
    const retry = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('重试'),
    );
    expect(retry).toBeTruthy();
    await act(async () => {
      retry!.click();
    });
    await waitFor(() => container.textContent?.includes('连接水源社区'));
    expect(container.textContent).toContain('连接水源社区');
  });

  it('本地凭据损坏时展示明确重连提示', async () => {
    api.state.mockResolvedValueOnce({
      connected: false,
      username: null,
      boundAt: null,
      corrupted: true,
    });
    render(<ShuiyuanView />);
    const alert = await waitFor(() => container.querySelector('[role="alert"]'));
    expect(container.textContent).toContain('连接水源社区');
    expect(alert.textContent).toContain('损坏');
  });

  it('信息流真实跨两页按 topic.id 去重且遇重复游标停止请求，阅读器收藏用 Bookmark 且错误可重试', async () => {
    api.state.mockResolvedValue({
      connected: true,
      username: 'sample',
      boundAt: '2026-12-01T00:00:00Z',
    });
    const makeTopic = (id: number, title: string) => ({
      id,
      title,
      excerpt: null,
      categoryId: null,
      tags: [],
      postsCount: 2,
      views: 10,
      likeCount: 1,
      createdAt: '2026-12-01T00:00:00Z',
      lastPostedAt: '2026-12-01T00:00:00Z',
      pinned: false,
      closed: false,
      bookmarked: false,
      archetype: 'regular',
      lastPosterUsername: 'sample',
      authorUsername: 'sample',
      authorAvatarTemplate: null,
    });
    const dup = makeTopic(42, '重复主题');
    api.topics
      .mockResolvedValueOnce({ topics: [dup], moreUrl: '/latest.json?page=1' })
      .mockResolvedValueOnce({
        topics: [dup, makeTopic(43, '第二页主题')],
        moreUrl: '/latest.json?page=1',
      });
    render(<ShuiyuanView />);
    const observer = await waitFor(() => MockIntersectionObserver.instances.at(-1));
    await act(async () => {
      observer.callback(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        observer as unknown as IntersectionObserver,
      );
    });
    await waitFor(() => container.textContent?.includes('第二页主题'));
    const cards = Array.from(
      container.querySelectorAll('button[data-slot="card-interactive"]'),
    ).filter((el) => el.getAttribute('aria-label')?.includes('重复主题'));
    expect(cards).toHaveLength(1);
    expect(api.topics).toHaveBeenCalledTimes(2);
    // 重复游标已被检测并停止：继续触发观察器也不会再发第 3 页
    const observerAfterDup = MockIntersectionObserver.instances.at(-1);
    if (observerAfterDup) {
      await act(async () => {
        observerAfterDup.callback(
          [{ isIntersecting: true } as IntersectionObserverEntry],
          observerAfterDup as unknown as IntersectionObserver,
        );
      });
    }
    expect(api.topics).toHaveBeenCalledTimes(2);

    // 打开阅读页先失败 -> 支持重试 -> 成功后收藏按钮为 Bookmark 图标而非 Heart
    api.topic.mockRejectedValueOnce(new Error('加载超时')).mockResolvedValueOnce({
      id: 42,
      title: '重复主题',
      categoryId: null,
      tags: [],
      postsCount: 1,
      highestPostNumber: 1,
      likeCount: 0,
      views: 10,
      createdAt: '2026-12-01T00:00:00Z',
      lastPostedAt: '2026-12-01T00:00:00Z',
      closed: false,
      archetype: 'regular',
      bookmarked: true,
      stream: [1],
      posts: [
        {
          id: 1,
          postNumber: 1,
          username: 'alice',
          name: null,
          avatarTemplate: null,
          createdAt: '2026-12-01T00:00:00Z',
          cooked: '<p>正文</p>',
          replyToPostNumber: null,
          likeCount: 0,
          liked: false,
          yours: false,
        },
      ],
    });
    act(() => {
      useShuiyuan.setState({ reading: { topicId: 42, postNumber: null } });
    });
    const alert = await waitFor(() => container.querySelector('[role="alert"]'));
    expect(alert.textContent).toContain('加载超时');
    const retry = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('重试'),
    );
    expect(retry).toBeTruthy();
    await act(async () => {
      retry!.click();
    });
    const bookmarkBtn = await waitFor(() =>
      container.querySelector('button[aria-label="取消收藏"]'),
    );
    expect(bookmarkBtn.getAttribute('aria-pressed')).toBe('true');
    expect(bookmarkBtn.querySelector('svg.lucide-bookmark')).toBeTruthy();
    expect(bookmarkBtn.querySelector('svg.lucide-heart')).toBeNull();
  });

  it('点击未读通知仅将该条通知标为已读', async () => {
    api.state.mockResolvedValue({
      connected: true,
      username: 'sample',
      boundAt: '2026-12-01T00:00:00Z',
    });
    api.notifications.mockResolvedValueOnce([
      {
        id: 77,
        type: 2,
        count: 1,
        read: false,
        highPriority: false,
        createdAt: '2026-12-01T00:00:00Z',
        topicId: 42,
        postNumber: 3,
        fancyTitle: '通知主题',
        displayUsername: 'bob',
        originalPostId: null,
      },
    ]);
    api.topic.mockResolvedValueOnce({
      id: 42,
      title: '通知主题',
      categoryId: null,
      tags: [],
      postsCount: 1,
      highestPostNumber: 1,
      likeCount: 0,
      views: 1,
      createdAt: '2026-12-01T00:00:00Z',
      lastPostedAt: '2026-12-01T00:00:00Z',
      closed: false,
      archetype: 'regular',
      bookmarked: false,
      stream: [1],
      posts: [],
    });
    useShuiyuan.setState({ list: { kind: 'notifications' } });
    render(<ShuiyuanView />);
    const card = await waitFor(() =>
      Array.from(container.querySelectorAll('button[data-slot="card-interactive"]')).find((el) =>
        el.getAttribute('aria-label')?.includes('通知主题'),
      ),
    );
    await act(async () => {
      (card as HTMLElement).click();
    });
    await waitFor(() => api.markNotificationsRead.mock.calls.length > 0);
    expect(api.markNotificationsRead).toHaveBeenCalledWith(77);
  });

  it('信息流次页失败点重试仅重试下一页而非重刷首页', async () => {
    api.state.mockResolvedValue({
      connected: true,
      username: 'sample',
      boundAt: '2026-12-01T00:00:00Z',
    });
    const makeTopic = (id: number) => ({
      id,
      title: `主题 ${id}`,
      excerpt: null,
      categoryId: null,
      tags: [],
      postsCount: 1,
      views: 1,
      likeCount: 0,
      createdAt: '2026-12-01T00:00:00Z',
      lastPostedAt: '2026-12-01T00:00:00Z',
      pinned: false,
      closed: false,
      bookmarked: false,
      archetype: 'regular',
      lastPosterUsername: 'sample',
      authorUsername: 'sample',
      authorAvatarTemplate: null,
    });
    api.topics
      .mockResolvedValueOnce({ topics: [makeTopic(1)], moreUrl: '/latest.json?page=1' })
      .mockRejectedValueOnce(new Error('次页超时'))
      .mockResolvedValueOnce({ topics: [makeTopic(2)], moreUrl: null });

    render(<ShuiyuanView />);
    const observer = await waitFor(() => MockIntersectionObserver.instances.at(-1));
    await act(async () => {
      observer.callback(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        observer as unknown as IntersectionObserver,
      );
    });
    const alert = await waitFor(() => container.querySelector('[role="alert"]'));
    expect(alert.textContent).toContain('次页超时');
    const retry = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('重试'),
    );
    await act(async () => {
      retry!.click();
    });
    await waitFor(() => container.textContent?.includes('主题 2'));
    expect(api.topics).toHaveBeenCalledTimes(3);
    expect(api.topics.mock.calls[2]?.[0]).toMatchObject({ moreUrl: '/latest.json?page=1' });
    expect(container.textContent).toContain('主题 2');
  });
});

describe('TextEditor', () => {
  it('变更 placeholderText、ariaLabel 或 extensions 时不销毁重建 EditorView 且扩展生效', () => {
    const extA = EditorView.contentAttributes.of({ 'data-ext': 'a' });
    const extB = EditorView.contentAttributes.of({ 'data-ext': 'b' });
    render(
      <TextEditor
        ariaLabel="标签一"
        extensions={extA}
        onChange={() => {}}
        placeholderText="占位一"
        value="保留内容"
      />,
    );
    const firstDom = container.querySelector<HTMLElement>('.cm-editor')!;
    const firstView = EditorView.findFromDOM(firstDom);
    expect(firstView).toBeTruthy();
    expect(firstView?.contentDOM.getAttribute('data-ext')).toBe('a');

    render(
      <TextEditor
        ariaLabel="标签二"
        extensions={extB}
        onChange={() => {}}
        placeholderText="占位二"
        value="保留内容"
      />,
    );
    const secondDom = container.querySelector<HTMLElement>('.cm-editor')!;
    const secondView = EditorView.findFromDOM(secondDom);
    expect(secondView).toBe(firstView);
    expect(secondView?.contentDOM.getAttribute('aria-label')).toBe('标签二');
    expect(secondView?.contentDOM.getAttribute('data-ext')).toBe('b');
  });

  it('ReplyComposer 上传途中离帖卸载会回写草稿清除残留占位', async () => {
    let resolveUpload!: (value: {
      shortUrl: string;
      url: string;
      originalFilename: string;
      width: number;
      height: number;
    }) => void;
    api.upload.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveUpload = resolve;
        }),
    );
    saveDraft(10, { text: 'draft' });
    render(
      <ReplyComposer
        topicId={10}
        onChange={(text) => saveDraft(10, { text })}
        onClearReplyTarget={() => {}}
        onClose={() => {}}
        onSubmit={async () => {}}
        placeholder="回复…"
        replyTarget={null}
        submitLabel="发布回复"
        value={useShuiyuan.getState().drafts[10]?.text ?? ''}
      />,
    );
    const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const file = new File(['png-bytes'], 'leave.png', { type: 'image/png' });
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await waitFor(() => api.upload.mock.calls.length === 1);
    act(() => {
      root.render(<div />);
    });
    await act(async () => {
      resolveUpload({
        shortUrl: 'upload://leave.png',
        url: '/uploads/leave.png',
        originalFilename: 'leave.png',
        width: 100,
        height: 100,
      });
    });
    await waitFor(() =>
      (useShuiyuan.getState().drafts[10]?.text ?? '').includes('upload://leave.png'),
    );
    expect(useShuiyuan.getState().drafts[10]?.text).toContain(
      '![leave|100x100](upload://leave.png)',
    );
    expect(useShuiyuan.getState().drafts[10]?.text).not.toContain('[上传中：');
  });

  it('ReplyComposer 上传途中切换回复目标不销毁视图且仍替换占位为附件 Markdown', async () => {
    let resolveUpload!: (value: {
      shortUrl: string;
      url: string;
      originalFilename: string;
      width: number;
      height: number;
    }) => void;
    api.upload.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveUpload = resolve;
        }),
    );

    let draft = '';
    const rerenderComposer = (
      replyTarget: { postNumber: number; username: string } | null,
      placeholder: string,
    ) => {
      render(
        <ReplyComposer
          topicId={11}
          onChange={(next) => {
            draft = next;
            rerenderComposer(replyTarget, placeholder);
          }}
          onClearReplyTarget={() => {}}
          onClose={() => {}}
          onSubmit={async () => {}}
          placeholder={placeholder}
          replyTarget={replyTarget}
          submitLabel="发布回复"
          value={draft}
        />,
      );
    };

    rerenderComposer(null, '回复…');
    const initialView = EditorView.findFromDOM(container.querySelector<HTMLElement>('.cm-editor')!);
    expect(initialView).toBeTruthy();

    const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const file = new File(['png-bytes'], 'shot.png', { type: 'image/png' });
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await waitFor(() => api.upload.mock.calls.length === 1);
    expect(draft).toContain('[上传中：shot.png…]');

    // 上传未完成时切换回复目标与占位文本
    rerenderComposer({ postNumber: 3, username: 'alice' }, '回复 @alice…');
    const midView = EditorView.findFromDOM(container.querySelector<HTMLElement>('.cm-editor')!);
    expect(midView).toBe(initialView);

    await act(async () => {
      resolveUpload({
        shortUrl: 'upload://shot.png',
        url: '/uploads/shot.png',
        originalFilename: 'shot.png',
        width: 320,
        height: 240,
      });
    });
    await waitFor(() => draft.includes('upload://shot.png'));
    expect(draft).toContain('![shot|320x240](upload://shot.png)');
    expect(draft).not.toContain('上传中');
  });

  it('整批楼层均已删除时裁剪 stream 并重建观察器自动续读后续楼层', async () => {
    api.state.mockResolvedValue({
      connected: true,
      username: 'sample',
      boundAt: '2026-12-01T00:00:00Z',
    });
    const stream = Array.from({ length: 22 }, (_, i) => i + 1);
    api.topic.mockResolvedValueOnce({
      id: 55,
      title: '空段测试',
      categoryId: null,
      tags: [],
      postsCount: 2,
      highestPostNumber: 22,
      likeCount: 0,
      views: 1,
      createdAt: '2026-12-01T00:00:00Z',
      lastPostedAt: '2026-12-01T00:00:00Z',
      closed: false,
      archetype: 'regular',
      bookmarked: false,
      stream,
      posts: [
        {
          id: 1,
          postNumber: 1,
          username: 'alice',
          name: null,
          avatarTemplate: null,
          createdAt: '2026-12-01T00:00:00Z',
          cooked: '<p>首楼</p>',
          replyToPostNumber: null,
          likeCount: 0,
          liked: false,
          yours: false,
        },
      ],
    });
    api.posts.mockResolvedValueOnce([]).mockResolvedValueOnce([
      {
        id: 22,
        postNumber: 22,
        username: 'bob',
        name: null,
        avatarTemplate: null,
        createdAt: '2026-12-01T00:00:00Z',
        cooked: '<p>第二十二楼</p>',
        replyToPostNumber: null,
        likeCount: 0,
        liked: false,
        yours: false,
      },
    ] as never);

    useShuiyuan.setState({ reading: { topicId: 55, postNumber: null } });
    render(<ShuiyuanView />);
    await waitFor(() => container.textContent?.includes('首楼'));
    const firstObserver = await waitFor(() => MockIntersectionObserver.instances.at(-1));
    await act(async () => {
      firstObserver.callback(
        [
          {
            isIntersecting: true,
            target: document.createElement('div'),
          } as unknown as IntersectionObserverEntry,
        ],
        firstObserver as unknown as IntersectionObserver,
      );
    });
    await waitFor(() => api.posts.mock.calls.length === 1);
    const secondObserver = await waitFor(() => {
      const latest = MockIntersectionObserver.instances.at(-1);
      return latest && latest !== firstObserver ? latest : null;
    });
    await act(async () => {
      secondObserver.callback(
        [
          {
            isIntersecting: true,
            target: document.createElement('div'),
          } as unknown as IntersectionObserverEntry,
        ],
        secondObserver as unknown as IntersectionObserver,
      );
    });
    await waitFor(() => container.textContent?.includes('第二十二楼'));
    expect(api.posts).toHaveBeenCalledTimes(2);
  });

  it('mediaReleased 清除缓存句柄，且 dela-resource 图片失败时自动失效并重试一次', async () => {
    const url = 'https://shuiyuan.s3.jcloud.sjtu.edu.cn/original/evicted.png';
    queryClient.setQueryData(['shuiyuan', 'media', url], 'dela-resource://stale-1');
    handleMediaReleased(queryClient, {
      id: 'res-1',
      url: 'dela-resource://stale-1',
      sourceUrl: url,
    });
    expect(queryClient.getQueryData(['shuiyuan', 'media', url])).toBeUndefined();

    api.media
      .mockResolvedValueOnce('dela-resource://stale-2')
      .mockResolvedValueOnce('dela-resource://fresh-3');
    render(<ShuiyuanImage alt="图" src={url} />);
    const observer = await waitFor(() => MockIntersectionObserver.instances.at(-1));
    await act(async () => {
      observer.callback(
        [
          {
            isIntersecting: true,
            target: container.querySelector('img')!,
          } as unknown as IntersectionObserverEntry,
        ],
        observer as unknown as IntersectionObserver,
      );
    });
    const img = await waitFor(() => {
      const el = container.querySelector('img');
      return el?.getAttribute('src') === 'dela-resource://stale-2' ? el : null;
    });
    await act(async () => {
      img.dispatchEvent(new Event('error'));
    });
    await waitFor(() => img.getAttribute('src') === 'dela-resource://fresh-3');
    expect(api.media).toHaveBeenCalledTimes(2);
  });

  it('旧补楼待决时跳楼到新窗口，新窗口观察器立即可续读后续楼层', async () => {
    api.state.mockResolvedValue({
      connected: true,
      username: 'sample',
      boundAt: '2026-12-01T00:00:00Z',
    });
    const makePost = (n: number, cooked = `<p>楼层 ${n}</p>`) => ({
      id: n,
      postNumber: n,
      username: 'alice',
      name: null,
      avatarTemplate: null,
      createdAt: '2026-12-01T00:00:00Z',
      cooked,
      replyToPostNumber: null,
      likeCount: 0,
      liked: false,
      yours: false,
    });
    const stream = Array.from({ length: 61 }, (_, i) => i + 1);
    const quoteHtml =
      '<p><a href="https://shuiyuan.sjtu.edu.cn/t/topic/60/5">跳到第5楼</a></p><p>第41楼</p>';
    api.topic
      .mockResolvedValueOnce({
        id: 60,
        title: '跳楼不阻塞',
        categoryId: null,
        tags: [],
        postsCount: 61,
        highestPostNumber: 61,
        likeCount: 0,
        views: 1,
        createdAt: '2026-12-01T00:00:00Z',
        lastPostedAt: '2026-12-01T00:00:00Z',
        closed: false,
        archetype: 'regular',
        bookmarked: false,
        stream,
        posts: [makePost(40), makePost(41, quoteHtml)],
      })
      .mockResolvedValueOnce({
        id: 60,
        title: '跳楼不阻塞',
        categoryId: null,
        tags: [],
        postsCount: 61,
        highestPostNumber: 61,
        likeCount: 0,
        views: 1,
        createdAt: '2026-12-01T00:00:00Z',
        lastPostedAt: '2026-12-01T00:00:00Z',
        closed: false,
        archetype: 'regular',
        bookmarked: false,
        stream,
        posts: [makePost(5)],
      });
    let resolveOldLoad!: (value: never[]) => void;
    api.posts
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveOldLoad = resolve as (value: never[]) => void;
          }),
      )
      .mockResolvedValueOnce([makePost(6)] as never);

    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;
    useShuiyuan.setState({ reading: { topicId: 60, postNumber: 40 } });
    render(<ShuiyuanView />);
    await waitFor(() => container.textContent?.includes('第41楼'));

    const oldObserver = await waitFor(() => MockIntersectionObserver.instances.at(-1));
    await act(async () => {
      oldObserver.callback(
        [
          {
            isIntersecting: true,
            target:
              container.querySelectorAll('[aria-hidden="true"]')[0] ??
              document.createElement('div'),
          } as unknown as IntersectionObserverEntry,
        ],
        oldObserver as unknown as IntersectionObserver,
      );
    });
    await waitFor(() => api.posts.mock.calls.length === 1);

    // 跳转到第 5 楼（经由帖内链接不可达时触发 loadPostWindow）
    const link = await waitFor(() => container.querySelector<HTMLAnchorElement>('a[data-link]'));
    await act(async () => {
      link.click();
    });
    await waitFor(
      () => container.textContent?.includes('楼层 5') && !container.textContent?.includes('第41楼'),
    );

    const newObserver = await waitFor(() => {
      const latest = MockIntersectionObserver.instances.at(-1);
      return latest && latest !== oldObserver ? latest : null;
    });
    await act(async () => {
      newObserver.callback(
        [
          {
            isIntersecting: true,
            target: document.createElement('div'),
          } as unknown as IntersectionObserverEntry,
        ],
        newObserver as unknown as IntersectionObserver,
      );
    });
    await waitFor(() => api.posts.mock.calls.length === 2);
    await act(async () => {
      resolveOldLoad([]);
    });
    await waitFor(() => container.textContent?.includes('楼层 6'));
  });

  it('上传完成前卸载并重开同一主题，发送按钮仍禁用且不可提交占位文本', async () => {
    let resolveUpload!: (value: {
      shortUrl: string;
      url: string;
      originalFilename: string;
      width: number;
      height: number;
    }) => void;
    api.upload.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveUpload = resolve;
        }),
    );
    const onSubmit = vi.fn(async () => {});
    const ComposerHarness = () => {
      const text = useShuiyuan((s) => s.drafts[77]?.text ?? '');
      return (
        <ReplyComposer
          topicId={77}
          onChange={(next) => saveDraft(77, { text: next })}
          onClearReplyTarget={() => {}}
          onClose={() => {}}
          onSubmit={onSubmit}
          placeholder="回复…"
          replyTarget={null}
          submitLabel="发布回复"
          value={text}
        />
      );
    };
    const mount = () => render(<ComposerHarness />);
    mount();
    const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const file = new File(['png-bytes'], 'pending.png', { type: 'image/png' });
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await waitFor(() => api.upload.mock.calls.length === 1);
    act(() => {
      root.render(<div />);
    });
    mount();
    const sendButton = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('发布回复'),
    )!;
    expect(sendButton.disabled).toBe(true);
    await act(async () => {
      sendButton.click();
    });
    expect(onSubmit).not.toHaveBeenCalled();
    await act(async () => {
      resolveUpload({
        shortUrl: 'upload://pending.png',
        url: '/uploads/pending.png',
        originalFilename: 'pending.png',
        width: 100,
        height: 100,
      });
    });
    await waitFor(() => !sendButton.disabled);
  });

  it('迟到的 mediaReleased 不删除新句柄缓存，且 video source 非冒泡 error 会重试一次', async () => {
    const url = 'https://shuiyuan.s3.jcloud.sjtu.edu.cn/original/race.mp4';
    queryClient.setQueryData(['shuiyuan', 'media', url], 'dela-resource://fresh-B');
    handleMediaReleased(queryClient, {
      id: 'res-A',
      url: 'dela-resource://stale-A',
      sourceUrl: url,
    });
    expect(queryClient.getQueryData(['shuiyuan', 'media', url])).toBe('dela-resource://fresh-B');

    const { ShuiyuanHtmlBody } = await import('../ShuiyuanHtmlBody');
    const sourceUrl = 'https://shuiyuan.s3.jcloud.sjtu.edu.cn/original/race-source.mp4';
    const loadSpy = vi.fn();
    Object.defineProperty(HTMLMediaElement.prototype, 'load', {
      value: loadSpy,
      configurable: true,
    });
    api.media
      .mockResolvedValueOnce('dela-resource://source-1')
      .mockResolvedValueOnce('dela-resource://source-2');
    render(
      <ShuiyuanHtmlBody html={`<video><source src="${sourceUrl}" type="video/mp4"></video>`} />,
    );
    const observer = await waitFor(() => MockIntersectionObserver.instances.at(-1));
    const video = container.querySelector('video')!;
    await act(async () => {
      observer.callback(
        [
          {
            isIntersecting: true,
            target: video,
          } as unknown as IntersectionObserverEntry,
        ],
        observer as unknown as IntersectionObserver,
      );
    });
    const source = await waitFor(() => {
      const el = container.querySelector('source');
      return el?.getAttribute('src') === 'dela-resource://source-1' ? el : null;
    });
    await act(async () => {
      source.dispatchEvent(new Event('error', { bubbles: false }));
    });
    await waitFor(() => source.getAttribute('src') === 'dela-resource://source-2');
    expect(api.media).toHaveBeenCalledTimes(2);
  });

  it('切换信息流时旧列表翻页待决不会阻塞新列表加载下一页', async () => {
    api.state.mockResolvedValue({
      connected: true,
      username: 'sample',
      boundAt: '2026-12-01T00:00:00Z',
    });
    const makeTopic = (id: number, title: string) => ({
      id,
      title,
      excerpt: null,
      categoryId: null,
      tags: [],
      postsCount: 2,
      views: 1,
      likeCount: 0,
      createdAt: '2026-12-01T00:00:00Z',
      lastPostedAt: '2026-12-01T00:00:00Z',
      pinned: false,
      closed: false,
      archetype: 'regular',
      bookmarked: false,
      authorUsername: 'alice',
      authorAvatarTemplate: null,
      lastPosterUsername: 'alice',
    });
    let resolveLatestPage2!: (value: ShuiyuanTopicPage) => void;
    api.topics.mockImplementation(async ({ feed, moreUrl }) => {
      const f = feed as { kind: string };
      if (f.kind === 'latest' && !moreUrl) {
        return { topics: [makeTopic(1, '最新1')], moreUrl: '/latest.json?page=2' };
      }
      if (f.kind === 'latest' && moreUrl) {
        return new Promise((resolve) => {
          resolveLatestPage2 = resolve;
        });
      }
      if (f.kind === 'featured' && !moreUrl) {
        return { topics: [makeTopic(2, '精品1')], moreUrl: '/tag/featured.json?page=2' };
      }
      return { topics: [makeTopic(3, '精品2')], moreUrl: null };
    });

    useShuiyuan.setState({ list: { kind: 'latest' }, reading: null });
    render(<ShuiyuanView />);
    await waitFor(() => container.textContent?.includes('最新1'));
    const obs1 = await waitFor(() => MockIntersectionObserver.instances.at(-1));
    await act(async () => {
      obs1.callback(
        [
          {
            isIntersecting: true,
            target: document.createElement('div'),
          } as unknown as IntersectionObserverEntry,
        ],
        obs1 as unknown as IntersectionObserver,
      );
    });
    await waitFor(() => typeof resolveLatestPage2 === 'function');

    await act(async () => {
      useShuiyuan.setState({ list: { kind: 'featured' } });
    });
    await waitFor(() => container.textContent?.includes('精品1'));
    const obs2 = await waitFor(() => {
      const latest = MockIntersectionObserver.instances.at(-1);
      return latest && latest !== obs1 ? latest : null;
    });
    await act(async () => {
      obs2.callback(
        [
          {
            isIntersecting: true,
            target: document.createElement('div'),
          } as unknown as IntersectionObserverEntry,
        ],
        obs2 as unknown as IntersectionObserver,
      );
    });
    await waitFor(() => container.textContent?.includes('精品2'));
    await act(async () => {
      resolveLatestPage2({ topics: [], moreUrl: null });
    });
  });

  it('本地跳楼会取消待决的远程跳楼，避免旧响应覆盖当前楼层', async () => {
    api.state.mockResolvedValue({
      connected: true,
      username: 'sample',
      boundAt: '2026-12-01T00:00:00Z',
    });
    const makePost = (n: number, cooked = `<p>p${n}</p>`) => ({
      id: n,
      postNumber: n,
      username: 'alice',
      name: null,
      avatarTemplate: null,
      createdAt: '2026-12-01T00:00:00Z',
      cooked,
      replyToPostNumber: null,
      likeCount: 0,
      liked: false,
      yours: false,
    });
    const initial: ShuiyuanTopicDetail = {
      id: 88,
      title: '本地取消远程',
      categoryId: null,
      tags: [],
      postsCount: 100,
      highestPostNumber: 100,
      likeCount: 0,
      views: 1,
      createdAt: '2026-12-01T00:00:00Z',
      lastPostedAt: '2026-12-01T00:00:00Z',
      closed: false,
      archetype: 'regular',
      bookmarked: false,
      stream: Array.from({ length: 100 }, (_, i) => i + 1),
      posts: [
        makePost(90, '<p><a href="https://shuiyuan.sjtu.edu.cn/t/topic/88/5">跳远程5楼</a></p>'),
        makePost(91),
        makePost(92, '<p><a href="https://shuiyuan.sjtu.edu.cn/t/topic/88/90">跳本地90楼</a></p>'),
      ],
    };
    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;
    let resolveRemote!: (value: ShuiyuanTopicDetail) => void;
    api.topic.mockResolvedValueOnce(initial).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRemote = resolve;
        }),
    );
    useShuiyuan.setState({ reading: { topicId: 88, postNumber: null } });
    render(<ShuiyuanView />);
    await waitFor(() => container.textContent?.includes('跳远程5楼'));
    const links = Array.from(container.querySelectorAll<HTMLAnchorElement>('a[data-link]'));
    const remoteLink = links.find((a) => a.textContent?.includes('跳远程5楼'))!;
    const localLink = links.find((a) => a.textContent?.includes('跳本地90楼'))!;
    await act(async () => {
      remoteLink.click();
    });
    await waitFor(() => typeof resolveRemote === 'function');
    await act(async () => {
      localLink.click();
    });
    await act(async () => {
      resolveRemote({ ...initial, posts: [makePost(5, '<p>REMOTE_5</p>')] });
    });
    await waitFor(() => container.textContent?.includes('跳本地90楼'));
    expect(container.textContent).not.toContain('REMOTE_5');
    expect(
      queryClient
        .getQueryData<ShuiyuanTopicDetail>(['shuiyuan', 'topic', 88, null])
        ?.posts.map((p) => p.postNumber),
    ).toEqual([90, 91, 92]);
  });

  it('空楼层窗口在 stream 非空时可自动补楼并支持跳楼恢复', async () => {
    api.state.mockResolvedValue({
      connected: true,
      username: 'sample',
      boundAt: '2026-12-01T00:00:00Z',
    });
    const makePost = (n: number) => ({
      id: n,
      postNumber: n,
      username: 'alice',
      name: null,
      avatarTemplate: null,
      createdAt: '2026-12-01T00:00:00Z',
      cooked: `<p>恢复楼层 ${n}</p>`,
      replyToPostNumber: null,
      likeCount: 0,
      liked: false,
      yours: false,
    });
    const stream = Array.from({ length: 22 }, (_, i) => i + 1);
    api.topic.mockResolvedValueOnce({
      id: 91,
      title: '空窗口恢复',
      categoryId: null,
      tags: [],
      postsCount: 22,
      highestPostNumber: 22,
      likeCount: 0,
      views: 1,
      createdAt: '2026-12-01T00:00:00Z',
      lastPostedAt: '2026-12-01T00:00:00Z',
      closed: false,
      archetype: 'regular',
      bookmarked: false,
      stream,
      posts: [],
    });
    api.posts.mockResolvedValueOnce(Array.from({ length: 20 }, (_, i) => makePost(i + 1)) as never);
    useShuiyuan.setState({ reading: { topicId: 91, postNumber: null } });
    render(<ShuiyuanView />);
    const obs = await waitFor(() => MockIntersectionObserver.instances.at(-1));
    await act(async () => {
      obs.callback(
        [
          {
            isIntersecting: true,
            target: document.createElement('div'),
          } as unknown as IntersectionObserverEntry,
        ],
        obs as unknown as IntersectionObserver,
      );
    });
    await waitFor(() => container.textContent?.includes('恢复楼层 1'));
    expect(api.posts).toHaveBeenCalledTimes(1);
    expect((api.posts.mock.calls[0] as unknown as [{ postIds: number[] }])[0].postIds).toEqual(
      Array.from({ length: 20 }, (_, i) => i + 1),
    );
  });

  it('重开上传完成后撤销不会恢复占位文本，含 $& 文件名按字面量替换，手动占位禁止发送', async () => {
    api.state.mockResolvedValue({
      connected: true,
      username: 'sample',
      boundAt: '2026-12-01T00:00:00Z',
    });
    const detail: ShuiyuanTopicDetail = {
      id: 92,
      title: '回复完整性',
      categoryId: null,
      tags: [],
      postsCount: 1,
      highestPostNumber: 1,
      likeCount: 0,
      views: 1,
      createdAt: '2026-12-01T00:00:00Z',
      lastPostedAt: '2026-12-01T00:00:00Z',
      closed: false,
      archetype: 'regular',
      bookmarked: false,
      stream: [1],
      posts: [
        {
          id: 1,
          postNumber: 1,
          username: 'alice',
          name: null,
          avatarTemplate: null,
          createdAt: '2026-12-01T00:00:00Z',
          cooked: '<p>正文</p>',
          replyToPostNumber: null,
          likeCount: 0,
          liked: false,
          yours: false,
        },
      ],
    };
    api.topics.mockResolvedValue({ topics: [], moreUrl: null });
    api.topic.mockResolvedValue(detail);
    api.reply.mockResolvedValue({
      id: 2,
      postNumber: 2,
      username: 'sample',
      name: null,
      avatarTemplate: null,
      createdAt: '2026-12-01T00:00:00Z',
      cooked: '<p>ok</p>',
      replyToPostNumber: null,
      likeCount: 0,
      liked: false,
      yours: false,
    });
    let resolveUpload!: (v: {
      shortUrl: string;
      url: string;
      originalFilename: string;
      width: number;
      height: number;
    }) => void;
    api.upload.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveUpload = resolve;
        }),
    );

    saveDraft(92, { text: 'draft' });
    useShuiyuan.setState({ reading: { topicId: 92, postNumber: null } });
    render(<ShuiyuanView />);
    const input = await waitFor(() =>
      container.querySelector<HTMLInputElement>('input[type="file"]'),
    );
    const file = new File(['png-bytes'], 'a$&.png', { type: 'image/png' });
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await waitFor(() => api.upload.mock.calls.length === 1);

    // 离开并重开同一主题
    await act(async () => {
      useShuiyuan.setState({ reading: null });
    });
    await act(async () => {
      useShuiyuan.setState({ reading: { topicId: 92, postNumber: null } });
    });
    await waitFor(() => container.querySelector('.cm-editor'));
    await act(async () => {
      resolveUpload({
        shortUrl: 'upload://dollar',
        url: '/uploads/dollar.png',
        originalFilename: 'a$&.png',
        width: 100,
        height: 100,
      });
    });
    await waitFor(() =>
      (useShuiyuan.getState().drafts[92]?.text ?? '').includes('upload://dollar'),
    );
    const cmDom = container.querySelector<HTMLElement>('.cm-editor')!;
    const view = EditorView.findFromDOM(cmDom)!;
    await act(async () => {
      undo(view);
    });
    const sendButton = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('发布回复'),
    )!;
    expect(sendButton.disabled).toBe(false);
    await act(async () => {
      sendButton.click();
    });
    await waitFor(() => api.reply.mock.calls.length === 1);
    const sentRaw = (api.reply.mock.calls[0] as unknown as [{ raw: string }])[0].raw;
    expect(sentRaw).toContain('![a$&|100x100](upload://dollar)');
    expect(sentRaw).not.toContain('[上传中：');

    // 手动输入未完成占位文本时禁用发送（重开阅读器触发回复框打开）
    await act(async () => {
      saveDraft(92, { text: 'hello\n[上传中：manual.png…]()' });
      useShuiyuan.setState({ reading: null });
    });
    await act(async () => {
      useShuiyuan.setState({ reading: { topicId: 92, postNumber: null } });
    });
    await waitFor(() => {
      const btn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('发布回复'),
      );
      return btn ? btn.disabled : false;
    });
  });

  it('clearSession 会中断串行上传队列与延迟 FileReader 读取，不污染新会话', async () => {
    let rejectFirst!: (err: Error) => void;
    api.upload.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectFirst = reject;
        }),
    );
    render(
      <ReplyComposer
        topicId={93}
        onChange={() => {}}
        onClearReplyTarget={() => {}}
        onClose={() => {}}
        onSubmit={async () => {}}
        placeholder="回复…"
        replyTarget={null}
        submitLabel="发布回复"
        value=""
      />,
    );
    const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const f1 = new File(['1'], 'dup.png', { type: 'image/png' });
    const f2 = new File(['2'], 'dup.png', { type: 'image/png' });
    Object.defineProperty(input, 'files', { value: [f1, f2], configurable: true });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await waitFor(() => api.upload.mock.calls.length === 1);
    await act(async () => {
      await clearSession();
    });
    await act(async () => {
      rejectFirst(new Error('aborted'));
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(api.upload).toHaveBeenCalledTimes(1);
    expect(useShuiyuan.getState().uploads).toEqual({});

    // 延迟 FileReader 场景
    let fireLoad!: () => void;
    const OrigFileReader = globalThis.FileReader;
    vi.stubGlobal(
      'FileReader',
      class {
        result = 'data:image/png;base64,YQ==';
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        readAsDataURL() {
          fireLoad = () => this.onload?.();
        }
      },
    );
    try {
      const f3 = new File(['3'], 'delayed.png', { type: 'image/png' });
      Object.defineProperty(input, 'files', { value: [f3], configurable: true });
      await act(async () => {
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await waitFor(() => typeof fireLoad === 'function');
      await act(async () => {
        await clearSession();
        fireLoad();
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(api.upload).toHaveBeenCalledTimes(1);
      expect(useShuiyuan.getState().uploads).toEqual({});
    } finally {
      vi.stubGlobal('FileReader', OrigFileReader);
    }
  });

  it('旧图片元素迟到 error 不清除新缓存 B，父元素与 source 双重 error 仅重试一次', async () => {
    const sharedUrl = 'https://shuiyuan.s3.jcloud.sjtu.edu.cn/original/dual-img.png';
    api.media
      .mockResolvedValueOnce('dela-resource://img-A')
      .mockResolvedValueOnce('dela-resource://img-B');
    render(
      <>
        <ShuiyuanImage alt="图1" src={sharedUrl} />
        <ShuiyuanImage alt="图2" src={sharedUrl} />
      </>,
    );
    const [obs1, obs2] = await waitFor(() =>
      MockIntersectionObserver.instances.length >= 2
        ? MockIntersectionObserver.instances.slice(-2)
        : null,
    );
    const [img1, img2] = Array.from(container.querySelectorAll('img'));
    await act(async () => {
      obs1!.callback(
        [{ isIntersecting: true, target: img1! } as unknown as IntersectionObserverEntry],
        obs1! as unknown as IntersectionObserver,
      );
    });
    await waitFor(() => img1!.getAttribute('src') === 'dela-resource://img-A');
    handleMediaReleased(queryClient, {
      id: 'res-a',
      url: 'dela-resource://img-A',
      sourceUrl: sharedUrl,
    });
    await act(async () => {
      obs2!.callback(
        [{ isIntersecting: true, target: img2! } as unknown as IntersectionObserverEntry],
        obs2! as unknown as IntersectionObserver,
      );
    });
    await waitFor(() => img2!.getAttribute('src') === 'dela-resource://img-B');
    await act(async () => {
      img1!.dispatchEvent(new Event('error'));
    });
    await waitFor(() => img1!.getAttribute('src') === 'dela-resource://img-B');
    expect(queryClient.getQueryData(['shuiyuan', 'media', sharedUrl])).toBe(
      'dela-resource://img-B',
    );
    expect(api.media).toHaveBeenCalledTimes(2);

    // 父元素与 source 连续报错仅重试一次
    const { ShuiyuanHtmlBody } = await import('../ShuiyuanHtmlBody');
    const vidUrl = 'https://shuiyuan.s3.jcloud.sjtu.edu.cn/original/double-err.mp4';
    Object.defineProperty(HTMLMediaElement.prototype, 'load', {
      value: vi.fn(),
      configurable: true,
    });
    api.media
      .mockResolvedValueOnce('dela-resource://vid-1')
      .mockResolvedValueOnce('dela-resource://vid-2');
    render(<ShuiyuanHtmlBody html={`<video><source src="${vidUrl}" type="video/mp4"></video>`} />);
    const vidObs = await waitFor(() => MockIntersectionObserver.instances.at(-1));
    const video = container.querySelector('video')!;
    await act(async () => {
      vidObs.callback(
        [{ isIntersecting: true, target: video } as unknown as IntersectionObserverEntry],
        vidObs as unknown as IntersectionObserver,
      );
    });
    const source = await waitFor(() => {
      const el = container.querySelector('source');
      return el?.getAttribute('src') === 'dela-resource://vid-1' ? el : null;
    });
    await act(async () => {
      video.dispatchEvent(new Event('error', { bubbles: false }));
      source.dispatchEvent(new Event('error', { bubbles: false }));
    });
    await waitFor(() => source.getAttribute('src') === 'dela-resource://vid-2');
    expect(api.media).toHaveBeenCalledTimes(4);
  });

  it('删除待上传附件后离帖重开并重选同名文件，旧上传完成不得覆盖新附件占位', async () => {
    api.state.mockResolvedValue({
      connected: true,
      username: 'sample',
      boundAt: '2026-12-01T00:00:00Z',
    });
    api.topics.mockResolvedValue({ topics: [], moreUrl: null });
    const detail: ShuiyuanTopicDetail = {
      id: 94,
      title: '同名附件身份隔离',
      categoryId: null,
      tags: [],
      postsCount: 1,
      highestPostNumber: 1,
      likeCount: 0,
      views: 1,
      createdAt: '2026-12-01T00:00:00Z',
      lastPostedAt: '2026-12-01T00:00:00Z',
      closed: false,
      archetype: 'regular',
      bookmarked: false,
      stream: [1],
      posts: [
        {
          id: 1,
          postNumber: 1,
          username: 'alice',
          name: null,
          avatarTemplate: null,
          createdAt: '2026-12-01T00:00:00Z',
          cooked: '<p>正文</p>',
          replyToPostNumber: null,
          likeCount: 0,
          liked: false,
          yours: false,
        },
      ],
    };
    api.topic.mockResolvedValue(detail);
    api.reply.mockResolvedValue({
      id: 2,
      postNumber: 2,
      username: 'sample',
      name: null,
      avatarTemplate: null,
      createdAt: '2026-12-01T00:00:00Z',
      cooked: '<p>ok</p>',
      replyToPostNumber: null,
      likeCount: 0,
      liked: false,
      yours: false,
    });
    const pendingUploads: Array<
      (v: {
        shortUrl: string;
        url: string;
        originalFilename: string;
        width: number;
        height: number;
      }) => void
    > = [];
    api.upload.mockImplementation(
      () =>
        new Promise((resolve) => {
          pendingUploads.push(resolve);
        }),
    );

    saveDraft(94, { text: 'draft' });
    useShuiyuan.setState({ reading: { topicId: 94, postNumber: null } });
    render(<ShuiyuanView />);
    const inputA = await waitFor(() =>
      container.querySelector<HTMLInputElement>('input[type="file"]'),
    );
    Object.defineProperty(inputA, 'files', {
      value: [new File(['one'], 'dup.png', { type: 'image/png' })],
      configurable: true,
    });
    await act(async () => {
      inputA.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await waitFor(() => api.upload.mock.calls.length === 1);

    // 用户删除 A 的占位
    const viewA = EditorView.findFromDOM(container.querySelector<HTMLElement>('.cm-editor')!)!;
    await act(async () => {
      viewA.dispatch({ changes: { from: 0, to: viewA.state.doc.length, insert: 'draft' } });
    });

    // 离开并重新进入同一主题，重新选择同名文件 B
    await act(async () => {
      useShuiyuan.setState({ reading: null });
    });
    await act(async () => {
      useShuiyuan.setState({ reading: { topicId: 94, postNumber: null } });
    });
    const inputB = await waitFor(() =>
      container.querySelector<HTMLInputElement>('input[type="file"]'),
    );
    Object.defineProperty(inputB, 'files', {
      value: [new File(['two'], 'dup.png', { type: 'image/png' })],
      configurable: true,
    });
    await act(async () => {
      inputB.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await waitFor(() => api.upload.mock.calls.length === 2);

    // 先完成 A，再完成 B
    await act(async () => {
      pendingUploads[0]!({
        shortUrl: 'upload://A',
        url: '/uploads/A.png',
        originalFilename: 'dup.png',
        width: 100,
        height: 100,
      });
    });
    await act(async () => {
      pendingUploads[1]!({
        shortUrl: 'upload://B',
        url: '/uploads/B.png',
        originalFilename: 'dup.png',
        width: 100,
        height: 100,
      });
    });
    await waitFor(() => (useShuiyuan.getState().drafts[94]?.text ?? '').includes('upload://B'));
    const sendButton = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('发布回复'),
    )!;
    await act(async () => {
      sendButton.click();
    });
    await waitFor(() => api.reply.mock.calls.length === 1);
    const sentRaw = (api.reply.mock.calls[0] as unknown as [{ raw: string }])[0].raw;
    expect(sentRaw).toContain('upload://B');
    expect(sentRaw).not.toContain('upload://A');
  });

  it('旧回复成功后不得清空发送期间新编辑的草稿', async () => {
    api.state.mockResolvedValue({
      connected: true,
      username: 'sample',
      boundAt: '2026-12-01T00:00:00Z',
    });
    api.topics.mockResolvedValue({ topics: [], moreUrl: null });
    api.topic.mockResolvedValue({
      id: 95,
      title: '草稿保护',
      categoryId: null,
      tags: [],
      postsCount: 1,
      highestPostNumber: 1,
      likeCount: 0,
      views: 1,
      createdAt: '2026-12-01T00:00:00Z',
      lastPostedAt: '2026-12-01T00:00:00Z',
      closed: false,
      archetype: 'regular',
      bookmarked: false,
      stream: [1],
      posts: [
        {
          id: 1,
          postNumber: 1,
          username: 'alice',
          name: null,
          avatarTemplate: null,
          createdAt: '2026-12-01T00:00:00Z',
          cooked: '<p>正文</p>',
          replyToPostNumber: null,
          likeCount: 0,
          liked: false,
          yours: false,
        },
      ],
    });
    let resolveReply!: (post: unknown) => void;
    api.reply.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveReply = resolve;
        }),
    );

    saveDraft(95, { text: 'draft' });
    useShuiyuan.setState({ reading: { topicId: 95, postNumber: null } });
    render(<ShuiyuanView />);
    const cmDom = await waitFor(() => container.querySelector<HTMLElement>('.cm-editor'));
    const sendButton = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('发布回复'),
    )!;
    await act(async () => {
      sendButton.click();
    });
    await waitFor(() => api.reply.mock.calls.length === 1);
    const view = EditorView.findFromDOM(cmDom)!;
    await act(async () => {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: 'new draft B' } });
    });
    await act(async () => {
      resolveReply({
        id: 2,
        postNumber: 2,
        username: 'sample',
        name: null,
        avatarTemplate: null,
        createdAt: '2026-12-01T00:00:00Z',
        cooked: '<p>ok</p>',
        replyToPostNumber: null,
        likeCount: 0,
        liked: false,
        yours: false,
      });
    });
    expect((api.reply.mock.calls[0] as unknown as [{ raw: string }])[0].raw).toBe('draft');
    expect(useShuiyuan.getState().drafts[95]?.text).toBe('new draft B');
    expect(container.querySelector('.cm-editor')).toBeTruthy();
  });

  it('并发兑现 65 个媒体句柄时，已释放的首个句柄不得滞留在 QueryClient 缓存', async () => {
    const { shuiyuan } = await import('../../server/api');
    const origFetch = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('video', { headers: { 'content-type': 'video/mp4' } })),
    );
    try {
      let seq = 0;
      const releasedIds: string[] = [];
      const pendingUrlResolvers: Array<() => void> = [];
      const controller = new AbortController();
      const stored = JSON.stringify({
        key: 'synthetic-key',
        clientId: 'test-client',
        username: 'sample',
        boundAt: '2026-12-01T00:00:00Z',
      });
      const backend = shuiyuan({
        app: { id: 'sjtu.shuiyuan', version: '2.0.0' },
        signal: controller.signal,
        secrets: { get: vi.fn(async () => stored), set: vi.fn(), delete: vi.fn() },
        permissions: { query: vi.fn(async () => true) },
        dialogs: { confirm: vi.fn(async () => true), openDirectory: vi.fn() },
        resources: {
          url: vi.fn(() => {
            if (pendingUrlResolvers.length < 65 && seq === 0) {
              return new Promise((resolve) => {
                pendingUrlResolvers.push(() => {
                  seq += 1;
                  resolve({ type: 'app-url', id: `h-${seq}`, url: `dela-resource://apps/${seq}` });
                });
              });
            }
            seq += 1;
            return Promise.resolve({
              type: 'app-url',
              id: `h-${seq}`,
              url: `dela-resource://apps/${seq}`,
            });
          }),
          release: vi.fn(async (res: { id: string }) => {
            releasedIds.push(res.id);
          }),
        },
        publish: (event: string, payload: unknown) => {
          if (event === 'mediaReleased') handleMediaReleased(queryClient, payload);
        },
        refresh: vi.fn(async () => {}),
      } as unknown as Parameters<typeof shuiyuan>[0]);

      api.media.mockImplementation((url) => backend.media(url));
      const urls = Array.from(
        { length: 65 },
        (_, i) => `https://shuiyuan.s3.jcloud.sjtu.edu.cn/original/batch-${i}.mp4`,
      );
      const { ShuiyuanHtmlBody } = await import('../ShuiyuanHtmlBody');
      const html = urls.map((u) => `<img src="${u}" alt="m">`).join('');
      render(<ShuiyuanHtmlBody html={html} />);
      const imgs = Array.from(container.querySelectorAll('img'));
      const obs = await waitFor(() => MockIntersectionObserver.instances.at(-1));
      await act(async () => {
        obs.callback(
          imgs.map(
            (target) => ({ isIntersecting: true, target }) as unknown as IntersectionObserverEntry,
          ),
          obs as unknown as IntersectionObserver,
        );
      });
      await waitFor(() => pendingUrlResolvers.length === 65);
      await act(async () => {
        for (const resolve of pendingUrlResolvers.splice(0)) resolve();
      });
      await waitFor(() => releasedIds.includes('h-1'));
      expect(queryClient.getQueryData(['shuiyuan', 'media', urls[0]!])).not.toBe(
        'dela-resource://apps/1',
      );
      // 经真实 QueryClient 与前端组件再次加载第 1 个资源会复用自动重取或重新签发的第 66 个句柄
      render(<ShuiyuanImage alt="retry" src={urls[0]!} />);
      const retryObs = await waitFor(() => MockIntersectionObserver.instances.at(-1));
      const retryImg = container.querySelector<HTMLImageElement>('img[alt="retry"]')!;
      await act(async () => {
        retryObs.callback(
          [{ isIntersecting: true, target: retryImg } as unknown as IntersectionObserverEntry],
          retryObs as unknown as IntersectionObserver,
        );
      });
      await waitFor(() => retryImg.getAttribute('src') === 'dela-resource://apps/66');
      expect(queryClient.getQueryData(['shuiyuan', 'media', urls[0]!])).toBe(
        'dela-resource://apps/66',
      );
      await backend.dispose();
      expect(new Set(releasedIds).size).toBe(66);
      expect(releasedIds).toHaveLength(66);
    } finally {
      vi.stubGlobal('fetch', origFetch);
    }
  });

  it('空窗口深链目标补楼后自动滚动定位', async () => {
    api.state.mockResolvedValue({
      connected: true,
      username: 'sample',
      boundAt: '2026-12-01T00:00:00Z',
    });
    api.topics.mockResolvedValue({ topics: [], moreUrl: null });
    const makePost = (n: number) => ({
      id: n,
      postNumber: n,
      username: 'alice',
      name: null,
      avatarTemplate: null,
      createdAt: '2026-12-01T00:00:00Z',
      cooked: `<p>空目标 ${n}</p>`,
      replyToPostNumber: null,
      likeCount: 0,
      liked: false,
      yours: false,
    });
    const stream = Array.from({ length: 100 }, (_, i) => i + 1);
    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;
    api.topic.mockResolvedValue({
      id: 96,
      title: '空深链定位',
      categoryId: null,
      tags: [],
      postsCount: 100,
      highestPostNumber: 100,
      likeCount: 0,
      views: 1,
      createdAt: '2026-12-01T00:00:00Z',
      lastPostedAt: '2026-12-01T00:00:00Z',
      closed: false,
      archetype: 'regular',
      bookmarked: false,
      stream,
      posts: [],
    });
    api.posts.mockResolvedValueOnce(
      Array.from({ length: 20 }, (_, i) => makePost(81 + i)) as never,
    );
    useShuiyuan.setState({ reading: { topicId: 96, postNumber: 100 } });
    render(<ShuiyuanView />);
    const obs = await waitFor(() => MockIntersectionObserver.instances.at(-1));
    await act(async () => {
      obs.callback(
        [
          {
            isIntersecting: true,
            target: document.createElement('div'),
          } as unknown as IntersectionObserverEntry,
        ],
        obs as unknown as IntersectionObserver,
      );
    });
    await waitFor(() => container.textContent?.includes('空目标 100'));
    expect((api.posts.mock.calls[0] as unknown as [{ postIds: number[] }])[0].postIds[0]).toBe(81);
    expect(scrollSpy).toHaveBeenCalled();
  });

  it('首次加载待决期间离帖重开，原请求完成后仍同步已读标记与信息流收藏状态', async () => {
    api.state.mockResolvedValue({
      connected: true,
      username: 'sample',
      boundAt: '2026-12-01T00:00:00Z',
    });
    api.topics.mockResolvedValue({
      topics: [
        {
          id: 97,
          title: '待决重开主题',
          excerpt: null,
          categoryId: null,
          tags: [],
          postsCount: 1,
          views: 1,
          likeCount: 0,
          createdAt: '2026-12-01T00:00:00Z',
          lastPostedAt: '2026-12-02T00:00:00Z',
          pinned: false,
          closed: false,
          archetype: 'regular',
          bookmarked: false,
          authorUsername: 'alice',
          authorAvatarTemplate: null,
          lastPosterUsername: 'alice',
        },
      ],
      moreUrl: null,
    });
    let resolveTopic!: (detail: ShuiyuanTopicDetail) => void;
    api.topic.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveTopic = resolve;
        }),
    );
    useShuiyuan.setState({ list: { kind: 'latest' }, reading: { topicId: 97, postNumber: null } });
    render(<ShuiyuanView />);
    await waitFor(() => api.topic.mock.calls.length === 1);
    await act(async () => {
      useShuiyuan.setState({ reading: null });
    });
    await act(async () => {
      useShuiyuan.setState({ reading: { topicId: 97, postNumber: null } });
    });
    await act(async () => {
      resolveTopic({
        id: 97,
        title: '待决重开主题',
        categoryId: null,
        tags: [],
        postsCount: 1,
        highestPostNumber: 1,
        likeCount: 0,
        views: 1,
        createdAt: '2026-12-01T00:00:00Z',
        lastPostedAt: '2026-12-02T00:00:00Z',
        closed: false,
        archetype: 'regular',
        bookmarked: true,
        stream: [1],
        posts: [
          {
            id: 1,
            postNumber: 1,
            username: 'alice',
            name: null,
            avatarTemplate: null,
            createdAt: '2026-12-01T00:00:00Z',
            cooked: '<p>重开正文</p>',
            replyToPostNumber: null,
            likeCount: 0,
            liked: false,
            yours: false,
          },
        ],
      });
    });
    await waitFor(() => container.textContent?.includes('重开正文'));
    await waitFor(() => useShuiyuan.getState().readMarks['97'] === '2026-12-02T00:00:00Z');
    const feedData = queryClient.getQueriesData<{
      pages: Array<{ topics: Array<{ id: number; bookmarked: boolean }> }>;
    }>({ queryKey: ['shuiyuan', 'feed'] });
    expect(feedData[0]?.[1]?.pages[0]?.topics[0]?.bookmarked).toBe(true);
  });

  it('收藏与私信重复游标均停止于两页', async () => {
    api.state.mockResolvedValue({
      connected: true,
      username: 'sample',
      boundAt: '2026-12-01T00:00:00Z',
    });
    api.bookmarks
      .mockResolvedValueOnce({
        bookmarks: [
          {
            id: 1,
            topicId: 10,
            bookmarkableType: 'Topic',
            bookmarkableId: 10,
            title: '收藏1',
            excerpt: null,
            createdAt: '2026-12-01T00:00:00Z',
            linkedPostNumber: null,
          },
        ],
        moreUrl: '/u/sample/bookmarks.json?page=2',
      })
      .mockResolvedValueOnce({
        bookmarks: [
          {
            id: 2,
            topicId: 11,
            bookmarkableType: 'Topic',
            bookmarkableId: 11,
            title: '收藏2',
            excerpt: null,
            createdAt: '2026-12-01T00:00:00Z',
            linkedPostNumber: null,
          },
        ],
        moreUrl: '/u/sample/bookmarks.json?page=2',
      });
    useShuiyuan.setState({ list: { kind: 'bookmarks' }, reading: null });
    render(<ShuiyuanView />);
    await waitFor(() => container.textContent?.includes('收藏1'));
    const bmObs = await waitFor(() => MockIntersectionObserver.instances.at(-1));
    await act(async () => {
      bmObs.callback(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        bmObs as unknown as IntersectionObserver,
      );
    });
    await waitFor(() => container.textContent?.includes('收藏2'));
    const bmObs2 = MockIntersectionObserver.instances.at(-1);
    if (bmObs2) {
      await act(async () => {
        bmObs2.callback(
          [{ isIntersecting: true } as IntersectionObserverEntry],
          bmObs2 as unknown as IntersectionObserver,
        );
      });
    }
    expect(api.bookmarks).toHaveBeenCalledTimes(2);

    api.messages
      .mockResolvedValueOnce({
        topics: [
          {
            id: 20,
            title: '私信1',
            excerpt: null,
            categoryId: null,
            tags: [],
            postsCount: 1,
            views: 1,
            likeCount: 0,
            createdAt: '2026-12-01T00:00:00Z',
            lastPostedAt: '2026-12-01T00:00:00Z',
            pinned: false,
            closed: false,
            archetype: 'private_message',
            bookmarked: false,
            authorUsername: 'alice',
            authorAvatarTemplate: null,
            lastPosterUsername: 'alice',
          },
        ],
        moreUrl: '/topics/private-messages/sample.json?page=2',
      })
      .mockResolvedValueOnce({
        topics: [
          {
            id: 21,
            title: '私信2',
            excerpt: null,
            categoryId: null,
            tags: [],
            postsCount: 1,
            views: 1,
            likeCount: 0,
            createdAt: '2026-12-01T00:00:00Z',
            lastPostedAt: '2026-12-01T00:00:00Z',
            pinned: false,
            closed: false,
            archetype: 'private_message',
            bookmarked: false,
            authorUsername: 'bob',
            authorAvatarTemplate: null,
            lastPosterUsername: 'bob',
          },
        ],
        moreUrl: '/topics/private-messages/sample.json?page=2',
      });
    await act(async () => {
      useShuiyuan.setState({ list: { kind: 'messages' }, reading: null });
    });
    await waitFor(() => container.textContent?.includes('私信1'));
    const msgObs = await waitFor(() => MockIntersectionObserver.instances.at(-1));
    await act(async () => {
      msgObs.callback(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        msgObs as unknown as IntersectionObserver,
      );
    });
    await waitFor(() => container.textContent?.includes('私信2'));
    const msgObs2 = MockIntersectionObserver.instances.at(-1);
    if (msgObs2) {
      await act(async () => {
        msgObs2.callback(
          [{ isIntersecting: true } as IntersectionObserverEntry],
          msgObs2 as unknown as IntersectionObserver,
        );
      });
    }
    expect(api.messages).toHaveBeenCalledTimes(2);
  });

  it('超过 512 次释放期间旧在途媒体请求仍被拦截，不重新写入已释放地址', async () => {
    const delayedUrl = 'https://shuiyuan.s3.jcloud.sjtu.edu.cn/original/slow-1.mp4';
    let resolveSlow!: (v: string) => void;
    api.media.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSlow = resolve;
        }),
    );
    render(<ShuiyuanImage alt="slow" src={delayedUrl} />);
    const obs = await waitFor(() => MockIntersectionObserver.instances.at(-1));
    const img = container.querySelector<HTMLImageElement>('img[alt="slow"]')!;
    await act(async () => {
      obs.callback(
        [{ isIntersecting: true, target: img } as unknown as IntersectionObserverEntry],
        obs as unknown as IntersectionObserver,
      );
    });
    await waitFor(() => typeof resolveSlow === 'function');
    // 在途请求未完成期间触发 515 次释放（包含 slow-1）
    handleMediaReleased(queryClient, {
      id: 'h-1',
      url: 'dela-resource://apps/1',
      sourceUrl: delayedUrl,
    });
    for (let i = 2; i <= 515; i++) {
      handleMediaReleased(queryClient, {
        id: `h-${i}`,
        url: `dela-resource://apps/${i}`,
        sourceUrl: `https://shuiyuan.s3.jcloud.sjtu.edu.cn/original/other-${i}.mp4`,
      });
    }
    await act(async () => {
      resolveSlow('dela-resource://apps/1');
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(queryClient.getQueryData(['shuiyuan', 'media', delayedUrl])).not.toBe(
      'dela-resource://apps/1',
    );
    expect(img.getAttribute('src')).toBeNull();
  });

  it('交付窗口内超过 512 次释放仍拦截旧地址并自动重试获取新地址', async () => {
    const mediaUrl = 'https://shuiyuan.s3.jcloud.sjtu.edu.cn/original/delivery-window.mp4';
    let released = false;
    const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
      if (
        released ||
        event.type !== 'updated' ||
        event.query.queryKey[0] !== 'shuiyuan' ||
        event.query.queryKey[1] !== 'media' ||
        event.query.queryKey[2] !== mediaUrl
      ) {
        return;
      }
      if (
        event.query.state.data === 'dela-resource://apps/1' &&
        event.query.state.fetchStatus === 'idle'
      ) {
        released = true;
        handleMediaReleased(queryClient, {
          id: 'h-1',
          url: 'dela-resource://apps/1',
          sourceUrl: mediaUrl,
        });
        for (let i = 2; i <= 515; i++) {
          handleMediaReleased(queryClient, {
            id: `h-${i}`,
            url: `dela-resource://apps/${i}`,
            sourceUrl: `https://shuiyuan.s3.jcloud.sjtu.edu.cn/original/delivery-other-${i}.mp4`,
          });
        }
      }
    });
    api.media
      .mockResolvedValueOnce('dela-resource://apps/1')
      .mockResolvedValueOnce('dela-resource://apps/999');
    try {
      render(<ShuiyuanImage alt="delivery" src={mediaUrl} />);
      const obs = await waitFor(() => MockIntersectionObserver.instances.at(-1));
      const img = container.querySelector<HTMLImageElement>('img[alt="delivery"]')!;
      await act(async () => {
        obs.callback(
          [{ isIntersecting: true, target: img } as unknown as IntersectionObserverEntry],
          obs as unknown as IntersectionObserver,
        );
      });
      await waitFor(() => img.getAttribute('src') === 'dela-resource://apps/999');
      expect(api.media).toHaveBeenCalledTimes(2);
      expect(queryClient.getQueryData(['shuiyuan', 'media', mediaUrl])).toBe(
        'dela-resource://apps/999',
      );
    } finally {
      unsubscribe();
    }
  });

  it('idle 后延迟 4 个微任务触发 515 次释放时清除缓存并在图片错误时重试获取新地址', async () => {
    const mediaUrl = 'https://shuiyuan.s3.jcloud.sjtu.edu.cn/original/delivery-late-mt.mp4';
    let released = false;
    let releaseDone!: () => void;
    const releaseDonePromise = new Promise<void>((resolve) => {
      releaseDone = resolve;
    });
    const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
      if (
        released ||
        event.type !== 'updated' ||
        event.query.queryKey[0] !== 'shuiyuan' ||
        event.query.queryKey[1] !== 'media' ||
        event.query.queryKey[2] !== mediaUrl
      ) {
        return;
      }
      if (
        event.query.state.data === 'dela-resource://apps/1' &&
        event.query.state.fetchStatus === 'idle'
      ) {
        released = true;
        queueMicrotask(() =>
          queueMicrotask(() =>
            queueMicrotask(() =>
              queueMicrotask(() => {
                handleMediaReleased(queryClient, {
                  id: 'late-1',
                  url: 'dela-resource://apps/1',
                  sourceUrl: mediaUrl,
                });
                for (let i = 2; i <= 515; i++) {
                  handleMediaReleased(queryClient, {
                    id: `late-${i}`,
                    url: `dela-resource://apps/${i}`,
                    sourceUrl: `https://shuiyuan.s3.jcloud.sjtu.edu.cn/original/late-other-${i}.mp4`,
                  });
                }
                releaseDone();
              }),
            ),
          ),
        );
      }
    });
    api.media
      .mockResolvedValueOnce('dela-resource://apps/1')
      .mockResolvedValueOnce('dela-resource://apps/999');
    try {
      render(<ShuiyuanImage alt="delivery-late" src={mediaUrl} />);
      const obs = await waitFor(() => MockIntersectionObserver.instances.at(-1));
      const img = container.querySelector<HTMLImageElement>('img[alt="delivery-late"]')!;
      await act(async () => {
        obs.callback(
          [{ isIntersecting: true, target: img } as unknown as IntersectionObserverEntry],
          obs as unknown as IntersectionObserver,
        );
      });
      await releaseDonePromise;
      await waitFor(() => img.getAttribute('src') !== null);
      if (img.getAttribute('src') === 'dela-resource://apps/1') {
        expect(queryClient.getQueryData(['shuiyuan', 'media', mediaUrl])).toBeUndefined();
        await act(async () => {
          img.dispatchEvent(new Event('error'));
        });
      }
      await waitFor(() => img.getAttribute('src') === 'dela-resource://apps/999');
      expect(api.media).toHaveBeenCalledTimes(2);
      expect(queryClient.getQueryData(['shuiyuan', 'media', mediaUrl])).toBe(
        'dela-resource://apps/999',
      );
    } finally {
      unsubscribe();
    }
  });

  it('同一主题往返切楼（10 → 手动 60 → 100 → 10）不会复活旧手动跳转状态', async () => {
    api.state.mockResolvedValue({
      connected: true,
      username: 'sample',
      boundAt: '2026-12-01T00:00:00Z',
    });
    api.topics.mockResolvedValue({ topics: [], moreUrl: null });
    const makePost = (n: number) => ({
      id: n,
      postNumber: n,
      username: 'alice',
      name: null,
      avatarTemplate: null,
      createdAt: '2026-12-01T00:00:00Z',
      cooked:
        n === 10
          ? '<p>去 <a href="https://shuiyuan.sjtu.edu.cn/t/topic/98/60">第 60 楼</a></p>'
          : `<p>目标楼层 ${n}</p>`,
      replyToPostNumber: null,
      likeCount: 0,
      liked: false,
      yours: false,
    });
    const scrolled: number[] = [];
    Element.prototype.scrollIntoView = function (this: HTMLElement) {
      const pn = Number(this.getAttribute('data-post-number'));
      if (pn) scrolled.push(pn);
    };
    const stream = Array.from({ length: 120 }, (_, i) => i + 1);
    api.topic.mockImplementation(async (input?: unknown) => {
      const req = input as { postNumber?: number } | undefined;
      const pn = req?.postNumber ?? 10;
      return {
        id: 98,
        title: '同帖换楼',
        categoryId: null,
        tags: [],
        postsCount: 120,
        highestPostNumber: 120,
        likeCount: 0,
        views: 1,
        createdAt: '2026-12-01T00:00:00Z',
        lastPostedAt: '2026-12-01T00:00:00Z',
        closed: false,
        archetype: 'regular',
        bookmarked: false,
        stream,
        posts: [makePost(pn)],
      };
    });
    api.posts.mockImplementation(async (input?: unknown) => {
      const req = input as { postIds: number[] };
      return req.postIds.map((id) => makePost(id));
    });
    useShuiyuan.setState({ reading: { topicId: 98, postNumber: 10 } });
    render(<ShuiyuanView />);
    await waitFor(() => scrolled.includes(10));
    const link60 = await waitFor(() =>
      Array.from(container.querySelectorAll<HTMLAnchorElement>('a[data-link]')).find((a) =>
        a.textContent?.includes('第 60 楼'),
      ),
    );
    await act(async () => {
      link60.click();
    });
    await waitFor(() => scrolled.includes(60));
    await act(async () => {
      useShuiyuan.setState({ reading: { topicId: 98, postNumber: 100 } });
    });
    await waitFor(() => scrolled.includes(100));
    await act(async () => {
      useShuiyuan.setState({ reading: { topicId: 98, postNumber: 10 } });
    });
    await waitFor(() => scrolled.length >= 4);
    expect(scrolled).toEqual([10, 60, 100, 10]);
  });

  it('稀疏 stream 空窗口深链按比例估算起点并补楼后定位目标', async () => {
    api.state.mockResolvedValue({
      connected: true,
      username: 'sample',
      boundAt: '2026-12-01T00:00:00Z',
    });
    api.topics.mockResolvedValue({ topics: [], moreUrl: null });
    const stream = Array.from({ length: 60 }, (_, i) => i + 1);
    const makeSparsePost = (id: number) => ({
      id,
      postNumber: id <= 50 ? id + 30 : id + 49,
      username: 'alice',
      name: null,
      avatarTemplate: null,
      createdAt: '2026-12-01T00:00:00Z',
      cooked: `<p>稀疏楼层 ${id}</p>`,
      replyToPostNumber: null,
      likeCount: 0,
      liked: false,
      yours: false,
    });
    const scrolled: number[] = [];
    Element.prototype.scrollIntoView = function (this: HTMLElement) {
      const pn = Number(this.getAttribute('data-post-number'));
      if (pn) scrolled.push(pn);
    };
    api.topic.mockResolvedValueOnce({
      id: 97,
      title: '稀疏流定位',
      categoryId: null,
      tags: [],
      postsCount: 60,
      highestPostNumber: 200,
      likeCount: 0,
      views: 1,
      createdAt: '2026-12-01T00:00:00Z',
      lastPostedAt: '2026-12-01T00:00:00Z',
      closed: false,
      archetype: 'regular',
      bookmarked: false,
      stream,
      posts: [],
    });
    api.posts.mockImplementation(async (input?: unknown) => {
      const req = input as { postIds: number[] };
      return req.postIds.map((id) => makeSparsePost(id));
    });
    await act(async () => {
      useShuiyuan.setState({ reading: { topicId: 97, postNumber: 100 } });
    });
    render(<ShuiyuanView />);
    const obs1 = await waitFor(() => MockIntersectionObserver.instances.at(-1));
    await act(async () => {
      obs1.callback(
        [{ isIntersecting: true, target: container } as unknown as IntersectionObserverEntry],
        obs1 as unknown as IntersectionObserver,
      );
    });
    await waitFor(() => api.posts.mock.calls.length === 1);
    const obs2 = await waitFor(() => {
      const latest = MockIntersectionObserver.instances.at(-1);
      return latest && latest !== obs1 ? latest : null;
    });
    await act(async () => {
      obs2.callback(
        [{ isIntersecting: true, target: container } as unknown as IntersectionObserverEntry],
        obs2 as unknown as IntersectionObserver,
      );
    });
    await waitFor(() => scrolled.includes(100));
    const firstBatch = api.posts.mock.calls[0]?.[0];
    const secondBatch = api.posts.mock.calls[1]?.[0];
    expect(firstBatch?.postIds[0]).toBe(30);
    expect(secondBatch?.postIds[0]).toBe(50);
    expect(scrolled.at(-1)).toBe(100);
  });

  it('收藏操作跨会话不污染新会话，且主动刷新信息流以服务端新快照为准', async () => {
    api.state.mockResolvedValue({
      connected: true,
      username: 'sample',
      boundAt: '2026-12-01T00:00:00Z',
    });
    const makeSummary = (bookmarked: boolean) => ({
      id: 101,
      title: '收藏会话测试',
      excerpt: null,
      categoryId: null,
      tags: [],
      postsCount: 1,
      views: 1,
      likeCount: 0,
      createdAt: '2026-12-01T00:00:00Z',
      lastPostedAt: '2026-12-02T00:00:00Z',
      pinned: false,
      closed: false,
      archetype: 'regular',
      bookmarked,
      authorUsername: 'alice',
      authorAvatarTemplate: null,
      lastPosterUsername: 'alice',
    });
    const makeDetail = (bookmarked: boolean) => ({
      id: 101,
      title: '收藏会话测试',
      categoryId: null,
      tags: [],
      postsCount: 1,
      highestPostNumber: 1,
      likeCount: 0,
      views: 1,
      createdAt: '2026-12-01T00:00:00Z',
      lastPostedAt: '2026-12-02T00:00:00Z',
      closed: false,
      archetype: 'regular',
      bookmarked,
      stream: [1],
      posts: [
        {
          id: 1,
          postNumber: 1,
          username: 'alice',
          name: null,
          avatarTemplate: null,
          createdAt: '2026-12-01T00:00:00Z',
          cooked: '<p>内容</p>',
          replyToPostNumber: null,
          likeCount: 0,
          liked: false,
          yours: false,
        },
      ],
    });

    // A) 跨会话隔离：会话 A 旧收藏成功与失败回滚均不得污染会话 B
    for (const outcome of ['resolve', 'reject'] as const) {
      await act(async () => {
        await clearSession();
        queryClient.clear();
      });
      let finishBookmark!: (v: boolean) => void;
      let rejectBookmark!: (e: Error) => void;
      api.setBookmarked.mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve, reject) => {
            finishBookmark = resolve;
            rejectBookmark = reject;
          }),
      );
      api.topics
        .mockResolvedValueOnce({ topics: [makeSummary(outcome === 'reject')], moreUrl: null })
        .mockResolvedValueOnce({ topics: [makeSummary(false)], moreUrl: null });
      api.topic.mockResolvedValueOnce(makeDetail(outcome === 'reject'));
      await act(async () => {
        useShuiyuan.setState({
          list: { kind: 'latest' },
          reading: { topicId: 101, postNumber: null },
        });
      });
      render(<ShuiyuanView />);
      const btn = await waitFor(() =>
        container.querySelector<HTMLButtonElement>(
          outcome === 'resolve' ? 'button[aria-label="收藏"]' : 'button[aria-label="取消收藏"]',
        ),
      );
      const callsBefore = api.setBookmarked.mock.calls.length;
      await act(async () => {
        btn.click();
      });
      await waitFor(() => api.setBookmarked.mock.calls.length > callsBefore);
      await act(async () => {
        await clearSession();
        queryClient.clear();
      });
      await act(async () => {
        if (outcome === 'resolve') finishBookmark(true);
        else rejectBookmark(new Error('network fail'));
      });
      await act(async () => {
        useShuiyuan.setState({ list: { kind: 'latest' }, reading: null });
      });
      render(<ShuiyuanView />);
      await waitFor(() => {
        const feedData = queryClient.getQueriesData<{
          pages: Array<{ topics: Array<{ id: number; bookmarked: boolean }> }>;
        }>({ queryKey: ['shuiyuan', 'feed'] });
        return feedData[0]?.[1]?.pages[0]?.topics[0]?.id === 101;
      });
      const feedData = queryClient.getQueriesData<{
        pages: Array<{ topics: Array<{ id: number; bookmarked: boolean }> }>;
      }>({ queryKey: ['shuiyuan', 'feed'] });
      expect(feedData[0]?.[1]?.pages[0]?.topics[0]?.bookmarked).toBe(false);
    }

    // B) 主动刷新信息流返回 false 时，覆盖此前详情页记录的 true
    await act(async () => {
      await clearSession();
      queryClient.clear();
    });
    api.topics
      .mockResolvedValueOnce({ topics: [makeSummary(false)], moreUrl: null })
      .mockResolvedValueOnce({ topics: [makeSummary(false)], moreUrl: null });
    api.topic.mockResolvedValueOnce(makeDetail(true));
    await act(async () => {
      useShuiyuan.setState({
        list: { kind: 'latest' },
        reading: { topicId: 101, postNumber: null },
      });
    });
    render(<ShuiyuanView />);
    await waitFor(() => container.textContent?.includes('内容'));
    await act(async () => {
      useShuiyuan.setState({ reading: null });
    });
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['shuiyuan', 'feed'] });
    });
    await waitFor(() => {
      const feedData = queryClient.getQueriesData<{
        pages: Array<{ topics: Array<{ id: number; bookmarked: boolean }> }>;
      }>({ queryKey: ['shuiyuan', 'feed'] });
      return feedData[0]?.[1]?.pages[0]?.topics[0]?.bookmarked === false;
    });
  });

  it('同会话旧详情晚到不会覆盖更新后的收藏状态', async () => {
    api.state.mockResolvedValue({
      connected: true,
      username: 'sample',
      boundAt: '2026-12-01T00:00:00Z',
    });
    const makeSummary = (bookmarked: boolean) => ({
      id: 102,
      title: '旧详情收藏测试',
      excerpt: null,
      categoryId: null,
      tags: [],
      postsCount: 2,
      views: 1,
      likeCount: 0,
      createdAt: '2026-12-01T00:00:00Z',
      lastPostedAt: '2026-12-02T00:00:00Z',
      pinned: false,
      closed: false,
      archetype: 'regular',
      bookmarked,
      authorUsername: 'alice',
      authorAvatarTemplate: null,
      lastPosterUsername: 'alice',
    });
    const makeDetail = (postNumber: number, bookmarked: boolean): ShuiyuanTopicDetail => ({
      id: 102,
      title: '旧详情收藏测试',
      categoryId: null,
      tags: [],
      postsCount: 2,
      highestPostNumber: 100,
      likeCount: 0,
      views: 1,
      createdAt: '2026-12-01T00:00:00Z',
      lastPostedAt: '2026-12-02T00:00:00Z',
      closed: false,
      archetype: 'regular',
      bookmarked,
      stream: [10, 100],
      posts: [
        {
          id: postNumber,
          postNumber,
          username: 'alice',
          name: null,
          avatarTemplate: null,
          createdAt: '2026-12-01T00:00:00Z',
          cooked: `<p>楼层 ${postNumber}</p>`,
          replyToPostNumber: null,
          likeCount: 0,
          liked: false,
          yours: false,
        },
      ],
    });
    let resolvePost10!: (detail: ShuiyuanTopicDetail) => void;
    api.topics.mockResolvedValueOnce({ topics: [makeSummary(false)], moreUrl: null });
    api.topic
      .mockImplementationOnce(
        () =>
          new Promise<ShuiyuanTopicDetail>((resolve) => {
            resolvePost10 = resolve;
          }),
      )
      .mockResolvedValueOnce(makeDetail(100, false));
    api.setBookmarked.mockResolvedValueOnce(true);

    await act(async () => {
      useShuiyuan.setState({
        list: { kind: 'latest' },
        reading: { topicId: 102, postNumber: 10 },
      });
    });
    render(<ShuiyuanView />);
    await waitFor(() => typeof resolvePost10 === 'function');
    await act(async () => {
      useShuiyuan.setState({ reading: { topicId: 102, postNumber: 100 } });
    });
    await waitFor(() => container.textContent?.includes('楼层 100'));
    const bookmarkBtn = await waitFor(() =>
      container.querySelector<HTMLButtonElement>('button[aria-label="收藏"]'),
    );
    await act(async () => {
      bookmarkBtn.click();
    });
    await waitFor(() => {
      const feedData = queryClient.getQueriesData<{
        pages: Array<{ topics: Array<{ id: number; bookmarked: boolean }> }>;
      }>({ queryKey: ['shuiyuan', 'feed'] });
      return feedData[0]?.[1]?.pages[0]?.topics[0]?.bookmarked === true;
    });
    await act(async () => {
      resolvePost10(makeDetail(10, false));
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const feedData = queryClient.getQueriesData<{
      pages: Array<{ topics: Array<{ id: number; bookmarked: boolean }> }>;
    }>({ queryKey: ['shuiyuan', 'feed'] });
    const currentDetail = queryClient.getQueryData<ShuiyuanTopicDetail>([
      'shuiyuan',
      'topic',
      102,
      100,
    ]);
    expect(feedData[0]?.[1]?.pages[0]?.topics[0]?.bookmarked).toBe(true);
    expect(currentDetail?.bookmarked).toBe(true);
  });

  it('同帖不同楼层详情乱序返回且无本地收藏操作时旧详情不会回滚信息流', async () => {
    api.state.mockResolvedValue({
      connected: true,
      username: 'sample',
      boundAt: '2026-12-01T00:00:00Z',
    });
    const makeSummary = (bookmarked: boolean) => ({
      id: 102,
      title: '无变更详情乱序测试',
      excerpt: null,
      categoryId: null,
      tags: [],
      postsCount: 2,
      views: 1,
      likeCount: 0,
      createdAt: '2026-12-01T00:00:00Z',
      lastPostedAt: '2026-12-02T00:00:00Z',
      pinned: false,
      closed: false,
      archetype: 'regular',
      bookmarked,
      authorUsername: 'alice',
      authorAvatarTemplate: null,
      lastPosterUsername: 'alice',
    });
    const makeDetail = (postNumber: number, bookmarked: boolean): ShuiyuanTopicDetail => ({
      id: 102,
      title: '无变更详情乱序测试',
      categoryId: null,
      tags: [],
      postsCount: 2,
      highestPostNumber: 100,
      likeCount: 0,
      views: 1,
      createdAt: '2026-12-01T00:00:00Z',
      lastPostedAt: '2026-12-02T00:00:00Z',
      closed: false,
      archetype: 'regular',
      bookmarked,
      stream: [10, 100],
      posts: [
        {
          id: postNumber,
          postNumber,
          username: 'alice',
          name: null,
          avatarTemplate: null,
          createdAt: '2026-12-01T00:00:00Z',
          cooked: `<p>无变更楼层 ${postNumber}</p>`,
          replyToPostNumber: null,
          likeCount: 0,
          liked: false,
          yours: false,
        },
      ],
    });
    let resolvePost10!: (detail: ShuiyuanTopicDetail) => void;
    api.topics.mockResolvedValueOnce({ topics: [makeSummary(false)], moreUrl: null });
    api.topic
      .mockImplementationOnce(
        () =>
          new Promise<ShuiyuanTopicDetail>((resolve) => {
            resolvePost10 = resolve;
          }),
      )
      .mockResolvedValueOnce(makeDetail(100, true));

    await act(async () => {
      useShuiyuan.setState({
        list: { kind: 'latest' },
        reading: { topicId: 102, postNumber: 10 },
      });
    });
    render(<ShuiyuanView />);
    await waitFor(() => typeof resolvePost10 === 'function');
    await act(async () => {
      useShuiyuan.setState({ reading: { topicId: 102, postNumber: 100 } });
    });
    await waitFor(() => container.textContent?.includes('无变更楼层 100'));
    await waitFor(() => {
      const feedData = queryClient.getQueriesData<{
        pages: Array<{ topics: Array<{ id: number; bookmarked: boolean }> }>;
      }>({ queryKey: ['shuiyuan', 'feed'] });
      return feedData[0]?.[1]?.pages[0]?.topics[0]?.bookmarked === true;
    });
    await act(async () => {
      resolvePost10(makeDetail(10, false));
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const feedData = queryClient.getQueriesData<{
      pages: Array<{ topics: Array<{ id: number; bookmarked: boolean }> }>;
    }>({ queryKey: ['shuiyuan', 'feed'] });
    const currentDetail = queryClient.getQueryData<ShuiyuanTopicDetail>([
      'shuiyuan',
      'topic',
      102,
      100,
    ]);
    expect(currentDetail?.bookmarked).toBe(true);
    expect(feedData[0]?.[1]?.pages[0]?.topics[0]?.bookmarked).toBe(true);
    expect(api.setBookmarked).not.toHaveBeenCalled();
  });

  it('双信息流乱序返回时较新信息流不会清除在途旧信息流的收藏版本保护', async () => {
    api.state.mockResolvedValue({
      connected: true,
      username: 'sample',
      boundAt: '2026-12-01T00:00:00Z',
    });
    const makeSummary = (bookmarked: boolean) => ({
      id: 103,
      title: '双流乱序收藏测试',
      excerpt: null,
      categoryId: 1,
      tags: [],
      postsCount: 1,
      views: 1,
      likeCount: 0,
      createdAt: '2026-12-01T00:00:00Z',
      lastPostedAt: '2026-12-02T00:00:00Z',
      pinned: false,
      closed: false,
      archetype: 'regular',
      bookmarked,
      authorUsername: 'alice',
      authorAvatarTemplate: null,
      lastPosterUsername: 'alice',
    });
    const makeDetail = (bookmarked: boolean): ShuiyuanTopicDetail => ({
      id: 103,
      title: '双流乱序收藏测试',
      categoryId: 1,
      tags: [],
      postsCount: 1,
      highestPostNumber: 1,
      likeCount: 0,
      views: 1,
      createdAt: '2026-12-01T00:00:00Z',
      lastPostedAt: '2026-12-02T00:00:00Z',
      closed: false,
      archetype: 'regular',
      bookmarked,
      stream: [1],
      posts: [
        {
          id: 1,
          postNumber: 1,
          username: 'alice',
          name: null,
          avatarTemplate: null,
          createdAt: '2026-12-01T00:00:00Z',
          cooked: '<p>内容 103</p>',
          replyToPostNumber: null,
          likeCount: 0,
          liked: false,
          yours: false,
        },
      ],
    });
    let resolveLatest!: (page: ShuiyuanTopicPage) => void;
    api.topics
      .mockImplementationOnce(
        () =>
          new Promise<ShuiyuanTopicPage>((resolve) => {
            resolveLatest = resolve;
          }),
      )
      .mockResolvedValueOnce({ topics: [makeSummary(true)], moreUrl: null });
    api.topic.mockResolvedValueOnce(makeDetail(false));
    api.setBookmarked.mockResolvedValueOnce(true);

    await act(async () => {
      useShuiyuan.setState({
        list: { kind: 'latest' },
        reading: { topicId: 103, postNumber: null },
      });
    });
    render(<ShuiyuanView />);
    await waitFor(() => typeof resolveLatest === 'function');
    const bookmarkBtn = await waitFor(() =>
      container.querySelector<HTMLButtonElement>('button[aria-label="收藏"]'),
    );
    await act(async () => {
      bookmarkBtn.click();
    });
    await waitFor(() => api.setBookmarked.mock.calls.length > 0);
    await act(async () => {
      useShuiyuan.setState({ list: { kind: 'category', categoryId: 1 }, reading: null });
    });
    await waitFor(() => {
      const cat = queryClient.getQueryData<{
        pages: Array<{ topics: Array<{ id: number; bookmarked: boolean }> }>;
      }>(['shuiyuan', 'feed', { kind: 'category', categoryId: 1 }]);
      return cat?.pages[0]?.topics[0]?.bookmarked === true;
    });
    await act(async () => {
      resolveLatest({ topics: [makeSummary(false)], moreUrl: null });
    });
    await waitFor(() => {
      const latest = queryClient.getQueryData<{
        pages: Array<{ topics: Array<{ id: number; bookmarked: boolean }> }>;
      }>(['shuiyuan', 'feed', { kind: 'latest' }]);
      return latest?.pages[0]?.topics[0]?.id === 103;
    });
    const latest = queryClient.getQueryData<{
      pages: Array<{ topics: Array<{ id: number; bookmarked: boolean }> }>;
    }>(['shuiyuan', 'feed', { kind: 'latest' }]);
    const category = queryClient.getQueryData<{
      pages: Array<{ topics: Array<{ id: number; bookmarked: boolean }> }>;
    }>(['shuiyuan', 'feed', { kind: 'category', categoryId: 1 }]);
    expect(latest?.pages[0]?.topics[0]?.bookmarked).toBe(true);
    expect(category?.pages[0]?.topics[0]?.bookmarked).toBe(true);
  });

  it('服务端媒体失效拒绝时自动有界重试并恢复有效地址', async () => {
    for (const withEvent of [false, true] as const) {
      const mediaUrl = `https://shuiyuan.s3.jcloud.sjtu.edu.cn/original/server-evict-${String(withEvent)}.mp4`;
      api.media.mockReset();
      api.media
        .mockImplementationOnce(async () => {
          if (withEvent) {
            handleMediaReleased(queryClient, {
              id: 'evict-65',
              url: 'dela-resource://apps/65',
              sourceUrl: mediaUrl,
            });
          }
          throw new Error(MEDIA_RELEASED_ERROR_MESSAGE);
        })
        .mockResolvedValueOnce('dela-resource://apps/999');
      render(<ShuiyuanImage alt={`evict-${String(withEvent)}`} src={mediaUrl} />);
      const obs = await waitFor(() => MockIntersectionObserver.instances.at(-1));
      const img = container.querySelector<HTMLImageElement>(
        `img[alt="evict-${String(withEvent)}"]`,
      )!;
      await act(async () => {
        obs.callback(
          [{ isIntersecting: true, target: img } as unknown as IntersectionObserverEntry],
          obs as unknown as IntersectionObserver,
        );
      });
      await waitFor(() => img.getAttribute('src') === 'dela-resource://apps/999');
      expect(api.media).toHaveBeenCalledTimes(2);
    }
  });

  it('同收藏版本下双信息流乱序返回仍保持状态一致', async () => {
    api.state.mockResolvedValue({
      connected: true,
      username: 'sample',
      boundAt: '2026-12-01T00:00:00Z',
    });
    const makeSummary = (bookmarked: boolean) => ({
      id: 104,
      title: '同版本双流乱序',
      excerpt: null,
      categoryId: 1,
      tags: [],
      postsCount: 1,
      views: 1,
      likeCount: 0,
      createdAt: '2026-12-01T00:00:00Z',
      lastPostedAt: '2026-12-02T00:00:00Z',
      pinned: false,
      closed: false,
      archetype: 'regular',
      bookmarked,
      authorUsername: 'alice',
      authorAvatarTemplate: null,
      lastPosterUsername: 'alice',
    });
    const readFeed = (kind: 'latest' | 'category') =>
      queryClient.getQueryData<{
        pages: Array<{ topics: Array<{ id: number; bookmarked: boolean }> }>;
      }>([
        'shuiyuan',
        'feed',
        kind === 'latest' ? { kind: 'latest' } : { kind: 'category', categoryId: 1 },
      ]);

    // T0: latest 与 category 均已缓存为 true
    api.topics
      .mockResolvedValueOnce({ topics: [makeSummary(true)], moreUrl: null })
      .mockResolvedValueOnce({ topics: [makeSummary(true)], moreUrl: null });
    await act(async () => {
      useShuiyuan.setState({ list: { kind: 'latest' }, reading: null });
    });
    render(<ShuiyuanView />);
    await waitFor(() => readFeed('latest')?.pages[0]?.topics[0]?.bookmarked === true);
    await act(async () => {
      useShuiyuan.setState({ list: { kind: 'category', categoryId: 1 }, reading: null });
    });
    await waitFor(() => readFeed('category')?.pages[0]?.topics[0]?.bookmarked === true);

    // 两种完成顺序：category 先回 true / latest 后回 false，以及反向顺序
    for (const order of ['newerFirst', 'olderFirst'] as const) {
      let resolveOld!: (p: ShuiyuanTopicPage) => void;
      let resolveNew!: (p: ShuiyuanTopicPage) => void;
      api.topics
        .mockImplementationOnce(
          () =>
            new Promise<ShuiyuanTopicPage>((resolve) => {
              resolveOld = resolve;
            }),
        )
        .mockImplementationOnce(
          () =>
            new Promise<ShuiyuanTopicPage>((resolve) => {
              resolveNew = resolve;
            }),
        );
      await act(async () => {
        void queryClient.refetchQueries({
          queryKey: ['shuiyuan', 'feed', { kind: 'latest' }],
          exact: true,
        });
      });
      await waitFor(() => typeof resolveOld === 'function');
      await act(async () => {
        void queryClient.refetchQueries({
          queryKey: ['shuiyuan', 'feed', { kind: 'category', categoryId: 1 }],
          exact: true,
        });
      });
      await waitFor(() => typeof resolveNew === 'function');
      if (order === 'newerFirst') {
        await act(async () => {
          resolveNew({ topics: [makeSummary(true)], moreUrl: null });
        });
        await act(async () => {
          resolveOld({ topics: [makeSummary(false)], moreUrl: null });
        });
      } else {
        await act(async () => {
          resolveOld({ topics: [makeSummary(false)], moreUrl: null });
        });
        await act(async () => {
          resolveNew({ topics: [makeSummary(true)], moreUrl: null });
        });
      }
      await waitFor(
        () =>
          readFeed('latest')?.pages[0]?.topics[0]?.bookmarked === true &&
          readFeed('category')?.pages[0]?.topics[0]?.bookmarked === true,
      );
      expect(readFeed('latest')?.pages[0]?.topics[0]?.bookmarked).toBe(true);
      expect(readFeed('category')?.pages[0]?.topics[0]?.bookmarked).toBe(true);
    }

    // 同一轮 act 内依次兑现旧请求 false 与新请求 true
    let resolveSameOld!: (p: ShuiyuanTopicPage) => void;
    let resolveSameNew!: (p: ShuiyuanTopicPage) => void;
    api.topics
      .mockImplementationOnce(
        () =>
          new Promise<ShuiyuanTopicPage>((resolve) => {
            resolveSameOld = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<ShuiyuanTopicPage>((resolve) => {
            resolveSameNew = resolve;
          }),
      );
    await act(async () => {
      void queryClient.refetchQueries({
        queryKey: ['shuiyuan', 'feed', { kind: 'latest' }],
        exact: true,
      });
    });
    await waitFor(() => typeof resolveSameOld === 'function');
    await act(async () => {
      void queryClient.refetchQueries({
        queryKey: ['shuiyuan', 'feed', { kind: 'category', categoryId: 1 }],
        exact: true,
      });
    });
    await waitFor(() => typeof resolveSameNew === 'function');
    await act(async () => {
      resolveSameOld({ topics: [makeSummary(false)], moreUrl: null });
      resolveSameNew({ topics: [makeSummary(true)], moreUrl: null });
    });
    await waitFor(
      () =>
        readFeed('latest')?.pages[0]?.topics[0]?.bookmarked === true &&
        readFeed('category')?.pages[0]?.topics[0]?.bookmarked === true,
    );
    expect(readFeed('latest')?.pages[0]?.topics[0]?.bookmarked).toBe(true);
    expect(readFeed('category')?.pages[0]?.topics[0]?.bookmarked).toBe(true);
  });

  it('翻页挂起期间另一信息流更新收藏，次页返回后旧首页不被回退', async () => {
    api.state.mockResolvedValue({
      connected: true,
      username: 'sample',
      boundAt: '2026-12-01T00:00:00Z',
    });
    const makeSummary = (bookmarked: boolean) => ({
      id: 105,
      title: '翻页收藏一致性',
      excerpt: null,
      categoryId: 1,
      tags: [],
      postsCount: 1,
      views: 1,
      likeCount: 0,
      createdAt: '2026-12-01T00:00:00Z',
      lastPostedAt: '2026-12-02T00:00:00Z',
      pinned: false,
      closed: false,
      archetype: 'regular',
      bookmarked,
      authorUsername: 'alice',
      authorAvatarTemplate: null,
      lastPosterUsername: 'alice',
    });
    const readFeed = (kind: 'latest' | 'category') =>
      queryClient.getQueryData<{
        pages: Array<{ topics: Array<{ id: number; bookmarked: boolean }> }>;
      }>([
        'shuiyuan',
        'feed',
        kind === 'latest' ? { kind: 'latest' } : { kind: 'category', categoryId: 1 },
      ]);
    let resolvePage2!: (p: ShuiyuanTopicPage) => void;
    api.topics.mockImplementation(async (input) => {
      const feed = input.feed as { kind: string };
      if (feed.kind === 'latest' && !input.moreUrl) {
        return { topics: [makeSummary(false)], moreUrl: '/latest?page=2' };
      }
      if (feed.kind === 'latest' && input.moreUrl === '/latest?page=2') {
        return new Promise<ShuiyuanTopicPage>((resolve) => {
          resolvePage2 = resolve;
        });
      }
      return { topics: [makeSummary(true)], moreUrl: null };
    });

    await act(async () => {
      useShuiyuan.setState({ list: { kind: 'latest' }, reading: null });
    });
    render(<ShuiyuanView />);
    await waitFor(() => readFeed('latest')?.pages[0]?.topics[0]?.bookmarked === false);
    const latestObs = await waitFor(() => MockIntersectionObserver.instances.at(-1));
    await act(async () => {
      latestObs.callback(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        latestObs as unknown as IntersectionObserver,
      );
    });
    await waitFor(() => typeof resolvePage2 === 'function');

    await act(async () => {
      useShuiyuan.setState({ list: { kind: 'category', categoryId: 1 }, reading: null });
    });
    await waitFor(() => readFeed('category')?.pages[0]?.topics[0]?.bookmarked === true);
    expect(readFeed('latest')?.pages[0]?.topics[0]?.bookmarked).toBe(true);

    await act(async () => {
      resolvePage2({ topics: [], moreUrl: null });
    });
    await waitFor(() => (readFeed('latest')?.pages.length ?? 0) === 2);
    expect(readFeed('latest')?.pages[0]?.topics[0]?.bookmarked).toBe(true);
    expect(readFeed('category')?.pages[0]?.topics[0]?.bookmarked).toBe(true);
  });

  it('主题详情先于信息流返回时，晚到信息流仍合并最新收藏状态', async () => {
    api.state.mockResolvedValue({
      connected: true,
      username: 'sample',
      boundAt: '2026-12-01T00:00:00Z',
    });
    let resolveFeed!: (page: ShuiyuanTopicPage) => void;
    api.topics.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFeed = resolve;
        }),
    );
    api.topic.mockResolvedValueOnce({
      id: 99,
      title: '收藏合并测试',
      categoryId: null,
      tags: [],
      postsCount: 1,
      highestPostNumber: 1,
      likeCount: 0,
      views: 1,
      createdAt: '2026-12-01T00:00:00Z',
      lastPostedAt: '2026-12-02T00:00:00Z',
      closed: false,
      archetype: 'regular',
      bookmarked: true,
      stream: [1],
      posts: [
        {
          id: 1,
          postNumber: 1,
          username: 'alice',
          name: null,
          avatarTemplate: null,
          createdAt: '2026-12-01T00:00:00Z',
          cooked: '<p>先到详情</p>',
          replyToPostNumber: null,
          likeCount: 0,
          liked: false,
          yours: false,
        },
      ],
    });
    useShuiyuan.setState({ list: { kind: 'latest' }, reading: { topicId: 99, postNumber: null } });
    render(<ShuiyuanView />);
    await waitFor(() => container.textContent?.includes('先到详情'));
    await waitFor(() => typeof resolveFeed === 'function');
    await act(async () => {
      resolveFeed({
        topics: [
          {
            id: 99,
            title: '收藏合并测试',
            excerpt: null,
            categoryId: null,
            tags: [],
            postsCount: 1,
            views: 1,
            likeCount: 0,
            createdAt: '2026-12-01T00:00:00Z',
            lastPostedAt: '2026-12-02T00:00:00Z',
            pinned: false,
            closed: false,
            archetype: 'regular',
            bookmarked: false,
            authorUsername: 'alice',
            authorAvatarTemplate: null,
            lastPosterUsername: 'alice',
          },
        ],
        moreUrl: null,
      });
    });
    await waitFor(() => {
      const feedData = queryClient.getQueriesData<{
        pages: Array<{ topics: Array<{ id: number; bookmarked: boolean }> }>;
      }>({ queryKey: ['shuiyuan', 'feed'] });
      return feedData[0]?.[1]?.pages[0]?.topics[0]?.bookmarked === true;
    });
  });

  it('回复待决期间离帖重开保持发送禁用，重开快照已含该楼层时去重不重复渲染', async () => {
    api.state.mockResolvedValue({
      connected: true,
      username: 'sample',
      boundAt: '2026-12-01T00:00:00Z',
    });
    api.topics.mockResolvedValue({ topics: [], moreUrl: null });
    const post1 = {
      id: 1,
      postNumber: 1,
      username: 'alice',
      name: null,
      avatarTemplate: null,
      createdAt: '2026-12-01T00:00:00Z',
      cooked: '<p>一楼</p>',
      replyToPostNumber: null,
      likeCount: 0,
      liked: false,
      yours: false,
    };
    const post2 = {
      id: 2,
      postNumber: 2,
      username: 'sample',
      name: null,
      avatarTemplate: null,
      createdAt: '2026-12-01T00:00:00Z',
      cooked: '<p>新回复二楼</p>',
      replyToPostNumber: null,
      likeCount: 0,
      liked: false,
      yours: true,
    };
    api.topic
      .mockResolvedValueOnce({
        id: 100,
        title: '防重复提交与去重',
        categoryId: null,
        tags: [],
        postsCount: 1,
        highestPostNumber: 1,
        likeCount: 0,
        views: 1,
        createdAt: '2026-12-01T00:00:00Z',
        lastPostedAt: '2026-12-01T00:00:00Z',
        closed: false,
        archetype: 'regular',
        bookmarked: false,
        stream: [1],
        posts: [post1],
      })
      .mockResolvedValueOnce({
        id: 100,
        title: '防重复提交与去重',
        categoryId: null,
        tags: [],
        postsCount: 2,
        highestPostNumber: 2,
        likeCount: 0,
        views: 1,
        createdAt: '2026-12-01T00:00:00Z',
        lastPostedAt: '2026-12-01T00:00:00Z',
        closed: false,
        archetype: 'regular',
        bookmarked: false,
        stream: [1, 2],
        posts: [post1, post2],
      });
    let resolveReply!: (p: unknown) => void;
    api.reply.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveReply = resolve;
        }),
    );
    saveDraft(100, { text: 'draft' });
    useShuiyuan.setState({ reading: { topicId: 100, postNumber: null } });
    render(<ShuiyuanView />);
    const send1 = await waitFor(() =>
      Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('发布回复'),
      ),
    );
    await act(async () => {
      send1.click();
    });
    await waitFor(() => api.reply.mock.calls.length === 1);
    await act(async () => {
      useShuiyuan.setState({ reading: null });
    });
    await act(async () => {
      useShuiyuan.setState({ reading: { topicId: 100, postNumber: null } });
    });
    await waitFor(() => container.textContent?.includes('新回复二楼'));
    const send2 = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('发送中'),
    )!;
    expect(send2.disabled).toBe(true);
    await act(async () => {
      resolveReply(post2);
    });
    await waitFor(() => {
      const detail = queryClient.getQueryData<ShuiyuanTopicDetail>([
        'shuiyuan',
        'topic',
        100,
        null,
      ]);
      return detail?.posts.length === 2;
    });
    expect(container.querySelectorAll('[data-post-number="2"]')).toHaveLength(1);
    expect(api.reply).toHaveBeenCalledTimes(1);
  });

  it('同帖不同楼层切换后较晚发起的详情解析会同步当前楼层的收藏状态', async () => {
    api.state.mockResolvedValue({
      connected: true,
      username: 'sample',
      boundAt: '2026-12-01T00:00:00Z',
    });
    api.topics.mockResolvedValue({
      topics: [
        {
          id: 102,
          title: '同帖跨楼层收藏同步',
          excerpt: null,
          categoryId: null,
          tags: [],
          postsCount: 100,
          views: 1,
          likeCount: 0,
          createdAt: '2026-12-01T00:00:00Z',
          lastPostedAt: '2026-12-02T00:00:00Z',
          pinned: false,
          closed: false,
          archetype: 'regular',
          bookmarked: false,
          authorUsername: 'alice',
          authorAvatarTemplate: null,
          lastPosterUsername: 'alice',
        },
      ],
      moreUrl: null,
    });
    const makeDetail = (postNumber: number, bookmarked: boolean): ShuiyuanTopicDetail => ({
      id: 102,
      title: '同帖跨楼层收藏同步',
      categoryId: null,
      tags: [],
      postsCount: 100,
      highestPostNumber: 100,
      likeCount: 0,
      views: 1,
      createdAt: '2026-12-01T00:00:00Z',
      lastPostedAt: '2026-12-02T00:00:00Z',
      closed: false,
      archetype: 'regular',
      bookmarked,
      stream: [10, 100],
      posts: [
        {
          id: postNumber,
          postNumber,
          username: 'alice',
          name: null,
          avatarTemplate: null,
          createdAt: '2026-12-01T00:00:00Z',
          cooked: `<p>第 ${postNumber} 楼</p>`,
          replyToPostNumber: null,
          likeCount: 0,
          liked: false,
          yours: false,
        },
      ],
    });
    let resolveA!: (detail: ShuiyuanTopicDetail) => void;
    let resolveB!: (detail: ShuiyuanTopicDetail) => void;
    api.topic
      .mockImplementationOnce(
        () =>
          new Promise<ShuiyuanTopicDetail>((resolve) => {
            resolveA = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<ShuiyuanTopicDetail>((resolve) => {
            resolveB = resolve;
          }),
      );
    const readFeed = () =>
      queryClient.getQueryData<{
        pages: Array<{ topics: Array<{ id: number; bookmarked: boolean }> }>;
      }>(['shuiyuan', 'feed', { kind: 'latest' }]);
    const bookmarkButton = () =>
      container.querySelector<HTMLButtonElement>(
        'button[aria-label="收藏"], button[aria-label="取消收藏"]',
      );

    await act(async () => {
      useShuiyuan.setState({ list: { kind: 'latest' }, reading: { topicId: 102, postNumber: 10 } });
    });
    render(<ShuiyuanView />);
    await waitFor(
      () => typeof resolveA === 'function' && readFeed()?.pages[0]?.topics[0]?.id === 102,
    );
    await act(async () => {
      useShuiyuan.setState({ reading: { topicId: 102, postNumber: 100 } });
    });
    await waitFor(() => typeof resolveB === 'function');
    await act(async () => {
      useShuiyuan.setState({ reading: { topicId: 102, postNumber: 10 } });
    });
    expect(api.topic).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveA(makeDetail(10, false));
    });
    await waitFor(() => bookmarkButton()?.getAttribute('aria-pressed') === 'false');

    await act(async () => {
      resolveB(makeDetail(100, true));
    });
    await waitFor(() => bookmarkButton()?.getAttribute('aria-pressed') === 'true');
    expect(api.setBookmarked).not.toHaveBeenCalled();
    expect(
      queryClient.getQueryData<ShuiyuanTopicDetail>(['shuiyuan', 'topic', 102, 10])?.bookmarked,
    ).toBe(true);
    expect(readFeed()?.pages[0]?.topics[0]?.bookmarked).toBe(true);
  });

  it('信息流主动刷新返回新收藏状态时同步已有主题详情缓存', async () => {
    api.state.mockResolvedValue({
      connected: true,
      username: 'sample',
      boundAt: '2026-12-01T00:00:00Z',
    });
    const makeSummary = (bookmarked: boolean) => ({
      id: 102,
      title: '信息流刷新同步详情收藏',
      excerpt: null,
      categoryId: null,
      tags: [],
      postsCount: 100,
      views: 1,
      likeCount: 0,
      createdAt: '2026-12-01T00:00:00Z',
      lastPostedAt: '2026-12-02T00:00:00Z',
      pinned: false,
      closed: false,
      archetype: 'regular',
      bookmarked,
      authorUsername: 'alice',
      authorAvatarTemplate: null,
      lastPosterUsername: 'alice',
    });
    api.topics.mockResolvedValueOnce({ topics: [makeSummary(false)], moreUrl: null });
    api.topic.mockResolvedValueOnce({
      id: 102,
      title: '信息流刷新同步详情收藏',
      categoryId: null,
      tags: [],
      postsCount: 100,
      highestPostNumber: 100,
      likeCount: 0,
      views: 1,
      createdAt: '2026-12-01T00:00:00Z',
      lastPostedAt: '2026-12-02T00:00:00Z',
      closed: false,
      archetype: 'regular',
      bookmarked: false,
      stream: [10],
      posts: [
        {
          id: 10,
          postNumber: 10,
          username: 'alice',
          name: null,
          avatarTemplate: null,
          createdAt: '2026-12-01T00:00:00Z',
          cooked: '<p>第 10 楼</p>',
          replyToPostNumber: null,
          likeCount: 0,
          liked: false,
          yours: false,
        },
      ],
    });
    const readFeed = () =>
      queryClient.getQueryData<{
        pages: Array<{ topics: Array<{ id: number; bookmarked: boolean }> }>;
      }>(['shuiyuan', 'feed', { kind: 'latest' }]);
    const bookmarkButton = () =>
      container.querySelector<HTMLButtonElement>(
        'button[aria-label="收藏"], button[aria-label="取消收藏"]',
      );

    await act(async () => {
      useShuiyuan.setState({ list: { kind: 'latest' }, reading: { topicId: 102, postNumber: 10 } });
    });
    render(<ShuiyuanView />);
    await waitFor(
      () =>
        readFeed()?.pages[0]?.topics[0]?.bookmarked === false &&
        queryClient.getQueryData<ShuiyuanTopicDetail>(['shuiyuan', 'topic', 102, 10])
          ?.bookmarked === false &&
        bookmarkButton()?.getAttribute('aria-pressed') === 'false',
    );

    api.topics.mockResolvedValueOnce({ topics: [makeSummary(true)], moreUrl: null });
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ['shuiyuan', 'feed'], exact: false });
    });
    await waitFor(() => bookmarkButton()?.getAttribute('aria-pressed') === 'true');
    expect(readFeed()?.pages[0]?.topics[0]?.bookmarked).toBe(true);
    expect(
      queryClient.getQueryData<ShuiyuanTopicDetail>(['shuiyuan', 'topic', 102, 10])?.bookmarked,
    ).toBe(true);
  });
});
