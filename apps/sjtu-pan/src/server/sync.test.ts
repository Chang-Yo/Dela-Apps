import { mkdtemp, mkdir, readFile, writeFile, rm, lstat, utimes } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { serverContext } from '@dela-agent/sdk';
import type { PanResult } from '../contract';
import type { Pan, PanFile } from './api';

const workspace = vi.hoisted(() => ({
  projects: [] as { id: string; name: string; path: string }[],
  root: '',
  settings: new Map<string, string>(),
}));
const context = serverContext(
  { name: '交大云盘', id: 'sjtu.pan', version: '2.0.0', capabilities: [] },
  async (method) => {
    throw new Error(`Unexpected host call ${method}`);
  },
  new AbortController().signal,
  vi.fn(),
  () => () => {},
);
context.workspace.listProjects = async () =>
  workspace.projects.map(({ id, name }) => ({ id, name }));
context.workspace.projectDirectory = async (id) =>
  workspace.projects.find((project) => project.id === id)!.path;
context.workspace.createProject = async (name) => {
  const project = { id: randomUUID(), name, path: join(workspace.root, randomUUID()) };
  await mkdir(project.path);
  workspace.projects.push(project);
  return project;
};
context.storage.get = async <T>(key: string) => (workspace.settings.get(key) as T) ?? null;
context.storage.set = async (key, value) => {
  workspace.settings.set(key, String(value));
};
import { excluded, safeLocalPath, syncProjectFiles, synchronize, validPath } from './sync';

let root: string;
let local: string;
let cloud: Map<string, Buffer>;
let directories: Set<string>;
let modified: Map<string, string>;
let client: Pan;
const directory = 'Golang Learning';
const digest = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
const signal = () => new AbortController().signal;
const result = (): PanResult => ({
  uploaded: 0,
  downloaded: 0,
  imported: 0,
  skipped: 0,
  issues: [],
  cancelled: false,
});
const remotePath = (path: string) => `Dela/projects/${directory}/files/${path}`;

beforeEach(async () => {
  // scanLocal() 会拒绝路径中包含 AppData 的目录，而 Windows 上 os.tmpdir() 位于 AppData\Local\Temp。
  root = await mkdtemp(fileURLToPath(new URL('./.mock-pan-', import.meta.url)));
  local = join(root, 'project');
  await mkdir(local);
  await mkdir(join(root, 'appdata'));
  workspace.root = root;
  workspace.projects = [];
  workspace.settings.clear();
  cloud = new Map();
  modified = new Map();
  directories = new Set();
  client = {
    spaceKey: 'test-space',
    info: async (path) => {
      const value = cloud.get(path);
      if (value)
        return {
          name: posix.basename(path),
          type: 'file',
          localModificationTime: modified.get(path) ?? time(100).toISOString(),
        };
      return directories.has(path) ? { name: posix.basename(path), type: 'dir' } : null;
    },
    list: async (path) => {
      const entries: PanFile[] = [];
      for (const directory of directories)
        if (posix.dirname(directory) === path)
          entries.push({ name: posix.basename(directory), type: 'dir' });
      for (const key of cloud.keys())
        if (posix.dirname(key) === path)
          entries.push({
            name: posix.basename(key),
            type: 'file',
            localModificationTime: modified.get(key) ?? time(100).toISOString(),
          });
      return entries;
    },
    mkdir: async (path) => {
      directories.add(path);
    },
    readJson: async (path) => JSON.parse(cloud.get(path)!.toString()) as unknown,
    download: async (path, target) => {
      const bytes = cloud.get(path)!;
      await writeFile(target, bytes, { flag: 'wx' });
      return digest(bytes);
    },
    upload: async (path, source, hash, overwrite) => {
      const bytes = typeof source === 'string' ? await readFile(source) : source;
      expect(digest(bytes)).toBe(hash);
      if (cloud.has(path) && !overwrite) throw new Error('云盘同名文件');
      cloud.set(path, bytes);
      modified.set(
        path,
        typeof source === 'string'
          ? (await lstat(source)).mtime.toISOString()
          : new Date().toISOString(),
      );
    },
  };
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

const time = (age: number) => new Date(1_700_000_000_000 + age * 1000);
async function localFile(path: string, text: string, age: number) {
  const target = join(local, path);
  await writeFile(target, text);
  await utimes(target, time(age), time(age));
}
function remoteFile(path: string, text: string, age: number) {
  cloud.set(remotePath(path), Buffer.from(text));
  modified.set(remotePath(path), time(age).toISOString());
}

it.each([
  { direction: 'upload', localAge: 200, remoteAge: 100, text: 'local edit' },
  { direction: 'upload', localAge: 100, remoteAge: 200, text: 'cloud edit' },
  { direction: 'upload', localAge: 100, remoteAge: 100, text: 'local edit' },
  { direction: 'pull', localAge: 200, remoteAge: 100, text: 'local edit' },
  { direction: 'pull', localAge: 100, remoteAge: 200, text: 'cloud edit' },
  { direction: 'pull', localAge: 100, remoteAge: 100, text: 'cloud edit' },
] as const)(
  'compares saved times on $direction ($localAge / $remoteAge)',
  async ({ direction, localAge, remoteAge, text }) => {
    await localFile('课程.txt', 'local edit', localAge);
    await localFile('local-only.txt', 'local only', 100);
    await localFile('.env.fixture', 'SECRET', 100);
    remoteFile('课程.txt', 'cloud edit', remoteAge);
    remoteFile('cloud-only.txt', 'cloud only', 100);
    const completed = result();
    await syncProjectFiles(client, local, directory, direction, signal(), completed, () => {});
    expect(completed.issues).toEqual([]);
    if (direction === 'upload') {
      expect(cloud.get(remotePath('课程.txt'))!.toString()).toBe(text);
      expect(cloud.get(remotePath('local-only.txt'))!.toString()).toBe('local only');
      expect(cloud.has(remotePath('.env.fixture'))).toBe(false);
    } else {
      expect(await readFile(join(local, '课程.txt'), 'utf8')).toBe(text);
      expect((await lstat(join(local, '课程.txt'))).mtimeMs).toBe(
        time(Math.max(localAge, remoteAge)).getTime(),
      );
      expect(await readFile(join(local, 'cloud-only.txt'), 'utf8')).toBe('cloud only');
    }
    expect(await readFile(join(local, 'local-only.txt'), 'utf8')).toBe('local only');
    expect(cloud.get(remotePath('cloud-only.txt'))!.toString()).toBe('cloud only');
  },
);

it('uses project names and imports all registered projects only once', async () => {
  const project = { id: randomUUID(), name: directory, path: local };
  workspace.projects.push(project);
  await localFile('main.go', 'source', 100);
  const uploaded = result();
  await synchronize(context, client, 'upload', project, signal(), uploaded, () => {});
  expect(uploaded.issues).toEqual([]);
  expect(JSON.parse(cloud.get(`Dela/projects/${directory}/project.json`)!.toString())).toEqual({
    format: 'dela-project',
    version: 2,
    uploadedAt: expect.any(String),
  });
  expect(cloud.get(remotePath('main.go'))!.toString()).toBe('source');
  remoteFile('main.go', 'cloud replacement', 200);
  await synchronize(context, client, 'pull', undefined, signal(), result(), () => {});
  expect(await readFile(join(local, 'main.go'), 'utf8')).toBe('cloud replacement');
  workspace.projects = [];
  const imported = result();
  await synchronize(context, client, 'pull', undefined, signal(), imported, () => {});
  expect(imported.issues).toEqual([]);
  expect(imported.imported).toBe(1);
  expect(workspace.projects[0]!.name).toBe(directory);
  expect(await readFile(join(workspace.projects[0]!.path, 'main.go'), 'utf8')).toBe(
    'cloud replacement',
  );
  const repeated = result();
  await synchronize(context, client, 'pull', undefined, signal(), repeated, () => {});
  expect(repeated.imported).toBe(0);
  expect(repeated.downloaded).toBe(0);
  expect(repeated.issues).toEqual([]);
});

it('requires a pull after another device uploads, then allows newer local files to upload', async () => {
  const project = { id: randomUUID(), name: directory, path: local };
  workspace.projects.push(project);
  await localFile('main.go', 'first upload', 100);
  await synchronize(context, client, 'upload', project, signal(), result(), () => {});
  const markerPath = `Dela/projects/${directory}/project.json`;
  const nextUpload = new Date(Date.now() + 1000).toISOString();
  cloud.set(
    markerPath,
    Buffer.from(JSON.stringify({ format: 'dela-project', version: 2, uploadedAt: nextUpload })),
  );
  remoteFile('main.go', 'another device', 200);
  await localFile('main.go', 'newest local', 300);
  await expect(
    synchronize(context, client, 'upload', project, signal(), result(), () => {}),
  ).rejects.toThrow('先拉取');
  expect(cloud.get(remotePath('main.go'))!.toString()).toBe('another device');
  const pulled = result();
  await synchronize(context, client, 'pull', project, signal(), pulled, () => {});
  expect(pulled.issues).toEqual([]);
  expect(await readFile(join(local, 'main.go'), 'utf8')).toBe('newest local');
  const uploaded = result();
  await synchronize(context, client, 'upload', project, signal(), uploaded, () => {});
  expect(uploaded.issues).toEqual([]);
  expect(cloud.get(remotePath('main.go'))!.toString()).toBe('newest local');
  expect([...workspace.settings.values()][0]).not.toBe(nextUpload);
  workspace.settings.clear();
  await expect(
    synchronize(context, client, 'upload', project, signal(), result(), () => {}),
  ).rejects.toThrow('先拉取');
});

it('keeps the seen project version unchanged when pulling fails', async () => {
  const project = { id: randomUUID(), name: directory, path: local };
  workspace.projects.push(project);
  await localFile('main.go', 'saved', 100);
  await synchronize(context, client, 'upload', project, signal(), result(), () => {});
  const seen = [...workspace.settings.values()][0];
  const markerPath = `Dela/projects/${directory}/project.json`;
  cloud.set(
    markerPath,
    Buffer.from(
      JSON.stringify({
        format: 'dela-project',
        version: 2,
        uploadedAt: new Date(Date.now() + 1000).toISOString(),
      }),
    ),
  );
  remoteFile('main.go', 'remote', 200);
  client.download = async (_path, target) => {
    await writeFile(target, 'partial');
    throw new Error('connection lost');
  };
  const pulled = result();
  await synchronize(context, client, 'pull', project, signal(), pulled, () => {});
  expect(pulled.issues).toHaveLength(1);
  expect([...workspace.settings.values()][0]).toBe(seen);
  expect(await readFile(join(local, 'main.go'), 'utf8')).toBe('saved');
  expect(pulled.downloaded).toBe(0);
  await expect(
    synchronize(context, client, 'upload', project, signal(), result(), () => {}),
  ).rejects.toThrow('先拉取');
});

it('preserves edits made while a download is in progress', async () => {
  await localFile('main.go', 'before', 50);
  cloud.set(remotePath('main.go'), Buffer.from('remote'));
  const download = client.download;
  client.download = async (path, target) => {
    await writeFile(join(local, 'main.go'), 'edited during transfer');
    return download(path, target);
  };
  const pulled = result();
  await syncProjectFiles(client, local, directory, 'pull', signal(), pulled, () => {});
  expect(await readFile(join(local, 'main.go'), 'utf8')).toBe('edited during transfer');
  expect(pulled.issues).toHaveLength(1);
});

it('rejects escaping paths, excludes credentials and refuses private app directories', async () => {
  for (const path of ['../outside', '/absolute', 'C:/secret', 'a\\b', 'a/../b', 'CON.txt', 'file.'])
    expect(validPath(path)).toBe(false);
  for (const path of [
    '.env',
    'src/.env.local',
    '.git/config',
    'node_modules/a.js',
    'cert.pem',
    '.ssh/config',
    '.npmrc',
    'credentials.json',
    'token.txt',
    'config/id_ed25519',
    '.aws/credentials',
    'src/.dela/settings.json',
    'user/.codex/auth.json',
    '.secrets/key.txt',
    'service-account.json',
    '.git-credentials',
  ])
    expect(excluded(path)).toBe(true);
  expect(excluded('Moments/课程笔记.md')).toBe(false);
  await expect(safeLocalPath(local, '../outside', true)).rejects.toThrow();
  await expect(
    syncProjectFiles(
      client,
      join(root, 'appdata'),
      directory,
      'upload',
      signal(),
      result(),
      () => {},
    ),
  ).rejects.toThrow('应用数据');
});

it('上传确认后项目路径变化时拒绝同步', async () => {
  const project = { id: randomUUID(), name: directory, path: local };
  workspace.projects = [{ ...project, path: join(root, 'replacement') }];
  await expect(
    synchronize(context, client, 'upload', project, signal(), result(), () => {}),
  ).rejects.toThrow('项目位置或名称已变化');
  expect(cloud.size).toBe(0);
});

it('项目目录包含符号链接时跳过上传，并拒绝通过链接写入外部文件', async () => {
  const outside = join(root, 'private');
  await mkdir(outside);
  const { symlink } = await import('node:fs/promises');
  await symlink(outside, join(local, 'alias'), 'junction');
  await writeFile(join(outside, 'document.txt'), 'private');
  const attempt = result();
  await syncProjectFiles(client, local, directory, 'upload', signal(), attempt, () => {});
  expect(attempt.skipped).toBe(1);
  expect(cloud.size).toBe(0);
  directories.add(remotePath('alias'));
  remoteFile('alias/document.txt', 'changed', 200);
  const pull = result();
  await syncProjectFiles(client, local, directory, 'pull', signal(), pull, () => {});
  expect(pull.issues[0]).toContain('符号链接');
  expect(await readFile(join(outside, 'document.txt'), 'utf8')).toBe('private');
});
