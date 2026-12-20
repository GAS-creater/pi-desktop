/**
 * 个性化主题 —— 「pi 头像 + 我的头像 + 背景图」三件套 + UI 色相。
 *
 * 素材副本统一落盘到 ~/.config/pi-desktop/themes/<id>/：
 *   pi-avatar-01.png   me-avatar-01.png   bg-01.jpg   meta.json
 * 序号 xx 全局递增（内置占 01、02），文件名就是用户要的规范，
 * 导入过的图永远不会丢：设置里点「打开素材文件夹」就能翻到原图副本。
 *
 * 内置两套随仓库放在 <项目>/assets/themes/themeN/，服务启动时复制过来，
 * 只补缺失文件 —— 用户改过的名字、调过的色相不会被覆盖。
 *
 * 配色不写死色值，只存 hue/sat：style.css 用 hsl() 现算整套色板，
 * 所以自定义主题只要从背景图里取主色相，UI 就自动适配（亮/暗各一套）。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, rmSync, copyFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import * as config from "./config.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ASSETS_DIR = process.env.PI_DESK_ASSETS || join(__dirname, "..", "assets");
const DIR = process.env.PI_DESK_THEMES_DIR || join(config.configPaths().dir, "themes");

const MAX_AVATAR = 4 * 1024 * 1024;
const MAX_BG = 16 * 1024 * 1024;

/** 内置主题：hue/sat 跟着背景图主色走（theme1 紫罗兰、theme2 霜蓝） */
const BUILTIN = [
  { id: "theme1", name: "幽紫", hue: 277, sat: 34, bgOpacity: 0.25 },
  { id: "theme2", name: "霜蓝", hue: 223, sat: 38, bgOpacity: 0.25 },
];

const pad2 = (n) => String(n).padStart(2, "0");
const safeId = (id) => String(id || "").replace(/[^\w.-]/g, "").replace(/^\.+/, "");
const dirOf = (id) => join(DIR, safeId(id));

function readMeta(id) {
  try {
    const raw = readFileSync(join(dirOf(id), "meta.json"), "utf8").replace(/^\uFEFF/, "");
    const m = JSON.parse(raw);
    if (!m || !m.id) return null;
    return m;
  } catch {
    return null;
  }
}

function writeMeta(id, meta) {
  const dir = dirOf(id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "meta.json"), JSON.stringify(meta, null, 2), "utf8");
  return meta;
}

/** 内置主题的素材/元数据补齐（幂等，每次列主题前跑一遍） */
export function syncBuiltin() {
  mkdirSync(DIR, { recursive: true });
  for (const b of BUILTIN) {
    const src = join(ASSETS_DIR, "themes", b.id);
    if (!existsSync(src)) continue; // 打包版没带 assets 时只跑自定义主题
    const dst = dirOf(b.id);
    mkdirSync(dst, { recursive: true });
    for (const f of readdirSync(src)) {
      const to = join(dst, f);
      if (!existsSync(to)) { try { copyFileSync(join(src, f), to); } catch {} }
    }
    if (!existsSync(join(dst, "meta.json"))) {
      const files = readdirSync(dst);
      const seq = parseInt(b.id.replace(/\D/g, ""), 10) || 1;
      writeMeta(b.id, {
        id: b.id,
        name: b.name,
        seq,
        builtin: true,
        hue: b.hue,
        sat: b.sat,
        bgOpacity: b.bgOpacity,
        piAvatar: files.find((f) => f.startsWith("pi-avatar")) || "",
        meAvatar: files.find((f) => f.startsWith("me-avatar")) || "",
        bgImage: files.find((f) => f.startsWith("bg-")) || "",
      });
    }
  }
}

function publicTheme(m) {
  const rev = encodeURIComponent(String(m.rev || m.seq || ""));
  const q = (f) => (f ? `/api/theme-asset/${encodeURIComponent(m.id)}/${encodeURIComponent(f)}?v=${rev}` : "");
  return {
    id: m.id,
    name: m.name || m.id,
    seq: Number(m.seq) || 99,
    builtin: !!m.builtin,
    hue: Number(m.hue) || 220,
    sat: Number.isFinite(Number(m.sat)) ? Number(m.sat) : 32,
    // 0.18 是旧默认，背景太淡；没手动改过就统一抬到 0.25
    bgOpacity: Number(m.bgOpacity) > 0.18 ? Number(m.bgOpacity) : 0.25,
    piAvatar: q(m.piAvatar),
    meAvatar: q(m.meAvatar),
    bgImage: q(m.bgImage),
  };
}

export function listThemes() {
  syncBuiltin();
  const list = [];
  try {
    for (const d of readdirSync(DIR, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const m = readMeta(d.name);
      if (m) list.push(publicTheme(m));
    }
  } catch {}
  list.sort((a, b) => a.seq - b.seq || a.id.localeCompare(b.id));
  const active = config.getSettings().themes?.active || "";
  return { active: list.some((t) => t.id === active) ? active : "", list };
}

/** 序号计数器：删掉主题也不回退，避免两套主题都叫 bg-03 容易混 */
const SEQ_FILE = () => join(DIR, ".seq");

function readSeq() {
  try { return parseInt(readFileSync(SEQ_FILE(), "utf8").trim(), 10) || 0; } catch { return 0; }
}

/** 下一个可用序号（内置占 01/02，自定义从 03 起；只增不减） */
function nextSeq() {
  let max = readSeq();
  try {
    for (const d of readdirSync(DIR, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const m = readMeta(d.name);
      const s = Number(m?.seq) || 0;
      if (s > max) max = s;
    }
  } catch {}
  const n = Math.max(max, BUILTIN.length) + 1;
  try { writeFileSync(SEQ_FILE(), String(n), "utf8"); } catch {}
  return n;
}

function decodeImage(dataUrl, maxBytes, label) {
  const s = String(dataUrl || "");
  if (!s.startsWith("data:")) throw new Error(`${label}不是有效的图片数据`);
  const mime = (s.match(/^data:([^;]+)/) || [])[1] || "image/png";
  const buf = Buffer.from(s.replace(/^data:[^;]+;base64,/, ""), "base64");
  if (!buf.length) throw new Error(`${label}是空文件`);
  if (buf.length > maxBytes) throw new Error(`${label}超过 ${Math.round(maxBytes / 1024 / 1024)}MB`);
  const ext = mime.includes("jpeg") ? "jpg" : mime.includes("webp") ? "webp" : mime.includes("gif") ? "gif" : "png";
  return { buf, ext };
}

function cleanName(name, fallback) {
  const s = String(name || "").trim().replace(/[\r\n\t]/g, " ").slice(0, 24);
  return s || fallback;
}

function existingThemeCount() {
  let n = 0;
  try {
    for (const d of readdirSync(DIR, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      if (readMeta(d.name)) n++;
    }
  } catch {}
  return n;
}

/** 新建自定义主题（三张图都以副本保存） */
export function importTheme({ name, piAvatar, meAvatar, bg, hue, sat } = {}) {
  // 先校验三张图，校验不过不占序号、也不建目录
  const pi = decodeImage(piAvatar, MAX_AVATAR, "pi 头像");
  const me = decodeImage(meAvatar, MAX_AVATAR, "我的头像");
  const back = decodeImage(bg, MAX_BG, "背景图");

  mkdirSync(DIR, { recursive: true });
  syncBuiltin();
  const defaultName = `自定义主题${existingThemeCount() + 1}`;
  const seq = nextSeq();
  const id = `custom-${Date.now().toString(36)}`;
  const dir = join(DIR, id);
  mkdirSync(dir, { recursive: true });

  const files = {
    piAvatar: `pi-avatar-${pad2(seq)}.${pi.ext}`,
    meAvatar: `me-avatar-${pad2(seq)}.${me.ext}`,
    bgImage: `bg-${pad2(seq)}.${back.ext}`,
  };
  writeFileSync(join(dir, files.piAvatar), pi.buf);
  writeFileSync(join(dir, files.meAvatar), me.buf);
  writeFileSync(join(dir, files.bgImage), back.buf);

  const h = Number(hue);
  const s = Number(sat);
  const meta = {
    id,
    name: cleanName(name, defaultName),
    seq,
    builtin: false,
    hue: Number.isFinite(h) ? Math.round(((h % 360) + 360) % 360) : 220,
    sat: Number.isFinite(s) ? Math.min(60, Math.max(8, Math.round(s))) : 32,
    bgOpacity: 0.25,
    rev: Date.now().toString(36),
    ...files,
  };
  writeMeta(id, meta);
  return publicTheme(meta);
}

/** 编辑已有主题：可只替换其中一部分素材 / 改名字 / 重新适配色相 */
export function updateTheme(id, payload = {}) {
  const m = readMeta(id);
  if (!m) throw new Error("主题不存在");
  const next = { ...m };
  const dir = dirOf(m.id);
  const seq = Number(m.seq) || 1;
  const replace = (field, dataUrl, maxBytes, label, prefix) => {
    if (dataUrl === undefined || dataUrl === null || dataUrl === "") return;
    const img = decodeImage(dataUrl, maxBytes, label);
    const file = `${prefix}-${pad2(seq)}.${img.ext}`;
    const old = m[field];
    if (old && old !== file) { try { rmSync(join(dir, old), { force: true }); } catch {} }
    writeFileSync(join(dir, file), img.buf);
    next[field] = file;
  };
  replace("piAvatar", payload.piAvatar, MAX_AVATAR, "pi 头像", "pi-avatar");
  replace("meAvatar", payload.meAvatar, MAX_AVATAR, "我的头像", "me-avatar");
  replace("bgImage", payload.bg, MAX_BG, "背景图", "bg");
  if (payload.name !== undefined) next.name = cleanName(payload.name, m.name);
  if (payload.hue !== undefined) {
    const h = Number(payload.hue);
    if (Number.isFinite(h)) next.hue = Math.round(((h % 360) + 360) % 360);
  }
  if (payload.sat !== undefined) {
    const s = Number(payload.sat);
    if (Number.isFinite(s)) next.sat = Math.min(60, Math.max(8, Math.round(s)));
  }
  if (payload.bgOpacity !== undefined) {
    const o = Number(payload.bgOpacity);
    if (Number.isFinite(o)) next.bgOpacity = Math.min(1, Math.max(0.06, o));
  }
  next.rev = Date.now().toString(36);
  writeMeta(m.id, next);
  return publicTheme(next);
}

export function renameTheme(id, name) {
  const m = readMeta(id);
  if (!m) throw new Error("主题不存在");
  m.name = cleanName(name, m.name);
  writeMeta(m.id, m);
  return publicTheme(m);
}

export function deleteTheme(id) {
  const m = readMeta(id);
  if (!m) throw new Error("主题不存在");
  if (m.builtin) throw new Error("内置主题不能删除（可以重命名）");
  rmSync(dirOf(id), { recursive: true, force: true });
  if (config.getSettings().themes?.active === m.id) config.saveSettings({ themes: { active: "" } });
  return { ok: true, id: m.id };
}

/** 激活主题；id 传空 = 回到默认（跟随深色/浅色） */
export function setActive(id) {
  const want = String(id || "");
  if (want) {
    const m = readMeta(want);
    if (!m) throw new Error("主题不存在");
    config.saveSettings({ themes: { active: m.id } });
  } else {
    config.saveSettings({ themes: { active: "" } });
  }
  return listThemes();
}

/** 主题成员图片的磁盘路径（给 express 发文件用） */
export function themeAssetPath(id, file) {
  const cleanId = safeId(id);
  const cleanFile = String(file || "").replace(/[^\w.-]/g, "");
  const m = readMeta(cleanId);
  if (!m) throw new Error("主题不存在");
  if (!cleanFile || cleanFile !== file) throw new Error("非法文件名");
  const p = join(dirOf(cleanId), cleanFile);
  if (!existsSync(p)) throw new Error("文件不存在");
  return p;
}

/** 素材根目录（前端「打开素材文件夹」用） */
export function themesDir() {
  mkdirSync(DIR, { recursive: true });
  return DIR;
}
