import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ImgHTMLAttributes,
  type MouseEvent,
} from 'react';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { Lightbox } from '@kynthos/ui/Lightbox';
import { showToast } from '../../../../shared/feedback';
import { shuiyuanContent, type ResolveImage } from './shuiyuan-html';
import {
  isMediaReleasedError,
  MEDIA_RELEASED_ERROR_MESSAGE,
  shuiyuanTopicFromUrl,
} from '../contract';
import { errorMessage, shuiyuanClient } from './bridge';
import { z } from 'zod';

const mediaReleasedSchema = z.object({
  id: z.string(),
  url: z.string(),
  sourceUrl: z.string().optional(),
});

const MAX_RELEASED_MEDIA_URLS = 512;
const releasedMediaUrls = new WeakMap<QueryClient, Set<string>>();
const subscribedClients = new WeakSet<QueryClient>();
const activeMediaDeliveries = new WeakMap<QueryClient, number>();

class MediaReleasedError extends Error {}

function releasedSetFor(client: QueryClient): Set<string> {
  let set = releasedMediaUrls.get(client);
  if (!set) {
    set = new Set();
    releasedMediaUrls.set(client, set);
  }
  return set;
}

function hasActiveMediaQueries(client: QueryClient): boolean {
  return client
    .getQueryCache()
    .findAll({ queryKey: ['shuiyuan', 'media'] })
    .some((query) => query.state.fetchStatus === 'fetching');
}

function hasActiveMediaDeliveries(client: QueryClient): boolean {
  return (activeMediaDeliveries.get(client) ?? 0) > 0;
}

function beginMediaDelivery(client: QueryClient): void {
  activeMediaDeliveries.set(client, (activeMediaDeliveries.get(client) ?? 0) + 1);
}

function endMediaDelivery(client: QueryClient): void {
  const next = (activeMediaDeliveries.get(client) ?? 0) - 1;
  if (next > 0) activeMediaDeliveries.set(client, next);
  else activeMediaDeliveries.delete(client);
  trimReleasedMediaUrls(client);
}

function trimReleasedMediaUrls(client: QueryClient): void {
  const set = releasedMediaUrls.get(client);
  if (
    !set ||
    set.size <= MAX_RELEASED_MEDIA_URLS ||
    hasActiveMediaQueries(client) ||
    hasActiveMediaDeliveries(client)
  ) {
    return;
  }
  while (set.size > MAX_RELEASED_MEDIA_URLS) {
    const oldest = set.values().next().value;
    if (!oldest) break;
    set.delete(oldest);
  }
}

function recordReleasedMediaUrl(client: QueryClient, url: string): void {
  const set = releasedSetFor(client);
  set.delete(url);
  set.add(url);
  trimReleasedMediaUrls(client);
}

function isReleasedMediaUrl(client: QueryClient, url: string): boolean {
  return releasedMediaUrls.get(client)?.has(url) ?? false;
}

function ensureMediaCacheGuard(client: QueryClient): void {
  if (subscribedClients.has(client)) return;
  subscribedClients.add(client);
  client.getQueryCache().subscribe((event) => {
    if (event.type !== 'updated') return;
    const key = event.query.queryKey;
    if (key[0] !== 'shuiyuan' || key[1] !== 'media') return;
    const data = event.query.state.data;
    if (typeof data === 'string' && isReleasedMediaUrl(client, data)) {
      client.removeQueries({ queryKey: key, exact: true });
    }
    trimReleasedMediaUrls(client);
  });
}

export function handleMediaReleased(client: QueryClient, data: unknown): void {
  const parsed = mediaReleasedSchema.safeParse(data);
  if (!parsed.success) return;
  const { url, sourceUrl } = parsed.data;
  ensureMediaCacheGuard(client);
  recordReleasedMediaUrl(client, url);
  if (sourceUrl) {
    const queryKey = ['shuiyuan', 'media', sourceUrl] as const;
    if (client.getQueryData(queryKey) === url) {
      client.removeQueries({ queryKey, exact: true });
    }
  }
  for (const query of client.getQueryCache().findAll({ queryKey: ['shuiyuan', 'media'] })) {
    if (query.state.data === url) {
      client.removeQueries({ queryKey: query.queryKey, exact: true });
    }
  }
}

function observeMedia(client: QueryClient, elements: HTMLElement[]) {
  if (!elements.length) return;
  ensureMediaCacheGuard(client);
  let closed = false;
  const retried = new WeakSet<HTMLElement>();
  async function load(element: HTMLElement) {
    const url = element.dataset.media;
    if (!url) return;
    const queryKey = ['shuiyuan', 'media', url] as const;
    beginMediaDelivery(client);
    try {
      let src: string | null = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        let releasedInFlight = false;
        const resolved = await client
          .fetchQuery({
            queryKey,
            queryFn: async () => {
              const value = await shuiyuanClient.media(url);
              if (value && isReleasedMediaUrl(client, value)) {
                throw new MediaReleasedError(MEDIA_RELEASED_ERROR_MESSAGE);
              }
              return value;
            },
            staleTime: 10 * 60_000,
            gcTime: 5 * 60_000,
            retry: false,
          })
          .catch((error) => {
            if (error instanceof MediaReleasedError || isMediaReleasedError(error)) {
              releasedInFlight = true;
            }
            return null;
          });
        if (closed || !element.isConnected) return;
        if (!resolved) {
          if (releasedInFlight) continue;
          src = null;
          break;
        }
        const invalidated =
          isReleasedMediaUrl(client, resolved) || client.getQueryData(queryKey) !== resolved;
        if (!invalidated) {
          src = resolved;
          break;
        }
        if (client.getQueryData(queryKey) === resolved) {
          client.removeQueries({ queryKey, exact: true });
        }
      }
      if (closed || !element.isConnected) return;
      if (src) {
        if (src.startsWith('dela-resource://') && !retried.has(element)) {
          const failedSrc = src;
          const retry = () => {
            if (closed || !element.isConnected || retried.has(element)) return;
            retried.add(element);
            if (client.getQueryData(queryKey) === failedSrc) {
              client.removeQueries({ queryKey, exact: true });
            }
            void load(element);
          };
          element.addEventListener('error', retry, { once: true });
          if (element.tagName === 'SOURCE') {
            element.closest<HTMLElement>('video,audio')?.addEventListener('error', retry, {
              once: true,
            });
          }
        }
        element.setAttribute('src', src);
        if (element.tagName === 'SOURCE') element.closest<HTMLMediaElement>('video,audio')?.load();
      } else if (element.tagName === 'IMG') {
        element.setAttribute('alt', element.getAttribute('alt') || '图片不可用');
      }
    } finally {
      endMediaDelivery(client);
    }
  }
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const el = entry.target as HTMLElement;
        observer.unobserve(el);
        void load(el);
        for (const source of el.querySelectorAll<HTMLElement>('source[data-media]'))
          void load(source);
      }
    },
    { rootMargin: '240px' },
  );
  for (const element of elements) observer.observe(element);
  return () => {
    closed = true;
    observer.disconnect();
  };
}

export function ShuiyuanImage({
  src,
  alt,
  ...props
}: ImgHTMLAttributes<HTMLImageElement> & { src: string }) {
  const root = useRef<HTMLImageElement>(null);
  const client = useQueryClient();
  useEffect(() => {
    const img = root.current!;
    img.removeAttribute('src');
    return observeMedia(client, [img]);
  }, [client, src]);
  return <img ref={root} data-media={src} alt={alt} {...props} />;
}

export function ShuiyuanHtmlBody({
  html,
  title = '帖子正文',
  onOpenTopic,
  resolveImage,
}: {
  html: string;
  title?: string;
  onOpenTopic?: (topicId: number, postNumber?: number) => void;
  resolveImage?: ResolveImage;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [image, setImage] = useState<{ src: string; alt: string } | null>(null);
  const client = useQueryClient();
  useLayoutEffect(() => {
    const body = root.current!;
    body.replaceChildren(shuiyuanContent(html, resolveImage));
    return observeMedia(
      client,
      Array.from(body.querySelectorAll<HTMLElement>('img[data-media],video,audio')),
    );
  }, [html, resolveImage, client]);

  const openLink = (event: MouseEvent<HTMLDivElement>) => {
    if (!(event.target instanceof Element)) return;
    const link = event.target.closest<HTMLAnchorElement>('a[data-link]');
    const url = link?.dataset.link;
    if (!url) return;
    event.preventDefault();
    const preview = link.querySelector('img');
    if (link.classList.contains('lightbox') && preview?.src) {
      setImage({ src: preview.src, alt: preview.alt || title });
      return;
    }
    const topic = shuiyuanTopicFromUrl(url);
    if (topic && onOpenTopic) onOpenTopic(topic.topicId, topic.postNumber);
    else
      void shuiyuanClient.openExternal(url).catch((error) => {
        showToast({ tone: 'danger', title: '打开链接失败', description: errorMessage(error) });
      });
  };
  return (
    <>
      <div
        ref={root}
        role="article"
        aria-label={title}
        className="shuiyuan-body"
        onClick={openLink}
      />
      {image && (
        <Lightbox
          open
          src={image.src}
          alt={image.alt}
          closeLabel="关闭"
          onOpenChange={(open) => {
            if (!open) setImage(null);
          }}
        />
      )}
    </>
  );
}
