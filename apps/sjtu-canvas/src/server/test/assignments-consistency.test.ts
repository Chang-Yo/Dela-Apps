import { serverContext, type Call } from '@dela-agent/sdk';
import { libraryEntry } from '@dela-agent/sdk/contributions';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import manifest from '../../../dela.app.json';
import type { AssignmentQueryResult, CanvasState, SourceItem } from '../../contract';
import { origin } from '../api';
import { canvas, type CanvasBackend } from '../backend';
import { tools } from '../tools';

/**
 * 固定观察时刻：2026-12-26 10:00:00（北京时间 / UTC+8）。
 * 所有测试夹具均为纯匿名合成数据，严禁引用任何真实账号、课程名、作业正文或凭据。
 */
const FIXED_NOW_ISO = '2026-12-26T02:00:00.000Z';

/** 当前秋季学期的合成元信息：覆盖跨年时段（2026-08 至 2027-02）。 */
const CURRENT_TERM = {
  id: 20261,
  name: '2026-2027 Fall',
  start_at: '2026-08-01T00:00:00Z',
  end_at: '2027-02-28T23:59:59Z',
};

/**
 * 按验收文档定义的 9 门课程作业数分布：[31, 17, 22, 7, 1, 1, 0, 0, 0]，合计 79 条。
 * 其中课程 1（31 条）作为目标课程，其余 8 门课程合计 48 条。
 */
const COURSE_COUNTS = [31, 17, 22, 7, 1, 1, 0, 0, 0] as const;

type MockCourse = {
  id: number;
  name: string;
  course_code: string;
  term: typeof CURRENT_TERM;
};

type MockAssignment = Record<string, unknown> & {
  id: number;
  name: string;
  published: boolean;
  due_at: string | null;
  html_url: string;
  description: string;
  updated_at: string;
};

/** 构造匿名课程列表（9 门活动课程，全部属于同一有效当前学期）。 */
function makeCourses(): MockCourse[] {
  return COURSE_COUNTS.map((_, index) => {
    const id = index + 1;
    return {
      id,
      name: `合成课程 ${id}`,
      course_code: `SYN${100 + id}`,
      term: CURRENT_TERM,
    };
  });
}

/**
 * 构造符合交大结构分布的 79 条合成作业：
 * - 68 条已批改（graded 且含 submitted_at）
 * - 6 条已提交未评分（submitted 且含 submitted_at、graded_at=null、allowed_attempts=-1）
 * - 5 条未提交（unsubmitted）：1 近期未到期、1 尚未开放、1 过期未锁、2 过期已关闭
 * - 1 条在线测验类（online_quiz + is_quiz_assignment=true）
 */
function makeInitialAssignments(): Map<number, MockAssignment[]> {
  const byCourse = new Map<number, MockAssignment[]>();
  let globalIndex = 0;

  COURSE_COUNTS.forEach((count, courseIndex) => {
    const courseId = courseIndex + 1;
    const rows: MockAssignment[] = [];
    for (let i = 0; i < count; i++) {
      globalIndex++;
      const assignmentId = courseId * 1000 + i + 1;
      const isQuiz = globalIndex === 1;
      let submission: Record<string, unknown>;
      let dueAt: string | null = '2026-12-20T15:59:59Z';
      let unlockAt: string | null = '2026-09-01T00:00:00Z';
      let lockAt: string | null = '2026-12-22T15:59:59Z';
      let lockedForUser = true;

      if (globalIndex <= 68) {
        // 68 条已批改且存在明确提交时间
        submission = {
          workflow_state: 'graded',
          submitted_at: '2026-12-19T12:00:00Z',
          graded_at: '2026-12-21T08:00:00Z',
          score: 10,
          grade: '10',
          missing: false,
          late: false,
          excused: false,
          redo_request: false,
        };
      } else if (globalIndex <= 74) {
        // 6 条已提交未评分（实机验证：allowed_attempts=-1，但必须归为已完成 done）
        dueAt = '2026-12-28T15:59:59Z';
        lockAt = '2026-12-30T15:59:59Z';
        lockedForUser = false;
        submission = {
          workflow_state: 'submitted',
          submitted_at: '2026-12-25T10:00:00Z',
          graded_at: null,
          score: null,
          grade: null,
          missing: false,
          late: false,
          excused: false,
          redo_request: false,
        };
      } else if (globalIndex === 75) {
        // 未提交 1：近期可处理（已开放、未锁、未到期）
        dueAt = '2026-12-28T15:59:59Z';
        lockAt = '2026-12-30T15:59:59Z';
        lockedForUser = false;
        submission = {
          workflow_state: 'unsubmitted',
          submitted_at: null,
          graded_at: null,
          missing: false,
          late: false,
        };
      } else if (globalIndex === 76) {
        // 未提交 2：尚未开放（unlock_at 在未来）
        dueAt = '2027-01-10T15:59:59Z';
        unlockAt = '2027-01-02T00:00:00Z';
        lockAt = '2027-01-12T15:59:59Z';
        lockedForUser = true;
        submission = {
          workflow_state: 'unsubmitted',
          submitted_at: null,
          graded_at: null,
          missing: false,
          late: false,
        };
      } else if (globalIndex === 77) {
        // 未提交 3：过期未锁
        dueAt = '2026-12-24T15:59:59Z';
        lockAt = null;
        lockedForUser = false;
        submission = {
          workflow_state: 'unsubmitted',
          submitted_at: null,
          graded_at: null,
          missing: true,
          late: false,
        };
      } else {
        // 未提交 4、5：过期已关闭
        dueAt = '2026-12-20T15:59:59Z';
        lockAt = '2026-12-21T15:59:59Z';
        lockedForUser = true;
        submission = {
          workflow_state: 'unsubmitted',
          submitted_at: null,
          graded_at: null,
          missing: true,
          late: false,
        };
      }

      rows.push({
        id: assignmentId,
        name: `合成作业 ${courseId}-${i + 1}`,
        published: true,
        due_at: dueAt,
        unlock_at: unlockAt,
        lock_at: lockAt,
        locked_for_user: lockedForUser,
        submission_types: isQuiz ? ['online_quiz'] : ['online_upload'],
        is_quiz_assignment: isQuiz,
        grading_type: 'points',
        allowed_attempts: globalIndex > 68 && globalIndex <= 74 ? -1 : 1,
        html_url: `${origin}/courses/${courseId}/assignments/${assignmentId}`,
        description: `<p>合成作业正文 ${courseId}-${i + 1}</p>`,
        updated_at: '2026-12-25T00:00:00Z',
        submission,
      });
    }
    byCourse.set(courseId, rows);
  });

  return byCourse;
}

/** 复刻宿主 apps/desktop/src/modules/apps/main/contributions.ts 的资料树完整性校验。 */
function assertHostLibraryTreeValid(rawEntries: unknown) {
  const entries = z.array(libraryEntry).max(100000).parse(rawEntries);
  const nodes = new Map(entries.map((item) => [item.id, item]));
  // 所有节点 ID 必须全局唯一，否则宿主会直接抛「资料目录包含重复标识」
  expect(nodes.size).toBe(entries.length);
  const visited = new Set<string>();
  for (const item of entries) {
    const path = new Set<string>();
    let node = item;
    while (node.parentId !== null && !visited.has(node.id)) {
      expect(path.has(node.id)).toBe(false);
      path.add(node.id);
      const parent = nodes.get(node.parentId);
      // 宿主严格要求每个非根节点都必须挂在已存在的 folder 节点下
      expect(parent?.kind).toBe('folder');
      node = parent!;
    }
    for (const id of path) visited.add(id);
  }
}

/** 提取 state().items 中每门课程「作业」根节点下的直接作业子项，排除模块引用与附件。 */
function collectDirectAssignmentItems(state: CanvasState): SourceItem[] {
  const assignmentRoots = new Set(state.courses.map((course) => `${course.id}:assignments`));
  return state.items.filter(
    (item) =>
      item.kind === 'assignment' && item.parentId !== null && assignmentRoots.has(item.parentId),
  );
}

/** 通过真实 MCP 客户端拉取 query_assignments 的全部分页，返回每页条数与拼接结果。 */
async function fetchAllMcpAssignments(
  client: Client,
  args: Record<string, unknown> = {},
): Promise<{
  pageSizes: number[];
  total: number;
  items: Array<Record<string, unknown>>;
}> {
  const items: Array<Record<string, unknown>> = [];
  const pageSizes: number[] = [];
  let offset = 0;
  let total = 0;
  for (;;) {
    const response = await client.callTool({
      name: 'query_assignments',
      arguments: { ...args, offset, limit: 30 },
    });
    expect(response.isError).not.toBe(true);
    const data = response.structuredContent as {
      items: Array<Record<string, unknown>>;
      total: number;
      nextOffset: number | null;
    };
    total = data.total;
    pageSizes.push(data.items.length);
    items.push(...data.items);
    if (data.nextOffset === null) break;
    offset = data.nextOffset;
  }
  return { pageSizes, total, items };
}

/** 创建带可控 HTTP 替身与内存密钥存储的隔离后端测试夹具。 */
function createFixture(root: string) {
  const credentials = new Map<string, string>();
  const storage = new Map<string, string>();
  const courses = makeCourses();
  const assignments = makeInitialAssignments();
  const statusOverrides = new Map<number, number>();
  const requests: { method: string; path: string }[] = [];
  const refreshCalls: string[] = [];

  const calls = vi.fn(async (method: string, input?: unknown) => {
    const { key, value } = (input ?? {}) as { key: string; value: string };
    switch (method) {
      case 'secrets.get':
        return credentials.get(key) ?? null;
      case 'secrets.set':
        credentials.set(key, value);
        return;
      case 'secrets.delete':
        credentials.delete(key);
        return;
      case 'storage.directory':
        return root;
      case 'storage.get':
        return storage.get(key) ?? null;
      case 'storage.set':
        storage.set(key, value);
        return;
      case 'permissions.query':
        return manifest.permissions.includes(String(input));
      case 'workbench.createLink':
        return 'dela://fixture';
      case 'app.refresh':
        refreshCalls.push(String(input));
        return;
      case 'resources.file':
        return { type: 'app-file', id: randomUUID(), name: 'fixture' };
      default:
        throw new Error('未预期的宿主操作: ' + method);
    }
  });

  const context = serverContext(
    { ...manifest, capabilities: ['library', 'notifications'] },
    calls as Call,
    new AbortController().signal,
    vi.fn(),
    () => () => {},
  );

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: URL | string, init?: RequestInit) => {
      const url = new URL(input);
      if (url.origin !== origin) throw new Error('意外的跨域请求: ' + url.origin);
      const apiPath = url.pathname.replace(/^\/api\/v1\//, '');
      requests.push({ method: init?.method ?? 'GET', path: apiPath });

      if (apiPath === 'users/self/profile') return Response.json({ id: 42 });
      if (apiPath === 'courses') return Response.json(courses);

      const assignMatch = /^courses\/(\d+)\/assignments$/.exec(apiPath);
      if (assignMatch) {
        const cid = Number(assignMatch[1]);
        const forcedStatus = statusOverrides.get(cid);
        if (forcedStatus) return new Response(null, { status: forcedStatus });
        return Response.json(assignments.get(cid) ?? []);
      }

      const singleAssignMatch = /^courses\/(\d+)\/assignments\/(\d+)$/.exec(apiPath);
      if (singleAssignMatch) {
        const cid = Number(singleAssignMatch[1]);
        const aid = Number(singleAssignMatch[2]);
        const found = (assignments.get(cid) ?? []).find((item) => item.id === aid);
        if (!found) return new Response(null, { status: 404 });
        return Response.json(found);
      }

      if (/^courses\/\d+\/folders$/.test(apiPath)) {
        return Response.json([{ id: 100, parent_folder_id: null }]);
      }
      if (/^courses\/\d+\/(files|modules)$/.test(apiPath)) {
        return Response.json([]);
      }
      if (/^courses\/\d+\/discussion_topics$/.test(apiPath)) {
        return Response.json([]);
      }

      throw new Error('未处理的模拟接口: ' + apiPath);
    }),
  );

  return {
    context,
    courses,
    assignments,
    statusOverrides,
    requests,
    refreshCalls,
    credentials,
  };
}

/** 校验 MCP 全量作业与课程目录作业子树在数量、复合 ID、标题与截止时间上完全一致。 */
function assertMcpMatchesDirectory(mcpItems: Array<Record<string, unknown>>, state: CanvasState) {
  const dirItems = collectDirectAssignmentItems(state);
  expect(dirItems.length).toBe(mcpItems.length);

  // 用「courseId:assignmentId」作为唯一复合键比对两侧集合，杜绝重复或差集
  const mcpMap = new Map<string, { title: string; dueAt: string | null }>();
  for (const item of mcpItems) {
    const key = String(item.externalId);
    expect(mcpMap.has(key)).toBe(false);
    const time = item.time as { kind: 'due'; at: string } | null;
    mcpMap.set(key, {
      title: String(item.title),
      dueAt: time?.kind === 'due' ? time.at : null,
    });
  }

  const dirMap = new Map<string, { title: string; dueAt: string | null }>();
  for (const item of dirItems) {
    const assignmentId = item.sourceId?.split(':').at(-1);
    const key = `${item.courseId}:${assignmentId}`;
    expect(dirMap.has(key)).toBe(false);
    dirMap.set(key, {
      title: item.name,
      dueAt: item.dueAt ?? null,
    });
  }

  expect([...dirMap.keys()].sort()).toEqual([...mcpMap.keys()].sort());
  for (const [key, expected] of mcpMap) {
    expect(dirMap.get(key)).toEqual(expected);
  }
}

/** 通过 IPC assignmentsQuery 拉取全部分页，供与 MCP 顺序/集合严格逐项比对。 */
async function fetchAllIpcAssignments(
  app: CanvasBackend,
  args: Record<string, unknown> = {},
): Promise<{ items: Array<Record<string, unknown>>; total: number }> {
  const items: Array<Record<string, unknown>> = [];
  let offset = 0;
  let total = 0;
  for (;;) {
    const page = (await app.call('assignmentsQuery', {
      ...args,
      offset,
      limit: 30,
    })) as AssignmentQueryResult;
    total = page.total;
    items.push(...(page.items as unknown as Array<Record<string, unknown>>));
    if (page.nextOffset === null) break;
    offset = page.nextOffset;
  }
  return { items, total };
}

/**
 * 统一检查点校验（覆盖 R00–R08 共 10 个检查点、累计 699 条次）：
 * 核对同条件 MCP 全分页、IPC 全分页（顺序与复合 ID 完全一致）、目录直接作业子项，以及逐条 page 标题与 dueAt。
 */
async function assertCheckpointConsistent(
  label: string,
  expectedCount: number,
  mcpClient: Client,
  app: CanvasBackend,
): Promise<number> {
  const mcp = await fetchAllMcpAssignments(mcpClient);
  const ipc = await fetchAllIpcAssignments(app);
  expect(mcp.total, `${label} MCP total`).toBe(expectedCount);
  expect(mcp.items.length, `${label} MCP items`).toBe(expectedCount);
  expect(ipc.total, `${label} IPC total`).toBe(expectedCount);
  expect(
    ipc.items.map((i) => i.externalId),
    `${label} MCP/IPC order`,
  ).toEqual(mcp.items.map((i) => i.externalId));
  assertMcpMatchesDirectory(mcp.items, app.state());

  // 逐条核对详情 page 的标题与截止时间，严禁跳查或只抽样
  for (const item of mcp.items) {
    const sourceId = String(
      item.sourceId ?? `canvas-assignment:${String(item.externalId).split(':').at(-1)}`,
    );
    const time = item.time as { kind: 'due'; at: string } | null;
    const expectedDueAt = time?.kind === 'due' ? time.at : null;
    const page = (await app.call('page', sourceId)) as { title: string; dueAt: string | null };
    expect(page.title, `${label} page title ${sourceId}`).toBe(String(item.title));
    expect(page.dueAt ?? null, `${label} page dueAt ${sourceId}`).toBe(expectedDueAt);
  }
  return expectedCount;
}

describe('作业缓存与课程资料目录一致性（R00–R08 连续同库重放）', () => {
  let root: string;
  let fixture: ReturnType<typeof createFixture>;
  let app: CanvasBackend;
  let mcpClient: Client;
  let closeMcp: () => Promise<void>;

  /** 建立隔离后端与 MCP 内存通道连接（供初始启动和离线重启复用）。 */
  async function startRuntime() {
    app = await canvas(fixture.context);
    const server = tools(app, fixture.context);
    mcpClient = new Client({ name: 'consistency-test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), mcpClient.connect(b)]);
    closeMcp = async () => {
      await Promise.all([mcpClient.close(), server.close()]);
    };
  }

  beforeEach(async () => {
    // 仅伪造 Date，不干扰 AbortSignal.timeout 与 Promise 调度
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(FIXED_NOW_ISO));
    root = mkdtempSync(join(tmpdir(), 'sjtu-canvas-r00-'));
    fixture = createFixture(root);
    await startRuntime();
    await app.call('connect', 'fixture-token');
    await vi.waitFor(() => expect(app.state().connected).toBe(true));
  });

  afterEach(async () => {
    await closeMcp?.();
    app?.dispose();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  it('连续执行 R00–R08 后 MCP、目录、详情与宿主资料树始终保持一致', async () => {
    const initialCourse1 = structuredClone(fixture.assignments.get(1)!);
    let checkedTotal = 0;

    // R00：对全部 9 门课程执行整课同步建立基线（预期 79 项，open 5、done 74，分页 30/30/19）
    for (const course of fixture.courses) {
      await app.call('syncCourse', course.id);
    }
    const r00 = await fetchAllMcpAssignments(mcpClient);
    expect(r00.pageSizes).toEqual([30, 30, 19]);
    const r00Open = await fetchAllMcpAssignments(mcpClient, { completed: false });
    const r00Done = await fetchAllMcpAssignments(mcpClient, { completed: true });
    expect(r00Open.total).toBe(5);
    expect(r00Done.total).toBe(74);
    checkedTotal += await assertCheckpointConsistent('R00', 79, mcpClient, app);
    assertHostLibraryTreeValid(await app.provide['library.list']({ force: false }));

    // R01：仅刷新作业，目标课 1 返回 503；预期本轮成功 48、失败 1 课，两侧仍保留 79
    fixture.statusOverrides.set(1, 503);
    const r01Res = await mcpClient.callTool({ name: 'refresh_assignments', arguments: {} });
    const r01Data = r01Res.structuredContent as { total: number; errors: string[] };
    expect(r01Data.total).toBe(48);
    expect(r01Data.errors).toHaveLength(1);
    checkedTotal += await assertCheckpointConsistent('R01', 79, mcpClient, app);
    assertHostLibraryTreeValid(await app.provide['library.list']({ force: false }));

    // R02：全部 9 门课程作业请求返回 503；预期成功 0、失败 9 课，两侧仍保留 79
    for (const course of fixture.courses) fixture.statusOverrides.set(course.id, 503);
    const r02Res = await mcpClient.callTool({ name: 'refresh_assignments', arguments: {} });
    const r02Data = r02Res.structuredContent as { total: number; errors: string[] };
    expect(r02Data.total).toBe(0);
    expect(r02Data.errors).toHaveLength(9);
    checkedTotal += await assertCheckpointConsistent('R02', 79, mcpClient, app);

    // R03：全部请求恢复成功，但目标课 1 返回 []；预期两侧均降至 48（旧基线目录仍滞留 79）
    fixture.statusOverrides.clear();
    fixture.assignments.set(1, []);
    const r03Res = await mcpClient.callTool({ name: 'refresh_assignments', arguments: {} });
    expect((r03Res.structuredContent as { total: number }).total).toBe(48);
    checkedTotal += await assertCheckpointConsistent('R03', 48, mcpClient, app);
    assertHostLibraryTreeValid(await app.provide['library.list']({ force: false }));

    // R04：目标课 1 仅返回 1 条全新作业（含正文、附件、截止），不调用 syncCourse 即可打开详情
    const brandNew: MockAssignment = {
      id: 9999,
      name: '全新同步作业',
      published: true,
      due_at: '2026-12-29T15:59:59Z',
      html_url: `${origin}/courses/1/assignments/9999`,
      description: '<p>全新作业正文</p>',
      updated_at: '2026-12-26T01:30:00Z',
      submission: {
        workflow_state: 'submitted',
        submitted_at: '2026-12-26T01:00:00Z',
        attachments: [{ id: 8888, display_name: '提交附件.pdf', size: 123 }],
      },
    };
    fixture.assignments.set(1, [brandNew]);
    const r04Res = await mcpClient.callTool({ name: 'refresh_assignments', arguments: {} });
    expect((r04Res.structuredContent as { total: number }).total).toBe(49);
    checkedTotal += await assertCheckpointConsistent('R04', 49, mcpClient, app);
    const r04Page = (await app.call('page', 'canvas-assignment:9999')) as {
      title: string;
      text: string;
      dueAt: string | null;
    };
    expect(r04Page.title).toBe('全新同步作业');
    expect(r04Page.text).toContain('全新作业正文');
    expect(r04Page.dueAt).toBe('2026-12-29T15:59:59Z');
    // 提交附件应同步挂载到新作业的「我的提交」子目录下
    expect(
      app
        .state()
        .items.some(
          (item) =>
            item.sourceId === 'canvas-file:8888' &&
            item.parentId === 'canvas-assignment:9999:submission',
        ),
    ).toBe(true);
    assertHostLibraryTreeValid(await app.provide['library.list']({ force: false }));

    // R05：保持 R04 数据并执行一次整课 syncCourse，两侧仍为 49 且无重复节点
    await app.call('syncCourse', 1);
    checkedTotal += await assertCheckpointConsistent('R05', 49, mcpClient, app);
    assertHostLibraryTreeValid(await app.provide['library.list']({ force: false }));

    // R06：仅刷新作业恢复原始 31 条数据；临时作业 9999 应从两侧同时移除
    fixture.assignments.set(1, structuredClone(initialCourse1));
    const r06Res = await mcpClient.callTool({ name: 'refresh_assignments', arguments: {} });
    expect((r06Res.structuredContent as { total: number }).total).toBe(79);
    const r06Mcp = await fetchAllMcpAssignments(mcpClient);
    expect(r06Mcp.items.some((item) => item.externalId === '1:9999')).toBe(false);
    checkedTotal += await assertCheckpointConsistent('R06', 79, mcpClient, app);

    // R07a：只改其中一项标题和截止
    const edited = structuredClone(initialCourse1);
    edited[0]!.name = '改名后的合成作业';
    edited[0]!.due_at = '2027-01-05T15:59:59Z';
    fixture.assignments.set(1, edited);
    await mcpClient.callTool({ name: 'refresh_assignments', arguments: {} });
    checkedTotal += await assertCheckpointConsistent('R07a', 79, mcpClient, app);
    expect(
      ((await app.call('page', 'canvas-assignment:1001')) as { dueAt: string | null }).dueAt,
    ).toBe('2027-01-05T15:59:59Z');

    // R07b：单独取消截止（due_at=null）；两侧必须精确反映空日期
    edited[0]!.due_at = null;
    fixture.assignments.set(1, edited);
    await mcpClient.callTool({ name: 'refresh_assignments', arguments: {} });
    checkedTotal += await assertCheckpointConsistent('R07b', 79, mcpClient, app);
    expect(
      ((await app.call('page', 'canvas-assignment:1001')) as { dueAt: string | null }).dueAt,
    ).toBeNull();
    // 取消截止日期的作业不应出现在任何时间区间查询结果中
    const ranged = await fetchAllMcpAssignments(mcpClient, {
      startAt: '2020-01-01T00:00:00Z',
      endAt: '2030-01-01T00:00:00Z',
    });
    expect(ranged.items.some((item) => item.externalId === '1:1001')).toBe(false);

    // R08：离线重建后端与 MCP 实例（模拟进程重启加载同库），R07b 空日期必须持久保留；断开后不能再看到旧账号内容
    await closeMcp();
    app.dispose();
    const requestCountBeforeRestart = fixture.requests.length;
    await startRuntime();
    expect(fixture.requests.length).toBe(requestCountBeforeRestart);
    checkedTotal += await assertCheckpointConsistent('R08', 79, mcpClient, app);
    expect(
      ((await app.call('page', 'canvas-assignment:1001')) as { dueAt: string | null }).dueAt,
    ).toBeNull();

    // 10 个检查点累计核验条次：79+79+79+48+49+49+79+79+79+79 = 699
    expect(checkedTotal).toBe(699);

    await app.call('disconnect');
    expect(app.state().connected).toBe(false);
    expect(app.state().items).toEqual([]);
    await expect(app.call('page', 'canvas-assignment:1001')).rejects.toThrow('连接');
  }, 15_000);
});
