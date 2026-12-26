import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { saveFile } from '../../../../shared/save-file';
import { videoDownloads } from './downloads';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { startApp } from '@dela-agent/sdk/runtime';
import { z } from 'zod';
import { classroom } from './api';
import { formatTranscript, safeFileName } from './transcript';
import { tools } from './tools';

const id = z.int().positive();
startApp(async (context) => {
  const api = classroom(context);
  const downloads = videoDownloads(context);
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
          const name = (safeFileName(title) || '文稿') + '.txt';
          const text = formatTranscript(data, title);
          const saved = await saveFile(context, name, text);
          if (!saved) return { saved: null };
          const path = 'transcript-' + videoId + '.txt';
          await writeFile(join(await context.storage.directory(), path), text, { mode: 0o600 });
          return { saved: await context.resources.file({ path, name }) };
        }
        case 'downloads':
          return downloads.list();
        case 'chooseFolder':
          await downloads.chooseFolder();
          return;
        case 'cancelDownload':
          return downloads.cancel(z.uuid().parse(input));
        case 'revealDownload':
          return downloads.reveal(z.uuid().parse(input));
        case 'download': {
          const { videoId, name, view } = z
            .object({ videoId: id, name: z.string().max(200), view: id })
            .parse(input);
          return downloads.start(videoId, view, name);
        }
        default:
          throw new Error('未知的页面操作');
      }
    },
    dispose: async () => {
      await Promise.all([mcp.close(), downloads.close()]);
    },
  };
});
