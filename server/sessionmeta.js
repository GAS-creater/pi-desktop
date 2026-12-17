/**
 * 会话元信息（置顶 / 归档）—— 只存本地，不改 pi 的会话文件。
 *
 * 文件：~/.config/pi-desktop/sessionmeta.json（可用 PI_SESSION_META_FILE 覆盖）
 * 结构：{ version: 1, sessions: { "<sessionId>": { pinned, archived, pinnedAt, archivedAt, updatedAt } } }
 * 标题仍由 titles.js 管（titles.json），这里只负责列表组织。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

const CONFIG_DIR = process.env.PI_DESK_CONFIG_DIR || join(homedir(), ".config", "pi-desktop");
const FILE = process.env.PI_SESSION_META_FILE || join(CONFIG_DIR, "sessionmeta.json");

const empty = () => ({ version: 1, sessions: {} });
let cache = null;

function load() {
  if (cache) return cache;
  try {
    if (!existsSync(FILE)) { cache = empty(); return cache; }
    const raw = JSON.parse(readFileSync(FILE, "utf8"));
    const sessions = raw && typeof raw.sessions === "object" && raw.sessions ? raw.sessions : {};
    cache = { version: 1, sessions };
  } catch {
    cache = empty();
  }
  return cache;
}

function persist() {
  try {
    mkdirSync(dirname(FILE), { recursive: true });
    const tmp = `${FILE}.tmp`;
    writeFileSync(tmp, JSON.stringify(load(), null, 2) + "\n", "utf8");
    renameSync(tmp, FILE);
  } catch {}
}

export function metaFile() {
  return FILE;
}

export function getMeta(sessionId) {
  const m = load().sessions[String(sessionId || "")];
  if (!m || typeof m !== "object") return { pinned: false, archived: false, pinnedAt: null, archivedAt: null };
  return {
    pinned: !!m.pinned,
    archived: !!m.archived,
    pinnedAt: m.pinnedAt || null,
    archivedAt: m.archivedAt || null,
  };
}

export function allMeta() {
  const out = {};
  for (const id of Object.keys(load().sessions)) out[id] = getMeta(id);
  return out;
}

/**
 * 更新会话元信息：只传需要改的字段。
 * patch: { pinned?: boolean, archived?: boolean }
 */
export function setMeta(sessionId, patch = {}) {
  const id = String(sessionId || "").trim();
  if (!id) throw new Error("缺少 sessionId");
  const all = load();
  const prev = getMeta(id);
  const next = { ...prev };
  const now = Date.now();
  if (typeof patch.pinned === "boolean" && patch.pinned !== prev.pinned) {
    next.pinned = patch.pinned;
    next.pinnedAt = patch.pinned ? now : null;
  }
  if (typeof patch.archived === "boolean" && patch.archived !== prev.archived) {
    next.archived = patch.archived;
    next.archivedAt = patch.archived ? now : null;
  }
  if (!next.pinned && !next.archived) delete all.sessions[id];
  else all.sessions[id] = { pinned: next.pinned, archived: next.archived, pinnedAt: next.pinnedAt, archivedAt: next.archivedAt, updatedAt: now };
  persist();
  return getMeta(id);
}

export function removeMeta(sessionId) {
  const id = String(sessionId || "");
  const all = load();
  if (all.sessions[id]) {
    delete all.sessions[id];
    persist();
    return true;
  }
  return false;
}

/** 测试用：丢掉内存缓存，下次重新读盘 */
export function resetCache() {
  cache = null;
}
