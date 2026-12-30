import { Toast, ToastProvider, ToastViewport, type ToastProps } from '@kynthos/ui/Toast';
import { create } from 'zustand';

type Feedback = Pick<ToastProps, 'title' | 'description' | 'tone'>;
const useFeedback = create<(Feedback & { id: number })[]>(() => []);
let nextId = 0;

export function enqueueToast<T extends { tone?: ToastProps['tone'] }>(
  items: readonly T[],
  item: T,
  limit = 4,
): T[] {
  const cap = Number.isFinite(limit) ? Math.floor(limit) : 4;
  if (cap <= 0) return [];
  const next = [...items];
  while (next.length > cap) {
    const nonDangerIndex = next.findIndex((entry) => entry.tone !== 'danger');
    next.splice(nonDangerIndex >= 0 ? nonDangerIndex : 0, 1);
  }
  if (next.length === cap) {
    const nonDangerIndex = next.findIndex((entry) => entry.tone !== 'danger');
    if (nonDangerIndex >= 0) {
      next.splice(nonDangerIndex, 1);
    } else if (item.tone !== 'danger') {
      // 全为 danger 时不让普通提示挤掉已有错误提示。
      return next;
    } else {
      next.shift();
    }
  }
  next.push(item);
  return next;
}

export function showToast(message: Feedback) {
  const item = { ...message, id: ++nextId };
  useFeedback.setState((items) => enqueueToast(items, item), true);
}

export function Toaster() {
  const messages = useFeedback();
  return (
    <ToastProvider label="提示">
      {messages.map(({ id, ...message }) => (
        <Toast
          key={id}
          {...message}
          closeLabel="关闭提示"
          duration={message.tone === 'danger' ? 8000 : 4000}
          onOpenChange={(open) => {
            if (!open)
              useFeedback.setState((items) => items.filter((item) => item.id !== id), true);
          }}
        />
      ))}
      <ToastViewport label="提示（{hotkey}）" />
    </ToastProvider>
  );
}
