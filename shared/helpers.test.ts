// @vitest-environment jsdom
import type { ToastTone } from '@kynthos/ui/Toast';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { enqueueToast } from './feedback';
import { formatBytes } from './format-bytes';
import { applyTheme } from './theme';

describe('formatBytes', () => {
  it('returns null for non-positive or non-finite values', () => {
    expect(formatBytes(Number.NaN)).toBeNull();
    expect(formatBytes(Number.POSITIVE_INFINITY)).toBeNull();
    expect(formatBytes(-5)).toBeNull();
    expect(formatBytes(0)).toBeNull();
  });

  it('formats byte sizes with rounded units', () => {
    expect(formatBytes(1)).toBe('1 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1024)).toBe('1 KB');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(100 * 1024)).toBe('100 KB');
    expect(formatBytes(1024 ** 4)).toBe('1 TB');
  });
});

describe('enqueueToast', () => {
  it('drops the oldest non-danger toast before evicting danger toasts', () => {
    const items = [
      { id: 1, tone: 'danger' as const },
      { id: 2, tone: 'neutral' as const },
      { id: 3, tone: 'success' as const },
      { id: 4, tone: 'neutral' as const },
    ];
    expect(enqueueToast(items, { id: 5, tone: 'neutral' })).toEqual([
      { id: 1, tone: 'danger' },
      { id: 3, tone: 'success' },
      { id: 4, tone: 'neutral' },
      { id: 5, tone: 'neutral' },
    ]);
  });

  it('still caps the queue at limit when every item is danger', () => {
    const items = [1, 2, 3, 4].map((id) => ({ id, tone: 'danger' as const }));
    expect(enqueueToast(items, { id: 5, tone: 'danger' }).map((item) => item.id)).toEqual([
      2, 3, 4, 5,
    ]);
  });

  it('does not evict danger toasts when a neutral toast arrives on a full danger queue', () => {
    const items: { id: number; tone: ToastTone }[] = [1, 2, 3, 4].map((id) => ({
      id,
      tone: 'danger',
    }));
    expect(enqueueToast(items, { id: 5, tone: 'neutral' })).toEqual(items);
  });

  it('returns an empty queue when limit is zero or negative', () => {
    const item: { id: number; tone: ToastTone } = { id: 1, tone: 'neutral' };
    expect(enqueueToast([], item, 0)).toEqual([]);
    expect(enqueueToast([item], { id: 2, tone: 'danger' }, -2)).toEqual([]);
  });
});

describe('applyTheme', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    delete document.documentElement.dataset.kynthosBrand;
    delete document.documentElement.dataset.kynthosTheme;
  });

  it('syncs system color scheme, deduplicates listeners on re-call, and disposes cleanly', () => {
    const listeners = new Set<() => void>();
    const media = {
      matches: true,
      addEventListener: vi.fn((_event: string, listener: () => void) => {
        listeners.add(listener);
      }),
      removeEventListener: vi.fn((_event: string, listener: () => void) => {
        listeners.delete(listener);
      }),
    };
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => media),
    );

    const disposeFirst = applyTheme();
    expect(document.documentElement.dataset.kynthosBrand).toBe('dela');
    expect(document.documentElement.dataset.kynthosTheme).toBe('dark');
    expect(listeners.size).toBe(1);

    const disposeSecond = applyTheme();
    expect(listeners.size).toBe(1);

    media.matches = false;
    for (const listener of listeners) listener();
    expect(document.documentElement.dataset.kynthosTheme).toBe('light');

    disposeFirst();
    expect(listeners.size).toBe(1);
    disposeSecond();
    expect(listeners.size).toBe(0);
  });
});
