/**
 * 只读文件访问 —— 给右侧文件面板用。
 * 安全约束：解析后的真实路径必须落在允许的根目录内（cwd 或 ~/.pi）。
 */
import { readFileSync, statSync, readdirSync } from "node:fs";
import { resolve, relative, isAbsolute, join, basename, extname } from "node:path";
import { homedir } from "node:os";

const MAX_BYTES = 1.5 * 1024 * 1024; // 1.5MB 以上不往面板塞

const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg"]);

export function allowedRoots(cwd) {
  return [resolve(cwd), resolve(homedir(), ".pi")];
}

function inside(root, target) {
  const rel = relative(root, target);
  return rel === "" || (!!rel && !rel.startsWith("..") && !isAbsolute(rel));
}

export function resolveSafe(cwd, p) {
  if (!p) throw new Error("缺少路径");
  let target = p;
  if (target.startsWith("~/")) target = join(homedir(), target.slice(2));
  const abs = resolve(cwd, target);
  const roots = allowedRoots(cwd);
  if (!roots.some((r) => inside(r, abs))) throw new Error("路径不在允许范围内");
  return abs;
}

export function readForPanel(cwd, p) {
  const abs = resolveSafe(cwd, p);
  const st = statSync(abs);
  if (st.isDirectory()) {
    const entries = readdirSync(abs, { withFileTypes: true })
      .filter((d) => !d.name.startsWith(".git"))
      .slice(0, 300)
      .map((d) => ({ name: d.name, dir: d.isDirectory() }));
    return { path: abs, name: basename(abs), dir: true, entries };
  }
  const ext = extname(abs).toLowerCase();
  const kind = IMAGE_EXT.has(ext) ? "image" : "text";
  if (st.size > MAX_BYTES) {
    return { path: abs, name: basename(abs), size: st.size, tooLarge: true, kind };
  }
  if (kind === "image") {
    return { path: abs, name: basename(abs), size: st.size, kind, asset: `/api/asset/file?path=${encodeURIComponent(abs)}` };
  }
  const buf = readFileSync(abs);
  // 二进制探测：前 8KB 有 NUL 就当二进制
  const probe = buf.subarray(0, 8192);
  const binary = probe.includes(0);
  return {
    path: abs,
    name: basename(abs),
    size: st.size,
    kind: binary ? "binary" : "text",
    text: binary ? "" : buf.toString("utf8"),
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
