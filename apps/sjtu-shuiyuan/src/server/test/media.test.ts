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
  expect(context.media.issue).toHaveBeenCalledWith(cdn, {});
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
  expect(context.media.issue).not.toHaveBeenCalled();
  context.app.permissions = context.app.permissions.filter((permission) => permission !== 'media');
  await expect(api.media(image)).rejects.toThrow('允许水源加载媒体');
});
