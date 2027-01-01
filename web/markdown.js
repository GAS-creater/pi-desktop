/**
 * 轻量 Markdown 渲染器 —— 聊天与文件预览共用。
 *
 * 顺序很重要：先抽出代码块/行内代码成占位符，再整体转义，
 * 最后渲染结构、还原占位符。这样代码里的 < > 不会被转义两次，
 * 也不用引第三方库（离线可用）。
 */

export const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// 常见命名实体（不依赖 DOM，离线可用）
const NAMED_ENTITIES = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0",
  sup1: "\u00b9", sup2: "\u00b2", sup3: "\u00b3",
  frac12: "\u00bd", frac14: "\u00bc", frac34: "\u00be",
  copy: "\u00a9", reg: "\u00ae", trade: "\u2122", hellip: "\u2026",
  mdash: "\u2014", ndash: "\u2013", lsquo: "\u2018", rsquo: "\u2019",
  ldquo: "\u201c", rdquo: "\u201d", times: "\u00d7", divide: "\u00f7",
  deg: "\u00b0", plusmn: "\u00b1", micro: "\u00b5", middot: "\u00b7",
  bull: "\u2022", laquo: "\u00ab", raquo: "\u00bb",
  larr: "\u2190", rarr: "\u2192", uarr: "\u2191", darr: "\u2193", harr: "\u2194",
  colon: ":", tab: "\t", newline: "\n", lpar: "(", rpar: ")",
  check: "\u2713", alpha: "\u03b1", beta: "\u03b2", gamma: "\u03b3",
  delta: "\u03b4", pi: "\u03c0", sigma: "\u03c3", omega: "\u03c9", mu: "\u03bc",
};

function decodeEntity(m, code) {
  if (code[0] === "#") {
    const cp = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
    if (Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff) {
      try { return String.fromCodePoint(cp); } catch { return m; }
    }
    return m;
  }
  const k = code.toLowerCase();
  return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, k) ? NAMED_ENTITIES[k] : m;
}

const decodeEntities = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, decodeEntity);

/**
 * URL 白名单（F-01）：trim + 去控制字符/实体变体后，只允许
 *   link  : http(s) / mailto / #锚点 / 站内相对路径
 *   image : http(s) / data:image / 站内相对路径
 * 其余一律返回 null，由调用方降级为纯文本。
 */
export function safeUrl(raw, kind = "link") {
  let s = String(raw ?? "").trim();
  if (!s) return null;
  // 去控制字符（含制表/换行/零宽）
  s = s.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\ufeff]/g, "");
  if (!s) return null;
  // 反复解码实体，避免 java&#115;cript: / javascript&colon; 之类绕过
  let probe = s;
  for (let i = 0; i < 4; i++) {
    const next = decodeEntities(probe);
    if (next === probe) break;
    probe = next;
  }
  probe = probe.replace(/[\u0000-\u0020\u007f-\u009f]/g, "").toLowerCase();
  if (!probe) return null;
  // 协议相对地址（//evil、\\evil）一律拒绝
  if (probe.startsWith("//") || probe.startsWith("\\\\")) return null;
  if (probe.startsWith("#")) return kind === "link" ? s : null;
  const m = /^([a-z][a-z0-9+.-]*):/.exec(probe);
  if (m) {
    const scheme = m[1];
    if (scheme === "http" || scheme === "https") return s;
    if (kind === "link" && scheme === "mailto") return s;
    if (kind === "image" && scheme === "data") {
      return /^data:image\/(png|jpe?g|gif|webp|bmp|svg\+xml);/i.test(probe) ? s : null;
    }
    return null;
  }
  // 相对路径（站内）
  return s;
}

// 允许的简单行内 HTML 标签（不保留属性，避免注入）
const SAFE_INLINE_TAG = /<\/?(sup|sub|br|kbd|mark|u|s|del|ins|small|strong|em|b|i)\s*\/?>/gi;

function inline(text, ctx) {
  // 1) 反斜杠转义（\~ \* \$ 等）先占位，避免参与后续格式匹配
  const escapes = [];
  let raw = String(text ?? "").replace(/\\([\\`*_{}\[\]()#+\-.!~^|=<>%$])/g, (_m, ch) => {
    escapes.push(ch);
    return `\u0000E${escapes.length - 1}\u0000`;
  });

  // 2) 自动链接 <https://...>
  const autolinks = [];
  raw = raw.replace(/<(https?:\/\/[^\s<>]+)>/gi, (_m, url) => {
    autolinks.push(url);
    return `\u0000L${autolinks.length - 1}\u0000`;
  });

  // 3) 抽出安全 HTML 标签，避免被转义；
  //    再解码实体（&lt;sup&gt; 这类会被解码成文本，随后仍会被 esc 转义，属正确行为）
  const tags = [];
  raw = raw.replace(SAFE_INLINE_TAG, (m, name) => {
    const close = m[1] === "/";
    const selfClose = /\/\s*>$/.test(m);
    const low = name.toLowerCase();
    const norm = low === "br"
      ? "<br>"
      : `<${close ? "/" : ""}${low}${selfClose ? " /" : ""}>`;
    tags.push(norm);
    return `\u0000H${tags.length - 1}\u0000`;
  });
  raw = decodeEntities(raw);
  let s = esc(raw);

  // 行内代码（占位前已被抽出，这里处理剩余的单反引号）
  s = s.replace(/`([^`\n]+)`/g, (_m, c) => `<code>${c}</code>`);

  // 图片 ![alt](src "title")
  s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+&quot;([^&]*)&quot;)?\)/g, (_m, alt, src, title) => {
    // 抓到的 src 已在转义后的字符串里：解码一次 → 白名单校验 → 只 esc 一次
    const clear = safeUrl(decodeEntities(src), "image");
    if (!clear) return alt || "";
    const resolved = ctx.resolveImage ? ctx.resolveImage(clear) : clear;
    const href = esc(resolved);
    const t = title ? ` title="${title}"` : "";
    return `<img src="${href}" alt="${alt}"${t} loading="lazy">`;
  });

  // 链接 [text](href "title")
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+&quot;([^&]*)&quot;)?\)/g, (_m, label, href, title) => {
    const clear = safeUrl(decodeEntities(href), "link");
    if (!clear) return label; // 不安全协议：降级为纯文本
    const ext = /^https?:\/\//i.test(clear);
    const resolved = ctx.resolveLink ? ctx.resolveLink(clear) : clear;
    if (!resolved) return label;
    const attrs = ext ? ' target="_blank" rel="noreferrer"' : "";
    const t = title ? ` title="${title}"` : "";
    return `<a href="${esc(resolved)}"${attrs}${t}>${label}</a>`;
  });

  // 裸 URL
  s = s.replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, '$1<a href="$2" target="_blank" rel="noreferrer">$2</a>');

  // 粗体 / 斜体 / 删除线
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/__([^_\n]+)__/g, "<strong>$1</strong>");
  s = s.replace(/(^|[\s(（])\*([^*\n]+)\*/g, "$1<em>$2</em>");
  s = s.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");

  // 上下标：^2^ → <sup>2</sup>，H~2~O → H<sub>2</sub>O
  s = s.replace(/\^([^\s^\n]+)\^/g, "<sup>$1</sup>");
  s = s.replace(/~([^\s~\n]+)~/g, "<sub>$1</sub>");

  // 还原安全 HTML 标签 / 转义字符 / 自动链接
  s = s.replace(/\u0000H(\d+)\u0000/g, (_m, i) => tags[+i]);
  s = s.replace(/\u0000E(\d+)\u0000/g, (_m, i) => esc(escapes[+i]));
  s = s.replace(/\u0000L(\d+)\u0000/g, (_m, i) => {
    const url = autolinks[+i];
    return `<a href="${esc(url)}" target="_blank" rel="noreferrer">${esc(url)}</a>`;
  });

  return s;
}

// ---- 轻量 LaTeX 公式渲染（上下标 / 分式 / 根号 / 常用符号 & 希腊字母） ----
const TEX_SYMBOLS = {
  times: '<span class="tex-op">×</span>',
  div: '<span class="tex-op">÷</span>',
  cdot: '<span class="tex-op">·</span>',
  pm: '<span class="tex-op">±</span>',
  mp: '<span class="tex-op">∓</span>',
  approx: '<span class="tex-op">≈</span>',
  sim: '<span class="tex-op">∼</span>',
  cong: '<span class="tex-op">≅</span>',
  equiv: '<span class="tex-op">≡</span>',
  le: '<span class="tex-op">≤</span>',
  leq: '<span class="tex-op">≤</span>',
  ge: '<span class="tex-op">≥</span>',
  geq: '<span class="tex-op">≥</span>',
  ne: '<span class="tex-op">≠</span>',
  neq: '<span class="tex-op">≠</span>',
  lt: '<span class="tex-op">&lt;</span>',
  gt: '<span class="tex-op">&gt;</span>',
  ll: '<span class="tex-op">≪</span>',
  gg: '<span class="tex-op">≫</span>',
  to: '<span class="tex-op">→</span>',
  rightarrow: '<span class="tex-op">→</span>',
  leftarrow: '<span class="tex-op">←</span>',
  Rightarrow: '<span class="tex-op">⇒</span>',
  leftrightarrow: '<span class="tex-op">↔</span>',
  in: '<span class="tex-op">∈</span>',
  notin: '<span class="tex-op">∉</span>',
  subset: '<span class="tex-op">⊂</span>',
  subseteq: '<span class="tex-op">⊆</span>',
  supset: '<span class="tex-op">⊃</span>',
  supseteq: '<span class="tex-op">⊇</span>',
  cup: '<span class="tex-op">∪</span>',
  cap: '<span class="tex-op">∩</span>',
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", varepsilon: "ε",
  zeta: "ζ", eta: "η", theta: "θ", lambda: "λ", mu: "μ", nu: "ν", xi: "ξ",
  pi: "π", rho: "ρ", sigma: "σ", tau: "τ", phi: "φ", varphi: "φ", chi: "χ",
  psi: "ψ", omega: "ω",
  Gamma: "Γ", Delta: "Δ", Theta: "Θ", Lambda: "Λ", Xi: "Ξ", Pi: "Π",
  Sigma: "Σ", Phi: "Φ", Psi: "Ψ", Omega: "Ω",
  sum: "∑", prod: "∏", int: "∫", iint: "∬", iiint: "∭", oint: "∮", infty: "∞", partial: "∂", nabla: "∇",
  therefore: "∴", because: "∵",
  emptyset: "∅", forall: "∀", exists: "∃", prime: "′",
  angle: "∠", perp: "⊥", parallel: "∥", ldots: "…", dots: "…", cdots: "⋯",
  quad: "\u2003", qquad: "\u2003\u2003", ";": "\u2005", ":": "\u2005",
  ",": "\u2009", "!": "", " ": " ", "%": "%", "{": "{", "}": "}", "_": "_",
  "&": "&", "#": "#", "$": "$",
};

function renderTex(src) {
  const s = String(src ?? "").replace(/\r/g, "").replace(/\n\s*/g, " ").trim();
  let i = 0;
  const n = s.length;
  const skipSpaces = () => { while (i < n && /\s/.test(s[i])) i++; };

  function readRawBrace() {
    skipSpaces();
    if (s[i] !== "{") { const ch = s[i] ?? ""; i++; return ch; }
    let depth = 0;
    const start = i + 1;
    while (i < n) {
      const ch = s[i];
      if (ch === "\\") { i += 2; continue; }
      if (ch === "{") { depth++; i++; continue; }
      if (ch === "}") {
        depth--; i++;
        if (depth === 0) return s.slice(start, i - 1);
        continue;
      }
      i++;
    }
    return s.slice(start);
  }

  function parseCommand() {
    if (i >= n) return "";
    let cmd = "";
    if (/[A-Za-z]/.test(s[i])) {
      const start = i;
      while (i < n && /[A-Za-z]/.test(s[i])) i++;
      cmd = s.slice(start, i);
    } else {
      cmd = s[i];
      i++;
    }
    if (cmd === "\\") return "<br>";
    if (cmd === "frac" || cmd === "dfrac" || cmd === "tfrac") {
      const a = readArgHtml();
      const b = readArgHtml();
      return `<span class="tex-frac"><span class="tex-frac-num">${a}</span><span class="tex-frac-den">${b}</span></span>`;
    }
    if (cmd === "sqrt") {
      skipSpaces();
      let idx = "";
      if (s[i] === "[") {
        const end = s.indexOf("]", i);
        if (end > i) { idx = renderTex(s.slice(i + 1, end)); i = end + 1; }
      }
      const body = readArgHtml();
      return `<span class="tex-sqrt">${idx ? `<sup class="tex-sqrt-idx">${idx}</sup>` : "√"}<span class="tex-sqrt-body">${body}</span></span>`;
    }
    if (["text", "mathrm", "mathbf", "mathit", "operatorname", "mbox", "textrm"].includes(cmd)) {
      const rawText = readRawBrace();
      if (cmd === "mathbf") return `<strong>${esc(rawText)}</strong>`;
      if (cmd === "mathit") return `<em>${esc(rawText)}</em>`;
      return esc(rawText);
    }
    if (cmd === "overline") return `<span class="tex-overline">${readArgHtml()}</span>`;
    if (cmd === "underline") return `<span class="tex-underline">${readArgHtml()}</span>`;
    const ACCENTS = {
      vec: "rightarrow", overrightarrow: "rightarrow", overleftarrow: "leftarrow",
      hat: "hat", widehat: "hat", bar: "bar", tilde: "tilde", widetilde: "tilde",
      dot: "dot", ddot: "ddot", check: "check", breve: "breve", acute: "acute", grave: "grave",
    };
    if (Object.prototype.hasOwnProperty.call(ACCENTS, cmd)) {
      return `<span class="tex-accent tex-${ACCENTS[cmd]}">${readArgHtml()}</span>`;
    }
    if (["left", "right", "big", "Big", "bigg", "Bigg"].includes(cmd)) {
      skipSpaces();
      if (i >= n) return "";
      if (s[i] === ".") { i++; return ""; }
      if (s[i] === "\\") { i++; return parseCommand(); }
      const ch = s[i];
      i++;
      return esc(ch);
    }
    if (Object.prototype.hasOwnProperty.call(TEX_SYMBOLS, cmd)) return TEX_SYMBOLS[cmd];
    return `<span class="tex-cmd">${esc(cmd)}</span>`;
  }

  function readArgHtml() {
    skipSpaces();
    if (i >= n) return "";
    if (s[i] === "{") { i++; return parseExpr("}"); }
    if (s[i] === "\\") { i++; return parseCommand(); }
    if (/[A-Za-z0-9]/.test(s[i])) {
      const start = i;
      while (i < n && /[A-Za-z0-9]/.test(s[i])) i++;
      return esc(s.slice(start, i));
    }
    const ch = s[i];
    i++;
    return esc(ch);
  }

  function parseExpr(stop) {
    const items = [];
    const push = (base) => { items.push({ base }); return items[items.length - 1]; };
    const addScript = (kind, html) => {
      const target = items[items.length - 1] || push("");
      target[kind] = (target[kind] || "") + html;
    };
    while (i < n) {
      const ch = s[i];
      if (stop && ch === stop) { i++; break; }
      if (ch === "}") { i++; break; }
      if (/\s/.test(ch)) { i++; continue; }
      if (ch === "^") { i++; addScript("sup", readArgHtml()); continue; }
      if (ch === "_") { i++; addScript("sub", readArgHtml()); continue; }
      if (ch === "{") { i++; push(parseExpr("}")); continue; }
      if (ch === "\\") { i++; const html = parseCommand(); if (html !== "") push(html); continue; }
      if (ch === "&") { i++; continue; }
      if (ch === "~") { i++; push("\u00a0"); continue; }
      if (ch === "'") { i++; push("′"); continue; }
      if ("=+-*/<>".includes(ch)) { i++; push(`<span class="tex-op">${esc(ch)}</span>`); continue; }
      if (/[A-Za-z0-9.]/.test(ch)) {
        const start = i;
        while (i < n && /[A-Za-z0-9.]/.test(s[i])) i++;
        push(esc(s.slice(start, i)));
        continue;
      }
      i++;
      push(esc(ch));
    }
    return items.map((it) => {
      let h = it.base;
      if (it.sub) h += `<sub>${it.sub}</sub>`;
      if (it.sup) h += `<sup>${it.sup}</sup>`;
      return h;
    }).join("");
  }

  return parseExpr(null);
}

const isTableSep = (line) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(line);

function splitRow(line) {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) s = s.slice(0, -1);
  return s.split("|").map((c) => c.trim());
}

function alignOf(sepCell) {
  const l = sepCell.startsWith(":");
  const r = sepCell.endsWith(":");
  if (l && r) return "center";
  if (r) return "right";
  if (l) return "left";
  return "";
}

function renderTable(headerLine, sepLine, bodyLines, ctx) {
  const head = splitRow(headerLine);
  const aligns = splitRow(sepLine).map(alignOf);
  let html = '<div class="table-wrap"><table><thead><tr>';
  head.forEach((c, i) => {
    const a = aligns[i] ? ` class="align-${aligns[i]}"` : "";
    html += `<th${a}>${inline(c, ctx)}</th>`;
  });
  html += "</tr></thead><tbody>";
  for (const row of bodyLines) {
    const cells = splitRow(row);
    html += "<tr>";
    for (let i = 0; i < head.length; i++) {
      const a = aligns[i] ? ` class="align-${aligns[i]}"` : "";
      html += `<td${a}>${inline(cells[i] ?? "", ctx)}</td>`;
    }
    html += "</tr>";
  }
  html += "</tbody></table></div>";
  return html;
}

export function md(src, opts = {}) {
  if (!src) return "";
  const ctx = {
    resolveImage: typeof opts.resolveImage === "function" ? opts.resolveImage : null,
    resolveLink: typeof opts.resolveLink === "function" ? opts.resolveLink : null,
  };

  const blocks = [];
  let s = String(src).replace(/```([\w+-]*)\n([\s\S]*?)```/g, (_m, lang, body) => {
    blocks.push(`<pre><code data-lang="${esc(lang || "")}">${esc(body.replace(/\n$/, ""))}</code></pre>`);
    return `\u0000B${blocks.length - 1}\u0000`;
  });

  const inlineCodes = [];
  s = s.replace(/`([^`\n]+)`/g, (_m, c) => {
    inlineCodes.push(`<code>${esc(c)}</code>`);
    return `\u0000I${inlineCodes.length - 1}\u0000`;
  });

  // LaTeX 公式：$$...$$（块级）与 $...$（行内）
  const mathParts = [];
  const addMath = (body, block) => {
    const html = block
      ? `<div class="math-block">${renderTex(body)}</div>`
      : `<span class="math-inline">${renderTex(body)}</span>`;
    mathParts.push(html);
    return `\u0000M${mathParts.length - 1}\u0000`;
  };
  s = s.replace(/(?<!\\)\$\$([\s\S]+?)(?<!\\)\$\$/g, (_m, body) => `\n${addMath(body, true)}\n`);
  s = s.replace(/(?<!\\)\$(?!\$)([^\s$\n](?:[^$\n]*?[^\s$\n])?)(?<!\\)\$/g, (_m, body) => addMath(body, false));

  // 脚注定义 [^1]: 文本（先收集并从正文移除），引用 [^1] 渲染成数字角标
  const fnDefs = new Map();
  const srcLines = s.split("\n");
  const keptLines = [];
  for (const line of srcLines) {
    const def = line.match(/^\s*\[\^([^\]\s]+)\]:\s*(.*)$/);
    if (def) {
      const id = def[1];
      if (!fnDefs.has(id)) fnDefs.set(id, def[2]);
    } else {
      keptLines.push(line);
    }
  }
  s = keptLines.join("\n");

  const fnOrder = [];
  const fnIndex = new Map();
  const fnRefHtml = (id) => {
    if (!fnIndex.has(id)) {
      fnIndex.set(id, fnOrder.length + 1);
      fnOrder.push({ id, n: fnOrder.length + 1, text: fnDefs.get(id) ?? "" });
    }
    const n = fnIndex.get(id);
    return `\u0000F${n - 1}\u0000`;
  };
  if (fnDefs.size) {
    s = s.replace(/\[\^([^\]\s]+)\]/g, (m, id) => (fnDefs.has(id) ? fnRefHtml(id) : m));
    for (const [id, text] of fnDefs) {
      fnDefs.set(id, text.replace(/\[\^([^\]\s]+)\]/g, (m, rid) => (fnDefs.has(rid) ? fnRefHtml(rid) : m)));
    }
  }

  const lines = s.split("\n");
  const out = [];
  let para = [];
  let listType = null;
  let listDepth = 0;

  const flushPara = () => {
    if (!para.length) return;
    out.push(`<p>${inline(para.join("\n"), ctx).replace(/\n/g, "<br>")}</p>`);
    para = [];
  };
  const closeList = () => {
    while (listDepth > 0) { out.push(`</${listType}>`); listDepth--; }
    listType = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.replace(/\s+$/, "");

    // 代码块 / 块级公式占位
    if (/^\u0000B\d+\u0000$/.test(line.trim())) {
      flushPara(); closeList();
      out.push(blocks[+line.trim().replace(/\u0000B(\d+)\u0000/, "$1")]);
      continue;
    }
    if (/^\u0000M\d+\u0000$/.test(line.trim())) {
      flushPara(); closeList();
      out.push(mathParts[+line.trim().replace(/\u0000M(\d+)\u0000/, "$1")]);
      continue;
    }

    // 表格：当前行有 |，下一行是分隔行
    if (line.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const header = line;
      const sep = lines[i + 1];
      const body = [];
      let j = i + 2;
      while (j < lines.length && lines[j].includes("|") && lines[j].trim() !== "") {
        body.push(lines[j]);
        j++;
      }
      flushPara(); closeList();
      out.push(renderTable(header, sep, body, ctx));
      i = j - 1;
      continue;
    }

    if (!line.trim()) { flushPara(); closeList(); continue; }

    // 水平线
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) { flushPara(); closeList(); out.push("<hr>"); continue; }

    // 标题（带锚点 id，供 #xx 跳转）
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      flushPara(); closeList();
      const lv = Math.min(h[1].length, 6);
      const slug = String(h[2]).replace(/[#*`~\[\]()]/g, "").trim().toLowerCase().replace(/\s+/g, "-");
      const idAttr = slug ? ` id="${esc(slug)}"` : "";
      out.push(`<h${lv}${idAttr}>${inline(h[2], ctx)}</h${lv}>`);
      continue;
    }

    // 引用（连续多行合并）
    const q = line.match(/^>\s?(.*)$/);
    if (q) {
      flushPara(); closeList();
      const qLines = [q[1]];
      let j = i + 1;
      while (j < lines.length) {
        const m = lines[j].match(/^>\s?(.*)$/);
        if (!m) break;
        qLines.push(m[1]);
        j++;
      }
      out.push(`<blockquote>${inline(qLines.join("\n"), ctx).replace(/\n/g, "<br>")}</blockquote>`);
      i = j - 1;
      continue;
    }

    // 任务列表 - [ ] / - [x]（先于普通列表判断）
    const task = line.match(/^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/);
    if (task) {
      flushPara();
      const want = "ul";
      const depth = task[1].length >= 2 ? 2 : 1;
      if (listType !== want) {
        closeList();
        out.push(`<${want} class="task-list">`);
        listType = want;
        listDepth = 1;
      } else if (depth > listDepth) {
        out.push(`<${want}>`);
        listDepth = depth;
      } else {
        while (listDepth > depth) { out.push(`</${listType}>`); listDepth--; }
      }
      const on = task[2].toLowerCase() === "x" ? " checked" : "";
      out.push(`<li class="task-item"><input type="checkbox" disabled${on}><span>${inline(task[3], ctx)}</span></li>`);
      continue;
    }

    // 列表（支持一层嵌套）
    const ul = line.match(/^(\s*)[-*+]\s+(.*)$/);
    const ol = line.match(/^(\s*)\d+[.)]\s+(.*)$/);
    if (ul || ol) {
      flushPara();
      const m = ul || ol;
      const want = ul ? "ul" : "ol";
      const indent = m[1].length;
      const depth = indent >= 2 ? 2 : 1;

      if (listType !== want) {
        closeList();
        out.push(`<${want}>`);
        listType = want;
        listDepth = 1;
      } else if (depth > listDepth) {
        out.push(`<${want}>`);
        listDepth = depth;
      } else {
        while (listDepth > depth) { out.push(`</${listType}>`); listDepth--; }
      }
      out.push(`<li>${inline(m[2], ctx)}</li>`);
      continue;
    }

    closeList();
    para.push(line);
  }

  flushPara();
  closeList();

  let fnHtml = "";
  if (fnOrder.length) {
    fnHtml = '<section class="footnotes"><ol>' + fnOrder.map(({ n, text }) =>
      `<li id="fn-${n}">${inline(text, ctx)} <a class="fn-back" href="#fnref-${n}" title="返回正文">\u21a9</a></li>`
    ).join("") + "</ol></section>";
  }

  const fnRefs = fnOrder.map(({ n }) =>
    `<sup class="fn-ref" id="fnref-${n}"><a href="#fn-${n}">${n}</a></sup>`
  );

  return (out.join("\n") + fnHtml)
    .replace(/\u0000M(\d+)\u0000/g, (_m, i) => mathParts[+i] ?? "")
    .replace(/\u0000F(\d+)\u0000/g, (_m, i) => fnRefs[+i] ?? "")
    .replace(/\u0000I(\d+)\u0000/g, (_m, i) => inlineCodes[+i])
    .replace(/\u0000B(\d+)\u0000/g, (_m, i) => blocks[+i]);
}
