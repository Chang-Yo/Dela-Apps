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
    expect(context.invalidate).toHaveBeenCalledOnce();
    expect(await provide('account', undefined)).toBe('sample');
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
    vi.mocked(context.dialog.confirm).mockResolvedValueOnce(false);
    expect(await api.unbind()).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
    fetch.mockResolvedValueOnce(new Response(null, { status: 500 }));
    await expect(api.unbind()).rejects.toThrow('撤销密钥失败');
    expect(secrets.size).toBe(1);
    expect(context.invalidate).not.toHaveBeenCalled();
    fetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
    expect(await api.unbind()).toBe(true);
    expect(fetch).toHaveBeenLastCalledWith(
      'https://shuiyuan.sjtu.edu.cn/user-api-key/revoke',
      expect.objectContaining({ method: 'POST', redirect: 'error' }),
    );
    expect(secrets.size).toBe(0);
    expect(context.invalidate).toHaveBeenCalledOnce();
    await expect(api.counts()).rejects.toThrow('尚未绑定');
    expect((await api.state()).connected).toBe(false);
  });
});
