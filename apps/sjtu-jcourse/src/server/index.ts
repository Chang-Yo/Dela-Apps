import { startApp } from '@dela-agent/sdk/runtime';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { commands } from './commands';
import { backend } from './backend';
import { tools } from './tools';

startApp(async (context) => {
  const server = tools(context.app.version, commands(context));
  await server.connect(new StdioServerTransport());
  return { call: backend(context), dispose: () => server.close() };
});
