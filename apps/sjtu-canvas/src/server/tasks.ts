import type { DatabaseSync } from 'node:sqlite';

import type { CanvasClient, Row } from './api';

type Course = { id: string; label: string };
type Assignment = {
  externalId: string;
  title: string;
  time: { kind: 'due'; at: string } | null;
  status: 'done' | 'unknown' | 'open';
  statusLabel: string;
  completedAt: string | null;
  url?: string;
  bodyHtml?: string;
  createdAt: string;
};
const progress = (status: Assignment['status'], statusLabel: string) => ({ status, statusLabel });

/** 仅按 Canvas 明确返回的提交事实判定；成绩（包括零分）本身不代表完成。 */
export function canvasTodoStatus(assignment: Record<string, unknown>) {
  const sub = assignment.submission as Record<string, unknown> | null | undefined;
  if (!sub || typeof sub !== 'object') return progress('unknown', '待同步确认');
  if (sub.excused === true) return progress('done', '已豁免');
  if (sub.redo_request === true) return progress('open', '需重新提交');
  if (
    sub.submitted_at ||
    sub.workflow_state === 'submitted' ||
    sub.workflow_state === 'pending_review'
  ) {
    return progress('done', sub.workflow_state === 'graded' ? '已批改' : '已提交');
  }
  const types = assignment.submission_types;
  if (
    Array.isArray(types) &&
    types.every((type) => type === 'on_paper' || type === 'none') &&
    types.length
  ) {
    return sub.workflow_state === 'graded' && sub.missing !== true
      ? progress('done', '已批改')
      : progress('unknown', '线下 / 无需在线提交');
  }
  if (
    sub.workflow_state === 'unsubmitted' ||
    sub.missing === true ||
    sub.workflow_state === 'graded'
  )
    return progress('open', '未完成');
  return progress('unknown', '待同步确认');
}

export function taskCache(db: DatabaseSync, client: CanvasClient) {
  db.exec(`CREATE TABLE IF NOT EXISTS canvas_assignments (
    course_id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    synced_at TEXT NOT NULL,
    tasks TEXT NOT NULL
  )`);

  function remember(group: Course, assignments: Row[]): Assignment[] {
    const now = new Date().toISOString();
    const tasks = assignments.flatMap((a): Assignment[] => {
      if (typeof a.id !== 'number' || a.published === false) return [];
      const sub = a.submission as Record<string, unknown> | undefined;
      return [
        {
          externalId: `${group.id}:${a.id}`,
          title: typeof a.name === 'string' && a.name.trim() ? a.name : '未命名作业',
          time: typeof a.due_at === 'string' ? { kind: 'due', at: a.due_at } : null,
          ...canvasTodoStatus(a),
          completedAt: typeof sub?.submitted_at === 'string' ? sub.submitted_at : null,
          url:
            typeof a.html_url === 'string' && URL.parse(a.html_url)?.protocol === 'https:'
              ? a.html_url
              : undefined,
          bodyHtml: typeof a.description === 'string' ? a.description : undefined,
          createdAt: typeof a.created_at === 'string' ? a.created_at : now,
        },
      ];
    });
    db.prepare('INSERT OR REPLACE INTO canvas_assignments VALUES (?, ?, ?, ?)').run(
      group.id,
      group.label,
      now,
      JSON.stringify(tasks),
    );
    return tasks;
  }

  async function list(group: Course) {
    const rows = await client.list(
      `courses/${Number(group.id)}/assignments?include[]=submission&per_page=50`,
    );
    return remember(group, rows);
  }

  function cached() {
    return db
      .prepare('SELECT * FROM canvas_assignments')
      .all()
      .flatMap((row) => {
        const tasks: Assignment[] = JSON.parse(String(row.tasks));
        return tasks.map(({ bodyHtml: _body, ...task }) => ({
          ...task,
          courseId: Number(row.course_id),
          course: String(row.label),
          syncedAt: String(row.synced_at),
        }));
      });
  }

  return { remember, list, cached };
}

export type CanvasTasks = ReturnType<typeof taskCache>;
