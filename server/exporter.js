/**
 * 会话导出 —— 把 pi 会话 jsonl 整理成可读 Markdown（或原始 jsonl 副本）。
 * 只读本地会话文件，写到 ~/.config/pi-desktop/exports/，不调用模型。
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { homedir } from "node:os";
import { md, esc } from "../web/markdown.js";

const CONFIG_DIR = process.env.PI_DESK_CONFIG_DIR || join(homedir(), ".config", "pi-desktop");
const EXPORT_DIR = process.env.PI_EXPORTS_DIR || join(CONFIG_DIR, "exports");

const textOf = (content) => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b && b.type === "text")
    .map((b) => b.text || "")
    .join("\n");
};

function blocksOf(content) {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (!Array.isArray(content)) return [];
  return content;
}

function renderMessage(msg) {
  const role = msg?.role;
  const blocks = blocksOf(msg?.content);
  if (role === "user") {
    const text = textOf(blocks).trim();
    const imgs = blocks.filter((b) => b?.type === "image").length;
    if (!text && !imgs) return "";
    return `## 你\n\n${text || ""}${imgs ? `\n\n_[附 ${imgs} 张图片]_` : ""}\n`;
  }
  if (role === "assistant") {
    const parts = [];
    for (const b of blocks) {
      if (!b || typeof b !== "object") continue;
      if (b.type === "text" && b.text?.trim()) parts.push(b.text.trim());
      else if (b.type === "thinking" && b.thinking?.trim()) {
        const t = b.thinking.trim();
        parts.push(`<details><summary>思考过程</summary>\n\n${t.length > 2500 ? t.slice(0, 2500) + "…" : t}\n\n</details>`);
      } else if (b.type === "toolCall") {
        const name = b.name || "tool";
        let args = "";
        try { args = JSON.stringify(b.arguments ?? {}, null, 2); } catch { args = String(b.arguments ?? ""); }
        if (args.length > 1500) args = args.slice(0, 1500) + "…";
        parts.push(`> **工具调用**：\`${name}\`\n>\n> \`\`\`json\n${args.split("\n").join("\n")}\n\`\`\``);
      }
    }
    if (!parts.length) return "";
    return `## pi\n\n${parts.join("\n\n")}\n`;
  }
  if (role === "toolResult") {
    const name = msg.toolName || "工具";
    const text = textOf(blocks).trim();
    if (!text) return "";
    const cut = text.length > 2000 ? text.slice(0, 2000) + "\n…（输出已截断）" : text;
    return `<details><summary>工具结果：${name}${msg.isError ? "（失败）" : ""}</summary>\n\n\`\`\`\n${cut}\n\`\`\`\n\n</details>\n`;
  }
  return "";
}

export function exportDir() {
  return EXPORT_DIR;
}

/** 读会话 jsonl → { meta, markdown } */
export function sessionToMarkdown(sessionPath) {
  const raw = readFileSync(sessionPath, "utf8");
  const lines = raw.split("\n");
  let meta = null;
  const chunks = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (rec.type === "session") { meta = rec; continue; }
    if (rec.type === "message" && rec.message) {
      const md = renderMessage(rec.message);
      if (md) chunks.push(md);
    } else if (rec.type === "compaction" && rec.summary) {
      chunks.push(`> _上下文已压缩：${String(rec.summary).slice(0, 500)}_\n`);
    }
  }
  const title = meta?.cwd ? `会话导出 · ${basename(meta.cwd)}` : "会话导出";
  const header = [
    `# ${title}`,
    "",
    `- 会话 ID：${meta?.id || "未知"}`,
    `- 创建时间：${meta?.timestamp || "未知"}`,
    `- 工作目录：${meta?.cwd || "未知"}`,
    `- 导出时间：${new Date().toISOString()}`,
    "",
    "---",
    "",
  ].join("\n");
  return { meta, markdown: header + chunks.join("\n") };
}

function safeName(s) {
  return String(s || "").replace(/[^\w\u4e00-\u9fa5.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "session";
}

function uniquePath(dir, base, ext) {
  let p = join(dir, `${base}${ext}`);
  let i = 2;
  while (existsSync(p)) { p = join(dir, `${base}-${i++}${ext}`); }
  return p;
}

/** 读会话 jsonl → 自包含 HTML 文档（样式内嵌，无外链） */
export function sessionToHtml(sessionPath) {
  const raw = readFileSync(sessionPath, "utf8");
  const lines = raw.split("\n");
  let meta = null;
  const parts = [];
  const htmlText = (s) => md(String(s || ""));
  for (const line of lines) {
    if (!line.trim()) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (rec.type === "session") { meta = rec; continue; }
    if (rec.type === "compaction" && rec.summary) {
      parts.push(`<div class="compaction">上下文已压缩：${esc(String(rec.summary).slice(0, 800))}</div>`);
      continue;
    }
    if (rec.type !== "message" || !rec.message) continue;
    const msg = rec.message;
    const role = msg.role;
    const blocks = blocksOf(msg.content);
    if (role === "user") {
      const text = textOf(blocks).trim();
      const imgs = blocks.filter((b) => b?.type === "image").length;
      if (!text && !imgs) continue;
      parts.push(`<section class="msg user"><div class="role">你</div><div class="body">${htmlText(text)}${imgs ? `<div class="note">[附 ${imgs} 张图片]</div>` : ""}</div></section>`);
    } else if (role === "assistant") {
      const segs = [];
      for (const b of blocks) {
        if (!b || typeof b !== "object") continue;
        if (b.type === "text" && b.text?.trim()) segs.push(`<div class="body">${htmlText(b.text.trim())}</div>`);
        else if (b.type === "thinking" && b.thinking?.trim()) {
          const t = b.thinking.trim();
          segs.push(`<details class="thinking"><summary>思考过程</summary><pre>${esc(t.length > 4000 ? t.slice(0, 4000) + "…" : t)}</pre></details>`);
        } else if (b.type === "toolCall") {
          const name = b.name || "tool";
          let args = "";
          try { args = JSON.stringify(b.arguments ?? {}, null, 2); } catch { args = String(b.arguments ?? ""); }
          if (args.length > 1600) args = args.slice(0, 1600) + "…";
          segs.push(`<details class="tool"><summary>工具调用：${esc(name)}</summary><pre>${esc(args)}</pre></details>`);
        }
      }
      if (segs.length) parts.push(`<section class="msg assistant"><div class="role">pi</div><div class="content">${segs.join("\n")}</div></section>`);
    } else if (role === "toolResult") {
      const name = msg.toolName || "工具";
      const text = textOf(blocks).trim();
      if (!text) continue;
      const cut = text.length > 3000 ? text.slice(0, 3000) + "\n…（输出已截断）" : text;
      parts.push(`<details class="tool"><summary>工具结果：${esc(name)}${msg.isError ? "（失败）" : ""}</summary><pre>${esc(cut)}</pre></details>`);
    }
  }
  const title = meta?.cwd ? `会话导出 · ${basename(meta.cwd)}` : "会话导出";
  const metaHtml = [
    `会话 ID：${esc(meta?.id || "未知")}`,
    `创建时间：${esc(meta?.timestamp || "未知")}`,
    `工作目录：${esc(meta?.cwd || "未知")}`,
    `导出时间：${esc(new Date().toISOString())}`,
  ].join(" · ");
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>
:root { color-scheme: light dark; --bg:#f6f2e9; --panel:#fffdf8; --border:#e1d8c8; --text:#2b2620; --dim:#6a6154; --faint:#978d7e; --code:#f0eadc; --accent:#8b7f6b; }
@media (prefers-color-scheme: dark) { :root { --bg:#1a1a1c; --panel:#202022; --border:#34343a; --text:#e6e6e8; --dim:#a4a4ac; --faint:#75757e; --code:#27272a; --accent:#9b9ba5; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text); font: 14px/1.7 "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif; }
.wrap { max-width: 860px; margin: 0 auto; padding: 36px 20px 60px; }
h1 { font-size: 19px; margin: 0 0 6px; }
.meta { color: var(--faint); font-size: 11.5px; margin-bottom: 22px; word-break: break-all; }
.msg { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 14px 16px; margin: 0 0 12px; }
.msg.user { border-color: var(--accent); }
.role { font-size: 10.5px; letter-spacing: .08em; color: var(--faint); margin-bottom: 6px; text-transform: uppercase; }
.body p { margin: 0 0 10px; } .body p:last-child { margin-bottom: 0; }
.body h1,.body h2,.body h3,.body h4 { margin: 16px 0 8px; line-height: 1.35; }
.body pre, details pre { background: var(--code); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; overflow-x: auto; font: 12px/1.6 ui-monospace, Consolas, monospace; white-space: pre-wrap; word-break: break-word; }
.body code { background: var(--code); border: 1px solid var(--border); border-radius: 4px; padding: 1px 4px; font-family: ui-monospace, Consolas, monospace; font-size: .9em; }
.body pre code { border: 0; background: none; padding: 0; }
.body table { width: 100%; border-collapse: collapse; margin: 10px 0; font-size: 13px; }
.body th, .body td { border: 1px solid var(--border); padding: 6px 9px; text-align: left; }
.body blockquote { margin: 8px 0; padding: 2px 12px; border-left: 2px solid var(--border); color: var(--dim); }
.body ul, .body ol { padding-left: 22px; margin: 6px 0 10px; }
details { margin: 8px 0; border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px; background: var(--bg); }
details summary { cursor: pointer; color: var(--dim); font-size: 12px; }
details pre { margin: 8px 0 0; }
.compaction { border-left: 2px solid var(--border); padding: 4px 10px; color: var(--faint); font-size: 12px; margin: 0 0 12px; }
.note { color: var(--faint); font-size: 11.5px; margin-top: 6px; }
@media print { body { background: #fff; } .msg { break-inside: avoid; } }
</style>
</head>
<body><div class="wrap">
<h1>${esc(title)}</h1>
<div class="meta">${metaHtml}</div>
${parts.join("\n")}
</div></body></html>
`;
  return { meta, html };
}

/**
 * 导出会话到文件。
 * format: "md"（默认）| "jsonl" | "html"
 */
export function exportSession(sessionPath, { format = "md" } = {}) {
  if (!sessionPath || !existsSync(sessionPath)) throw new Error("会话文件不存在");
  const st = statSync(sessionPath);
  if (!st.isFile()) throw new Error("不是会话文件");
  mkdirSync(EXPORT_DIR, { recursive: true });
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
  if (format === "jsonl") {
    const raw = readFileSync(sessionPath);
    const base = `${stamp}-${safeName(basename(sessionPath, ".jsonl"))}`;
    const out = uniquePath(EXPORT_DIR, base, ".jsonl");
    writeFileSync(out, raw);
    return { ok: true, format: "jsonl", path: out, filename: basename(out), size: statSync(out).size };
  }
  if (format === "html") {
    const { meta, html } = sessionToHtml(sessionPath);
    const base = `${stamp}-${safeName(meta?.cwd ? basename(meta.cwd) : basename(sessionPath, ".jsonl"))}`;
    const out = uniquePath(EXPORT_DIR, base, ".html");
    writeFileSync(out, html, "utf8");
    return { ok: true, format: "html", path: out, filename: basename(out), size: statSync(out).size };
  }
  const { meta, markdown } = sessionToMarkdown(sessionPath);
  const base = `${stamp}-${safeName(meta?.cwd ? basename(meta.cwd) : basename(sessionPath, ".jsonl"))}`;
  const out = uniquePath(EXPORT_DIR, base, ".md");
  writeFileSync(out, markdown, "utf8");
  return { ok: true, format: "md", path: out, filename: basename(out), size: statSync(out).size };
}
