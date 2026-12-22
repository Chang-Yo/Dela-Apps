export const weekDays = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
export const dayMilliseconds = 86_400_000;

export function startOfDay(date: Date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

export function addDays(date: Date, amount: number) {
  const next = new Date(date);
  next.setDate(next.getDate() + amount);
  return next;
}

export function mondayOf(date: Date) {
  return addDays(startOfDay(date), 1 - (date.getDay() || 7));
}

export function dateKey(date: Date) {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

export function formatMonthDay(date: Date) {
  return `${date.getMonth() + 1}月${date.getDate()}日`;
}

export function weekdayName(date: Date) {
  return weekDays[(date.getDay() + 6) % 7];
}

const colors = [
  'var(--kynthos-danger-ink)',
  'color-mix(in oklch, var(--kynthos-warning-ink), var(--kynthos-danger-ink))',
  'var(--kynthos-warning-ink)',
  'var(--kynthos-success-ink)',
  'color-mix(in oklch, var(--kynthos-success-ink), var(--kynthos-accent-ink))',
  'var(--kynthos-accent-ink)',
  'color-mix(in oklch, var(--kynthos-accent-ink), var(--kynthos-danger-ink))',
  'var(--kynthos-ink-2)',
];

export function lessonColor(key: string) {
  let hash = 0;
  for (const ch of key) hash = (hash * 31 + ch.charCodeAt(0)) | 0;
  const tone = colors[Math.abs(hash) % colors.length];
  return {
    color: `color-mix(in oklch, ${tone} 70%, var(--kynthos-ink))`,
    backgroundColor: `color-mix(in oklch, ${tone} 13%, var(--kynthos-surface))`,
  };
}
