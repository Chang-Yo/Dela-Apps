import type { DatabaseSync } from 'node:sqlite';
import type { AppNotice } from '@dela-agent/sdk';
import type { CanvasCourses } from './courses';

export function noticeCache(db: DatabaseSync, courses: CanvasCourses) {
  db.exec(`CREATE TABLE IF NOT EXISTS canvas_announcements (
    id TEXT PRIMARY KEY,
    data TEXT NOT NULL,
    created_at TEXT NOT NULL,
    read_at TEXT
  )`);
  let nextCheckAt = 0;
  function read(id: string | null) {
    // 本地标记已读从不回写 Canvas，网页端的已读状态也不会覆盖本地记录。
    db.prepare(
      'UPDATE canvas_announcements SET read_at=? WHERE read_at IS NULL AND (? IS NULL OR id=?)',
    ).run(new Date().toISOString(), id, id);
  }

  function list(): AppNotice[] {
    const items = db
      .prepare('SELECT data, read_at FROM canvas_announcements ORDER BY created_at DESC LIMIT 200')
      .all();
    return items.map((item) => ({ ...JSON.parse(String(item.data)), readAt: item.read_at }));
  }

  async function pull(force: boolean) {
    if (!force && Date.now() < nextCheckAt) return list();
    const active = await courses.listTodoCanvasCourses();
    const syncedAt = new Date().toISOString();
    const upsert = db.prepare(`INSERT INTO canvas_announcements VALUES (?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET data=excluded.data,
        created_at=excluded.created_at, read_at=COALESCE(canvas_announcements.read_at,excluded.read_at)`);
    const errors: string[] = [];
    for (const course of active) {
      try {
        const rows = await courses.listCanvasAnnouncements(course.id);
        for (const item of rows) {
          const data: AppNotice = {
            id: item.sourceId,
            title: item.title || '课程公告',
            body: course.name,
            createdAt: Number.isNaN(Date.parse(item.postedAt))
              ? syncedAt
              : new Date(item.postedAt).toISOString(),
            group: String(course.id),
            params: { courseId: course.id, sourceId: item.sourceId },
          };
          upsert.run(data.id, JSON.stringify(data), data.createdAt, item.read ? syncedAt : null);
        }
      } catch (error) {
        errors.push(`${course.name}：${error instanceof Error ? error.message : '公告同步失败'}`);
      }
    }
    if (errors.length && errors.length === active.length) throw new Error(errors.join('\n'));
    nextCheckAt = Date.now() + (errors.length ? 1 : 20) * 60_000;
    return list();
  }

  return { pull, read };
}
