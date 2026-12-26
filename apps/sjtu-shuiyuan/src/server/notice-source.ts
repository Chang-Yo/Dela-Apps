import type { ShuiyuanNotificationItem } from '../contract';
import type { AppNotice } from '@dela-agent/sdk';

function shuiyuanTitle(item: ShuiyuanNotificationItem): string {
  if (item.fancyTitle) return item.fancyTitle;
  return item.displayUsername ? `${item.displayUsername} 有新的互动` : '水源有新的动态';
}

export function notifications(items: ShuiyuanNotificationItem[]): AppNotice[] {
  const seen = new Date().toISOString();
  const result: AppNotice[] = [];
  for (const item of items) {
    const params = item.topicId
      ? { topicId: item.topicId, ...(item.postNumber ? { postNumber: item.postNumber } : {}) }
      : item.type === 19 && item.originalPostId
        ? { postId: item.originalPostId }
        : null;
    if (!params) continue;
    const created = Date.parse(item.createdAt);
    result.push({
      id: String(item.id),
      title: shuiyuanTitle(item),
      body:
        'postId' in params
          ? (item.displayUsername ?? '有人') + ' 赞了你的 ' + item.count + ' 个帖子'
          : (item.displayUsername ?? ''),
      createdAt: Number.isFinite(created) ? new Date(created).toISOString() : seen,
      readAt: item.read ? seen : null,
      params,
      count: Math.max(1, item.count),
    });
    if (result.length === 200) break;
  }
  return result;
}
