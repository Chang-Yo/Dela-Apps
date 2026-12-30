import type { AppContext, UrlResource } from '@dela-agent/sdk';
import { SHUIYUAN_HOST } from '../contract';
import {
  noteShuiyuanResponse,
  recordShuiyuanRequest,
  waitForShuiyuanBackgroundSlot,
  type ShuiyuanBudget,
} from './budget';

const forum = 'https://' + SHUIYUAN_HOST;
const storage = 'https://shuiyuan.s3.jcloud.sjtu.edu.cn';

export const imageExtensions: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/bmp': 'bmp',
};

type Credential = { key: string; clientId: string };

// 每一跳都重新检查域名并重新生成请求头。站点会将部分图片重定向到对象存储，
// 禁止将用户令牌带到存储端，也不能让帖子里的任意外链变成带凭据的代理请求。
export async function fetchShuiyuanAsset(
  initial: URL,
  credential: Credential,
  purpose: 'view' | 'export',
  signal: AbortSignal,
  budget?: ShuiyuanBudget,
) {
  let url = initial;
  for (let attempt = 0; attempt < 5; attempt++) {
    signal.throwIfAborted();
    const site = url.origin === forum;
    if ((!site && url.origin !== storage) || url.username || url.password) return null;
    const keyed = site && !/^\/(?:images|user_avatar|letter_avatar_proxy)\//.test(url.pathname);
    if (keyed) {
      if (purpose === 'export') {
        if (budget) await budget.waitForBackgroundSlot(signal);
        else await waitForShuiyuanBackgroundSlot(signal);
      } else if (budget) budget.recordRequest();
      else recordShuiyuanRequest();
    }
    const headers: Record<string, string> = keyed
      ? { 'User-Api-Key': credential.key, 'User-Api-Client-Id': credential.clientId }
      : {};
    const response = await fetch(url.href, {
      headers,
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
    });
    if (keyed) {
      if (budget) budget.noteResponse(response);
      else noteShuiyuanResponse(response);
    }
    if (keyed && purpose === 'export' && response.status === 429) {
      await response.body?.cancel().catch(() => {});
      continue;
    }
    const location = response.headers.get('location');
    if (response.status >= 300 && response.status < 400 && location) {
      await response.body?.cancel().catch(() => {});
      url = new URL(location, url);
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? '';
    return { url, headers, response, type };
  }
  return null;
}

export async function readBytes(response: Response, limit: number): Promise<Buffer | null> {
  if (!response.body) return null;
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body.cancel().catch(() => {});
    return null;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks, size);
    size += value.length;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
}

export async function viewAsset(
  context: AppContext,
  initial: URL,
  credential: Credential,
  signal: AbortSignal,
  options?: {
    budget?: ShuiyuanBudget;
    onResource?: (resource: UrlResource) => Promise<void> | void;
  },
): Promise<string | null> {
  if (!(await context.permissions.query('resources.url')))
    throw new Error('请在应用管理中允许水源加载媒体');
  const asset = await fetchShuiyuanAsset(initial, credential, 'view', signal, options?.budget);
  if (!asset) return null;
  const { url, headers, response, type } = asset;
  if (!Object.hasOwn(imageExtensions, type) && !/^(audio|video)\//.test(type)) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  // 头像和普通配图直接复用第一次请求的结果，较大的附件由宿主处理分段播放。
  const size = Number(response.headers.get('content-length'));
  const limit = 1024 * 1024;
  if (type.startsWith('image/') && size <= limit) {
    const bytes = await readBytes(response, limit);
    if (bytes) return 'data:' + type + ';base64,' + bytes.toString('base64');
  } else await response.body?.cancel().catch(() => {});
  signal.throwIfAborted();
  const resource = await context.resources.url({ url: url.href, headers });
  if (signal.aborted) {
    await context.resources.release(resource).catch(() => {});
    signal.throwIfAborted();
  }
  let tracked = false;
  try {
    if (options?.onResource) {
      tracked = true;
      await options.onResource(resource);
    }
  } catch (error) {
    if (!tracked) await context.resources.release(resource).catch(() => {});
    throw error;
  }
  signal.throwIfAborted();
  return resource.url;
}
