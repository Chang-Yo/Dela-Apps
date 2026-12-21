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

export function markdown(page: CanvasPage) {
  const source = safeUrl(page.url ?? '');
  const $ = load(page.text ?? '', {}, false);
  $('script,style,iframe,object,embed,form,svg').remove();
  for (const el of $('a[href], img[src]').toArray()) {
    const key = el.tagName === 'img' ? 'src' : 'href';
    const url = safeUrl($(el).attr(key) ?? '', source);
    if (url) $(el).attr(key, url);
    else $(el).removeAttr(key);
  }
  const body = new TurndownService().turndown($.html());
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
