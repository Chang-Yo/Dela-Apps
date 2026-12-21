// @vitest-environment jsdom
import { it, expect } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { vi } from 'vitest';
import { cleanMailHtml, MailHtmlBody } from './MailHtmlBody';

it('HTML 邮件拒绝脚本、外部图片、跟踪像素、样式与直接跳转', () => {
  const fragment = cleanMailHtml(`<style>*{display:none}</style><script>alert(1)</script>
   <a href="javascript:alert(1)">unsafe</a><a href="https://example.com/doc">安全链接</a>
   <img src="https://example.com/pixel" srcset="https://example.com/other 2x">
   <img src="data:image/svg+xml;base64,aGk=">
   <img onload="alert(1)" src="data:image/png;base64,aGk=">
   <iframe srcdoc="oops"></iframe><p style="color:red">正文</p>`);
  expect(fragment.querySelector('script,style,iframe,[style],[href],[onload],[srcset]')).toBeNull();
  expect(fragment.querySelectorAll('img')).toHaveLength(1);
  expect(fragment.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,aGk=');
  expect(fragment.querySelectorAll('button')).toHaveLength(1);
  expect(fragment.querySelector('button')?.title).toBe('https://example.com/doc');
  expect(fragment.textContent).toContain('正文');
});

it('读信后已读状态刷新和切换邮件不会清空页面', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    for (const text of ['首封邮件', '已切换邮件']) {
      await act(async () =>
        root.render(createElement(MailHtmlBody, { text, html: `<p>${text}</p>` })),
      );
      const node = [...container.querySelectorAll('div')].find((node) => node.shadowRoot);
      expect(node?.shadowRoot?.querySelector('p')?.textContent).toBe(text);
    }
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
