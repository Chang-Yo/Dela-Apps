import { load, type CheerioAPI } from 'cheerio';
import TurndownService from 'turndown';
import { SHUIYUAN_HOST } from '../contract';

const SHUIYUAN_ORIGIN = 'https://' + SHUIYUAN_HOST;
const MAX_DOM_DEPTH = 200;

const VOID_TAGS = new Set([
  'AREA',
  'BASE',
  'BR',
  'COL',
  'EMBED',
  'HR',
  'IMG',
  'INPUT',
  'LINK',
  'META',
  'PARAM',
  'SOURCE',
  'TRACK',
  'WBR',
]);

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttr(value: string): string {
  return escapeHtml(value).replace(/"/g, '&quot;');
}

type DomNode = DomElement | DomText;

// Turndown 7 打包成浏览器分支时会回退到 document.implementation.createHTMLDocument。
// 将 Cheerio 节点树适配为最小 DOM 节点直接传入 Turndown，避免依赖全局 document 并省去二次解析。
// 所有树遍历使用显式栈或深度上限，避免极深嵌套触发栈溢出。
class DomText {
  readonly nodeType = 3;
  readonly nodeName = '#text';
  data: string;
  parentNode: DomElement | null = null;
  previousSibling: DomNode | null = null;
  nextSibling: DomNode | null = null;
  isBlock = false;
  isCode = false;
  isBlank = false;
  flankingWhitespace: { leading: string; trailing: string } = { leading: '', trailing: '' };

  constructor(data: string) {
    this.data = data;
  }

  get nodeValue(): string {
    return this.data;
  }

  set nodeValue(value: string) {
    this.data = value;
  }

  get textContent(): string {
    return this.data;
  }

  cloneNode(): DomText {
    return new DomText(this.data);
  }
}

class DomElement {
  readonly nodeType = 1;
  readonly nodeName: string;
  readonly attrs: Map<string, string>;
  readonly childNodes: DomNode[] = [];
  parentNode: DomElement | null = null;
  previousSibling: DomNode | null = null;
  nextSibling: DomNode | null = null;
  isBlock = false;
  isCode = false;
  isBlank = false;
  flankingWhitespace: { leading: string; trailing: string } = { leading: '', trailing: '' };

  constructor(tagName: string, attrs?: Map<string, string>) {
    this.nodeName = tagName.toUpperCase();
    this.attrs = attrs ? new Map(attrs) : new Map();
  }

  private linkSiblings(): void {
    for (let i = 0; i < this.childNodes.length; i++) {
      const child = this.childNodes[i]!;
      child.parentNode = this;
      child.previousSibling = i > 0 ? this.childNodes[i - 1]! : null;
      child.nextSibling = i + 1 < this.childNodes.length ? this.childNodes[i + 1]! : null;
    }
  }

  appendChild(child: DomNode): DomNode {
    const prev = this.childNodes.at(-1) ?? null;
    child.parentNode = this;
    child.previousSibling = prev;
    child.nextSibling = null;
    if (prev) prev.nextSibling = child;
    this.childNodes.push(child);
    return child;
  }

  removeChild(child: DomNode): DomNode {
    const index = this.childNodes.indexOf(child);
    if (index < 0) return child;
    this.childNodes.splice(index, 1);
    child.parentNode = null;
    child.previousSibling = null;
    child.nextSibling = null;
    this.linkSiblings();
    return child;
  }

  get firstChild(): DomNode | null {
    return this.childNodes[0] ?? null;
  }

  get children(): DomElement[] {
    return this.childNodes.filter((child): child is DomElement => child.nodeType === 1);
  }

  get lastElementChild(): DomElement | null {
    for (let i = this.childNodes.length - 1; i >= 0; i--) {
      const child = this.childNodes[i]!;
      if (child.nodeType === 1) return child;
    }
    return null;
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name.toLowerCase()) ?? null;
  }

  getElementsByTagName(tagName: string): DomElement[] {
    const target = tagName.toUpperCase();
    const matchAll = target === '*';
    const result: DomElement[] = [];
    const stack: DomNode[] = [];
    for (let i = this.childNodes.length - 1; i >= 0; i--) stack.push(this.childNodes[i]!);
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (node.nodeType !== 1) continue;
      if (matchAll || node.nodeName === target) result.push(node);
      for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i]!);
    }
    return result;
  }

  get textContent(): string {
    let out = '';
    const stack: DomNode[] = [];
    for (let i = this.childNodes.length - 1; i >= 0; i--) stack.push(this.childNodes[i]!);
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (node.nodeType === 3) {
        out += node.data;
      } else {
        for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i]!);
      }
    }
    return out;
  }

  get outerHTML(): string {
    const parts: string[] = [];
    const stack: Array<DomNode | string> = [this];
    while (stack.length > 0) {
      const item = stack.pop()!;
      if (typeof item === 'string') {
        parts.push(item);
        continue;
      }
      if (item.nodeType === 3) {
        parts.push(escapeHtml(item.data));
        continue;
      }
      const tag = item.nodeName.toLowerCase();
      let attrs = '';
      for (const [key, value] of item.attrs) {
        attrs += ` ${key}="${escapeAttr(value)}"`;
      }
      if (VOID_TAGS.has(item.nodeName)) {
        parts.push(`<${tag}${attrs}>`);
        continue;
      }
      parts.push(`<${tag}${attrs}>`);
      stack.push(`</${tag}>`);
      for (let i = item.childNodes.length - 1; i >= 0; i--) stack.push(item.childNodes[i]!);
    }
    return parts.join('');
  }

  cloneNode(deep = false): DomElement {
    const copy = new DomElement(this.nodeName, this.attrs);
    if (!deep) return copy;
    const stack: Array<{ src: DomElement; dst: DomElement }> = [{ src: this, dst: copy }];
    while (stack.length > 0) {
      const { src, dst } = stack.pop()!;
      for (const child of src.childNodes) {
        if (child.nodeType === 3) {
          dst.appendChild(child.cloneNode());
        } else {
          const childCopy = new DomElement(child.nodeName, child.attrs);
          dst.appendChild(childCopy);
          stack.push({ src: child, dst: childCopy });
        }
      }
    }
    return copy;
  }
}

interface RawCheerioNode {
  type?: string;
  name?: string;
  data?: string;
  attribs?: Record<string, string>;
  children?: RawCheerioNode[];
}

function appendCheerioNodes(root: DomElement, topNodes: RawCheerioNode[]): void {
  // 显式栈构建 DOM 树；超过 MAX_DOM_DEPTH 时仅保留文本内容并展平，避免 stack overflow。
  const stack: Array<{ raw: RawCheerioNode; parent: DomElement; depth: number }> = [];
  for (let i = topNodes.length - 1; i >= 0; i--) {
    stack.push({ raw: topNodes[i]!, parent: root, depth: 0 });
  }
  while (stack.length > 0) {
    const { raw, parent, depth } = stack.pop()!;
    if (raw.type === 'text') {
      parent.appendChild(new DomText(raw.data ?? ''));
      continue;
    }
    if ((raw.type === 'tag' || raw.type === 'script' || raw.type === 'style') && raw.name) {
      const children = raw.children ?? [];
      if (depth >= MAX_DOM_DEPTH) {
        for (let i = children.length - 1; i >= 0; i--) {
          stack.push({ raw: children[i]!, parent, depth });
        }
        continue;
      }
      const attrs = new Map<string, string>();
      if (raw.attribs) {
        for (const [key, value] of Object.entries(raw.attribs)) {
          attrs.set(key.toLowerCase(), value);
        }
      }
      const element = new DomElement(raw.name, attrs);
      parent.appendChild(element);
      for (let i = children.length - 1; i >= 0; i--) {
        stack.push({ raw: children[i]!, parent: element, depth: depth + 1 });
      }
    }
  }
}

function extractCodeText(node: { childNodes: ArrayLike<unknown> }): string {
  let out = '';
  const stack: Array<{
    nodeType?: number;
    nodeName?: string;
    nodeValue?: string | null;
    childNodes?: ArrayLike<unknown>;
  }> = [];
  for (let i = node.childNodes.length - 1; i >= 0; i--) {
    stack.push(
      node.childNodes[i] as {
        nodeType?: number;
        nodeName?: string;
        nodeValue?: string | null;
        childNodes?: ArrayLike<unknown>;
      },
    );
  }
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.nodeType === 3) {
      out += current.nodeValue ?? '';
    } else if (current.nodeName === 'BR') {
      out += '\n';
    } else if (current.childNodes) {
      for (let i = current.childNodes.length - 1; i >= 0; i--) {
        stack.push(
          current.childNodes[i] as {
            nodeType?: number;
            nodeName?: string;
            nodeValue?: string | null;
            childNodes?: ArrayLike<unknown>;
          },
        );
      }
    }
  }
  return out;
}

function renderFencedCodeBlock(
  node: {
    childNodes: ArrayLike<unknown>;
    getAttribute?: (name: string) => string | null;
    getElementsByTagName: (
      tagName: string,
    ) => ArrayLike<{ getAttribute: (name: string) => string | null }>;
  },
  options: { fence?: string },
): string {
  const codeNodes = Array.from(node.getElementsByTagName('code'));
  let rawLanguage = '';
  for (const el of codeNodes) {
    const className = el.getAttribute('class') || '';
    const found = className.match(/language-(\S+)/)?.[1];
    if (found) {
      rawLanguage = found;
      break;
    }
  }
  if (!rawLanguage) {
    const preClass = node.getAttribute?.('class');
    rawLanguage = preClass?.match(/language-(\S+)/)?.[1] ?? '';
  }
  const childNodes = Array.from(node.childNodes) as Array<{
    nodeType?: number;
    nodeName?: string;
    nodeValue?: string | null;
    childNodes?: ArrayLike<unknown>;
    textContent?: string | null;
  }>;
  const nonBlankChildren = childNodes.filter(
    (child) => !(child.nodeType === 3 && !(child.textContent ?? '').trim()),
  );
  let code: string;
  if (nonBlankChildren.length > 0 && nonBlankChildren.every((child) => child.nodeName === 'CODE')) {
    const firstIdx = childNodes.findIndex((child) => child.nodeName === 'CODE');
    let lastIdx = childNodes.length - 1;
    while (lastIdx > firstIdx && childNodes[lastIdx]?.nodeName !== 'CODE') lastIdx -= 1;
    code = childNodes
      .slice(firstIdx, lastIdx + 1)
      .map((child) =>
        child.nodeType === 3
          ? (child.nodeValue ?? '')
          : child.nodeName === 'BR'
            ? '\n'
            : child.childNodes
              ? extractCodeText({ childNodes: child.childNodes })
              : (child.textContent ?? ''),
      )
      .join('');
  } else {
    code = extractCodeText(node);
  }
  const fenceChar = (options.fence || '```').charAt(0);
  const escapedFence = fenceChar.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const language =
    fenceChar === '`'
      ? rawLanguage.replace(/`/g, '')
      : fenceChar === '~'
        ? rawLanguage.replace(/~/g, '')
        : rawLanguage;
  let fenceSize = 3;
  const fenceInCodeRegex = new RegExp('^[ \\t]*(' + escapedFence + '{3,})', 'gm');
  let match: RegExpExecArray | null;
  while ((match = fenceInCodeRegex.exec(code)) !== null) {
    const len = match[1]?.length ?? 0;
    if (len >= fenceSize) fenceSize = len + 1;
  }
  const fence = fenceChar.repeat(fenceSize);
  return '\n\n' + fence + language + '\n' + code.replace(/\n$/, '') + '\n' + fence + '\n\n';
}

type BlankNode = {
  nodeName: string;
  isBlock?: boolean;
  childNodes?: ArrayLike<unknown>;
  getAttribute?: (name: string) => string | null;
  getElementsByTagName?: (
    tagName: string,
  ) => ArrayLike<{ getAttribute: (name: string) => string | null }>;
};

function renderBlankCodeContainer(
  node: BlankNode,
  options: TurndownService.Options,
): string | null {
  if (node.nodeName === 'PRE' && (node.getElementsByTagName?.('code').length ?? 0) > 0) {
    return renderFencedCodeBlock(
      node as Parameters<typeof renderFencedCodeBlock>[0],
      options,
    ).trim();
  }
  const parts: string[] = [];
  for (const child of Array.from(node.childNodes ?? [])) {
    if (!child || typeof child !== 'object') continue;
    const rendered = renderBlankCodeContainer(child as BlankNode, options);
    if (rendered) parts.push(rendered);
  }
  if (parts.length === 0) return null;
  const joined = parts.join('\n\n');
  if (node.nodeName === 'BLOCKQUOTE') {
    return joined
      .split('\n')
      .map((line) => (line ? `> ${line}` : '>'))
      .join('\n');
  }
  return joined;
}

export function createMarkdownService(): TurndownService {
  const service: TurndownService = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    blankReplacement(_content, node) {
      const candidate = node as unknown as BlankNode;
      if (service.options.codeBlockStyle === 'fenced') {
        const rendered = renderBlankCodeContainer(candidate, service.options);
        if (rendered !== null) return '\n\n' + rendered + '\n\n';
      }
      return candidate.isBlock ? '\n\n' : '';
    },
  });
  const baseEscape = service.escape.bind(service);
  // 防止实体编码文本（如 &lt;a href="file:///"&gt; 或 &lt;script&gt;）在 Turndown 输出及二次渲染时还原为原始 HTML。
  // Turndown 仅对非代码文本节点调用 escape，因此代码块与行内代码内容保持原样。
  service.escape = (text: string) => baseEscape(text.replace(/</g, '&lt;').replace(/>/g, '&gt;'));
  // 覆盖默认围栏规则：检测前导空白后的反引号/波浪号序列，保留多个 code 子节点、前置空白包裹及 BR 换行。
  service.addRule('safeFencedCodeBlock', {
    filter(node, options) {
      return (
        options.codeBlockStyle === 'fenced' &&
        node.nodeName === 'PRE' &&
        node.getElementsByTagName('code').length > 0
      );
    },
    replacement(_content, node, options) {
      return renderFencedCodeBlock(
        node as unknown as Parameters<typeof renderFencedCodeBlock>[0],
        options,
      );
    },
  });
  return service;
}

export function cheerioToMarkdown(
  $: CheerioAPI,
  markdown: TurndownService = createMarkdownService(),
): string {
  const root = new DomElement('x-turndown');
  appendCheerioNodes(root, $.root().contents().toArray() as unknown as RawCheerioNode[]);
  return markdown.turndown(root as unknown as TurndownService.Node);
}

/** 清洗论坛 HTML 后转为 Markdown，用于 MCP 响应，避免将原始 HTML 注入上下文。 */
export function cookedToMarkdown(cooked: string): string {
  if (!cooked) return '';
  const $ = load(cooked, null, false);
  $(
    'script, style, iframe, svg, form, input, img.avatar, .lightbox .meta, .quote-controls',
  ).remove();
  for (const el of $('a.lightbox').toArray()) {
    const a = $(el);
    const img = a.find('img').first();
    if (!img.length) continue;
    const href = a.attr('href');
    if (href) img.attr('src', href);
    a.replaceWith(img);
  }
  for (const el of $('img[src]').toArray()) {
    const img = $(el);
    const raw = img.attr('src')!;
    const address = URL.parse(raw, SHUIYUAN_ORIGIN);
    if (!address || !['https:', 'http:'].includes(address.protocol)) {
      const alt = img.attr('alt')?.trim();
      img.replaceWith($('<span>').text(alt ? `[图片：${alt}]` : '[图片]'));
    } else {
      img.attr('src', address.href);
    }
  }
  for (const el of $('a[href]').toArray()) {
    const a = $(el);
    const dest = URL.parse(a.attr('href')!, SHUIYUAN_ORIGIN);
    if (dest && ['https:', 'http:', 'mailto:'].includes(dest.protocol)) a.attr('href', dest.href);
    else a.removeAttr('href');
  }
  for (const el of $('aside.quote').toArray()) {
    const q = $(el);
    const floor = Number(q.attr('data-post'));
    const topic = Number(q.attr('data-topic'));
    if (Number.isSafeInteger(floor) && floor > 0 && Number.isSafeInteger(topic) && topic > 0) {
      q.find('.title')
        .first()
        .replaceWith(
          $('<p>').append(
            $('<a>')
              .attr('href', `${SHUIYUAN_ORIGIN}/t/topic/${topic}/${floor}`)
              .text(
                `引用 ${q.attr('data-display-name') || q.find('.title').text().trim()} · 第 ${floor} 楼`,
              ),
          ),
        );
    }
  }
  return cheerioToMarkdown($);
}

/** 去除摘要中的 HTML 标签并折叠空白。 */
export function stripHtmlText(html: string): string {
  if (!html) return '';
  const $ = load(html, null, false);
  $('script, style').remove();
  return $.text().replace(/\s+/g, ' ').trim();
}
