/**
 * 会话标题 —— 只给「新对话」生成一次。
 *
 * 存 ~/.config/pi-desktop/titles.json: { "<sessionFile>": { title, ts } }
 * 读取时会跟 sessions.js 的默认标题合并，优先用这里的。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const DIR = process.env.PI_DESK_CONFIG_DIR || join(homedir(), ".config", "pi-desktop");
const FILE = join(DIR, "titles.json");
const AUTH = join(homedir(), ".pi", "agent", "auth.json");

let cache = null;

function load() {
  if (cache) return cache;
  try {
    cache = existsSync(FILE) ? JSON.parse(readFileSync(FILE, "utf8")) : {};
  } catch {
    cache = {};
  }
  return cache;
}

function persist() {
  try {
    mkdirSync(DIR, { recursive: true });
    writeFileSync(FILE, JSON.stringify(cache, null, 2), "utf8");
  } catch {}
}

export function getTitle(sessionId) {
  return load()[sessionId]?.title || "";
}

export function allTitles() {
  return load();
}

export function setTitle(sessionId, title) {
  const all = load();
  all[sessionId] = { title, ts: Date.now() };
  persist();
  return title;
}

export function removeTitle(sessionId) {
  const all = load();
  if (all[sessionId]) {
    delete all[sessionId];
    persist();
  }
}

function deepseekKey() {
  try {
    const auth = JSON.parse(readFileSync(AUTH, "utf8"));
    return auth?.deepseek?.key || "";
  } catch {
    return "";
  }
}

/** 调 DeepSeek 生成标题；失败返回空串（调用方自己决定是否重试） */
export async function summarizeTitle(text) {
  const key = deepseekKey();
  if (!key) throw new Error("没有 deepseek 凭据（~/.pi/agent/auth.json）");

  const body = {
    model: "deepseek-chat",
    messages: [
      { role: "system", content: "你是标题生成器。用不超过 12 个汉字概括用户这段话的主题，只输出标题本身：不要引号、不要句号、不要解释、不要「关于」开头。" },
      { role: "user", content: String(text).slice(0, 2000) },
    ],
    max_tokens: 30,
    temperature: 0.2,
    stream: false,
  };

  const res = await fetch("https://api.deepseek.com/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`标题接口 ${res.status}`);
  const data = await res.json();
  let title = (data?.choices?.[0]?.message?.content || "").trim();
  title = title.replace(/^["'「」《》\s]+|["'「」《》\s]+$/g, "").replace(/[。．.！!？?]+$/, "");
  return title.slice(0, 14);
}
