import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { startApp } from '@dela-agent/sdk/runtime';
import { z } from 'zod';
import { classroom } from './api';
import { formatTranscript, safeFileName } from './transcript';
import { tools } from './tools';

const id = z.int().positive();
startApp(async (context) => {
  const api = classroom(context);
  const mcp = tools(api, context);
  await mcp.connect(new StdioServerTransport());
  return {
    async call(method, input) {
      switch (method) {
        case 'connect':
          return api.connect();
        case 'courses':
          return api.listCourses();
        case 'videos':
          return api.listVideos(id.parse(input));
        case 'streams':
          return api.streams(id.parse(input));
        case 'transcript':
          return api.transcript(id.parse(input));
        case 'exportTranscript': {
          const { videoId, title } = z
            .object({ videoId: id, title: z.string().max(200) })
            .parse(input);
          const data = await api.transcript(videoId);
          if (!data) throw new Error('暂无语音文稿');
          const saved = await context.workspace.exportFile(
            safeFileName(title) + '.txt',
            formatTranscript(data, title),
          );
          return { saved };
        }
        case 'download': {
          const { videoId, name, view } = z
            .object({ videoId: id, name: z.string().max(200), view: id })
            .parse(input);
          const stream = (await api.streams(videoId)).find((item) => item.view === view);
          if (!stream) throw new Error('未找到此画面');
          return context.downloads.start(
            stream.playbackUrl,
            safeFileName(name) + '-' + view + '.mp4',
          );
        }
        default:
          throw new Error('未知的页面操作');
      }
    },
    dispose: () => mcp.close(),
  };
});
