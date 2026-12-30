import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolvePnpmCommand } from './pnpm-command.mjs';

describe('resolvePnpmCommand', () => {
  const args = ['--filter', '@dela-apps/*', 'run', 'pack'];

  it('routes .cjs, .js, and .mjs pnpm scripts through node on Windows and Linux', () => {
    for (const ext of ['.cjs', '.js', '.mjs']) {
      const winScript = `C:\\tools\\pnpm${ext}`;
      expect(resolvePnpmCommand(winScript, args, 'win32', 'C:\\node\\node.exe')).toEqual({
        command: 'C:\\node\\node.exe',
        args: [winScript, ...args],
        windowsVerbatimArguments: false,
      });
      const nixScript = `/opt/pnpm/bin/pnpm${ext}`;
      expect(resolvePnpmCommand(nixScript, args, 'linux', '/usr/bin/node')).toEqual({
        command: '/usr/bin/node',
        args: [nixScript, ...args],
        windowsVerbatimArguments: false,
      });
    }
  });

  it('routes .cmd and .bat wrappers through ComSpec with verbatim quoting on Windows', () => {
    for (const ext of ['.cmd', '.bat']) {
      const wrapper = `C:\\my npm\\pnpm${ext}`;
      expect(
        resolvePnpmCommand(wrapper, args, 'win32', 'C:\\node\\node.exe', 'C:\\Windows\\cmd.exe'),
      ).toEqual({
        command: 'C:\\Windows\\cmd.exe',
        args: ['/d', '/s', '/c', `""${wrapper}" "--filter" "@dela-apps/*" "run" "pack""`],
        windowsVerbatimArguments: true,
      });
    }
  });

  it('executes native binaries directly', () => {
    const winExe = 'C:\\pnpm\\pnpm.exe';
    expect(resolvePnpmCommand(winExe, args, 'win32', 'C:\\node\\node.exe')).toEqual({
      command: winExe,
      args,
      windowsVerbatimArguments: false,
    });
    const nixBin = '/usr/bin/pnpm';
    expect(resolvePnpmCommand(nixBin, args, 'linux', '/usr/bin/node')).toEqual({
      command: nixBin,
      args,
      windowsVerbatimArguments: false,
    });
  });

  it.runIf(process.platform === 'win32')(
    'preserves spaces, ampersands, metacharacters, and trailing backslashes via real cmd.exe',
    () => {
      const root = mkdtempSync(join(tmpdir(), 'dela-cmd-test-'));
      try {
        const normalDir = join(root, 'bin');
        const spaceDir = join(root, 'my tools');
        mkdirSync(normalDir);
        mkdirSync(spaceDir);
        const echoScript = join(root, 'echo.mjs');
        writeFileSync(echoScript, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));');
        const body = `@echo off\r\n"${process.execPath}" "${echoScript}" %*\r\n`;
        const normalCmd = join(normalDir, 'echo.cmd');
        const spaceCmd = join(spaceDir, 'my pnpm.cmd');
        writeFileSync(normalCmd, body);
        writeFileSync(spaceCmd, body);

        const cases: [string, string[]][] = [
          [normalCmd, ['--filter', '@dela-apps/*', 'run', 'pack']],
          [normalCmd, ['--key', 'C:\\My Keys\\a b.pem', '--out', 'C:\\out dir']],
          [spaceCmd, ['--filter', '@dela-apps/*', 'run', 'pack']],
          [spaceCmd, ['--key', 'C:\\My Keys\\a b.pem', '--out', 'C:\\out dir']],
          [normalCmd, ['a&b', 'c|d', '(e)', 'f^g', 'x & y', 'hi!']],
          [spaceCmd, ['C:\\dir\\', 'a&b c', 'plain']],
          [normalCmd, ['C:\\out\\%W0_TEST_VAR%\\', '%W0_TEST_VAR%', '100%']],
          [spaceCmd, ['C:\\out\\%W0_TEST_VAR%\\', '%W0_TEST_VAR%', '100%']],
        ];

        for (const [cmd, testArgs] of cases) {
          const resolved = resolvePnpmCommand(cmd, testArgs, 'win32');
          const res = spawnSync(resolved.command, resolved.args, {
            windowsVerbatimArguments: resolved.windowsVerbatimArguments,
            encoding: 'utf8',
            env: { ...process.env, W0_TEST_VAR: 'expanded' },
          });
          expect(res.error).toBeUndefined();
          expect(res.status).toBe(0);
          expect(JSON.parse(res.stdout)).toEqual(testArgs);
        }
      } finally {
        rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      }
    },
  );

  it('rejects arguments containing both double quotes and percent signs for Windows batch wrappers', () => {
    expect(() => resolvePnpmCommand('C:\\tools\\pnpm.cmd', ['a"%W0_TEST_VAR%"b'], 'win32')).toThrow(
      /quotes and %/,
    );
  });
});
