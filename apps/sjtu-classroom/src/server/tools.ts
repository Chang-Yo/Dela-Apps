import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { AppContext } from '@dela-agent/sdk';
import { formatSegments, formatTranscript, safeFileName } from './transcript';
import type { classroom } from './api';

const id = z.int().positive();
const offset = z.int().min(0).default(0);
const limit = z.int().min(1).max(100).default(30);
function page<T>(items: T[], start: number, count: number) {
  return {
    items: items.slice(start, start + count),
    total: items.length,
    nextOffset: start + count < items.length ? start + count : null,
  };
}
function response(data: Record<string, unknown>) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data) }],
    structuredContent: data,
  };
}
export function tools(api: ReturnType<typeof classroom>, context: AppContext) {
  const server = new McpServer({ name: 'sjtu.classroom', version: context.app.version });
  server.registerTool(
    'list_classroom_courses',
    {
      description:
        '查询本学期有课堂回放的课程。List or search the signed-in student’s current-term SJTU courses. Use the ID to query recordings.',
      inputSchema: { query: z.string().max(500).default(''), offset, limit },
      annotations: { readOnlyHint: true },
    },
    async ({ query, offset, limit }, extra) => {
      extra.signal.throwIfAborted();
      const all = await api.listCourses(extra.signal);
      extra.signal.throwIfAborted();
      return response(
        page(
          all.filter((c) =>
            (c.name + ' ' + c.code).toLocaleLowerCase().includes(query.toLocaleLowerCase()),
          ),
          offset,
          limit,
        ),
      );
    },
  );
  server.registerTool(
    'list_classroom_videos',
    {
      description:
        '列出课程的课堂视频、录播节次与上课时间。List the recordings and lecture times of an SJTU course.',
      inputSchema: { courseId: id, offset, limit },
      annotations: { readOnlyHint: true },
    },
    async ({ courseId, offset, limit }, extra) => {
      extra.signal.throwIfAborted();
      const videos = await api.listVideos(courseId, extra.signal);
      extra.signal.throwIfAborted();
      return response(page(videos, offset, limit));
    },
  );
  server.registerTool(
    'read_classroom_transcript',
    {
      description:
        '按时间段读取课堂回放的语音文稿与字幕，引用播放位置。Read transcript passages overlapping a time range. Include courseId to get a playback link for citations. Defaults to five minutes. Keep the range when paging with nextOffset.',
      inputSchema: {
        courseId: id.optional(),
        videoId: id,
        startSeconds: z.number().nonnegative().default(0),
        endSeconds: z.number().positive().optional(),
        offset,
        limit: z.int().min(1).max(12000).default(6000),
      },
      annotations: { readOnlyHint: true },
    },
    async (
      { courseId, videoId, startSeconds, endSeconds = startSeconds + 300, offset, limit },
      extra,
    ) => {
      extra.signal.throwIfAborted();
      if (endSeconds <= startSeconds)
        throw new Error('endSeconds must be greater than startSeconds.');
      const transcript = await api.transcript(videoId, extra.signal);
      extra.signal.throwIfAborted();
      const segments =
        transcript?.segments.filter(
          (s) => s.endMs > startSeconds * 1000 && s.startMs < endSeconds * 1000,
        ) ?? [];
      const text = segments.length ? formatSegments(segments) : '';
      const playback = courseId
        ? await context.workbench.createLink('main', { courseId, videoId, seconds: startSeconds })
        : undefined;
      extra.signal.throwIfAborted();
      return response({
        videoId,
        available: transcript !== null,
        startSeconds,
        endSeconds,
        playback,
        text: text.slice(offset, offset + limit),
        totalCharacters: text.length,
        nextOffset: offset + limit < text.length ? offset + limit : null,
        nextStartSeconds: transcript?.segments.some((s) => s.endMs > endSeconds * 1000)
          ? endSeconds
          : null,
      });
    },
  );
  server.registerTool(
    'download_classroom_transcripts',
    {
      description:
        '批量下载课堂文稿或导出字幕。Export full transcripts as text files in a user-selected local folder. Existing files are preserved.',
      inputSchema: { courseId: id, videoIds: z.array(id).min(1).max(100) },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ courseId, videoIds }, extra) => {
      extra.signal.throwIfAborted();
      const course = (await api.listCourses(extra.signal)).find((c) => c.id === courseId);
      extra.signal.throwIfAborted();
      if (!course) throw new Error('Course not found.');
      const videos = await api.listVideos(courseId, extra.signal);
      extra.signal.throwIfAborted();
      const items: { videoId: number; name?: string; status: string }[] = [];
      const files: { name: string; text: string }[] = [];
      for (const videoId of new Set(videoIds)) {
        extra.signal.throwIfAborted();
        const video = videos.find((v) => v.id === videoId);
        if (!video) {
          items.push({ videoId, status: 'not_in_course' });
          continue;
        }
        try {
          const data = await api.transcript(videoId, extra.signal);
          extra.signal.throwIfAborted();
          if (!data) {
            items.push({ videoId, status: 'unavailable' });
            continue;
          }
          const name = safeFileName(course.name + '-' + video.start) + '-' + video.id + '.txt';
          files.push({
            name,
            text: formatTranscript(
              data,
              course.name + ' · ' + video.start + ' · 第 ' + (video.period || '?') + ' 节',
            ),
          });
          items.push({ videoId, name, status: 'pending' });
        } catch (error) {
          if (extra.signal.aborted || context.signal.aborted) throw error;
          items.push({ videoId, status: 'failed' });
        }
      }
      extra.signal.throwIfAborted();
      const folder = files.length ? await context.dialogs.openDirectory() : null;
      for (const file of files) {
        extra.signal.throwIfAborted();
        const item = items.find((row) => row.name === file.name)!;
        if (!folder) {
          item.status = 'cancelled';
          continue;
        }
        try {
          await writeFile(join(folder, file.name), file.text, {
            flag: 'wx',
            mode: 0o600,
            signal: AbortSignal.any([context.signal, extra.signal]),
          });
          item.status = 'saved';
        } catch (error) {
          if (extra.signal.aborted || context.signal.aborted) throw error;
          item.status = (error as NodeJS.ErrnoException).code === 'EEXIST' ? 'skipped' : 'failed';
        }
      }
      return response({ courseId, results: items });
    },
  );
  return server;
}
