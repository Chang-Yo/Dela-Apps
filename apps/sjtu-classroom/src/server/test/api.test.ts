import { beforeEach, describe, expect, it } from 'vitest';
import { serverContext, type Call } from '@dela-agent/sdk';
import { classroom } from '../api';

const server: { replies: unknown[]; urls: string[] } = { replies: [], urls: [] };
const call: Call = async <T>(method: string, input?: unknown) => {
  expect(method).toBe('connections.call');
  const request = input as { name: string; input: string };
  expect(request.name).toBe('sjtu.campus/classroom.read');
  server.urls.push(request.input);
  return server.replies.shift() as T;
};
const { listCourses, listVideos } = classroom(
  serverContext(
    { id: 'sjtu.classroom', name: '课堂视频', version: '2.0.0', capabilities: [] },
    call,
    new AbortController().signal,
    () => {},
    () => () => {},
  ),
);
beforeEach(() => {
  server.replies = [];
  server.urls = [];
});
it.each([
  [{ status: 200, result: [{ id: 11, currentTerm: true }] }],
  [[{ id: 11, currentTerm: true }]],
])(
  'discovers the current term from either official response shape and loads all pages (%j)',
  async (termResponse) => {
    server.replies = [
      termResponse,
      {
        ok: true,
        data: {
          records: [{ teclId: 9000, subjCode: 'CS3313', subjName: '计算理论' }],
          pageCount: 2,
        },
      },
      {
        ok: true,
        data: {
          records: [
            { teclId: 9000, subjCode: 'CS3313', subjName: '计算理论' },
            { teclId: 9419, subjCode: 'CS2106', subjName: '大模型' },
          ],
          pageCount: 2,
        },
      },
      { ok: true, data: { records: [], pageCount: 0 } },
    ];
    expect(await listCourses()).toEqual([
      { id: 9000, code: 'CS3313', name: '计算理论' },
      { id: 9419, code: 'CS2106', name: '大模型' },
    ]);
    const url = new URL(server.urls[2]!);
    expect(url.searchParams.get('acteId')).toBe('11');
    expect(url.searchParams.get('page.pageIndex')).toBe('2');
    expect(server.urls).toHaveLength(4);
    expect(server.urls.at(-1)).toContain('group_subject_vod_list/t-1');
  },
);

it('reports a changed page contract instead of silently returning an empty video list', async () => {
  server.replies = [{ ok: true, data: { unexpected: [] } }];
  await expect(listVideos(9000)).rejects.toThrow('数据');
});

describe.each(['courses', 'videos'] as const)('%s empty pages', (kind) => {
  const load = () => (kind === 'courses' ? listCourses() : listVideos(9000));
  beforeEach(() => {
    server.replies = kind === 'courses' ? [[{ id: 11, currentTerm: true }]] : [];
  });

  it.each([null, []])('accepts a successful zero-count page with records=%j', async (records) => {
    server.replies.push({
      ok: true,
      dataOk: true,
      status: 200,
      data: { records, rowCount: 0, pageCount: 0 },
    });
    if (kind === 'courses')
      server.replies.push({
        ok: true,
        dataOk: true,
        data: { records, rowCount: 0, pageCount: 0 },
      });
    const expectedRequests = server.replies.length;
    await expect(load()).resolves.toEqual([]);
    expect(server.urls).toHaveLength(expectedRequests);
    const url = new URL(server.urls.at(-1)!);
    expect(url.pathname).toContain(
      kind === 'courses' ? 'group_subject_vod_list/t-1' : 'subject_vod_list_new',
    );
    expect(url.searchParams.get('page.pageIndex')).toBe('1');
    expect(url.searchParams.get('page.pageSize')).toBe('1000');
  });

  it.each([
    { records: null, rowCount: 1, pageCount: 0 },
    { records: null, pageCount: 0 },
    { rowCount: 0, pageCount: 0 },
  ])('rejects incomplete or inconsistent empty data without retry (%j)', async (data) => {
    server.replies.push({ ok: true, dataOk: true, status: 200, data });
    const expectedRequests = server.replies.length;
    await expect(load()).rejects.toThrow('列表数据格式已变化');
    expect(server.urls).toHaveLength(expectedRequests);
  });

  it.each([
    [{ ok: false, dataOk: true, status: 200 }, '接口请求失败'],
    [{ ok: true, dataOk: true, code: '-1' }, '登录'],
  ] as const)(
    'does not treat an unconfirmed or failed response as empty (%j)',
    async (status, error) => {
      server.replies.push({ ...status, data: { records: null, rowCount: 0, pageCount: 0 } });
      const expectedRequests = server.replies.length;
      await expect(load()).rejects.toThrow(error);
      expect(server.urls).toHaveLength(expectedRequests);
    },
  );
});

describe('on-demand course list', () => {
  beforeEach(() => {
    server.replies = [
      [{ id: 11, currentTerm: true }, { id: 12 }],
      { ok: true, dataOk: true, data: { records: null, rowCount: 0, pageCount: 0 } },
    ];
  });

  it('merges on-demand courses into a nonempty timetable without merging same-name classes', async () => {
    const course = { acteId: 11, teclId: 9000, subjCode: 'PHYS', subjName: '大学物理' };
    server.replies[1] = { ok: true, data: { records: [course], pageCount: 1 } };
    server.replies.push({
      ok: true,
      data: {
        records: [
          { ...course, teclId: '9000' },
          { ...course, teclId: 9001 },
          { ...course, acteId: 10, teclId: 8999 },
          { ...course, acteId: 12, teclId: 9002 },
        ],
        pageCount: 1,
      },
    });
    await expect(listCourses()).resolves.toEqual([
      { id: 9000, code: 'PHYS', name: '大学物理' },
      { id: 9001, code: 'PHYS', name: '大学物理' },
    ]);
  });

  it.each([
    { teclId: 9000, subjName: '缺少学期' },
    { acteId: null, teclId: 9000, subjName: '无效学期' },
  ])('rejects incomplete on-demand course metadata (%j)', async (course) => {
    server.replies.push({ ok: true, data: { records: [course], pageCount: 1 } });
    await expect(listCourses()).rejects.toThrow('数据格式已变化');
  });
});

it('preserves video pagination, query parameters and field mapping', async () => {
  const video = {
    id: 12,
    courBeginTime: '2026-10-16 08:00:00',
    courEndTime: '2026-10-16 08:45:00',
  };
  server.replies = [
    { ok: true, data: { records: [{ ...video, clroName: '教室', letiNumber: 1 }], pageCount: 2 } },
    {
      ok: true,
      data: { records: [{ ...video, id: 13, clroName: null, letiNumber: null }], pageCount: 2 },
    },
  ];
  await expect(listVideos(9000)).resolves.toEqual([
    { id: 12, start: video.courBeginTime, end: video.courEndTime, room: '教室', period: '1' },
    { id: 13, start: video.courBeginTime, end: video.courEndTime, room: '', period: '' },
  ]);
  expect(server.urls).toHaveLength(2);
  const query = new URL(server.urls[1]!).searchParams;
  expect(query.get('teclIds')).toBe('9000');
  expect(query.get('page.pageIndex')).toBe('2');
  expect(query.get('page.orders[0].asc')).toBe('false');
  expect(query.get('page.orders[0].field')).toBe('courBeginTime');
});

it('does not discard earlier pages when a later page unexpectedly reports zero total records', async () => {
  server.replies = [
    { ok: true, data: { records: [{ id: 12 }], pageCount: 2 } },
    { ok: true, dataOk: true, data: { records: null, rowCount: 0, pageCount: 0 } },
  ];
  await expect(listVideos(9000)).rejects.toThrow('列表数据格式已变化');
  expect(server.urls).toHaveLength(2);
});
