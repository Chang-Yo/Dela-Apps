import { basename } from 'node:path';
import type { AppContext } from '@dela-agent/sdk';
import { z } from 'zod';
import { shuiyuanTopicUrl, type Shuiyuan } from './api';
import { notifications } from './notice-source';
import { exportTopic } from './export';

const id = z.int().positive();

export function handlers(context: AppContext, api: Shuiyuan) {
  const read = async (id: string | null) => {
    await api.markNotificationsRead(id);
    context.publish('notificationsRead', { id });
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
            .object({ feed: z.unknown(), moreUrl: z.string().optional() })
            .parse(input);
          return api.topics(feed, moreUrl);
        }
        case 'topic': {
          const { id: topicId, postNumber } = z
            .object({ id, postNumber: id.optional() })
            .parse(input);
          return api.topic(topicId, postNumber);
        }
        case 'posts': {
          const { topicId, postIds } = z
            .object({ topicId: id, postIds: z.array(id).min(1).max(100) })
            .parse(input);
          return api.posts(topicId, postIds);
        }
        case 'locatePost':
          return api.locatePost(input);
        case 'bookmarks':
          return api.bookmarks();
        case 'messages':
          return api.messages();
        case 'notifications':
          return api.notifications();
        case 'markNotificationsRead':
          await read(null);
          await context.invalidate();
          return;
        case 'counts':
          return api.counts();
        case 'reply': {
          const { topicId, raw, replyToPostNumber } = z
            .object({ topicId: id, raw: z.string(), replyToPostNumber: id.optional() })
            .parse(input);
          return api.reply(topicId, raw, replyToPostNumber);
        }
        case 'upload': {
          const { fileName, base64 } = z
            .object({ fileName: z.string(), base64: z.string() })
            .parse(input);
          return api.upload(fileName, base64);
        }
        case 'message': {
          const { to, title, raw } = z
            .object({ to: z.array(z.string()), title: z.string(), raw: z.string() })
            .parse(input);
          return api.message(to, title, raw);
        }
        case 'setBookmarked': {
          const { topicId, on } = z.object({ topicId: id, on: z.boolean() }).parse(input);
          return api.setBookmarked(topicId, on);
        }
        case 'setLiked': {
          const { postId, liked } = z.object({ postId: id, liked: z.boolean() }).parse(input);
          return api.setLiked(postId, liked);
        }
        case 'projects':
          return (await context.projects.list()).map(({ id, name }) => ({ id, name }));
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
    async provide(method: string, input: unknown) {
      switch (method) {
        case 'account':
          return (await api.state()).username;
        case 'notifications.pull': {
          if (!(await api.state()).connected) return [];
          return notifications(await api.notifications());
        }
        case 'notifications.read': {
          const { id } = z
            .object({
              id: z
                .string()
                .regex(/^[1-9][0-9]*$/)
                .nullable(),
            })
            .parse(input);
          return read(id);
        }
        default:
          throw new Error('未知的水源宿主操作');
      }
    },
  };
}
