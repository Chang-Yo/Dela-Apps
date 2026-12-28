import { expect, it } from 'vitest';
import { isValidTeachingResponse, teachingRequest } from '../teaching';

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

it('isValidTeachingResponse 严格识别状态码、认证重定向、课表 JSON、深层登录页和伪装附件', () => {
  expect(
    isValidTeachingResponse('sjtu.timetable', 'utf8', { status: 401, body: '{"kbList":[]}' }),
  ).toBe(false);
  expect(
    isValidTeachingResponse('sjtu.timetable', 'utf8', {
      status: 200,
      body: '{"kbList":[]}',
      url: 'https://jaccount.sjtu.edu.cn/jaccount/jalogin',
    }),
  ).toBe(false);
  expect(
    isValidTeachingResponse('sjtu.academics', 'utf8', {
      status: 200,
      body: '<div>ok</div>',
      url: 'https://sso.sjtu.edu.cn/login',
    }),
  ).toBe(false);
  expect(
    isValidTeachingResponse('sjtu.academics', 'utf8', {
      status: 200,
      body: '<div>ok</div>',
      url: 'https://i.sjtu.edu.cn/jaccountlogin',
    }),
  ).toBe(false);
  expect(isValidTeachingResponse('sjtu.timetable', 'utf8', { status: 200, body: '{broken' })).toBe(
    false,
  );
  expect(isValidTeachingResponse('sjtu.timetable', 'utf8', { status: 200, body: '[]' })).toBe(
    false,
  );
  expect(isValidTeachingResponse('sjtu.timetable', 'utf8', { status: 200, body: 'null' })).toBe(
    false,
  );
  expect(
    isValidTeachingResponse('sjtu.timetable', 'utf8', { status: 200, body: '{"kbList":[]}' }),
  ).toBe(true);

  const padding = ' '.repeat(33000);
  expect(
    isValidTeachingResponse('sjtu.academics', 'utf8', {
      status: 200,
      body: `${padding}<form action="https://jaccount.sjtu.edu.cn/jaccount/jalogin"></form>`,
    }),
  ).toBe(false);
  expect(
    isValidTeachingResponse('sjtu.jcourse', 'utf8', {
      status: 200,
      body: '<html><head><title>jAccount</title></head><body>login</body></html>',
    }),
  ).toBe(false);
  expect(
    isValidTeachingResponse('sjtu.academics', 'utf8', {
      status: 200,
      body: '<html><form action="/jaccount/login"></form></html>',
    }),
  ).toBe(false);
  expect(
    isValidTeachingResponse('sjtu.academics', 'utf8', {
      status: 200,
      body: '<html><meta http-equiv="refresh" content="0;url=https://jaccount.sjtu.edu.cn/jaccount/jalogin"></html>',
    }),
  ).toBe(false);
  expect(
    isValidTeachingResponse('sjtu.academics', 'utf8', {
      status: 200,
      body: '<script>window.location.href = "https://sso.sjtu.edu.cn/login";</script>',
    }),
  ).toBe(false);
  // R2-06: 覆盖常见认证跳转与未加引号属性写法。
  expect(
    isValidTeachingResponse('sjtu.academics', 'utf8', {
      status: 200,
      body: '<script>window.location.replace("https://jaccount.sjtu.edu.cn/jaccount/jalogin");</script>',
    }),
  ).toBe(false);
  expect(
    isValidTeachingResponse('sjtu.academics', 'utf8', {
      status: 200,
      body: '<script>location.assign("/jaccountlogin");</script>',
    }),
  ).toBe(false);
  expect(
    isValidTeachingResponse('sjtu.academics', 'utf8', {
      status: 200,
      body: '<html><meta content="0;url=https://jaccount.sjtu.edu.cn/jaccount/jalogin" http-equiv="refresh"></html>',
    }),
  ).toBe(false);
  expect(
    isValidTeachingResponse('sjtu.academics', 'utf8', {
      status: 200,
      body: '<html><form method=post action=/jaccount/login><input type=password></form></html>',
    }),
  ).toBe(false);
  expect(isValidTeachingResponse('sjtu.academics', 'utf8', { status: 200, body: '   ' })).toBe(
    false,
  );
  expect(
    isValidTeachingResponse('sjtu.academics', 'utf8', {
      status: 200,
      body: '<html><body><p>培养方案列表</p></body></html>',
    }),
  ).toBe(true);
  // R1-10: 正常课程页面包含认证帮助链接不得误判。
  expect(
    isValidTeachingResponse('sjtu.jcourse', 'utf8', {
      status: 200,
      body: '<html><body><h1>课程信息</h1><a href="https://jaccount.sjtu.edu.cn/jaccount/help">帮助</a><a href="https://sso.sjtu.edu.cn/help">说明</a></body></html>',
    }),
  ).toBe(true);

  expect(isValidTeachingResponse('sjtu.academics', 'base64', { status: 200, body: '' })).toBe(
    false,
  );
  expect(
    isValidTeachingResponse('sjtu.academics', 'base64', {
      status: 200,
      body: Buffer.from('<!DOCTYPE html><html><title>统一身份认证</title></html>').toString(
        'base64',
      ),
    }),
  ).toBe(false);
  expect(
    isValidTeachingResponse('sjtu.academics', 'base64', {
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
      body: Buffer.from('<!-- comment --><html><body>login</body></html>').toString('base64'),
    }),
  ).toBe(false);
  // R2-05: 拒绝仅含文件头魔数的截断内容与普通 ZIP。
  expect(
    isValidTeachingResponse('sjtu.academics', 'base64', {
      status: 200,
      body: Buffer.from('%PDF-').toString('base64'),
    }),
  ).toBe(false);
  expect(
    isValidTeachingResponse('sjtu.academics', 'base64', {
      status: 200,
      body: Buffer.from([0x50, 0x4b, 0x03, 0x04]).toString('base64'),
    }),
  ).toBe(false);
  expect(
    isValidTeachingResponse('sjtu.academics', 'base64', {
      status: 200,
      body: Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).toString('base64'),
    }),
  ).toBe(false);
  expect(
    isValidTeachingResponse('sjtu.academics', 'base64', {
      status: 200,
      body: Buffer.concat([
        Buffer.from([0x50, 0x4b, 0x03, 0x04]),
        Buffer.alloc(64, 0x41),
        Buffer.from([0x50, 0x4b, 0x05, 0x06]),
        Buffer.alloc(18, 0),
      ]).toString('base64'),
    }),
  ).toBe(false);
  expect(
    isValidTeachingResponse('sjtu.academics', 'base64', {
      status: 200,
      body: Buffer.from(
        '%PDF-1.7\n1 0 obj\n<<>>\nendobj\nxref\n0 1\ntrailer\n<<>>\nstartxref\n0\n%%EOF',
      ).toString('base64'),
    }),
  ).toBe(true);
  expect(
    isValidTeachingResponse('sjtu.academics', 'base64', {
      status: 200,
      body: Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n').toString('base64'),
    }),
  ).toBe(false);

  const buildZip = (entries: Array<{ name: string; data: Buffer }>) => {
    const localParts: Buffer[] = [];
    const cdParts: Buffer[] = [];
    let offset = 0;
    for (const entry of entries) {
      const nameBuf = Buffer.from(entry.name, 'utf8');
      const localHeader = Buffer.alloc(30);
      localHeader.writeUInt32LE(0x04034b50, 0);
      localHeader.writeUInt16LE(20, 4);
      localHeader.writeUInt32LE(entry.data.length, 18);
      localHeader.writeUInt32LE(entry.data.length, 22);
      localHeader.writeUInt16LE(nameBuf.length, 26);
      localParts.push(localHeader, nameBuf, entry.data);

      const cdHeader = Buffer.alloc(46);
      cdHeader.writeUInt32LE(0x02014b50, 0);
      cdHeader.writeUInt16LE(20, 4);
      cdHeader.writeUInt16LE(20, 6);
      cdHeader.writeUInt32LE(entry.data.length, 20);
      cdHeader.writeUInt32LE(entry.data.length, 24);
      cdHeader.writeUInt16LE(nameBuf.length, 28);
      cdHeader.writeUInt32LE(offset, 42);
      cdParts.push(cdHeader, nameBuf);
      offset += localHeader.length + nameBuf.length + entry.data.length;
    }
    const cdBuf = Buffer.concat(cdParts);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(cdBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...localParts, cdBuf, eocd]);
  };
  const validDocx = buildZip([
    { name: '[Content_Types].xml', data: Buffer.from('<Types/>') },
    { name: 'word/document.xml', data: Buffer.from('<document/>') },
  ]);
  const outerZipWithNestedDocx = buildZip([{ name: 'nested.docx', data: validDocx }]);
  expect(
    isValidTeachingResponse('sjtu.academics', 'base64', {
      status: 200,
      body: validDocx.toString('base64'),
    }),
  ).toBe(true);
  expect(
    isValidTeachingResponse('sjtu.academics', 'base64', {
      status: 200,
      body: outerZipWithNestedDocx.toString('base64'),
    }),
  ).toBe(false);
  expect(
    isValidTeachingResponse('sjtu.academics', 'base64', {
      status: 200,
      headers: { 'Content-Type': 'text/html' },
      body: Buffer.from(
        '%PDF-1.7\n1 0 obj\n<<>>\nendobj\nxref\n0 1\ntrailer\n<<>>\nstartxref\n0\n%%EOF',
      ).toString('base64'),
    }),
  ).toBe(false);
});
