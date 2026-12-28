import { serverContext } from '@dela-agent/sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi, onTestFinished } from 'vitest';
import { z } from 'zod';
import manifest from '../../../dela.app.json';
import { currentSemester, semesterSchema } from '../../contract';
import { timetable } from '../api';
import { querySchedule, tools } from '../tools';

const semester = '2026-2027-1';
const course = {
  kcmc: '课程甲',
  kch: 'C1',
  xqj: '1',
  jcs: '1-2',
  zcd: '1,3周',
  cdmc: '教室',
  xm: '任课教师',
  private: 'private-field',
};
const response = { kbList: [course], rqazcList: [{ rq: '2026-09-14', xqj: 1 }] };

function fixture() {
  const post =
    vi.fn<
      (name: string, request: { url: string; body: string; interactive: boolean }) => unknown
    >();
  const storage = new Map<string, unknown>();
  let account: string | null = 'campus-session';
  const context = serverContext(
    { ...manifest, capabilities: [] },
    async <T>(method: string, input?: unknown) => {
      if (method === 'connections.call') {
        const args = z.object({ name: z.string(), input: z.unknown() }).parse(input);
        if (args.input === 'account') return account as T;
        const request = z
          .object({ url: z.url(), body: z.string(), interactive: z.boolean() })
          .parse(args.input);
        const data = post(args.name, request);
        if (!data) throw new Error('未提供模拟响应');
        return { status: 200, body: JSON.stringify(data) } as T;
      }
      const entry = z.object({ key: z.string(), value: z.unknown().optional() }).safeParse(input);
      if (method === 'storage.get' && entry.success)
        return (storage.get(entry.data.key) ?? null) as T;
      if (method === 'storage.set' && entry.success) {
        storage.set(entry.data.key, entry.data.value);
        return undefined as T;
      }
      if (method === 'permissions.query') return manifest.permissions.includes(String(input)) as T;
      throw new Error('意外的宿主操作 ' + method);
    },
    new AbortController().signal,
    vi.fn(),
    () => () => {},
  );
  const folder = mkdtempSync(join(tmpdir(), 'delion-export-'));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  context.dialogs.saveFile = vi.fn(async (name: string) => join(folder, name));
  return {
    context,
    api: timetable(context),
    post,
    storage,
    logout: () => {
      account = null;
    },
  };
}

it('按上海时区判断当前学期，排除不连续学年', () => {
  expect(currentSemester(new Date('2026-08-31T16:01:00Z'))).toBe('2026-2027-1');
  expect(currentSemester(new Date('2026-08-31T15:59:00Z'))).toBe('2025-2026-3');
  expect(semesterSchema.safeParse('2025-2027-2').success).toBe(false);
});

it('同步只保存必要字段，读取和导出共用同一学期，注销后不可读取', async () => {
  const { context, api, storage, post, logout } = fixture();
  post.mockReturnValue(response);
  expect(await api.sync(semester)).toEqual({ ok: true });
  expect(post).toHaveBeenCalledWith(
    'sjtu.campus/teaching.read',
    expect.objectContaining({
      url: expect.stringContaining('N2151'),
      interactive: true,
      body: expect.stringContaining('xnm=2026&xqm=3'),
    }),
  );
  expect(JSON.stringify([...storage.values()])).not.toContain('private-field');
  const state = await api.state(semester);
  expect(state).toMatchObject({
    semesterStart: '2026-09-14',
    source: 'undergraduate',
    lessons: [{ courseName: '课程甲', weekNumbers: [1, 3] }],
  });
  expect(await api.exportCalendar(semester)).toMatchObject({
    name: '课表-2026-2027-1.ics',
    total: 2,
    warnings: [],
  });
  const calendar = readFileSync(
    (await vi.mocked(context.dialogs.saveFile).mock.results[0]!.value)!,
    'utf8',
  );
  expect(calendar).toContain('BEGIN:VCALENDAR');
  expect(calendar.match(/BEGIN:VEVENT/g)).toHaveLength(2);
  expect(calendar).toContain('DTSTART:20260914T000000Z');
  expect(calendar).toContain('DTEND:20260928T014000Z');
  expect(calendar).toContain('SUMMARY:课程甲');
  expect(await api.state('2025-2026-1')).toMatchObject({ lessons: [] });
  logout();
  expect((await api.state(semester)).lessons).toEqual([]);
  await expect(api.exportCalendar(semester)).rejects.toThrow();
});

it('本科和研究生均为空时保留原有课表，手工校正的日期在下次成功同步后仍生效', async () => {
  const { api, post } = fixture();
  post.mockReturnValueOnce(response);
  await api.sync(semester);
  await api.setSemesterStart(semester, '2026-09-21');
  const saved = await api.state(semester);
  post
    .mockReturnValueOnce({ kbList: [] })
    .mockReturnValueOnce({ code: '0', datas: { xspkjgcx: { rows: [] } } });
  expect(await api.sync(semester)).toMatchObject({
    ok: false,
    error: expect.stringContaining('原有课表不会被清除'),
  });
  expect(await api.state(semester)).toEqual(saved);
  post.mockReturnValueOnce(response);
  await api.sync(semester);
  expect((await api.state(semester)).semesterStart).toBe('2026-09-21');
});

it('本科课表为空时通过研究生连接查询两张表并合并课程', async () => {
  const { api, post } = fixture();
  const schedule = { BJDM: 'A', XQ: 1, KSJCDM: '1', JSJCDM: 2, KCMC: '研究生课程', ZCBH: '101' };
  post
    .mockReturnValueOnce({ kbList: [] })
    .mockReturnValueOnce({ code: 0, datas: { xspkjgcx: { rows: [schedule] } } })
    .mockReturnValueOnce({
      code: '0',
      datas: { xsjxrwcx: { rows: [{ BJDM: 'A', SCSKRQ: '2026-09-14', RKJS: '任课教师' }] } },
    });
  expect(await api.sync(semester)).toEqual({ ok: true });
  expect(post.mock.calls[1]).toMatchObject([
    'sjtu.campus/graduate.read',
    { body: expect.stringContaining('XNXQDM=202609'), interactive: true },
  ]);
  expect(post.mock.calls[2]).toMatchObject([
    'sjtu.campus/graduate.read',
    { url: expect.stringContaining('xsjxrwcx.do') },
  ]);
  expect(await api.state(semester)).toMatchObject({
    source: 'graduate',
    semesterStart: '2026-09-14',
    lessons: [{ weekNumbers: [1, 3], teacher: '任课教师' }],
  });
});

it('查询支持上海日期区间并报告缺失，实时 MCP 查询不能弹出登录窗口', async () => {
  const { context, api, post } = fixture();
  const input = { semester, startDate: '2026-09-28', endDate: '2026-09-28' };
  expect((await querySchedule(api, input)).coverage.complete).toBe(false);
  post.mockReturnValueOnce(response);
  await api.sync(semester);
  post.mockClear();
  const server = tools(context, api);
  const client = new Client({ name: 'test', version: '1.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  try {
    expect((await client.listTools()).tools).toHaveLength(4);
    const result = await client.callTool({ name: 'query_schedule', arguments: input });
    expect(result.structuredContent).toMatchObject({
      items: [{ startAt: '2026-09-28T00:00:00.000Z', endAt: '2026-09-28T01:40:00.000Z' }],
      coverage: { complete: true, scope: 'cached_lessons:' + semester },
    });
    expect(
      (
        await client.callTool({
          name: 'query_schedule',
          arguments: { ...input, endDate: '2026-02-30' },
        })
      ).isError,
    ).toBe(true);
    expect(post).not.toHaveBeenCalled();
    post.mockReturnValue({ ...response, zs: '1' });
    const live = await client.callTool({
      name: 'online_schedule',
      arguments: { semester, week: 1 },
    });
    expect(live.structuredContent).toMatchObject({
      items: [{ courseName: '课程甲', date: '2026-09-14' }],
    });
    expect(JSON.stringify(live)).not.toContain('private-field');
    expect(post.mock.calls[0]?.[1]).toMatchObject({
      interactive: false,
      url: expect.stringContaining('N2154'),
      body: expect.stringContaining('zs=1'),
    });
    expect(
      (await client.callTool({ name: 'online_schedule', arguments: { semester, week: 2 } }))
        .isError,
    ).toBe(true);
    post.mockReturnValueOnce({
      totalResult: 33,
      totalPage: 2,
      items: [{ kcmc: '课程甲', cdmc: '东一', kssj: '2027-01-02 10:00' }],
    });
    expect(
      (await client.callTool({ name: 'exam_schedule', arguments: { semester } })).structuredContent,
    ).toMatchObject({ items: [{ courseName: '课程甲', room: '东一' }], nextPage: 2 });
    expect(post.mock.calls[2]?.[1]).toMatchObject({
      interactive: false,
      url: expect.stringContaining('N358105'),
    });
  } finally {
    await client.close();
  }
});

it('节次和周次待定的课程不出现在课表、查询或日历，全部异常时保留原记录', async () => {
  const { api, post } = fixture();
  const missing = [
    { ...course, kcmc: '节次待定', jcs: '' },
    { ...course, kcmc: '周次待定', zcd: '' },
    { ...course, kcmc: '节次异常', jcs: '5-2' },
  ];
  post.mockReturnValueOnce({ ...response, kbList: [course, ...missing] });
  expect(await api.sync(semester)).toEqual({ ok: true });
  const saved = await api.state(semester);
  expect(saved).toMatchObject({
    lessons: [{ courseName: '课程甲' }],
    omitted: ['节次待定', '周次待定', '节次异常'],
  });
  expect(
    await querySchedule(api, { semester, startDate: '2026-09-14', endDate: '2026-09-14' }),
  ).toMatchObject({ items: [{ title: '课程甲' }], coverage: { complete: false } });
  expect(await api.exportCalendar(semester)).toMatchObject({ total: 2, warnings: saved.omitted });
  post.mockReturnValueOnce({ ...response, kbList: missing });
  expect(await api.sync(semester)).toMatchObject({
    ok: false,
    error: expect.stringContaining('原有课表不会被清除'),
  });
  expect(await api.state(semester)).toEqual(saved);
});

it('校园登录应用移除后可打开连接页，不再展示之前的个人课程', async () => {
  const { api, context, post } = fixture();
  post.mockReturnValueOnce(response);
  await api.sync(semester);
  context.connections.call = vi.fn(async () => {
    throw Error('请安装校园登录');
  });
  expect(await api.state(semester)).toMatchObject({ lessons: [], lastSyncedAt: null });
  expect(await api.sync(semester)).toEqual({ ok: false, error: '请安装校园登录' });
});

it('预取消的导出信号会在打开保存对话框前中止', async () => {
  const { api, context, post } = fixture();
  post.mockReturnValueOnce(response);
  await api.sync(semester);
  const saveFile = vi.spyOn(context.dialogs, 'saveFile');
  const controller = new AbortController();
  controller.abort(new Error('export-cancelled'));
  await expect(api.exportCalendar(semester, controller.signal)).rejects.toThrow('export-cancelled');
  expect(saveFile).not.toHaveBeenCalled();
});

it('query_schedule 在读取账号/缓存期间取消时会中止而非返回成功结果', async () => {
  const { api, context, post } = fixture();
  post.mockReturnValueOnce(response);
  await api.sync(semester);
  const controller = new AbortController();
  const originalCall = context.connections.call;
  context.connections.call = vi.fn(async (name: string, input: unknown) => {
    if (input === 'account') controller.abort(new Error('query-cancelled'));
    return originalCall(name, input);
  }) as typeof context.connections.call;
  await expect(
    querySchedule(
      api,
      { semester, startDate: '2026-09-14', endDate: '2026-09-20' },
      controller.signal,
    ),
  ).rejects.toThrow('query-cancelled');
});

it('研究生在线课表在第一条请求期间取消不会发起第二条课程任务请求', async () => {
  const { fetchGraduateTimetable } = await import('../graduate');
  const { context, post } = fixture();
  const controller = new AbortController();
  post.mockImplementationOnce(() => {
    controller.abort(new Error('grad-cancelled'));
    return { code: '0', datas: { xspkjgcx: { rows: [{ BJDM: '1' }] } } };
  });
  await expect(fetchGraduateTimetable(context, semester, false, controller.signal)).rejects.toThrow(
    'grad-cancelled',
  );
  expect(post).toHaveBeenCalledTimes(1);
});

it('export_schedule 在权限查询期间取消不会继续查询账号或读取缓存', async () => {
  const { api, context, post } = fixture();
  post.mockReturnValueOnce(response);
  await api.sync(semester);
  const queryPerm = vi.spyOn(context.permissions, 'query');
  const connCall = vi.spyOn(context.connections, 'call');
  const storageGet = vi.spyOn(context.storage, 'get');
  const saveFile = vi.spyOn(context.dialogs, 'saveFile');
  const controller = new AbortController();
  queryPerm.mockImplementationOnce(async () => {
    controller.abort(new Error('export-perm-cancelled'));
    return true;
  });
  await expect(api.exportCalendar(semester, controller.signal)).rejects.toThrow(
    'export-perm-cancelled',
  );
  expect(connCall).not.toHaveBeenCalled();
  expect(storageGet).not.toHaveBeenCalled();
  expect(saveFile).not.toHaveBeenCalled();
});
