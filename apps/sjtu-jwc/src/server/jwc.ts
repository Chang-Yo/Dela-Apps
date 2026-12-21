import { load } from 'cheerio';
import type { AppContext, AppNotice, AppSearchHit } from '@dela-agent/sdk';
import { origin, link, filterNotices, type JwcSummary, type JwcNotice } from '../contract';
import { attachments } from './attachments';

const listUrl = origin + '/index/mxxsdtz.htm';
const syncKey = 'student-notices';
interface Sync {
  items: JwcSummary[];
  etag: string | null;
  modified: string | null;
  checkedAt: number;
}

export function parseJwcList(html: string, pageUrl: string) {
  const $ = load(html);
  const articleIds = [...html.matchAll(/['"]dynclicks_u\d+_(\d+)['"]/g)].map((match) => match[1]);
  const items: JwcSummary[] = [];
  $('.ny_right_con .Newslist > ul > li').each((index, element) => {
    const row = $(element);
    const anchor = row.find('.wz a');
    const raw = anchor.attr('href');
    const url = raw ? link(raw, pageUrl) : null;
    if (!url) throw new Error('教务处通知地址无效');
    const articleId =
      articleIds[index] ??
      url.searchParams.get('wbnewsid') ??
      url.pathname.match(/\/(\d+)\.htm$/)?.[1];
    const title = anchor.find('h2').text().trim().slice(0, 512);
    const date = `${row.find('.sj p').text().trim().replace('.', '-')}-${row.find('.sj h2').text().trim().padStart(2, '0')}`;
    if (!articleId || !/^\d+$/.test(articleId) || !title || !/^\d{4}-\d{2}-\d{2}$/.test(date))
      throw new Error('教务处通知列表内容不完整');
    items.push({
      id: `jwc:${articleId}`,
      readAt: null,
      title,
      body: row.find('.wz p').text().trim().slice(0, 800),
      createdAt: new Date(`${date}T00:00:00+08:00`).toISOString(),
      url: url.href,
    });
  });
  if (!items.length) throw new Error('未能读取教务处通知列表');
  const next = $('.p_next a').attr('href');
  return { items, next: next ? (link(next, pageUrl)?.href ?? null) : null };
}

function historyStart() {
  const offset = 8 * 3600000;
  const date = new Date(Date.now() + offset);
  const last = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - 1, 0)).getUTCDate();
  return (
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - 2, Math.min(date.getUTCDate(), last)) -
    offset
  );
}

export function jwc(context: AppContext) {
  const notices = new Map<string, JwcNotice>();
  const read = () => context.storage.get<Sync>(syncKey);
  async function page(url: string, headers: Record<string, string> = {}) {
    if (new URL(url).origin !== origin) throw new Error('教务处地址无效');
    return fetch(url, {
      headers,
      redirect: 'error',
      signal: AbortSignal.any([context.signal, AbortSignal.timeout(20000)]),
    });
  }
  async function loadList(force: boolean) {
    const previous = await read();
    if (previous && !force && Date.now() - previous.checkedAt < 20 * 60000) return previous.items;
    const headers: Record<string, string> = {};
    if (previous?.etag) headers['If-None-Match'] = previous.etag;
    if (previous?.modified) headers['If-Modified-Since'] = previous.modified;
    const response = await page(listUrl, headers);
    if (response.status === 304 && previous) {
      await context.storage.set(syncKey, { ...previous, checkedAt: Date.now() });
      return previous.items;
    }
    if (!response.ok) throw new Error('教务处请求失败（' + response.status + '）');
    const old = new Map(previous?.items.map((item) => [item.id, item]));
    const cutoff = historyStart();
    const fresh = new Map<string, JwcSummary>();
    const seenPages = new Set([listUrl]);
    let current = parseJwcList(await response.text(), listUrl);
    // 首次加载近两个月。之后只追到已有的文章，避免长时间断线后漏掉中间一页。
    for (;;) {
      for (const item of current.items) {
        if ((previous || Date.parse(item.createdAt) >= cutoff) && !fresh.has(item.id)) {
          fresh.set(item.id, { ...item, readAt: old.get(item.id)?.readAt ?? null });
        }
      }
      const next = current.next;
      if (
        !next ||
        fresh.size >= 200 ||
        seenPages.has(next) ||
        seenPages.size >= 25 ||
        current.items.some((item) => old.has(item.id) || Date.parse(item.createdAt) < cutoff)
      )
        break;
      if (new URL(next).origin !== origin) throw new Error('教务处分页地址无效');
      seenPages.add(next);
      const older = await page(next);
      if (!older.ok) throw new Error('教务处历史通知请求失败（' + older.status + '）');
      current = parseJwcList(await older.text(), next);
    }
    for (const item of old.values()) if (!fresh.has(item.id)) fresh.set(item.id, item);
    const items = [...fresh.values()]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 200);
    await context.storage.set(syncKey, {
      items,
      etag: response.headers.get('etag'),
      modified: response.headers.get('last-modified'),
      checkedAt: Date.now(),
    } satisfies Sync);
    notices.clear();
    context.publish('notices', items);
    return items;
  }
  // 宿主轮询、手动刷新和已读标记共用同一个本地列表，按调用顺序写回。
  let pending = Promise.resolve();
  function update<T>(work: () => Promise<T>) {
    const result = pending.then(work);
    pending = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  const list = (force = false) => update(() => loadList(force));
  const markRead = (id: string | null) =>
    update(async () => {
      const saved = await read();
      if (!saved) return;
      const now = new Date().toISOString();
      const items = saved.items.map((item) =>
        !item.readAt && (id === null || id === item.id) ? { ...item, readAt: now } : item,
      );
      await context.storage.set(syncKey, { ...saved, items });
      context.publish('notices', items);
    });
  async function notice(id: string): Promise<JwcNotice> {
    const cached = notices.get(id);
    if (cached) return cached;
    const row = ((await read())?.items ?? (await list())).find((item) => item.id === id);
    if (!row) throw new Error('通知不存在');
    const url = row.url;
    if (new URL(url).origin !== origin)
      return {
        id,
        title: row.title,
        publishedAt: row.createdAt,
        url,
        html: '<p>这条通知发布在外部网站，请点击「查看原文」。</p>',
        attachments: [],
      };
    const response = await page(url);
    if (!response.ok) throw new Error('教务处正文请求失败（' + response.status + '）');
    const $ = load(await response.text());
    const content = $('.v_news_content');
    if (!content.length) throw new Error('未能读取通知正文，请查看原文');
    const files: JwcNotice['attachments'] = [];
    $('.Newslist2 a[href], .v_news_content a[href]').each((_, element) => {
      const anchor = $(element);
      const target = link(anchor.attr('href')!, url);
      const fileId = target?.searchParams.get('wbfileid');
      if (
        !target ||
        target.origin !== origin ||
        target.pathname !== '/system/_content/download.jsp' ||
        !fileId ||
        files.some((item) => item.id === fileId)
      )
        return;
      files.push({ id: fileId, name: anchor.text().trim() || '附件', url: target.href });
    });
    content.find('script,style,iframe,form,object,embed').remove();
    const item = {
      id,
      title: row.title,
      publishedAt: row.createdAt,
      url,
      html: content.html() ?? '',
      attachments: files,
    };
    if (notices.size >= 20) notices.delete(notices.keys().next().value!);
    notices.set(id, item);
    return item;
  }
  async function search(query: string, limit: number): Promise<AppSearchHit[]> {
    // 全局搜索只读本地缓存，不向校园网站发送输入的关键词。
    const cached = await read();
    if (!cached || !query.trim()) return [];
    return filterNotices(cached.items, query)
      .slice(0, limit)
      .map(({ id, title, body }) => ({
        id,
        title,
        subtitle: body || null,
        params: { noticeId: id },
      }));
  }
  async function pull(force: boolean): Promise<AppNotice[]> {
    return (await list(force)).map(({ id, title, body, createdAt, readAt }) => ({
      id,
      title,
      body,
      createdAt,
      readAt,
      params: { noticeId: id },
    }));
  }
  async function media(raw: string) {
    const url = link(raw, origin);
    if (!url || url.origin !== origin) throw new Error('图片地址无效');
    return context.media.issue(url.href);
  }
  return { list, markRead, notice, search, pull, media, ...attachments(context, notice) };
}

export type Jwc = ReturnType<typeof jwc>;
