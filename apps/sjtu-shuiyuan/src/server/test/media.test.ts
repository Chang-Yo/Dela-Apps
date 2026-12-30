import { afterEach, expect, it, vi } from 'vitest';
import { setup } from './fixture';

const image = '/secure-uploads/optimized/4X/a/b/c/photo.jpg';
const cdn = 'https://shuiyuan.s3.jcloud.sjtu.edu.cn/original/a.jpg';
const jpeg = () => new Response('jpeg', { headers: { 'content-type': 'image/jpeg' } });

afterEach(() => vi.unstubAllGlobals());

it('同站图片仅请求一次，不把密钥发给页面', async () => {
  const { api, fetch } = setup();
  fetch.mockResolvedValueOnce(jpeg());
  expect(await api.media(image)).toBe('data:image/jpeg;base64,anBlZw==');
  expect(fetch).toHaveBeenCalledOnce();
  expect(fetch).toHaveBeenCalledWith(
    'https://shuiyuan.sjtu.edu.cn' + image,
    expect.objectContaining({
      headers: { 'User-Api-Key': 'synthetic-key', 'User-Api-Client-Id': 'test-client' },
      redirect: 'manual',
    }),
  );
});
it('站内媒体跳转到对象存储时删除密钥，并使用宿主发放的临时地址播放视频', async () => {
  const { api, context, fetch } = setup();
  fetch
    .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: cdn } }))
    .mockResolvedValueOnce(new Response('video', { headers: { 'content-type': 'video/mp4' } }));
  expect(await api.media(image)).toBe('dela-media://test');
  expect(fetch.mock.calls[1]).toEqual([
    cdn,
    expect.objectContaining({ headers: {}, redirect: 'manual' }),
  ]);
  expect(context.resources.url).toHaveBeenCalledWith({ url: cdn, headers: {} });
});
it('拒绝外链、含用户名的地址、跨站重定向、非媒体响应和未授权读取', async () => {
  const { api, context, fetch } = setup();
  for (const url of [
    'https://example.com/img',
    'https://someone@shuiyuan.sjtu.edu.cn/image',
    'file:///tmp/x.png',
    'http://shuiyuan.sjtu.edu.cn/photo',
  ]) {
    expect(await api.media(url)).toBeNull();
  }
  expect(fetch).not.toHaveBeenCalled();
  fetch
    .mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: 'https://example.com/image' } }),
    )
    .mockResolvedValueOnce(new Response('<html>', { headers: { 'content-type': 'text/html' } }));
  expect(await api.media(image)).toBeNull();
  expect(await api.media(image)).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(context.resources.url).not.toHaveBeenCalled();
  vi.mocked(context.permissions.query).mockResolvedValue(false);
  await expect(api.media(image)).rejects.toThrow('允许水源加载媒体');
});

it('超过上限时淘汰并释放最旧的媒体句柄，解绑时释放剩余句柄', async () => {
  const { api, context, fetch } = setup();
  const cdn = (i: number) => `https://shuiyuan.s3.jcloud.sjtu.edu.cn/original/v${i}.mp4`;
  for (let i = 0; i < 66; i++) {
    fetch.mockResolvedValueOnce(
      new Response('video', { headers: { 'content-type': 'video/mp4' } }),
    );
    await api.media(cdn(i));
  }
  expect(context.resources.release).toHaveBeenCalledTimes(2);
  expect(context.publish).toHaveBeenCalledWith(
    'mediaReleased',
    expect.objectContaining({ sourceUrl: cdn(0) }),
  );
  fetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
  expect(await api.unbind()).toBe(true);
  expect(context.resources.release).toHaveBeenCalledTimes(66);
});

it('单个 release 同步抛错时仍释放其余句柄', async () => {
  const { api, context, fetch } = setup();
  for (let i = 0; i < 3; i++) {
    fetch.mockResolvedValueOnce(
      new Response('video', { headers: { 'content-type': 'video/mp4' } }),
    );
    await api.media(`https://shuiyuan.s3.jcloud.sjtu.edu.cn/original/err${i}.mp4`);
  }
  vi.mocked(context.resources.release).mockImplementationOnce(() => {
    throw new Error('sync boom');
  });
  await api.dispose();
  expect(context.resources.release).toHaveBeenCalledTimes(3);
});

it('签发媒体句柄后若会话已中止则立即释放该句柄', async () => {
  const { api, context, fetch } = setup();
  const cdn = 'https://shuiyuan.s3.jcloud.sjtu.edu.cn/original/abort.mp4';
  fetch.mockResolvedValueOnce(new Response('video', { headers: { 'content-type': 'video/mp4' } }));
  vi.mocked(context.resources.url).mockImplementationOnce(async () => {
    await api.dispose();
    return { type: 'app-url', id: 'late-handle', url: 'dela-media://late' };
  });
  await expect(api.media(cdn)).rejects.toThrow();
  expect(context.resources.release).toHaveBeenCalledWith({
    type: 'app-url',
    id: 'late-handle',
    url: 'dela-media://late',
  });
});

it('LRU 淘汰释放等待期间 dispose 会中止 media 并避免重复释放新句柄', async () => {
  const { api, context, fetch } = setup();
  const cdn = (i: number) => `https://shuiyuan.s3.jcloud.sjtu.edu.cn/original/lru-${i}.mp4`;
  let seq = 0;
  vi.mocked(context.resources.url).mockImplementation(async () => {
    seq += 1;
    return { type: 'app-url', id: `h-${seq}`, url: `dela-resource://apps/${seq}` };
  });
  const releasedIds: string[] = [];
  let releaseFirstEvict!: () => void;
  let evictStarted!: () => void;
  const evictStartedPromise = new Promise<void>((resolve) => {
    evictStarted = resolve;
  });
  vi.mocked(context.resources.release).mockImplementation(async (res) => {
    releasedIds.push(res.id);
    if (res.id === 'h-1') {
      evictStarted();
      await new Promise<void>((resolve) => {
        releaseFirstEvict = resolve;
      });
    }
  });
  for (let i = 0; i < 64; i++) {
    fetch.mockResolvedValueOnce(
      new Response('video', { headers: { 'content-type': 'video/mp4' } }),
    );
    await api.media(cdn(i));
  }
  fetch.mockResolvedValueOnce(new Response('video', { headers: { 'content-type': 'video/mp4' } }));
  const pending65 = api.media(cdn(64));
  await evictStartedPromise;
  const disposePromise = api.dispose();
  releaseFirstEvict();
  await disposePromise;
  await expect(pending65).rejects.toThrow();
  expect(releasedIds.filter((id) => id === 'h-65')).toHaveLength(1);
});

it('有效会话内连续 LRU 淘汰时迟到的第 65 个句柄不得返回已释放地址', async () => {
  const { api, context, fetch } = setup();
  const cdn = (i: number) => `https://shuiyuan.s3.jcloud.sjtu.edu.cn/original/concurrent-${i}.mp4`;
  let seq = 0;
  vi.mocked(context.resources.url).mockImplementation(async () => {
    seq += 1;
    return { type: 'app-url', id: `h-${seq}`, url: `dela-resource://apps/${seq}` };
  });
  const releasedIds: string[] = [];
  let releaseFirstEvict!: () => void;
  let evictStarted!: () => void;
  const evictStartedPromise = new Promise<void>((resolve) => {
    evictStarted = resolve;
  });
  vi.mocked(context.resources.release).mockImplementation(async (res) => {
    releasedIds.push(res.id);
    if (res.id === 'h-1') {
      evictStarted();
      await new Promise<void>((resolve) => {
        releaseFirstEvict = resolve;
      });
    }
  });
  for (let i = 0; i < 64; i++) {
    fetch.mockResolvedValueOnce(
      new Response('video', { headers: { 'content-type': 'video/mp4' } }),
    );
    await api.media(cdn(i));
  }
  fetch.mockResolvedValueOnce(new Response('video', { headers: { 'content-type': 'video/mp4' } }));
  const pending65 = api.media(cdn(64));
  await evictStartedPromise;
  for (let i = 65; i < 129; i++) {
    fetch.mockResolvedValueOnce(
      new Response('video', { headers: { 'content-type': 'video/mp4' } }),
    );
    await api.media(cdn(i));
  }
  expect(releasedIds.filter((id) => id === 'h-65')).toHaveLength(1);
  releaseFirstEvict();
  await expect(pending65).rejects.toThrow('已失效');
  expect(releasedIds.filter((id) => id === 'h-65')).toHaveLength(1);
});

it('宿主 context.signal 中止后无需等待 dispose 立即释放已持有句柄，且后续 dispose 不重复释放', async () => {
  const { api, context, fetch } = setup();
  const hostAbort = new AbortController();
  const releasedIds: string[] = [];
  let seq = 0;
  // setup() 默认提供未中止的 signal，这里用独立 AbortController 覆盖以验证宿主中止事件。
  Object.defineProperty(context, 'signal', { value: hostAbort.signal, configurable: true });
  const { shuiyuan } = await import('../api');
  const hostApi = shuiyuan(context);
  vi.mocked(context.resources.url).mockImplementation(async () => ({
    type: 'app-url',
    id: `abort-h-${++seq}`,
    url: `dela-resource://apps/abort-${seq}`,
  }));
  vi.mocked(context.resources.release).mockImplementation(async (resource) => {
    releasedIds.push(resource.id);
  });
  fetch.mockResolvedValueOnce(new Response('video', { headers: { 'content-type': 'video/mp4' } }));
  const url = await hostApi.media(cdn);
  expect(url).toBe('dela-resource://apps/abort-1');
  expect(releasedIds).toHaveLength(0);

  hostAbort.abort();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(releasedIds).toEqual(['abort-h-1']);

  await hostApi.dispose();
  expect(releasedIds).toEqual(['abort-h-1']);
  await api.dispose();
});
