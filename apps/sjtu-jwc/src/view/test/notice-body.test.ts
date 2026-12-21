// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { safeBody } from '../NoticeBody';

vi.mock('@dela-agent/sdk/client', () => ({ ready: Promise.resolve({}) }));

it('保留教务正文表格与站内图片标识，移除页面脚本、表单和图片直连', () => {
  const article = safeBody(
    '<p onclick="unsafe()">通知</p><script>unsafe()</script><form><input></form><table><tr><td colspan="2">考试</td></tr></table><img src="/media/a.png" onerror="unsafe()"><img src="https://external.invalid/track" alt="外部图片">',
    'https://jwc.sjtu.edu.cn/info/1/2.htm',
  );
  expect(article.querySelector('td')?.getAttribute('colspan')).toBe('2');
  expect(article.querySelector('script,form,input,[onclick],[onerror],[src]')).toBeNull();
  expect(article.querySelectorAll('img')).toHaveLength(1);
  expect(article.querySelector('img')?.dataset.media).toBe('https://jwc.sjtu.edu.cn/media/a.png');
  expect(article.textContent).toContain('外部图片');
});

it('正文相对链接由宿主打开，脚本和伪造的数据属性不可点击', () => {
  const article = safeBody(
    '<a href="../3.htm">其他通知</a><a href="javascript:unsafe()">脚本</a><a data-link="https://fake.invalid">伪造</a>',
    'https://jwc.sjtu.edu.cn/info/1/2.htm',
  );
  expect(article.querySelectorAll('a[data-link]')).toHaveLength(1);
  expect(article.querySelectorAll('a[href]')).toHaveLength(1);
  expect(article.querySelector('a')?.getAttribute('href')).toBe('#');
  expect(article.querySelector('a')?.dataset.link).toBe('https://jwc.sjtu.edu.cn/info/3.htm');
});
