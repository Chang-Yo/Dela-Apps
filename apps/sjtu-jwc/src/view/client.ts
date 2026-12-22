import { ready } from '@dela-agent/sdk/client';
import { showToast } from '../../../../shared/feedback';
import type { JwcNotice, JwcSummary } from '../contract';

export const errorMessage = (reason: unknown) =>
  reason instanceof Error ? reason.message : String(reason);
async function call<T>(method: string, input: unknown) {
  return (await ready).backend.call<T>(method, input);
}
export const jwcClient = {
  list: (force = false) => call<JwcSummary[]>('list', force),
  read: (id: string | null) => call<void>('read', id),
  notice: (id: string) => call<JwcNotice>('notice', id),
  media: (url: string) => call<string>('media', url),
  captcha: (input: { noticeId: string; attachmentId: string }) =>
    call<{ token: string; image: string }>('captcha', input),
  download: (input: { token: string; code: string }) =>
    call<{ status: 'saved' | 'canceled' | 'invalid-code' }>('download', input),
};
export async function openExternal(url: string) {
  try {
    await (await ready).host.workbench.openExternal(url);
  } catch (error) {
    showToast({ tone: 'danger', title: '无法打开链接', description: errorMessage(error) });
  }
}
