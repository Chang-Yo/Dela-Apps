export interface ResolvedCommand {
  command: string;
  args: string[];
  windowsVerbatimArguments: boolean;
}

export function resolvePnpmCommand(
  execPath: string,
  args: string[],
  platform?: NodeJS.Platform,
  nodeExecPath?: string,
  comSpec?: string,
): ResolvedCommand;
