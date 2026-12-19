/**
 * 轻量 Markdown 渲染器 —— 聊天与文件预览共用。
 *
 * 顺序很重要：先抽出代码块/行内代码成占位符，再整体转义，
 * 最后渲染结构、还原占位符。这样代码里的 < > 不会被转义两次，
 * 也不用引第三方库（离线可用）。
 */

export const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function inline(text, ctx) {
  let s = esc(text);

  // 行内代码（占位前已被抽出，这里处理剩余的单反引号）
  s = s.replace(/`([^`\n]+)`/g, (_m, c) => `<code>${c}</code>`);

  // 图片 ![alt](src "title")
  s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+&quot;([^&]*)&quot;)?\)/g, (_m, alt, src, title) => {
    const resolved = ctx.resolveImage ? ctx.resolveImage(src) : src;
    const href = esc(resolved);
    const t = title ? ` title="${title}"` : "";
    return `<img src="${href}" alt="${alt}"${t} loading="lazy">`;
  });

  // 链接 [text](href "title")
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+&quot;([^&]*)&quot;)?\)/g, (_m, label, href, title) => {
    const ext = /^https?:\/\//i.test(href);
    const resolved = ctx.resolveLink ? ctx.resolveLink(href) : href;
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

  return s;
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

    // 代码块占位
    if (/^\u0000B\d+\u0000$/.test(line.trim())) {
      flushPara(); closeList();
      out.push(blocks[+line.trim().replace(/\u0000B(\d+)\u0000/, "$1")]);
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

  return out
    .join("\n")
    .replace(/\u0000I(\d+)\u0000/g, (_m, i) => inlineCodes[+i])
    .replace(/\u0000B(\d+)\u0000/g, (_m, i) => blocks[+i]);
}
