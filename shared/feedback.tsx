import { Toast, ToastProvider, ToastViewport, type ToastProps } from '@kynthos/ui/Toast';
import { create } from 'zustand';

type Feedback = Pick<ToastProps, 'title' | 'description' | 'tone'>;
const useFeedback = create<(Feedback & { id: number })[]>(() => []);
let nextId = 0;

export function showToast(message: Feedback) {
  const item = { ...message, id: ++nextId };
  useFeedback.setState((items) => [...items.slice(-3), item], true);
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
