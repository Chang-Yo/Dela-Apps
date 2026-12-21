import type { DatabaseSync } from 'node:sqlite';
import { latestTermOf, type CanvasCourse, type CanvasState, type SourceItem } from '../contract';
import { coursesPath, num, origin, row, str, type CanvasClient, type Row } from './api';
import { canvasTodoStatus, type CanvasTasks } from './tasks';

export interface StoredSource {
  id: string;
  courseId: number;
  title: string;
  kind: 'file' | 'assignment' | 'page' | 'discussion' | 'link';
  html?: string;
  url?: string;
  fileId?: number;
  mime?: string;
  size?: number;
  dueAt?: string | null;
  updatedAt?: string | null;
  pageUrl?: string;
}

export function coursesStore(db: DatabaseSync, client: CanvasClient, tasks: CanvasTasks) {
  const { request, list } = client;
  db.exec(`
  CREATE TABLE IF NOT EXISTS canvas_courses (
    id INTEGER PRIMARY KEY,
    data TEXT NOT NULL,
    items TEXT NOT NULL DEFAULT '[]'
  );
  CREATE TABLE IF NOT EXISTS canvas_sources (id TEXT PRIMARY KEY, course_id INTEGER NOT NULL, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS canvas_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`);

  function transaction(save: () => void) {
    db.exec('BEGIN IMMEDIATE');
    try {
      save();
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function getCanvasState(): CanvasState {
    const rows = db.prepare('SELECT data, items FROM canvas_courses').all();
    const synced = db
      .prepare("SELECT value FROM canvas_settings WHERE key = 'canvas-sync'")
      .get() as { value: string } | undefined;
    return {
      connected: true,
      syncedAt: synced?.value ?? null,
      courses: rows.map((r) => JSON.parse(String(r.data))),
      items: rows.flatMap((r) => JSON.parse(String(r.items))),
    };
  }
  async function syncCanvasCourses(): Promise<CanvasState> {
    return storeCanvasCourses(await list(coursesPath));
  }

  function storeCanvasCourses(courses: Row[]): CanvasState {
    const old = new Map(getCanvasState().courses.map((c) => [c.id, c]));
    transaction(() => {
      const insert = db.prepare(
        'INSERT INTO canvas_courses(id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data=excluded.data',
      );
      for (const course of courses) {
        const id = num(course.id);
        if (!id) continue;
        const previous = old.get(id);
        const data: CanvasCourse = {
          id,
          name: str(course.name).trim() || str(course.course_code).trim() || `课程 ${id}`,
          term: str(row(course.term).name).trim() || '未标注学期',
          code: str(course.course_code),
          syncedAt: previous?.syncedAt ?? null,
          error: previous?.error ?? null,
          archived: previous?.archived ?? false,
        };
        insert.run(id, JSON.stringify(data));
      }
      // 保留已无权访问的历史课程和项目引用。
      db.prepare("INSERT OR REPLACE INTO canvas_settings VALUES ('canvas-sync', ?)").run(
        new Date().toISOString(),
      );
    });
    return getCanvasState();
  }
  const syncing = new Map<number, Promise<CanvasState>>();
  function syncCanvasCourse(id: number): Promise<CanvasState> {
    const existing = syncing.get(id);
    if (existing) return existing;
    const work = syncCourse(id).finally(() => syncing.delete(id));
    syncing.set(id, work);
    return work;
  }

  async function syncCourse(id: number): Promise<CanvasState> {
    const course = getCanvasState().courses.find((c) => c.id === id);
    if (!course) throw new Error('课程不存在，请刷新课程列表');
    const items: SourceItem[] = [];
    const sources = new Map<string, StoredSource>();
    const errors: string[] = [];
    const oldItems = getCanvasState().items.filter((i) => i.courseId === id);
    const group = (key: string, name: string) => {
      const groupId = `${id}:${key}`;
      items.push({
        id: groupId,
        parentId: null,
        courseId: id,
        name,
        kind: 'folder',
        sourceId: null,
      });
      return groupId;
    };
    const file = (f: Row, parentId: string) => {
      const fileId = num(f.id);
      if (!fileId) return;
      const sourceId = `canvas-file:${fileId}`;
      const name = str(f.display_name).trim() || str(f.filename).trim() || `文件 ${fileId}`;
      sources.set(sourceId, {
        id: sourceId,
        courseId: id,
        title: name,
        kind: 'file',
        fileId,
        mime: str(f['content-type']),
        size: num(f.size),
        updatedAt: str(f.updated_at) || null,
      });
      items.push({
        id: `${parentId}/${sourceId}`,
        parentId,
        courseId: id,
        name,
        kind: 'file',
        sourceId,
      });
    };
    const branch = async (key: string, name: string, build: () => Promise<void>) => {
      const start = items.length;
      try {
        await build();
      } catch (error) {
        items.splice(start);
        const rootId = `${id}:${key}`;
        const keep = new Set([rootId]);
        for (let changed = true; changed;) {
          changed = false;
          for (const item of oldItems)
            if (item.parentId && keep.has(item.parentId) && !keep.has(item.id)) {
              keep.add(item.id);
              changed = true;
            }
        }
        items.push(...oldItems.filter((item) => keep.has(item.id)));
        errors.push(`${name}：${error instanceof Error ? error.message : '同步失败'}`);
      }
    };
    // 各分区独立同步，读取失败的分区保留原有缓存。
    await branch('files', '文件', async () => {
      const [folders, files] = await Promise.all([
        list(`courses/${id}/folders?per_page=50`),
        list(`courses/${id}/files?per_page=50`),
      ]);
      const rootId = group('files', '文件');
      const roots = new Set(
        folders.filter((f) => f.parent_folder_id === null).map((f) => num(f.id)),
      );
      const known = new Set(folders.map((f) => num(f.id)));
      for (const f of folders) {
        const fid = num(f.id);
        if (!fid || roots.has(fid)) continue;
        items.push({
          id: `folder:${fid}`,
          parentId:
            roots.has(num(f.parent_folder_id)) || !known.has(num(f.parent_folder_id))
              ? rootId
              : `folder:${num(f.parent_folder_id)}`,
          courseId: id,
          name: str(f.name) || '未命名文件夹',
          kind: 'folder',
          sourceId: null,
        });
      }
      for (const f of files)
        file(
          f,
          roots.has(num(f.folder_id)) || !known.has(num(f.folder_id))
            ? rootId
            : `folder:${num(f.folder_id)}`,
        );
    });
    await branch('assignments', '作业', async () => {
      const rows = (
        await list(`courses/${id}/assignments?include[]=submission&per_page=50`)
      ).filter((item) => num(item.id) > 0 && item.published !== false);
      tasks.remember({ id: String(id), label: course.name }, rows);
      if (!rows.length) return;
      const rootId = group('assignments', '作业');
      for (const a of rows) {
        const sourceId = `canvas-assignment:${num(a.id)}`;
        const title = str(a.name).trim() || '未命名作业';
        const dueAt = str(a.due_at) || null;
        sources.set(sourceId, {
          id: sourceId,
          courseId: id,
          title,
          kind: 'assignment',
          html: str(a.description),
          dueAt,
          url: str(a.html_url),
          updatedAt: str(a.updated_at) || null,
        });
        items.push({
          id: sourceId,
          parentId: rootId,
          courseId: id,
          name: title,
          kind: 'assignment',
          sourceId,
          dueAt,
          statusLabel: canvasTodoStatus(a).statusLabel,
        });
        const attachments = row(a.submission).attachments;
        if (Array.isArray(attachments) && attachments.length) {
          const submissionId = `${sourceId}:submission`;
          items.push({
            id: submissionId,
            parentId: sourceId,
            courseId: id,
            name: '我的提交',
            kind: 'folder',
            sourceId: null,
          });
          for (const attachment of attachments) file(row(attachment), submissionId);
        }
      }
    });
    await branch('discussions', '通知与讨论', async () => {
      // 默认列表只含讨论；带 only_announcements 参数（不论取值）只返回公告，两者不相交。
      const [topics, announcements] = await Promise.all([
        list(`courses/${id}/discussion_topics?per_page=50`),
        list(`courses/${id}/discussion_topics?per_page=50&only_announcements=true`),
      ]);
      const rows = [...topics, ...announcements];
      if (!rows.length) return;
      const rootId = group('discussions', '通知与讨论');
      for (const d of rows) {
        const sourceId = `canvas-discussion:${id}:${num(d.id)}`;
        sources.set(sourceId, {
          id: sourceId,
          courseId: id,
          title: str(d.title) || '未命名讨论',
          kind: 'discussion',
          html: str(d.message),
          url: str(d.html_url),
          updatedAt: str(d.last_reply_at) || null,
        });
        items.push({
          id: sourceId,
          parentId: rootId,
          courseId: id,
          name: str(d.title) || '未命名讨论',
          kind: 'discussion',
          sourceId,
        });
      }
    });
    await branch('modules', '课程模块', async () => {
      const modules = await list(`courses/${id}/modules?per_page=50`);
      if (!modules.length) return;
      const rootId = group('modules', '课程模块');
      for (const m of modules) {
        const moduleId = `module:${num(m.id)}`;
        items.push({
          id: moduleId,
          parentId: rootId,
          courseId: id,
          name: str(m.name).trim() || '未命名模块',
          kind: 'module',
          sourceId: null,
        });
        for (const i of await list(`courses/${id}/modules/${num(m.id)}/items?per_page=50`)) {
          const nodeId = `canvas-module-item:${num(i.id)}`;
          const type = str(i.type);
          const sourceId: string | null =
            type === 'File'
              ? `canvas-file:${num(i.content_id)}`
              : type === 'Assignment'
                ? `canvas-assignment:${num(i.content_id)}`
                : type === 'Discussion'
                  ? `canvas-discussion:${id}:${num(i.content_id)}`
                  : type === 'Page'
                    ? `canvas-page:${id}:${str(i.page_url)}`
                    : type === 'SubHeader'
                      ? null
                      : nodeId;
          const kind: SourceItem['kind'] =
            type === 'File'
              ? 'file'
              : type === 'Assignment'
                ? 'assignment'
                : type === 'Discussion'
                  ? 'discussion'
                  : type === 'Page'
                    ? 'page'
                    : sourceId
                      ? 'link'
                      : 'folder';
          if (
            sourceId &&
            !sources.has(sourceId) &&
            !db.prepare('SELECT 1 FROM canvas_sources WHERE id=?').get(sourceId)
          )
            sources.set(sourceId, {
              id: sourceId,
              courseId: id,
              title: str(i.title).trim() || '未命名资料',
              kind: kind as StoredSource['kind'],
              fileId: type === 'File' ? num(i.content_id) : undefined,
              pageUrl: type === 'Page' ? str(i.page_url) : undefined,
              url: str(i.external_url) || str(i.html_url),
            });
          items.push({
            id: nodeId,
            parentId: moduleId,
            courseId: id,
            name: str(i.title).trim() || '未命名资料',
            kind,
            sourceId,
          });
        }
      }
    });
    // 归档可能在网络请求期间改变，保留用户最新选择。
    course.archived = getCanvasState().courses.find((item) => item.id === id)?.archived;
    course.syncedAt = new Date().toISOString();
    course.error = errors.length ? errors.join('\n') : null;
    transaction(() => {
      db.prepare('UPDATE canvas_courses SET data=?, items=? WHERE id=?').run(
        JSON.stringify(course),
        JSON.stringify(items),
        id,
      );
      const insert = db.prepare('INSERT OR REPLACE INTO canvas_sources VALUES (?, ?, ?)');
      for (const source of sources.values()) insert.run(source.id, id, JSON.stringify(source));
    });
    return getCanvasState();
  }

  // 后台目录同步与手动刷新同一口径：最新学期 + 未归档；顺序执行避免并发轰炸 Canvas。
  async function syncCanvasCourseTrees(): Promise<CanvasState> {
    const state = await syncCanvasCourses();
    const latest = latestTermOf(state.courses.filter((c) => !c.archived));
    for (const course of state.courses)
      if ((!latest || course.term === latest) && !course.archived)
        await syncCanvasCourse(course.id);
    return getCanvasState();
  }

  function archiveCanvasCourse(id: number, archived: boolean): CanvasState {
    const rowById = db.prepare('SELECT data FROM canvas_courses WHERE id=?').get(id) as
      | { data: string }
      | undefined;
    if (!rowById) throw new Error('课程不存在，请刷新课程列表');
    const course: CanvasCourse = { ...JSON.parse(rowById.data), archived };
    db.prepare('UPDATE canvas_courses SET data=? WHERE id=?').run(JSON.stringify(course), id);
    return getCanvasState();
  }

  function findSource(id: string): StoredSource | null {
    const stored = db.prepare('SELECT data FROM canvas_sources WHERE id=?').get(id);
    return stored ? JSON.parse(String(stored.data)) : null;
  }

  function getSource(id: string): StoredSource {
    const stored = findSource(id);
    if (!stored) throw new Error('资料尚未同步，请刷新所属课程');
    return stored;
  }

  function fileSources(): StoredSource[] {
    return db
      .prepare(
        "SELECT data FROM canvas_sources WHERE id GLOB 'canvas-file:*' ORDER BY course_id, id",
      )
      .all()
      .map((row) => JSON.parse(String(row.data)));
  }

  /** 正文里的课程文件链接未必在已同步的目录树中（隐藏的文件页或文件夹）：按链接现取文件信息。 */
  async function linkedCanvasFile(url: URL): Promise<StoredSource | null> {
    const match =
      url.origin === origin
        ? url.pathname.match(
            /^\/(?:courses\/([1-9]\d*)\/)?files\/([1-9]\d*)(?:\/(?:download|preview))?\/?$/,
          )
        : null;
    if (!match) return null;
    const fileId = Number(match[2]);
    if (!Number.isSafeInteger(fileId)) return null;
    const id = `canvas-file:${fileId}`;
    const source = findSource(id);
    if (source) return !match[1] || Number(match[1]) === source.courseId ? source : null;
    if (!match[1] || !Number.isSafeInteger(Number(match[1]))) return null;
    const metadata = row(await (await request(`files/${fileId}`)).json());
    const linked: StoredSource = {
      id,
      courseId: Number(match[1]),
      title: str(metadata.display_name) || str(metadata.filename) || `文件 ${fileId}`,
      kind: 'file',
      fileId,
      mime: str(metadata['content-type']),
      size: num(metadata.size),
      updatedAt: str(metadata.updated_at) || null,
    };
    // 隐藏文件没有目录项，保留元数据以便离线定位已下载的版本。
    db.prepare('INSERT OR IGNORE INTO canvas_sources VALUES (?, ?, ?)').run(
      id,
      linked.courseId,
      JSON.stringify(linked),
    );
    return linked;
  }
  /** 页面正文供 GUI 与资源读取共用，不经过文件预览。 */
  async function readCanvasPage(id: string) {
    const source = getSource(id);
    if (source.kind === 'file') throw new Error('资料不是页面');
    if (
      source.html === undefined &&
      (source.kind === 'page' || source.kind === 'assignment' || source.kind === 'discussion')
    ) {
      const path =
        source.kind === 'page'
          ? `pages/${encodeURIComponent(source.pageUrl ?? '')}`
          : source.kind === 'assignment'
            ? `assignments/${source.id.split(':').at(-1)}`
            : `discussion_topics/${source.id.split(':').at(-1)}`;
      const detail = row(await (await request(`courses/${source.courseId}/${path}`)).json());
      source.html = str(detail.body ?? detail.description ?? detail.message);
      source.url = str(detail.html_url) || source.url;
      db.prepare('UPDATE canvas_sources SET data=? WHERE id=?').run(
        JSON.stringify(source),
        source.id,
      );
    }
    return {
      title: source.title,
      text: source.html,
      url: source.url,
      dueAt: source.dueAt,
      updatedAt: source.updatedAt,
    };
  }

  async function listTodoCanvasCourses() {
    const courses = await list('courses?enrollment_state=active&per_page=50');
    const archived = new Set(
      getCanvasState()
        .courses.filter((c) => c.archived)
        .map((c) => c.id),
    );
    return courses
      .filter((c) => num(c.id) > 0 && !archived.has(num(c.id)))
      .map((c) => ({
        id: num(c.id),
        name: str(c.name) || str(c.course_code) || `课程 ${num(c.id)}`,
      }));
  }

  // 通知轮询只取公告；顺带缓存为课程资料，课程目录未同步时也能在应用内打开。
  async function listCanvasAnnouncements(courseId: number) {
    const rows = await list(
      `courses/${courseId}/discussion_topics?per_page=50&only_announcements=true`,
    );
    const insert = db.prepare('INSERT OR REPLACE INTO canvas_sources VALUES (?, ?, ?)');
    return rows.map((d) => {
      const source: StoredSource = {
        id: `canvas-discussion:${courseId}:${num(d.id)}`,
        courseId,
        title: str(d.title) || '未命名讨论',
        kind: 'discussion',
        html: str(d.message),
        url: str(d.html_url),
        updatedAt: str(d.last_reply_at) || null,
      };
      insert.run(source.id, courseId, JSON.stringify(source));
      return {
        sourceId: source.id,
        title: source.title,
        postedAt: str(d.posted_at),
        read: d.read_state === 'read',
      };
    });
  }

  // 全局搜索只查本地文件名。instr 按原文匹配，百分号、下划线和感叹号均为普通字符。
  function searchFiles(query: string, limit: number) {
    const rows = db
      .prepare(`SELECT s.id, s.course_id, json_extract(s.data,'$.title') AS title,
        json_extract(c.data,'$.name') AS course_name
      FROM canvas_sources AS s LEFT JOIN canvas_courses AS c ON c.id=s.course_id
      WHERE json_extract(s.data,'$.kind')='file'
        AND instr(lower(json_extract(s.data,'$.title')),lower(?))>0
      ORDER BY s.id LIMIT ?`)
      .all(query, limit);
    return rows.map((item) => ({
      id: String(item.id),
      title: String(item.title),
      subtitle: item.course_name === null ? null : String(item.course_name),
      params: { sourceId: String(item.id), courseId: Number(item.course_id) },
    }));
  }

  return {
    searchFiles,
    getCanvasState,
    storeCanvasCourses,
    syncCanvasCourses,
    syncCanvasCourse,
    syncCanvasCourseTrees,
    archiveCanvasCourse,
    getSource,
    fileSources,
    linkedCanvasFile,
    readCanvasPage,
    listTodoCanvasCourses,
    listCanvasAnnouncements,
  };
}

export type CanvasCourses = ReturnType<typeof coursesStore>;
