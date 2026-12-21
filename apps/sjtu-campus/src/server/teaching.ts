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
  let renewing: Promise<void> | undefined;
  let checking: Promise<void> | undefined;
  async function login(hidden = false) {
    renewing ??= open(
      {
        url: loginUrl,
        title: '校园登录（jAccount）',
        finish: [teaching + '/'],
        probe: true,
        hidden,
      },
      verified,
    )
      .then(async (result) => {
        if (!result) throw new Error('未完成校园登录');
        await signedIn();
      })
      .finally(() => {
        renewing = undefined;
      });
    return renewing;
  }
  async function read(caller: string, isGraduate: boolean, value: unknown) {
    const { url, options, interactive } = teachingRequest(caller, isGraduate, value);
    const request = () => ctx.browser.request(url, options);
    const valid = (response: Awaited<ReturnType<typeof request>>) =>
      response.status === 200 &&
      (caller === 'sjtu.timetable'
        ? response.body.trimStart().startsWith('{')
        : !response.body.slice(0, 4000).includes('jaccount.sjtu.edu.cn/jaccount/jalogin'));
    let response = await request();
    if (
      !valid(response) &&
      ([401, 403, 901].includes(response.status) ||
        (response.status >= 300 && response.status < 400) ||
        response.status === 200)
    ) {
      if (isGraduate) {
        checking ??= open(
          {
            url: graduateUrl,
            title: '登录研究生教学信息平台',
            hidden: !interactive,
            probe: true,
            finish: [graduate + '/'],
          },
          async () => valid(await request()),
        )
          .then((result) => {
            if (!result) throw new Error('研究生教学信息平台登录已取消');
          })
          .finally(() => {
            checking = undefined;
          });
        await checking;
      } else {
        if (!interactive && !(await ctx.browser.hasCookies()))
          throw new Error('请在「校园登录」应用中登录 jAccount');
        await login(!interactive);
      }
      response = await request();
    }
    if (!valid(response)) throw new Error('教学信息服务网暂时不可用，请检查校园登录或稍后重试');
    await signedIn();
    return response;
  }
  return { login, read };
}
