import type { AppContext } from '@dela-agent/sdk';
import { createWriteStream, constants } from 'node:fs';
import { open, lstat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';

const origin = 'https://pan.sjtu.edu.cn';
const chunkSize = 4 * 1024 * 1024;
const object = z.record(z.string(), z.unknown());
const spaceSchema = z.object({
  accessToken: z.string(),
  libraryId: z.string(),
  spaceId: z.string(),
});
const fileSchema = z.object({
  name: z.string(),
  type: z.enum(['dir', 'file']),
  localModificationTime: z.string().nullish(),
  modificationTime: z.string().nullish(),
  creationTime: z.string().nullish(),
});
const uploadSchema = z.object({
  confirmKey: z.string(),
  domain: z.hostname(),
  path: z.string().startsWith('/'),
  uploadId: z.string(),
  parts: z.record(z.string(), z.object({ headers: z.record(z.string(), z.string()) })),
});

export type PanFile = z.infer<typeof fileSchema>;
export type Pan = Awaited<ReturnType<typeof connectPan>>;

type RequestOptions = {
  method?: 'GET' | 'POST' | 'PUT';
  body?: Buffer;
  headers?: Record<string, string>;
  redirect?: boolean;
};

async function request(
  url: URL,
  signal: AbortSignal,
  options: RequestOptions = {},
): Promise<Response> {
  signal.throwIfAborted();
  if (url.protocol !== 'https:' || url.username || url.password)
    throw new Error('云盘传输地址无效');
  let response: Response;
  try {
    response = await fetch(url, {
      method: options.method ?? 'GET',
      body: options.body ? new Uint8Array(options.body) : undefined,
      headers: options.headers,
      credentials: 'omit',
      redirect: options.redirect ? 'manual' : 'error',
      signal,
    });
  } catch {
    if (signal.aborted) throw new Error('云盘操作超时或已取消');
    throw new Error('云盘网络请求失败，请检查连接后重试');
  }
  if (options.redirect && [301, 302, 303, 307, 308].includes(response.status)) {
    const target = response.headers.get('location');
    await response.body?.cancel();
    if (!target) throw new Error('云盘未返回有效下载地址');
    // 不把交大访问令牌、请求头或 Cookie 带给签名下载地址。
    return request(new URL(target, url.origin), signal);
  }
  if (!response.ok) {
    await response.body?.cancel();
    const status = response.status;
    throw new Error(
      status === 401 || status === 403
        ? '云盘登录已失效，请重新操作并登录'
        : `云盘请求失败（HTTP ${status}）`,
      { cause: status },
    );
  }
  return response;
}

async function send(url: URL, signal: AbortSignal, options: RequestOptions = {}): Promise<Buffer> {
  const response = await request(
    url,
    AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
    options,
  );
  if (!response.body) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of Readable.fromWeb(response.body as ReadableStream)) {
      const bytes = Buffer.from(chunk);
      size += bytes.length;
      if (size > 8 * 1024 * 1024) throw new Error('云盘接口响应过大');
      chunks.push(bytes);
    }
  } catch {
    throw new Error('云盘接口响应过大或读取中断，请重试');
  }
  return Buffer.concat(chunks);
}

async function json(
  url: URL,
  signal: AbortSignal,
  method: 'GET' | 'POST' | 'PUT' = 'GET',
  body?: object,
) {
  const bytes = await send(url, signal, {
    method,
    body: body ? Buffer.from(JSON.stringify(body)) : undefined,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
  });
  let result;
  try {
    result = object.parse(bytes.length ? JSON.parse(bytes.toString('utf8')) : {});
  } catch {
    throw new Error('云盘接口返回格式已变化，请更新 Dela');
  }
  if (result.status != null && Number(result.status) !== 0)
    throw new Error('云盘接口拒绝了这次操作');
  return result;
}

export async function openSource(path: string) {
  const initial = await lstat(path);
  if (!initial.isFile() || initial.isSymbolicLink() || initial.nlink !== 1)
    throw new Error('文件不是独立的普通文件，已跳过');
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const actual = await handle.stat();
    if (
      !actual.isFile() ||
      actual.nlink !== 1 ||
      actual.ino !== initial.ino ||
      actual.dev !== initial.dev
    )
      throw new Error('文件在打开时发生变化，请重试');
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function connectPan(context: AppContext, signal: AbortSignal, interactive = true) {
  signal.throwIfAborted();
  let code: string;
  try {
    code = z
      .string()
      .min(1)
      .max(8192)
      .parse(await context.connections.call<string>('sjtu.campus/pan.authorize', { interactive }));
  } catch {
    throw new Error(
      interactive
        ? '请安装并启用「校园登录」应用，允许交大云盘使用校园登录后重试。'
        : '校园登录已失效，请手动拉取并登录云盘',
    );
  }
  signal.throwIfAborted();
  const verify = new URL('/user/v1/sign-in/verify-account-login/xpw8ou8y', origin);
  verify.search = new URLSearchParams({
    device_id: 'Chrome 116.0.0.0',
    type: 'sso',
    credential: code,
  }).toString();
  const login = z.object({ userToken: z.string() }).parse(await json(verify, signal, 'POST'));
  const personal = new URL('/user/v1/space/1/personal', origin);
  personal.searchParams.set('user_token', login.userToken);
  const space = spaceSchema.parse(await json(personal, signal, 'POST'));
  const urlFor = (kind: 'directory' | 'file', path: string, query: Record<string, string> = {}) => {
    const url = new URL(
      `/api/v1/${kind}/${encodeURIComponent(space.libraryId)}/${encodeURIComponent(space.spaceId)}/${path.split('/').map(encodeURIComponent).join('/')}`,
      origin,
    );
    url.search = new URLSearchParams({ ...query, access_token: space.accessToken }).toString();
    return url;
  };
  const info = async (path: string) => {
    try {
      return fileSchema.parse(await json(urlFor('directory', path, { info: '' }), signal));
    } catch (error) {
      if (error instanceof Error && error.cause === 404) return null;
      throw error;
    }
  };
  return {
    spaceKey: `${space.libraryId}/${space.spaceId}`,
    info,
    async list(path: string) {
      const files: PanFile[] = [];
      for (let page = 1; ; page++) {
        const result = z
          .object({ contents: z.array(fileSchema), totalNum: z.coerce.number().optional() })
          .parse(
            await json(
              urlFor('directory', path, {
                page: String(page),
                page_size: '200',
                order_by: 'name',
                order_by_type: 'asc',
              }),
              signal,
            ),
          );
        files.push(...result.contents);
        if (
          result.contents.length < 200 ||
          (result.totalNum !== undefined && files.length >= result.totalNum)
        )
          return files;
      }
    },
    async mkdir(path: string) {
      try {
        await json(
          urlFor('directory', path, { conflict_resolution_strategy: 'ask' }),
          signal,
          'PUT',
        );
      } catch (error) {
        if (!(error instanceof Error && error.cause === 409 && (await info(path))?.type === 'dir'))
          throw error;
      }
    },
    async readJson(path: string) {
      const bytes = await send(urlFor('file', path), signal, { redirect: true });
      try {
        return JSON.parse(bytes.toString('utf8')) as unknown;
      } catch {
        throw new Error('云盘项目登记文件无法读取');
      }
    },
    async download(path: string, destination: string) {
      const timeout = AbortSignal.any([signal, AbortSignal.timeout(1_800_000)]);
      const response = await request(urlFor('file', path), timeout, { redirect: true });
      if (!response.body) throw new Error('文件下载失败，请重试');
      const hash = createHash('sha256');
      try {
        const hashing = new Transform({
          transform(chunk: Buffer, _encoding, next) {
            hash.update(chunk);
            next(null, chunk);
          },
        });
        await pipeline(
          Readable.fromWeb(response.body as ReadableStream),
          hashing,
          createWriteStream(destination, { flags: 'wx' }),
          { signal: timeout },
        );
        return hash.digest('hex');
      } catch {
        throw new Error('文件下载失败或已取消，请重试');
      }
    },
    async upload(path: string, source: string | Buffer, expectedHash: string, overwrite = false) {
      const handle = typeof source === 'string' ? await openSource(source) : null;
      try {
        const stats = await handle?.stat();
        const size = stats ? stats.size : (source as Buffer).length;
        const count = Math.max(1, Math.ceil(size / chunkSize));
        const strategy = overwrite ? 'overwrite' : 'ask';
        let upload = uploadSchema.parse(
          await json(
            urlFor('file', path, { multipart: '', conflict_resolution_strategy: strategy }),
            signal,
            'POST',
            { partNumberRange: Array.from({ length: Math.min(50, count) }, (_, i) => i + 1) },
          ),
        );
        const hash = createHash('sha256');
        for (let part = 1; part <= count; part++) {
          signal.throwIfAborted();
          if (part > 1 && (part - 1) % 50 === 0) {
            upload = uploadSchema.parse({
              ...upload,
              ...(await json(urlFor('file', upload.confirmKey, { renew: '' }), signal, 'POST', {
                partNumberRange: Array.from(
                  { length: Math.min(50, count - part + 1) },
                  (_, i) => part + i,
                ),
              })),
            });
          }
          const length = Math.min(chunkSize, size - (part - 1) * chunkSize);
          const bytes = handle
            ? Buffer.alloc(length)
            : (source as Buffer).subarray((part - 1) * chunkSize, part * chunkSize);
          if (handle) {
            let read = 0;
            while (read < length) {
              const result = await handle.read(
                bytes,
                read,
                length - read,
                (part - 1) * chunkSize + read,
              );
              if (!result.bytesRead) throw new Error('上传期间本地文件发生变化，请重试');
              read += result.bytesRead;
            }
          }
          hash.update(bytes);
          const signed = upload.parts[String(part)];
          if (!signed) throw new Error('云盘缺少分块上传凭据');
          const headers = Object.fromEntries(
            Object.entries(signed.headers).filter(
              ([name]) =>
                !['host', 'content-length', 'cookie', 'cookie2', 'proxy-authorization'].includes(
                  name.toLowerCase(),
                ),
            ),
          );
          const url = new URL(`https://${upload.domain}${upload.path}`);
          url.search = new URLSearchParams({
            uploadId: upload.uploadId,
            partNumber: String(part),
          }).toString();
          await send(url, signal, { method: 'PUT', body: bytes, headers });
        }
        const latest = await handle?.stat();
        if (
          (stats && latest && (stats.size !== latest.size || stats.mtimeMs !== latest.mtimeMs)) ||
          hash.digest('hex') !== expectedHash
        )
          throw new Error('上传期间本地文件发生变化，未提交本次上传');
        await json(
          urlFor('file', upload.confirmKey, {
            confirm: '',
            conflict_resolution_strategy: strategy,
          }),
          signal,
          'POST',
          stats ? { localModificationTime: stats.mtime.toISOString() } : undefined,
        );
      } finally {
        await handle?.close();
      }
    },
  };
}
