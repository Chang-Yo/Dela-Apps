import { homedir } from 'node:os';
import type { AppContext, AppProject } from '@dela-agent/sdk';
import { lstat, mkdir, readdir, rename, rm, utimes, realpath } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { openSource } from './api';
import type { PanResult } from '../contract';
import type { Pan, PanFile } from './api';

const cloudRoot = 'Dela/projects';
const markerSchema = z.object({
  format: z.literal('dela-project'),
  version: z.literal(2),
  uploadedAt: z.iso.datetime(),
});
const nameKey = (name: string) => name.normalize('NFC').toLowerCase();
const versionKey = (space: string, name: string) =>
  'project-' +
  createHash('sha256')
    .update(JSON.stringify([space, nameKey(name)]))
    .digest('hex');

const privateDirectories = new Set([
  '.dela',
  '.dela-dev',
  '.ssh',
  '.gnupg',
  '.aws',
  '.azure',
  '.kube',
  '.docker',
  '.codex',
  '.config',
  '.password-store',
  'appdata',
  'app-data',
  '.credentials',
  '.secrets',
  '.git',
  '.svn',
  '.hg',
]);
const ignoredDirectories = new Set([
  ...privateDirectories,
  '.idea',
  '.vscode',

  'node_modules',
  'dist',
  'build',
  'coverage',
  '.next',
  '.nuxt',
  '.cache',
  '.vite',
  'target',
  '.venv',
  'venv',
  '__pycache__',
]);

export function excluded(path: string): boolean {
  return path.split('/').some((name) => {
    const lower = name.toLowerCase();
    return (
      ignoredDirectories.has(lower) ||
      lower.startsWith('.env') ||
      lower.startsWith('.dela-cloud-') ||
      /\.(?:pem|key|p12|pfx|jks|keystore|ppk|kdbx)$/.test(lower) ||
      /^(?:\.?credentials?|\.?secrets?|\.?tokens?|\.?passwords?|\.?cookies?|service[-_]?account|client[-_]?secret)(?:[-_.]|$)/.test(
        lower,
      ) ||
      ['.git-credentials', '.yarnrc.yml', '.authinfo', 'auth.json', 'kubeconfig'].includes(lower) ||
      /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/.test(lower) ||
      ['.ds_store', 'thumbs.db', '.npmrc', '.pypirc', '.netrc'].includes(lower)
    );
  });
}

export function validPath(path: string): boolean {
  return (
    path.length > 0 &&
    path
      .split('/')
      .every(
        (part) =>
          part.length > 0 &&
          part !== '.' &&
          part !== '..' &&
          !/[\\<>:"|?*]/.test(part) &&
          [...part].every((character) => character.charCodeAt(0) >= 32) &&
          !/[\u202A-\u202E\u2066-\u2069]/.test(part) &&
          !/[. ]$/.test(part) &&
          !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part),
      )
  );
}

async function fileHash(path: string, signal: AbortSignal): Promise<string | null> {
  try {
    const handle = await openSource(path);
    try {
      const hash = createHash('sha256');
      for await (const chunk of handle.createReadStream({ signal, autoClose: false }))
        hash.update(chunk);
      return hash.digest('hex');
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export async function safeLocalPath(root: string, path: string, createParents = false) {
  if (!validPath(path)) throw new Error('文件名无法安全保存到本机');
  const target = resolve(root, ...path.split('/'));
  const rel = relative(resolve(root), target);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new Error('文件路径超出项目目录');
  let current = root;
  const parts = path.split('/');
  for (let index = 0; index <= parts.length; index++) {
    if (index > 0) current = join(current, parts[index - 1]!);
    let stats;
    try {
      stats = await lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (index === 0) throw new Error('本地项目目录不存在');
      if (createParents && index < parts.length) await mkdir(current);
      continue;
    }
    if (stats.isSymbolicLink() || (index < parts.length && !stats.isDirectory()))
      throw new Error('路径包含符号链接或非目录，已跳过');
  }
  return target;
}

async function scanLocal(root: string, signal: AbortSignal, result: PanResult) {
  // 宿主已排除 Delion 数据目录。再次排除磁盘根、用户主目录及常见凭据目录。
  const absolute = resolve(root);
  if (
    !isAbsolute(root) ||
    absolute === dirname(absolute) ||
    relative(absolute, homedir()) === '' ||
    absolute.split(/[\\/]/).some((part) => privateDirectories.has(part.toLowerCase())) ||
    /(?:^|[\\/])library[\\/]application support(?:[\\/]|$)/i.test(absolute)
  )
    throw new Error('项目目录包含应用数据或凭据，请选择独立的项目文件夹');
  const canonicalRoot = await realpath(root);
  if (relative(absolute, canonicalRoot) !== '')
    throw new Error('项目父目录包含符号链接，请选择真实目录');
  const names = new Set<string>();
  const files = new Map<string, { hash: string; modifiedAt: number }>();
  const walk = async (path: string) => {
    signal.throwIfAborted();
    for (const item of await readdir(join(root, path), { withFileTypes: true })) {
      const key = path ? `${path}/${item.name}` : item.name;
      if (excluded(key) || item.isSymbolicLink()) {
        result.skipped++;
        continue;
      }
      if (!validPath(key)) {
        result.issues.push(`${key}：文件名不适合跨设备同步`);
        result.skipped++;
        continue;
      }
      const folded = nameKey(key);
      if (names.has(folded)) throw new Error('本机项目包含大小写或 Unicode 重名文件，请先整理');
      names.add(folded);
      if (item.isDirectory()) await walk(key);
      else if (item.isFile()) {
        const target = await safeLocalPath(root, key);
        const stats = await lstat(target);
        if (stats.nlink !== 1) {
          result.skipped++;
          continue;
        }
        const hash = await fileHash(target, signal);
        if (hash) files.set(key, { hash, modifiedAt: Math.floor(stats.mtimeMs) });
      }
    }
  };
  const stats = await lstat(root);
  if (stats.isSymbolicLink() || !stats.isDirectory())
    throw new Error('请选择本地项目目录，符号链接目录不参与同步');
  await walk('');
  return files;
}

async function scanRemote(client: Pan, root: string, result: PanResult, signal: AbortSignal) {
  const files = new Map<string, PanFile>();
  const names = new Set<string>();
  const walk = async (path: string) => {
    for (const item of await client.list(path ? `${root}/${path}` : root)) {
      signal.throwIfAborted();
      if (!item.name || item.name.includes('/') || !validPath(item.name))
        throw new Error('云盘项目包含不支持的文件名');
      const key = path ? `${path}/${item.name}` : item.name;
      if (excluded(key)) {
        result.skipped++;
        continue;
      }
      const folded = key.normalize('NFC').toLowerCase();
      if (names.has(folded))
        throw new Error('云盘项目包含大小写或 Unicode 重名文件，请先在云盘整理');
      names.add(folded);
      if (item.type === 'dir') await walk(key);
      else files.set(key, item);
    }
  };
  await walk('');
  return files;
}

export async function syncProjectFiles(
  client: Pan,
  root: string,
  cloudDirectory: string,
  direction: 'upload' | 'pull',
  signal: AbortSignal,
  result: PanResult,
  progress: (message: string) => void,
) {
  if (!validPath(cloudDirectory) || cloudDirectory.includes('/') || excluded(cloudDirectory))
    throw new Error('项目名不适合跨设备同步');
  const remoteRoot = `${cloudRoot}/${cloudDirectory}/files`;
  progress(`扫描 ${basename(root)}`);
  const local = await scanLocal(root, signal, result);
  const remote = await scanRemote(client, remoteRoot, result, signal);
  const localNames = new Map([...local.keys()].map((key) => [nameKey(key), key]));
  for (const key of remote.keys()) {
    const existing = localNames.get(nameKey(key));
    if (existing && existing !== key)
      throw new Error('同一路径在本机和云盘的大小写或 Unicode 拼写不同，请统一后重试');
  }

  for (const path of direction === 'upload' ? local.keys() : remote.keys()) {
    signal.throwIfAborted();
    progress(`${direction === 'upload' ? '上传' : '拉取'} ${basename(root)} / ${path}`);
    try {
      const remotePath = `${remoteRoot}/${path}`;
      const localFile = local.get(path);
      const remoteFile = remote.get(path);
      const remoteTime = remoteFile
        ? Date.parse(
            remoteFile.localModificationTime ??
              remoteFile.modificationTime ??
              remoteFile.creationTime ??
              '',
          )
        : null;
      if (remoteFile && !Number.isFinite(remoteTime))
        throw new Error('云端文件缺少有效修改时间，请重新上传该文件');
      if (
        localFile &&
        remoteTime !== null &&
        (direction === 'upload'
          ? localFile.modifiedAt < remoteTime
          : localFile.modifiedAt > remoteTime)
      ) {
        result.skipped++;
        continue;
      }
      if (direction === 'upload') {
        let directory = remoteRoot;
        for (const part of path.split('/').slice(0, -1)) {
          directory += `/${part}`;
          await client.mkdir(directory);
        }
        const source = await safeLocalPath(root, path);
        if ((await fileHash(source, signal)) !== localFile?.hash)
          throw new Error('本机文件在扫描后发生变化，请重新上传');
        await client.upload(remotePath, source, localFile.hash, Boolean(remoteFile));
        result.uploaded++;
      } else {
        const target = await safeLocalPath(root, path, true);
        const staged = join(dirname(target), `.dela-cloud-${randomUUID()}.tmp`);
        try {
          const hash = await client.download(remotePath, staged);
          await safeLocalPath(root, path);
          const current = await fileHash(target, signal);
          if (current !== (localFile?.hash ?? null))
            throw new Error('本地文件在拉取期间发生变化，请保存后重新拉取');
          signal.throwIfAborted();
          const modifiedAt = new Date(remoteTime!);
          if (hash === current) {
            if (localFile!.modifiedAt !== remoteTime) await utimes(target, new Date(), modifiedAt);
            continue;
          }
          const stagedInfo = await lstat(staged);
          if (!stagedInfo.isFile() || stagedInfo.isSymbolicLink() || stagedInfo.nlink !== 1)
            throw new Error('临时文件已被替换，请重试');
          await utimes(staged, new Date(), modifiedAt);
          await safeLocalPath(root, path);
          signal.throwIfAborted();
          await rename(staged, target);
          result.downloaded++;
        } finally {
          await rm(staged, { force: true });
        }
      }
    } catch (error) {
      if (signal.aborted || (error instanceof Error && [401, 403].includes(Number(error.cause))))
        throw error;
      result.issues.push(
        `${basename(root)}/${path}：${error instanceof Error ? error.message : '同步失败'}`,
      );
    }
  }
}

export async function synchronize(
  context: AppContext,
  client: Pan,
  direction: 'upload' | 'pull',
  requestedProject: (AppProject & { path: string }) | undefined,
  signal: AbortSignal,
  result: PanResult,
  progress: (message: string) => void,
) {
  const localProjects = await context.workspace.listProjects();
  const projectId = requestedProject?.id;
  const requested = projectId ? localProjects.find((item) => item.id === projectId) : undefined;
  if (
    requestedProject &&
    (!requested ||
      (await context.workspace.projectDirectory(requested.id)) !== requestedProject.path ||
      requested.name !== requestedProject.name)
  )
    throw new Error('项目位置或名称已变化，请重新选择项目');
  if (direction === 'upload') {
    if (!requested) throw new Error('请选择要上传的项目');
    const name = requested.name;
    if (name.includes('/') || !validPath(name) || excluded(name))
      throw new Error('项目名称不适合跨设备同步');
    const root = `${cloudRoot}/${name}`;
    const markerPath = `${root}/project.json`;
    const existing = await client.info(markerPath);
    const marker = existing ? markerSchema.parse(await client.readJson(markerPath)) : null;
    const key = versionKey(client.spaceKey, name);
    if (marker && (await context.storage.get(key)) !== marker.uploadedAt)
      throw new Error('云端项目有尚未拉取的上传记录，请先拉取到本地，再上传');
    await client.mkdir('Dela');
    await client.mkdir(cloudRoot);
    await client.mkdir(root);
    await client.mkdir(`${root}/files`);
    await syncProjectFiles(
      client,
      requestedProject!.path,
      name,
      direction,
      signal,
      result,
      progress,
    );
    if (!result.issues.length) {
      const uploadedAt = new Date(
        Math.max(Date.now(), marker ? Date.parse(marker.uploadedAt) + 1 : 0),
      ).toISOString();
      const bytes = Buffer.from(JSON.stringify({ format: 'dela-project', version: 2, uploadedAt }));
      await client.upload(
        markerPath,
        bytes,
        createHash('sha256').update(bytes).digest('hex'),
        Boolean(existing),
      );
      await context.storage.set(key, uploadedAt);
    }
    return;
  }
  if (!(await client.info(cloudRoot))) {
    if (requested) throw new Error('云盘中没有已登记项目，请先上传');
    return;
  }
  const catalog: { name: string; uploadedAt: string }[] = [];
  const names = new Set<string>();
  for (const item of await client.list(cloudRoot)) {
    signal.throwIfAborted();
    if (
      item.type !== 'dir' ||
      item.name.includes('/') ||
      !validPath(item.name) ||
      excluded(item.name)
    )
      continue;
    if (requested && nameKey(item.name) !== nameKey(requested.name)) continue;
    try {
      const path = `${cloudRoot}/${item.name}/project.json`;
      if (!(await client.info(path))) continue;
      const marker = markerSchema.parse(await client.readJson(path));
      const key = nameKey(item.name);
      if (names.has(key)) throw new Error('云盘包含大小写或 Unicode 重名项目，请先整理');
      names.add(key);
      catalog.push({ name: item.name, uploadedAt: marker.uploadedAt });
    } catch (error) {
      if (signal.aborted) throw error;
      result.issues.push(
        `${item.name}：${error instanceof Error ? error.message : '登记读取失败'}`,
      );
    }
  }
  const projects = catalog;
  if (requested && !projects.length) throw new Error('云盘中没有同名的已登记项目，请先上传');
  for (const item of projects) {
    signal.throwIfAborted();
    try {
      progress(`拉取项目 ${item.name}`);
      const matches = (await context.workspace.listProjects()).filter(
        (local) => nameKey(local.name) === nameKey(item.name),
      );
      if (!requested && matches.length > 1)
        throw new Error('本机有多个同名项目，请从具体项目的菜单拉取');
      let project = requested ?? matches[0];
      if (!project) {
        signal.throwIfAborted();
        project = await context.workspace.createProject(item.name);
        result.imported++;
      }
      const issuesBefore = result.issues.length;
      await syncProjectFiles(
        client,
        await context.workspace.projectDirectory(project.id),
        item.name,
        direction,
        signal,
        result,
        progress,
      );
      if (result.issues.length === issuesBefore)
        await context.storage.set(versionKey(client.spaceKey, item.name), item.uploadedAt);
    } catch (error) {
      if (signal.aborted) throw error;
      result.issues.push(
        `云盘项目 ${item.name}：${error instanceof Error ? error.message : '拉取失败'}`,
      );
    }
  }
}
