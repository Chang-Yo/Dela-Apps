import { expect, it } from 'vitest';
import { teachingRequest } from '../teaching';

const teaching = 'https://i.sjtu.edu.cn';
const graduate = 'https://yjs.sjtu.edu.cn';
const academics = 'sjtu.academics';
const jcourse = 'sjtu.jcourse';
const timetable = 'sjtu.timetable';

// 逐一写出三个消费者的查询契约，不从允许列表自身生成测试。
const paths = {
  [academics]: [
    '/cjcx/cjcx_cxXsgrcj.html?doType=query&gnmkdm=N305005',
    '/cjcx/cjcx_cxXsKcList.html?gnmkdm=N305007',
    '/cjcx/cjcx_cxXsXmcjList.html?gnmkdm=N305007',
    '/cjgl/common_cxGnzdxxList.html?gnmkdm=N309130',
    '/cjpmtj/gpapmtj_cxGpaxjfcxIndex.html?gnmkdm=N309131&layout=default',
    '/cjpmtj/gpapmtj_tjGpapmtj.html?gnmkdm=N309131',
    '/cjpmtj/gpapmtj_cxTjmxView.html?doType=query&gnmkdm=N309131',
    '/cjpmtj/gpapmtj_cxAllCjxx.html?doType=query&gnmkdm=N309131',
    '/xjyj/xsxyqk_ckXsXyxxHtmlView.html?gnmkdm=N551225&doType=query',
    '/xjyj/xsxyqk_ckDynamicGridData.html?doType=query&gnmkdm=N551225',
    '/xtgl/comm_cxZydmList.html?gnmkdm=N153521&njdm_id=2024',
    '/jxzxjhgl/pyjhkcxxcx_cxPyjhkcxxIndex.html?gnmkdm=N153521&doType=query',
    '/jxzxjhgl/jxzxjhck_cxJxzxjhckIndex.html?doType=query&gnmkdm=N153540',
    '/kcthgl/kcthxxwh_cxKcthjbxxIndex.html?doType=query&gnmkdm=N151505',
  ],
  [jcourse]: [
    '/design/viewFunc_cxDesignFuncPageIndex.html?gnmkdm=N2199113&layout=default',
    '/design/funcData_cxFuncDataList.html?func_widget_guid=8B04B7BBB49C4455E0530200A8C06482&gnmkdm=N2199113',
    '/kckgl/kcdgwh_cxKcdgwhIndex.html?doType=query&gnmkdm=N151029',
    '/kckgl/kcdgwh_ckKcdgxx.html?gnmkdm=N151029&kcdg_id=intro',
    '/kckgl/kcdgwh_cxJxnrjdxx.html?doType=query&gnmkdm=N151029&model.kch_id=123',
    '/kckgl/kcdgwh_cxJckcxx.html?gnmkdm=N151029&model.kch_id=123',
    '/jxjcgl/jxjcwh_cxJxjdcxdcIndex.html?doType=query&gnmkdm=N155325',
  ],
  [timetable]: [
    '/kbcx/xskbcx_cxXsgrkb.html?gnmkdm=N2151',
    '/kbcx/xskbcxMobile_cxXsKb.html?gnmkdm=N2154',
    '/kwgl/kscx_cxXsksxxIndex.html?doType=query&gnmkdm=N358105',
  ],
};

it.each(Object.entries(paths))('%s 的教务查询只接受自身业务范围内的路径', (caller, urls) => {
  for (const path of urls) {
    const input = {
      url: teaching + path,
      method: 'POST',
      body: 'xnm=2026&xqm=3',
      interactive: false,
    };
    expect(teachingRequest(caller, false, input)).toMatchObject({
      url: input.url,
      interactive: false,
      options: { method: 'POST', encoding: 'utf8', body: input.body },
    });
    for (const other of Object.keys(paths)) {
      if (other !== caller) expect(() => teachingRequest(other, false, input)).toThrow('权限');
    }
    expect(() => teachingRequest(caller, true, input)).toThrow('权限');
  }
});

it('研究生课程和课表接口仅向课表开放并固定在研究生站点', () => {
  for (const page of ['xspkjgcx.do', 'xsjxrwcx.do']) {
    const endpoint = '/gsapp/sys/wdkbapp/modules/xskcb/' + page;
    const input = { url: graduate + endpoint, method: 'POST', body: 'XNXQDM=2026-2027-1' };
    expect(teachingRequest(timetable, true, input)).toMatchObject({
      url: input.url,
      options: { body: input.body },
    });
    expect(() => teachingRequest(timetable, false, input)).toThrow('权限');
    expect(() => teachingRequest(timetable, true, { ...input, url: teaching + endpoint })).toThrow(
      '权限',
    );
    expect(() => teachingRequest(jcourse, true, input)).toThrow('权限');
    expect(() => teachingRequest(academics, true, input)).toThrow('权限');
  }
});

it('拒绝外部域、明文协议、非标准端口、URL 凭据、片段、未登记方法及任意附件模式', () => {
  const path = paths[academics][0]!;
  const url = teaching + path;
  for (const address of [
    'https://other.example' + path,
    'http://i.sjtu.edu.cn' + path,
    teaching + ':8443' + path,
    'https://viewer@i.sjtu.edu.cn' + path,
    url + '#test',
    teaching + '/unlisted.html',
  ]) {
    expect(() => teachingRequest(academics, false, { url: address })).toThrow();
  }
  expect(() => teachingRequest(academics, false, { url, method: 'PUT' })).toThrow();
  expect(() => teachingRequest(academics, false, { url, encoding: 'base64' })).toThrow('附件');
});

it('受托浏览器请求重新生成表单头并移除调用方认证信息、非本站来源及 GET 请求体', () => {
  const url = teaching + paths[jcourse][0]!;
  const headers = {
    Authorization: 'omit',
    Cookie: 'omit',
    'X-Token': 'omit',
    Referer: 'https://other.example/',
    Accept: 'application/json',
  };
  const { options } = teachingRequest(jcourse, false, { url, body: 'omit', headers });
  expect(options.headers).toEqual({
    'X-Requested-With': 'XMLHttpRequest',
    Accept: 'application/json',
  });
  expect(options.body).toBeUndefined();
  const post = teachingRequest(jcourse, false, {
    url,
    method: 'POST',
    body: 'page=1',
    headers: { ...headers, Referer: url, 'Content-Type': 'text/plain' },
  });
  expect(post.options.headers).toEqual({
    'X-Requested-With': 'XMLHttpRequest',
    Accept: 'application/json',
    Referer: url,
    'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
  });
});

it('培养方案只允许学业应用发起固定的附件请求，附件标识和名称必须齐全', () => {
  const input = {
    url: teaching + '/xtgl/file_cxDownFile.html?gnmkdm=N153540',
    method: 'POST',
    encoding: 'base64',
    body: new URLSearchParams({ fjm: '培养方案.pdf', fjsclj: 'fixture' }).toString(),
  };
  expect(teachingRequest(academics, false, input)).toMatchObject({
    options: { encoding: 'base64', body: input.body },
  });
  expect(() => teachingRequest(jcourse, false, input)).toThrow('权限');
  for (const override of [
    { method: 'GET' },
    { encoding: 'utf8' },
    { url: input.url.replace('N153540', 'N153521') },
    { body: '' },
    { body: 'fjm=only' },
    { body: 'fjsclj=only' },
    { body: input.body + '&extra=1' },
  ]) {
    expect(() => teachingRequest(academics, false, { ...input, ...override })).toThrow('附件');
  }
});
