import { currentSemester } from '../contract';
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ChevronLeft, ChevronRight, RefreshCw, Download } from 'lucide-react';
import { errorMessage } from './use-timetable';
import { Button } from '@dela-agent/ui/button';
import { useNow } from '@dela-agent/ui/hooks/use-now';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@dela-agent/ui/select';
import { SemesterStartPicker } from './SemesterStartPicker';
import { TimetableConnectCard } from './TimetableConnectCard';
import { connectAndSyncTimetable, timetableClient, useTimetableState } from './use-timetable';
import { WeekCalendar, type CalendarItemDetail } from './WeekCalendar';
import { EventDetailDialog } from './EventDetailDialog';
import {
  activeInWeek,
  formatSyncTime,
  semesterLabel,
  semesterOptions,
  weekForDate,
  weekStartFor,
} from './timetable-format';
import { addDays, formatMonthDay, mondayOf } from '@dela-agent/ui/lib/dates';
import { cn } from '@dela-agent/ui/lib/cn';
import { showToast } from '@dela-agent/ui/toast';
import { Alert } from '@dela-agent/ui/alert';

export function TimetableView() {
  const queryClient = useQueryClient();
  const [requestedSemester, setRequestedSemester] = useState<string>();
  const stateQuery = useTimetableState(requestedSemester);
  const state = stateQuery.data;
  const lessons = state?.lessons ?? [];
  // 选中的教学周只在本学期有效：换学期后回到本周，同步或改开学日期不会把用户拉回本周。
  const [weekChoice, setWeekChoice] = useState<{ semester: string; week: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [detail, setDetail] = useState<CalendarItemDetail | null>(null);

  const now = new Date(useNow(60_000));
  const allWeeks = Math.max(18, ...lessons.flatMap((lesson) => lesson.weekNumbers));
  const currentWeek = weekForDate(state?.semesterStart ?? null, now);
  const selectedWeek =
    weekChoice && weekChoice.semester === state?.semester
      ? weekChoice.week
      : currentWeek && currentWeek > 0 && currentWeek <= allWeeks
        ? currentWeek
        : 1;
  const selectWeek = (week: number) => {
    if (state) setWeekChoice({ semester: state.semester, week });
  };

  const semesterWeekStart = weekStartFor(state?.semesterStart ?? null, selectedWeek);
  const visibleWeekStart = semesterWeekStart ?? mondayOf(now);

  const weeks = Array.from({ length: allWeeks }, (_, index) => index + 1);
  const weekLessons = lessons.filter((lesson) => activeInWeek(lesson, selectedWeek));
  const loadError = stateQuery.error;

  const reload = () => queryClient.invalidateQueries({ queryKey: ['timetable'] });

  const connectAndSync = async () => {
    setBusy(true);
    const connect = async () => {
      const failure = await connectAndSyncTimetable(state?.semester);
      if (failure) {
        showToast({ variant: 'error', title: '登录同步失败', description: failure });
        return;
      }
      await reload();
    };
    await connect().finally(() => setBusy(false));
  };

  const exportCalendar = async () => {
    if (!state) return;
    setBusy(true);
    try {
      const result = await timetableClient.exportCalendar(state.semester);
      if (result.name)
        showToast({
          variant: 'success',
          title: '已导出 ' + result.total + ' 节课',
          description: result.name,
        });
      if (result.warnings.length)
        showToast({
          variant: 'error',
          title: '部分课程缺少上课时间，未导出',
          description: result.warnings.join('、'),
        });
    } catch (error) {
      showToast({ variant: 'error', title: '日历导出失败', description: errorMessage(error) });
    } finally {
      setBusy(false);
    }
  };
  if (!state) {
    return (
      <div className="grid h-full place-items-center text-sm text-ink-3">
        {stateQuery.error ? errorMessage(stateQuery.error) : '正在读取课表…'}
      </div>
    );
  }
  const semester = state.semester;

  const weekEnd = addDays(visibleWeekStart, 6);
  const headerTitle = !state.lastSyncedAt
    ? '课表'
    : semesterWeekStart
      ? `${formatMonthDay(visibleWeekStart)} – ${formatMonthDay(weekEnd)}`
      : `第 ${selectedWeek} 教学周`;

  const step = (direction: -1 | 1) => {
    const next = selectedWeek + direction;
    if (weeks.includes(next)) selectWeek(next);
  };

  const goToday = () => {
    const current = weekForDate(state.semesterStart, new Date());
    selectWeek(current && weeks.includes(current) ? current : (weeks[0] ?? 1));
  };

  return (
    <div className="relative flex h-full min-h-0 flex-col bg-surface">
      <header className="border-b border-line bg-surface/95 px-4 py-2 backdrop-blur max-md:px-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="mr-1 min-w-0">
            <h1 className="truncate text-lg font-semibold tracking-tight">{headerTitle}</h1>
            <p className="text-xs text-ink-3">
              {semesterLabel(semester)}
              {state.source === 'graduate' ? ' · 研究生' : ''}
            </p>
          </div>
          {state.lastSyncedAt ? (
            <>
              <div className="flex items-center rounded-control border border-line bg-surface shadow-hairline">
                <Button
                  aria-label="上一段时间"
                  className="rounded-r-none"
                  onClick={() => step(-1)}
                  size="icon-sm"
                  variant="ghost"
                >
                  <ChevronLeft />
                </Button>
                <Button
                  className="rounded-none border-x"
                  onClick={goToday}
                  size="sm"
                  variant="ghost"
                >
                  本周
                </Button>
                <Button
                  aria-label="下一段时间"
                  className="rounded-l-none"
                  onClick={() => step(1)}
                  size="icon-sm"
                  variant="ghost"
                >
                  <ChevronRight />
                </Button>
              </div>
              <div className="ml-auto flex items-center gap-2">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  title="导出本学期日历 (.ics)"
                  aria-label="导出本学期日历"
                  disabled={busy || !state.lastSyncedAt}
                  onClick={() => void exportCalendar()}
                >
                  <Download />
                </Button>
                <Button
                  aria-label="同步课表"
                  disabled={busy}
                  onClick={() => void connectAndSync()}
                  size="icon-sm"
                  title={formatSyncTime(state.lastSyncedAt)}
                  variant="ghost"
                >
                  <RefreshCw className={cn('size-3.5', busy && 'animate-spin')} />
                </Button>
              </div>
            </>
          ) : null}
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <Select disabled={busy} onValueChange={setRequestedSemester} value={semester}>
            <SelectTrigger aria-label="学期">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {semesterOptions(currentSemester()).map((option) => (
                <SelectItem key={option} value={option}>
                  {semesterLabel(option)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {state.lastSyncedAt ? (
            <>
              <Select
                onValueChange={(value) => selectWeek(Number(value))}
                value={String(selectedWeek)}
              >
                <SelectTrigger aria-label="教学周">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {weeks.map((week) => (
                    <SelectItem key={week} value={String(week)}>
                      第 {week} 周
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <SemesterStartPicker
                onSaved={() => queryClient.invalidateQueries({ queryKey: ['timetable', 'state'] })}
                semester={semester}
                semesterStart={state.semesterStart}
              />
            </>
          ) : null}
        </div>
      </header>

      {loadError ? (
        <Alert className="mx-4 mt-3" role="alert">
          {errorMessage(loadError)}
        </Alert>
      ) : null}

      {state.omitted.length ? (
        <Alert className="mx-4 mt-3" role="status">
          以下课程缺少明确的上课时间，请在教务系统核对。{state.omitted.join('、')}
        </Alert>
      ) : null}
      {!state.lastSyncedAt ? (
        <TimetableConnectCard busy={busy} onConnect={() => void connectAndSync()} />
      ) : (
        <WeekCalendar
          lessons={weekLessons}
          now={now}
          onOpen={setDetail}
          weekStart={semesterWeekStart}
        />
      )}

      {detail ? <EventDetailDialog detail={detail} onClose={() => setDetail(null)} /> : null}
    </div>
  );
}
