/**
 * 会话导出 —— 把 pi 会话 jsonl 整理成可读 Markdown（或原始 jsonl 副本）。
 * 只读本地会话文件，写到 ~/.config/pi-desktop/exports/，不调用模型。
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { homedir } from "node:os";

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

/**
 * 导出会话到文件。
 * format: "md"（默认）| "jsonl"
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
  const { meta, markdown } = sessionToMarkdown(sessionPath);
  const base = `${stamp}-${safeName(meta?.cwd ? basename(meta.cwd) : basename(sessionPath, ".jsonl"))}`;
  const out = uniquePath(EXPORT_DIR, base, ".md");
  writeFileSync(out, markdown, "utf8");
  return { ok: true, format: "md", path: out, filename: basename(out), size: statSync(out).size };
}
