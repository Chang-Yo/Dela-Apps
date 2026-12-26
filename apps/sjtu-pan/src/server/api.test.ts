import { mkdtemp, readFile, rm, writeFile, utimes } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serverContext } from '@dela-agent/sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  unsafeRedirect: false,
  chunks: [] as Buffer[],
  confirmed: 0,
  fail: false,
  loginRequired: false,
  metadata: undefined as { localModificationTime?: string } | undefined,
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
context.connections.call = async <T>(name: string, input?: unknown) => {
  expect(name).toBe('sjtu.campus/pan.authorize');
  if (fixture.loginRequired) {
    expect(input).toEqual({ interactive: false });
    throw new Error('Login not available');
  }
  return 'fixture-code' as T;
};
async function mockFetch(input: URL, options: RequestInit) {
  const url = new URL(input);
  expect(options.credentials).toBe('omit');
  expect(['pan.sjtu.edu.cn', 'storage.example.test']).toContain(url.hostname);
  const headers = new Headers(options.headers);
  expect(headers.has('Cookie')).toBe(false);
  expect(headers.has('Host')).toBe(false);
  const body = options.body instanceof Uint8Array ? Buffer.from(options.body) : undefined;
  if (url.hostname === 'storage.example.test') {
    expect(url.searchParams.has('access_token')).toBe(false);
    if (options.method === 'GET') {
      expect(options.redirect).toBe('error');
      expect(headers.has('Authorization')).toBe(false);
      return new Response(new Uint8Array(Buffer.concat(fixture.chunks)));
    }
    expect(options.method).toBe('PUT');
    expect(headers.get('Authorization')).toBe('fixture-signature');
    fixture.chunks.push(Buffer.from(body!));
    return new Response(null, { status: 200 });
  }
  let data: object = {};
  let statusCode = 200;
  if (url.pathname.includes('verify-account-login')) data = { userToken: 'fixture-user-token' };
  else if (url.pathname.includes('/personal'))
    data = {
      accessToken: 'fixture-access-token',
      libraryId: 'library',
      spaceId: 'space',
    };
  else if (fixture.fail) statusCode = 403;
  else if (url.searchParams.has('multipart')) {
    expect(options.method).toBe('POST');
    const bodyValue = JSON.parse(body!.toString()) as { partNumberRange: number[] };
    data = {
      confirmKey: 'confirm',
      uploadId: 'upload',
      domain: 'storage.example.test',
      path: '/object',
      parts: Object.fromEntries(
        bodyValue.partNumberRange.map((part) => [
          part,
          {
            headers: {
              Authorization: 'fixture-signature',
              Cookie: 'do-not-forward',
              Host: 'storage.example.test',
            },
          },
        ]),
      ),
    };
    statusCode = 201;
  } else if (url.searchParams.has('confirm')) {
    fixture.confirmed++;
    fixture.metadata = body ? JSON.parse(body.toString()) : undefined;
    statusCode = 204;
  } else if (url.pathname.includes('/file/')) {
    return new Response(null, {
      status: 302,
      headers: {
        Location: fixture.unsafeRedirect
          ? 'http://storage.example.test/download'
          : 'https://storage.example.test/download?signature=fixture-signature',
      },
    });
  }
  return new Response(statusCode === 204 ? null : JSON.stringify(data), { status: statusCode });
}
import { connectPan } from './api';

let temporary: string;
beforeEach(async () => {
  temporary = await mkdtemp(fileURLToPath(new URL('./.mock-api-', import.meta.url)));
  vi.stubGlobal('fetch', mockFetch);
  fixture.unsafeRedirect = false;
  fixture.chunks = [];
  fixture.confirmed = 0;
  fixture.fail = false;
  fixture.loginRequired = false;
  fixture.metadata = undefined;
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(temporary, { recursive: true, force: true });
});

it('uploads in bounded chunks and streams the signed download without campus credentials', async () => {
  const client = await connectPan(context, new AbortController().signal);
  const source = Buffer.alloc(4 * 1024 * 1024 + 31, 'a');
  const hash = createHash('sha256').update(source).digest('hex');
  await client.upload('Dela/test.txt', source, hash);
  expect(fixture.chunks.map((chunk) => chunk.length)).toEqual([4 * 1024 * 1024, 31]);
  expect(fixture.confirmed).toBe(1);
  const destination = join(temporary, 'download.txt');
  expect(await client.download('Dela/test.txt', destination)).toBe(hash);
  expect((await readFile(destination)).equals(source)).toBe(true);
});

it('does not confirm changed content and reports expired authentication without exposing tokens', async () => {
  const abort = new AbortController();
  const client = await connectPan(context, abort.signal);
  await expect(
    client.upload('Dela/test.txt', Buffer.from('changed'), 'wrong-hash'),
  ).rejects.toThrow('本地文件发生变化');
  expect(fixture.confirmed).toBe(0);
  fixture.fail = true;
  await expect(client.list('Dela')).rejects.toThrow('云盘登录已失效');
  abort.abort();
  await expect(client.list('Dela')).rejects.toThrow();
});

it('asks for manual login during startup instead of opening a login window', async () => {
  fixture.loginRequired = true;
  await expect(connectPan(context, new AbortController().signal, false)).rejects.toThrow(
    '请手动拉取并登录',
  );
});

it('preserves the source modification time in the cloud upload metadata', async () => {
  const client = await connectPan(context, new AbortController().signal);
  const source = join(temporary, 'source.txt');
  await writeFile(source, 'content');
  const savedAt = new Date('2026-12-01T12:00:00.123Z');
  await utimes(source, savedAt, savedAt);
  await client.upload(
    'Dela/test.txt',
    source,
    createHash('sha256').update('content').digest('hex'),
  );
  expect(fixture.metadata).toEqual({ localModificationTime: savedAt.toISOString() });
});

it('拒绝带有明文协议的签名下载地址', async () => {
  fixture.unsafeRedirect = true;
  const client = await connectPan(context, new AbortController().signal);
  await expect(client.download('Dela/data', join(temporary, 'unsafe'))).rejects.toThrow(
    '传输地址无效',
  );
});
