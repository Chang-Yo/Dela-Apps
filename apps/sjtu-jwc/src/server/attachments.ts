import { saveFile } from '../../../../shared/save-file';
import { randomUUID } from 'node:crypto';
import type { AppContext } from '@dela-agent/sdk';
import { origin, type JwcNotice } from '../contract';

interface Challenge {
  token: string;
  cookie: string;
  url: string;
  name: string;
  expires: number;
}

async function bytes(response: Response, limit: number) {
  if (!response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw new Error('文件过大或内容为空，请在原文页面下载');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      await reader.cancel();
      throw new Error('文件过大，请在原文页面下载');
    }
    chunks.push(value);
  }
  if (!size) throw new Error('文件内容为空');
  return Buffer.concat(chunks, size).toString('base64');
}

function filename(text: string) {
  const name = text.replace(/[<>:"/\\|?*\p{Cc}]/gu, '_').replace(/^[. ]+|[. ]+$/g, '');
  const trimmed = name.slice(-150);
  const safe = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(trimmed)
    ? '附件-' + trimmed
    : trimmed || '附件';
  return /\.(?:pdf|docx?|pptx?|xlsx?|txt|zip|rar|7z|png|jpe?g|csv|rtf|wps|xlsm)$/i.test(safe)
    ? safe
    : safe + '.bin';
}

// 下载页与验证码图片共享一次性会话，仅在此后端保留，页面只能获得图片和随机编号。
export function attachments(context: AppContext, notice: (id: string) => Promise<JwcNotice>) {
  let challenge: Challenge | null = null;
  let requestNumber = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function clear() {
    challenge = null;
    clearTimeout(timer);
  }
  context.signal.addEventListener('abort', clear, { once: true });
  const request = (url: string, headers: Record<string, string>, timeout = 20_000) => {
    if (new URL(url).origin !== origin) throw new Error('附件来源无效');
    return fetch(url, {
      headers,
      redirect: 'error',
      signal: AbortSignal.any([context.signal, AbortSignal.timeout(timeout)]),
    });
  };
  async function captcha(noticeId: string, attachmentId: string) {
    const version = ++requestNumber;
    clear();
    const article = await notice(noticeId);
    const file = article.attachments.find((item) => item.id === attachmentId);
    if (!file) throw new Error('附件不存在');
    const jar = new Map<string, string>();
    function collect(response: Response) {
      for (const cookie of response.headers.getSetCookie()) {
        const pair = cookie.split(';')[0]!;
        const equal = pair.indexOf('=');
        if (equal > 0) jar.set(pair.slice(0, equal), pair);
      }
    }
    const cookie = () => [...jar.values()].join('; ');
    const page = await request(file.url, { Referer: article.url });
    await page.body?.cancel();
    if (!page.ok) throw new Error('无法打开附件下载页');
    collect(page);
    const image = await request(
      origin + '/system/resource/js/filedownload/createimage.jsp?randnum=' + Date.now(),
      { Cookie: cookie(), Referer: file.url },
    );
    const type = image.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? '';
    if (!image.ok || !['image/jpeg', 'image/png', 'image/gif', 'image/webp'].includes(type)) {
      await image.body?.cancel();
      throw new Error('验证码加载失败，请重试');
    }
    collect(image);
    const data = await bytes(image, 1024 * 1024);
    if (version !== requestNumber) throw new Error('请使用最新的验证码');
    context.signal.throwIfAborted();
    const token = randomUUID();
    const ttl = 5 * 60_000;
    challenge = {
      token,
      name: filename(file.name),
      cookie: cookie(),
      url: file.url,
      expires: Date.now() + ttl,
    };
    timer = setTimeout(clear, ttl);
    timer.unref();
    return { token, image: 'data:' + type + ';base64,' + data };
  }
  async function download(token: string, code: string) {
    const current = challenge;
    if (!current || current.token !== token || Date.now() >= current.expires)
      throw new Error('验证码已过期，请换一张');
    clear();
    const url = new URL(current.url);
    url.searchParams.set('codeValue', code);
    const response = await request(
      url.href,
      { Cookie: current.cookie, Referer: current.url },
      60_000,
    );
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('附件下载失败（' + response.status + '）');
    }
    if (response.headers.get('content-type')?.toLowerCase().includes('text/html')) {
      await response.body?.cancel();
      return { status: 'invalid-code' };
    }
    if (!/^attachment\b/i.test(response.headers.get('content-disposition') ?? '')) {
      await response.body?.cancel();
      throw new Error('服务器没有返回附件文件');
    }
    const base64 = await bytes(response, 80 * 1024 * 1024);
    const saved = await saveFile(context, current.name, Buffer.from(base64, 'base64'));
    return { status: saved ? 'saved' : 'canceled' };
  }
  return { captcha, download };
}
