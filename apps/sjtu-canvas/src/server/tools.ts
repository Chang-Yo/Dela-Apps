import type { AppContext } from '@dela-agent/sdk';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { CanvasBackend } from './backend';
import { markdown } from './files';

const id = z.int().positive();
const sourceId = z.string().min(1).max(512);
const offset = z.int().nonnegative().default(0);
const limit = z.int().min(1).max(100).default(30);
const query = z.string().trim().max(500).default('');
const readOnly = { readOnlyHint: true };
function page<T>(items: T[], start: number, count: number) {
  return {
    items: items.slice(start, start + count),
    total: items.length,
    nextOffset: start + count < items.length ? start + count : null,
  };
}
function result(data: Record<string, unknown>) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data) }],
    structuredContent: data,
  };
}
function match(text: string, query: string) {
  const title = text.toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .every((word) => title.includes(word));
}

export function tools(api: CanvasBackend, context: AppContext) {
  const server = new McpServer({ name: 'sjtu.canvas', version: context.app.version });
  server.registerTool(
    'get_canvas_status',
    {
      description:
        '查看交大 Canvas 连接及课程同步状态。Check Canvas connection and local cache freshness.',
      inputSchema: {},
      annotations: readOnly,
    },
    async (_args, extra) => {
      extra.signal.throwIfAborted();
      const state = api.state();
      return result({
        connected: state.connected,
        syncedAt: state.syncedAt,
        courses: state.courses.length,
        unsynced: state.courses.filter((c) => !c.archived && !c.syncedAt).map((c) => c.id),
        failed: state.courses
          .filter((c) => !c.archived && c.error)
          .map((c) => ({ id: c.id, error: c.error })),
      });
    },
  );
  server.registerTool(
    'list_canvas_courses',
    {
      description:
        '按名称、课程号或学期查找已同步课程。List cached Canvas courses by name, code or term.',
      inputSchema: { query, includeArchived: z.boolean().default(false), offset, limit },
      annotations: readOnly,
    },
    async ({ query, includeArchived, offset, limit }, extra) => {
      extra.signal.throwIfAborted();
      const state = api.session().courses.getCanvasState();
      const courses = state.courses.filter(
        (c) => (includeArchived || !c.archived) && match([c.name, c.code, c.term].join(' '), query),
      );
      return result({ ...page(courses, offset, limit), syncedAt: state.syncedAt });
    },
  );
  server.registerTool(
    'search_canvas_sources',
    {
      description:
        '检索课件、页面、作业、公告和讨论标题。Find cached titles. Pass sourceId to read_canvas_source.',
      inputSchema: {
        query,
        courseId: id.optional(),
        kind: z.enum(['file', 'assignment', 'page', 'discussion', 'link']).optional(),
        offset,
        limit,
      },
      annotations: readOnly,
    },
    async ({ query, courseId, kind, offset, limit }, extra) => {
      extra.signal.throwIfAborted();
      const state = api.session().courses.getCanvasState();
      const courses = state.courses.filter((c) => (courseId ? c.id === courseId : !c.archived));
      const ids = new Set(courses.map((c) => c.id));
      // 修复去重覆盖缺陷（T5）：模块引用通常排在真实作业节点之后且不含 dueAt/statusLabel，
      // 按 sourceId 合并时必须优先保留带主目录元数据或非模块引用节点。
      const unique = new Map<
        string,
        {
          sourceId: string;
          courseId: number;
          title: string;
          kind: string;
          dueAt?: string | null;
          statusLabel?: string;
        }
      >();
      for (const item of state.items) {
        if (
          !item.sourceId ||
          !ids.has(item.courseId) ||
          (kind && kind !== item.kind) ||
          !match(item.name, query)
        ) {
          continue;
        }
        const entry = {
          sourceId: item.sourceId,
          courseId: item.courseId,
          title: item.name,
          kind: item.kind,
          dueAt: item.dueAt,
          statusLabel: item.statusLabel,
        };
        const existing = unique.get(item.sourceId);
        if (!existing) {
          unique.set(item.sourceId, entry);
          continue;
        }
        const existingHasMeta = existing.dueAt !== undefined || existing.statusLabel !== undefined;
        const entryHasMeta = entry.dueAt !== undefined || entry.statusLabel !== undefined;
        const entryIsPrimary = !item.parentId?.startsWith('module:');
        // 仅当旧条目缺元数据且新条目携带元数据（或为主目录节点）时替换，并保留非空字段
        if ((!existingHasMeta && entryHasMeta) || (!existingHasMeta && entryIsPrimary)) {
          unique.set(item.sourceId, {
            ...existing,
            ...entry,
            dueAt: entry.dueAt !== undefined ? entry.dueAt : existing.dueAt,
            statusLabel: entry.statusLabel !== undefined ? entry.statusLabel : existing.statusLabel,
          });
        }
      }
      return result({
        ...page([...unique.values()], offset, limit),
        courses: courses.map(({ id, syncedAt, error }) => ({ id, syncedAt, error })),
      });
    },
  );
  server.registerTool(
    'read_canvas_source',
    {
      description:
        '读取 Canvas 页面正文或取得课件文件引用。Read page Markdown. Pass binary file ref to read_document or copy_file_to_project.',
      inputSchema: { sourceId, offset, length: z.int().min(1).max(32000).default(12000) },
      annotations: readOnly,
    },
    async ({ sourceId, offset, length }, extra) => {
      extra.signal.throwIfAborted();
      const { courses, files, signal } = api.session();
      const source = courses.getSource(sourceId);
      const params = { courseId: source.courseId, sourceId };
      const details = {
        ...params,
        title: source.title,
        kind: source.kind,
        link: await context.workbench.createLink('main', params),
      };
      signal.throwIfAborted();
      extra.signal.throwIfAborted();
      if (source.kind === 'file') {
        const file = await files.read(source);
        signal.throwIfAborted();
        extra.signal.throwIfAborted();
        const ref = await context.resources.file(file);
        if (signal.aborted || extra.signal.aborted) {
          await context.resources.release(ref).catch(() => {});
          if (extra.signal.aborted) throw extra.signal.reason;
          signal.throwIfAborted();
        }
        return result({ ...details, ref });
      }
      const text = markdown(await courses.readCanvasPage(sourceId));
      extra.signal.throwIfAborted();
      return result({
        ...details,
        text: text.slice(offset, offset + length),
        total: text.length,
        nextOffset: offset + length < text.length ? offset + length : null,
      });
    },
  );
  server.registerTool(
    'refresh_canvas_courses',
    {
      description:
        '从 Canvas 刷新课程清单。Refresh course names and terms. Refresh a course separately for its materials.',
      inputSchema: {},
      annotations: { destructiveHint: false },
    },
    async (_args, extra) => {
      extra.signal.throwIfAborted();
      const session = api.session();
      const state = await session.courses.syncCanvasCourses();
      extra.signal.throwIfAborted();
      await api.changed();
      return result({ courses: state.courses.length, syncedAt: state.syncedAt });
    },
  );
  server.registerTool(
    'refresh_canvas_course',
    {
      description:
        '刷新一门课的课件、作业、模块、公告和讨论；部分失败时保留原目录。Refresh one course and report partial failures.',
      inputSchema: { courseId: id },
      annotations: { destructiveHint: false },
    },
    async ({ courseId }, extra) => {
      extra.signal.throwIfAborted();
      const state = await api.session().courses.syncCanvasCourse(courseId);
      extra.signal.throwIfAborted();
      await api.changed();
      return result({
        course: state.courses.find((c) => c.id === courseId),
        items: state.items.filter((i) => i.courseId === courseId).length,
      });
    },
  );
  server.registerTool(
    'refresh_assignments',
    {
      description:
        '刷新活动课程的作业、截止时间和提交情况。Refresh Canvas assignments for all active, unarchived courses.',
      inputSchema: {},
      annotations: { destructiveHint: false },
    },
    async (_args, extra) => {
      extra.signal.throwIfAborted();
      const data = await api.refreshAssignments({ signal: extra.signal });
      extra.signal.throwIfAborted();
      return result({ ...data });
    },
  );
  server.registerTool(
    'query_assignments',
    {
      description:
        '查询已缓存的作业、截止时间和提交状态。Filter by scope, termId/termKey, course, completion or ISO deadline. Refresh first for current results.',
      inputSchema: {
        // 仅使用简单基础类型 Schema，确保兼容宿主 isMcpInputSchemaDeclarable 校验
        scope: z.enum(['all', 'currentTerm']).optional(),
        termId: id.optional(),
        termKey: z.string().min(1).max(256).optional(),
        courseId: id.optional(),
        startAt: z.iso.datetime({ offset: true }).optional(),
        endAt: z.iso.datetime({ offset: true }).optional(),
        completed: z.boolean().optional(),
        offset,
        limit,
      },
      annotations: readOnly,
    },
    async (
      { scope, termId, termKey, courseId, startAt, endAt, completed, offset, limit },
      extra,
    ) => {
      extra.signal.throwIfAborted();
      const queried = api.queryAssignments({
        scope,
        termId,
        termKey,
        courseId,
        startAt,
        endAt,
        completed,
        offset,
        limit,
      });
      return result({ ...queried });
    },
  );
  server.registerTool(
    'link_canvas_source',
    {
      description:
        '导出一个 Canvas 文件或 Markdown 到用户选择的本地目录，保留已有文件。Export one source to a user-picked folder without replacing existing files.',
      inputSchema: { sourceId, name: z.string().trim().min(1).max(240).optional() },
      annotations: { destructiveHint: false },
    },
    async ({ sourceId, name }, extra) => {
      const session = api.session();
      const callSignal = AbortSignal.any([session.signal, extra.signal]);
      callSignal.throwIfAborted();
      session.courses.getSource(sourceId);
      const directory = await context.dialogs.openDirectory();
      if (!directory) return result({ cancelled: true });
      callSignal.throwIfAborted();
      const path = await session.files.exportSource(sourceId, directory, name, callSignal);
      return result({ cancelled: false, path });
    },
  );
  return server;
}
