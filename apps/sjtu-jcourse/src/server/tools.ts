import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { z } from 'zod';

export function tool<T extends z.ZodObject, R>(
  description: string,
  inputSchema: T,
  run: (args: z.output<T>, signal?: AbortSignal) => R,
) {
  return {
    description,
    inputSchema,
    execute: (input: unknown, signal?: AbortSignal) => run(inputSchema.parse(input), signal),
  };
}
type Command = {
  description: string;
  inputSchema: z.ZodObject;
  execute: (input: unknown, signal?: AbortSignal) => unknown;
};

export function tools(version: string, commands: Record<string, Command>) {
  const server = new McpServer({ name: 'sjtu.jcourse', version });
  for (const [name, command] of Object.entries(commands)) {
    const mutating = 'confirmed' in command.inputSchema.shape;
    server.registerTool(
      'jcourse_' + name,
      {
        description: '选课社区与教务查询 · ' + command.description,
        inputSchema: command.inputSchema,
        annotations: { readOnlyHint: !mutating, destructiveHint: mutating },
      },
      async (args, extra) => {
        extra.signal.throwIfAborted();
        const result = await command.execute(args, extra.signal);
        const data =
          result && typeof result === 'object' && !Array.isArray(result)
            ? { ...result }
            : Array.isArray(result)
              ? { items: result }
              : { result };
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(data) }],
          structuredContent: data,
        };
      },
    );
  }
  return server;
}
