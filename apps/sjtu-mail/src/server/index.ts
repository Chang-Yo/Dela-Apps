import { join } from 'node:path';
import { startApp } from '@dela-agent/sdk/runtime';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { backend } from './backend';
import { Mailbox } from './store';
import { tools } from './tools';

startApp(async (context) => {
  const directory = await context.storage.directory();
  const mail = new Mailbox(context, join(directory, 'mail.sqlite'));
  const mcp = tools(mail);
  await mcp.connect(new StdioServerTransport());
  return {
    ...backend(mail),
    async dispose() {
      mail.close();
      await mcp.close();
    },
  };
});
