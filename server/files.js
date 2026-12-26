/**
 * 只读文件访问 —— 给右侧文件面板用。
 * 安全约束：解析后的真实路径必须落在允许的根目录内（cwd 或 ~/.pi）。
 */
import { readFileSync, statSync, readdirSync, realpathSync, lstatSync } from "node:fs";
import { resolve, relative, isAbsolute, join, basename, extname, dirname } from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";

const hashOf = (buf) => createHash("sha256").update(buf).digest("hex");

const MAX_BYTES = 1.5 * 1024 * 1024; // 1.5MB 以上不往面板塞

const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg"]);

export function allowedRoots(cwd) {
  // 本地桌面应用：除了服务 cwd 与 ~/.pi，也允许预览用户目录、Windows 挂载盘
  //（/mnt/d 等）和临时目录里的文件 —— 聊天里工具读过的文件常常在这些位置。
  const roots = [
    resolve(cwd),
    resolve(homedir()),
    resolve("/mnt"),
    resolve("/tmp"),
    resolve("/media"),
    resolve("/var/tmp"),
  ];
  return [...new Set(roots)];
}

function inside(root, target) {
  const rel = relative(root, target);
  return rel === "" || (!!rel && !rel.startsWith("..") && !isAbsolute(rel));
}

/** 把常见的 Windows / file:// 路径写法归一化成 WSL 可访问的 POSIX 路径 */
export function normalizeTargetPath(p) {
  let s = String(p ?? "").trim();
  if (!s) return "";
  if (/^file:\/\//i.test(s)) {
    try { s = decodeURIComponent(s.replace(/^file:\/\//i, "")); } catch {}
    if (/^localhost\//i.test(s)) s = s.replace(/^localhost\//i, "/");
  }
  // Windows 盘符：D:\xxx 或 D:/xxx → /mnt/d/xxx
  const drive = /^([A-Za-z]):[\\/](.*)$/.exec(s);
  if (drive) return `/mnt/${drive[1].toLowerCase()}/${drive[2].replace(/\\/g, "/")}`;
  // WSL UNC：\\wsl.localhost\Ubuntu\home\... 或 \\wsl$\Ubuntu\... → /home/...
  const unc = /^\\\\wsl(?:\$|\.localhost)\\[^\\]+(?:\\|\/)(.*)$/i.exec(s);
  if (unc) return "/" + unc[1].replace(/\\/g, "/");
  return s;
}

/** 取真实路径：已存在用 realpathSync；不存在则取最近存在祖先的 realpath 再拼接（F-07） */
function realPathOf(abs) {
  try {
    return realpathSync(abs);
  } catch (e) {
    if (!e || (e.code !== "ENOENT" && e.code !== "ENOTDIR")) throw e;
  }
  // 逐级向上找存在的祖先（断链也按不存在处理）
  const parts = [];
  let cur = abs;
  for (let i = 0; i < 64; i++) {
    const parent = dirname(cur);
    if (parent === cur) break;
    parts.unshift(basename(cur));
    cur = parent;
    try {
      const real = realpathSync(cur);
      return resolve(real, ...parts);
    } catch (e) {
      if (!e || (e.code !== "ENOENT" && e.code !== "ENOTDIR")) continue;
    }
  }
  return abs;
}

/** 真实路径化后的允许根目录（/mnt、/tmp 等根自身也可能被 symlink 指向） */
function realRoots(cwd) {
  return allowedRoots(cwd).map((r) => {
    try { return realpathSync(r); } catch { return resolve(r); }
  });
}

export function resolveSafe(cwd, p) {
  if (!p) throw new Error("缺少路径");
  let target = normalizeTargetPath(p);
  if (!target) throw new Error("缺少路径");
  if (target === "~") target = homedir();
  else if (target.startsWith("~/")) target = join(homedir(), target.slice(2));
  const abs = resolve(cwd, target);
  let real;
  try {
    real = realPathOf(abs);
  } catch (e) {
    if (e && (e.code === "ELOOP" || e.code === "EACCES" || e.code === "EPERM")) throw new Error("路径无法访问（链接失效或无权限）");
    throw e;
  }
  const roots = realRoots(cwd);
  if (!roots.some((r) => inside(r, real))) throw new Error("路径不在允许范围内");
  return real;
}

export function readForPanel(cwd, p) {
  const abs = resolveSafe(cwd, p);
  let st;
  try {
    st = statSync(abs);
  } catch (e) {
    if (e && e.code === "ENOENT") throw new Error(`文件不存在或已删除：${basename(abs) || abs}`);
    if (e && (e.code === "EACCES" || e.code === "EPERM")) throw new Error("没有权限读取该文件");
    throw e;
  }
  if (st.isDirectory()) {
    const entries = readdirSync(abs, { withFileTypes: true })
      .filter((d) => !d.name.startsWith(".git"))
      .map((d) => ({ name: d.name, dir: d.isDirectory() }))
      .sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name, "zh-CN") : a.dir ? -1 : 1))
      .slice(0, 300);
    return { path: abs, name: basename(abs) || abs, dir: true, mtimeMs: st.mtimeMs, entries };
  }
  const ext = extname(abs).toLowerCase();
  const kind = IMAGE_EXT.has(ext) ? "image" : "text";
  if (st.size > MAX_BYTES) {
    return { path: abs, name: basename(abs), size: st.size, tooLarge: true, kind, ext, mtimeMs: st.mtimeMs, dirName: dirname(abs) };
  }
  if (kind === "image") {
    return { path: abs, name: basename(abs), size: st.size, kind, ext, mtimeMs: st.mtimeMs, asset: `/api/asset/file?path=${encodeURIComponent(abs)}` };
  }
  const buf = readFileSync(abs);
  // 二进制探测：前 8KB 有 NUL 就当二进制
  const probe = buf.subarray(0, 8192);
  const binary = probe.includes(0);
  if (binary) {
    return { path: abs, name: basename(abs), size: st.size, kind: "binary", ext, mtimeMs: st.mtimeMs, hash: hashOf(buf), text: "" };
  }
  const bom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  let text = buf.toString("utf8");
  if (bom && text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const norm = text.replace(/\r\n?/g, "\n");
  return {
    path: abs,
    name: basename(abs),
    size: st.size,
    kind: "text",
    ext,
    mtimeMs: st.mtimeMs,
    hash: hashOf(buf),
    lines: norm.split("\n").length,
    eol,
    bom,
    text: norm,
    editable: true,
  };
}

export function mimeOf(p) {
  const e = extname(p).toLowerCase();
  return {
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
    ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp",
    ".svg": "image/svg+xml", ".ico": "image/x-icon",
  }[e] || "application/octet-stream";
}

export function isImage(p) {
  return IMAGE_EXT.has(extname(p).toLowerCase());
}

const WSL_DISTRO = process.env.WSL_DISTRO_NAME || "Ubuntu";

/** POSIX (WSL) 绝对路径 → Windows 可访问路径：/mnt/d/x → D:\x；其余走 \\wsl.localhost\<distro>\x */
export function toWindowsPath(p) {
  const abs = String(p ?? "").replace(/\\/g, "/");
  const m = /^\/mnt\/([a-zA-Z])(?:\/(.*))?$/.exec(abs);
  if (m) {
    const rest = (m[2] || "").replace(/\//g, "\\");
    return `${m[1].toUpperCase()}:\\${rest}`;
  }
  const posix = abs.startsWith("/") ? abs : "/" + abs;
  return `\\\\wsl.localhost\\${WSL_DISTRO}${posix.replace(/\//g, "\\")}`;
}

export function toWslPath(p) {
  return normalizeTargetPath(p);
}

/** 路径双向信息：{ wsl, win, abs }（abs 为归一化后的 POSIX 绝对路径） */
export function pathInfo(p) {
  const raw = String(p ?? "").trim();
  if (!raw) throw new Error("缺少路径");
  const wsl = normalizeTargetPath(raw);
  const abs = wsl.startsWith("/") ? resolve(wsl) : resolve(raw);
  const win = /^[A-Za-z]:[\\/]/.test(raw) || /^\\\\/.test(raw) ? raw : toWindowsPath(abs);
  let isDir = false, isFile = false, size = 0;
  try { const st = statSync(abs); isDir = st.isDirectory(); isFile = st.isFile(); size = st.size; } catch {}
  return { wsl: abs, win, exists: isDir || isFile, isDir, isFile, size, name: abs.split("/").filter(Boolean).pop() || abs };
}
