import { useState } from 'react';
import { CalendarRange } from 'lucide-react';
import { Button } from '@kynthos/ui/Button';
import { Calendar } from '@kynthos/ui/Calendar';
import { Popover, PopoverContent, PopoverTrigger } from '@kynthos/ui/Popover';
import { parseDate, weekStartFor } from './timetable-format';
import { dateKey, formatMonthDay, dayMilliseconds } from './calendar';
import { errorMessage } from './use-timetable';
import { timetableClient } from './use-timetable';
import { ErrorText } from '@kynthos/ui/ErrorText';

/** 选中的日期先只改按钮上的文字，保存后课表才按新日期重排。 */
export function SemesterStartPicker({
  semester,
  semesterStart,
  onSaved,
}: {
  semester: string;
  semesterStart: string | null;
  onSaved: () => Promise<unknown>;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const value = draft ?? semesterStart;
  const firstWeek = value ? weekStartFor(value, 1) : null;

  const close = () => {
    setDraft(null);
    setError(null);
    setOpen(false);
  };

  const save = async (next: string) => {
    setSaving(true);
    setError(null);
    try {
      await timetableClient.setSemesterStart({ semester, value: next });
      await onSaved();
      close();
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Popover onOpenChange={(next) => (next ? setOpen(true) : close())} open={open}>
      <PopoverTrigger asChild>
        <Button variant="secondary" size="sm">
          <CalendarRange className="size-3.5 text-ink-3" />
          {value ? `开学 ${formatMonthDay(parseDate(value))}` : '设置开学日期'}
        </Button>
      </PopoverTrigger>
      <PopoverContent label="选择开学日期" align="start" className="w-auto" padding={2}>
        <Calendar
          onValueChange={(date) => setDraft(dateKey(date))}
          value={value ? parseDate(value) : null}
        />
        <p className="px-1 pt-2 text-xs text-ink-3">
          {firstWeek
            ? `第 1 教学周：${formatMonthDay(firstWeek)} – ${formatMonthDay(new Date(firstWeek.getTime() + 6 * dayMilliseconds))}`
            : '选择开学第一天'}
        </p>
        {error ? <ErrorText className="px-1 pt-1">{error}</ErrorText> : null}
        <div className="flex justify-end gap-2 pt-2">
          <Button onClick={close} size="sm" variant="ghost">
            取消
          </Button>
          <Button disabled={!draft || saving} onClick={() => draft && void save(draft)} size="sm">
            {saving ? '保存中…' : '保存'}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
