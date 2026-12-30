import { ready } from '@dela-agent/sdk/client';
import type {
  ShuiyuanBookmarkPage,
  ShuiyuanCounts,
  ShuiyuanFeed,
  ShuiyuanExportTarget,
  ShuiyuanNotificationItem,
  ShuiyuanPost,
  ShuiyuanSiteStructure,
  ShuiyuanState,
  ShuiyuanTopicDetail,
  ShuiyuanTopicLink,
  ShuiyuanTopicPage,
  ShuiyuanUpload,
} from '../contract';

async function call<T>(name: string, input?: unknown) {
  return (await ready).backend.call<T>(name, input);
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export const shuiyuanClient = {
  state: () => call<ShuiyuanState>('state'),
  startAuth: () => call<void>('startAuth'),
  bind: (payload: string) => call<ShuiyuanState>('bind', payload),
  unbind: () => call<boolean>('unbind'),
  siteStructure: () => call<ShuiyuanSiteStructure>('siteStructure'),
  topics: (input: { feed: ShuiyuanFeed; moreUrl?: string }) =>
    call<ShuiyuanTopicPage>('topics', input),
  topic: (input: { id: number; postNumber?: number }) => call<ShuiyuanTopicDetail>('topic', input),
  posts: (input: { topicId: number; postIds: number[] }) => call<ShuiyuanPost[]>('posts', input),
  locatePost: (postId: number) => call<ShuiyuanTopicLink>('locatePost', postId),
  bookmarks: (moreUrl?: string) =>
    call<ShuiyuanBookmarkPage>('bookmarks', moreUrl ? { moreUrl } : undefined),
  messages: (moreUrl?: string) =>
    call<ShuiyuanTopicPage>('messages', moreUrl ? { moreUrl } : undefined),
  notifications: () => call<ShuiyuanNotificationItem[]>('notifications'),
  markNotificationsRead: (id?: number) =>
    call<void>('markNotificationsRead', id === undefined ? undefined : { id }),
  counts: () => call<ShuiyuanCounts>('counts'),
  reply: (input: { topicId: number; raw: string; replyToPostNumber?: number }) =>
    call<ShuiyuanPost>('reply', input),
  upload: (input: { fileName: string; base64: string }) => call<ShuiyuanUpload>('upload', input),
  message: (input: { to: string[]; title: string; raw: string }) => call<number>('message', input),
  setBookmarked: (input: { topicId: number; on: boolean }) => call<boolean>('setBookmarked', input),
  setLiked: (input: { postId: number; liked: boolean }) => call<void>('setLiked', input),
  projects: () => call<{ id: string; name: string }[]>('projects'),
  exportToProject: (topicId: number, target: ShuiyuanExportTarget) =>
    call<{ name: string } | null>('exportToProject', { topicId, target }),
  openInBrowser: (topicId: number) => call<void>('openInBrowser', topicId),
  openExternal: async (url: string) => (await ready).host.workbench.openExternal(url),
  media: (url: string) => call<string | null>('media', url),
};
