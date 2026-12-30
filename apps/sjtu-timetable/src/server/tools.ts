import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { AppContext } from '@dela-agent/sdk';
import { currentSemester, semesterSchema } from '../contract';
import { lessonOccurrences } from './schedule';
import { onlineSchedule, examSchedule } from './teaching';
import { fetchGraduateTimetable } from './graduate';
import type { Timetable } from './api';

const queryScheduleInput = z
  .object({
    semester: semesterSchema.optional(),
    startDate: z.iso.date().optional(),
    endDate: z.iso.date().optional(),
    startAt: z.string().datetime().optional(),
    endAt: z.string().datetime().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const hasDates = value.startDate !== undefined || value.endDate !== undefined;
    const hasTimes = value.startAt !== undefined || value.endAt !== undefined;
    if (hasDates && hasTimes) {
      ctx.addIssue({
        code: 'custom',
        message: 'Use one range: dates or UTC timestamps.',
      });
      return;
    }
    if (!hasDates && !hasTimes) {
      ctx.addIssue({
        code: 'custom',
        message: 'Provide startDate/endDate or startAt/endAt.',
      });
      return;
    }
    if (hasDates) {
      if (value.startDate === undefined || value.endDate === undefined) {
        ctx.addIssue({ code: 'custom', message: 'Provide startDate and endDate together.' });
      } else if (value.endDate < value.startDate) {
        ctx.addIssue({ code: 'custom', message: 'endDate must be on or after startDate.' });
      }
    } else if (value.startAt === undefined || value.endAt === undefined) {
      ctx.addIssue({ code: 'custom', message: 'Provide startAt and endAt together.' });
    }
  });

/** YYYY-MM-DD 按上海时区（UTC+8）转 UTC ISO：start 为当日 00:00，end 为次日 00:00（含结束日全天）。 */
function shanghaiDayToUtc(date: string, edge: 'start' | 'end'): string {
  const [year, month, day] = date.split('-').map(Number);
  const utcMillis = Date.UTC(year!, month! - 1, day!) + (edge === 'end' ? 86400000 : 0);
  return new Date(utcMillis - 8 * 3600000).toISOString();
}

export async function querySchedule(
  api: Timetable,
  input: z.infer<typeof queryScheduleInput>,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const semester = input.semester ?? currentSemester();
  const startAt = input.startDate ? shanghaiDayToUtc(input.startDate, 'start') : input.startAt!;
  const endAt = input.endDate ? shanghaiDayToUtc(input.endDate, 'end') : input.endAt!;
  const duration = Date.parse(endAt) - Date.parse(startAt);
  if (duration <= 0 || duration > 366 * 86400000)
    throw new Error('查询区间须为正数且不超过 366 天');
  const { lessons, omitted, semesterStart, lastSyncedAt } = await api.state(semester, signal);
  signal?.throwIfAborted();
  const { items, warnings } = lessonOccurrences(lessons, semesterStart, startAt, endAt);
  if (omitted.length) warnings.push('Courses without a confirmed time: ' + omitted.join(', '));
  if (!lastSyncedAt) warnings.push('This term is not synced. Sync it on the Timetable page.');
  return {
    semester,
    timezone: 'Asia/Shanghai',
    items: items.sort((a, b) => a.startAt.localeCompare(b.startAt)),
    freshness: { kind: 'cached', syncedAt: lastSyncedAt },
    coverage: { scope: 'cached_lessons:' + semester, complete: !warnings.length, warnings },
  };
}

function response(data: Record<string, unknown>) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data) }],
    structuredContent: data,
  };
}
export function tools(context: AppContext, api: Timetable) {
  const server = new McpServer({ name: 'sjtu.timetable', version: context.app.version });
  const annotations = { readOnlyHint: true };
  server.registerTool(
    'query_schedule',
    {
      description:
        '按上海日期查询已同步的个人课表。Read cached SJTU classes by inclusive dates or a half-open UTC time range. Check coverage for missing data.',
      inputSchema: queryScheduleInput,
      annotations,
    },
    async (input, extra) => {
      extra.signal.throwIfAborted();
      return response(await querySchedule(api, input, extra.signal));
    },
  );
  server.registerTool(
    'online_schedule',
    {
      description:
        '查询交大本学期或历史学期课表、周课表及实践课。Read live undergraduate or graduate schedules. The default level is undergraduate. Weekdays start at Monday=1.',
      inputSchema: z.strictObject({
        semester: semesterSchema.optional(),
        week: z.int().min(1).max(30).optional(),
        level: z.enum(['undergraduate', 'graduate']).default('undergraduate'),
      }),
      annotations,
    },
    async ({ semester = currentSemester(), week, level }, extra) => {
      extra.signal.throwIfAborted();
      if (level === 'undergraduate')
        return response(await onlineSchedule(context, semester, week, extra.signal));
      const data = await fetchGraduateTimetable(context, semester, false, extra.signal);
      extra.signal.throwIfAborted();
      return response({
        semester,
        week,
        level,
        semesterStart: data.semesterStart,
        freshness: { kind: 'realtime' },
        items: week ? data.lessons.filter((row) => row.weekNumbers.includes(week)) : data.lessons,
      });
    },
  );
  server.registerTool(
    'exam_schedule',
    {
      description:
        '查询交大已发布的个人考试安排、考场与时间。Read personal exams in the current or a historical term.',
      inputSchema: z.strictObject({
        semester: semesterSchema.optional(),
        page: z.int().positive().default(1),
      }),
      annotations,
    },
    async ({ semester = currentSemester(), page }, extra) => {
      extra.signal.throwIfAborted();
      const result = await examSchedule(context, semester, page, extra.signal);
      extra.signal.throwIfAborted();
      return response(result);
    },
  );
  server.registerTool(
    'export_schedule',
    {
      description:
        '导出已同步的课表为 iCalendar 日历文件。Save cached classes as .ics at a user-selected location.',
      inputSchema: z.strictObject({ semester: semesterSchema.optional() }),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ semester = currentSemester() }, extra) => {
      extra.signal.throwIfAborted();
      return response(await api.exportCalendar(semester, extra.signal));
    },
  );
  return server;
}
