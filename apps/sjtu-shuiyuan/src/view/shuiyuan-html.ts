import purify from 'dompurify';
import { SHUIYUAN_ORIGIN } from './shuiyuan-format';

const tags =
  'p br hr h1 h2 h3 h4 h5 h6 ul ol li a strong i b em s del sub sup small code pre blockquote img audio video source aside section article header div span kbd mark details summary table thead th tr tbody td tfoot'.split(
    ' ',
  );
const classes = new Set(
  'quote title quote-controls emoji avatar onebox onebox-body thumbnail aspect-img onebox-avatar lightbox-wrapper lightbox meta mention hashtag poll poll-title poll-info poll-results poll-footer footnotes attachment'.split(
    ' ',
  ),
);

function https(value: string | null) {
  if (!value) return null;
  const url = URL.parse(value, SHUIYUAN_ORIGIN);
  return url?.protocol === 'https:' && !url.username && !url.password ? url.href : null;
}

export type ResolveImage = (src: string, alt: string) => string | null;

/** 只把净化后的 DOM 节点挂到应用中。媒体地址先保留在 data-media，等宿主授权后再设 src。 */
export function shuiyuanContent(html: string, resolveImage?: ResolveImage): DocumentFragment {
  const doc = purify.sanitize(html, {
    ALLOWED_TAGS: tags,
    ALLOWED_ATTR: [
      'class',
      'src',
      'href',
      'alt',
      'title',
      'width',
      'height',
      'colspan',
      'rowspan',
      'controls',
      'open',
    ],
    ALLOW_ARIA_ATTR: false,
    ALLOW_DATA_ATTR: false,
    ALLOWED_URI_REGEXP: /^(?:(?:https?:|upload:)\/\/|\/|\.?\.?\/|[^:/?#\s][^:\s]*$)/i,
    RETURN_DOM_FRAGMENT: true,
  });
  if (!doc) return document.createDocumentFragment();
  for (const node of doc.querySelectorAll('[class]')) {
    node.className = [...node.classList].filter((token) => classes.has(token)).join(' ');
  }
  // 站点给引用生成摘要时会把楼层里的图片等标签转义成文字并截断（如 `<a class="lightbox" href=…`），
  // 网页上同样显示为乱码；截掉这段文字，换成指向被引楼层的链接。
  for (const quote of doc.querySelectorAll('aside.quote')) {
    const source = quote.querySelector('.title a[href]')?.getAttribute('href');
    const walker = document.createTreeWalker(
      quote.querySelector('blockquote') ?? quote,
      NodeFilter.SHOW_TEXT,
    );
    for (
      let node = walker.nextNode() as Text | null;
      node;
      node = walker.nextNode() as Text | null
    ) {
      const start = node.data.search(/<[a-z][a-z0-9]*\s+[a-z-]+=/i);
      if (start < 0) continue;
      node.data = node.data.slice(0, start);
      const link = document.createElement('a');
      link.textContent = '引用内容未完整显示，查看原楼层';
      if (source) link.setAttribute('href', source);
      node.after(link);
      break;
    }
  }

  for (const media of doc.querySelectorAll<HTMLElement>('img, audio, video, source')) {
    const raw = media.getAttribute('src');
    media.removeAttribute('src');
    const lightbox = media.closest('a.lightbox')?.getAttribute('href') ?? null;
    const alt = media.getAttribute('alt') ?? '';
    const resolved = raw && resolveImage ? resolveImage(raw, alt) : raw;
    const url = https(lightbox) ?? https(resolved);
    if (url) {
      media.dataset.media = url;
      if (media instanceof HTMLMediaElement) {
        media.controls = true;
        media.preload = 'none';
      }
    } else if (media.tagName === 'IMG') {
      const fallback = document.createElement('span');
      fallback.className = 'img-fallback';
      fallback.textContent = alt || '图片不可用';
      media.replaceWith(fallback);
    }
  }
  for (const a of doc.querySelectorAll('a[href]')) {
    const url = https(a.getAttribute('href'));
    if (!url) a.removeAttribute('href');
    else {
      a.setAttribute('href', '#');
      a.setAttribute('data-link', url);
    }
  }
  return doc;
}
