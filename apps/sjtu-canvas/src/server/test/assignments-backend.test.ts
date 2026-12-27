import { serverContext, type Call } from '@dela-agent/sdk';
import { libraryEntry } from '@dela-agent/sdk/contributions';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import manifest from '../../../dela.app.json';
import type { AssignmentQueryResult, AssignmentRefreshResult } from '../../contract';
import { origin } from '../api';
import { canvas, type CanvasBackend } from '../backend';
import { markdown } from '../files';
import { tools } from '../tools';

/** 固定测试观察时刻：北京时间 2026-12-26 10:00:00（UTC+8）。 */
const FIXED_NOW_ISO = '2026-12-26T02:00:00.000Z';

const FALL_TERM = {
  id: 20261,
  name: '2026-2027 Fall',
  start_at: '2026-08-01T00:00:00Z',
  end_at: '2027-02-28T23:59:59Z',
};

const OLD_TERM = {
  id: 20252,
  name: '2025-2026 Spring',
  start_at: '2026-02-01T00:00:00Z',
  end_at: '2026-07-31T23:59:59Z',
};

const FUTURE_TERM = {
  id: 20271,
  name: '2027 Spring',
  start_at: '2027-03-01T00:00:00Z',
  end_at: '2027-07-31T23:59:59Z',
};

/** 通用宿主资料树完整性校验（复刻 Delion 宿主 contributions.ts）。 */
function assertHostLibraryTreeValid(rawEntries: unknown) {
  const entries = z.array(libraryEntry).max(100000).parse(rawEntries);
  const nodes = new Map(entries.map((item) => [item.id, item]));
  expect(nodes.size).toBe(entries.length);
  const visited = new Set<string>();
  for (const item of entries) {
    const path = new Set<string>();
    let node = item;
    while (node.parentId !== null && !visited.has(node.id)) {
      expect(path.has(node.id)).toBe(false);
      path.add(node.id);
      const parent = nodes.get(node.parentId);
      expect(parent?.kind).toBe('folder');
      node = parent!;
    }
    for (const id of path) visited.add(id);
  }
}

/** 创建带可编程 HTTP handler 的隔离宿主夹具。 */
function createHarness(
  root: string,
  handler: (url: URL, init?: RequestInit) => Response | Promise<Response>,
) {
  const credentials = new Map<string, string>();
  const storage = new Map<string, string>();
  const refreshCalls: string[] = [];
  const published = vi.fn();
  const requests: { method: string; path: string; search: string }[] = [];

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
    published,
    () => () => {},
  );

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: URL | string, init?: RequestInit) => {
      const url = new URL(input);
      if (url.origin !== origin) throw new Error('拦截到非同源请求: ' + url.origin);
      requests.push({
        method: init?.method ?? 'GET',
        path: url.pathname.replace(/^\/api\/v1\//, ''),
        search: url.search,
      });
      if (url.pathname === '/api/v1/users/self/profile') return Response.json({ id: 7 });
      return handler(url, init);
    }),
  );

  return { context, credentials, storage, refreshCalls, published, requests };
}

/** 创建指向真实后端的 MCP 内存客户端。 */
async function attachMcp(app: CanvasBackend, context: ReturnType<typeof createHarness>['context']) {
  const server = tools(app, context);
  const client = new Client({ name: 'backend-test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return {
    client,
    close: async () => {
      await Promise.all([client.close(), server.close()]);
    },
  };
}

describe('PR 1 后端边界、事务、并发与 MCP 兼容性验证', () => {
  let root: string;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(FIXED_NOW_ISO));
    root = mkdtempSync(join(tmpdir(), 'sjtu-canvas-backend-'));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
  });

  it('B09 + T2：9 门单页课程单独刷新严格仅发出 1 次名单 + 9 次作业请求，且绝不触发 notifications 刷新', async () => {
    const nineCourses = Array.from({ length: 9 }, (_, i) => ({
      id: i + 1,
      name: `课程 ${i + 1}`,
      course_code: `C${i + 1}`,
      term: FALL_TERM,
    }));
    let strictMode = false;
    const h = createHarness(root, (url) => {
      const path = url.pathname.replace(/^\/api\/v1\//, '');
      if (path === 'courses') return Response.json(nineCourses);
      if (/^courses\/\d+\/assignments$/.test(path)) return Response.json([]);
      if (!strictMode) return Response.json([]);
      throw new Error('不应请求额外接口: ' + path);
    });
    const app = await canvas(h.context);
    try {
      await app.call('connect', 'fixture-token');
      // connect 内部会先推送一次重置 sync=null，随后启动后台整课同步；必须等待最后一次 sync=null 才表示后台同步真正完成
      await vi.waitFor(() => {
        const syncEvents = h.published.mock.calls.filter(([topic]) => topic === 'sync');
        expect(syncEvents.length).toBeGreaterThanOrEqual(2);
        expect(syncEvents.at(-1)?.[1]).toBeNull();
      });
      strictMode = true;
      h.requests.length = 0;
      h.refreshCalls.length = 0;
      const result = await app.refreshAssignments();
      expect(result.targetCourses).toBe(9);
      expect(result.succeededCourses).toBe(9);
      expect(result.errors).toEqual([]);
      expect(h.requests).toHaveLength(10);
      expect(h.requests.filter((r) => r.path === 'courses')).toHaveLength(1);
      expect(h.requests.filter((r) => /^courses\/\d+\/assignments$/.test(r.path))).toHaveLength(9);
      // 绝不能调用 context.refresh('notifications') 触发公告全量轮询
      expect(h.refreshCalls).not.toContain('notifications');
    } finally {
      app.dispose();
    }
  });

  it('A01 + A19 + B04 + B06：当前学期筛选、未来/缺失学期不猜测、归档与显式 courseId/termId 兼容', async () => {
    let coursesResponse: Response | null = null;
    const h = createHarness(root, (url) => {
      const path = url.pathname.replace(/^\/api\/v1\//, '');
      if (path === 'courses') {
        if (coursesResponse) return coursesResponse;
        return Response.json([
          { id: 1, name: '高等数学（1）', course_code: 'MATH1', term: FALL_TERM },
          { id: 2, name: '高等数学（2）', course_code: 'MATH2', term: FALL_TERM },
        ]);
      }
      if (path === 'courses/1/assignments') {
        return Response.json([
          {
            id: 11,
            name: '跨年作业',
            published: true,
            due_at: '2027-01-15T15:59:59Z',
            submission: { workflow_state: 'unsubmitted' },
          },
        ]);
      }
      if (path === 'courses/2/assignments') {
        return Response.json([
          {
            id: 22,
            name: '已归档历史课作业',
            published: true,
            due_at: '2026-12-27T15:59:59Z',
            submission: { workflow_state: 'unsubmitted' },
          },
        ]);
      }
      return Response.json([]);
    });
    const app = await canvas(h.context);
    const mcp = await attachMcp(app, h.context);
    try {
      await app.call('connect', 'fixture-token');
      await app.refreshAssignments();

      // 手动向课程缓存写入一门同名历史学期课程作业，检验不按名称合并
      app.session().courses.storeCanvasCourses([
        { id: 1, name: '高等数学（1）', course_code: 'MATH1', term: FALL_TERM },
        { id: 2, name: '高等数学（2）', course_code: 'MATH2', term: FALL_TERM },
        { id: 99, name: '高等数学（1）', course_code: 'OLD_MATH', term: OLD_TERM },
      ]);
      app.session().courses.commitCourseAssignments(
        {
          id: 99,
          name: '高等数学（1）',
          code: 'OLD_MATH',
          termId: OLD_TERM.id,
          termName: OLD_TERM.name,
          termStartAt: OLD_TERM.start_at,
          termEndAt: OLD_TERM.end_at,
        },
        [
          {
            id: 9901,
            name: '去年作业',
            published: true,
            due_at: '2026-04-01T15:59:59Z',
            submission: { workflow_state: 'unsubmitted' },
          },
        ],
      );

      // 默认旧 MCP 查全部未归档（1、2、99），scope='currentTerm' 仅查当前秋季学期（1、2，含跨年作业 A15）
      const defaultRes = app.queryAssignments({});
      expect(defaultRes.total).toBe(3);
      const currentRes = app.queryAssignments({ scope: 'currentTerm' });
      expect(currentRes.total).toBe(2);
      expect(currentRes.items.some((i) => i.externalId === '99:9901')).toBe(false);
      expect(currentRes.items.some((i) => i.externalId === '1:11')).toBe(true);

      // 归档课程 2：默认查询不包含归档，显式 courseId=2 可查，scope='currentTerm'+courseId=2 取交集为空
      await app.call('archive', { id: 2, archived: true });
      expect(app.queryAssignments({}).total).toBe(2);
      expect(app.queryAssignments({ courseId: 2 }).total).toBe(1);
      expect(app.queryAssignments({ scope: 'currentTerm', courseId: 2 }).total).toBe(0);

      // list_canvas_courses 透出增量 termId
      const listCourses = await mcp.client.callTool({ name: 'list_canvas_courses', arguments: {} });
      const listed = (
        listCourses.structuredContent as { items: Array<{ id: number; termId?: number }> }
      ).items;
      expect(listed.find((c) => c.id === 1)?.termId).toBe(FALL_TERM.id);

      // A19：仅有未来学期与缺失学期课程时，禁止猜 latestTermOf，返回 ambiguous 且不退回历史
      coursesResponse = Response.json([
        { id: 201, name: '预开课', term: FUTURE_TERM },
        { id: 202, name: '无学期课', term: {} },
      ]);
      await app.session().courses.fetchActiveCourseRoster();
      const ambig = app.queryAssignments({ scope: 'currentTerm' });
      expect(ambig.scope.status).toBe('ambiguous');
      expect(ambig.scope.unverifiedTermCourseIds).toEqual([202]);
      expect(ambig.total).toBe(0);

      // B04：名单第二页失败时保留上次有效名单并标记 rosterStale=true
      let listCall = 0;
      coursesResponse = null;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: URL | string) => {
          const url = new URL(input);
          if (url.pathname === '/api/v1/courses') {
            listCall++;
            if (listCall === 1) {
              return Response.json([{ id: 201, name: '预开课', term: FUTURE_TERM }], {
                headers: { link: `<${origin}/api/v1/courses?page=2>; rel="next"` },
              });
            }
            return new Response(null, { status: 503 });
          }
          return Response.json([]);
        }),
      );
      const failedRoster = await app.refreshAssignments();
      expect(failedRoster.rosterFailed).toBe(true);
      expect(app.queryAssignments({ scope: 'currentTerm' }).scope.rosterStale).toBe(true);
      expect(app.queryAssignments({ scope: 'currentTerm' }).scope.candidateTerms[0]?.termId).toBe(
        FUTURE_TERM.id,
      );
    } finally {
      await mcp.close();
      app.dispose();
    }
  });

  it('A02 + A03 + A04 + B05：名单失败、分页中断、损坏 ID 与非法 JSON 均保留旧缓存', async () => {
    let page2Status = 200;
    let sendCorrupt = false;
    let sendInvalidJson = false;
    let course2Fail = false;

    const h = createHarness(root, (url) => {
      const path = url.pathname.replace(/^\/api\/v1\//, '');
      if (path === 'courses') {
        return Response.json([
          { id: 1, name: '课程 1', term: FALL_TERM },
          { id: 2, name: '课程 2', term: FALL_TERM },
          { id: 3, name: '课程 3', term: FALL_TERM },
        ]);
      }
      if (path === 'courses/1/assignments') {
        if (sendInvalidJson) return new Response('not-json', { status: 200 });
        if (sendCorrupt) return Response.json([{ id: 'bad-id', name: '损坏行' }]);
        if (url.searchParams.get('page') === '2') {
          if (page2Status !== 200) return new Response(null, { status: page2Status });
          return Response.json([
            {
              id: 103,
              name: '第三题',
              published: true,
              submission: { workflow_state: 'unsubmitted' },
            },
          ]);
        }
        return Response.json(
          [
            {
              id: 101,
              name: '第一题',
              published: true,
              submission: { workflow_state: 'unsubmitted' },
            },
            {
              id: 102,
              name: '第二题',
              published: true,
              submission: { workflow_state: 'unsubmitted' },
            },
          ],
          {
            headers: {
              link: `<${origin}/api/v1/courses/1/assignments?page=2&per_page=50>; rel="next"`,
            },
          },
        );
      }
      if (path === 'courses/2/assignments') {
        if (course2Fail) return new Response(null, { status: 503 });
        return Response.json([]);
      }
      if (path === 'courses/3/assignments') return Response.json([]);
      return Response.json([]);
    });

    const app = await canvas(h.context);
    try {
      await app.call('connect', 'fixture-token');
      // 首次成功建立 3 条记录（跨两页）
      const ok = await app.refreshAssignments();
      expect(ok.total).toBe(3);
      expect(ok.lastFullSyncAt).not.toBeNull();

      // A03：第二页返回 503 时必须保留原有 3 条
      page2Status = 503;
      const failPage2 = await app.refreshAssignments();
      expect(failPage2.failedCourses.map((c) => c.courseId)).toEqual([1]);
      expect(app.queryAssignments({ courseId: 1 }).total).toBe(3);

      // B05：非法 JSON 与缺 ID 损坏行均不清空旧数据
      page2Status = 200;
      sendInvalidJson = true;
      await app.refreshAssignments();
      expect(app.queryAssignments({ courseId: 1 }).total).toBe(3);

      sendInvalidJson = false;
      sendCorrupt = true;
      const corruptRes = await app.refreshAssignments();
      expect(corruptRes.failedCourses[0]?.reason).toContain('有效编号');
      expect(app.queryAssignments({ courseId: 1 }).total).toBe(3);

      // A04：无缓存课失败时记录 uncachedFailedCourses 且不更新全成功时间
      sendCorrupt = false;
      course2Fail = true;
      // 模拟删除课程 2 的缓存行
      const db = new DatabaseSync(join(root, (await app.provide.account())!, 'canvas.sqlite'));
      db.exec("DELETE FROM canvas_assignments WHERE course_id = '2'");
      db.close();
      const partial = await app.refreshAssignments();
      expect(partial.partial).toBe(true);
      expect(partial.succeededCourses).toBe(2);
      expect(partial.targetCourses).toBe(3);
      expect(partial.uncachedFailedCourses).toEqual([2]);
    } finally {
      app.dispose();
    }
  });

  it('B01：单课事务中途抛出 SQLite 错误时整课回滚，其余课程仍正常提交', async () => {
    const h = createHarness(root, (url) => {
      const path = url.pathname.replace(/^\/api\/v1\//, '');
      if (path === 'courses') {
        return Response.json([
          { id: 1, name: '故障课', term: FALL_TERM },
          { id: 2, name: '正常课', term: FALL_TERM },
        ]);
      }
      if (path === 'courses/1/assignments') {
        return Response.json([
          {
            id: 10,
            name: '旧或新作业',
            published: true,
            submission: { workflow_state: 'unsubmitted' },
          },
        ]);
      }
      if (path === 'courses/2/assignments') {
        return Response.json([
          {
            id: 20,
            name: '正常新作业',
            published: true,
            submission: { workflow_state: 'unsubmitted' },
          },
        ]);
      }
      return Response.json([]);
    });

    const app = await canvas(h.context);
    try {
      await app.call('connect', 'fixture-token');
      // 注入触发器：写课程 1 的 canvas_sources 时强制 ABORT，检验任务与目录一同回滚
      const db = new DatabaseSync(join(root, (await app.provide.account())!, 'canvas.sqlite'));
      db.exec(`CREATE TRIGGER fail_course1_source BEFORE INSERT ON canvas_sources
        WHEN NEW.course_id = 1
        BEGIN SELECT RAISE(ABORT, 'injected failure'); END;`);
      db.close();

      const res: AssignmentRefreshResult = await app.refreshAssignments();
      expect(res.succeededCourses).toBe(1);
      expect(res.failedCourses.map((c) => c.courseId)).toEqual([1]);
      // 课程 1 任务、目录、来源均必须保持回滚后的空状态
      expect(app.queryAssignments({ courseId: 1 }).total).toBe(0);
      expect(app.state().items.some((i) => i.courseId === 1 && i.kind === 'assignment')).toBe(
        false,
      );
      // 课程 2 独立提交成功
      expect(app.queryAssignments({ courseId: 2 }).total).toBe(1);
      expect(app.state().items.some((i) => i.sourceId === 'canvas-assignment:20')).toBe(true);
    } finally {
      app.dispose();
    }
  });

  it('B02 + T3 + T5：整课同步/模块占位符/迟到详情不覆盖新作业，提交附件保护课件元数据，搜索保留元数据', async () => {
    let version = 1;
    let releaseModules!: () => void;
    const modulesGate = new Promise<void>((resolve) => {
      releaseModules = resolve;
    });
    let modulesStarted!: () => void;
    const modulesStartedPromise = new Promise<void>((resolve) => {
      modulesStarted = resolve;
    });

    const h = createHarness(root, async (url) => {
      const path = url.pathname.replace(/^\/api\/v1\//, '');
      if (path === 'courses') {
        return Response.json([{ id: 1, name: '竞态课程', term: FALL_TERM }]);
      }
      if (path === 'courses/1/folders') {
        return Response.json([{ id: 10, parent_folder_id: null }]);
      }
      if (path === 'courses/1/files') {
        return Response.json([
          {
            id: 77,
            folder_id: 10,
            display_name: '课件.pdf',
            size: 1024,
            updated_at: '2026-12-20T00:00:00Z',
          },
        ]);
      }
      if (path === 'courses/1/assignments') {
        return Response.json([
          {
            id: 300,
            name: version === 1 ? '旧标题' : '最新标题',
            published: true,
            due_at: version === 1 ? '2026-12-27T15:59:59Z' : '2026-12-30T15:59:59Z',
            updated_at: version === 1 ? '2026-12-25T00:00:00Z' : '2026-12-26T02:00:00Z',
            description: version === 1 ? '<p>旧正文</p>' : '<p>最新正文</p>',
            submission: {
              workflow_state: 'submitted',
              submitted_at: '2026-12-25T12:00:00Z',
              // 故意缺少 updated_at 与 size，检验 T3 不得冲掉课件 77 的完整元数据
              attachments: [{ id: 77, display_name: '课件.pdf' }],
            },
          },
        ]);
      }
      if (path === 'courses/1/discussion_topics') return Response.json([]);
      if (path === 'courses/1/modules') {
        modulesStarted();
        await modulesGate;
        return Response.json([{ id: 6, name: '模块一' }]);
      }
      if (path === 'courses/1/modules/6/items') {
        return Response.json([
          { id: 101, type: 'Assignment', content_id: 300, title: '模块里的作业引用' },
        ]);
      }
      return Response.json([]);
    });

    const app = await canvas(h.context);
    const mcp = await attachMcp(app, h.context);
    try {
      await app.call('connect', 'fixture-token');
      // 启动整课同步并停在 modules 分支
      const syncPromise = app.session().courses.syncCanvasCourse(1);
      await modulesStartedPromise;

      // 在 syncCourse 尚未结束前，单独刷新作业提交 V2
      version = 2;
      await app.refreshAssignments();

      // 放行 modules 完成整课收尾
      releaseModules();
      await syncPromise;

      // B02：最终标题、截止日期、正文必须保留 V2，绝不能被模块占位符或旧内存覆写
      const page = (await app.call('page', 'canvas-assignment:300')) as {
        title: string;
        text: string;
        dueAt: string | null;
      };
      expect(page.title).toBe('最新标题');
      expect(page.text).toContain('最新正文');
      expect(page.dueAt).toBe('2026-12-30T15:59:59Z');

      // T3：课件 77 的 size 与 updatedAt 必须完好无损
      const fileSource = app.session().courses.getSource('canvas-file:77');
      expect(fileSource.size).toBe(1024);
      expect(fileSource.updatedAt).toBe('2026-12-20T00:00:00Z');

      // T5：search_canvas_sources 必须保留主作业节点的 dueAt 与 statusLabel，不被模块引用覆盖
      const search = await mcp.client.callTool({
        name: 'search_canvas_sources',
        arguments: { kind: 'assignment' },
      });
      const hit = (search.structuredContent as { items: Array<Record<string, unknown>> }).items[0]!;
      expect(hit.dueAt).toBe('2026-12-30T15:59:59Z');
      expect(hit.statusLabel).toBe('已提交');
    } finally {
      await mcp.close();
      app.dispose();
    }
  });

  it('A10：并发 refreshAssignments 与 syncCanvasCourse 共享同一在途作业分页请求', async () => {
    let releaseAssignments!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseAssignments = resolve;
    });
    const h = createHarness(root, async (url) => {
      const path = url.pathname.replace(/^\/api\/v1\//, '');
      if (path === 'courses') return Response.json([{ id: 1, name: '并发课', term: FALL_TERM }]);
      if (path === 'courses/1/assignments') {
        await gate;
        return Response.json([
          {
            id: 1,
            name: '并发作业',
            published: true,
            submission: { workflow_state: 'unsubmitted' },
          },
        ]);
      }
      return Response.json([]);
    });
    const app = await canvas(h.context);
    try {
      await app.call('connect', 'fixture-token');
      h.requests.length = 0;
      const p1 = app.session().refreshCourseAssignments(1);
      const p2 = app.session().refreshCourseAssignments(1);
      const p3 = app.session().courses.syncCanvasCourse(1);
      await Promise.resolve();
      releaseAssignments();
      await Promise.all([p1, p2, p3]);
      // 同一课程的三路重叠触发必须只发 1 次 assignments 请求
      expect(h.requests.filter((r) => r.path === 'courses/1/assignments')).toHaveLength(1);
    } finally {
      app.dispose();
    }
  });

  it('T1 + B03：全新活动课无目录记录时仍通过宿主 library.list 校验，且不伪造整课 syncedAt', async () => {
    const h = createHarness(root, (url) => {
      const path = url.pathname.replace(/^\/api\/v1\//, '');
      if (path === 'courses') {
        return Response.json([{ id: 55, name: '新增活动课', term: FALL_TERM }]);
      }
      if (path === 'courses/55/assignments') {
        return Response.json([
          {
            id: 5501,
            name: '新课首份作业',
            published: true,
            due_at: '2026-12-28T15:59:59Z',
            description: '<p>新课正文</p>',
            submission: { workflow_state: 'unsubmitted' },
          },
        ]);
      }
      return Response.json([]);
    });
    const app = await canvas(h.context);
    try {
      await app.call('connect', 'fixture-token');
      // 模拟删除课程 55 的 canvas_courses 行，还原「新活动课尚未入库」场景
      const db = new DatabaseSync(join(root, (await app.provide.account())!, 'canvas.sqlite'));
      db.exec('DELETE FROM canvas_courses WHERE id = 55');
      db.close();

      await app.refreshAssignments();
      const courseRow = app.state().courses.find((c) => c.id === 55);
      expect(courseRow).toBeDefined();
      expect(courseRow!.syncedAt).toBeNull();
      // 必须通过宿主严格资料树校验（parentId 均存在且为 folder）
      assertHostLibraryTreeValid(await app.provide['library.list']({ force: false }));
      // 详情立即可读
      expect(
        ((await app.call('page', 'canvas-assignment:5501')) as { text: string }).text,
      ).toContain('新课正文');
    } finally {
      app.dispose();
    }
  });

  it('T4 + A11：进行中的刷新在断开或销毁会话时安全中止，不报 database is not open', async () => {
    let abortObserved = false;
    let blockAssignments = false;
    const h = createHarness(root, (url, init) => {
      const path = url.pathname.replace(/^\/api\/v1\//, '');
      if (path === 'courses') return Response.json([{ id: 1, name: '课程 1', term: FALL_TERM }]);
      if (path === 'courses/1/assignments' && blockAssignments) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            abortObserved = true;
            reject(new DOMException('aborted', 'AbortError'));
          });
        });
      }
      return Response.json([]);
    });
    const app = await canvas(h.context);
    await app.call('connect', 'fixture-token');
    await vi.waitFor(() => expect(h.published).toHaveBeenCalledWith('sync', null));
    blockAssignments = true;
    const pending = app.session().refreshCourseAssignments(1);
    await Promise.resolve();
    app.dispose();
    await expect(pending).rejects.toThrow();
    expect(abortObserved).toBe(true);
  });

  it('B02b：迟到的 readCanvasPage 详情回填不得覆盖并发写入的新版本作业', async () => {
    let releaseDetail!: () => void;
    const detailGate = new Promise<void>((resolve) => {
      releaseDetail = resolve;
    });
    let detailStarted!: () => void;
    const detailStartedPromise = new Promise<void>((resolve) => {
      detailStarted = resolve;
    });
    let version = 1;

    const h = createHarness(root, async (url) => {
      const path = url.pathname.replace(/^\/api\/v1\//, '');
      if (path === 'courses')
        return Response.json([{ id: 1, name: '详情竞态课', term: FALL_TERM }]);
      if (path === 'courses/1/assignments/400') {
        detailStarted();
        await detailGate;
        return Response.json({
          id: 400,
          name: '迟到旧标题',
          description: '<p>迟到旧正文</p>',
          due_at: '2026-12-27T15:59:59Z',
          updated_at: '2026-12-25T00:00:00Z',
        });
      }
      if (path === 'courses/1/assignments') {
        return Response.json([
          {
            id: 400,
            name: version === 1 ? '旧标题' : '新版标题',
            published: true,
            description: version === 1 ? '<p>旧</p>' : '<p>新版正文</p>',
            due_at: version === 1 ? '2026-12-27T15:59:59Z' : null,
            updated_at: '2026-12-26T02:00:00Z',
            submission: { workflow_state: 'unsubmitted' },
          },
        ]);
      }
      return Response.json([]);
    });

    const app = await canvas(h.context);
    try {
      await app.call('connect', 'fixture-token');
      await vi.waitFor(() => expect(h.published).toHaveBeenCalledWith('sync', null));
      const account = (await app.provide.account())!;
      // 模拟一个缺少 html 正文的占位来源，触发 readCanvasPage 发起远端详情请求
      const db = new DatabaseSync(join(root, account, 'canvas.sqlite'));
      db.prepare('INSERT OR REPLACE INTO canvas_sources VALUES (?, ?, ?)').run(
        'canvas-assignment:400',
        1,
        JSON.stringify({
          id: 'canvas-assignment:400',
          courseId: 1,
          title: '旧占位',
          kind: 'assignment',
          updatedAt: '2026-12-25T00:00:00Z',
        }),
      );
      db.close();

      const lateRead = app.session().courses.readCanvasPage('canvas-assignment:400');
      await detailStartedPromise;

      // 在详情请求尚未返回前，独立作业刷新写入新版标题、正文与显式空截止
      version = 2;
      await app.refreshAssignments();

      releaseDetail();
      const result = await lateRead;
      expect(result.title).toBe('新版标题');
      expect(result.text).toContain('新版正文');
      expect(result.dueAt).toBeNull();
    } finally {
      app.dispose();
    }
  });

  it('T5b：作业从 published=true 变为 published=false 时应从当前列表移除', async () => {
    let published = true;
    const h = createHarness(root, (url) => {
      const path = url.pathname.replace(/^\/api\/v1\//, '');
      if (path === 'courses') return Response.json([{ id: 1, name: '课程 1', term: FALL_TERM }]);
      if (path === 'courses/1/assignments') {
        return Response.json([
          {
            id: 700,
            name: '可撤回作业',
            published,
            submission: { workflow_state: 'unsubmitted' },
          },
        ]);
      }
      return Response.json([]);
    });
    const app = await canvas(h.context);
    try {
      await app.call('connect', 'fixture-token');
      await app.refreshAssignments();
      expect(app.queryAssignments({}).total).toBe(1);
      published = false;
      await app.refreshAssignments();
      expect(app.queryAssignments({}).total).toBe(0);
      expect(app.state().items.some((i) => i.sourceId === 'canvas-assignment:700')).toBe(false);
    } finally {
      app.dispose();
    }
  });

  it('B10：独立子进程退出时分别观测 exit 与 close 事件，不因超时挂死', async () => {
    const child = spawn(
      process.execPath,
      ['-e', 'process.stdin.resume(); process.stdin.on("end", () => process.exit(0));'],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    let exitedAt: number | null = null;
    let closedAt: number | null = null;
    const done = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('子进程退出或管道关闭超时')), 5000);
      child.once('exit', () => {
        exitedAt = Date.now();
      });
      child.once('close', () => {
        closedAt = Date.now();
        clearTimeout(timer);
        resolve();
      });
      child.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    child.stdin.end();
    await done;
    expect(exitedAt).not.toBeNull();
    expect(closedAt).not.toBeNull();
  });

  it('B03：兼容仅含旧版 canvas_assignments（带 bodyHtml、缺 canvas_sources）的历史库', async () => {
    const h = createHarness(root, (url) => {
      const path = url.pathname.replace(/^\/api\/v1\//, '');
      if (path === 'courses') return Response.json([{ id: 1, name: '旧库课', term: FALL_TERM }]);
      return Response.json([]);
    });
    const app = await canvas(h.context);
    try {
      await app.call('connect', 'fixture-token');
      const account = (await app.provide.account())!;
      const dbPath = join(root, account, 'canvas.sqlite');
      mkdirSync(join(root, account), { recursive: true });
      const db = new DatabaseSync(dbPath);
      db.prepare('INSERT OR REPLACE INTO canvas_assignments VALUES (?, ?, ?, ?)').run(
        '1',
        '旧库课',
        '2026-12-20T00:00:00Z',
        JSON.stringify([
          {
            externalId: '1:888',
            title: '历史遗留作业',
            time: { kind: 'due', at: '2026-12-29T15:59:59Z' },
            status: 'open',
            statusLabel: '未完成',
            completedAt: null,
            bodyHtml: '<p>旧库保留的正文</p>',
            createdAt: '2026-12-01T00:00:00Z',
          },
        ]),
      );
      db.exec("DELETE FROM canvas_sources WHERE id = 'canvas-assignment:888'");
      db.close();

      // 列表查询绝不泄露 bodyHtml
      const q: AssignmentQueryResult = app.queryAssignments({ courseId: 1 });
      expect(q.total).toBe(1);
      expect('bodyHtml' in q.items[0]!).toBe(false);
      // 详情读取自动回退到旧任务正文，不报错
      const page = (await app.call('page', 'canvas-assignment:888')) as {
        title: string;
        text: string;
        dueAt: string | null;
      };
      expect(page.title).toBe('历史遗留作业');
      expect(page.text).toContain('旧库保留的正文');
      expect(page.dueAt).toBe('2026-12-29T15:59:59Z');
    } finally {
      app.dispose();
    }
  });

  it('A02 + B04：无缓存时名单失败明确报错且不报零作业，空名单与范围切换不继承旧全成功时间', async () => {
    let rosterMode: 'normal' | 'fail' | 'empty' = 'fail';
    const h = createHarness(root, (url) => {
      const path = url.pathname.replace(/^\/api\/v1\//, '');
      if (path === 'courses') {
        if (rosterMode === 'fail') return new Response(null, { status: 503 });
        if (rosterMode === 'empty') return Response.json([]);
        return Response.json([
          { id: 1, name: '课程 1', term: FALL_TERM },
          { id: 2, name: '课程 2', term: FALL_TERM },
        ]);
      }
      if (path === 'courses/1/assignments') {
        return Response.json([
          {
            id: 101,
            name: '作业 1',
            published: true,
            submission: { workflow_state: 'unsubmitted' },
          },
        ]);
      }
      if (path === 'courses/2/assignments') return Response.json([]);
      return Response.json([]);
    });

    const app = await canvas(h.context);
    try {
      // connect 阶段先返回正常课程列表完成建库，随后模拟无作业缓存时的名单失败
      rosterMode = 'normal';
      await app.call('connect', 'fixture-token');
      await vi.waitFor(() => {
        const syncEvents = h.published.mock.calls.filter(([topic]) => topic === 'sync');
        expect(syncEvents.length).toBeGreaterThanOrEqual(2);
        expect(syncEvents.at(-1)?.[1]).toBeNull();
      });
      // 清空作业缓存与旧元数据，模拟「尚无缓存且首次名单请求失败」（A02）
      const account = (await app.provide.account())!;
      const db = new DatabaseSync(join(root, account, 'canvas.sqlite'));
      db.exec('DELETE FROM canvas_assignments');
      db.exec("DELETE FROM canvas_settings WHERE key = 'canvas-assignments-meta:v1'");
      db.close();

      rosterMode = 'fail';
      const failed = await app.refreshAssignments();
      expect(failed.rosterFailed).toBe(true);
      expect(failed.scopeStatus).toBe('unconfirmed');
      expect(failed.errors.length).toBeGreaterThan(0);
      expect(failed.lastFullSyncAt).toBeNull();

      // 名单成功返回空数组时，范围状态明确为 empty_roster（与失败区分）
      rosterMode = 'empty';
      const emptyRes = await app.refreshAssignments();
      expect(emptyRes.rosterFailed).toBe(false);
      expect(emptyRes.scopeStatus).toBe('empty_roster');
      expect(emptyRes.targetCourses).toBe(0);

      // 恢复正常名单 [1, 2] 并建立全成功时间，随后归档课程 2 使范围变为 [1]
      rosterMode = 'normal';
      const ok = await app.refreshAssignments();
      expect(ok.lastFullSyncAt).not.toBeNull();
      expect(app.queryAssignments({ scope: 'currentTerm' }).scope.lastFullSyncAt).not.toBeNull();

      await app.call('archive', { id: 2, archived: true });
      // 范围变更后不得沿用原 [1, 2] 集合的 lastFullSyncAt（B04）
      expect(app.queryAssignments({ scope: 'currentTerm' }).scope.targetCourseIds).toEqual([1]);
      expect(app.queryAssignments({ scope: 'currentTerm' }).scope.lastFullSyncAt).toBeNull();
    } finally {
      app.dispose();
    }
  });

  it('A03 完整流程：两页 3 条在第二页失败时保留 3 条与原成功时间，后续完整空数组才清空并确认', async () => {
    let mode: 'two-pages' | 'page2-fail' | 'empty' = 'two-pages';
    const h = createHarness(root, (url) => {
      const path = url.pathname.replace(/^\/api\/v1\//, '');
      if (path === 'courses') return Response.json([{ id: 1, name: '课程 1', term: FALL_TERM }]);
      if (path === 'courses/1/assignments') {
        if (mode === 'empty') return Response.json([]);
        if (url.searchParams.get('page') === '2') {
          if (mode === 'page2-fail') return new Response(null, { status: 503 });
          return Response.json([
            {
              id: 103,
              name: '第三题',
              published: true,
              submission: { workflow_state: 'unsubmitted' },
            },
          ]);
        }
        return Response.json(
          [
            {
              id: 101,
              name: '第一题',
              published: true,
              submission: { workflow_state: 'unsubmitted' },
            },
            {
              id: 102,
              name: '第二题',
              published: true,
              submission: { workflow_state: 'unsubmitted' },
            },
          ],
          {
            headers: {
              link: `<${origin}/api/v1/courses/1/assignments?page=2&per_page=50>; rel="next"`,
            },
          },
        );
      }
      return Response.json([]);
    });

    const app = await canvas(h.context);
    try {
      await app.call('connect', 'fixture-token');
      await vi.waitFor(() => {
        const syncEvents = h.published.mock.calls.filter(([topic]) => topic === 'sync');
        expect(syncEvents.length).toBeGreaterThanOrEqual(2);
        expect(syncEvents.at(-1)?.[1]).toBeNull();
      });

      await app.refreshAssignments();
      const firstCov = app
        .queryAssignments({ scope: 'currentTerm' })
        .scope.courses.find((c) => c.courseId === 1)!;
      expect(firstCov.cachedCount).toBe(3);
      expect(firstCov.emptyConfirmed).toBe(false);
      expect(firstCov.lastSuccessAt).not.toBeNull();

      // 推进时钟后模拟第二页失败：原 3 条与原 lastSuccessAt 必须原样保留
      vi.setSystemTime(new Date('2026-12-26T02:05:00.000Z'));
      mode = 'page2-fail';
      await app.refreshAssignments();
      const failedCov = app
        .queryAssignments({ scope: 'currentTerm' })
        .scope.courses.find((c) => c.courseId === 1)!;
      expect(failedCov.cachedCount).toBe(3);
      expect(failedCov.lastSuccessAt).toBe(firstCov.lastSuccessAt);
      expect(failedCov.lastError).toContain('503');

      // 随后服务端完整返回空数组：清除 3 条并标记 emptyConfirmed=true
      vi.setSystemTime(new Date('2026-12-26T02:10:00.000Z'));
      mode = 'empty';
      await app.refreshAssignments();
      const clearedCov = app
        .queryAssignments({ scope: 'currentTerm' })
        .scope.courses.find((c) => c.courseId === 1)!;
      expect(clearedCov.cachedCount).toBe(0);
      expect(clearedCov.emptyConfirmed).toBe(true);
      expect(clearedCov.lastError).toBeNull();
      expect(app.queryAssignments({ courseId: 1 }).total).toBe(0);
      expect(app.state().items.some((i) => i.courseId === 1 && i.kind === 'assignment')).toBe(
        false,
      );
    } finally {
      app.dispose();
    }
  });

  it('A11 账号切换隔离：从账号 A 切到账号 B 看不到 A 的缓存，切回 A 可离线恢复', async () => {
    let activeUserId = 7;
    const h = createHarness(root, (url) => {
      const path = url.pathname.replace(/^\/api\/v1\//, '');
      if (path === 'courses') {
        return Response.json(
          activeUserId === 7
            ? [{ id: 1, name: 'A 的课程', term: FALL_TERM }]
            : [{ id: 2, name: 'B 的课程', term: FALL_TERM }],
        );
      }
      if (path === 'courses/1/assignments') {
        return Response.json([
          {
            id: 1001,
            name: 'A 的作业',
            published: true,
            submission: { workflow_state: 'unsubmitted' },
          },
        ]);
      }
      if (path === 'courses/2/assignments') return Response.json([]);
      return Response.json([]);
    });

    // 覆盖 fetch 的 profile 响应，模拟真实切换不同 Canvas 用户
    const origFetch = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: URL | string, init?: RequestInit) => {
        const url = new URL(input);
        if (url.pathname === '/api/v1/users/self/profile') {
          return Response.json({ id: activeUserId });
        }
        return origFetch(input, init);
      }),
    );

    const app = await canvas(h.context);
    try {
      await app.call('connect', 'token-a');
      await app.refreshAssignments();
      expect(app.queryAssignments({}).total).toBe(1);
      expect(app.queryAssignments({}).items[0]?.title).toBe('A 的作业');

      // 切换至账号 B，不得看到账号 A 的任何课程或作业
      activeUserId = 8;
      await app.call('connect', 'token-b');
      expect(app.queryAssignments({}).total).toBe(0);
      expect(app.state().courses.map((c) => c.id)).toEqual([2]);

      // 切回账号 A，原有本地缓存应可完整恢复
      activeUserId = 7;
      await app.call('connect', 'token-a-renewed');
      expect(app.queryAssignments({}).total).toBe(1);
      expect(app.queryAssignments({}).items[0]?.title).toBe('A 的作业');
    } finally {
      app.dispose();
    }
  });

  it('A12 + A17 + A18：超 50 条多页去重、同秒排序稳定、补交保留双 ID、测验只出现一次、空数组与 403/503 区分', async () => {
    const sameDue = '2026-12-28T15:59:59Z';
    const page1 = Array.from({ length: 30 }, (_, i) => ({
      id: 1000 + i + 1,
      name: i < 2 ? '补交/更正同名作业' : i === 2 ? '在线测验' : `作业 ${i + 1}`,
      published: true,
      due_at: i < 5 ? sameDue : `2026-12-${String(28 + (i % 3)).padStart(2, '0')}T15:59:59Z`,
      submission_types: i === 2 ? ['online_quiz'] : ['online_upload'],
      is_quiz_assignment: i === 2,
      submission: { workflow_state: 'unsubmitted' },
    }));
    const page2 = Array.from({ length: 25 }, (_, i) => ({
      id: 1031 + i,
      name: `作业 ${31 + i}`,
      published: true,
      due_at: sameDue,
      submission: { workflow_state: 'unsubmitted' },
    }));

    const h = createHarness(root, (url) => {
      const path = url.pathname.replace(/^\/api\/v1\//, '');
      if (path === 'courses') {
        return Response.json([
          { id: 1, name: '大课', term: FALL_TERM },
          { id: 2, name: '空课', term: FALL_TERM },
          { id: 3, name: '无权限课', term: FALL_TERM },
          { id: 4, name: '故障课', term: FALL_TERM },
        ]);
      }
      if (path === 'courses/1/assignments') {
        if (url.searchParams.get('page') === '2') return Response.json(page2);
        return Response.json(page1, {
          headers: {
            link: `<${origin}/api/v1/courses/1/assignments?page=2&per_page=50>; rel="next"`,
          },
        });
      }
      if (path === 'courses/2/assignments') return Response.json([]);
      if (path === 'courses/3/assignments') return new Response(null, { status: 403 });
      if (path === 'courses/4/assignments') return new Response(null, { status: 503 });
      if (path === 'courses/1/modules') return Response.json([{ id: 10, name: '模块' }]);
      if (path === 'courses/1/modules/10/items') {
        return Response.json([
          { id: 501, type: 'Assignment', content_id: 1003, title: '测验模块引用' },
        ]);
      }
      return Response.json([]);
    });

    const app = await canvas(h.context);
    const mcp = await attachMcp(app, h.context);
    try {
      await app.call('connect', 'fixture-token');
      await vi.waitFor(() => {
        const syncEvents = h.published.mock.calls.filter(([topic]) => topic === 'sync');
        expect(syncEvents.length).toBeGreaterThanOrEqual(2);
        expect(syncEvents.at(-1)?.[1]).toBeNull();
      });

      const refreshed = await app.refreshAssignments();
      expect(refreshed.total).toBe(55);
      expect(refreshed.succeededCourses).toBe(2);
      expect(refreshed.failedCourses.map((c) => c.courseId).sort()).toEqual([3, 4]);

      // 通过 MCP 分页拉取全量 55 项（30 + 25），验证无重复、无遗漏、确定性顺序
      const p1 = (
        await mcp.client.callTool({
          name: 'query_assignments',
          arguments: { offset: 0, limit: 30 },
        })
      ).structuredContent as AssignmentQueryResult;
      const p2 = (
        await mcp.client.callTool({
          name: 'query_assignments',
          arguments: { offset: p1.nextOffset!, limit: 30 },
        })
      ).structuredContent as AssignmentQueryResult;
      const merged = [...p1.items, ...p2.items];
      expect(p1.total).toBe(55);
      expect(p1.items).toHaveLength(30);
      expect(p2.items).toHaveLength(25);
      expect(p2.nextOffset).toBeNull();
      expect(new Set(merged.map((i) => i.externalId)).size).toBe(55);

      // A17：同名同截止的补交/更正双 ID 均保留；A18：测验只出现一次
      expect(merged.filter((i) => i.title === '补交/更正同名作业')).toHaveLength(2);
      expect(merged.filter((i) => i.externalId === '1:1003')).toHaveLength(1);

      // A18：空数组（emptyConfirmed=true）、403、503 各自清晰区分
      const covById = new Map(p1.scope.courses.map((c) => [c.courseId, c]));
      expect(covById.get(2)?.emptyConfirmed).toBe(true);
      expect(covById.get(2)?.lastError).toBeNull();
      expect(covById.get(3)?.lastError).toContain('403');
      expect(covById.get(4)?.lastError).toContain('503');
    } finally {
      await mcp.close();
      app.dispose();
    }
  });

  it('A19 无时间窗学期规则：唯一无日期学期自动选中，并存两个无日期学期时标 ambiguous 不猜最新', async () => {
    const undatedA = { id: 301, name: '2026-2027 Fall', start_at: null, end_at: null };
    const undatedB = { id: 302, name: '2026-2027 Spring', start_at: null, end_at: null };
    let roster: unknown[] = [{ id: 1, name: '课程 1', term: undatedA }];

    const h = createHarness(root, (url) => {
      const path = url.pathname.replace(/^\/api\/v1\//, '');
      if (path === 'courses') return Response.json(roster);
      return Response.json([]);
    });
    const app = await canvas(h.context);
    try {
      await app.call('connect', 'fixture-token');
      await app.session().courses.fetchActiveCourseRoster();
      const single = app.queryAssignments({ scope: 'currentTerm' });
      expect(single.scope.status).toBe('confirmed');
      expect(single.scope.selectedTermId).toBe(301);

      // 并存两个均无 start_at/end_at 的学期时，不得借 latestTermOf 自动猜测
      roster = [
        { id: 1, name: '课程 1', term: undatedA },
        { id: 2, name: '课程 2', term: undatedB },
      ];
      await app.session().courses.fetchActiveCourseRoster();
      const dual = app.queryAssignments({ scope: 'currentTerm' });
      expect(dual.scope.status).toBe('ambiguous');
      expect(dual.scope.targetCourseIds).toEqual([]);
      expect(dual.scope.candidateTerms.map((t) => t.termId).sort()).toEqual([301, 302]);
    } finally {
      app.dispose();
    }
  });

  it('B05 扩展：401/403/429 与重复 ID 内容冲突均保留旧缓存，失败换令牌保留旧连接', async () => {
    let forcedStatus: number | null = null;
    let sendConflict = false;
    let denyCourses = false;

    const h = createHarness(root, (url) => {
      const path = url.pathname.replace(/^\/api\/v1\//, '');
      if (path === 'courses') {
        return denyCourses
          ? new Response(null, { status: 401 })
          : Response.json([{ id: 1, name: '课程 1', term: FALL_TERM }]);
      }
      if (path === 'courses/1/assignments') {
        if (forcedStatus) return new Response(null, { status: forcedStatus });
        if (sendConflict) {
          return Response.json([
            {
              id: 10,
              name: '冲突版本 A',
              published: true,
              submission: { workflow_state: 'unsubmitted' },
            },
            {
              id: 10,
              name: '冲突版本 B',
              published: true,
              submission: { workflow_state: 'unsubmitted' },
            },
          ]);
        }
        return Response.json([
          {
            id: 10,
            name: '正常作业',
            published: true,
            submission: { workflow_state: 'unsubmitted' },
          },
        ]);
      }
      return Response.json([]);
    });

    const app = await canvas(h.context);
    try {
      await app.call('connect', 'good-token');
      await app.refreshAssignments();
      expect(app.queryAssignments({ courseId: 1 }).total).toBe(1);

      for (const status of [401, 403, 429]) {
        forcedStatus = status;
        const res = await app.refreshAssignments();
        expect(res.errors[0]).toContain(String(status));
        expect(app.queryAssignments({ courseId: 1 }).total).toBe(1);
      }

      forcedStatus = null;
      sendConflict = true;
      const conflictRes = await app.refreshAssignments();
      expect(conflictRes.errors[0]).toContain('冲突');
      expect(app.queryAssignments({ courseId: 1 }).items[0]?.title).toBe('正常作业');

      // 更换令牌返回 401 时必须保留原有效连接与本地缓存
      sendConflict = false;
      denyCourses = true;
      await expect(app.call('connect', 'bad-token')).rejects.toThrow('401');
      expect(app.state().connected).toBe(true);
      expect(app.queryAssignments({ courseId: 1 }).total).toBe(1);
      expect(h.credentials.get('canvas')).toContain('good-token');
    } finally {
      app.dispose();
    }
  });

  it('B06 + IPC：起止端点相等、completed 三态（unknown 不入 false）及 IPC 异步刷新与 MCP 一致', async () => {
    const exactDue = '2026-12-28T15:59:59Z';
    const h = createHarness(root, (url) => {
      const path = url.pathname.replace(/^\/api\/v1\//, '');
      if (path === 'courses') return Response.json([{ id: 1, name: '课程 1', term: FALL_TERM }]);
      if (path === 'courses/1/assignments') {
        return Response.json([
          {
            id: 1,
            name: '未完成',
            published: true,
            due_at: exactDue,
            submission: { workflow_state: 'unsubmitted' },
          },
          {
            id: 2,
            name: '已完成',
            published: true,
            due_at: exactDue,
            submission: { workflow_state: 'submitted', submitted_at: '2026-12-26T00:00:00Z' },
          },
          { id: 3, name: '待确认', published: true, due_at: exactDue, submission: null },
        ]);
      }
      return Response.json([]);
    });

    const app = await canvas(h.context);
    const mcp = await attachMcp(app, h.context);
    try {
      await app.call('connect', 'fixture-token');
      // 通过页面 IPC 发起后台作业刷新，验证推送 assignmentsSync 进度并最终复位为 null
      await app.call('assignmentsRefresh');
      await vi.waitFor(() => {
        const events = h.published.mock.calls.filter(([topic]) => topic === 'assignmentsSync');
        expect(events.length).toBeGreaterThanOrEqual(2);
        expect(events.at(-1)?.[1]).toBeNull();
      });
      expect(await app.call('assignmentsSyncStatus')).toBeNull();

      // 起止端点相等（包含端点）
      const exact = app.queryAssignments({ startAt: exactDue, endAt: exactDue });
      expect(exact.total).toBe(3);

      // completed 三态：false 仅返回 open（排除 unknown），true 仅返回 done，省略返回全部 3 项
      const onlyOpen = app.queryAssignments({ completed: false });
      const onlyDone = app.queryAssignments({ completed: true });
      expect(onlyOpen.items.map((i) => i.externalId)).toEqual(['1:1']);
      expect(onlyDone.items.map((i) => i.externalId)).toEqual(['1:2']);
      expect(app.queryAssignments({}).total).toBe(3);

      // 页面 IPC assignmentsQuery 与 MCP query_assignments 结果完全一致
      const ipcQuery = (await app.call('assignmentsQuery', {
        scope: 'currentTerm',
      })) as AssignmentQueryResult;
      const mcpQuery = (
        await mcp.client.callTool({
          name: 'query_assignments',
          arguments: { scope: 'currentTerm' },
        })
      ).structuredContent as AssignmentQueryResult;
      expect(ipcQuery.items.map((i) => i.externalId)).toEqual(
        mcpQuery.items.map((i) => i.externalId),
      );
      expect(ipcQuery.total).toBe(mcpQuery.total);
    } finally {
      await mcp.close();
      app.dispose();
    }
  });

  it('T3 完整磁盘验证：课件落盘进入 library.references() 后，稀疏提交附件刷新不得使其消失', async () => {
    const storageUrl = 'https://files.s3.jcloud.sjtu.edu.cn/content?signature=t3-fixture';
    const filePayload = '%PDF-1.7';

    const h = createHarness(root, (url) => {
      const path = url.pathname.replace(/^\/api\/v1\//, '');
      if (path === 'courses') return Response.json([{ id: 1, name: '课件课', term: FALL_TERM }]);
      if (path === 'courses/1/folders') {
        return Response.json([{ id: 10, parent_folder_id: null }]);
      }
      if (path === 'courses/1/files') {
        return Response.json([
          {
            id: 77,
            folder_id: 10,
            display_name: '实验讲义.pdf',
            size: filePayload.length,
            updated_at: '2026-12-20T00:00:00Z',
          },
        ]);
      }
      if (path === 'files/77') {
        return Response.json({
          id: 77,
          display_name: '实验讲义.pdf',
          size: filePayload.length,
          updated_at: '2026-12-20T00:00:00Z',
          url: `${origin}/courses/1/files/77/download`,
        });
      }
      if (url.pathname === '/courses/1/files/77/download') {
        return new Response(null, { status: 302, headers: { location: storageUrl } });
      }
      if (path === 'courses/1/assignments') {
        return Response.json([
          {
            id: 7701,
            name: '提交了同名课件的作业',
            published: true,
            submission: {
              workflow_state: 'submitted',
              submitted_at: '2026-12-25T10:00:00Z',
              // 刻意省略 size 与 updated_at，验证合并写策略不会冲掉课件缓存哈希键
              attachments: [{ id: 77, display_name: '实验讲义.pdf' }],
            },
          },
        ]);
      }
      return Response.json([]);
    });

    // 必须在 createHarness 之后捕获 stub 后的 fetch，杜绝向真实 Canvas 发起网络请求
    const harnessFetch = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: URL | string, init?: RequestInit) => {
        const url = new URL(input);
        if (url.href === storageUrl) return new Response(filePayload);
        return harnessFetch(input, init);
      }),
    );

    const app = await canvas(h.context);
    try {
      await app.call('connect', 'fixture-token');
      await vi.waitFor(() => {
        const syncEvents = h.published.mock.calls.filter(([topic]) => topic === 'sync');
        expect(syncEvents.length).toBeGreaterThanOrEqual(2);
        expect(syncEvents.at(-1)?.[1]).toBeNull();
      });

      // 触发课件真实落盘并确认进入 @ 候选引用
      const { courses, files } = app.session();
      await files.read(courses.getSource('canvas-file:77'));
      const beforeRefs = await app.provide['library.references']();
      expect(beforeRefs).toHaveLength(1);
      expect(beforeRefs[0]?.title).toContain('实验讲义.pdf');

      // 执行包含稀疏附件 77 的单独作业刷新后，@ 候选引用必须依然命中
      await app.refreshAssignments();
      const afterRefs = await app.provide['library.references']();
      expect(afterRefs).toHaveLength(1);
      expect(afterRefs[0]?.title).toContain('实验讲义.pdf');
    } finally {
      app.dispose();
    }
  });

  it('Markdown 转换回归：无全局 document 环境（对应打包版 server.cjs）下仍可完整转换富文本与安全清洗', () => {
    // 确认测试进程中确实不存在浏览器 document 对象
    const hadDocument = 'document' in globalThis;
    const savedDocument = (globalThis as { document?: unknown }).document;
    if (hadDocument) delete (globalThis as { document?: unknown }).document;
    try {
      const md = markdown({
        title: '作业 4（10.8-10.15）',
        url: `${origin}/courses/1/assignments/4`,
        text: [
          '<h2>要求</h2>',
          '<p>请阅读 <strong>讲义</strong> 和 <em>附录</em>，代码 <code>a &lt; b</code>。<br/>第二行</p>',
          '<ul><li>项目一</li><li>项目二</li></ul>',
          '<ol start="3"><li>第三步</li><li>第四步</li></ol>',
          '<blockquote><p>引用内容</p></blockquote>',
          '<pre><code>console.log(1)\nconsole.log(2)</code></pre>',
          '<hr/>',
          '<p><a href="/courses/1/files/77">下载课件</a> <a href="javascript:alert(1)">危险链接</a></p>',
          '<p><img src="https://oc.sjtu.edu.cn/img.png" alt="示意图"/></p>',
          '<script>badScript()</script><style>.bad{}</style><!-- 注释 -->',
        ].join(''),
      });
      expect(md).toContain('# 作业 4（10.8-10.15）');
      expect(md).toContain(`${origin}/courses/1/assignments/4`);
      expect(md).toContain('要求');
      expect(md).toContain('**讲义**');
      expect(md).toContain('_附录_');
      expect(md).toContain('`a < b`');
      expect(md).toContain('*   项目一');
      expect(md).toContain('3.  第三步');
      expect(md).toContain('4.  第四步');
      expect(md).toContain('> 引用内容');
      expect(md).toContain('console.log(1)');
      expect(md).toContain(`[下载课件](${origin}/courses/1/files/77)`);
      expect(md).toContain('![示意图](https://oc.sjtu.edu.cn/img.png)');
      expect(md).not.toContain('javascript:');
      expect(md).not.toContain('badScript');
      expect(md).not.toContain('.bad');
      expect(md).not.toContain('注释');
    } finally {
      if (hadDocument) (globalThis as { document?: unknown }).document = savedDocument;
    }
  });

  it('Markdown 故障回归：Canvas 公式图片转原生 KaTeX 不炸成 Setext 大标题，相邻加粗合并无裸星号', () => {
    const md = markdown({
      title: '发现电磁学高斯定理和数学上高斯定理的桥梁',
      url: `${origin}/courses/93064/discussion_topics/209744`,
      text: [
        '<p>如果电荷是连续体分布，由电荷学高斯定理，',
        '<img class="equation_image" data-equation-content="\\iint_{\\partial V} \\vec{E}\\cdot d\\vec{S}\n=\n\\frac{1}{\\varepsilon_0}\\iiint_V \\rho\\,dV" ',
        'src="/equation_images/%255Ciint_%257B%255Cpartial%2520V%257D" alt="LaTeX: \\iint_{\\partial V} \\vec{E}\\cdot d\\vec{S}\n=\n\\frac{1}{\\varepsilon_0}\\iiint_V \\rho\\,dV">',
        '</p>',
        '<p><img class="equation_image" src="/equation_images/%255Cnabla%2520%255Ccdot%2520%255Cvec%257BE%257D%250A%253D%250A0"></p>',
        '<p><img src="https://oc.sjtu.edu.cn/pic.png" alt="第一行\n=\n第二行" title="标题\n-\n第二行"></p>',
        '<p><span><strong>11.1,3,</strong></span><span><strong>4,5,</strong></span><strong>6,11,25</strong></p>',
        '<p><strong>11.1,3,</strong>6,11,25</p>',
        '<h2>章节标题</h2>',
      ].join(''),
    });

    // 行内公式应转为单行 $...$，块级公式转为 $$...$$，绝不含 /equation_images/ 或独立 = 行
    expect(md).toContain(
      '$\\iint_{\\partial V} \\vec{E}\\cdot d\\vec{S} = \\frac{1}{\\varepsilon_0}\\iiint_V \\rho\\,dV$',
    );
    expect(md).toContain('$$\n\\nabla \\cdot \\vec{E}\n=\n0\n$$');
    expect(md).not.toContain('/equation_images/');
    expect(md).not.toContain('![LaTeX:');
    // 普通图片多行 alt/title 换行必须被折叠，防止注入 Setext 标题
    expect(md).toContain('![第一行 = 第二行](https://oc.sjtu.edu.cn/pic.png "标题 - 第二行")');
    // 相邻加粗合并，无 **** 残留；标点紧邻正文的边界插空格满足 CommonMark 规范
    expect(md).toContain('**11.1,3,4,5,6,11,25**');
    expect(md).not.toContain('****');
    expect(md).toContain('**11.1,3,** 6,11,25');
    // 使用 ATX 标题而非 Setext ----
    expect(md).toContain('## 章节标题');
  });

  it('P1-1：活动名单含损坏行或冲突重复时整份名单失败留旧；一致重复行仅计一次与请求一次', async () => {
    let stage:
      | 'initial'
      | 'badOnly'
      | 'mixedBad'
      | 'page2Bad'
      | 'dupConsistent'
      | 'dupConflict'
      | 'empty' = 'initial';
    let assignmentReqCount = 0;

    const h = createHarness(root, (url) => {
      const path = url.pathname.replace(/^\/api\/v1\//, '');
      if (path === 'courses') {
        if (stage === 'initial') {
          return Response.json([{ id: 1, name: '课程 1', term: FALL_TERM }]);
        }
        if (stage === 'badOnly') {
          return Response.json([{ name: '缺 ID 坏课', term: FALL_TERM }]);
        }
        if (stage === 'mixedBad') {
          return Response.json([
            { id: 1, name: '课程 1', term: FALL_TERM },
            { id: 'bad', name: '非法 ID 坏课', term: FALL_TERM },
          ]);
        }
        if (stage === 'page2Bad') {
          if (url.searchParams.get('page') === '2') {
            return Response.json([{ name: '第二页坏课', term: FALL_TERM }]);
          }
          return Response.json([{ id: 1, name: '课程 1', term: FALL_TERM }], {
            headers: {
              link: `<${origin}/api/v1/courses?enrollment_state=active&include[]=term&per_page=50&page=2>; rel="next"`,
            },
          });
        }
        if (stage === 'dupConsistent') {
          if (url.searchParams.get('page') === '2') {
            return Response.json([{ id: 1, name: '课程 1', term: FALL_TERM }]);
          }
          return Response.json([{ id: 1, name: '课程 1', term: FALL_TERM }], {
            headers: {
              link: `<${origin}/api/v1/courses?enrollment_state=active&include[]=term&per_page=50&page=2>; rel="next"`,
            },
          });
        }
        if (stage === 'dupConflict') {
          return Response.json([
            { id: 1, name: '课程 1', term: FALL_TERM },
            { id: 1, name: '课程 1 改名冲突', term: FALL_TERM },
          ]);
        }
        return Response.json([]);
      }
      if (path === 'courses/1/assignments') {
        assignmentReqCount++;
        return Response.json([
          {
            id: 101,
            name: '正常作业',
            published: true,
            due_at: '2026-12-28T15:59:59Z',
            submission: { workflow_state: 'unsubmitted' },
          },
        ]);
      }
      return Response.json([]);
    });

    const app = await canvas(h.context);
    try {
      await app.call('connect', 'fixture-token');
      const initRes = await app.refreshAssignments();
      expect(initRes.targetCourses).toBe(1);
      expect(initRes.lastFullSyncAt).toBeTruthy();
      const firstFullSyncAt = initRes.lastFullSyncAt;

      for (const badStage of ['badOnly', 'mixedBad', 'page2Bad', 'dupConflict'] as const) {
        stage = badStage;
        const badRes = await app.refreshAssignments();
        expect(badRes.rosterFailed, badStage).toBe(true);
        const scoped = app.queryAssignments({ scope: 'currentTerm' });
        expect(scoped.total, badStage).toBe(1);
        expect(scoped.scope.rosterStale, badStage).toBe(true);
        expect(scoped.scope.lastFullSyncAt, badStage).toBe(firstFullSyncAt);
      }

      // 跨页一致重复课程只请求 1 次作业且分母/总数均只计 1
      stage = 'dupConsistent';
      assignmentReqCount = 0;
      const dupRes = await app.refreshAssignments();
      expect(dupRes.rosterFailed).toBe(false);
      expect(dupRes.targetCourses).toBe(1);
      expect(dupRes.succeededCourses).toBe(1);
      expect(dupRes.total).toBe(1);
      expect(assignmentReqCount).toBe(1);

      // 完整成功空数组仍表示有效空名单
      stage = 'empty';
      const emptyRes = await app.refreshAssignments();
      expect(emptyRes.rosterFailed).toBe(false);
      expect(emptyRes.scopeStatus).toBe('empty_roster');
    } finally {
      app.dispose();
    }
  });

  it('P1-1 首次读取即损坏的活动名单必须失败且不得变成 empty_roster', async () => {
    const h = createHarness(root, (url) => {
      const path = url.pathname.replace(/^\/api\/v1\//, '');
      if (path === 'courses') return Response.json([{ name: '缺 ID 坏课', term: FALL_TERM }]);
      return Response.json([]);
    });

    const app = await canvas(h.context);
    try {
      await app.call('connect', 'fixture-token');
      const res = await app.refreshAssignments();
      expect(res.rosterFailed).toBe(true);
      expect(res.scopeStatus).toBe('unconfirmed');
      expect(res.scopeStatus).not.toBe('empty_roster');
    } finally {
      app.dispose();
    }
  });

  it('P1-3：定向重试失败课且名单新增未核对课 2 时，不请求课 2 也不伪造 lastFullSyncAt', async () => {
    let rosterHasCourse2 = false;
    let course1Fail = true;
    const requestedAssignmentCourses: number[] = [];

    const h = createHarness(root, (url) => {
      const path = url.pathname.replace(/^\/api\/v1\//, '');
      if (path === 'courses') {
        const list = [{ id: 1, name: '课程 1', term: FALL_TERM }];
        if (rosterHasCourse2) list.push({ id: 2, name: '新增课程 2', term: FALL_TERM });
        return Response.json(list);
      }
      if (path === 'courses/1/assignments') {
        requestedAssignmentCourses.push(1);
        if (course1Fail) return new Response(null, { status: 503 });
        return Response.json([
          {
            id: 11,
            name: '课 1 作业',
            published: true,
            submission: { workflow_state: 'unsubmitted' },
          },
        ]);
      }
      if (path === 'courses/2/assignments') {
        requestedAssignmentCourses.push(2);
        return Response.json([
          {
            id: 22,
            name: '课 2 作业',
            published: true,
            submission: { workflow_state: 'unsubmitted' },
          },
        ]);
      }
      return Response.json([]);
    });

    const app = await canvas(h.context);
    try {
      await app.call('connect', 'fixture-token');
      const first = await app.refreshAssignments();
      expect(first.failedCourses.map((c) => c.courseId)).toEqual([1]);

      rosterHasCourse2 = true;
      course1Fail = false;
      requestedAssignmentCourses.length = 0;
      const retry = await app.refreshAssignments({ courseIds: [1] });
      expect(requestedAssignmentCourses).toEqual([1]);
      expect(retry.lastFullSyncAt).toBeNull();

      const scoped = app.queryAssignments({ scope: 'currentTerm' });
      expect(scoped.scope.lastFullSyncAt).toBeNull();
      const c2 = scoped.scope.courses.find((c) => c.courseId === 2)!;
      expect(c2.lastAttemptAt).toBeNull();
      expect(c2.lastSuccessAt).toBeNull();
      expect(c2.lastError).toBeNull();
    } finally {
      app.dispose();
    }
  });

  it('P2-2 后端：重复作业附件 ID 冲突（即使 updated_at 更新）整课失败并保留旧任务、目录与成功时间', async () => {
    let conflict = false;
    const h = createHarness(root, (url) => {
      const path = url.pathname.replace(/^\/api\/v1\//, '');
      if (path === 'courses') return Response.json([{ id: 1, name: '课程 1', term: FALL_TERM }]);
      if (path === 'courses/1/assignments') {
        const oldRow = {
          id: 501,
          name: '原始作业',
          published: true,
          due_at: '2026-12-28T15:59:59Z',
          updated_at: '2026-12-25T10:00:00Z',
          description: '<p>原始正文</p>',
          submission: {
            workflow_state: 'submitted',
            submitted_at: '2026-12-25T09:00:00Z',
            attachments: [{ id: 100, display_name: '旧附件.pdf', size: 10 }],
          },
        };
        if (!conflict) return Response.json([oldRow]);
        return Response.json([
          oldRow,
          {
            ...oldRow,
            updated_at: '2026-12-26T10:00:00Z',
            submission: {
              ...oldRow.submission,
              attachments: [{ id: 200, display_name: '新附件.pdf', size: 20 }],
            },
          },
        ]);
      }
      return Response.json([]);
    });

    const app = await canvas(h.context);
    try {
      await app.call('connect', 'fixture-token');
      const okRes = await app.refreshAssignments();
      const firstSuccessAt = okRes.lastFullSyncAt;
      expect(okRes.total).toBe(1);

      conflict = true;
      const failRes = await app.refreshAssignments();
      expect(failRes.failedCourses).toHaveLength(1);
      expect(failRes.failedCourses[0]?.reason).toContain('冲突');
      expect(app.queryAssignments({}).total).toBe(1);
      expect(app.state().items.some((i) => i.sourceId === 'canvas-file:100')).toBe(true);
      expect(app.state().items.some((i) => i.sourceId === 'canvas-file:200')).toBe(false);
      expect(app.queryAssignments({ scope: 'currentTerm' }).scope.lastFullSyncAt).toBe(
        firstSuccessAt,
      );
      expect(
        ((await app.call('page', 'canvas-assignment:501')) as { text: string }).text,
      ).toContain('原始正文');
    } finally {
      app.dispose();
    }
  });

  it('P2-3：无数值 ID 且无日期的仅名称学期可通过 termKey 在 IPC/MCP 精确选择，失效或冲突返回 unconfirmed', async () => {
    const h = createHarness(root, (url) => {
      const path = url.pathname.replace(/^\/api\/v1\//, '');
      if (path === 'courses') {
        return Response.json([
          { id: 1, name: '课程 A', term: { name: '学期 A' } },
          { id: 2, name: '课程 B', term: { name: '学期 B' } },
        ]);
      }
      if (path === 'courses/1/assignments') {
        return Response.json([
          {
            id: 11,
            name: 'A 作业',
            published: true,
            submission: { workflow_state: 'unsubmitted' },
          },
        ]);
      }
      if (path === 'courses/2/assignments') {
        return Response.json([
          {
            id: 22,
            name: 'B 作业',
            published: true,
            submission: { workflow_state: 'unsubmitted' },
          },
        ]);
      }
      return Response.json([]);
    });

    const app = await canvas(h.context);
    const mcp = await attachMcp(app, h.context);
    try {
      await app.call('connect', 'fixture-token');
      await app.refreshAssignments();

      // 默认保持 ambiguous，不猜学期
      const ambiguous = (await app.call('assignmentsQuery', {
        scope: 'currentTerm',
      })) as AssignmentQueryResult;
      expect(ambiguous.scope.status).toBe('ambiguous');
      expect(ambiguous.total).toBe(0);

      // 使用 termKey 选择学期 A（IPC 与 MCP 均支持）
      const ipcA = (await app.call('assignmentsQuery', {
        scope: 'currentTerm',
        termKey: 'name:学期 A',
      })) as AssignmentQueryResult;
      expect(ipcA.scope.status).toBe('confirmed');
      expect(ipcA.items.map((i) => i.externalId)).toEqual(['1:11']);

      const mcpB = (
        await mcp.client.callTool({
          name: 'query_assignments',
          arguments: { scope: 'currentTerm', termKey: 'name:学期 B' },
        })
      ).structuredContent as AssignmentQueryResult;
      expect(mcpB.scope.status).toBe('confirmed');
      expect(mcpB.items.map((i) => i.externalId)).toEqual(['2:22']);

      // 失效 termKey 返回 unconfirmed 空集，绝不回退全历史
      const invalid = (await app.call('assignmentsQuery', {
        scope: 'currentTerm',
        termKey: 'name:不存在学期',
      })) as AssignmentQueryResult;
      expect(invalid.scope.status).toBe('unconfirmed');
      expect(invalid.total).toBe(0);

      // termId 与 termKey 冲突时返回 unconfirmed 空集
      const conflict = (await app.call('assignmentsQuery', {
        scope: 'currentTerm',
        termId: 99999,
        termKey: 'name:学期 A',
      })) as AssignmentQueryResult;
      expect(conflict.scope.status).toBe('unconfirmed');
      expect(conflict.total).toBe(0);
    } finally {
      await mcp.close();
      app.dispose();
    }
  });

  it('P2-2 R3 反例后端：附件空 display_name 下 filename 冲突正逆序均整课失败并保留旧快照与成功时间', async () => {
    let mode: 'init' | 'forward' | 'reverse' = 'init';
    const makeRow = (att: Record<string, unknown>) => ({
      id: 801,
      name: '附件回退冲突作业',
      published: true,
      due_at: '2026-12-28T15:59:59Z',
      updated_at: '2026-12-26T01:00:00Z',
      description: '<p>初始稳定正文</p>',
      submission: {
        workflow_state: 'submitted',
        submitted_at: '2026-12-25T10:00:00Z',
        attachments: [att],
      },
    });

    const h = createHarness(root, (url) => {
      const path = url.pathname.replace(/^\/api\/v1\//, '');
      if (path === 'courses') return Response.json([{ id: 1, name: '课程 1', term: FALL_TERM }]);
      if (path === 'courses/1/assignments') {
        if (mode === 'init') {
          return Response.json([
            makeRow({ id: 100, display_name: '稳定附件.pdf', filename: 'stable.pdf', size: 10 }),
          ]);
        }
        const a = makeRow({ id: 100, display_name: '', filename: 'a.pdf', size: 10 });
        const b = makeRow({ id: 100, display_name: '', filename: 'b.pdf', size: 10 });
        return Response.json(mode === 'forward' ? [a, b] : [b, a]);
      }
      return Response.json([]);
    });

    const app = await canvas(h.context);
    try {
      await app.call('connect', 'fixture-token');
      const okRes = await app.refreshAssignments();
      const firstSuccessAt = okRes.lastFullSyncAt;
      expect(okRes.total).toBe(1);
      expect(app.state().items.find((i) => i.sourceId === 'canvas-file:100')?.name).toBe(
        '稳定附件.pdf',
      );

      for (const nextMode of ['forward', 'reverse'] as const) {
        mode = nextMode;
        const failRes = await app.refreshAssignments();
        expect(failRes.failedCourses, nextMode).toHaveLength(1);
        expect(failRes.failedCourses[0]?.reason, nextMode).toContain('冲突');
        expect(app.queryAssignments({}).total, nextMode).toBe(1);
        expect(app.state().items.find((i) => i.sourceId === 'canvas-file:100')?.name).toBe(
          '稳定附件.pdf',
        );
        expect(app.queryAssignments({ scope: 'currentTerm' }).scope.lastFullSyncAt).toBe(
          firstSuccessAt,
        );
        expect(
          ((await app.call('page', 'canvas-assignment:801')) as { text: string }).text,
        ).toContain('初始稳定正文');
      }
    } finally {
      app.dispose();
    }
  });

  it('P2-4 R3 反例后端：有效日期 -> 损坏数字 12345 -> 明确 null -> 新有效日期，page 与摘要均保留异常语义且不残留', async () => {
    let rawDue: unknown = '2026-12-28T15:59:59Z';
    let updatedAt = '2026-12-26T01:00:00Z';

    const h = createHarness(root, (url) => {
      const path = url.pathname.replace(/^\/api\/v1\//, '');
      if (path === 'courses') return Response.json([{ id: 1, name: '课程 1', term: FALL_TERM }]);
      if (path === 'courses/1/assignments') {
        return Response.json([
          {
            id: 901,
            name: '异常日期演进作业',
            published: true,
            due_at: rawDue,
            updated_at: updatedAt,
            description: '<p>说明</p>',
            submission: { workflow_state: 'unsubmitted' },
          },
        ]);
      }
      return Response.json([]);
    });

    const app = await canvas(h.context);
    try {
      await app.call('connect', 'fixture-token');

      // 1) 有效日期
      await app.refreshAssignments();
      let summary = app.queryAssignments({ scope: 'currentTerm' }).items[0]!;
      let page = (await app.call('page', 'canvas-assignment:901')) as {
        dueAt: string | null;
        dueAtInvalid?: boolean;
      };
      expect(summary.dueAt).toBe('2026-12-28T15:59:59Z');
      expect(summary.dueAtInvalid).toBe(false);
      expect(page.dueAt).toBe('2026-12-28T15:59:59Z');
      expect(page.dueAtInvalid).toBe(false);

      // 2) 损坏数字 12345：同版本摘要与 page 必须保留 dueAtInvalid: true
      rawDue = 12345;
      updatedAt = '2026-12-26T01:05:00Z';
      await app.refreshAssignments();
      summary = app.queryAssignments({ scope: 'currentTerm' }).items[0]!;
      page = (await app.call('page', 'canvas-assignment:901')) as {
        dueAt: string | null;
        dueAtInvalid?: boolean;
      };
      expect(summary.dueAt).toBeNull();
      expect(summary.dueAtInvalid).toBe(true);
      expect(page.dueAt).toBeNull();
      expect(page.dueAtInvalid).toBe(true);

      // 3) 教师明确取消（due_at: null）：dueAtInvalid 必须清零为 false
      rawDue = null;
      updatedAt = '2026-12-26T01:10:00Z';
      await app.refreshAssignments();
      summary = app.queryAssignments({ scope: 'currentTerm' }).items[0]!;
      page = (await app.call('page', 'canvas-assignment:901')) as {
        dueAt: string | null;
        dueAtInvalid?: boolean;
      };
      expect(summary.dueAt).toBeNull();
      expect(summary.dueAtInvalid).toBe(false);
      expect(page.dueAt).toBeNull();
      expect(page.dueAtInvalid).toBe(false);

      // 4) 新有效日期
      rawDue = '2026-12-30T15:59:59Z';
      updatedAt = '2026-12-26T01:15:00Z';
      await app.refreshAssignments();
      summary = app.queryAssignments({ scope: 'currentTerm' }).items[0]!;
      page = (await app.call('page', 'canvas-assignment:901')) as {
        dueAt: string | null;
        dueAtInvalid?: boolean;
      };
      expect(summary.dueAt).toBe('2026-12-30T15:59:59Z');
      expect(summary.dueAtInvalid).toBe(false);
      expect(page.dueAt).toBe('2026-12-30T15:59:59Z');
      expect(page.dueAtInvalid).toBe(false);
    } finally {
      app.dispose();
    }
  });
});
