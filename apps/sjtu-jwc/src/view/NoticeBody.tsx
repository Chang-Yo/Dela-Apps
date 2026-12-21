import { useLayoutEffect, useRef, type MouseEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import purify from 'dompurify';
import { origin, link, type JwcNotice } from '../contract';
import { jwcClient } from './client';

export function safeBody(html: string, base: string) {
  const doc =
    purify.sanitize(html, {
      ALLOWED_TAGS:
        'article section div span hr p br h1 h2 h3 h4 h5 h6 strong b i u em small del ol ul li table tbody thead tr th td tfoot caption blockquote pre code a img sub sup'.split(
          ' ',
        ),
      ALLOWED_ATTR: ['href', 'src', 'alt', 'title', 'colspan', 'rowspan'],
      ALLOW_DATA_ATTR: false,
      ALLOW_ARIA_ATTR: false,
      RETURN_DOM_FRAGMENT: true,
    }) ?? document.createDocumentFragment();
  for (const a of doc.querySelectorAll<HTMLAnchorElement>('a[href]')) {
    const target = link(a.getAttribute('href')!, base);
    if (!target) a.removeAttribute('href');
    else {
      a.dataset.link = target.href;
      a.setAttribute('href', '#');
    }
  }
  for (const img of doc.querySelectorAll('img')) {
    const raw = img.getAttribute('src');
    const url = raw && link(raw, base);
    img.removeAttribute('src');
    if (url && url.origin === origin) {
      img.dataset.media = url.href;
      img.loading = 'lazy';
    } else img.replaceWith(document.createTextNode(img.alt || '请在原文查看图片'));
  }
  return doc;
}

export function NoticeBody({
  notice,
  onLink,
}: {
  notice: JwcNotice;
  onLink: (url: string) => void;
}) {
  const client = useQueryClient();
  const root = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const article = root.current!;
    article.replaceChildren(safeBody(notice.html, notice.url));
    for (const image of article.querySelectorAll<HTMLImageElement>('img[data-media]')) {
      const url = image.dataset.media!;
      void client
        .fetchQuery({
          queryKey: ['jwc', 'image', url],
          queryFn: () => jwcClient.media(url),
          staleTime: 10 * 60_000,
        })
        .then(
          (src) => {
            if (image.isConnected) image.src = src;
          },
          () => {
            image.alt = '请在原文查看图片';
          },
        );
    }
    return () => article.replaceChildren();
  }, [client, notice]);
  const follow = (event: MouseEvent<HTMLElement>) => {
    if (!(event.target instanceof Element)) return;
    const target = event.target.closest<HTMLAnchorElement>('a[data-link]')?.dataset.link;
    if (target) {
      event.preventDefault();
      onLink(target);
    }
  };
  return (
    <article ref={root} className="jwc-content mt-5" aria-label="教务处通知正文" onClick={follow} />
  );
}
