import { constants, publicEncrypt } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setup } from './fixture';

function payload(url: string, nonce?: string) {
  const params = new URL(url).searchParams;
  return publicEncrypt(
    { key: params.get('public_key')!, padding: constants.RSA_PKCS1_PADDING },
    Buffer.from(JSON.stringify({ key: 'synthetic-key', nonce: nonce ?? params.get('nonce') })),
  ).toString('base64');
}

afterEach(() => vi.unstubAllGlobals());

describe('单个水源授权', () => {
  it('打开浏览器后验证授权密文，只把凭据存入后端 secrets，页面和宿主通知都只获得摘要', async () => {
    const { context, fetch, secrets, call, provide } = setup(false);
    expect(await call('state', undefined)).toMatchObject({ connected: false });
    await call('startAuth', undefined);
    const url = vi.mocked(context.workbench.openExternal).mock.calls[0]![0];
    expect(url).toMatch(/^https:\/\/shuiyuan\.sjtu\.edu\.cn\/user-api-key\/new\?/);
    expect(new URL(url).searchParams.get('scopes')).toBe('read,write');
    expect(url).not.toContain('PRIVATE');
    const ciphertext = payload(url);
    await expect(call('bind', payload(url, 'wrong-nonce'))).rejects.toThrow('不匹配');
    expect(fetch).not.toHaveBeenCalled();
    fetch.mockRejectedValueOnce(new Error('offline'));
    await expect(call('bind', ciphertext)).rejects.toThrow('无法连接');
    expect(secrets.size).toBe(0);
    fetch.mockResolvedValueOnce(Response.json({ current_user: { username: 'sample' } }));
    const state = await call('bind', ciphertext);
    expect(state).toEqual({ connected: true, username: 'sample', boundAt: expect.any(String) });
    expect(JSON.parse(secrets.get('shuiyuan-key')!)).toEqual({
      key: 'synthetic-key',
      username: 'sample',
      clientId: new URL(url).searchParams.get('client_id'),
      boundAt: expect.any(String),
    });
    expect(context.refresh).toHaveBeenCalledOnce();
    expect(await provide.account()).toBe('sample');
    expect(fetch).toHaveBeenCalledTimes(2);
    await expect(call('startAuth', undefined)).rejects.toThrow('请先解除');
    await expect(call('bind', ciphertext)).rejects.toThrow('请先点击');
    expect(fetch.mock.calls[1]![1]).toMatchObject({ redirect: 'error' });
  });
  it('启动授权失败或重新授权后，旧密文失效', async () => {
    const { context, api, fetch } = setup(false);
    vi.mocked(context.workbench.openExternal).mockRejectedValueOnce(new Error('offline'));
    await expect(api.startAuth()).rejects.toThrow('offline');
    const urls = vi.mocked(context.workbench.openExternal).mock.calls;
    await expect(api.bind(payload(urls[0]![0]))).rejects.toThrow('请先点击');
    await api.startAuth();
    const old = payload(urls[1]![0]);
    await api.startAuth();
    await expect(api.bind(old)).rejects.toThrow(/密文解密失败|密文内容无法识别/);
    expect(fetch).not.toHaveBeenCalled();
  });
  it('取消解绑不会撤销，站点故障时保留重试凭据，成功后清除缓存与凭据', async () => {
    const { context, api, fetch, secrets } = setup();
    fetch.mockResolvedValueOnce(Response.json({ current_user: { unread_notifications: 5 } }));
    expect((await api.counts()).notifications).toBe(5);
    expect((await api.counts()).notifications).toBe(5);
    vi.mocked(context.dialogs.confirm).mockResolvedValueOnce(false);
    expect(await api.unbind()).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
    fetch.mockResolvedValueOnce(new Response(null, { status: 500 }));
    await expect(api.unbind()).rejects.toThrow('撤销密钥失败');
    expect(secrets.size).toBe(1);
    expect(context.refresh).not.toHaveBeenCalled();
    fetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
    expect(await api.unbind()).toBe(true);
    expect(fetch).toHaveBeenLastCalledWith(
      'https://shuiyuan.sjtu.edu.cn/user-api-key/revoke',
      expect.objectContaining({ method: 'POST', redirect: 'error' }),
    );
    expect(secrets.size).toBe(0);
    expect(context.refresh).toHaveBeenCalledOnce();
    await expect(api.counts()).rejects.toThrow('尚未绑定');
    expect((await api.state()).connected).toBe(false);
  });

  it('撤销返回 HTTP 401 时仍释放响应体并允许解绑', async () => {
    const { api, fetch, secrets, context } = setup();
    const cancel = vi.fn(async () => {});
    const body = new ReadableStream({
      cancel,
    });
    fetch.mockResolvedValueOnce(new Response(body, { status: 401 }));
    expect(await api.unbind()).toBe(true);
    expect(secrets.size).toBe(0);
    expect(context.refresh).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalled();
  });

  it('本地凭据损坏时不阻塞 state、account、notifications.pull、startAuth 与 unbind', async () => {
    const { context, api, secrets, provide, fetch } = setup(false);
    secrets.set('shuiyuan-key', '{corrupted-json');
    expect(await api.state()).toEqual({
      connected: false,
      username: null,
      boundAt: null,
      corrupted: true,
    });
    expect(await provide.account()).toBeNull();
    expect(await provide['notifications.pull']()).toEqual([]);
    await expect(api.counts()).rejects.toThrow('损坏');
    await api.startAuth();
    expect(context.workbench.openExternal).toHaveBeenCalledOnce();
    expect(await api.unbind()).toBe(true);
    expect(secrets.size).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('dispose 会中止在途请求并释放已追踪的媒体句柄', async () => {
    const { api, context, fetch } = setup();
    const cdn = 'https://shuiyuan.s3.jcloud.sjtu.edu.cn/original/a.mp4';
    fetch.mockResolvedValueOnce(
      new Response('video', { headers: { 'content-type': 'video/mp4' } }),
    );
    expect(await api.media(cdn)).toBe('dela-media://test');
    let observedSignal: AbortSignal | undefined;
    let markStarted!: () => void;
    const fetchStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    fetch.mockImplementationOnce(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          observedSignal = init?.signal as AbortSignal;
          markStarted();
          observedSignal.addEventListener('abort', () => reject(observedSignal!.reason), {
            once: true,
          });
        }),
    );
    const pending = api.counts();
    await fetchStarted;
    await api.dispose();
    await expect(pending).rejects.toThrow();
    expect(observedSignal?.aborted).toBe(true);
    expect(context.resources.release).toHaveBeenCalledOnce();
  });

  it('401 与 403 请求错误如实报告实际状态码', async () => {
    const { api, fetch } = setup();
    fetch.mockResolvedValueOnce(new Response('unauthorized', { status: 401 }));
    await expect(api.counts()).rejects.toThrow('HTTP 401');
    fetch.mockResolvedValueOnce(new Response('forbidden', { status: 403 }));
    await expect(api.counts()).rejects.toThrow('HTTP 403');
  });

  it('dispose 后即便在途 unbind 完成也不会恢复 session.signal', async () => {
    const { api, context, fetch } = setup();
    let resolveDelete!: () => void;
    vi.mocked(context.secrets.delete).mockImplementationOnce(
      () => new Promise<void>((resolve) => (resolveDelete = resolve)),
    );
    fetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
    const unbinding = api.unbind();
    await vi.waitFor(() => expect(context.secrets.delete).toHaveBeenCalledOnce());
    await api.dispose();
    expect(api.signal.aborted).toBe(true);
    resolveDelete();
    await unbinding;
    expect(api.signal.aborted).toBe(true);
  });

  it('revoke 返回 401 且响应流 cancel 失败时仍清除本地凭据并通知账号变更', async () => {
    const { api, context, fetch, secrets } = setup();
    const brokenStream = new ReadableStream({
      cancel() {
        return Promise.reject(new Error('reset'));
      },
    });
    fetch.mockResolvedValueOnce(new Response(brokenStream, { status: 401 }));
    await expect(api.unbind()).resolves.toBe(true);
    expect(secrets.size).toBe(0);
    expect(context.refresh).toHaveBeenCalledOnce();
  });
});
