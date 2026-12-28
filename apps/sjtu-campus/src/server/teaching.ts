import type { AppContext } from '@dela-agent/sdk';
import { z } from 'zod';

const teaching = 'https://i.sjtu.edu.cn';
const graduate = 'https://yjs.sjtu.edu.cn';
const allowed: Record<string, string[]> = {
  'sjtu.academics': [
    '/cjcx/cjcx_cxXsKcList.html',
    '/cjcx/cjcx_cxXsXmcjList.html',
    '/cjcx/cjcx_cxXsgrcj.html',
    '/cjgl/common_cxGnzdxxList.html',
    '/cjpmtj/gpapmtj_cxGpaxjfcxIndex.html',
    '/cjpmtj/gpapmtj_tjGpapmtj.html',
    '/jxzxjhgl/jxzxjhck_cxJxzxjhckIndex.html',
    '/jxzxjhgl/pyjhkcxxcx_cxPyjhkcxxIndex.html',
    '/kcthgl/kcthxxwh_cxKcthjbxxIndex.html',
    '/xjyj/xsxyqk_ckDynamicGridData.html',
    '/xjyj/xsxyqk_ckXsXyxxHtmlView.html',
    '/xtgl/comm_cxZydmList.html',
    '/xtgl/file_cxDownFile.html',
    '/cjpmtj/gpapmtj_cxTjmxView.html',
    '/cjpmtj/gpapmtj_cxAllCjxx.html',
  ],
  'sjtu.jcourse': [
    '/design/funcData_cxFuncDataList.html',
    '/design/viewFunc_cxDesignFuncPageIndex.html',
    '/jxjcgl/jxjcwh_cxJxjdcxdcIndex.html',
    '/kckgl/kcdgwh_ckKcdgxx.html',
    '/kckgl/kcdgwh_cxKcdgwhIndex.html',
    '/kckgl/kcdgwh_cxJxnrjdxx.html',
    '/kckgl/kcdgwh_cxJckcxx.html',
  ],
  'sjtu.timetable': [
    '/kwgl/kscx_cxXsksxxIndex.html',
    '/kbcx/xskbcxMobile_cxXsKb.html',
    '/kbcx/xskbcx_cxXsgrkb.html',
  ],
};
const yjsPaths = [
  '/gsapp/sys/wdkbapp/modules/xskcb/xspkjgcx.do',
  '/gsapp/sys/wdkbapp/modules/xskcb/xsjxrwcx.do',
];
const loginUrl = teaching + '/jaccountlogin';
const graduateUrl =
  graduate + '/gsapp/sys/wdkbapp/*default/index.do?THEME=purple&EMAP_LANG=zh#/xskcb';
const input = z.object({
  url: z.url().max(4096),
  interactive: z.boolean().optional(),
  method: z.enum(['GET', 'POST']).default('GET'),
  headers: z.record(z.string(), z.string()).optional(),
  body: z
    .string()
    .max(256 * 1024)
    .optional(),
  encoding: z.enum(['utf8', 'base64']).default('utf8'),
});
const attachment = '/xtgl/file_cxDownFile.html';
export function teachingRequest(caller: string, isGraduate: boolean, value: unknown) {
  const { url, method, headers, body, encoding, interactive } = input.parse(value);
  const address = new URL(url);
  const paths = isGraduate ? (caller === 'sjtu.timetable' ? yjsPaths : []) : allowed[caller];
  const origin = isGraduate ? graduate : teaching;
  if (
    !paths?.includes(address.pathname) ||
    address.origin !== origin ||
    address.hash ||
    address.username ||
    address.password ||
    address.href !== url
  )
    throw new Error('此应用没有该教学接口的权限');
  if (address.pathname === attachment) {
    if (
      method !== 'POST' ||
      encoding !== 'base64' ||
      address.searchParams.get('gnmkdm') !== 'N153540' ||
      !body
    )
      throw new Error('仅允许下载培养方案附件');
    const data = new URLSearchParams(body);
    if (
      !data.get('fjm') ||
      !data.get('fjsclj') ||
      [...data.keys()].some((k) => !['fjm', 'fjsclj'].includes(k))
    )
      throw new Error('培养方案附件参数不完整');
  } else if (encoding !== 'utf8') throw new Error('此接口不支持附件');
  const safeHeaders: Record<string, string> = { 'X-Requested-With': 'XMLHttpRequest' };
  if (method === 'POST')
    safeHeaders['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8';
  for (const [field, v] of Object.entries(headers ?? {})) {
    if (field.toLowerCase() === 'referer' && new URL(v).origin === origin) safeHeaders.Referer = v;
    if (field.toLowerCase() === 'accept') safeHeaders.Accept = v;
  }
  return {
    url,
    options: { method, headers: safeHeaders, body: method === 'POST' ? body : undefined, encoding },
    interactive,
  };
}

function isAuthRedirectUrl(value?: string): boolean {
  if (!value) return false;
  try {
    const parsed = new URL(value);
    const host = parsed.hostname.toLowerCase();
    if (host === 'jaccount.sjtu.edu.cn' || host === 'sso.sjtu.edu.cn') return true;
    return /\/jaccount(?:login)?(?:\/|$)/i.test(parsed.pathname);
  } catch {
    return true;
  }
}

function headerValue(headers: Record<string, string> | undefined, name: string): string {
  if (!headers) return '';
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return value;
  }
  return '';
}

function isHtmlContentType(headers?: Record<string, string>): boolean {
  const contentType = headerValue(headers, 'content-type').toLowerCase();
  return contentType.includes('text/html') || contentType.includes('application/xhtml+xml');
}

const AUTH_TARGET_RE =
  /(?:jaccount\.sjtu\.edu\.cn\/jaccount\/|sso\.sjtu\.edu\.cn\/|\/jaccount(?:login)?\b)/i;

function isValidPdfBytes(bytes: Buffer): boolean {
  if (bytes.length < 32) return false;
  if (!/^%PDF-\d\.\d/.test(bytes.subarray(0, 8).toString('ascii'))) return false;
  const tail = bytes.subarray(Math.max(0, bytes.length - 1024)).toString('latin1');
  if (!tail.includes('%%EOF')) return false;
  if (!tail.includes('startxref') && !bytes.includes('startxref')) return false;
  return bytes.includes('obj') && bytes.includes('endobj');
}

function readZipEntryNames(bytes: Buffer): string[] | null {
  if (bytes.length < 22) return null;
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 0x03 || bytes[3] !== 0x04) return null;
  const minOffset = Math.max(0, bytes.length - 65557);
  let eocdOffset = -1;
  for (let i = bytes.length - 22; i >= minOffset; i--) {
    if (
      bytes[i] === 0x50 &&
      bytes[i + 1] === 0x4b &&
      bytes[i + 2] === 0x05 &&
      bytes[i + 3] === 0x06
    ) {
      const commentLen = bytes.readUInt16LE(i + 20);
      if (i + 22 + commentLen === bytes.length) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset < 0) return null;
  const entryCount = bytes.readUInt16LE(eocdOffset + 10);
  const cdSize = bytes.readUInt32LE(eocdOffset + 12);
  const cdOffset = bytes.readUInt32LE(eocdOffset + 16);
  if (entryCount === 0 || cdOffset + cdSize > eocdOffset) return null;
  const names: string[] = [];
  let pos = cdOffset;
  const end = cdOffset + cdSize;
  for (let n = 0; n < entryCount; n++) {
    if (pos + 46 > end) return null;
    if (
      bytes[pos] !== 0x50 ||
      bytes[pos + 1] !== 0x4b ||
      bytes[pos + 2] !== 0x01 ||
      bytes[pos + 3] !== 0x02
    )
      return null;
    const nameLen = bytes.readUInt16LE(pos + 28);
    const extraLen = bytes.readUInt16LE(pos + 30);
    const commentLen = bytes.readUInt16LE(pos + 32);
    if (pos + 46 + nameLen + extraLen + commentLen > end) return null;
    names.push(bytes.subarray(pos + 46, pos + 46 + nameLen).toString('utf8'));
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

function isValidDocxBytes(bytes: Buffer): boolean {
  const names = readZipEntryNames(bytes);
  if (!names) return false;
  return (
    names.includes('[Content_Types].xml') && names.some((name) => /^word\/.+\.xml$/i.test(name))
  );
}

function isTrustedAttachmentBytes(bytes: Buffer): boolean {
  return isValidPdfBytes(bytes) || isValidDocxBytes(bytes);
}

function isAuthLoginHtml(body: string): boolean {
  if (/<title[^>]*>[^<]*(?:jaccount|统一身份认证)[^<]*<\/title>/i.test(body)) return true;

  for (const match of body.matchAll(/<form\b[^>]*>/gi)) {
    const action = match[0].match(/\baction\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'<>]+)/i)?.[0] ?? '';
    if (action && AUTH_TARGET_RE.test(action)) return true;
  }

  for (const match of body.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = match[0];
    const isRefresh = /\bhttp-equiv\s*=\s*(?:"\s*refresh\s*"|'\s*refresh\s*'|refresh\b)/i.test(tag);
    const hasRefreshUrl =
      /\bcontent\s*=\s*(?:"[^"]*url\s*=[^"]*"|'[^']*url\s*=[^']*'|[^\s>]*url\s*=[^\s>]*)/i.test(
        tag,
      );
    if (isRefresh && hasRefreshUrl && AUTH_TARGET_RE.test(tag)) return true;
  }

  if (
    /(?:(?:window|top|self|document)\.)?location(?:\.(?:href|replace|assign))?\s*(?:=\s*|\(\s*)["'][^"']*(?:jaccount\.sjtu\.edu\.cn\/jaccount\/|sso\.sjtu\.edu\.cn\/|\/jaccount(?:login)?\b)/i.test(
      body,
    )
  )
    return true;

  if (
    /<form\b/i.test(body) &&
    /<input\b[^>]*\btype\s*=\s*(?:"password"|'password'|password\b)/i.test(body) &&
    /(?:jaccount|统一身份认证|sso\.sjtu\.edu\.cn)/i.test(body)
  )
    return true;

  return false;
}

export function isValidTeachingResponse(
  caller: string,
  encoding: 'utf8' | 'base64',
  response: { status: number; body: string; url?: string; headers?: Record<string, string> },
): boolean {
  if (response.status !== 200) return false;
  if (isAuthRedirectUrl(response.url)) return false;
  const trimmed = response.body.trim();
  if (!trimmed) return false;
  if (encoding === 'base64') {
    if (isHtmlContentType(response.headers)) return false;
    if (!/^[A-Za-z0-9+/=\s]+$/.test(trimmed)) return false;
    const bytes = Buffer.from(trimmed, 'base64');
    return isTrustedAttachmentBytes(bytes);
  }
  if (caller === 'sjtu.timetable') {
    if (isHtmlContentType(response.headers)) return false;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed);
    } catch {
      return false;
    }
  }
  return !isAuthLoginHtml(response.body);
}

function currentSemester(now = new Date()): string {
  const year = now.getFullYear();
  const month = now.getMonth() + 1;
  if (month >= 9) return `${year}-${year + 1}-1`;
  if (month <= 2) return `${year - 1}-${year}-1`;
  if (month <= 7) return `${year - 1}-${year}-2`;
  return `${year - 1}-${year}-3`;
}

export function teachingSite(
  ctx: AppContext,
  signedIn: () => Promise<void>,
  open: (
    options: Parameters<AppContext['browser']['open']>[0],
    check: () => Promise<boolean>,
  ) => Promise<string | null>,
) {
  async function verified() {
    const [year, , term] = currentSemester().split('-');
    const { status, body } = await ctx.browser.request(
      teaching + '/kbcx/xskbcx_cxXsgrkb.html?gnmkdm=N2151',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'X-Requested-With': 'XMLHttpRequest',
          Referer: teaching + '/kbcx/xskbcx_cxXsgrkbIndex.html?gnmkdm=N2151',
        },
        body: new URLSearchParams({
          xnm: year!,
          xqm: term === '1' ? '3' : term === '2' ? '12' : '16',
          kzlx: 'ck',
          xsdm: '',
        }).toString(),
      },
    );
    return (
      status === 200 &&
      z.object({ kbList: z.array(z.unknown()) }).safeParse(JSON.parse(body)).success
    );
  }
  let interactiveLogin: Promise<void> | undefined;
  let backgroundLogin: Promise<void> | undefined;
  let interactiveGraduate: Promise<void> | undefined;
  let backgroundGraduate: Promise<void> | undefined;
  async function login(hidden = false) {
    const start = () =>
      open(
        {
          url: loginUrl,
          title: '校园登录（jAccount）',
          background: hidden,
        },
        verified,
      )
        .then(async (result) => {
          if (!result) throw new Error('未完成校园登录');
          await signedIn();
        })
        .finally(() => {
          if (hidden) backgroundLogin = undefined;
          else interactiveLogin = undefined;
        });
    if (hidden) {
      backgroundLogin ??= start();
      return backgroundLogin;
    }
    interactiveLogin ??= start();
    return interactiveLogin;
  }
  async function read(
    caller: string,
    isGraduate: boolean,
    value: unknown,
    skipInitialRequest = false,
  ) {
    const { url, options, interactive } = teachingRequest(caller, isGraduate, value);
    const request = () => ctx.browser.request(url, options);
    const valid = (response: Awaited<ReturnType<typeof request>>) =>
      isValidTeachingResponse(caller, options.encoding, response);
    let response: Awaited<ReturnType<typeof request>> | undefined;
    let needsLogin = skipInitialRequest;
    let hasTrustedSessionBefore = false;
    if (!skipInitialRequest) {
      const hadCookiesBefore = await ctx.browser.hasCookies();
      hasTrustedSessionBefore = hadCookiesBefore && Boolean(await ctx.storage.get('session'));
      response = await request();
      needsLogin =
        !valid(response) &&
        ([401, 403, 901].includes(response.status) ||
          (response.status >= 300 && response.status < 400) ||
          response.status === 200);
    }
    if (needsLogin) {
      // 无论前后台，失效响应后均先核对 Cookie，触发统一过期撤销后再决定是否开窗。
      const hasCookiesNow = skipInitialRequest ? true : await ctx.browser.hasCookies();
      if (
        !interactive &&
        (!hasTrustedSessionBefore || !hasCookiesNow || !(await ctx.storage.get('session')))
      )
        throw new Error('请在「校园登录」应用中登录 jAccount');
      if (isGraduate) {
        const startGraduate = () =>
          open(
            {
              url: graduateUrl,
              title: '登录研究生教学信息平台',
              background: !interactive,
            },
            async () => valid(await request()),
          )
            .then((result) => {
              if (!result) throw new Error('研究生教学信息平台登录已取消');
            })
            .finally(() => {
              if (interactive) interactiveGraduate = undefined;
              else backgroundGraduate = undefined;
            });
        if (interactive) {
          interactiveGraduate ??= startGraduate();
          await interactiveGraduate;
        } else {
          backgroundGraduate ??= startGraduate();
          await backgroundGraduate;
        }
      } else {
        await login(!interactive);
      }
      response = await request();
    }
    if (!response || !valid(response))
      throw new Error('教学信息服务网暂时不可用，请检查校园登录或稍后重试');
    await signedIn();
    return response;
  }
  return { login, read };
}
