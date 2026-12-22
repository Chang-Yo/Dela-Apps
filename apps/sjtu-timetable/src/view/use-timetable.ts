import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ready } from '@dela-agent/sdk/client';
import type { Snapshot, TimetableResult } from '../contract';

export const errorMessage = (reason: unknown) =>
  reason instanceof Error ? reason.message : String(reason);

export const timetableClient = {
  state: async (semester?: string) => (await ready).backend.call<Snapshot>('state', semester),
  sync: async (semester?: string) => (await ready).backend.call<TimetableResult>('sync', semester),
  setSemesterStart: async (input: { semester: string; value: string }) =>
    (await ready).backend.call<void>('setSemesterStart', input),
  exportCalendar: async (semester: string) =>
    (await ready).backend.call<{ name: string | null; total: number; warnings: string[] }>(
      'exportCalendar',
      semester,
    ),
};
export function useTimetableState(semester?: string) {
  return useQuery({
    queryKey: ['timetable', 'state', semester],
    queryFn: () => timetableClient.state(semester),
  });
}

export async function connectAndSyncTimetable(semester?: string): Promise<string | null> {
  try {
    const result = await timetableClient.sync(semester);
    return result.ok ? null : (result.error ?? '同步失败');
  } catch (error) {
    return errorMessage(error);
  }
}

export function useNow(interval: number) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), interval);
    return () => window.clearInterval(timer);
  }, [interval]);
  return now;
}
