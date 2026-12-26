// node scripts/smoke.ts <directory>
// 正式包固定发布者。CI 用一次性密钥签名时，显式传入开发公钥的 SHA-256 指纹。
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { createInterface } from 'node:readline';
import { AppHost, inspectPackage, type AppPackage, type InstalledApp } from '@dela-agent/app-host';
import { channel } from '@dela-agent/sdk/channel';
import type { Call } from '@dela-agent/sdk';

const publisher =
  process.env.DELA_SMOKE_PUBLISHER ??
  'ec1f2d68236007ed3487d7f1747ea0eb25190e2ee48e5789b6e88932e9a6f077';
const required = new Map([
  ['delion.proofreader', null],
  ['sjtu.academics', 'academics_study_progress'],
  ['sjtu.campus', null],
  ['sjtu.canvas', 'get_canvas_status'],
  ['sjtu.classroom', 'list_classroom_courses'],
  ['sjtu.jcourse', 'jcourse_me'],
  ['sjtu.jwc', 'list_jwc_notices'],
  ['sjtu.mail', 'list_mail_folders'],
  ['sjtu.pan', null],
  ['sjtu.shuiyuan', 'shuiyuan_status'],
  ['sjtu.timetable', 'query_schedule'],
]);

function entries({ manifest, files }: AppPackage) {
  const { id, runtime, contributes: c } = manifest;
  assert.equal(runtime?.entry, 'dist/server.cjs', id + ' 缺少应用后端');
  const managed = !!required.get(id);
  assert.equal(c.mcpServers.length, managed ? 1 : 0, id + ' MCP 数量不符');
  assert.ok(
    c.mcpServers.every((server) => 'managed' in server && server.managed),
    id + ' 需要托管 MCP',
  );
  assert.equal(c.skills.length, managed ? 1 : 0, id + ' 技能数量不符');
  for (const skill of c.skills) {
    const content = files.get(skill + '/SKILL.md')!.toString('utf8');
    const [, meta, body] = content.split(/^---\s*$/m);
    assert.ok(
      meta && /^name: +\S+/m.test(meta) && /^description: +\S+/m.test(meta) && body?.trim(),
      id + ' 技能入口不完整',
    );
  }
  assert.equal(c.views.length, id === 'sjtu.academics' ? 0 : 1, id + ' 页面数量不符');
  for (const { entry } of c.views) {
    assert.ok(files.get('dist/kynthos-license.txt')?.length, id + ' 缺少 Kynthos 许可文件');
    const html = files.get(entry)!.toString('utf8');
    assert.match(html, /<script\b[^>]+\bsrc=/i, id + ' 页面缺少脚本');
    for (const ref of html.matchAll(/<(?:script|link)\b[^>]*?\b(?:src|href)=["']([^"']+)["']/gi)) {
      const path = ref[1]!;
      assert.ok(
        path.startsWith('./') && !path.split('/').includes('..'),
        id + ' 页面资源必须来自应用目录',
      );
      assert.ok(
        files.get(posix.join(posix.dirname(entry), path))?.length,
        id + ' 缺少页面资源 ' + path,
      );
    }
  }
}

async function install(directory: string, host: AppHost) {
  assert.match(publisher, /^[0-9a-f]{64}$/, '请提供完整的发布密钥指纹');
  const names = (await readdir(directory)).filter((file) => file.endsWith('.delaapp')).sort();
  assert.equal(names.length, required.size, '请提供完整且不重复的应用包');
  for (const name of names) {
    // 与桌面端共用 ZIP 安全检查、SDK verifyFiles 验签和 validateFiles 清单校验。
    const pkg = await inspectPackage(join(directory, name));
    const id = pkg.manifest.id;
    assert.equal(pkg.publisher, publisher, id + ' 发布密钥不匹配');
    assert.ok(
      required.has(id) && !host.list().some((app) => app.id === id),
      '未知或重复应用 ' + id,
    );
    entries(pkg);
    host.install(pkg);
  }
}

// 无用户数据。仅模拟空白状态和未登录的只读连接，未列出的宿主操作一律失败。
function emptyHost(app: InstalledApp, data: string) {
  let unexpected: string | undefined;
  function handle(method: string, input: unknown) {
    switch (method) {
      case 'app.identity': {
        const { id, name, version } = app.manifest;
        return {
          id,
          name,
          version,
          capabilities: ['workspace', 'editor', 'agent', 'workbench', 'notifications', 'library'],
        };
      }
      case 'permissions.query':
        return app.grants.includes(String(input));
      case 'editor.getSelection':
        return null;
      case 'storage.directory':
        return data;
      case 'storage.get':
      case 'secrets.get':
        return null;
      case 'browser.hasCookies':
      case 'secrets.has':
        return false;
      case 'workspace.listProjects':
      case 'connections.list':
        return [];
      case 'connections.call': {
        const request = input as { name: string; input: unknown };
        if (request.input === 'account' && request.name === 'sjtu.campus/teaching.read')
          return null;
        if (
          app.id === 'sjtu.classroom' &&
          request.name === 'sjtu.campus/classroom.read' &&
          typeof request.input === 'string' &&
          request.input.startsWith('https://v.sjtu.edu.cn/')
        )
          return { status: 401 };
        if (app.id === 'sjtu.academics' && request.name === 'sjtu.campus/teaching.read') {
          const query = request.input as { interactive?: boolean; method?: string };
          if (query?.interactive === false && query?.method === 'GET')
            return { status: 401, headers: {}, body: '' };
        }
      }
    }
    unexpected = method;
    throw new Error('离线宿主不支持 ' + method);
  }
  return {
    handle,
    check: () => assert.equal(unexpected, undefined, '意外的宿主调用 ' + unexpected),
  };
}

async function probe(id: string, call: Call) {
  const provide = (method: string, input?: unknown) => call('host.provide', { method, input });
  switch (id) {
    case 'delion.proofreader':
      await assert.rejects(call('read', 'selection'), /文档/);
      break;
    case 'sjtu.campus':
    case 'sjtu.canvas':
    case 'sjtu.shuiyuan':
      assert.partialDeepStrictEqual(await call('state'), { connected: false });
      assert.equal(await provide('account'), null);
      break;
    case 'sjtu.classroom':
      await assert.rejects(call('courses'), /登录/);
      break;
    case 'sjtu.jcourse':
      assert.equal(await call('configured'), false);
      break;
    case 'sjtu.jwc':
      assert.equal(await provide('account'), 'students');
      break;
    case 'sjtu.mail':
      assert.partialDeepStrictEqual(await call('state'), {
        account: null,
        sync: { phase: 'idle' },
      });
      break;
    case 'sjtu.pan':
      await provide('startup');
      assert.deepEqual(await call('projects'), []);
      assert.partialDeepStrictEqual(await call('state'), { busy: false, result: null });
      break;
    case 'sjtu.timetable': {
      const snapshot = await call<{ lessons: unknown[]; lastSyncedAt: string | null }>('state');
      assert.deepEqual(snapshot.lessons, []);
      assert.equal(snapshot.lastSyncedAt, null);
      break;
    }
    // 学业应用只提供 MCP 工具，在下方验证未登录的调用。
  }
}

async function run(app: InstalledApp, data: string) {
  await mkdir(data, { mode: 0o700 });
  const guard = join(import.meta.dirname, 'smoke', 'offline.cjs');
  const child = fork(join(app.directory, app.manifest.runtime!.entry), [], {
    cwd: data,
    silent: true,
    env: {
      SystemRoot: process.env.SystemRoot,
      HOME: data,
      USERPROFILE: data,
      TEMP: data,
      TMP: data,
      TMPDIR: data,
    },
    execArgv: [
      '--permission',
      '--allow-fs-read=' + app.directory,
      '--allow-fs-read=' + data,
      '--allow-fs-write=' + data,
      '--allow-fs-read=' + guard,
      '--require',
      guard,
    ],
  });
  // Windows 的 IPC 子进程主动断开后可能只触发 exit。
  const exited = once(child, 'exit');
  let stderr = '';
  child.stderr!.on('data', (chunk) => {
    stderr = (stderr + String(chunk)).slice(-1000);
  });
  let stage = '启动后端';
  const timeout = setTimeout(() => child.kill('SIGKILL'), 20000);
  const host = emptyHost(app, data);
  const rpc = channel(
    (packet) => child.send(packet),
    host.handle,
    () => {},
  );
  child.on('message', rpc.receive);
  child.once('exit', rpc.close);
  child.stdin!.once('error', rpc.close);
  const lines = createInterface({ input: child.stdout! })[Symbol.asyncIterator]();
  let seq = 0;
  async function mcp(method: string, params: unknown = {}) {
    stage = method;
    const id = ++seq;
    child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    const line = await lines.next();
    assert.ok(!line.done, '应用未返回 MCP 响应');
    const response = JSON.parse(line.value);
    assert.equal(response.jsonrpc, '2.0');
    assert.equal(response.id, id);
    assert.ok(!response.error && response.result, method + ' 失败');
    return response.result;
  }
  try {
    stage = '空白状态检查';
    await probe(app.id, rpc.call);
    const expected = required.get(app.id);
    if (!expected) return 0;
    const { serverInfo, capabilities } = await mcp('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'dela-apps-smoke', version: '1.0.0' },
    });
    assert.equal(serverInfo.name, app.id);
    assert.equal(serverInfo.version, app.manifest.version);
    assert.ok(capabilities.tools);
    child.stdin!.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    const { tools, nextCursor } = await mcp('tools/list');
    assert.ok(Array.isArray(tools) && !nextCursor, '需要完整的工具列表');
    const names = new Set<string>();
    for (const tool of tools) {
      assert.ok(
        typeof tool.name === 'string' && tool.name.trim() && tool.inputSchema?.type === 'object',
        '工具定义无效',
      );
      assert.ok(!names.has(tool.name), '工具名称重复');
      names.add(tool.name);
    }
    assert.ok(names.has(expected), app.id + ' 缺少 ' + expected);
    if (app.id === 'sjtu.academics') {
      const result = await mcp('tools/call', { name: expected, arguments: {} });
      assert.ok(
        result.isError &&
          result.content.some((item: { text: string }) => item.text.includes('登录')),
        '学业查询未返回登录提示',
      );
    }
    return names.size;
  } finally {
    if (child.connected) {
      stage = '关闭后端';
      child.disconnect();
    }
    const [code, signal] = await exited.finally(() => clearTimeout(timeout));
    assert.equal(
      code,
      0,
      app.id + ' ' + stage + '时退出异常 ' + String(signal ?? code) + ' ' + stderr,
    );
    host.check();
  }
}

const [directory, ...extra] = process.argv.slice(2);
assert.ok(directory && !extra.length, '用法：node scripts/smoke.ts <directory>');
const root = await mkdtemp(join(tmpdir(), 'dela-app-smoke-'));
const host = new AppHost(join(root, 'host'), () => () => {});
try {
  // 全部包都通过验签、发布者和入口检查后才执行任何后端。
  await install(directory, host);
  console.log('已核对发布密钥指纹', publisher);
  let count = 0;
  for (const app of host.list()) {
    try {
      const tools = await run(app, join(root, app.id));
      count += tools;
      console.log(app.id, app.manifest.version, '通过，MCP 工具数', tools);
    } catch (cause) {
      throw new Error(app.id + ' 离线检查失败', { cause });
    }
  }
  console.log('离线检查通过，应用数', host.list().length, '工具数', count);
} finally {
  host.close();
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
