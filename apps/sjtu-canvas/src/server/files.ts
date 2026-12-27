import type { AppLibraryEntry } from '@dela-agent/sdk';
import { createHash, randomUUID } from 'node:crypto';
import { constants, createWriteStream, lstatSync, readdirSync } from 'node:fs';
import { copyFile, link, lstat, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, relative } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { load } from 'cheerio/slim';
import TurndownService from 'turndown';
import {
  groupCanvasCoursesByTerm,
  latestTermOf,
  type CanvasExportResult,
  type CanvasPage,
  type CanvasState,
} from '../contract';
import { origin, type CanvasClient } from './api';
import { collectCourseFileEntries } from './course-files';
import type { CanvasCourses, StoredSource } from './courses';

function digest(value: string) {
  return createHash('sha256').update(value).digest('hex').slice(0, 32);
}

/** 名称来自课程内容，只能作为单级文件名。去掉 Windows 设备名、路径分隔符和末尾点。 */
export function diskName(name: string): string {
  const clean =
    name
      .replace(/[<>:"/\\|?*\p{Cc}]/gu, '_')
      .trim()
      .replace(/[. ]+$/g, '') || '未命名';
  const suffix = extname(clean);
  const ext = suffix.length <= 16 ? suffix : '';
  const stem = basename(clean, ext);
  let short = '';
  for (const ch of stem) {
    if (Buffer.byteLength(short + ch) > 170 || (short + ch + ext).length > 179) break;
    short += ch;
  }
  const safe = short.trim().replace(/[. ]+$/g, '') || '未命名';
  return (/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(safe) ? '_' : '') + safe + ext;
}

function safeUrl(value: string, base = origin) {
  const url = URL.parse(value, base);
  if (
    !value ||
    !url ||
    !['https:', 'http:', 'mailto:'].includes(url.protocol) ||
    url.username ||
    url.password
  )
    return undefined;
  return url.href;
}

/**
 * 轻量 W3C DOM 节点适配器（仅实现 turndown 实际读取与修改的最小接口）。
 * 根因说明：@dela-agent/sdk 构建 dist/server.cjs 时会走 Vite 的 browser 解析条件，
 * 把 turndown 打包成 browser 版本（移除 @mixmark-io/domino）；若向 turndown 传入 HTML 字符串，
 * 它会在 Node 后端调用 document.implementation.createHTMLDocument('')，触发
 * 「document is not defined」。把已用 cheerio 清理的 AST 直接转为节点对象传入 turndown，
 * 可绕过字符串解析分支，在 Vitest、Node 及打包后的 server.cjs 中行为完全一致且无需新增依赖。
 */
type TurndownDomNode = {
  nodeType: 1 | 3;
  nodeName: string;
  parentNode: TurndownDomNode | null;
  childNodes: TurndownDomNode[];
  readonly children: TurndownDomNode[];
  readonly firstChild: TurndownDomNode | null;
  readonly lastChild: TurndownDomNode | null;
  readonly lastElementChild: TurndownDomNode | null;
  readonly previousSibling: TurndownDomNode | null;
  readonly nextSibling: TurndownDomNode | null;
  data: string;
  nodeValue: string;
  readonly textContent: string;
  readonly outerHTML: string;
  getAttribute: (name: string) => string | null;
  getElementsByTagName: (tagName: string) => TurndownDomNode[];
  removeChild: (child: TurndownDomNode) => TurndownDomNode;
  cloneNode: (deep?: boolean) => TurndownDomNode;
};

function createDomNode(
  nodeType: 1 | 3,
  nodeName: string,
  options: { data?: string; attrs?: Map<string, string>; outerHTML?: string } = {},
): TurndownDomNode {
  let text = options.data ?? '';
  const attrs = options.attrs ?? new Map<string, string>();
  const outer = options.outerHTML ?? '';
  const node: TurndownDomNode = {
    nodeType,
    nodeName,
    parentNode: null,
    childNodes: [],
    get children() {
      return node.childNodes.filter((child) => child.nodeType === 1);
    },
    get firstChild() {
      return node.childNodes[0] ?? null;
    },
    get lastChild() {
      return node.childNodes.at(-1) ?? null;
    },
    get lastElementChild() {
      for (let i = node.childNodes.length - 1; i >= 0; i--) {
        if (node.childNodes[i]?.nodeType === 1) return node.childNodes[i]!;
      }
      return null;
    },
    get previousSibling() {
      if (!node.parentNode) return null;
      const idx = node.parentNode.childNodes.indexOf(node);
      return idx > 0 ? (node.parentNode.childNodes[idx - 1] ?? null) : null;
    },
    get nextSibling() {
      if (!node.parentNode) return null;
      const idx = node.parentNode.childNodes.indexOf(node);
      return idx >= 0 ? (node.parentNode.childNodes[idx + 1] ?? null) : null;
    },
    // collapseWhitespace 修改 node.data，process 读取 node.nodeValue，两者必须保持同步
    get data() {
      return text;
    },
    set data(value: string) {
      text = value;
    },
    get nodeValue() {
      return text;
    },
    set nodeValue(value: string) {
      text = value;
    },
    get textContent() {
      return node.nodeType === 3
        ? text
        : node.childNodes.map((child) => child.textContent).join('');
    },
    outerHTML: outer,
    getAttribute(name: string) {
      const value = attrs.get(name.toLowerCase());
      return value === undefined ? null : value;
    },
    getElementsByTagName(tagName: string) {
      const target = tagName.toUpperCase();
      const matched: TurndownDomNode[] = [];
      const walk = (current: TurndownDomNode) => {
        for (const child of current.childNodes) {
          if (child.nodeType === 1) {
            if (target === '*' || child.nodeName === target) matched.push(child);
            walk(child);
          }
        }
      };
      walk(node);
      return matched;
    },
    removeChild(child: TurndownDomNode) {
      const idx = node.childNodes.indexOf(child);
      if (idx >= 0) {
        node.childNodes.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    },
    cloneNode(deep = false) {
      const copy = createDomNode(node.nodeType, node.nodeName, {
        data: text,
        attrs: new Map(attrs),
        outerHTML: outer,
      });
      if (deep) {
        for (const child of node.childNodes) {
          const clonedChild = child.cloneNode(true);
          clonedChild.parentNode = copy;
          copy.childNodes.push(clonedChild);
        }
      }
      return copy;
    },
  };
  return node;
}

/** 将 cheerio 已清理的 DOM 节点树递归转换为 turndown 可直接消费的根元素。 */
function cheerioToTurndownRoot($: ReturnType<typeof load>): TurndownDomNode {
  const root = createDomNode(1, 'X-TURNDOWN');
  const appendChildren = (
    parent: TurndownDomNode,
    nodes: ReturnType<ReturnType<typeof load>['root']>['contents'] extends () => infer R
      ? R
      : never,
  ) => {
    for (const raw of nodes.toArray()) {
      if (raw.type === 'text') {
        const textNode = createDomNode(3, '#text', { data: raw.data });
        textNode.parentNode = parent;
        parent.childNodes.push(textNode);
      } else if (raw.type === 'tag') {
        const attrs = new Map<string, string>();
        for (const [k, v] of Object.entries(raw.attribs)) {
          attrs.set(k.toLowerCase(), v);
        }
        const element = createDomNode(1, raw.tagName.toUpperCase(), {
          attrs,
          outerHTML: $.html(raw),
        });
        element.parentNode = parent;
        parent.childNodes.push(element);
        appendChildren(element, $(raw).contents());
      }
      // 忽略 comment / directive 等无关节点，避免 turndown 空白折叠逻辑误删或报错
    }
  };
  appendChildren(root, $.root().contents());
  return root;
}

/** 安全解码 Canvas /equation_images/ URL 中可能存在的双重 URL 编码公式（如 %255C -> %5C -> \）。 */
function decodeEquationSegment(raw: string): string {
  let result = raw;
  for (let i = 0; i < 2; i++) {
    try {
      const next = decodeURIComponent(result);
      if (next === result) break;
      result = next;
    } catch {
      break;
    }
  }
  return result;
}

/** 从 Canvas 公式图片节点提取原始 LaTeX 字符串（优先 data-equation-content，其次 alt，最后解码 URL）。 */
function extractCanvasLatex($el: ReturnType<ReturnType<typeof load>>): string {
  const attrLatex = ($el.attr('data-equation-content') ?? '').trim();
  if (attrLatex) return attrLatex;

  const alt = ($el.attr('alt') ?? '').trim();
  if (/^LaTeX:\s*/i.test(alt)) {
    const stripped = alt.replace(/^LaTeX:\s*/i, '').trim();
    if (stripped) return stripped;
  }

  const src = ($el.attr('src') ?? '').trim();
  const match = /\/equation_images\/([^?#]+)/i.exec(src);
  if (match?.[1]) {
    const decoded = decodeEquationSegment(match[1]).trim();
    if (decoded) return decoded;
  }
  return '';
}

/**
 * 规整 Canvas 富文本中的两类高频渲染故障：
 * 1) 将 Canvas 公式图片 `<img class="equation_image">` 转为受保护的 `data-canvas-math` 节点，
 *    避免公式内换行 `=` 被解析为 Setext H1 大标题并泄露长串 `/equation_images/` URL；
 * 2) 剥离纯包装性的 `<span>`/`<font>` 并合并相邻同类加粗/斜体标签，避免 TinyMCE 碎裂标签
 *    在 Turndown 输出时变成 `**11.1,3,****4,5,**6,11,25` 这类违反 CommonMark 边界的裸星号。
 */
function normalizeCanvasHtml($: ReturnType<typeof load>): void {
  // 1. 转换 Canvas LaTeX 公式图片（保留原始反斜杠与下划线，不被 Turndown 转义）
  for (const el of $(
    'img.equation_image, img[data-equation-content], img[src*="/equation_images/"]',
  ).toArray()) {
    const $el = $(el);
    const latex = extractCanvasLatex($el);
    if (!latex) continue;

    // 若公式图片是 <p> 或 <div> 下唯一有意义的节点，视为块级公式 $$...$$，否则为行内公式 $...$
    const parent = $el.parent();
    const parentTag = parent.get(0)?.type === 'tag' ? parent.get(0)!.tagName.toLowerCase() : '';
    const isBlockContainer = parentTag === 'p' || parentTag === 'div';
    const hasOtherMeaningfulSibling = isBlockContainer
      ? parent
          .contents()
          .toArray()
          .some((sibling) => {
            if (sibling === el) return false;
            if (sibling.type === 'text') return sibling.data.trim().length > 0;
            return sibling.type === 'tag';
          })
      : true;
    const mode = isBlockContainer && !hasOtherMeaningfulSibling ? 'block' : 'inline';

    // 同时写入非空文本内容，防止 Turndown 的 isBlank() 把空 span 当作空白节点直接丢弃
    const marker = $('<span></span>');
    marker.attr('data-canvas-math', mode);
    marker.attr('data-latex', latex);
    marker.text(latex);
    $el.replaceWith(marker);
  }

  // 2. 折叠普通图片 alt/title 与链接 title 中的换行，防止多行属性注入 Setext 标题下划线（= / -）
  for (const el of $('img[alt], img[title], a[title]').toArray()) {
    const $el = $(el);
    for (const attr of ['alt', 'title'] as const) {
      const val = $el.attr(attr);
      if (val !== undefined && /[\r\n]/.test(val)) {
        $el.attr(attr, val.replace(/\s*[\r\n]+\s*/g, ' ').trim());
      }
    }
  }

  // 3. 剥离纯包装性的无数学标记 <span> 与 <font>（保留内部子节点），使相邻 <strong> 可被合并
  for (let changed = true; changed;) {
    changed = false;
    for (const el of $('span:not([data-canvas-math]), font').toArray()) {
      const $el = $(el);
      $el.replaceWith($el.contents());
      changed = true;
    }
  }

  // 4. 清理空/纯空白加粗或斜体节点，并合并相邻的同类强调节点（strong/b 与 em/i）
  const mergeGroups: Array<{ selector: string; isMatch: (tag: string) => boolean }> = [
    { selector: 'strong, b', isMatch: (tag) => tag === 'strong' || tag === 'b' },
    { selector: 'em, i', isMatch: (tag) => tag === 'em' || tag === 'i' },
  ];
  for (const { selector, isMatch } of mergeGroups) {
    for (let changed = true; changed;) {
      changed = false;
      for (const el of $(selector).toArray()) {
        if (el.parent === null) continue;
        const $el = $(el);
        // 若加粗/斜体标签仅含空白，直接解包避免生成空 `****`
        if ($el.text().trim() === '' && $el.find('img, br, [data-canvas-math]').length === 0) {
          $el.replaceWith($el.contents());
          changed = true;
          continue;
        }
        // 查找紧邻的下一个元素兄弟（仅跳过空文本节点，不跨过实际文字）
        let cursor = el.nextSibling;
        const skippedEmptyTexts: (typeof cursor)[] = [];
        while (cursor && cursor.type === 'text' && cursor.data === '') {
          skippedEmptyTexts.push(cursor);
          cursor = cursor.nextSibling;
        }
        if (cursor && cursor.type === 'tag' && isMatch(cursor.tagName.toLowerCase())) {
          for (const empty of skippedEmptyTexts) {
            if (empty) $(empty).remove();
          }
          $el.append($(cursor).contents());
          $(cursor).remove();
          changed = true;
        }
      }
    }
  }
}

/** 构造用于 Turndown 的规则集：支持 Canvas 原生 KaTeX 公式与 CommonMark 边界安全的强调标签。 */
function createTurndownService(): TurndownService {
  const service = new TurndownService({ headingStyle: 'atx' });

  // 自定义公式规则：直接输出 Delion 原生支持的 KaTeX $...$ / $$...$$，避免公式被转义或变大标题
  service.addRule('canvasMath', {
    filter(node) {
      return node.nodeName === 'SPAN' && Boolean(node.getAttribute('data-canvas-math'));
    },
    replacement(_content, node) {
      const mode = node.getAttribute('data-canvas-math');
      const raw = (node.getAttribute('data-latex') ?? node.textContent ?? '').trim();
      if (!raw) return '';
      if (mode === 'block') {
        return `\n\n$$\n${raw}\n$$\n\n`;
      }
      const inlineLatex = raw.replace(/\s*[\r\n]+\s*/g, ' ').trim();
      return `$${inlineLatex}$`;
    },
  });

  // CommonMark 边界守卫：当 **content** 首尾紧贴标点且相邻为非空白/非标点字符时，
  // 自动插入单个空格，避免渲染器回退成裸星号（如 **11.1,3,4,5,**6,11,25）。
  const isPunct = (ch: string) => /[\p{P}\p{S}]/u.test(ch);
  const isWordLike = (ch: string) => Boolean(ch) && !/\s/u.test(ch) && !isPunct(ch);
  service.addRule('commonMarkSafeStrong', {
    filter: ['strong', 'b'],
    replacement(content, node, options) {
      if (!content.trim()) return '';
      const delim = options.strongDelimiter ?? '**';
      const firstChar = content.at(0) ?? '';
      const lastChar = content.at(-1) ?? '';
      const prevNode = node.previousSibling;
      const nextNode = node.nextSibling;
      const prevText = prevNode?.nodeType === 3 ? (prevNode.nodeValue ?? '') : '';
      const nextText = nextNode?.nodeType === 3 ? (nextNode.nodeValue ?? '') : '';
      const prevChar = prevText.at(-1) ?? '';
      const nextChar = nextText.at(0) ?? '';
      const padLeft = isPunct(firstChar) && isWordLike(prevChar) ? ' ' : '';
      const padRight = isPunct(lastChar) && isWordLike(nextChar) ? ' ' : '';
      return `${padLeft}${delim}${content}${delim}${padRight}`;
    },
  });

  return service;
}

export function markdown(page: CanvasPage) {
  const source = safeUrl(page.url ?? '');
  const $ = load(page.text ?? '', {}, false);
  $('script,style,iframe,object,embed,form,svg').remove();
  normalizeCanvasHtml($);
  for (const el of $('a[href], img[src]').toArray()) {
    const key = el.tagName === 'img' ? 'src' : 'href';
    const url = safeUrl($(el).attr(key) ?? '', source);
    if (url) $(el).attr(key, url);
    else $(el).removeAttr(key);
  }
  const root = cheerioToTurndownRoot($);
  // 传入 DOM 节点对象而非 HTML 字符串，避免打包产物 turndown.browser 在 Node 中调用 document.implementation
  const body = root.childNodes.length
    ? createTurndownService().turndown(root as unknown as TurndownService.Node)
    : '';
  return ['# ' + page.title, source, body].filter(Boolean).join('\n\n') + '\n';
}

function code(error: unknown) {
  return error instanceof Error && 'code' in error ? error.code : null;
}

/** 导出只能在宿主弹窗返回的目录内逐级创建真实目录，拒绝已有的软链接或 Windows 联接点。 */
async function exportDirectory(target: string, folders: string[]) {
  let parent = target;
  for (const folder of folders) {
    parent = join(parent, diskName(folder));
    try {
      await mkdir(parent);
    } catch (error) {
      if (code(error) !== 'EEXIST') throw error;
      const entry = await lstat(parent);
      if (entry.isSymbolicLink() || !entry.isDirectory())
        throw new Error('目标目录包含链接或同名文件');
    }
  }
  return parent;
}

async function copyNew(source: string, parent: string, title: string) {
  const name = diskName(title);
  const extension = extname(name);
  const stem = basename(name, extension);
  for (let i = 0; i < 10_000; i++) {
    const path = join(parent, i ? `${stem} (${i})${extension}` : name);
    try {
      await copyFile(source, path, constants.COPYFILE_EXCL);
      return path;
    } catch (error) {
      if (code(error) !== 'EEXIST') throw error;
    }
  }
  throw new Error('目标目录中的同名文件过多');
}

/** Library 支持扁平目录。一项作业既有正文又有提交附件时，将正文放在同名子目录中。 */
export function libraryTree(state: CanvasState) {
  const entries: AppLibraryEntry[] = [];
  const sources = new Map<string, string>();
  const parents = new Set(state.items.map((item) => item.parentId));
  for (const { term, courses } of groupCanvasCoursesByTerm(state.courses)) {
    const termId = 'term:' + digest(term);
    entries.push({ id: termId, parentId: null, name: term, kind: 'folder' });
    for (const course of courses) {
      entries.push({
        id: 'course:' + course.id,
        parentId: termId,
        name: course.name,
        kind: 'folder',
      });
    }
  }
  const seen = new Set<string>();
  const linked = new Set<string>();
  for (const item of state.items) {
    const key = (id: string) => digest(`${item.courseId}/${id}`);
    const id = key(item.id);
    if (seen.has(id)) continue;
    seen.add(id);
    const parentId = item.parentId ? key(item.parentId) : 'course:' + item.courseId;
    const folder = !item.sourceId || parents.has(item.id);
    if (folder) entries.push({ id, parentId, name: item.name, kind: 'folder' });
    if (!item.sourceId) continue;
    const fileId = folder ? 'body:' + id : id;
    const name = item.kind === 'file' ? item.name : `${item.name}.md`;
    const entry: AppLibraryEntry = {
      id: fileId,
      parentId: folder ? id : parentId,
      name,
      kind: 'file',
    };
    const canvasFileId =
      item.kind === 'file' && /^canvas-file:([1-9]\d*)$/.exec(item.sourceId)?.[1];
    if (
      canvasFileId &&
      !linked.has(canvasFileId) &&
      Number.isSafeInteger(item.courseId) &&
      item.courseId > 0
    ) {
      const path = '/files/' + canvasFileId;
      entry.links = [origin + '/courses/' + item.courseId + path, origin + path];
      linked.add(canvasFileId);
    }
    entries.push(entry);
    sources.set(fileId, item.sourceId);
  }
  return { entries, sources };
}

export function courseFiles(
  root: string,
  accountDirectory: string,
  courses: CanvasCourses,
  client: CanvasClient,
  signal: AbortSignal,
) {
  const downloads = new Map<string, Promise<string>>();
  const materials = join(accountDirectory, 'materials');
  const filePath = (source: StoredSource) =>
    join(materials, digest(source.id + ':' + (source.updatedAt ?? '')), diskName(source.title));
  const relativePath = (path: string) => relative(root, path).replaceAll('\\', '/');

  // 只匹配当前版本已落盘的文件。不能调用 cached()，否则键入 @ 就会触发下载。
  function references() {
    if (!lstatSync(accountDirectory, { throwIfNoEntry: false })?.isDirectory()) return [];
    if (!lstatSync(materials, { throwIfNoEntry: false })?.isDirectory()) return [];
    const directories = new Set(
      readdirSync(materials, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => join(materials, d.name)),
    );
    if (!directories.size) return [];
    const state = courses.getCanvasState();
    const latest = latestTermOf(state.courses);
    if (!latest) return [];
    const selected = new Map(
      state.courses.filter((c) => c.term === latest && !c.archived).map((c) => [c.id, c.name]),
    );
    if (!selected.size) return [];
    const folders = new Map<string, string[]>();
    for (const id of selected.keys()) {
      const items = state.items.filter((item) => item.courseId === id);
      for (const file of collectCourseFileEntries(id, items))
        folders.set(file.sourceId, file.folders);
    }
    const titles = new Map<string, string>();
    for (const source of courses.fileSources()) {
      const course = selected.get(source.courseId);
      if (!course || !source.fileId) continue;
      const path = filePath(source);
      if (!directories.has(dirname(path)) || downloads.has(path)) continue;
      const file = lstatSync(path, { throwIfNoEntry: false });
      if (!file?.isFile() || (source.size && file.size !== source.size)) continue;
      const name = [...(folders.get(source.id) ?? []), source.title].join('/');
      let title = course + '/' + name;
      if (titles.has(title)) title = `${course} [${source.courseId}]/${name}`;
      if (title.length <= 4096 && !titles.has(title)) titles.set(title, relativePath(path));
      if (titles.size === 10_000) break;
    }
    return [...titles].map(([title, path]) => ({ title, path }));
  }

  async function cache(path: string, write: (temp: string) => Promise<void>) {
    const directory = dirname(path);
    await mkdir(directory, { recursive: true });
    const pending = downloads.get(path);
    if (pending) return pending;
    async function save() {
      signal.throwIfAborted();
      try {
        const existing = await lstat(path);
        if (!existing.isFile()) throw new Error('缓存路径无效');
        return path;
      } catch (error) {
        if (code(error) !== 'ENOENT') throw error;
      }
      const temp = join(directory, randomUUID() + '.part');
      try {
        await write(temp);
        signal.throwIfAborted();
        try {
          await link(temp, path);
        } catch (error) {
          if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].includes(String(code(error))))
            throw error;
          await copyFile(temp, path, constants.COPYFILE_EXCL);
        }
        return path;
      } finally {
        await rm(temp, { force: true });
      }
    }
    const work = save().finally(() => downloads.delete(path));
    downloads.set(path, work);
    return work;
  }

  async function cached(source: StoredSource) {
    if (source.kind === 'file') {
      const fileId = source.fileId;
      if (!fileId) throw new Error('文件不可用');
      return cache(filePath(source), async (temp) => {
        const { body, size } = await client.download(fileId);
        await pipeline(body, createWriteStream(temp, { flags: 'wx' }), { signal });
        if (size && (await stat(temp)).size !== size) throw new Error('文件下载不完整，请重试');
      });
    }
    const text = markdown(await courses.readCanvasPage(source.id));
    const path = join(
      materials,
      digest(source.id + ':' + digest(text)),
      diskName(source.title + '.md'),
    );
    return cache(path, (temp) => writeFile(temp, text, { flag: 'wx' }));
  }

  async function read(source: StoredSource) {
    const path = await cached(source);
    return { path: relativePath(path), name: basename(path) };
  }

  async function exportSource(id: string, target: string, name?: string) {
    const path = await cached(courses.getSource(id));
    const ext = extname(path);
    const title = name?.trim() || basename(path);
    signal.throwIfAborted();
    return copyNew(
      path,
      target,
      title.toLowerCase().endsWith(ext.toLowerCase()) ? title : title + ext,
    );
  }

  async function exportCourses(
    ids: number[],
    target: string,
    report?: (done: number, total: number) => void,
  ) {
    const state = courses.getCanvasState();
    const result: CanvasExportResult = { exported: 0, failed: [] };
    const used = new Set<string>();
    const selected = new Set(ids);
    const entriesByCourse = new Map(
      [...selected].map((id) => [
        id,
        collectCourseFileEntries(
          id,
          state.items.filter((item) => item.courseId === id),
        ),
      ]),
    );
    const total = [...entriesByCourse.values()].reduce((sum, items) => sum + items.length, 0);
    let done = 0;
    report?.(done, total);
    for (const id of selected) {
      const course = state.courses.find((item) => item.id === id);
      if (!course) throw new Error('课程不存在，请刷新课程列表');
      const name = diskName(course.name || `课程 ${id}`);
      const directory = used.has(name) ? `${name} [${id}]` : name;
      used.add(directory);
      const entries = entriesByCourse.get(id) ?? [];
      if (!entries.length) result.failed.push(`${name}：课程目录尚未同步或没有文件`);
      for (const item of entries) {
        signal.throwIfAborted();
        try {
          const parent = await exportDirectory(target, [directory, ...item.folders]);
          await exportSource(item.sourceId, parent, item.name);
          result.exported++;
        } catch (error) {
          const path = [directory, ...item.folders, item.name].join('/');
          result.failed.push(
            `${path}：${code(error) || (error instanceof Error ? error.message : '导出失败')}`,
          );
        }
        report?.(++done, total);
      }
    }
    return result;
  }

  return { read, references, exportSource, exportCourses };
}
