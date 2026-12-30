import { z } from 'zod';
import type { AppContext } from '@dela-agent/sdk';
import { semesterSchema } from '../contract';
export const CAMPUS_ORIGIN = 'https://i.sjtu.edu.cn';
const TIMETABLE_URL = `${CAMPUS_ORIGIN}/kbcx/xskbcx_cxXsgrkb.html?gnmkdm=N2151`;

export function semesterParams(semester: string): { xnm: string; xqm: string } {
  const parsed = semesterSchema.safeParse(semester);
  if (!parsed.success) throw new Error('学期格式无效');
  const [year, , term] = parsed.data.split('-');
  const termCodes: Record<string, string> = { '1': '3', '2': '12', '3': '16' };
  return { xnm: year!, xqm: termCodes[term!]! };
}

export async function campusPost(
  context: AppContext,
  site: 'teaching' | 'graduate',
  url: string,
  params: Record<string, string>,
  referer: string,
  interactive: boolean,
  requestSignal?: AbortSignal,
): Promise<unknown> {
  const signal = requestSignal ? AbortSignal.any([context.signal, requestSignal]) : context.signal;
  signal.throwIfAborted();
  const connection = 'sjtu.campus/' + site + '.read';
  if (!(await context.permissions.query('connections:' + connection))) {
    signal.throwIfAborted();
    if (!interactive || !(await context.connections.request(connection)))
      throw new Error('请在应用管理中授权课表使用校园登录');
  }
  signal.throwIfAborted();
  const response = await context.connections.call<{ status: number; body: string }>(connection, {
    url,
    method: 'POST',
    interactive,
    headers: {
      'X-Requested-With': 'XMLHttpRequest',
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      Referer: referer,
    },
    body: new URLSearchParams(params).toString(),
  });
  signal.throwIfAborted();
  if ([401, 403, 901].includes(response.status)) throw new Error('请在课表页面重新登录校园账号');
  if (response.status !== 200) throw new Error('教务接口请求失败，HTTP ' + response.status);
  try {
    return JSON.parse(response.body);
  } catch {
    throw new Error('教务接口未返回预期的数据，请在课表页面登录后重试');
  }
}

export function requestSchedule(
  context: AppContext,
  semester: string,
  interactive: boolean,
  week?: number,
  signal?: AbortSignal,
) {
  const term = semesterParams(semester);
  if (week !== undefined)
    return campusPost(
      context,
      'teaching',
      CAMPUS_ORIGIN + '/kbcx/xskbcxMobile_cxXsKb.html?gnmkdm=N2154',
      { ...term, zs: String(week), kblx: '1', doType: 'app', xh: '' },
      CAMPUS_ORIGIN + '/kbcx/xskbcxZccx_cxXskbcxIndex.html?gnmkdm=N2154',
      interactive,
      signal,
    );
  return campusPost(
    context,
    'teaching',
    TIMETABLE_URL,
    { ...term, kzlx: 'ck', xsdm: '' },
    CAMPUS_ORIGIN + '/kbcx/xskbcx_cxXsgrkbIndex.html?gnmkdm=N2151',
    interactive,
    signal,
  );
}
const lesson = z.object({
  kcmc: z.string(),
  kch: z.string().optional(),
  xm: z.string().optional(),
  xf: z.string().optional(),
  xqj: z.string().regex(/^[1-7]$/),
  jc: z.string().optional(),
  jcs: z.string().optional(),
  zcd: z.string().optional(),
  xqmc: z.string().optional(),
  cdmc: z.string().optional(),
  jxbmc: z.string().optional(),
});

const schedule = z.object({
  kbList: z.array(lesson),
  zs: z.coerce.number().int().optional(),
  rqazcList: z.array(z.object({ xqj: z.number(), rq: z.string() })).optional(),
  sjkList: z
    .array(
      z.object({
        kcmc: z.string(),
        jsxm: z.string().optional(),
        sksj: z.string().optional(),
        jxdd: z.string().optional(),
        qsjsz: z.string().optional(),
        xf: z.string().optional(),
      }),
    )
    .optional(),
});

export async function onlineSchedule(
  context: AppContext,
  semester: string,
  week?: number,
  signal?: AbortSignal,
) {
  const data = schedule.parse(await requestSchedule(context, semester, false, week, signal));
  signal?.throwIfAborted();
  if (week !== undefined && data.zs !== week)
    throw new Error('教务网未返回指定教学周，请核对学期和周次');
  return {
    semester,
    week,
    freshness: { kind: 'realtime' },
    items: data.kbList.map((row) => ({
      courseName: row.kcmc,
      courseCode: row.kch,
      className: row.jxbmc,
      teacher: row.xm,
      credits: row.xf,
      weekday: Number(row.xqj),
      date: week ? data.rqazcList?.find((day) => day.xqj === Number(row.xqj))?.rq : undefined,
      periods: row.jc || row.jcs,
      weeks: row.zcd,
      campus: row.xqmc,
      classroom: row.cdmc,
    })),
    practice: data.sjkList?.map((row) => ({
      courseName: row.kcmc,
      teacher: row.jsxm,
      credits: row.xf,
      time: row.sksj,
      weeks: row.qsjsz,
      location: row.jxdd,
    })),
  };
}
const exam = z
  .object({
    kcmc: z.string(),
    kch: z.string().optional(),
    ksmc: z.string().optional(),
    kssj: z.string().optional(),
    cdmc: z.string().optional(),
    cdxqmc: z.string().optional(),
    ksfs: z.string().optional(),
    khfs: z.string().optional(),
    jxbmc: z.string().optional(),
  })
  .transform((row) => ({
    courseName: row.kcmc,
    courseCode: row.kch,
    exam: row.ksmc,
    time: row.kssj,
    campus: row.cdxqmc,
    room: row.cdmc,
    format: row.ksfs,
    assessment: row.khfs,
    className: row.jxbmc,
  }));

export async function examSchedule(
  context: AppContext,
  semester: string,
  page: number,
  signal?: AbortSignal,
) {
  const url = CAMPUS_ORIGIN + '/kwgl/kscx_cxXsksxxIndex.html?doType=query&gnmkdm=N358105';
  const data = await campusPost(
    context,
    'teaching',
    url,
    {
      ...semesterParams(semester),
      'queryModel.showCount': '30',
      'queryModel.currentPage': String(page),
    },
    url,
    false,
    signal,
  );
  const result = z
    .object({ totalResult: z.number(), totalPage: z.number(), items: z.array(exam) })
    .parse(data);
  return {
    semester,
    timezone: 'Asia/Shanghai',
    freshness: { kind: 'realtime' },
    total: result.totalResult,
    page,
    nextPage: page < result.totalPage ? page + 1 : null,
    items: result.items,
  };
}
