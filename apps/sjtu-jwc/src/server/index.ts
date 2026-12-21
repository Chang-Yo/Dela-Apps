import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { startApp } from '@dela-agent/sdk/runtime';
import { jwc } from './jwc';
import { handlers } from './handlers';
import { tools } from './tools';

startApp(async (context) => {
  const api = jwc(context);
  const mcp = tools(context, api);
  await mcp.connect(new StdioServerTransport());
  return { ...handlers(context, api), dispose: () => mcp.close() };
});
