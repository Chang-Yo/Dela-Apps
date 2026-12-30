import { afterEach, beforeEach, expect, it, vi } from 'vitest';

let budget: typeof import('../budget');

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  budget = await import('../budget');
});

afterEach(() => vi.useRealTimers());

async function settles(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let done = false;
  void promise.then(() => (done = true));
  await vi.advanceTimersByTimeAsync(ms);
  return done;
}

it('leaves half of the per-minute key budget to foreground requests', async () => {
  for (let i = 0; i < 10; i++) await budget.waitForShuiyuanBackgroundSlot();
  const eleventh = budget.waitForShuiyuanBackgroundSlot();
  expect(await settles(eleventh, 59_000)).toBe(false);
  expect(await settles(eleventh, 1_000)).toBe(true);
});

it('pauses background requests for the Retry-After of any 429', async () => {
  budget.noteShuiyuanResponse(
    new Response(null, { status: 429, headers: { 'retry-after': '30' } }),
  );
  const next = budget.waitForShuiyuanBackgroundSlot();
  expect(await settles(next, 29_000)).toBe(false);
  expect(await settles(next, 1_000)).toBe(true);
});

it('isolates budget instances, resets cleanly, and clamps excessive Retry-After', async () => {
  const first = budget.createShuiyuanBudget();
  const second = budget.createShuiyuanBudget();
  first.noteResponse(new Response(null, { status: 429, headers: { 'retry-after': '99999' } }));
  expect(await settles(second.waitForBackgroundSlot(), 0)).toBe(true);
  const blocked = first.waitForBackgroundSlot();
  expect(await settles(blocked, 9 * 60_000 + 59_000)).toBe(false);
  expect(await settles(blocked, 1_000)).toBe(true);

  const dateRetry = new Date(Date.now() + 15_000).toUTCString();
  first.noteResponse(new Response(null, { status: 429, headers: { 'retry-after': dateRetry } }));
  const byDate = first.waitForBackgroundSlot();
  expect(await settles(byDate, 14_000)).toBe(false);
  expect(await settles(byDate, 1_000)).toBe(true);

  first.noteResponse(new Response(null, { status: 429, headers: { 'retry-after': '120' } }));
  first.reset();
  expect(await settles(first.waitForBackgroundSlot(), 0)).toBe(true);
});
