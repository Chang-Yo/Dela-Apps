import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { startApp } from '@dela-agent/sdk/runtime';
import { shuiyuan } from './api';
import { handlers } from './handlers';
import { tools } from './tools';

startApp(async (context) => {
  const api = shuiyuan(context);
  const mcp = tools(api, context);
  await mcp.connect(new StdioServerTransport());
  return {
    ...handlers(context, api),
    dispose: async () => {
      await api.dispose();
      await mcp.close();
    },
  };
});
