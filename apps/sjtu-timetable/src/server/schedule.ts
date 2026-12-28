import { saveFile } from '../../../../shared/save-file';
import ical from 'ical-generator';
import type { AppContext } from '@dela-agent/sdk';
import type { Snapshot } from '../contract';
import { classPeriods, type TimetableLesson } from '../contract';

export function lessonOccurrences(
  lessons: readonly TimetableLesson[],
  semesterStart: string | null,
  startAt: string,
  endAt: string,
) {
  const warnings: string[] = [];
  const items: {
    source: 'course';
    lessonId: number;
    title: string;
    startAt: string;
    endAt: string;
    location: string | null;
  }[] = [];
  if (!semesterStart)
    return {
      items,
      warnings: ['Missing term start date.'],
    };
  const date = new Date(`${semesterStart}T00:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== semesterStart)
    return { items, warnings: ['Invalid term start date.'] };
  const day = 86400000;
  const monday = date.getTime() - ((date.getUTCDay() + 6) % 7) * day - 8 * 3600000;
  const rangeStart = Date.parse(startAt),
    rangeEnd = Date.parse(endAt);
  for (const lesson of lessons) {
    const start = classPeriods[lesson.startPeriod - 1]?.[0];
    const end = classPeriods[lesson.endPeriod - 1]?.[1];
    if (
      !lesson.weekNumbers.length ||
      start === undefined ||
      end === undefined ||
      end <= start ||
      lesson.weekday < 1 ||
      lesson.weekday > 7
    ) {
      warnings.push(`${lesson.courseName}: Omitted due to invalid weeks or periods.`);
      continue;
    }
    for (const week of lesson.weekNumbers) {
      const base = monday + ((week - 1) * 7 + lesson.weekday - 1) * day;
      const begin = base + start * 60000,
        finish = base + end * 60000;
      if (finish > rangeStart && begin < rangeEnd)
        items.push({
          source: 'course',
          lessonId: lesson.id,
          title: lesson.courseName,
          startAt: new Date(begin).toISOString(),
          endAt: new Date(finish).toISOString(),
          location: lesson.classroom,
        });
    }
  }
  return { items, warnings };
}

export async function exportCalendar(
  context: AppContext,
  snapshot: Snapshot,
  requestSignal?: AbortSignal,
) {
  const signal = requestSignal ? AbortSignal.any([context.signal, requestSignal]) : context.signal;
  signal.throwIfAborted();
  const { lessons, semesterStart, semester } = snapshot;
  if (!semesterStart) throw new Error('请先在课表中设置该学期的开学日期');
  const { items, warnings } = lessonOccurrences(
    lessons,
    semesterStart,
    '1900-01-01T00:00:00Z',
    '2200-01-01T00:00:00Z',
  );
  if (!items.length) throw new Error('没有能确定上课日期和节次的课程');
  const calendar = ical({ name: '交大课表 ' + semester });
  const details = new Map(lessons.map((lesson) => [lesson.id, lesson]));
  for (const item of items) {
    const lesson = details.get(item.lessonId)!;
    calendar.createEvent({
      id: semester + '-' + lesson.id + '-' + Date.parse(item.startAt) + '@sjtu.timetable',
      start: new Date(item.startAt),
      end: new Date(item.endAt),
      summary: item.title,
      location: [lesson.campus, lesson.classroom].filter(Boolean).join(' '),
      description: [
        lesson.courseCode,
        lesson.className,
        lesson.teacher,
        lesson.periodsText,
        lesson.note,
      ]
        .filter(Boolean)
        .join(' · '),
    });
  }
  const file = await saveFile(context, '课表-' + semester + '.ics', calendar.toString(), signal);
  return {
    name: file?.name ?? null,
    total: file ? items.length : 0,
    warnings: file ? [...snapshot.omitted, ...warnings] : [],
  };
}
