/**
 * 工作区文件写操作：新建 / 重命名 / 删除（进回收站）/ 保存（冲突检测 + 原子写）。
 * 安全底线：写只限当前工作区；.git 不可写；符号链接先取 realpath 再校验；删除必须走回收站。
 */
import { createHash } from "node:crypto";
import {
  existsSync, statSync, lstatSync, readFileSync, writeFileSync, mkdirSync,
  renameSync, rmSync, cpSync, unlinkSync, readlinkSync, symlinkSync, chmodSync, realpathSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { homedir } from "node:os";
import { resolveInside } from "./workspace.js";

const CONFIG_DIR = process.env.PI_DESK_CONFIG_DIR || join(homedir(), ".config", "pi-desktop");
const TRASH_DIR = join(CONFIG_DIR, "trash");

const fail = (msg, status = 400, extra = {}) => {
  const e = new Error(msg);
  e.status = status;
  Object.assign(e, extra);
  return e;
};

export const hashOf = (buf) => createHash("sha256").update(buf).digest("hex");

function insideReal(rootReal, targetReal) {
  const rel = relative(rootReal, targetReal);
  return rel === "" || (!!rel && !rel.startsWith("..") && !isAbsolute(rel));
}

/** 校验可写路径：落在工作区内、不含 .git、符号链接真实路径不越界 */
function assertWritable(root, rel) {
  const base = resolve(root);
  let baseReal;
  try { baseReal = realpathSync(base); } catch { baseReal = base; }
  const abs = resolveInside(base, String(rel ?? ""));
  if (abs === base) throw fail("不能操作工作区根目录");
  const relPosix = relative(base, abs).replace(/\\/g, "/");
  if (!relPosix || relPosix.startsWith("..") || isAbsolute(relPosix)) throw fail("路径超出工作区范围");
  const segs = relPosix.split("/");
  if (segs.some((s) => s === "" || s === "." || s === "..")) throw fail("非法路径");
  if (segs.some((s) => s === ".git")) throw fail("禁止修改 .git 目录");

  let st = null;
  try { st = lstatSync(abs); } catch (e) { if (e?.code !== "ENOENT") throw e; }
  if (st) {
    if (st.isSymbolicLink()) {
      let real;
      try { real = realpathSync(abs); } catch { throw fail("符号链接目标不存在或不可读"); }
      if (!insideReal(baseReal, real)) throw fail("符号链接指向工作区外");
    } else {
      let realParent;
      try { realParent = realpathSync(dirname(abs)); } catch { throw fail("父目录不存在"); }
      if (!insideReal(baseReal, resolve(realParent))) throw fail("路径超出工作区范围");
    }
  } else {
    let cur = dirname(abs);
    while (cur && cur !== dirname(cur) && !existsSync(cur)) cur = dirname(cur);
    let realCur;
    try { realCur = realpathSync(cur); } catch { throw fail("父目录不可读"); }
    if (!insideReal(baseReal, resolve(realCur))) throw fail("路径超出工作区范围");
  }
  return { base, abs, rel: relPosix, st };
}

function validateName(name) {
  const n = String(name ?? "");
  if (!n || !n.trim()) throw fail("名称不能为空");
  if (n === "." || n === ".." || n === ".git") throw fail("非法名称");
  if (/[\/\\\0]/.test(n)) throw fail("名称不能包含路径分隔符");
  if (n.length > 255) throw fail("名称过长");
  return n;
}

/** 新建文件或文件夹（父目录必须已存在，不覆盖同名项） */
export function createPath(root, rel, { dir = false, content = "" } = {}) {
  const { abs, rel: relPosix } = assertWritable(root, rel);
  if (existsSync(abs)) throw fail("已存在同名文件或文件夹", 409);
  const parent = dirname(abs);
  let pst;
  try { pst = statSync(parent); } catch { throw fail("父目录不存在"); }
  if (!pst.isDirectory()) throw fail("父路径不是目录");
  if (dir) {
    mkdirSync(abs);
  } else {
    writeFileSync(abs, String(content ?? ""), { encoding: "utf8", flag: "wx" });
  }
  return { ok: true, path: abs, rel: relPosix, dir: !!dir, name: basename(abs) };
}

/** 同目录内重命名 */
export function renamePath(root, rel, newName) {
  const name = validateName(newName);
  const { base, abs, rel: relPosix, st } = assertWritable(root, rel);
  if (!st) throw fail("文件不存在或已删除", 404);
  const newAbs = join(dirname(abs), name);
  if (newAbs === abs) return { ok: true, path: abs, rel: relPosix, name };
  const newRel = relative(base, newAbs).replace(/\\/g, "/");
  assertWritable(root, newRel);
  if (existsSync(newAbs)) throw fail("目标名称已存在", 409);
  renameSync(abs, newAbs);
  return { ok: true, path: newAbs, rel: newRel, name };
}

function movePath(src, dst) {
  try {
    renameSync(src, dst);
    return;
  } catch (e) {
    if (!["EXDEV", "EPERM", "EACCES"].includes(e?.code)) throw e;
  }
  const st = lstatSync(src);
  if (st.isSymbolicLink()) {
    symlinkSync(readlinkSync(src), dst);
    unlinkSync(src);
  } else {
    cpSync(src, dst, { recursive: true, force: false, errorOnExist: true, dereference: false, preserveTimestamps: true });
    rmSync(src, { recursive: true, force: true });
  }
}

/** 删除：移动到 ~/.config/pi-desktop/trash/<id>/，记录原路径，可撤销 */
export function deletePath(root, rel) {
  const { base, abs, rel: relPosix, st } = assertWritable(root, rel);
  if (!st) throw fail("文件不存在或已删除", 404);
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const entryDir = join(TRASH_DIR, id);
  const item = join(entryDir, "item");
  const meta = {
    id,
    originalPath: abs,
    root: base,
    rel: relPosix,
    name: basename(abs),
    dir: st.isDirectory() && !st.isSymbolicLink(),
    symlink: st.isSymbolicLink(),
    deletedAt: Date.now(),
  };
  mkdirSync(entryDir, { recursive: true });
  try {
    movePath(abs, item);
    writeFileSync(join(entryDir, "meta.json"), JSON.stringify(meta, null, 2), "utf8");
  } catch (e) {
    try { if (!existsSync(abs) && existsSync(item)) movePath(item, abs); } catch {}
    try { rmSync(entryDir, { recursive: true, force: true }); } catch {}
    throw e;
  }
  return { ok: true, ...meta };
}

/** 从回收站恢复原位置 */
export function restoreTrash(id) {
  const safeId = String(id ?? "");
  if (!/^[\w.-]+$/.test(safeId) || safeId.includes("..")) throw fail("无效的回收站条目");
  const entryDir = join(TRASH_DIR, safeId);
  const metaPath = join(entryDir, "meta.json");
  if (!existsSync(metaPath)) throw fail("回收站条目不存在或已恢复", 404);
  let meta;
  try { meta = JSON.parse(readFileSync(metaPath, "utf8")); } catch { throw fail("回收站元数据损坏"); }
  const item = join(entryDir, "item");
  if (!existsSync(item)) throw fail("回收站里的文件已丢失", 404);
  const root = meta.root || "";
  const rel = String(meta.rel || "");
  if (!root || !rel) throw fail("回收站元数据不完整");
  let target;
  try { target = resolveInside(root, rel); } catch { throw fail("原路径校验失败"); }
  if (existsSync(target)) throw fail("原位置已有同名文件，无法恢复", 409);
  const parent = dirname(target);
  try { mkdirSync(parent, { recursive: true }); } catch {}
  try {
    movePath(item, target);
  } catch (e) {
    throw fail(`恢复失败：${e.message}`, 500);
  }
  try { rmSync(entryDir, { recursive: true, force: true }); } catch {}
  return { ok: true, path: target, rel, name: meta.name || basename(target) };
}

function normalizeNewlines(text, eol) {
  const lf = String(text ?? "").replace(/\r\n?/g, "\n");
  return eol === "\r\n" ? lf.replace(/\n/g, "\r\n") : lf;
}

function textPayload(abs, raw, st) {
  let text = raw.toString("utf8");
  const bom = raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf;
  if (bom && text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const norm = text.replace(/\r\n?/g, "\n");
  return {
    path: abs,
    name: basename(abs),
    size: st.size,
    kind: "text",
    text: norm,
    hash: hashOf(raw),
    mtimeMs: st.mtimeMs,
    lines: norm.split("\n").length,
    eol,
    bom,
  };
}

/**
 * 保存文件：比对 hash/mtime 做冲突检测；保留原 BOM 与行尾风格；临时文件 + rename 原子写；保留权限位。
 */
export function saveFile(root, rel, { content = "", expectedHash, expectedMtimeMs, force = false } = {}) {
  const { abs, st } = assertWritable(root, rel);
  if (!st) throw fail("文件不存在或已删除", 404);
  if (st.isDirectory()) throw fail("不能对目录保存内容");
  if (typeof content !== "string") throw fail("缺少文件内容");
  const raw = readFileSync(abs);
  const curHash = hashOf(raw);
  if (!force) {
    let conflict = false;
    if (expectedHash != null && String(expectedHash) && String(expectedHash) !== curHash) conflict = true;
    else if (expectedHash == null && expectedMtimeMs != null && Number(expectedMtimeMs) !== st.mtimeMs) conflict = true;
    if (conflict) {
      const current = textPayload(abs, raw, st);
      throw fail("文件在磁盘上已被修改", 409, { conflict: current });
    }
  }
  const payload = textPayload(abs, raw, st);
  const outText = normalizeNewlines(content, payload.eol);
  const outBuf = payload.bom
    ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(outText, "utf8")])
    : Buffer.from(outText, "utf8");
  const mode = st.mode & 0o777;
  const tmp = join(dirname(abs), `.${basename(abs)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  try {
    writeFileSync(tmp, outBuf, { mode });
    try { chmodSync(tmp, mode); } catch {}
    renameSync(tmp, abs);
  } catch (e) {
    try { if (existsSync(tmp)) unlinkSync(tmp); } catch {}
    throw fail(`保存失败：${e.message}`, 500);
  }
  const nst = statSync(abs);
  const norm = outText.replace(/\r\n?/g, "\n");
  return {
    ok: true,
    path: abs,
    name: basename(abs),
    size: nst.size,
    mtimeMs: nst.mtimeMs,
    hash: hashOf(outBuf),
    lines: norm.split("\n").length,
    eol: payload.eol,
    bom: payload.bom,
  };
}

/** 测试 / 调试用 */
export function trashDir() {
  return TRASH_DIR;
}
