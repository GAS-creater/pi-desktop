/**
 * 会话索引 —— 扫 ~/.pi/agent/sessions 下的 jsonl，抽取标题/项目/时间。
 *
 * 文件首行是 session 头：
 *   {"type":"session","version":3,"id":"...","timestamp":"...","cwd":"/home/gas/pi-project"}
 * 之后是 message / model_change / thinking_level_change 等条目。
 */
import { readFileSync, readdirSync, statSync, openSync, readSync, closeSync } from "node:fs";
import { getTitle } from "./titles.js";
import { getMeta } from "./sessionmeta.js";
import { join, basename, dirname } from "node:path";
import { homedir } from "node:os";

const SESSIONS_DIR = process.env.PI_SESSIONS_DIR || join(homedir(), ".pi", "agent", "sessions");
const HEAD_BYTES = 192 * 1024; // 只读每个文件头部，够取标题了

function readHead(path) {
  const buf = Buffer.alloc(HEAD_BYTES);
  let fd;
  try {
    fd = openSync(path, "r");
    const n = readSync(fd, buf, 0, HEAD_BYTES, 0);
    return buf.subarray(0, n).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch {}
  }
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b && b.type === "text")
    .map((b) => b.text || "")
    .join(" ");
}

function parseSession(path) {
  const head = readHead(path);
  if (!head) return null;
  const lines = head.split("\n");
  let meta = null;
  let title = "";
  let userCount = 0;
  let assistantCount = 0;

  for (const line of lines) {
    if (!line.trim()) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { break; } // 尾部半行，停
    if (rec.type === "session") { meta = rec; continue; }
    if (rec.type === "message" && rec.message) {
      const role = rec.message.role;
      if (role === "user") {
        userCount++;
        if (!title) title = textOf(rec.message.content);
      } else if (role === "assistant") {
        assistantCount++;
      }
    }
  }
  if (!meta) return null;

  let mtime = 0;
  let size = 0;
  try {
    const st = statSync(path);
    mtime = st.mtimeMs;
    size = st.size;
  } catch {}

  const custom = getTitle(meta.id);
  const smeta = getMeta(meta.id);
  const clean = title.replace(/\s+/g, " ").trim();
  return {
    customTitle: custom || "",
    pinned: !!smeta.pinned,
    archived: !!smeta.archived,
    pinnedAt: smeta.pinnedAt || null,
    archivedAt: smeta.archivedAt || null,
    path,
    id: meta.id,
    cwd: meta.cwd || "",
    project: meta.cwd ? basename(meta.cwd) || meta.cwd : basename(dirname(path)),
    dir: dirname(path),
    title: custom || (clean ? (clean.length > 64 ? clean.slice(0, 64) + "…" : clean) : "（空会话）"),
    userCount,
    assistantCount,
    createdAt: meta.timestamp || null,
    updatedAt: mtime,
    size,
  };
}

let cache = { at: 0, data: [] };

export function listSessions({ force = false } = {}) {
  const now = Date.now();
  if (!force && now - cache.at < 8000) return cache.data;

  const out = [];
  let dirs = [];
  try { dirs = readdirSync(SESSIONS_DIR, { withFileTypes: true }); } catch { return []; }

  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const full = join(SESSIONS_DIR, d.name);
    let files = [];
    try { files = readdirSync(full).filter((f) => f.endsWith(".jsonl")); } catch { continue; }
    for (const f of files) {
      const s = parseSession(join(full, f));
      if (s) out.push(s);
    }
  }
  // 置顶优先，其余按最近更新
  out.sort((a, b) => (b.pinned - a.pinned) || (b.updatedAt - a.updatedAt));
  cache = { at: now, data: out };
  return out;
}

/** 按项目分组，给前端左栏用 */
export function groupSessions(sessions) {
  const groups = new Map();
  for (const s of sessions) {
    const key = s.cwd || "(未知项目)";
    if (!groups.has(key)) groups.set(key, { cwd: key, project: s.project, sessions: [] });
    groups.get(key).sessions.push(s);
  }
  for (const g of groups.values()) {
    g.sessions.sort((a, b) => (b.pinned - a.pinned) || (b.updatedAt - a.updatedAt));
  }
  return [...groups.values()].sort((a, b) => {
    const ap = a.sessions.some((s) => s.pinned) ? 1 : 0;
    const bp = b.sessions.some((s) => s.pinned) ? 1 : 0;
    const am = Math.max(...a.sessions.map((s) => s.updatedAt));
    const bm = Math.max(...b.sessions.map((s) => s.updatedAt));
    return (bp - ap) || (bm - am);
  });
}

export function readSessionMessages(path, limit = 400) {
  const head = readHead(path);
  const msgs = [];
  for (const line of head.split("\n")) {
    if (!line.trim()) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { break; }
    if (rec.type === "message" && rec.message) msgs.push(rec.message);
  }
  return msgs.slice(-limit);
}
