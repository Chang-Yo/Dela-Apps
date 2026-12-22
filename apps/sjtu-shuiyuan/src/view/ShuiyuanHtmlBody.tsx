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
import { shuiyuanTopicFromUrl } from '../contract';
import { errorMessage, shuiyuanClient } from './bridge';

function observeMedia(client: QueryClient, elements: HTMLElement[]) {
  if (!elements.length) return;
  let closed = false;
  async function load(element: HTMLElement) {
    const url = element.dataset.media;
    if (!url) return;
    const src = await client
      .fetchQuery({
        queryKey: ['shuiyuan', 'media', url],
        queryFn: () => shuiyuanClient.media(url),
        staleTime: 10 * 60_000,
        gcTime: 5 * 60_000,
        retry: false,
      })
      .catch(() => null);
    if (closed || !element.isConnected) return;
    if (src) {
      element.setAttribute('src', src);
      if (element.tagName === 'SOURCE') element.closest<HTMLMediaElement>('video,audio')?.load();
    } else if (element.tagName === 'IMG') {
      element.setAttribute('alt', element.getAttribute('alt') || '图片不可用');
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
