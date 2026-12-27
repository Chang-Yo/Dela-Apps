// @vitest-environment jsdom
import DOMPurify from 'dompurify';
import { describe, expect, it } from 'vitest';
import { extractEquationImages, renderLatexToHtml, restoreEquations } from '../view/canvas-math';

/** 与 `Source.tsx` 保持一致的严格 DOMPurify 配置，确保回归测试覆盖真实净化链路。 */
function sanitizeLikeSourceView(html: string): string {
  return DOMPurify.sanitize(html, {
    ALLOWED_TAGS: [
      'p',
      'div',
      'span',
      'b',
      'i',
      'strong',
      'em',
      'u',
      's',
      'sup',
      'sub',
      'br',
      'hr',
      'a',
      'ol',
      'ul',
      'li',
      'dl',
      'dd',
      'dt',
      'h1',
      'h2',
      'h3',
      'h4',
      'h5',
      'h6',
      'pre',
      'code',
      'blockquote',
      'table',
      'thead',
      'tbody',
      'tfoot',
      'th',
      'tr',
      'td',
      'caption',
    ],
    ALLOWED_ATTR: ['href', 'title', 'colspan', 'rowspan'],
    ALLOW_DATA_ATTR: false,
  });
}

describe('canvas-math 公式提取与安全渲染', () => {
  it('能正确渲染截图中的电磁学高斯定理与数学高斯定理公式', () => {
    const html = [
      '<p>如果电荷是连续体分布，由电荷学高斯定理，',
      '<img class="equation_image" title="\\iint_{\\partial V} \\vec{E}\\cdot d\\vec{S} = \\frac{1}{\\varepsilon_0}\\iiint_V \\rho\\,dV" ',
      'src="https://oc.sjtu.edu.cn/equation_images/%255Ciint_%257B%255Cpartial%2520V%257D%2520%255Cvec%257BE%257D%255Ccdot%2520d%255Cvec%257BS%257D%250A%253D%250A%255Cfrac%257B1%257D%257B%255Cvarepsilon_0%257D%255Ciiint_V%2520%255Crho%255C%2CdV?scale=1" ',
      'alt="LaTeX: \\iint_{\\partial V} \\vec{E}\\cdot d\\vec{S}\n=\n\\frac{1}{\\varepsilon_0}\\iiint_V \\rho\\,dV" ',
      'data-equation-content="\\iint_{\\partial V} \\vec{E}\\cdot d\\vec{S}\n=\n\\frac{1}{\\varepsilon_0}\\iiint_V \\rho\\,dV" />',
      '</p>',
      '<p>而数学上的高斯定理又指出，',
      '<img class="equation_image" src="/equation_images/%255Ciint_%257B%255Cpartial%2520V%257D%2520%255Cvec%257BE%257D%255Ccdot%2520d%255Cvec%257BS%257D%2520%253D%2520%255Ciiint_V%2520%255Cnabla%255Ccdot%255Cvec%257BE%257D%255C%2CdV?scale=1" />',
      '</p>',
    ].join('');

    const prepared = extractEquationImages(html);
    expect(prepared.equations).toHaveLength(2);
    expect(prepared.equations[0]?.block).toBe(false);
    expect(prepared.equations[1]?.block).toBe(false);

    const sanitized = sanitizeLikeSourceView(prepared.html);
    const restored = restoreEquations(sanitized, prepared.equations);

    // 验证公式主体符号均已成功渲染且不含残留占位符
    expect(restored).not.toContain('@@CANVAS_EQ_');
    expect(restored).toContain('∬');
    expect(restored).toContain('∭');
    expect(restored).toContain('∂');
    expect(restored).toContain('∇');
    expect(restored).toContain('ε');
    expect(restored).toContain('ρ');
    expect(restored).toContain('canvas-frac');
    expect(restored).toContain('canvas-vec');
    expect(restored).not.toContain('<img');
  });

  it('独占段落的公式应标记为块级公式，并正确支持分式、根号、上下标、希腊字母与未知命令回退', () => {
    const html =
      '<p><img class="equation_image" data-equation-content="\\sqrt[3]{\\frac{\\alpha + \\beta}{\\gamma_0^2}} + \\unknowncmd" /></p>';
    const prepared = extractEquationImages(html);
    expect(prepared.equations).toHaveLength(1);
    expect(prepared.equations[0]?.block).toBe(true);

    const rendered = restoreEquations(sanitizeLikeSourceView(prepared.html), prepared.equations);
    expect(rendered).toContain('canvas-math-block');
    expect(rendered).toContain('canvas-sqrt');
    expect(rendered).toContain('canvas-frac');
    expect(rendered).toContain('α');
    expect(rendered).toContain('β');
    expect(rendered).toContain('γ');
    expect(rendered).toContain('<sub>0</sub>');
    expect(rendered).toContain('<sup>2</sup>');
    expect(rendered).toContain('\\unknowncmd');
  });

  it('严格转义公式属性中的 XSS 载荷，阻止注入任意标签或事件处理器', () => {
    const payload = '\\frac{<img src=x onerror=alert(1)>}{\\text{" onclick="alert(2)}}';
    const html = `<p><img class="equation_image" data-equation-content='${payload}' /></p>`;
    const prepared = extractEquationImages(html);
    const restored = restoreEquations(sanitizeLikeSourceView(prepared.html), prepared.equations);

    expect(restored).not.toContain('<img');
    expect(restored).toContain('&lt;img');
    expect(restored).toContain('&quot;');

    const container = document.createElement('div');
    container.innerHTML = restored;
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('[onerror]')).toBeNull();
    expect(container.querySelector('[onclick]')).toBeNull();
  });

  it('可将非公式图片转为安全 HTTPS 链接，并拒绝 javascript: 等危险协议', () => {
    const html = [
      '<p><img src="/courses/93064/files/123/preview" alt="示意图" /></p>',
      '<p><img src="javascript:alert(1)" alt="恶意图" /></p>',
    ].join('');
    const prepared = extractEquationImages(html);
    const restored = restoreEquations(sanitizeLikeSourceView(prepared.html), prepared.equations);

    expect(restored).toContain('href="https://oc.sjtu.edu.cn/courses/93064/files/123/preview"');
    expect(restored).toContain('🖼️ 示意图');
    expect(restored).not.toContain('javascript:');
    expect(restored).not.toContain('<img');
  });

  it('对深度嵌套花括号与空输入保持稳定不抛出异常', () => {
    expect(renderLatexToHtml('')).toBe('');
    expect(renderLatexToHtml('   ')).toBe('');
    const deep = '{'.repeat(120) + 'x' + '}'.repeat(120);
    const output = renderLatexToHtml(deep);
    expect(output).toContain('x');
  });
});
