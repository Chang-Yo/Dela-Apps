// 水源 User API Key 每 60 秒限 20 次（实测）。前台请求只记账不排队；
// 后台请求只在窗口内不足 BACKGROUND_LIMIT 次时发出，给前台留出余量；任何 429 暂停后台。
const WINDOW_MS = 60_000;
const BACKGROUND_LIMIT = 10;
const DEFAULT_PAUSE_MS = 60_000;
const MAX_PAUSE_MS = 10 * 60_000;

export interface ShuiyuanBudget {
  recordRequest(): void;
  waitForBackgroundSlot(signal?: AbortSignal): Promise<void>;
  noteResponse(response: Response): void;
  reset(): void;
}

function parseRetryAfterMs(header: string | null, now: number): number {
  if (!header) return DEFAULT_PAUSE_MS;
  const trimmed = header.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(MAX_PAUSE_MS, Math.ceil(seconds * 1000));
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isFinite(timestamp) && timestamp > now) {
    return Math.min(MAX_PAUSE_MS, timestamp - now);
  }
  return DEFAULT_PAUSE_MS;
}

export function createShuiyuanBudget(): ShuiyuanBudget {
  let sentAt: number[] = [];
  let pausedUntil = 0;

  function prune(now: number): void {
    sentAt = sentAt.filter((at) => now - at < WINDOW_MS);
  }

  return {
    recordRequest(): void {
      const now = Date.now();
      prune(now);
      sentAt.push(now);
    },

    async waitForBackgroundSlot(signal?: AbortSignal): Promise<void> {
      for (;;) {
        signal?.throwIfAborted();
        const now = Date.now();
        prune(now);
        const wait = Math.max(
          pausedUntil - now,
          sentAt.length < BACKGROUND_LIMIT ? 0 : sentAt[0]! + WINDOW_MS - now,
        );
        if (wait <= 0) {
          sentAt.push(now);
          return;
        }
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            signal?.removeEventListener('abort', abort);
            resolve();
          }, wait);
          const abort = () => {
            clearTimeout(timer);
            reject(signal?.reason);
          };
          signal?.addEventListener('abort', abort, { once: true });
        });
      }
    },

    noteResponse(response: Response): void {
      if (response.status !== 429) return;
      const now = Date.now();
      const pauseMs = parseRetryAfterMs(response.headers.get('retry-after'), now);
      pausedUntil = Math.max(pausedUntil, now + pauseMs);
    },

    reset(): void {
      sentAt = [];
      pausedUntil = 0;
    },
  };
}

const defaultBudget = createShuiyuanBudget();

export function recordShuiyuanRequest(): void {
  defaultBudget.recordRequest();
}

export function waitForShuiyuanBackgroundSlot(signal?: AbortSignal): Promise<void> {
  return defaultBudget.waitForBackgroundSlot(signal);
}

export function noteShuiyuanResponse(response: Response): void {
  defaultBudget.noteResponse(response);
}

export function resetShuiyuanBudget(): void {
  defaultBudget.reset();
}
