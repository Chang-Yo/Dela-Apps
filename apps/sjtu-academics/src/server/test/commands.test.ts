import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { serverContext, type Call } from '@dela-agent/sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { commands as createCommands } from '../commands';
import { tools } from '../tools';
import manifest from '../../../dela.app.json';

let root: string;
const fetchMock = vi.fn<typeof fetch>();
const fileRef = vi.fn();
const call = vi.fn(async (method: string, input?: unknown) => {
  if (method === 'storage.directory') return root;
  if (method === 'dialogs.saveFile') return null;
  if (method === 'resources.file') {
    fileRef((input as { path: string }).path);
    return { type: 'app-file', id: 'fixture' };
  }
  if (method !== 'connections.call') throw new Error('Unexpected host operation');
  const { name, input: request } = input as {
    name: string;
    input: RequestInit & { url: string; interactive: boolean; encoding: string };
  };
  expect(name).toBe('sjtu.campus/teaching.read');
  expect(request.interactive).toBe(false);
  expect(new URL(request.url).origin).toBe('https://i.sjtu.edu.cn');
  expect(new Headers(request.headers).has('Authorization')).toBe(false);
  const response = await fetchMock(request.url, request);
  const body =
    request.encoding === 'base64'
      ? Buffer.from(await response.arrayBuffer()).toString('base64')
      : await response.text();
  return { status: response.status, body, headers: {} };
});
const commands = createCommands(
  serverContext(
    { ...manifest, capabilities: ['library', 'notifications'] },
    call as Call,
    new AbortController().signal,
    () => {},
    () => () => {},
  ),
);

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'sjtu-academics-'));
  fetchMock.mockReset();
  call.mockClear();
  fileRef.mockClear();
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      throw new Error('No direct network access');
    }),
  );
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
});

function grid(...items: unknown[]) {
  return Response.json({ items, totalResult: items.length, totalPage: 1 });
}
function form(index: number) {
  return Object.fromEntries(new URLSearchParams(String(fetchMock.mock.calls[index]![1]?.body)));
}

it('restricts progress to the signed-in student and keeps unknown requirements distinct from zero', async () => {
  expect(() => commands.study_progress.execute({ xh_id: 'other' })).toThrow();
  fetchMock
    .mockResolvedValueOnce(new Response('<input id="xh_id" value="private">'))
    .mockResolvedValueOnce(
      grid({
        level2: '<a href="#private">通识</a>',
        level3: '选修',
        hdxf: '0',
        xfyqjd_id: 'private',
      }),
    )
    .mockResolvedValueOnce(grid({ kcmc: '课程', xdzt: '21', cj: 'private' }));
  const result = await commands.study_progress.execute({ module: 1 });
  expect(result).toMatchObject({
    path: ['通识', '选修'],
    requiredCredits: null,
    earnedCredits: '0',
    courses: [{ status: '状态码 21' }],
  });
  expect(JSON.stringify(result)).not.toContain('private');
});

it('disambiguates majors and filters by cohort separately from the recommended semester', async () => {
  const labels = ['示例专业(01)', '示例专业(02)'];
  const majors = () => Response.json(labels.map((zymc, i) => ({ zymc, zyh_id: 'private' + i })));
  fetchMock
    .mockResolvedValueOnce(majors())
    .mockResolvedValueOnce(majors())
    .mockResolvedValueOnce(
      Response.json({
        totalResult: 65,
        totalPage: 3,
        items: [{ njdm_id: '2024', kch: 'CS01', kcmc: '课程', zyh_id: 'private1' }],
      }),
    );
  const query = { cohort: '2024', major: '示例专业' };
  await expect(commands.training_plan.execute(query)).resolves.toMatchObject({
    majorChoices: labels,
  });
  const result = await commands.training_plan.execute({
    ...query,
    major: labels[1],
    semester: '2026-2027-2',
    page: 2,
  });
  expect(form(2)).toMatchObject({
    njdm_id: '2024',
    zyh_id: 'private1',
    jyxdxnm: '2026',
    jyxdxqm: '12',
    'queryModel.currentPage': '2',
  });
  expect(result).toMatchObject({ nextPage: 3, total: 65, items: [{ courseCode: 'CS01' }] });
  expect(JSON.stringify(result)).not.toContain('private');
});

it('queries only a class returned for this student and does not expose internal identifiers', async () => {
  const course = { kch: 'CS01', kcmc: '课程', jxbmc: '一班', jxb_id: 'private' };
  const query = { semester: '2024-2025-3', courseCode: 'CS01' };
  expect(() => commands.grade_details.execute({ ...query, jxb_id: 'other' })).toThrow();
  fetchMock
    .mockResolvedValueOnce(grid(course, { ...course, jxbmc: '二班', jxb_id: 'other' }))
    .mockResolvedValueOnce(grid(course))
    .mockResolvedValueOnce(grid({ xmblmc: '平时', xmcj: 0, xh: 'private' }));
  await expect(commands.grade_details.execute(query)).rejects.toThrow('教学班');
  const result = await commands.grade_details.execute({ ...query, className: '一班' });
  expect(form(2)).toMatchObject({ xnm: '2024', xqm: '16', jxb_id: 'private' });
  expect(result).toMatchObject({ components: { items: [{ name: '平时', score: 0 }] } });
  expect(JSON.stringify(result)).not.toContain('private');
});

const range = { startSemester: '2024-2025-1', endSemester: '2025-2026-2' };
function gpaForm() {
  fetchMock
    .mockResolvedValueOnce(
      new Response(`
    <button id="btn_tj"></button><select id="qsXnxq"><option value="202403"></option></select>
    <select id="zzXnxq"><option value="202512"></option></select>
    <input id="tjfw" value="njzy"><input id="cjblws"><input id="jdblws"><input id="tjqckc_id">
    <input type="radio" name="cjxzm" value="last" checked>
    <input type="checkbox" name="atjc" value="1">
    <select id="cjcx"><option value="qbkc">全部课程</option><option value="hxkc">核心课程</option></select>
  `),
    )
    .mockResolvedValueOnce(
      Response.json([
        { zdm: 'cjcx', szzlx: '2', szz: 'hxkc' },
        { zdm: 'tjqckc', szzlx: '5', szz: 'X1,X2' },
        { zdm: 'atjc', szzlx: '4', szz: '1' },
        { zdm: 'cjblws', szzlx: '1', szz: '3' },
        { zdm: 'jdblws', szzlx: '1', szz: '4' },
      ]),
    );
}

it('uses official exclusions, term codes and ranks and reads counted courses from the same statistic', async () => {
  gpaForm();
  fetchMock
    .mockResolvedValueOnce(Response.json('统计成功！'))
    .mockResolvedValueOnce(
      grid({
        gpa: '3.2',
        gpapm: '7/30',
        xjfpm: '6/30',
        kcfw: '核心课程',
        ms: '2',
        tj_id: 'private',
        xm: 'private',
      }),
    )
    .mockResolvedValueOnce(
      grid({ xnm: '2024', xqm: '3', kch: 'CS01', kcmc: '课程', cj: 'A', bfzcj: 90, xh: 'private' }),
    );
  const result = await commands.gpa.execute({ ...range, detail: 'counted' });
  expect(form(2)).toMatchObject({
    kch_ids: 'X1,X2',
    kcfw: 'hxkc',
    qsXnxq: '202403',
    zzXnxq: '202512',
    xjzt: '1',
    pjjdblws: '4',
  });
  expect(form(4).tj_id).toBe('private');
  expect(result).toMatchObject({
    gpaRank: '7/30',
    academicScoreRank: '6/30',
    records: { items: [{ semester: '2024-2025-1', percent: 90 }] },
  });
  expect(JSON.stringify(result)).not.toContain('private');
});

it('refuses invalid ranges and does not read stale statistics after a failed calculation', async () => {
  expect(() => commands.gpa.execute({ ...range, endSemester: '2023-2024-1' })).toThrow();
  gpaForm();
  fetchMock.mockResolvedValueOnce(Response.json('未统计成功'));
  await expect(commands.gpa.execute(range)).rejects.toThrow('未确认');
  expect(fetchMock).toHaveBeenCalledTimes(3);
});

const program = {
  jxzxjhxx_id: 'plan',
  njdm: '2024',
  zymc: '专业',
  fjm: '计划.pdf',
  fjsclj: 'private',
};
const programInput = { cohort: '2024', programId: 'plan' };

it('只下载已列出的附件，禁止模型自行指定目录或覆盖本机文件', async () => {
  expect(() => commands.download_plan.execute({ ...programInput, directory: root })).toThrow();
  fetchMock
    .mockResolvedValueOnce(grid(program))
    .mockResolvedValueOnce(grid(program))
    .mockResolvedValueOnce(new Response('%PDF-1.7\nexample'));
  await expect(
    commands.download_plan.execute({ ...programInput, programId: 'another' }),
  ).rejects.toThrow('附件');
  const original = join(root, '计划.pdf');
  await writeFile(original, 'edited');
  const result = await commands.download_plan.execute(programInput);
  expect(result).toMatchObject({ name: '计划.pdf', ref: { type: 'app-file', id: 'fixture' } });
  expect(await readFile(original, 'utf8')).toBe('edited');
  expect(fileRef.mock.calls[0]?.[0]).toMatch(/^plans\/[0-9a-f-]+\.pdf$/);
  expect(await readFile(join(root, fileRef.mock.calls[0]![0]), 'utf8')).toBe('%PDF-1.7\nexample');
  expect(JSON.stringify(result)).not.toContain('private');
  expect(form(2)).toMatchObject({ fjm: '计划.pdf', fjsclj: 'private' });
});

it('拒绝伪装成附件的登录页，保存副本通过宿主弹窗，取消后如实返回', async () => {
  fetchMock
    .mockResolvedValueOnce(grid(program))
    .mockResolvedValueOnce(new Response('<html>Sign in to read</html>'))
    .mockResolvedValueOnce(grid(program))
    .mockResolvedValueOnce(new Response('%PDF-1.7\nexample'));
  await expect(commands.download_plan.execute(programInput)).rejects.toThrow('PDF');
  await expect(
    commands.download_plan.execute({ ...programInput, saveCopy: true }),
  ).resolves.toMatchObject({ cancelled: true, saved: false });
  expect(fileRef).not.toHaveBeenCalled();
  expect(call).toHaveBeenCalledWith('dialogs.saveFile', program.fjm);
});

it('登录重定向交由校园连接处理，工具不跟随外部地址也不泄露原始响应', async () => {
  fetchMock.mockResolvedValueOnce(
    new Response(null, {
      status: 302,
      headers: { location: 'https://external.example/?code=private' },
    }),
  );
  await expect(commands.grades.execute({})).rejects.toThrow('登录');
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(globalThis.fetch).not.toHaveBeenCalled();
});

it('通过托管 MCP 查询成绩和课程对照，保留零分、关系方向和启用状态', async () => {
  const server = tools(manifest.version, commands);
  const client = new Client({ name: 'test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  try {
    const inventory = (await client.listTools()).tools;
    expect(inventory).toHaveLength(8);
    expect(
      inventory.every((tool) => tool.name.startsWith('academics_') && tool.name.length <= 40),
    ).toBe(true);
    fetchMock
      .mockResolvedValueOnce(
        grid({
          xnm: '2025',
          xqm: '12',
          cj: '0',
          bfzcj: 0,
          kch: 'CS1',
          kcmc: '课程',
          xm: 'private',
        }),
      )
      .mockResolvedValueOnce(
        grid({
          thkch: 'A',
          thkcmc: '课程甲',
          tkkch: 'B',
          tkkcmc: '课程乙',
          ccgx: '先修',
          tybj: '0',
        }),
      );
    const grades = await client.callTool({
      name: 'academics_grades',
      arguments: { semester: range.endSemester },
    });
    expect(grades.structuredContent).toMatchObject({
      items: [{ semester: range.endSemester, percent: 0, score: '0' }],
    });
    expect(JSON.stringify(grades)).not.toContain('private');
    const rules = await client.callTool({
      name: 'academics_course_equivalences',
      arguments: { course: 'A' },
    });
    expect(rules.structuredContent).toMatchObject({
      items: [
        { left: { courseCode: 'A' }, right: { courseCode: 'B' }, relation: '先修', enabled: true },
      ],
    });
    const invalid = await client.callTool({
      name: 'academics_gpa',
      arguments: { ...range, endSemester: '2020-2021-1' },
    });
    expect(invalid.isError).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
});

it('预取消的 signal 会阻止 download_plan 发起网络请求或保存对话框', async () => {
  const controller = new AbortController();
  controller.abort(new Error('request-cancelled'));
  await expect(
    commands.download_plan.execute(
      { cohort: '2024', programId: 'p1', saveCopy: true },
      controller.signal,
    ),
  ).rejects.toThrow('request-cancelled');
  expect(fetchMock).not.toHaveBeenCalled();
});

it('study_progress 请求途中取消后不会发起第二次教学网请求', async () => {
  const controller = new AbortController();
  fetchMock
    .mockImplementationOnce(async () => {
      controller.abort(new Error('mid-flight-cancel'));
      return new Response('<input id="xh_id" value="fixture">');
    })
    .mockResolvedValueOnce(grid());
  await expect(commands.study_progress.execute({}, controller.signal)).rejects.toThrow(
    'mid-flight-cancel',
  );
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it('download_plan 在 resources.file 期间取消会释放引用并清理临时文件', async () => {
  const { readdir } = await import('node:fs/promises');
  const controller = new AbortController();
  const released: unknown[] = [];
  const localCall = vi.fn(async (method: string, input?: unknown) => {
    if (method === 'resources.file') {
      controller.abort(new Error('resource-cancel'));
      return { type: 'app-file', id: 'plan-ref', name: 'plan.pdf' };
    }
    if (method === 'resources.release') {
      released.push(input);
      return;
    }
    return call(method, input);
  });
  const localCommands = createCommands(
    serverContext(
      { ...manifest, capabilities: ['library', 'notifications'] },
      localCall as Call,
      new AbortController().signal,
      () => {},
      () => () => {},
    ),
  );
  const pdf = Buffer.from('%PDF-1.7\nfixture');
  fetchMock
    .mockResolvedValueOnce(
      grid({ jxzxjhxx_id: 'p1', njdm: '2024', zymc: '计算机', fjm: 'plan.pdf', fjsclj: 'path' }),
    )
    .mockResolvedValueOnce(new Response(pdf));
  await expect(
    localCommands.download_plan.execute(
      { cohort: '2024', programId: 'p1', saveCopy: false },
      controller.signal,
    ),
  ).rejects.toThrow('resource-cancel');
  expect(released).toEqual([{ type: 'app-file', id: 'plan-ref', name: 'plan.pdf' }]);
  expect(await readdir(join(root, 'plans'))).toEqual([]);
});
