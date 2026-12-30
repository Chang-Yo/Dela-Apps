import type { AppContext } from '@dela-agent/sdk';
import { z } from 'zod';

export const CAMPUS_ORIGIN = 'https://i.sjtu.edu.cn';
const semesterSchema = z.string().regex(/^\d{4}-\d{4}-[123]$/);

export function currentSemester(now = new Date()): string {
  const year = now.getFullYear();
  const month = now.getMonth() + 1;
  if (month >= 9) return `${year}-${year + 1}-1`;
  if (month <= 2) return `${year - 1}-${year}-1`;
  if (month <= 7) return `${year - 1}-${year}-2`;
  return `${year - 1}-${year}-3`;
}

export function semesterParams(semester: string): { xnm: string; xqm: string } {
  const parsed = semesterSchema.safeParse(semester);
  if (!parsed.success) throw new Error('学期格式无效');
  const [year, , term] = parsed.data.split('-');
  const termCodes: Record<string, string> = { '1': '3', '2': '12', '3': '16' };
  return { xnm: year!, xqm: termCodes[term!]! };
}

export const teachingSemester = semesterSchema.refine(
  (value) => Number(value.slice(5, 9)) === Number(value.slice(0, 4)) + 1,
  'Use consecutive years',
);

export function teachingPost(params: Record<string, string>, referer: string) {
  return {
    method: 'POST' as const,
    headers: {
      'X-Requested-With': 'XMLHttpRequest',
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      Referer: referer,
    },
    body: new URLSearchParams(params).toString(),
  };
}

export function readTeachingJson<T>(text: string, schema: z.ZodType<T>): T {
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error('教学信息服务网没有返回预期的数据，请重新登录后再试');
  }
  const data = schema.safeParse(payload);
  if (!data.success) throw new Error('教学信息服务网返回的数据格式有变，请在教务网核对');
  return data.data;
}

export const teachingPage = z.int().positive().default(1);

type TeachingResult = { status: number; body: string; headers: Record<string, string> };

export function teaching(context: AppContext, interactive = false) {
  function combine(requestSignal?: AbortSignal) {
    return requestSignal ? AbortSignal.any([context.signal, requestSignal]) : context.signal;
  }
  async function requestTeachingScript(
    url: string,
    request?: ReturnType<typeof teachingPost>,
    requestSignal?: AbortSignal,
  ) {
    const signal = combine(requestSignal);
    signal.throwIfAborted();
    if (new URL(url).origin !== CAMPUS_ORIGIN) throw new Error('教学信息服务网地址无效');
    const result = await context.connections.call<TeachingResult>('sjtu.campus/teaching.read', {
      url,
      ...(request ?? { method: 'GET', headers: { 'X-Requested-With': 'XMLHttpRequest' } }),
      interactive,
      encoding: 'utf8',
    });
    signal.throwIfAborted();
    if (
      result.status === 901 ||
      result.status === 401 ||
      result.status === 403 ||
      (result.status >= 300 && result.status < 400)
    )
      throw new Error('请先在校园账号应用中登录教学信息服务网');
    if (result.status < 200 || result.status >= 300 || typeof result.body !== 'string')
      throw new Error('教学信息服务网请求失败，请稍后重试');
    return result.body;
  }
  async function queryTeachingPage<T>(
    url: string,
    params: Record<string, string>,
    row: z.ZodType<T>,
    page: number,
    referer = url,
    requestSignal?: AbortSignal,
  ) {
    const text = await requestTeachingScript(
      url,
      teachingPost(
        {
          ...params,
          'queryModel.showCount': '30',
          'queryModel.currentPage': String(page),
        },
        referer,
      ),
      requestSignal,
    );
    const result = readTeachingJson(
      text,
      z.object({
        totalResult: z.number(),
        totalPage: z.number(),
        items: z.array(row),
      }),
    );
    return {
      freshness: { kind: 'realtime' as const },
      total: result.totalResult,
      page,
      nextPage: page < result.totalPage ? page + 1 : null,
      items: result.items,
    };
  }

  return { requestTeachingScript, queryTeachingPage };
}
export type Teaching = ReturnType<typeof teaching>;
