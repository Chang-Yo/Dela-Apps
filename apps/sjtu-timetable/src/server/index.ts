import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { startApp } from '@dela-agent/sdk/runtime';
import { z } from 'zod';
import { currentSemester, semesterSchema } from '../contract';
import { timetable } from './api';
import { tools } from './tools';

startApp(async (context) => {
  const api = timetable(context);
  const server = tools(context, api);
  await server.connect(new StdioServerTransport());
  return {
    async call(method, input) {
      if (method === 'setSemesterStart') {
        const { semester, value } = z
          .strictObject({ semester: semesterSchema, value: z.iso.date() })
          .parse(input);
        return api.setSemesterStart(semester, value);
      }
      const term = semesterSchema.optional().parse(input) ?? currentSemester();
      switch (method) {
        case 'state':
          return api.state(term);
        case 'sync':
          return api.sync(term);
        case 'exportCalendar':
          return api.exportCalendar(term);
        default:
          throw new Error('未知的课表操作');
      }
    },
    async provide(method) {
      if (method === 'account') return api.account();
      throw new Error('未知的课表宿主操作');
    },
    dispose: () => server.close(),
  };
});
