import { startApp } from '@dela-agent/sdk/runtime';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { commands } from './commands';
import { tools } from './tools';

startApp(async (context) => {
  const server = tools(context.app.version, commands(context));
  await server.connect(new StdioServerTransport());
  return {
    call() {
      throw new Error('学业成绩只提供查询工具');
    },
    dispose: () => server.close(),
  };
});
