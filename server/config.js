/**
 * 设置持久化 —— 存 ~/.config/pi-desktop/settings.json
 * 前端只传增量 patch，后端做深合并并回全量。
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const DIR = process.env.PI_DESK_CONFIG_DIR || join(homedir(), ".config", "pi-desktop");
const FILE = join(DIR, "settings.json");

export const DEFAULTS = {
  theme: "dark",              // dark | light | system
  themes: {
    active: "",               // 激活的个性化主题 id，空 = 跟随 dark/light
  },
  chat: {
    fontSize: 16,
    density: "normal",         // compact | normal | relaxed
    font: "sans",              // sans（默认） | mono（Consolas / Courier New）
    showThinking: true,
    showTools: true,
    // 头像 / 背景图已改为「主题」统一定义（settings.themes），
    // 这里不再提供单独入口；旧配置里的字段仍留在磁盘上但不再读取。
  },
  pet: {
    autoStart: true,       // 应用启动时自动拉起桌宠（无控制台窗口）
    skin: "",
  },
  model: {
    provider: "",
    id: "",
    thinking: "",
  },
  ui: {
    sidebarWidth: 268,
    sidebarCollapsed: false,
    filePanelWidth: 420,
  },
};

function merge(base, patch) {
  if (Array.isArray(base) || Array.isArray(patch)) return patch ?? base;
  if (typeof base !== "object" || base === null) return patch ?? base;
  if (typeof patch !== "object" || patch === null) return patch ?? base;
  const out = { ...base };
  for (const k of Object.keys(patch)) out[k] = merge(base[k], patch[k]);
  return out;
}

let cache = null;

export function getSettings() {
  if (cache) return cache;
  let saved = {};
  try {
    if (existsSync(FILE)) saved = JSON.parse(readFileSync(FILE, "utf8"));
  } catch {}
  cache = merge(DEFAULTS, saved);
  return cache;
}

export function saveSettings(patch) {
  const next = merge(getSettings(), patch || {});
  cache = next;
  try {
    mkdirSync(DIR, { recursive: true });
    writeFileSync(FILE, JSON.stringify(next, null, 2), "utf8");
  } catch {}
  return next;
}

export function configPaths() {
  return { dir: DIR, file: FILE };
}
