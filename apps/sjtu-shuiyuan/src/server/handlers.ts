import { basename } from 'node:path';
import type { AppContext } from '@dela-agent/sdk';
import { z } from 'zod';
import { shuiyuanTopicUrl, type Shuiyuan } from './api';
import { notifications } from './notice-source';
import { exportTopic } from './export';

const id = z.int().positive();
const optionalPageInput = z.union([
  z.undefined(),
  z.strictObject({ moreUrl: z.string().max(500).optional() }),
]);

export function handlers(context: AppContext, api: Shuiyuan) {
  const read = async (targetId: string | null) => {
    await api.markNotificationsRead(targetId);
    context.publish('notificationsRead', { id: targetId });
  };
  return {
    async call(method: string, input: unknown) {
      switch (method) {
        case 'state':
          return api.state();
        case 'startAuth':
          return api.startAuth();
        case 'bind':
          return api.bind(input);
        case 'unbind':
          return api.unbind();
        case 'siteStructure':
          return api.siteStructure();
        case 'topics': {
          const { feed, moreUrl } = z
            .strictObject({ feed: z.unknown(), moreUrl: z.string().max(500).optional() })
            .parse(input);
          return api.topics(feed, moreUrl);
        }
        case 'topic': {
          const { id: topicId, postNumber } = z
            .strictObject({ id, postNumber: id.optional() })
            .parse(input);
          return api.topic(topicId, postNumber);
        }
        case 'posts': {
          const { topicId, postIds } = z
            .strictObject({ topicId: id, postIds: z.array(id).min(1).max(100) })
            .parse(input);
          return api.posts(topicId, postIds);
        }
        case 'locatePost':
          return api.locatePost(id.parse(input));
        case 'bookmarks': {
          const parsed = optionalPageInput.parse(input);
          return api.bookmarks(parsed?.moreUrl);
        }
        case 'messages': {
          const parsed = optionalPageInput.parse(input);
          return api.messages(parsed?.moreUrl);
        }
        case 'notifications':
          return api.notifications();
        case 'markNotificationsRead': {
          const parsed = z
            .union([z.undefined(), z.null(), z.strictObject({ id: z.union([id, z.null()]) })])
            .parse(input);
          const targetId = parsed && parsed.id !== null ? String(parsed.id) : null;
          await read(targetId);
          await context.refresh('notifications');
          return;
        }
        case 'counts':
          return api.counts();
        case 'reply': {
          const { topicId, raw, replyToPostNumber } = z
            .strictObject({
              topicId: id,
              raw: z.string().trim().min(1).max(20000),
              replyToPostNumber: id.max(100000).optional(),
            })
            .parse(input);
          return api.reply(topicId, raw, replyToPostNumber);
        }
        case 'upload': {
          const { fileName, base64 } = z
            .strictObject({
              fileName: z.string().trim().min(1).max(255),
              base64: z.string().min(1).max(28_000_000),
            })
            .parse(input);
          return api.upload(fileName, base64);
        }
        case 'message': {
          const { to, title, raw } = z
            .strictObject({
              to: z.array(z.string().trim().min(1).max(60)).min(1).max(10),
              title: z.string().trim().min(1).max(255),
              raw: z.string().trim().min(1).max(20000),
            })
            .parse(input);
          return api.message(to, title, raw);
        }
        case 'setBookmarked': {
          const { topicId, on } = z.strictObject({ topicId: id, on: z.boolean() }).parse(input);
          return api.setBookmarked(topicId, on);
        }
        case 'setLiked': {
          const { postId, liked } = z.strictObject({ postId: id, liked: z.boolean() }).parse(input);
          return api.setLiked(postId, liked);
        }
        case 'projects':
          return (await context.workspace.listProjects()).map(({ id, name }) => ({ id, name }));
        case 'exportToProject': {
          const { topicId, target } = z
            .strictObject({
              topicId: id,
              target: z.discriminatedUnion('kind', [
                z.strictObject({ kind: z.literal('folder') }),
                z.strictObject({ kind: z.literal('project'), id: z.string().min(1).max(512) }),
                z.strictObject({
                  kind: z.literal('new'),
                  name: z
                    .string()
                    .trim()
                    .min(1, '请填写项目名称')
                    .max(160)
                    .regex(/^[^\\/:*?"<>|\p{Cc}]+$/u, '项目名称不能包含路径或特殊字符')
                    .refine(
                      (value) => !value.startsWith('.') && !value.endsWith('.'),
                      '项目名称不能用点号开头或结尾',
                    ),
                }),
              ]),
            })
            .parse(input);
          const path = await exportTopic(context, api, topicId, target);
          return path ? { name: basename(path) } : null;
        }
        case 'openInBrowser':
          return context.workbench.openExternal(shuiyuanTopicUrl(input));
        case 'media':
          return api.media(z.string().min(1).max(8192).parse(input));
        default:
          throw new Error('未知的水源页面操作');
      }
    },
    provide: {
      account: async () => (await api.state()).username,
      async 'notifications.pull'() {
        if (!(await api.state()).connected) return [];
        return notifications(await api.notifications());
      },
    },
  };
}
