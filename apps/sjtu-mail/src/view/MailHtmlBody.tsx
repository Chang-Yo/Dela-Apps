import { useState } from 'react';
import DOMPurify from 'dompurify';
import { ready } from '@dela-agent/sdk/client';
import { Button } from '@kynthos/ui/Button';
import { showToast } from '../../../../shared/feedback';

const embeddedImage = /^data:image\/(?:png|jpeg|jpg|gif|bmp|webp);base64,[A-Za-z0-9+/=\r\n]+$/i;

/** 清洗后的节点逐个检查，进入页面前就剥掉远程图片和所有可直接导航的地址。 */
export function cleanMailHtml(html: string): DocumentFragment {
  const fragment = DOMPurify.sanitize(html, {
    RETURN_DOM_FRAGMENT: true,
    ALLOWED_TAGS: [
      'a',
      'p',
      'div',
      'span',
      'br',
      'em',
      'i',
      'b',
      'strong',
      'u',
      's',
      'sub',
      'sup',
      'small',
      'ul',
      'ol',
      'li',
      'img',
      'blockquote',
      'pre',
      'code',
      'hr',
      'h1',
      'h2',
      'h3',
      'h4',
      'h5',
      'h6',
      'table',
      'tbody',
      'thead',
      'tfoot',
      'tr',
      'td',
      'th',
      'caption',
    ],
    ALLOWED_ATTR: ['alt', 'title', 'href', 'src', 'colspan', 'rowspan'],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
  });
  if (!fragment) return document.createDocumentFragment();
  for (const image of fragment.querySelectorAll('img')) {
    const source = image.getAttribute('src') ?? '';
    if (!embeddedImage.test(source))
      image.replaceWith(document.createTextNode(image.alt || '[已隐藏外部图片]'));
  }
  for (const anchor of fragment.querySelectorAll('a')) {
    const raw = anchor.getAttribute('href') ?? '';
    anchor.removeAttribute('href');
    if (!URL.canParse(raw)) continue;
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password) continue;
    const link = document.createElement('button');
    link.type = 'button';
    link.title = url.href;
    link.append(...anchor.childNodes);
    if (!link.textContent?.trim()) link.append(url.hostname);
    link.addEventListener('click', () => {
      void ready
        .then((api) => api.host.workbench.openExternal(url.href))
        .catch(() => showToast({ title: '链接未打开', tone: 'danger' }));
    });
    anchor.replaceWith(link);
  }
  return fragment;
}

function MailHtml({ html, fit }: { html: string; fit: boolean }) {
  const mount = (element: HTMLDivElement | null) => {
    if (!element) return;
    const root = element.shadowRoot ?? element.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = `
      :host { display:block; overflow:auto; overflow-wrap:anywhere; color:inherit; }
      img { max-width:100%; height:auto; }
      blockquote { border-left:2px solid var(--kynthos-line); margin:1em 0; padding-left:1em; color:var(--kynthos-ink-2); }
      button { all:unset; cursor:pointer; color:var(--kynthos-accent-ink); text-decoration:underline; }
      button:focus-visible { outline:2px solid currentColor; }
      table { border-collapse:collapse; ${fit ? 'table-layout:fixed;width:100%;' : ''} }
      td,th { border:1px solid var(--kynthos-line); padding:.4em .6em; }
      pre { white-space:${fit ? 'pre-wrap' : 'pre'}; }
      p { margin:.65em 0; }
    `;
    root.replaceChildren(style, cleanMailHtml(html));
  };
  return <div ref={mount} className="mt-3 rounded-card border p-4 text-sm leading-relaxed" />;
}

export function MailHtmlBody({ html, text }: { html: string; text: string | null }) {
  const [plain, setPlain] = useState(false);
  const [fit, setFit] = useState(false);
  return (
    <div className="mt-3 flex min-w-0 flex-col">
      <div className="flex flex-wrap items-center gap-1.5">
        <Button variant="ghost" size="sm" aria-pressed={plain} onClick={() => setPlain(!plain)}>
          {plain ? '查看排版' : '纯文本'}
        </Button>
        {!plain && (
          <Button variant="ghost" size="sm" aria-pressed={fit} onClick={() => setFit(!fit)}>
            {fit ? '原始宽度' : '适应宽度'}
          </Button>
        )}
      </div>
      {plain ? (
        <div className="mt-3 rounded-card border p-4 text-sm leading-relaxed whitespace-pre-wrap break-words">
          {text ?? cleanMailHtml(html).textContent}
        </div>
      ) : (
        <MailHtml html={html} fit={fit} />
      )}
    </div>
  );
}
