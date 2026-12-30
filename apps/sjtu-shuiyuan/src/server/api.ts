import type { AppContext, UrlResource } from '@dela-agent/sdk';
import { fetchShuiyuanAsset, viewAsset } from './media';
import { generateKeyPairSync, privateDecrypt, randomBytes, constants } from 'node:crypto';
import { z } from 'zod';
import {
  MEDIA_RELEASED_ERROR_MESSAGE,
  type ShuiyuanBookmarkPage,
  type ShuiyuanCategory,
  type ShuiyuanCounts,
  type ShuiyuanCustomEmoji,
  type ShuiyuanFeed,
  type ShuiyuanNotificationItem,
  type ShuiyuanPost,
  type ShuiyuanSiteStructure,
  type ShuiyuanState,
  type ShuiyuanTag,
  type ShuiyuanTopicDetail,
  type ShuiyuanTopicLink,
  type ShuiyuanTopicPage,
  type ShuiyuanTopicSummary,
  type ShuiyuanUpload,
} from '../contract';
import { createShuiyuanBudget } from './budget';

export const SHUIYUAN_ORIGIN = 'https://shuiyuan.sjtu.edu.cn';
// 授权页请求形态：不带 auth_redirect，
// 站点在页面内展示加密密文，由用户复制回 Delion 粘贴绑定。read+write：回复与私信需要写权限。
const SHUIYUAN_SCOPES = 'read,write';
const REQUEST_TIMEOUT_MS = 15000;

interface PendingAuth {
  privPem: string;
  clientId: string;
  nonce: string;
}

const decryptedPayloadSchema = z.object({
  key: z.string().min(1),
  nonce: z.string().min(1),
});

/** 站点把「精品」做成中文 tag；实测仅 `/tag/<中文名>.json` 可过滤（slug 形态 404）。 */
const SHUIYUAN_FEATURED_TAG = '精品';
const STRUCTURE_TTL_MS = 10 * 60 * 1000;
const COUNTS_TTL_MS = 60 * 1000;

const feedInputSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('latest') }),
  z.strictObject({ kind: z.literal('featured') }),
  z.strictObject({ kind: z.literal('category'), categoryId: z.number().int().positive() }),
  z.strictObject({ kind: z.literal('tag'), tag: z.string().trim().min(1).max(60) }),
  z.strictObject({ kind: z.literal('search'), query: z.string().trim().min(1).max(200) }),
]);
export class ShuiyuanInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ShuiyuanInputError';
  }
}

const moreUrlSchema = z
  .string()
  .startsWith('/')
  .max(500)
  .refine((value) => {
    if (value.startsWith('//')) return false;
    if (/[\p{Cc}\p{Cf}]/u.test(value)) return false;
    const rawPath = value.split('?')[0] ?? '';
    const isUnsafePath = (path: string) =>
      /[\p{Cc}\p{Cf}]/u.test(path) ||
      path.includes('\\') ||
      path.split('/').some((segment) => segment === '..' || segment === '.');
    if (isUnsafePath(rawPath)) return false;
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(rawPath);
    } catch {
      return false;
    }
    if (isUnsafePath(decodedPath)) return false;
    try {
      const normalized = new URL(value, SHUIYUAN_ORIGIN);
      return (
        normalized.origin === SHUIYUAN_ORIGIN &&
        decodeURIComponent(normalized.pathname) === decodedPath
      );
    } catch {
      return false;
    }
  }, '分页地址无效');

export type ShuiyuanRequestOptions = AbortSignal | { signal?: AbortSignal; background?: boolean };

function normalizeRequestOptions(options?: ShuiyuanRequestOptions): {
  signal?: AbortSignal;
  background: boolean;
} {
  if (!options) return { background: false };
  if (options instanceof AbortSignal) return { signal: options, background: true };
  return { signal: options.signal, background: Boolean(options.background) };
}

function mergeRequestOptions(
  requestOptions?: ShuiyuanRequestOptions,
  signal?: AbortSignal,
): ShuiyuanRequestOptions | undefined {
  if (!signal) return requestOptions;
  if (!requestOptions) return { signal };
  const normalized = normalizeRequestOptions(requestOptions);
  return {
    background: normalized.background,
    signal: normalized.signal ? AbortSignal.any([normalized.signal, signal]) : signal,
  };
}

const MAX_URL_RESOURCES = 64;
const MAX_BOOKMARK_SCAN_PAGES = 20;

/** 水源 topic 的 tags 元素是 {id,name,slug} 对象而非字符串（实测），统一取 name。 */
const rawTagSchema = z.union([
  z.string(),
  z
    .object({ name: z.string() })
    .passthrough()
    .transform((tag) => tag.name),
]);

/** posters[].description 形如 "Original Poster, Most Recent Poster"。 */
const rawPosterSchema = z
  .object({ user_id: z.number().nullish(), description: z.string().nullish() })
  .passthrough();

/** topic_list 顶层 users[]：posters[].user_id 经此查到楼主用户名与头像。 */
const rawUserSchema = z
  .object({
    id: z.number().nullish(),
    username: z.string().nullish(),
    avatar_template: z.string().nullish(),
  })
  .passthrough();

type RawUser = z.infer<typeof rawUserSchema>;

const rawTopicSchema = z
  .object({
    id: z.number(),
    title: z.string().nullish(),
    fancy_title: z.string().nullish(),
    excerpt: z.string().nullish(),
    category_id: z.number().nullish(),
    tags: z.array(rawTagSchema).nullish(),
    posts_count: z.number().nullish(),
    views: z.number().nullish(),
    like_count: z.number().nullish(),
    created_at: z.string().nullish(),
    last_posted_at: z.string().nullish(),
    pinned: z.boolean().nullish(),
    closed: z.boolean().nullish(),
    bookmarked: z.boolean().nullish(),
    archetype: z.string().nullish(),
    last_poster_username: z.string().nullish(),
    posters: z.array(rawPosterSchema).nullish(),
  })
  .passthrough();

const rawPostSchema = z
  .object({
    id: z.number(),
    post_number: z.number(),
    username: z.string(),
    display_username: z.string().nullish(),
    name: z.string().nullish(),
    avatar_template: z.string().nullish(),
    created_at: z.string().nullish(),
    cooked: z.string().nullish(),
    reply_to_post_number: z.number().nullish(),
    yours: z.boolean().nullish(),
    actions_summary: z
      .array(
        z
          .object({
            id: z.number(),
            count: z.number().nullish(),
            acted: z.boolean().nullish(),
            can_act: z.boolean().nullish(),
          })
          .passthrough(),
      )
      .nullish(),
  })
  .passthrough();

const rawTopicListSchema = z
  .object({
    topic_list: z
      .object({
        topics: z.array(rawTopicSchema).nullish(),
        more_topics_url: z.string().nullish(),
      })
      .passthrough()
      .nullish(),
    users: z.array(rawUserSchema).nullish(),
  })
  .passthrough();

const rawDetailSchema = rawTopicSchema.extend({
  highest_post_number: z.number().nullish(),
  post_stream: z
    .object({
      stream: z.array(z.number()).nullish(),
      posts: z.array(rawPostSchema).nullish(),
    })
    .passthrough()
    .nullish(),
});

const rawNotificationSchema = z
  .object({
    id: z.number(),
    notification_type: z.number(),
    read: z.boolean().nullish(),
    high_priority: z.boolean().nullish(),
    created_at: z.string().nullish(),
    topic_id: z.number().nullish(),
    post_number: z.number().nullish(),
    fancy_title: z.string().nullish(),
    data: z
      .object({
        display_username: z.string().nullish(),
        topic_title: z.string().nullish(),
        count: z.number().nullish(),
        original_post_id: z.number().nullish(),
      })
      .passthrough()
      .nullish(),
  })
  .passthrough();

const rawBookmarkSchema = z
  .object({
    id: z.number(),
    created_at: z.string().nullish(),
    title: z.string().nullish(),
    fancy_title: z.string().nullish(),
    excerpt: z.string().nullish(),
    topic_id: z.number().nullish(),
    bookmarkable_id: z.number().nullish(),
    bookmarkable_type: z.string().nullish(),
    linked_post_number: z.number().nullish(),
  })
  .passthrough();

function mapTopic(
  raw: z.infer<typeof rawTopicSchema>,
  users: ReadonlyMap<number, RawUser>,
): ShuiyuanTopicSummary {
  // 楼主 = posters 中标注 Original Poster 的那位，缺标注时取第一位。
  const opPoster =
    raw.posters?.find((poster) => poster.description?.includes('Original Poster')) ??
    raw.posters?.[0];
  const author =
    opPoster?.user_id === null || opPoster?.user_id === undefined
      ? undefined
      : users.get(opPoster.user_id);
  return {
    id: raw.id,
    title: raw.title ?? raw.fancy_title ?? '(无标题)',
    excerpt: raw.excerpt ?? null,
    categoryId: raw.category_id ?? null,
    tags: raw.tags ?? [],
    postsCount: raw.posts_count ?? 0,
    views: raw.views ?? null,
    likeCount: raw.like_count ?? null,
    createdAt: raw.created_at ?? '',
    lastPostedAt: raw.last_posted_at ?? null,
    pinned: raw.pinned ?? false,
    closed: raw.closed ?? false,
    bookmarked: raw.bookmarked ?? false,
    archetype: raw.archetype ?? 'regular',
    lastPosterUsername: raw.last_poster_username ?? null,
    authorUsername: author?.username ?? null,
    authorAvatarTemplate: author?.avatar_template ?? null,
  };
}

function usersById(payload: readonly RawUser[] | null | undefined): ReadonlyMap<number, RawUser> {
  const map = new Map<number, RawUser>();
  for (const user of payload ?? []) {
    if (user.id !== null && user.id !== undefined) map.set(user.id, user);
  }
  return map;
}

function mapPost(raw: z.infer<typeof rawPostSchema>): ShuiyuanPost {
  // 帖子点赞数在 actions_summary（id=2 为 like）而非顶层字段。
  const like = raw.actions_summary?.find((action) => action.id === 2);
  return {
    id: raw.id,
    postNumber: raw.post_number,
    // 引用、@ 与回复目标都要站点用户名；display_username 可能是显示名。
    username: raw.username,
    name: raw.name ?? null,
    avatarTemplate: raw.avatar_template ?? null,
    createdAt: raw.created_at ?? '',
    cooked: raw.cooked ?? '',
    replyToPostNumber: raw.reply_to_post_number ?? null,
    likeCount: like?.count ?? null,
    liked: like?.acted ?? false,
    yours: raw.yours ?? false,
  };
}

export function shuiyuanTopicUrl(topicIdInput: unknown): string {
  const topicId = z.number().int().positive().parse(topicIdInput);
  return `${SHUIYUAN_ORIGIN}/t/topic/${topicId}`;
}

const secret = 'shuiyuan-key';
const credentialSchema = z.object({
  key: z.string().min(1),
  clientId: z.string().min(1),
  username: z.string().min(1),
  boundAt: z.string().min(1),
});

export function shuiyuan(context: AppContext) {
  // 私钥只在本次授权期间保留在应用后端。完成绑定后仅存站点签发的令牌。
  let pendingAuth: PendingAuth | null = null;
  let binding = false;
  let disposed = false;
  let session = new AbortController();
  const budget = createShuiyuanBudget();
  const urlResources = new Map<string, { resource: UrlResource; sourceUrl?: string }>();
  let pendingRelease: Promise<void> = Promise.resolve();

  const onHostAbort = () => {
    void dispose();
  };
  if (context.signal.aborted) {
    disposed = true;
    session.abort();
  } else {
    context.signal.addEventListener('abort', onHostAbort, { once: true });
  }

  async function safeReleaseResource(entry: { resource: UrlResource; sourceUrl?: string }) {
    try {
      await Promise.resolve(context.resources.release(entry.resource));
    } catch {
      // 单个宿主释放失败不阻塞其他句柄清理
    }
    if (!disposed) {
      context.publish('mediaReleased', {
        id: entry.resource.id,
        url: entry.resource.url,
        ...(entry.sourceUrl ? { sourceUrl: entry.sourceUrl } : {}),
      });
    }
  }

  async function releaseAllUrlResources(): Promise<void> {
    const prev = pendingRelease;
    if (urlResources.size === 0) {
      await prev;
      return;
    }
    const handles = [...urlResources.values()];
    urlResources.clear();
    const batch = Promise.allSettled(handles.map((entry) => safeReleaseResource(entry))).then(
      () => undefined,
    );
    pendingRelease = Promise.all([prev, batch]).then(() => undefined);
    await pendingRelease;
  }

  async function trackUrlResource(resource: UrlResource, sourceUrl?: string): Promise<void> {
    const active = session.signal;
    if (disposed || active.aborted || context.signal.aborted) {
      await safeReleaseResource({ resource, sourceUrl });
      active.throwIfAborted();
      context.signal.throwIfAborted();
      throw new DOMException('The operation was aborted.', 'AbortError');
    }
    urlResources.delete(resource.id);
    urlResources.set(resource.id, { resource, sourceUrl });
    while (urlResources.size > MAX_URL_RESOURCES) {
      const oldest = urlResources.entries().next().value;
      if (!oldest) break;
      urlResources.delete(oldest[0]);
      await safeReleaseResource(oldest[1]);
    }
    if (disposed || active.aborted || context.signal.aborted) {
      if (urlResources.delete(resource.id)) {
        await safeReleaseResource({ resource, sourceUrl });
      }
      active.throwIfAborted();
      context.signal.throwIfAborted();
      throw new DOMException('The operation was aborted.', 'AbortError');
    }
    if (urlResources.get(resource.id)?.resource !== resource) {
      throw new Error(MEDIA_RELEASED_ERROR_MESSAGE);
    }
  }

  async function readCredential() {
    const value = await context.secrets.get(secret);
    if (value === null) return { status: 'missing' as const };
    try {
      return {
        status: 'valid' as const,
        credential: credentialSchema.parse(JSON.parse(value)),
      };
    } catch {
      return { status: 'corrupted' as const };
    }
  }

  async function requireCredential() {
    const loaded = await readCredential();
    if (loaded.status === 'corrupted') {
      throw new Error('水源授权记录损坏，请重新绑定水源社区');
    }
    if (loaded.status === 'missing') {
      throw new Error('尚未绑定水源社区');
    }
    return loaded.credential;
  }

  function resetLocalState(isDispose: boolean) {
    if (isDispose) disposed = true;
    session.abort();
    if (!disposed) session = new AbortController();
    pendingAuth = null;
    cachedCounts = null;
    cachedStructure = null;
    budget.reset();
  }

  async function accountChanged() {
    resetLocalState(false);
    await releaseAllUrlResources();
    if (!disposed) await context.refresh('account');
  }

  async function dispose() {
    context.signal.removeEventListener('abort', onHostAbort);
    resetLocalState(true);
    await releaseAllUrlResources();
  }

  async function getShuiyuanState(): Promise<ShuiyuanState> {
    const loaded = await readCredential();
    if (loaded.status === 'corrupted') {
      return { connected: false, username: null, boundAt: null, corrupted: true };
    }
    if (loaded.status === 'missing') {
      return { connected: false, username: null, boundAt: null };
    }
    return {
      connected: true,
      username: loaded.credential.username,
      boundAt: loaded.credential.boundAt,
    };
  }

  async function startShuiyuanAuth(): Promise<void> {
    if (binding) throw new Error('正在处理水源授权，请稍后再试');
    if ((await readCredential()).status === 'valid') throw new Error('请先解除当前水源授权');
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const clientId = randomBytes(16).toString('hex');
    const nonce = randomBytes(16).toString('hex');
    const auth = {
      privPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      clientId,
      nonce,
    };
    pendingAuth = auth;
    const authorizeUrl = `${SHUIYUAN_ORIGIN}/user-api-key/new?${new URLSearchParams({
      scopes: SHUIYUAN_SCOPES,
      application_name: 'Delion 水源社区',
      client_id: clientId,
      nonce,
      public_key: publicKey.export({ type: 'spki', format: 'pem' }).toString().trim(),
    })}`;

    try {
      await context.workbench.openExternal(authorizeUrl);
    } catch (error) {
      if (pendingAuth === auth) pendingAuth = null;
      throw error;
    }
  }
  async function bindShuiyuan(input: unknown): Promise<ShuiyuanState> {
    const payload = z
      .string()
      .trim()
      .min(1, '请先粘贴授权密文')
      .max(8192)
      .parse(input)
      .replace(/\s+/g, '');
    const auth = pendingAuth;
    if (!auth) throw new Error('请先点击「登录并授权」发起授权');
    let decrypted: Buffer;
    try {
      decrypted = privateDecrypt(
        { key: auth.privPem, padding: constants.RSA_PKCS1_PADDING },
        Buffer.from(payload, 'base64'),
      );
    } catch {
      throw new Error('密文解密失败：内容可能复制不完整，请整段重新复制');
    }
    let parsed: z.infer<typeof decryptedPayloadSchema>;
    try {
      parsed = decryptedPayloadSchema.parse(JSON.parse(decrypted.toString('utf8')));
    } catch {
      throw new Error('密文内容无法识别，请重新发起授权');
    }
    if (parsed.nonce !== auth.nonce) {
      throw new Error('密文与本次授权不匹配，请重新点击「登录并授权」后再试');
    }

    if (binding) throw new Error('正在处理水源授权，请稍后再试');
    binding = true;
    try {
      const credential = await verifyAndStore(parsed.key, auth.clientId);
      await accountChanged();
      return { connected: true, username: credential.username, boundAt: credential.boundAt };
    } finally {
      binding = false;
    }
  }
  async function verifyAndStore(key: string, clientId: string) {
    let response: Response;
    try {
      response = await fetch(`${SHUIYUAN_ORIGIN}/session/current.json`, {
        headers: { 'User-Api-Key': key, 'User-Api-Client-Id': clientId },
        redirect: 'error',
        signal: AbortSignal.any([context.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
      });
    } catch {
      throw new Error('无法连接水源验证密钥，请检查网络后重试');
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`水源拒绝了该密钥（HTTP ${response.status}）`);
    }
    const current = (await response.json().catch(() => null)) as {
      current_user?: { username?: unknown };
    } | null;
    const username = current?.current_user?.username;
    if (typeof username !== 'string' || !username) {
      throw new Error('水源没有返回账号信息，请重新发起授权');
    }
    const credential = {
      key,
      clientId,
      username,
      boundAt: new Date().toISOString(),
    };
    await context.secrets.set(secret, JSON.stringify(credential));
    return credential;
  }

  async function unbindShuiyuan(): Promise<boolean> {
    if (binding) throw new Error('正在处理水源授权，请稍后再试');
    binding = true;
    try {
      const loaded = await readCredential();
      if (loaded.status === 'valid') {
        const credential = loaded.credential;
        const confirmed = await context.dialogs.confirm(
          '解除水源社区授权？',
          '将撤销水源密钥并清空当前应用内的阅读状态和草稿。',
        );
        if (!confirmed) return false;
        // 站点没有 key 管理界面，撤销必须在这里完成；失败时保留本地凭据供重试，
        // 否则 key 会变成谁都无法撤销的休眠凭据。401/403/404 代表密钥已失效或不存在。
        let response: Response;
        try {
          response = await fetch(`${SHUIYUAN_ORIGIN}/user-api-key/revoke`, {
            method: 'POST',
            headers: {
              'User-Api-Key': credential.key,
              'User-Api-Client-Id': credential.clientId,
            },
            redirect: 'error',
            signal: AbortSignal.any([context.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
          });
        } catch {
          throw new Error('无法联系水源撤销密钥，请检查网络后重试');
        }
        await response.body?.cancel().catch(() => {});
        if (
          !response.ok &&
          response.status !== 401 &&
          response.status !== 403 &&
          response.status !== 404
        ) {
          throw new Error(`撤销密钥失败（HTTP ${response.status}），请稍后重试`);
        }
      } else if (loaded.status === 'corrupted') {
        const confirmed = await context.dialogs.confirm(
          '清除损坏的水源授权记录？',
          '本地授权记录已损坏，将直接清除并允许重新绑定。',
        );
        if (!confirmed) return false;
      }

      await context.secrets.delete(secret);
      await accountChanged();
      return true;
    } finally {
      binding = false;
    }
  }
  /**
   * 统一请求：附加 key 头、超时与错误映射。返回解析后的 JSON。
   * 传入 background=true（或直接传 AbortSignal）时按后台额度排队，429 后等待重试而不报错。
   */
  async function shuiyuanRequest(
    path: string,
    init?: RequestInit,
    requestOptions?: ShuiyuanRequestOptions,
  ): Promise<unknown> {
    const { signal: callerSignal, background } = normalizeRequestOptions(requestOptions);
    const active = session.signal;
    callerSignal?.throwIfAborted();
    const credential = await requireCredential();
    callerSignal?.throwIfAborted();
    active.throwIfAborted();
    context.signal.throwIfAborted();
    let response: Response;
    do {
      if (background) await budget.waitForBackgroundSlot(callerSignal);
      else {
        callerSignal?.throwIfAborted();
        budget.recordRequest();
      }
      callerSignal?.throwIfAborted();
      const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
      try {
        response = await fetch(`${SHUIYUAN_ORIGIN}${path}`, {
          ...init,
          headers: {
            'User-Api-Key': credential.key,
            'User-Api-Client-Id': credential.clientId,
            Accept: 'application/json',
            ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
            ...init?.headers,
          },
          redirect: 'error',
          signal: AbortSignal.any([
            context.signal,
            active,
            timeout,
            ...(callerSignal ? [callerSignal] : []),
          ]),
        });
      } catch (error) {
        callerSignal?.throwIfAborted();
        context.signal.throwIfAborted();
        active.throwIfAborted();
        throw new Error('无法连接水源社区，请检查网络后重试', { cause: error });
      }
      budget.noteResponse(response);
      if (background && response.status === 429) await response.body?.cancel().catch(() => {});
    } while (background && response.status === 429);
    const checkAborted = () => {
      callerSignal?.throwIfAborted();
      context.signal.throwIfAborted();
      active.throwIfAborted();
    };
    const readJsonBody = async (): Promise<unknown> => {
      let value: unknown;
      try {
        value = await response.json();
      } catch (error) {
        checkAborted();
        void error;
        value = null;
      }
      checkAborted();
      return value;
    };
    checkAborted();
    if (response.ok) {
      return readJsonBody();
    }
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel().catch(() => {});
      throw new Error(
        `水源拒绝了该操作（HTTP ${response.status}）：密钥可能已失效或缺少写权限，请重新绑定`,
      );
    }
    if (response.status === 429) {
      await response.body?.cancel().catch(() => {});
      throw new Error('请求过于频繁，已触发水源限流，请稍后再试');
    }
    const payload = (await readJsonBody()) as { errors?: string[] } | null;
    checkAborted();
    const detail = payload?.errors?.join('；');
    throw new Error(detail ? `水源返回错误：${detail}` : `水源接口返回 ${response.status}`);
  }

  let cachedStructure: { value: ShuiyuanSiteStructure; at: number } | null = null;
  let cachedCounts: { value: ShuiyuanCounts; at: number } | null = null;

  async function getShuiyuanSiteStructure(
    requestOptions?: ShuiyuanRequestOptions,
  ): Promise<ShuiyuanSiteStructure> {
    normalizeRequestOptions(requestOptions).signal?.throwIfAborted();
    if (cachedStructure && Date.now() - cachedStructure.at < STRUCTURE_TTL_MS) {
      return cachedStructure.value;
    }
    // 完整分类树来自 site.json（categories.json 不含子分类对象，实测）。
    const site = (await shuiyuanRequest('/site.json', undefined, requestOptions)) as {
      categories?: Array<Record<string, unknown>>;
      top_tags?: Array<Record<string, unknown>>;
      custom_emoji?: Array<Record<string, unknown>>;
    } | null;
    const categories: ShuiyuanCategory[] = (site?.categories ?? [])
      .map((raw) => ({
        id: z.number().parse(raw.id),
        name: z.string().parse(raw.name),
        slug: z.string().parse(raw.slug),
        color: typeof raw.color === 'string' ? raw.color : '808281',
        parentId:
          typeof raw.parent_category_id === 'number' ? (raw.parent_category_id as number) : null,
        topicCount: typeof raw.topic_count === 'number' ? (raw.topic_count as number) : null,
      }))
      .filter((category) => category.slug !== 'uncategorized');
    const tags: ShuiyuanTag[] = (site?.top_tags ?? [])
      .map((raw) => ({
        name: typeof raw.name === 'string' ? raw.name : String(raw.id ?? ''),
        topicCount: typeof raw.topic_count === 'number' ? (raw.topic_count as number) : null,
      }))
      .filter((tag) => tag.name);
    const customEmoji: ShuiyuanCustomEmoji[] = (site?.custom_emoji ?? [])
      .map((raw) => ({
        name: typeof raw.name === 'string' ? raw.name : '',
        url: typeof raw.url === 'string' ? raw.url : '',
      }))
      .filter((emoji) => emoji.name && emoji.url);
    cachedStructure = { value: { categories, tags, customEmoji }, at: Date.now() };
    return cachedStructure.value;
  }

  /** 把 Discourse 返回的 more_topics_url 规整为同源 .json 路径（下一页）。 */
  function moreUrlToPath(moreUrl: unknown): string {
    const parsed = moreUrlSchema.safeParse(moreUrl);
    if (!parsed.success) throw new ShuiyuanInputError('分页地址无效');
    const url = new URL(parsed.data, SHUIYUAN_ORIGIN);
    if (url.origin !== SHUIYUAN_ORIGIN) throw new ShuiyuanInputError('分页地址无效');
    return `${url.pathname.replace(/\.json$/, '')}.json${url.search}`;
  }

  function normalizeScopedMoreUrl(moreUrl: unknown, expectedPath: string): string {
    const path = moreUrlToPath(moreUrl);
    const parsed = new URL(path, SHUIYUAN_ORIGIN);
    if (parsed.pathname.toLowerCase() !== expectedPath.toLowerCase()) {
      throw new ShuiyuanInputError('分页地址无效');
    }
    return path;
  }

  function mapTopicList(payload: unknown): ShuiyuanTopicPage {
    const parsed = rawTopicListSchema.parse(payload);
    const topics = parsed.topic_list?.topics ?? [];
    const more = parsed.topic_list?.more_topics_url ?? null;
    const users = usersById(parsed.users);
    return { topics: topics.map((raw) => mapTopic(raw, users)), moreUrl: more };
  }

  async function listShuiyuanTopics(
    feedInput: unknown,
    moreUrlInput?: unknown,
    requestOptions?: ShuiyuanRequestOptions,
  ): Promise<ShuiyuanTopicPage> {
    normalizeRequestOptions(requestOptions).signal?.throwIfAborted();
    const feedParsed = feedInputSchema.safeParse(feedInput);
    if (!feedParsed.success) throw new ShuiyuanInputError('列表参数无效');
    const feed = feedParsed.data as ShuiyuanFeed;
    const morePath = moreUrlInput === undefined ? null : moreUrlToPath(moreUrlInput);
    if (morePath) {
      const path = new URL(morePath, SHUIYUAN_ORIGIN).pathname;
      if (!/^(?:\/latest\.json|\/search\.json|\/(?:tags?|c)\/.+\.json)$/.test(path))
        throw new ShuiyuanInputError('分页地址无效');
    }
    if (feed.kind === 'search') {
      // 搜索分页用 page 参数，moreUrl 由这里生成并在下一页原样回传。
      const pageParsed = morePath
        ? z.coerce
            .number()
            .int()
            .positive()
            .safeParse(new URL(morePath, SHUIYUAN_ORIGIN).searchParams.get('page'))
        : { success: true as const, data: 1 };
      if (!pageParsed.success) throw new ShuiyuanInputError('分页地址无效');
      const page = pageParsed.data;
      return mapSearchResult(
        await shuiyuanRequest(
          `/search.json?q=${encodeURIComponent(feed.query)}&page=${page}`,
          undefined,
          requestOptions,
        ),
        feed.query,
        page,
      );
    }
    let path: string;
    if (morePath) path = morePath;
    else if (feed.kind === 'latest') path = '/latest.json';
    else if (feed.kind === 'featured')
      path = `/tag/${encodeURIComponent(SHUIYUAN_FEATURED_TAG)}.json`;
    else if (feed.kind === 'tag') path = `/tag/${encodeURIComponent(feed.tag)}.json`;
    else {
      // 类别端点需要 slug；从缓存的分类树里找，缓存按 TTL 过期刷新。
      const structure = await getShuiyuanSiteStructure(requestOptions);
      const category = structure.categories.find((item) => item.id === feed.categoryId);
      if (!category) throw new Error('该分类不存在，请刷新后重试');
      path = `/c/${category.slug}/${category.id}.json`;
    }
    return mapTopicList(await shuiyuanRequest(path, undefined, requestOptions));
  }

  function mapSearchResult(payload: unknown, query: string, page: number): ShuiyuanTopicPage {
    const parsed = z
      .object({
        topics: z.array(rawTopicSchema).nullish(),
        posts: z
          .array(
            z.object({ topic_id: z.number().nullish(), blurb: z.string().nullish() }).passthrough(),
          )
          .nullish(),
        users: z.array(rawUserSchema).nullish(),
        grouped_search_result: z
          .object({ more_full_page_results: z.boolean().nullish() })
          .passthrough()
          .nullish(),
      })
      .passthrough()
      .parse(payload);
    const blurbs = new Map<number, string>();
    for (const post of parsed.posts ?? []) {
      if (post.topic_id && post.blurb && !blurbs.has(post.topic_id)) {
        blurbs.set(post.topic_id, post.blurb);
      }
    }
    const users = usersById(parsed.users);
    const topics = (parsed.topics ?? []).map((raw) => {
      const topic = mapTopic(raw, users);
      return blurbs.has(topic.id) ? { ...topic, excerpt: blurbs.get(topic.id)! } : topic;
    });
    return {
      topics,
      moreUrl: parsed.grouped_search_result?.more_full_page_results
        ? `/search.json?q=${encodeURIComponent(query)}&page=${page + 1}`
        : null,
    };
  }

  async function getShuiyuanTopic(
    idInput: unknown,
    postNumberInput?: unknown,
    requestOptions?: ShuiyuanRequestOptions,
    signal?: AbortSignal,
  ): Promise<ShuiyuanTopicDetail> {
    const merged = mergeRequestOptions(requestOptions, signal);
    normalizeRequestOptions(merged).signal?.throwIfAborted();
    const id = z.number().int().positive().parse(idInput);
    const postNumber =
      postNumberInput === undefined
        ? undefined
        : z.number().int().positive().parse(postNumberInput);
    const path = postNumber === undefined ? `/t/${id}.json` : `/t/${id}/${postNumber}.json`;
    const parsed = rawDetailSchema.parse(await shuiyuanRequest(path, undefined, merged));
    return {
      id: parsed.id,
      title: parsed.title ?? parsed.fancy_title ?? '(无标题)',
      categoryId: parsed.category_id ?? null,
      tags: parsed.tags ?? [],
      postsCount: parsed.posts_count ?? 0,
      highestPostNumber: parsed.highest_post_number ?? parsed.posts_count ?? 0,
      likeCount: parsed.like_count ?? null,
      views: parsed.views ?? null,
      createdAt: parsed.created_at ?? '',
      lastPostedAt: parsed.last_posted_at ?? null,
      closed: parsed.closed ?? false,
      archetype: parsed.archetype ?? 'regular',
      bookmarked: parsed.bookmarked ?? false,
      stream: parsed.post_stream?.stream ?? [],
      posts: (parsed.post_stream?.posts ?? []).map(mapPost),
    };
  }

  // 单次最多 100 个 id：实测 200 个会被学校网关拦成「访问禁止」页面。
  async function loadShuiyuanPosts(
    topicIdInput: unknown,
    postIdsInput: unknown,
    requestOptions?: ShuiyuanRequestOptions,
    signal?: AbortSignal,
  ): Promise<ShuiyuanPost[]> {
    const merged = mergeRequestOptions(requestOptions, signal);
    normalizeRequestOptions(merged).signal?.throwIfAborted();
    const topicId = z.number().int().positive().parse(topicIdInput);
    const postIds = z.array(z.number().int().positive()).min(1).max(100).parse(postIdsInput);
    const query = postIds.map((postId) => `post_ids[]=${postId}`).join('&');
    const parsed = z
      .object({ post_stream: z.object({ posts: z.array(rawPostSchema).nullish() }).passthrough() })
      .passthrough()
      .parse(await shuiyuanRequest(`/t/${topicId}/posts.json?${query}`, undefined, merged));
    return (parsed.post_stream.posts ?? []).map(mapPost);
  }

  async function locateShuiyuanPost(
    postIdInput: unknown,
    requestOptions?: ShuiyuanRequestOptions,
  ): Promise<ShuiyuanTopicLink> {
    const postId = z.number().int().positive().parse(postIdInput);
    const parsed = z
      .object({ topic_id: z.number(), post_number: z.number() })
      .passthrough()
      .parse(await shuiyuanRequest(`/posts/${postId}.json`, undefined, requestOptions));
    return { topicId: parsed.topic_id, postNumber: parsed.post_number };
  }

  async function fetchShuiyuanBookmarksRaw(
    moreUrlInput?: unknown,
    requestOptions?: ShuiyuanRequestOptions,
  ) {
    const credential = await requireCredential();
    const expectedPath = `/u/${encodeURIComponent(credential.username)}/bookmarks.json`;
    const path =
      moreUrlInput === undefined
        ? expectedPath
        : normalizeScopedMoreUrl(moreUrlInput, expectedPath);
    const parsed = z
      .object({
        user_bookmark_list: z
          .object({
            bookmarks: z.array(rawBookmarkSchema).nullish(),
            more_bookmarks_url: z.string().nullish(),
          })
          .passthrough(),
      })
      .passthrough()
      .parse(await shuiyuanRequest(path, undefined, requestOptions));
    return {
      rawBookmarks: parsed.user_bookmark_list.bookmarks ?? [],
      moreUrl: parsed.user_bookmark_list.more_bookmarks_url ?? null,
    };
  }

  async function listShuiyuanBookmarks(
    moreUrlInput?: unknown,
    requestOptions?: ShuiyuanRequestOptions,
  ): Promise<ShuiyuanBookmarkPage> {
    const { rawBookmarks, moreUrl } = await fetchShuiyuanBookmarksRaw(moreUrlInput, requestOptions);
    return {
      bookmarks: rawBookmarks
        .map((raw) => ({
          id: raw.id,
          topicId: raw.topic_id ?? raw.bookmarkable_id ?? 0,
          bookmarkableType: raw.bookmarkable_type ?? null,
          bookmarkableId: raw.bookmarkable_id ?? null,
          title: raw.title ?? raw.fancy_title ?? '(无标题)',
          excerpt: raw.excerpt ?? null,
          createdAt: raw.created_at ?? '',
          linkedPostNumber: raw.linked_post_number ?? null,
        }))
        .filter((bookmark) => bookmark.topicId > 0),
      moreUrl,
    };
  }

  async function listShuiyuanMessages(
    moreUrlInput?: unknown,
    requestOptions?: ShuiyuanRequestOptions,
  ): Promise<ShuiyuanTopicPage> {
    const credential = await requireCredential();
    const expectedPath = `/topics/private-messages/${encodeURIComponent(credential.username)}.json`;
    const path =
      moreUrlInput === undefined
        ? expectedPath
        : normalizeScopedMoreUrl(moreUrlInput, expectedPath);
    return mapTopicList(await shuiyuanRequest(path, undefined, requestOptions));
  }

  async function listShuiyuanNotifications(
    requestOptions?: ShuiyuanRequestOptions,
  ): Promise<ShuiyuanNotificationItem[]> {
    const parsed = z
      .object({ notifications: z.array(rawNotificationSchema).nullish() })
      .passthrough()
      .parse(await shuiyuanRequest('/notifications.json?recent=true', undefined, requestOptions));
    return (parsed.notifications ?? []).map((raw) => ({
      id: raw.id,
      type: raw.notification_type,
      count: raw.data?.count ?? 1,
      read: raw.read ?? false,
      highPriority: raw.high_priority ?? false,
      createdAt: raw.created_at ?? '',
      topicId: raw.topic_id ?? null,
      postNumber: raw.post_number ?? null,
      fancyTitle: raw.fancy_title ?? raw.data?.topic_title ?? null,
      displayUsername: raw.data?.display_username ?? null,
      originalPostId: raw.data?.original_post_id ?? null,
    }));
  }

  async function markShuiyuanNotificationsRead(id: string | null = null): Promise<void> {
    if (id !== null) {
      const notificationId = z.coerce.number().int().positive().parse(id);
      await shuiyuanRequest('/notifications/mark-read', {
        method: 'PUT',
        body: JSON.stringify({ id: notificationId }),
      });
    } else await shuiyuanRequest('/notifications/mark-read', { method: 'PUT' });
    cachedCounts = null;
  }

  async function getShuiyuanCounts(): Promise<ShuiyuanCounts> {
    if (cachedCounts && Date.now() - cachedCounts.at < COUNTS_TTL_MS) return cachedCounts.value;
    const parsed = z
      .object({
        current_user: z
          .object({
            unread_notifications: z.number().nullish(),
            unread_private_messages: z.number().nullish(),
          })
          .passthrough()
          .nullish(),
      })
      .passthrough()
      .parse(await shuiyuanRequest('/session/current.json'));
    const value = {
      notifications: parsed.current_user?.unread_notifications ?? 0,
      messages: parsed.current_user?.unread_private_messages ?? 0,
    };
    cachedCounts = { value, at: Date.now() };
    return value;
  }

  async function createShuiyuanReply(
    topicIdInput: unknown,
    rawInput: unknown,
    replyToPostNumberInput?: unknown,
  ): Promise<ShuiyuanPost> {
    const topicId = z.number().int().positive().parse(topicIdInput);
    const raw = z.string().trim().min(1, '回复内容不能为空').max(20000).parse(rawInput);
    // 楼层级回复目标（Discourse reply_to_post_number）；缺省时不传键，即主题级回复。
    const replyToPostNumber =
      replyToPostNumberInput === undefined
        ? undefined
        : z.number().int().positive().max(100000).parse(replyToPostNumberInput);
    const payload = await shuiyuanRequest('/posts.json', {
      method: 'POST',
      body: JSON.stringify({
        topic_id: topicId,
        raw,
        ...(replyToPostNumber === undefined ? {} : { reply_to_post_number: replyToPostNumber }),
      }),
    });
    return mapPost(rawPostSchema.parse(payload));
  }

  /**
   * 点赞楼层（post_action_type_id=2）。实测 2026-09-21：DELETE 被站点 403 拒绝
   * （write scope 不含 post_actions#destroy），取消只能引导用户去网页端。
   */
  async function setShuiyuanLiked(postIdInput: unknown, likedInput: unknown): Promise<void> {
    const postId = z.number().int().positive().parse(postIdInput);
    const liked = z.boolean().parse(likedInput);
    if (liked) {
      await shuiyuanRequest('/post_actions.json', {
        method: 'POST',
        body: JSON.stringify({ id: postId, post_action_type_id: 2 }),
      });
    } else {
      await shuiyuanRequest(`/post_actions/${postId}.json?post_action_type_id=2`, {
        method: 'DELETE',
      });
    }
  }

  const UPLOAD_TIMEOUT_MS = 60000;
  const rawUploadSchema = z
    .object({
      short_url: z.string().min(1).nullish(),
      url: z.string().min(1).nullish(),
      original_filename: z.string().nullish(),
      thumbnail_width: z.number().nullish(),
      thumbnail_height: z.number().nullish(),
    })
    .passthrough();

  /**
   * Composer 附件上传（POST /uploads.json，未实测）。multipart 不走 shuiyuanRequest：
   * 其 JSON Content-Type 会破坏 multipart 边界。
   */
  async function createShuiyuanUpload(
    fileNameInput: unknown,
    base64Input: unknown,
  ): Promise<ShuiyuanUpload> {
    const fileName = z.string().trim().min(1).max(255).parse(fileNameInput);
    const base64 = z
      .string()
      .min(1, '附件内容为空')
      .max(28_000_000, '附件超过 20MB，请压缩后再上传')
      .parse(base64Input);
    const active = session.signal;
    const credential = await requireCredential();
    active.throwIfAborted();
    context.signal.throwIfAborted();
    const form = new FormData();
    form.append('type', 'composer');
    form.append('files[]', new File([Buffer.from(base64, 'base64')], fileName));
    let response: Response;
    try {
      response = await fetch(`${SHUIYUAN_ORIGIN}/uploads.json`, {
        method: 'POST',
        headers: {
          'User-Api-Key': credential.key,
          'User-Api-Client-Id': credential.clientId,
          Accept: 'application/json',
        },
        body: form,
        redirect: 'error',
        signal: AbortSignal.any([active, context.signal, AbortSignal.timeout(UPLOAD_TIMEOUT_MS)]),
      });
    } catch {
      active.throwIfAborted();
      context.signal.throwIfAborted();
      throw new Error('上传附件时无法连接水源社区，请检查网络后重试');
    }
    active.throwIfAborted();
    context.signal.throwIfAborted();
    if (!response.ok) {
      const payload = (await response.json().catch(() => null)) as { errors?: string[] } | null;
      active.throwIfAborted();
      context.signal.throwIfAborted();
      const detail = payload?.errors?.join('；');
      if (response.status === 413 || /too large|尺寸|大小/i.test(detail ?? '')) {
        throw new Error('附件超过站点大小限制，请压缩后再上传');
      }
      if (response.status === 401 || response.status === 403) {
        throw new Error(
          `水源拒绝了上传（HTTP ${response.status}）：密钥可能已失效或站点已禁用该能力`,
        );
      }
      throw new Error(
        detail ? `水源返回错误：${detail}` : `上传附件失败（HTTP ${response.status}）`,
      );
    }
    const payload = (await response.json().catch(() => null)) as unknown;
    active.throwIfAborted();
    context.signal.throwIfAborted();
    const parsed = rawUploadSchema.safeParse(payload);
    if (!parsed.success) throw new Error('水源返回的附件响应无法识别，请稍后重试');
    const shortUrl = parsed.data.short_url ?? parsed.data.url;
    if (!shortUrl) throw new Error('水源没有返回附件地址，请稍后重试');
    return {
      shortUrl,
      url: parsed.data.url ?? null,
      originalFilename: parsed.data.original_filename ?? fileName,
      width: parsed.data.thumbnail_width ?? null,
      height: parsed.data.thumbnail_height ?? null,
    };
  }

  async function createShuiyuanMessage(
    toInput: unknown,
    titleInput: unknown,
    rawInput: unknown,
  ): Promise<number> {
    const to = z
      .array(z.string().trim().min(1).max(60))
      .min(1, '请至少填写一位收件人')
      .max(10)
      .parse(toInput);
    const title = z.string().trim().min(1, '请填写私信标题').max(255).parse(titleInput);
    const raw = z.string().trim().min(1, '私信内容不能为空').max(20000).parse(rawInput);
    const payload = await shuiyuanRequest('/posts.json', {
      method: 'POST',
      body: JSON.stringify({
        raw,
        title,
        archetype: 'private_message',
        target_usernames: to,
      }),
    });
    const topicId = z.object({ topic_id: z.int().positive() }).parse(payload).topic_id;
    cachedCounts = null;
    return topicId;
  }

  async function setShuiyuanBookmarked(topicIdInput: unknown, onInput: unknown): Promise<boolean> {
    const topicId = z.number().int().positive().parse(topicIdInput);
    const on = z.boolean().parse(onInput);
    if (on) {
      await shuiyuanRequest('/bookmarks', {
        method: 'POST',
        body: JSON.stringify({ bookmarkable_id: topicId, bookmarkable_type: 'Topic' }),
      });
      return true;
    }
    // 取消收藏完整扫描所有分页后再统一判定，避免显式 Topic 在前、反证在后造成提前误删。
    let moreUrl: string | undefined;
    const visited = new Set<string>();
    const explicitTopicIds = new Set<number>();
    const legacyCandidateIds = new Set<number>();
    const conflictedIds = new Set<number>();
    let sawAmbiguous = false;
    for (let pageIndex = 0; pageIndex < MAX_BOOKMARK_SCAN_PAGES; pageIndex++) {
      const page = await fetchShuiyuanBookmarksRaw(moreUrl);
      for (const raw of page.rawBookmarks) {
        if (raw.bookmarkable_type != null && raw.bookmarkable_type !== 'Topic') {
          conflictedIds.add(raw.id);
          continue;
        }
        if (raw.bookmarkable_type === 'Topic') {
          const targetsTopic = raw.bookmarkable_id === topicId || raw.topic_id === topicId;
          const hasConflict =
            (raw.bookmarkable_id != null && raw.bookmarkable_id !== topicId) ||
            (raw.topic_id != null && raw.topic_id !== topicId) ||
            raw.linked_post_number != null;
          if (targetsTopic && hasConflict) {
            conflictedIds.add(raw.id);
            sawAmbiguous = true;
          } else if (targetsTopic) {
            explicitTopicIds.add(raw.id);
          } else {
            conflictedIds.add(raw.id);
          }
          continue;
        }
        if (raw.topic_id == null) {
          if (raw.bookmarkable_id === topicId) {
            conflictedIds.add(raw.id);
            sawAmbiguous = true;
          } else if (raw.bookmarkable_id != null || raw.linked_post_number != null) {
            conflictedIds.add(raw.id);
          }
          continue;
        }
        if (raw.topic_id !== topicId) {
          conflictedIds.add(raw.id);
          continue;
        }
        const isUnambiguousLegacy =
          (raw.bookmarkable_id == null || raw.bookmarkable_id === topicId) &&
          raw.linked_post_number == null;
        if (!isUnambiguousLegacy) {
          conflictedIds.add(raw.id);
          sawAmbiguous = true;
        } else {
          legacyCandidateIds.add(raw.id);
        }
      }
      if (!page.moreUrl) {
        const hasConflictedExplicit = [...explicitTopicIds].some((id) => conflictedIds.has(id));
        const validExplicitIds = [...explicitTopicIds].filter((id) => !conflictedIds.has(id));
        if (hasConflictedExplicit || validExplicitIds.length > 1) {
          throw new Error('取消收藏失败：存在类型不明的收藏记录，请在水源网页端取消');
        }
        if (validExplicitIds.length === 1) {
          await shuiyuanRequest(`/bookmarks/${validExplicitIds[0]}`, { method: 'DELETE' });
          return false;
        }
        if ([...legacyCandidateIds].some((id) => conflictedIds.has(id))) {
          sawAmbiguous = true;
        }
        const validLegacyIds = [...legacyCandidateIds].filter((id) => !conflictedIds.has(id));
        if (validLegacyIds.length === 1 && !sawAmbiguous) {
          await shuiyuanRequest(`/bookmarks/${validLegacyIds[0]}`, { method: 'DELETE' });
          return false;
        }
        if (validLegacyIds.length > 1 || sawAmbiguous) {
          throw new Error('取消收藏失败：存在类型不明的收藏记录，请在水源网页端取消');
        }
        return false;
      }
      if (visited.has(page.moreUrl)) {
        throw new Error('取消收藏失败：收藏分页异常，请刷新后重试');
      }
      visited.add(page.moreUrl);
      moreUrl = page.moreUrl;
    }
    throw new Error('取消收藏失败：收藏记录过多，请在水源网页端取消');
  }

  async function asset(url: URL, signal: AbortSignal) {
    const sessionSignal = session.signal;
    const credential = await requireCredential();
    return fetchShuiyuanAsset(
      url,
      credential,
      'export',
      AbortSignal.any([context.signal, sessionSignal, signal]),
      budget,
    );
  }

  return {
    state: getShuiyuanState,
    startAuth: startShuiyuanAuth,
    bind: bindShuiyuan,
    unbind: unbindShuiyuan,
    dispose,
    siteStructure: getShuiyuanSiteStructure,
    topics: listShuiyuanTopics,
    topic: getShuiyuanTopic,
    posts: loadShuiyuanPosts,
    locatePost: locateShuiyuanPost,
    bookmarks: listShuiyuanBookmarks,
    messages: listShuiyuanMessages,
    notifications: listShuiyuanNotifications,
    markNotificationsRead: markShuiyuanNotificationsRead,
    counts: getShuiyuanCounts,
    reply: createShuiyuanReply,
    message: createShuiyuanMessage,
    upload: createShuiyuanUpload,
    setLiked: setShuiyuanLiked,
    setBookmarked: setShuiyuanBookmarked,
    get signal() {
      return AbortSignal.any([context.signal, session.signal]);
    },
    asset,
    async media(value: string) {
      const signal = AbortSignal.any([context.signal, session.signal]);
      const url = URL.parse(value, SHUIYUAN_ORIGIN);
      if (!url) return null;
      const credential = await requireCredential();
      signal.throwIfAborted();
      let registered: UrlResource | null = null;
      const result = await viewAsset(context, url, credential, signal, {
        budget,
        onResource: async (resource) => {
          registered = resource;
          await trackUrlResource(resource, value);
        },
      });
      if (registered && urlResources.get((registered as UrlResource).id)?.resource !== registered) {
        throw new Error(MEDIA_RELEASED_ERROR_MESSAGE);
      }
      return result;
    },
  };
}

export type Shuiyuan = ReturnType<typeof shuiyuan>;
