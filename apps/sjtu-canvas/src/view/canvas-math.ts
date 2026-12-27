/**
 * Canvas 富文本内嵌 LaTeX 公式提取与纯前端安全渲染模块。
 *
 * 背景说明：
 * 1. Delion 应用 iframe 使用 `sandbox="allow-scripts"` 与严格 CSP（`img-src ${src} data:`），
 *    会拦截所有来自 `https://oc.sjtu.edu.cn/equation_images/...` 的外链公式图片；
 * 2. `Source.tsx` 中 `DOMPurify.sanitize` 使用严格白名单移除了 `<img>` 标签，
 *    导致课程公告、讨论和作业正文里的公式直接变成空白缺口。
 *
 * 安全设计（纵深防御，零新增依赖）：
 * 1. 预处理阶段用 `DOMParser` 解析原始 HTML（不执行脚本、不发起网络请求），
 *    仅识别 Canvas 公式图片与普通图片，将公式提取为纯文本 LaTeX 并替换为惰性占位符；
 * 2. 原样保留 `Source.tsx` 现有的严格 `DOMPurify.sanitize` 白名单，不放宽任何标签或属性；
 * 3. 净化完成后，再把占位符还原为由本模块递归下降解析器生成的受控 HTML 片段，
 *    所有字面文本、未知命令与 `title` 属性均严格执行 HTML 转义，仅输出硬编码的结构标签。
 */

/** 从原始 HTML 中提取的单条公式记录。 */
export type ExtractedEquation = {
  /** 写入待净化 HTML 中的唯一惰性文本占位符（不会与原文冲突）。 */
  token: string;
  /** 提取得到的原始 LaTeX 字符串。 */
  latex: string;
  /** 是否为块级独占公式（位于 `<p>`/`<div>` 且无其他实质性兄弟节点）。 */
  block: boolean;
};

/** 预处理结果：待送入 DOMPurify 的 HTML 与待还原公式表。 */
export type PreparedCanvasHtml = {
  html: string;
  equations: ExtractedEquation[];
};

const DEFAULT_BASE_URL = 'https://oc.sjtu.edu.cn';
const MAX_PARSE_DEPTH = 64;

/** 常见希腊字母映射（保留区分大小写）。 */
const GREEK_SYMBOLS: Record<string, string> = {
  alpha: 'α',
  beta: 'β',
  gamma: 'γ',
  delta: 'δ',
  epsilon: 'ϵ',
  varepsilon: 'ε',
  zeta: 'ζ',
  eta: 'η',
  theta: 'θ',
  vartheta: 'ϑ',
  iota: 'ι',
  kappa: 'κ',
  lambda: 'λ',
  mu: 'μ',
  nu: 'ν',
  xi: 'ξ',
  pi: 'π',
  varpi: 'ϖ',
  rho: 'ρ',
  varrho: 'ϱ',
  sigma: 'σ',
  varsigma: 'ς',
  tau: 'τ',
  upsilon: 'υ',
  phi: 'ϕ',
  varphi: 'φ',
  chi: 'χ',
  psi: 'ψ',
  omega: 'ω',
  Gamma: 'Γ',
  Delta: 'Δ',
  Theta: 'Θ',
  Lambda: 'Λ',
  Xi: 'Ξ',
  Pi: 'Π',
  Sigma: 'Σ',
  Upsilon: 'Υ',
  Phi: 'Φ',
  Psi: 'Ψ',
  Omega: 'Ω',
};

/** 积分与大型求和/乘积运算符（配合上下标显示）。 */
const BIG_OPERATORS: Record<string, { text: string; stacked: boolean }> = {
  int: { text: '∫', stacked: false },
  iint: { text: '∬', stacked: false },
  iiint: { text: '∭', stacked: false },
  oint: { text: '∮', stacked: false },
  oiint: { text: '∯', stacked: false },
  sum: { text: '∑', stacked: true },
  prod: { text: '∏', stacked: true },
  coprod: { text: '∐', stacked: true },
};

/** 需要正体排版的标准数学函数名。 */
const OPERATOR_NAMES = new Set([
  'lim',
  'limsup',
  'liminf',
  'max',
  'min',
  'sup',
  'inf',
  'sin',
  'cos',
  'tan',
  'cot',
  'sec',
  'csc',
  'arcsin',
  'arccos',
  'arctan',
  'sinh',
  'cosh',
  'tanh',
  'log',
  'ln',
  'lg',
  'exp',
  'det',
  'dim',
  'ker',
  'deg',
  'gcd',
  'arg',
  'mod',
  'Pr',
]);

/** 常见数学与物理符号（单字符输出）。 */
const SIMPLE_SYMBOLS: Record<string, string> = {
  partial: '∂',
  nabla: '∇',
  infty: '∞',
  cdots: '⋯',
  ldots: '…',
  dots: '…',
  vdots: '⋮',
  ddots: '⋱',
  prime: '′',
  hbar: 'ℏ',
  ell: 'ℓ',
  Re: 'ℜ',
  Im: 'ℑ',
  wp: '℘',
  aleph: 'ℵ',
  emptyset: '∅',
  varnothing: '∅',
  forall: '∀',
  exists: '∃',
  nexists: '∄',
  angle: '∠',
  triangle: '△',
  circ: '∘',
  degree: '°',
  perp: '⊥',
  parallel: '∥',
  langle: '⟨',
  rangle: '⟩',
  lceil: '⌈',
  rceil: '⌉',
  lfloor: '⌊',
  rfloor: '⌋',
  Vert: '‖',
  vert: '|',
  lbrace: '{',
  rbrace: '}',
  neg: '¬',
  bullet: '•',
  star: '⋆',
  ast: '∗',
  dagger: '†',
  ddagger: '‡',
  checkmark: '✓',
};

/** 二元运算符与关系符（渲染时增加轻度两侧间距提升可读性）。 */
const RELATION_AND_OP_SYMBOLS: Record<string, string> = {
  cdot: '·',
  times: '×',
  div: '÷',
  pm: '±',
  mp: '∓',
  leq: '≤',
  le: '≤',
  geq: '≥',
  ge: '≥',
  neq: '≠',
  ne: '≠',
  approx: '≈',
  equiv: '≡',
  propto: '∝',
  sim: '∼',
  simeq: '≃',
  cong: '≅',
  ll: '≪',
  gg: '≫',
  in: '∈',
  notin: '∉',
  ni: '∋',
  subset: '⊂',
  subseteq: '⊆',
  supset: '⊃',
  supseteq: '⊇',
  cup: '∪',
  cap: '∩',
  setminus: '∖',
  to: '→',
  rightarrow: '→',
  leftarrow: '←',
  leftrightarrow: '↔',
  Rightarrow: '⇒',
  Leftarrow: '⇐',
  Leftrightarrow: '⇔',
  iff: '⇔',
  implies: '⟹',
  impliedby: '⟸',
  mapsto: '↦',
  land: '∧',
  lor: '∨',
  oplus: '⊕',
  otimes: '⊗',
  mid: '∣',
};

/** 仅跳过修饰符本身、继续渲染后续定界符或内容的排版命令。 */
const IGNORED_MODIFIERS = new Set([
  'left',
  'right',
  'big',
  'Big',
  'bigg',
  'Bigg',
  'bigl',
  'bigr',
  'Bigl',
  'Bigr',
  'limits',
  'nolimits',
  'displaystyle',
  'textstyle',
  'scriptstyle',
  'scriptscriptstyle',
]);

/** 严格转义 HTML 特殊字符，确保任何用户可控文本都无法注入标签或属性。 */
export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** 安全解码 Canvas `/equation_images/` URL 中可能出现的双重 URL 编码（如 `%255C` -> `%5C` -> `\`）。 */
function decodeEquationSegment(raw: string): string {
  let result = raw;
  for (let i = 0; i < 2; i++) {
    try {
      const next = decodeURIComponent(result);
      if (next === result) break;
      result = next;
    } catch {
      break;
    }
  }
  return result;
}

/** 从 Canvas 公式 `<img>` 节点提取 LaTeX：优先 `data-equation-content`，其次 `alt`，最后解码 URL。 */
function extractLatexFromImage(img: Element): string {
  const attrLatex = (img.getAttribute('data-equation-content') ?? '').trim();
  if (attrLatex) return attrLatex;

  const alt = (img.getAttribute('alt') ?? '').trim();
  if (/^LaTeX:\s*/i.test(alt)) {
    const stripped = alt.replace(/^LaTeX:\s*/i, '').trim();
    if (stripped) return stripped;
  }

  const src = (img.getAttribute('src') ?? '').trim();
  const match = /\/equation_images\/([^?#]+)/i.exec(src);
  if (match?.[1]) {
    const decoded = decodeEquationSegment(match[1]).trim();
    if (decoded) return decoded;
  }

  return '';
}

/** 判断节点是否为 Canvas 公式图片。 */
function isEquationImage(img: Element): boolean {
  if (img.classList.contains('equation_image')) return true;
  if (img.hasAttribute('data-equation-content')) return true;
  const src = img.getAttribute('src') ?? '';
  return src.includes('/equation_images/');
}

/** 判断公式节点在父容器中是否独占一行（仅 `<p>`/`<div>` 且无其他非空兄弟节点）。 */
function isBlockEquation(img: Element): boolean {
  const parent = img.parentElement;
  if (!parent) return false;
  const tag = parent.tagName.toLowerCase();
  if (tag !== 'p' && tag !== 'div') return false;
  for (const child of Array.from(parent.childNodes)) {
    if (child === img) continue;
    if (child.nodeType === 3) {
      if ((child.textContent ?? '').trim().length > 0) return false;
    } else if (child.nodeType === 1) {
      return false;
    }
  }
  return true;
}

/** 生成不会与原始 HTML 文本碰撞的占位符前缀。 */
function chooseTokenPrefix(rawHtml: string): string {
  let prefix = '@@CANVAS_EQ_';
  while (rawHtml.includes(prefix)) {
    prefix += '_';
  }
  return prefix;
}

/**
 * 预处理 Canvas HTML（必须在 `DOMPurify.sanitize` 之前调用）：
 * 1. 将公式图片提取为纯文本 LaTeX，替换为不含 HTML 标签的惰性文本占位符；
 * 2. 将非公式图片（外链或同源相对路径）转为可点击的 HTTPS 链接，避免 CSP 拦图导致内容丢失。
 */
export function extractEquationImages(
  rawHtml: string,
  baseUrl = DEFAULT_BASE_URL,
): PreparedCanvasHtml {
  if (!rawHtml) return { html: '', equations: [] };

  const parser = new DOMParser();
  const doc = parser.parseFromString(rawHtml, 'text/html');
  const equations: ExtractedEquation[] = [];
  const prefix = chooseTokenPrefix(rawHtml);

  const images = Array.from(doc.querySelectorAll('img'));
  for (const img of images) {
    if (isEquationImage(img)) {
      const latex = extractLatexFromImage(img);
      if (latex) {
        const token = `${prefix}${equations.length}@@`;
        equations.push({
          token,
          latex,
          block: isBlockEquation(img),
        });
        img.replaceWith(doc.createTextNode(token));
        continue;
      }
    }

    // 普通图片：仅将合法 HTTPS（或相对同源解析后为 HTTPS）地址转为安全链接
    const rawSrc = (img.getAttribute('src') ?? '').trim();
    if (!rawSrc || /^data:/i.test(rawSrc)) continue;
    const resolved = URL.parse(rawSrc, baseUrl || DEFAULT_BASE_URL);
    if (resolved?.protocol === 'https:' && !resolved.username && !resolved.password) {
      const anchor = doc.createElement('a');
      anchor.setAttribute('href', resolved.href);
      const label = (img.getAttribute('alt') ?? '').replace(/\s+/g, ' ').trim() || '查看图片';
      anchor.textContent = `🖼️ ${label}`;
      img.replaceWith(anchor);
    }
  }

  return {
    html: doc.body.innerHTML,
    equations,
  };
}

/** 递归下降 LaTeX 解析器（仅生成受控、白名单化的 HTML 结构标签）。 */
class LatexParser {
  private pos = 0;

  constructor(private readonly input: string) {}

  parse(depth = 0): string {
    return this.parseSequence(depth, false);
  }

  private parseSequence(depth: number, stopAtRightBrace: boolean): string {
    if (depth > MAX_PARSE_DEPTH) {
      return escapeHtml(this.input.slice(this.pos));
    }

    let out = '';
    while (this.pos < this.input.length) {
      const ch = this.input[this.pos]!;
      if (stopAtRightBrace && ch === '}') {
        this.pos++;
        break;
      }
      if (ch === '{') {
        this.pos++;
        out += this.parseSequence(depth + 1, true);
        continue;
      }
      if (ch === '}') {
        // 遇到未配对右花括号时原样转义，避免吞掉后续正文
        this.pos++;
        out += '}';
        continue;
      }
      if (/\s/.test(ch)) {
        // Canvas 生成的公式常在 `=` 前后插入换行符，这里统一折叠为普通排版空格，
        // 避免把公式内换行误渲染成多余空行
        this.skipWhitespace();
        continue;
      }
      if (ch === '_' || ch === '^') {
        out += this.parseStandaloneScript(depth + 1);
        continue;
      }
      if (ch === '\\') {
        out += this.parseCommand(depth + 1);
        continue;
      }
      // 二元运算符与关系符增加轻度水平间距
      if (ch === '=' || ch === '+' || ch === '-' || ch === '<' || ch === '>') {
        const display = ch === '-' ? '−' : escapeHtml(ch);
        this.pos++;
        out += `<span class="canvas-math-op">${display}</span>`;
        continue;
      }
      if (/[a-zA-Z]/.test(ch)) {
        this.pos++;
        out += `<span class="canvas-math-var">${escapeHtml(ch)}</span>`;
        continue;
      }
      this.pos++;
      out += escapeHtml(ch);
    }
    return out;
  }

  private skipWhitespace(): void {
    while (this.pos < this.input.length && /\s/.test(this.input[this.pos]!)) {
      this.pos++;
    }
  }

  /** 读取一个必填参数：优先 `{...}` 花括号组，其次单个命令，最后单个字符。 */
  private readArgument(depth: number): string {
    this.skipWhitespace();
    if (depth > MAX_PARSE_DEPTH) {
      return '';
    }
    const ch = this.input[this.pos];
    if (ch === undefined) return '';
    if (ch === '{') {
      this.pos++;
      return this.parseSequence(depth + 1, true);
    }
    if (ch === '\\') {
      return this.parseCommand(depth + 1, false);
    }
    this.pos++;
    if (/[a-zA-Z]/.test(ch)) {
      return `<span class="canvas-math-var">${escapeHtml(ch)}</span>`;
    }
    return escapeHtml(ch);
  }

  /** 读取原样文本参数（用于 `\text{...}` 等保留内部空格的命令）。 */
  private readRawGroup(): string {
    this.skipWhitespace();
    if (this.input[this.pos] !== '{') {
      const ch = this.input[this.pos];
      if (ch === undefined) return '';
      this.pos++;
      return ch;
    }
    this.pos++;
    let depth = 1;
    let raw = '';
    while (this.pos < this.input.length && depth > 0) {
      const ch = this.input[this.pos++]!;
      if (ch === '{') {
        depth++;
        raw += ch;
      } else if (ch === '}') {
        depth--;
        if (depth > 0) raw += ch;
      } else {
        raw += ch;
      }
    }
    return raw;
  }

  /** 读取可选方括号参数（如 `\sqrt[3]{x}`）。 */
  private readOptionalBracket(depth: number): string | null {
    this.skipWhitespace();
    if (this.input[this.pos] !== '[') return null;
    this.pos++;
    const start = this.pos;
    let bracketDepth = 1;
    while (this.pos < this.input.length && bracketDepth > 0) {
      const ch = this.input[this.pos++]!;
      if (ch === '[') bracketDepth++;
      else if (ch === ']') bracketDepth--;
    }
    const inner = this.input.slice(start, Math.max(start, this.pos - 1));
    return new LatexParser(inner).parse(depth + 1);
  }

  /** 读取紧跟在运算符或基础节点后的 `_` / `^` 上下标组合。 */
  private consumeScripts(depth: number): { sub: string | null; sup: string | null } {
    let sub: string | null = null;
    let sup: string | null = null;
    while (this.pos < this.input.length) {
      const saved = this.pos;
      this.skipWhitespace();
      const ch = this.input[this.pos];
      if (ch === '_' && sub === null) {
        this.pos++;
        sub = this.readArgument(depth + 1);
      } else if (ch === '^' && sup === null) {
        this.pos++;
        sup = this.readArgument(depth + 1);
      } else {
        this.pos = saved;
        break;
      }
    }
    return { sub, sup };
  }

  private parseStandaloneScript(depth: number): string {
    const ch = this.input[this.pos++]!;
    const arg = this.readArgument(depth);
    return ch === '_' ? `<sub>${arg}</sub>` : `<sup>${arg}</sup>`;
  }

  private parseCommand(depth: number, consumeAttachedScripts = true): string {
    // 跳过前导反斜杠
    this.pos++;
    if (this.pos >= this.input.length) return '\\';

    const next = this.input[this.pos]!;
    // 处理非字母转义命令（如 `\,`、`\\`、`\{`、`\|`）
    if (!/[a-zA-Z]/.test(next)) {
      this.pos++;
      switch (next) {
        case '\\':
          return '<br/>';
        case ',':
        case ';':
        case ':':
        case ' ':
          return '<span class="canvas-math-space"></span>';
        case '!':
          return '';
        case '{':
        case '}':
        case '%':
        case '$':
        case '&':
        case '_':
        case '#':
          return escapeHtml(next);
        case '|':
          return '‖';
        default:
          return escapeHtml(`\\${next}`);
      }
    }

    // 读取完整控制词（纯 ASCII 字母）
    const start = this.pos;
    while (this.pos < this.input.length && /[a-zA-Z]/.test(this.input[this.pos]!)) {
      this.pos++;
    }
    const name = this.input.slice(start, this.pos);

    if (IGNORED_MODIFIERS.has(name)) {
      return '';
    }
    if (name === 'quad') {
      return '<span class="canvas-math-quad"></span>';
    }
    if (name === 'qquad') {
      return '<span class="canvas-math-qquad"></span>';
    }
    if (name === 'frac' || name === 'dfrac' || name === 'tfrac') {
      const num = this.readArgument(depth + 1);
      const den = this.readArgument(depth + 1);
      return `<span class="canvas-frac"><span class="canvas-frac-num">${num}</span><span class="canvas-frac-den">${den}</span></span>`;
    }
    if (name === 'sqrt') {
      const index = this.readOptionalBracket(depth + 1);
      const body = this.readArgument(depth + 1);
      const indexHtml = index ? `<sup class="canvas-sqrt-index">${index}</sup>` : '';
      return `<span class="canvas-sqrt">${indexHtml}<span class="canvas-sqrt-sign">√</span><span class="canvas-sqrt-body">${body}</span></span>`;
    }
    if (name === 'vec') {
      const body = this.readArgument(depth + 1);
      return `<span class="canvas-vec">${body}</span>`;
    }
    if (name === 'hat') {
      const body = this.readArgument(depth + 1);
      return `<span class="canvas-accent canvas-accent-hat">${body}</span>`;
    }
    if (name === 'bar' || name === 'overline') {
      const body = this.readArgument(depth + 1);
      return `<span class="canvas-accent canvas-accent-bar">${body}</span>`;
    }
    if (name === 'tilde') {
      const body = this.readArgument(depth + 1);
      return `<span class="canvas-accent canvas-accent-tilde">${body}</span>`;
    }
    if (name === 'dot') {
      const body = this.readArgument(depth + 1);
      return `<span class="canvas-accent canvas-accent-dot">${body}</span>`;
    }
    if (name === 'ddot') {
      const body = this.readArgument(depth + 1);
      return `<span class="canvas-accent canvas-accent-ddot">${body}</span>`;
    }
    if (name === 'text' || name === 'textrm') {
      return `<span class="canvas-math-text">${escapeHtml(this.readRawGroup())}</span>`;
    }
    if (name === 'mathrm' || name === 'operatorname') {
      return `<span class="canvas-math-rm">${this.readArgument(depth + 1)}</span>`;
    }
    if (name === 'mathbf' || name === 'textbf' || name === 'boldsymbol' || name === 'bm') {
      return `<span class="canvas-math-bf">${this.readArgument(depth + 1)}</span>`;
    }
    if (name === 'mathit' || name === 'textit') {
      return `<span class="canvas-math-var">${this.readArgument(depth + 1)}</span>`;
    }
    if (name === 'mathcal' || name === 'mathbb') {
      return `<span class="canvas-math-rm">${this.readArgument(depth + 1)}</span>`;
    }
    if (name in BIG_OPERATORS) {
      const info = BIG_OPERATORS[name]!;
      const scripts = consumeAttachedScripts
        ? this.consumeScripts(depth + 1)
        : { sub: null, sup: null };
      if (info.stacked && (scripts.sub !== null || scripts.sup !== null)) {
        const supHtml =
          scripts.sup !== null ? `<span class="canvas-op-sup">${scripts.sup}</span>` : '';
        const subHtml =
          scripts.sub !== null ? `<span class="canvas-op-sub">${scripts.sub}</span>` : '';
        return `<span class="canvas-op canvas-op-stacked">${supHtml}<span class="canvas-op-sym">${info.text}</span>${subHtml}</span>`;
      }
      const subHtml = scripts.sub !== null ? `<sub>${scripts.sub}</sub>` : '';
      const supHtml = scripts.sup !== null ? `<sup>${scripts.sup}</sup>` : '';
      return `<span class="canvas-op"><span class="canvas-op-sym">${info.text}</span>${subHtml}${supHtml}</span>`;
    }
    if (OPERATOR_NAMES.has(name)) {
      const scripts = consumeAttachedScripts
        ? this.consumeScripts(depth + 1)
        : { sub: null, sup: null };
      const subHtml = scripts.sub !== null ? `<sub>${scripts.sub}</sub>` : '';
      const supHtml = scripts.sup !== null ? `<sup>${scripts.sup}</sup>` : '';
      return `<span class="canvas-math-rm">${escapeHtml(name)}</span>${subHtml}${supHtml}`;
    }
    if (name in GREEK_SYMBOLS) {
      return `<span class="canvas-math-greek">${GREEK_SYMBOLS[name]!}</span>`;
    }
    if (name in RELATION_AND_OP_SYMBOLS) {
      return `<span class="canvas-math-op">${RELATION_AND_OP_SYMBOLS[name]!}</span>`;
    }
    if (name in SIMPLE_SYMBOLS) {
      return SIMPLE_SYMBOLS[name]!;
    }

    // 未知命令按纯文本安全转义回显，不丢信息且杜绝 XSS
    return `<span class="canvas-math-raw">${escapeHtml(`\\${name}`)}</span>`;
  }
}

/** 将 LaTeX 字符串渲染为纯 HTML 片段（输出仅包含本模块硬编码的受控标签与已转义文本）。 */
export function renderLatexToHtml(latex: string): string {
  const trimmed = latex.trim();
  if (!trimmed) return '';
  return new LatexParser(trimmed).parse(0);
}

/**
 * 在 `DOMPurify.sanitize` 完成后，将惰性占位符一次性还原为安全渲染后的公式 HTML。
 * 采用单趟 Map 查表替换，避免不同公式之间发生嵌套匹配或 `$` 特殊替换语义问题。
 */
export function restoreEquations(
  sanitizedHtml: string,
  equations: readonly ExtractedEquation[],
): string {
  if (equations.length === 0) return sanitizedHtml;
  const map = new Map<string, ExtractedEquation>();
  for (const eq of equations) {
    map.set(eq.token, eq);
  }

  // 根据首个占位符反推前缀，确保正则严格匹配本轮生成的占位符
  const firstToken = equations[0]!.token;
  const prefix = firstToken.slice(0, firstToken.indexOf('0@@'));
  const pattern = new RegExp(`${escapeRegExp(prefix)}\\d+@@`, 'g');

  return sanitizedHtml.replace(pattern, (token) => {
    const eq = map.get(token);
    if (!eq) return token;
    const modeClass = eq.block ? 'canvas-math-block' : 'canvas-math-inline';
    const titleAttr = escapeHtml(eq.latex.replace(/\s+/g, ' ').trim());
    return `<span class="canvas-math ${modeClass}" title="${titleAttr}">${renderLatexToHtml(eq.latex)}</span>`;
  });
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
