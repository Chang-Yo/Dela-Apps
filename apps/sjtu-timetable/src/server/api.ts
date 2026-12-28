import { z } from 'zod';
import type { AppContext } from '@dela-agent/sdk';
import { classPeriods, type Snapshot, type TimetableResult } from '../contract';
import { requestSchedule } from './teaching';
import { fetchGraduateTimetable } from './graduate';
import { exportCalendar } from './schedule';

const rawLessonSchema = z
  .object({
    cdmc: z.string().optional(),
    jc: z.string().optional(),
    jcs: z.string().optional(),
    jxb_id: z.string().optional(),
    jxbmc: z.string().optional(),
    kch: z.string().optional(),
    kch_id: z.string().optional(),
    kcmc: z.string().optional(),
    xf: z.string().optional(),
    xkbz: z.string().optional(),
    xm: z.string().optional(),
    xqj: z.string().optional(),
    xqmc: z.string().optional(),
    zcd: z.string().optional(),
  })
  .passthrough();

const responseSchema = z
  .object({
    kbList: z.array(rawLessonSchema),
    rqazcList: z.array(z.unknown()).optional(),
  })
  .passthrough();

export function parseSemesterStart(values: readonly unknown[] | undefined): string | null {
  const dates = (values ?? [])
    .flatMap((value) => {
      const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? '');
      return text.match(/20\d{2}[-/.]\d{1,2}[-/.]\d{1,2}/g) ?? [];
    })
    .map((value) => {
      const [year, month, day] = value.split(/[-/.]/).map(Number);
      if (!year || !month || !day) return null;
      const date = new Date(year, month - 1, day);
      if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day)
        return null;
      return `${year.toString().padStart(4, '0')}-${month.toString().padStart(2, '0')}-${day
        .toString()
        .padStart(2, '0')}`;
    })
    .filter((value): value is string => value !== null)
    .sort();
  return dates[0] ?? null;
}

function parsePeriods(value: string | undefined): { start: number; end: number; text: string } {
  const numbers = (value ?? '').match(/\d+/g)?.map(Number) ?? [];
  const start = numbers[0] ?? 0;
  const end = numbers.at(-1) ?? start;
  return {
    start,
    end,
    text: value?.trim() || `${start}-${end}节`,
  };
}

export function parseWeekNumbers(value: string | undefined): number[] {
  if (!value) return [];
  const result = new Set<number>();
  for (const part of value.split(/[,，、]/)) {
    const odd = part.includes('单');
    const even = part.includes('双');
    const numbers = part.match(/\d+/g)?.map(Number) ?? [];
    if (numbers.length === 0) continue;
    const start = numbers[0]!;
    if (start < 1) continue;
    const end = numbers[1] ?? start;
    for (let week = start; week <= end && week <= 30; week += 1) {
      if ((odd && week % 2 === 0) || (even && week % 2 === 1)) continue;
      result.add(week);
    }
  }
  return [...result].sort((a, b) => a - b);
}

// 研究生在教学信息服务网能登录但课表为空，此时改读研究生教学信息平台。
async function fetchTimetableData(context: AppContext, semester: string) {
  const parsed = responseSchema.safeParse(await requestSchedule(context, semester, true));
  if (!parsed.success) throw new Error('课表返回了无法识别的数据');
  const data = parsed.data;
  if (data.kbList.length === 0) {
    const graduate = await fetchGraduateTimetable(context, semester, true);
    if (graduate.lessons.length === 0)
      throw new Error('本科和研究生课表均为空，请确认学期；原有课表不会被清除');
    return { ...graduate, source: 'graduate' as const };
  }
  const lessons = data.kbList.flatMap((raw, index) => {
    const courseName = raw.kcmc?.trim();
    const weekday = Number(raw.xqj);
    if (!courseName) return [];
    const periods = parsePeriods(raw.jcs?.trim() || raw.jc);
    const weeksText = raw.zcd?.trim() || '周次未提供';
    const credits = raw.xf ? Number(raw.xf) : null;
    return [
      {
        semester,
        id: index + 1,
        courseCode: raw.kch?.trim() || '',
        courseName,
        className: raw.jxbmc?.trim() || null,
        teacher: raw.xm?.trim() || null,
        campus: raw.xqmc?.trim() || null,
        classroom: raw.cdmc?.trim() || null,
        weekday,
        startPeriod: periods.start,
        endPeriod: periods.end,
        periodsText: raw.jc?.trim() || periods.text,
        weeksText,
        weekNumbers: parseWeekNumbers(raw.zcd),
        credits: Number.isFinite(credits) ? credits : null,
        note: raw.xkbz?.trim() || null,
      },
    ];
  });
  if (lessons.length === 0) throw new Error('课表没有有效课程，原有课表不会被清除');
  return {
    lessons,
    semesterStart: parseSemesterStart(data.rqazcList),
    source: 'undergraduate' as const,
  };
}

type Stored = { account: string; snapshot: Snapshot; manualStart?: string };

// 每个学期只保留一份完整结果。验证校园会话后才能读取，失败和空响应均不替换原课表。
export function timetable(context: AppContext) {
  const connection = 'sjtu.campus/teaching.read';
  const account = async (requestSignal?: AbortSignal) => {
    const signal = requestSignal
      ? AbortSignal.any([context.signal, requestSignal])
      : context.signal;
    signal.throwIfAborted();
    if (!(await context.permissions.query('connections:' + connection))) return null;
    signal.throwIfAborted();
    try {
      const value = await context.connections.call<string | null>(connection, 'account');
      signal.throwIfAborted();
      return value;
    } catch (error) {
      if (signal.aborted) throw signal.reason ?? error;
      // 校园登录应用未启用时仍能打开课表的连接页。此时绝不返回之前缓存的课程。
      return null;
    }
  };
  async function stored(semester: string, key: string | null, requestSignal?: AbortSignal) {
    requestSignal?.throwIfAborted();
    if (!key) return null;
    const row = await context.storage.get<Stored>('term.' + semester);
    requestSignal?.throwIfAborted();
    return row?.account === key && row.snapshot?.semester === semester ? row : null;
  }
  async function state(semester: string, requestSignal?: AbortSignal): Promise<Snapshot> {
    requestSignal?.throwIfAborted();
    const row = await stored(semester, await account(requestSignal), requestSignal);
    requestSignal?.throwIfAborted();
    return (
      row?.snapshot ?? {
        semester,
        lessons: [],
        omitted: [],
        lastSyncedAt: null,
        semesterStart: null,
        source: null,
      }
    );
  }
  async function sync(semester: string): Promise<TimetableResult> {
    try {
      const before = await account();
      const data = await fetchTimetableData(context, semester);
      const key = await account();
      if (!key || (before && before !== key)) throw new Error('校园登录状态已变化，请重新同步');
      const previous = await stored(semester, key);
      const manualStart = previous?.manualStart;
      // 教务网有时只给出课程名，不提供排课时间。保留名称并提示，不能误排到每周第一节。
      const omitted = new Set<string>();
      const lessons = data.lessons.filter((lesson) => {
        if (
          Number.isInteger(lesson.weekday) &&
          lesson.weekday >= 1 &&
          lesson.weekday <= 7 &&
          lesson.startPeriod > 0 &&
          lesson.endPeriod >= lesson.startPeriod &&
          lesson.endPeriod <= classPeriods.length &&
          lesson.weekNumbers.length > 0
        )
          return true;
        omitted.add(lesson.courseName);
        return false;
      });
      if (!lessons.length) throw new Error('课表没有有效上课时间，原有课表不会被清除');
      const snapshot: Snapshot = {
        semester,
        lastSyncedAt: new Date().toISOString(),
        source: data.source,
        omitted: [...omitted],
        lessons: lessons.sort(
          (a, b) =>
            a.weekday - b.weekday ||
            a.startPeriod - b.startPeriod ||
            a.courseName.localeCompare(b.courseName),
        ),
        semesterStart:
          manualStart ?? data.semesterStart ?? previous?.snapshot.semesterStart ?? null,
      };
      await context.storage.set('term.' + semester, {
        account: key,
        snapshot,
        manualStart,
      } satisfies Stored);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
  async function setSemesterStart(semester: string, value: string) {
    const row = await stored(semester, await account());
    if (!row) throw new Error('请先同步该学期的课表');
    await context.storage.set('term.' + semester, {
      ...row,
      manualStart: value,
      snapshot: { ...row.snapshot, semesterStart: value },
    } satisfies Stored);
  }
  return {
    state,
    sync,
    account,
    setSemesterStart,
    exportCalendar: async (semester: string, signal?: AbortSignal) =>
      exportCalendar(context, await state(semester, signal), signal),
  };
}
export type Timetable = ReturnType<typeof timetable>;
