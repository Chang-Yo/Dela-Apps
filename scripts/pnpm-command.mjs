function quoteCmdSegment(segment) {
  return '"' + segment.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1') + '"';
}

function quoteCmdToken(token) {
  if (/[\r\n\0]/.test(token)) {
    throw new Error('Invalid control character in command argument');
  }
  if (token.includes('"') && token.includes('%')) {
    throw new Error(
      'Cannot safely pass an argument containing both quotes and % through a Windows batch wrapper; invoke pnpm via its JavaScript entrypoint',
    );
  }
  return token.split('%').map(quoteCmdSegment).join('^%');
}

export function resolvePnpmCommand(
  execPath,
  args,
  platform = process.platform,
  nodeExecPath = process.execPath,
  comSpec = process.env.ComSpec ?? 'cmd.exe',
) {
  if (/\.[cm]?js$/i.test(execPath)) {
    return {
      command: nodeExecPath,
      args: [execPath, ...args],
      windowsVerbatimArguments: false,
    };
  }
  if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(execPath)) {
    const commandLine = '"' + [quoteCmdToken(execPath), ...args.map(quoteCmdToken)].join(' ') + '"';
    return {
      command: comSpec,
      args: ['/d', '/s', '/c', commandLine],
      windowsVerbatimArguments: true,
    };
  }
  return { command: execPath, args, windowsVerbatimArguments: false };
}
