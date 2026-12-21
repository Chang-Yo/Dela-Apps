import { expect, it, onTestFinished, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { serverContext, type Call } from '@dela-agent/sdk';
import { tools } from '../tools';
import { classroom } from '../api';
import { parseTranscript, formatTranscript } from '../transcript';

const data = {
  afterAssemblyList: [
    { bg: 90000, ed: 93000, res: '  第二段 ' },
    { bg: 40000, ed: 65000, res: '第一段' },
    { bg: 120000, ed: 125000, res: '第三段' },
  ],
};
const course = { teclId: 11, subjCode: 'CS', subjName: '示例课程' };
const video = { id: 22, courBeginTime: '08:00', courEndTime: '08:45', letiNumber: 1 };

async function connect() {
  const invoke = vi.fn(
    async (
      method: string,
      arg: { name?: string; input?: string; view?: string; params?: unknown },
    ) => {
      if (method === 'workbench.link') return 'https://app.dela.invalid/sjtu.classroom/main/token';
      if (method === 'workspace.exportFiles') return null;
      if (method !== 'connections.call' || arg.name !== 'sjtu.campus/classroom.read')
        throw new Error('Unexpected capability');
      const url = new URL(arg.input!);
      if (url.pathname.endsWith('/list/termYear')) return [{ id: 1, currentTerm: true }];
      if (url.pathname.endsWith('/course/ai/translate/22')) return { status: 200, data };
      if (url.pathname.endsWith('/course/ai/translate/23'))
        return { code: null, ok: true, status: 200, data: null };
      const records = url.pathname.endsWith('/myself/curriculum')
        ? [course]
        : url.pathname.endsWith('/subject_vod_list_new')
          ? [video, { ...video, id: 23 }]
          : [];
      return { ok: true, data: { records, pageCount: 1 } };
    },
  );
  const context = serverContext(
    { id: 'sjtu.classroom', name: '课堂视频', version: '1.0.0', permissions: [] },
    invoke as Call,
    new AbortController().signal,
    () => {},
  );
  const api = classroom(context);
  const server = tools(api, context);
  const client = new Client({ name: 'dela', version: '1.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  onTestFinished(async () => {
    await client.close();
    await server.close();
  });
  return { client, invoke, api };
}

it('页面和 MCP 共用同一段文稿，时间区间左闭右开，引用带课程和秒数', async () => {
  const { client, invoke, api } = await connect();
  const operations = await client.listTools();
  expect(operations.tools.map((tool) => tool.name)).toEqual([
    'list_classroom_courses',
    'list_classroom_videos',
    'read_classroom_transcript',
    'download_classroom_transcripts',
  ]);
  const result = await client.callTool({
    name: 'read_classroom_transcript',
    arguments: { courseId: 11, videoId: 22, startSeconds: 60, endSeconds: 120 },
  });
  const transcript = await api.transcript(22);
  expect(transcript).toEqual(parseTranscript(data, 22));
  expect(result.structuredContent).toMatchObject({
    available: true,
    nextStartSeconds: 120,
    text: '[00:00:40.000–00:01:05.000] 第一段\n\n[00:01:30.000–00:01:33.000] 第二段\n',
    playback: 'https://app.dela.invalid/sjtu.classroom/main/token',
  });
  expect(invoke).toHaveBeenCalledWith('workbench.link', {
    view: 'main',
    params: { courseId: 11, videoId: 22, seconds: 60 },
  });
  expect(
    (
      await client.callTool({
        name: 'read_classroom_transcript',
        arguments: { videoId: 22, startSeconds: 60, endSeconds: 20 },
      })
    ).isError,
  ).toBe(true);
});
it('下载只提交选课范围内有文稿的节次，用户取消后不报告成功', async () => {
  const { client, invoke } = await connect();
  const result = await client.callTool({
    name: 'download_classroom_transcripts',
    arguments: { courseId: 11, videoIds: [22, 23, 24, 22] },
  });
  expect(result.structuredContent).toMatchObject({
    results: [
      { videoId: 22, status: 'cancelled' },
      { videoId: 23, status: 'unavailable' },
      { videoId: 24, status: 'not_in_course' },
    ],
  });
  expect(invoke).toHaveBeenCalledWith('workspace.exportFiles', [
    {
      name: '示例课程-08_00-22.txt',
      text: formatTranscript(parseTranscript(data, 22)!, '示例课程 · 08:00 · 第 1 节'),
    },
  ]);
});
it('并发读取只请求一次，完成后不跨请求保留文稿', async () => {
  const { api, invoke } = await connect();
  await Promise.all([api.transcript(22), api.transcript(22)]);
  expect(invoke).toHaveBeenCalledTimes(1);
  await api.transcript(22);
  expect(invoke).toHaveBeenCalledTimes(2);
});
