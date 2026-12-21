import type { AppContext } from '@dela-agent/sdk';
import { z } from 'zod';
import { noticeId } from '../contract';
import type { Jwc } from './jwc';

export function handlers(context: AppContext, api: Jwc) {
  return {
    async call(method: string, input: unknown) {
      switch (method) {
        case 'list': {
          const items = await api.list(z.boolean().parse(input));
          if (input) await context.invalidate();
          return items;
        }
        case 'notice':
          return api.notice(noticeId.parse(input));
        case 'read':
          await api.markRead(noticeId.nullable().parse(input));
          await context.invalidate();
          return;
        case 'captcha': {
          const args = z
            .strictObject({ noticeId, attachmentId: z.string().min(1).max(128) })
            .parse(input);
          return api.captcha(args.noticeId, args.attachmentId);
        }
        case 'download': {
          const { token, code } = z
            .strictObject({
              token: z.uuid(),
              code: z
                .string()
                .trim()
                .regex(/^\d{4}$/, '请输入四位验证码'),
            })
            .parse(input);
          return api.download(token, code);
        }
        case 'media':
          return api.media(z.string().min(1).max(8192).parse(input));
        default:
          throw new Error('未知的教务通知页面操作');
      }
    },
    async provide(method: string, input: unknown) {
      switch (method) {
        case 'account':
          return 'students';
        case 'search.query': {
          const { query, limit } = z
            .object({ query: z.string().max(1024), limit: z.int().nonnegative() })
            .parse(input);
          return api.search(query, limit);
        }
        case 'notifications.pull':
          return api.pull(z.object({ force: z.boolean() }).parse(input).force);
        case 'notifications.read':
          return api.markRead(z.object({ id: noticeId.nullable() }).parse(input).id);
        default:
          throw new Error('未知的教务通知宿主操作');
      }
    },
  };
}
