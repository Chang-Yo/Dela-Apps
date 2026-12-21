import { createStore } from 'zustand';

// 在应用内切换文件夹前先保存当前草稿。
const composeGate = createStore<{
  confirmClose: (() => Promise<boolean>) | null;
  pending: boolean;
  allowed: boolean;
}>(() => ({ confirmClose: null, pending: false, allowed: false }));

export function registerComposeClose(handler: () => Promise<boolean>) {
  composeGate.setState({ confirmClose: handler });
  return () => {
    if (composeGate.getState().confirmClose === handler)
      composeGate.setState({ confirmClose: null });
  };
}

export function leaveComposer(continueAction: () => void): boolean {
  const { allowed, confirmClose, pending } = composeGate.getState();
  if (allowed || !confirmClose) return true;
  if (pending) return false;
  composeGate.setState({ pending: true });
  void confirmClose()
    .then((proceed) => {
      if (!proceed) return;
      composeGate.setState({ allowed: true });
      try {
        continueAction();
      } finally {
        composeGate.setState({ allowed: false });
      }
    })
    .finally(() => {
      composeGate.setState({ pending: false });
    });
  return false;
}
