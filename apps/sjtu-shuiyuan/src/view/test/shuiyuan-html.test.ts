// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { shuiyuanContent as render } from '../shuiyuan-html';
const upload = 'https://shuiyuan.sjtu.edu.cn/secure-uploads';
it('shows the lightbox original instead of the optimized thumbnail', () => {
  const doc = render(
    `<div class="lightbox-wrapper"><a class="lightbox" href="${upload}/original/4X/a/b/c/abc.jpeg">` +
      `<img src="${upload}/optimized/4X/a/b/c/abc_2_690x432.jpeg" width="690" height="432"` +
      ` srcset="${upload}/optimized/4X/a/b/c/abc_2_1035x648.jpeg 1.5x"></a></div>` +
      `<p><img src="${upload}/original/4X/d/e/f/small.png"></p>`,
  );
  const [lightboxed, plain] = doc.querySelectorAll('img');
  expect(lightboxed!.getAttribute('data-media')).toBe(
    'https://shuiyuan.sjtu.edu.cn/secure-uploads/original/4X/a/b/c/abc.jpeg',
  );
  expect(lightboxed!.hasAttribute('srcset')).toBe(false);
  expect(plain!.getAttribute('data-media')).toBe(
    'https://shuiyuan.sjtu.edu.cn/secure-uploads/original/4X/d/e/f/small.png',
  );
});

it('discards private snapshot URLs in forum HTML', () => {
  const doc = render('<img src="dela-resource://shuiyuan-snapshot/42/a.jpg">');
  expect(doc.querySelector('[src^="dela-resource://shuiyuan-snapshot"]')).toBeNull();
});

it('保留正文和站内链接，拒绝活动内容、界面覆盖样式与跟踪属性', () => {
  const doc = render(
    '<a href="/t/topic/9/3" class="mention fixed inset-0" onclick="run()">楼层</a><a href="javascript:run()">恶意</a><script>run()</script><svg><script>run()</script></svg><form><input></form><iframe src="https://example.com"></iframe><img src="/a.png" onerror="run()" srcset="https://evil.invalid/x.png" style="display:none" data-link="https://evil.invalid/"/>',
  );
  expect(
    doc.querySelector('input,form,iframe,script,svg,[style],[onclick],[onerror],[src],[srcset]'),
  ).toBeNull();
  expect(doc.querySelector('a')?.className).toBe('mention');
  expect(doc.querySelector('a')?.getAttribute('data-link')).toBe(
    'https://shuiyuan.sjtu.edu.cn/t/topic/9/3',
  );
  expect(doc.querySelectorAll('[data-link]')).toHaveLength(1);
  expect(doc.querySelectorAll('a')[1]?.hasAttribute('href')).toBe(false);
});
it('保留上传预览、音视频和引用，但不提前请求资源', () => {
  const doc = render(
    '<img src="upload://abc.png"><video><source src="/uploads/a.mp4"></video><aside class="quote"><div class="title"><a href="/t/topic/9/2">作者</a></div><blockquote>引用 &lt;a class="lightbox"</blockquote></aside>',
    (src) => (src === 'upload://abc.png' ? '/uploads/a.png' : src),
  );
  expect(doc.querySelector('img')?.getAttribute('data-media')).toBe(
    'https://shuiyuan.sjtu.edu.cn/uploads/a.png',
  );
  expect(doc.querySelector('source')?.getAttribute('data-media')).toBe(
    'https://shuiyuan.sjtu.edu.cn/uploads/a.mp4',
  );
  expect(doc.querySelector('blockquote a')?.textContent).toContain('查看原楼层');
  expect(doc.querySelector('[src]')).toBeNull();
});
