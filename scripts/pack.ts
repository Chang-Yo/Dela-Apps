// 全部应用共享一个发布者。CI 一律使用一次性密钥，发布命令只传递私钥路径给 SDK。
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { generateKeyPairSync, createPublicKey } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { digest } from '@dela-agent/sdk/signing';
import { resolvePnpmCommand } from './pnpm-command.mjs';

const { values } = parseArgs({
  options: { test: { type: 'boolean' }, key: { type: 'string' }, out: { type: 'string' } },
});
const pnpm = process.env.npm_execpath;
assert(pnpm, '请使用 pnpm run pack');
if (values.test && (values.key || values.out)) throw new Error('测试不使用外部签名或输出目录');
const scratch = values.test ? mkdtempSync(join(tmpdir(), 'dela-apps-')) : undefined;
try {
  const key = values.key
    ? resolve(values.key)
    : join(scratch ?? join(homedir(), '.dela-dev', 'keys'), 'dela-apps.pem');
  const out = values.out ? resolve(values.out) : resolve(scratch ?? '.', 'artifacts');
  const env = { ...process.env };
  if (!values.key) {
    if (!existsSync(key)) {
      if (!scratch)
        mkdirSync(join(homedir(), '.dela-dev', 'keys'), { recursive: true, mode: 0o700 });
      const { privateKey } = generateKeyPairSync('ed25519');
      writeFileSync(key, privateKey.export({ type: 'pkcs8', format: 'pem' }), {
        flag: 'wx',
        mode: 0o600,
      });
    }
    env.DELA_SMOKE_PUBLISHER = digest(
      createPublicKey(readFileSync(key)).export({ type: 'spki', format: 'der' }),
    );
  } else {
    // 正式制品必须由原发布者签名。
    delete env.DELA_SMOKE_PUBLISHER;
  }
  const packCommand = resolvePnpmCommand(pnpm, [
    '--filter',
    '@dela-apps/*',
    '--fail-if-no-match',
    'run',
    'pack',
    '--key',
    key,
    '--out',
    out,
  ]);
  const packResult = spawnSync(packCommand.command, packCommand.args, {
    stdio: 'inherit',
    windowsVerbatimArguments: packCommand.windowsVerbatimArguments,
  });
  if (packResult.error) throw packResult.error;
  if (packResult.status !== 0) {
    throw new Error(`打包命令失败，退出码 ${String(packResult.status ?? packResult.signal)}`);
  }
  const smokeResult = spawnSync(process.execPath, ['scripts/smoke.ts', out], {
    env,
    stdio: 'inherit',
  });
  if (smokeResult.error) throw smokeResult.error;
  if (smokeResult.status !== 0) {
    throw new Error(`离线检查失败，退出码 ${String(smokeResult.status ?? smokeResult.signal)}`);
  }
} finally {
  if (scratch) rmSync(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}
