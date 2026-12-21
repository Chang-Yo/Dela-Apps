import { startApp } from '@dela-agent/sdk/runtime';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { canvas } from './backend';
import { tools } from './tools';

startApp(async (context) => {
  const api = await canvas(context);
  const server = tools(api, context);
  await server.connect(new StdioServerTransport());
  return {
    call: api.call,
    provide: api.provide,
    async dispose() {
      api.dispose();
      await server.close();
    },
  };
});
