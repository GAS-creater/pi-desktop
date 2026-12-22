/**
 * 工作区本地能力：项目根校验、文件树、文件索引、全文搜索（ripgrep）。
 * 全部只读，不调用模型。
 */
import { existsSync, readdirSync, statSync, readFileSync, writeFileSync, mkdirSync, lstatSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { homedir } from "node:os";
import { spawn } from "node:child_process";
import { normalizeTargetPath } from "./files.js";

const CONFIG_DIR = process.env.PI_DESK_CONFIG_DIR || join(homedir(), ".config", "pi-desktop");
const RECENT_FILE = join(CONFIG_DIR, "workspaces.json");

const SKIP_DIRS = new Set([
  ".git", "node_modules", ".venv", "venv", "env", "__pycache__",
  "dist", "build", ".next", ".nuxt", ".cache", "coverage", ".idea",
]);

function isInside(root, target) {
  const rel = relative(root, target);
  return rel === "" || (!!rel && !rel.startsWith("..") && !isAbsolute(rel));
}

/** 把 ~ / 相对路径 / Windows 路径归一成一个真实存在的目录 */
export function normalizeRoot(input, { base = process.cwd() } = {}) {
  let s = String(input ?? "").trim();
  if (!s) throw new Error("缺少目录路径");
  if (s === "~") s = homedir();
  else if (s.startsWith("~/")) s = join(homedir(), s.slice(2));
  s = normalizeTargetPath(s);
  const abs = resolve(base, s);
  let st;
  try { st = statSync(abs); } catch { throw new Error(`目录不存在：${abs}`); }
  if (!st.isDirectory()) throw new Error(`不是目录：${abs}`);
  return abs;
}

export function recentRoots() {
  try {
    const raw = JSON.parse(readFileSync(RECENT_FILE, "utf8"));
    return Array.isArray(raw?.roots) ? raw.roots.filter((r) => typeof r === "string" && r) : [];
  } catch {
    return [];
  }
}

export function rememberRoot(root) {
  if (!root) return;
  const list = recentRoots().filter((r) => r !== root);
  list.unshift(root);
  try {
    mkdirSync(dirname(RECENT_FILE), { recursive: true });
    writeFileSync(RECENT_FILE, JSON.stringify({ version: 1, roots: list.slice(0, 20) }, null, 2) + "\n", "utf8");
  } catch {}
}

export function forgetRoot(root) {
  if (!root) return [];
  const list = recentRoots().filter((r) => r !== root);
  try {
    mkdirSync(dirname(RECENT_FILE), { recursive: true });
    writeFileSync(RECENT_FILE, JSON.stringify({ version: 1, roots: list.slice(0, 20) }, null, 2) + "\n", "utf8");
  } catch {}
  return list;
}

/** 把工作区内相对路径安全解析成绝对路径（禁止越界） */
export function resolveInside(root, rel = "") {
  const base = resolve(root);
  const target = resolve(base, String(rel || ""));
  if (!isInside(base, target)) throw new Error("路径超出工作区范围");
  return target;
}

/**
 * 列一层目录（文件树懒加载）。
 * 返回 { path: rel, abs, entries: [{ name, path: rel, dir, size }] }
 */
export function listTree(root, rel = "", { maxEntries = 400, hidden = false } = {}) {
  const base = resolve(root);
  const abs = resolveInside(base, rel);
  let st;
  try { st = statSync(abs); } catch (e) {
    if (e?.code === "ENOENT") throw new Error("目录不存在");
    throw e;
  }
  if (!st.isDirectory()) throw new Error("不是目录");
  let items = [];
  try { items = readdirSync(abs, { withFileTypes: true }); } catch (e) {
    if (e?.code === "EACCES" || e?.code === "EPERM") throw new Error("没有权限读取该目录");
    throw e;
  }
  const entries = [];
  for (const d of items) {
    if (d.name === ".git") continue;
    if (d.name.startsWith(".") && !hidden) continue;
    if (d.isDirectory() && SKIP_DIRS.has(d.name)) continue;
    if (d.isSymbolicLink()) {
      try {
        const real = join(abs, d.name);
        const s = statSync(real);
        if (s.isDirectory() && SKIP_DIRS.has(d.name)) continue;
      } catch {}
    }
    const childAbs = join(abs, d.name);
    let dir = d.isDirectory();
    let size = 0;
    if (!dir && d.isSymbolicLink()) {
      try { const s = statSync(childAbs); dir = s.isDirectory(); size = s.size; } catch {}
    } else if (!dir) {
      try { size = statSync(childAbs).size; } catch {}
    }
    const childRel = relative(base, childAbs).replace(/\\/g, "/");
    entries.push({ name: d.name, path: childRel, dir, size });
  }
  entries.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name, "zh-CN") : a.dir ? -1 : 1));
  return {
    path: relative(base, abs).replace(/\\/g, "/"),
    abs,
    entries: entries.slice(0, maxEntries),
    truncated: entries.length > maxEntries,
  };
}

function walkFiles(root, { limit = 6000, hidden = false } = {}) {
  const out = [];
  const stack = [root];
  while (stack.length && out.length < limit) {
    const dir = stack.pop();
    let items = [];
    try { items = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const d of items) {
      if (out.length >= limit) break;
      if (d.name === ".git") continue;
      if (d.name.startsWith(".") && !hidden) continue;
      if (d.isDirectory()) {
        if (SKIP_DIRS.has(d.name)) continue;
        stack.push(join(dir, d.name));
      } else if (d.isFile() || d.isSymbolicLink()) {
        const rel = relative(root, join(dir, d.name)).replace(/\\/g, "/");
        out.push(rel);
      }
    }
  }
  return out.sort((a, b) => a.localeCompare(b, "zh-CN"));
}

function rgBin() {
  const cands = [process.env.PI_RG, "rg", "/home/gas/.pi/agent/bin/rg", "/usr/bin/rg"].filter(Boolean);
  for (const c of cands) {
    if (c.includes("/")) { if (existsSync(c)) return c; }
    else return c;
  }
  return "rg";
}

function runCmd(bin, args, { cwd, timeoutMs = 6000, maxBytes = 4 * 1024 * 1024 } = {}) {
  return new Promise((resolveDone) => {
    let child;
    try {
      child = spawn(bin, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      resolveDone({ code: -1, stdout: "", stderr: e.message, error: e });
      return;
    }
    const outChunks = [];
    const errChunks = [];
    let outLen = 0;
    let killed = false;
    const timer = setTimeout(() => { killed = true; try { child.kill("SIGKILL"); } catch {} }, timeoutMs);
    child.stdout.on("data", (b) => {
      if (outLen + b.length > maxBytes) {
        outChunks.push(b.subarray(0, Math.max(0, maxBytes - outLen)));
        outLen = maxBytes;
        killed = true;
        try { child.kill("SIGKILL"); } catch {}
        return;
      }
      outChunks.push(b);
      outLen += b.length;
    });
    child.stderr.on("data", (b) => { if (errChunks.length < 8) errChunks.push(b); });
    child.on("error", (e) => {
      clearTimeout(timer);
      resolveDone({ code: -1, stdout: Buffer.concat(outChunks).toString("utf8"), stderr: String(e.message || e), error: e });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveDone({
        code,
        stderr: Buffer.concat(errChunks).toString("utf8"),
        stdout: Buffer.concat(outChunks).toString("utf8"),
        truncated: killed,
      });
    });
  });
}

const fileListCache = new Map();

/** 列出工作区文件（优先 rg --files，找不到 rg 时退化为目录遍历） */
export async function listWorkspaceFiles(root, { force = false, hidden = false } = {}) {
  const base = resolve(root);
  const cacheKey = `${base}::${hidden ? 1 : 0}`;
  const hit = fileListCache.get(cacheKey);
  if (!force && hit && Date.now() - hit.at < 6000) return hit.files;
  let files = null;
  const args = [
    "--files",
    ...(hidden ? ["--hidden"] : []),
    "--glob", "!.git",
    "--glob", "!.git/**",
    "--glob", "!node_modules",
    "--glob", "!.venv",
    "--glob", "!venv",
    "--glob", "!__pycache__",
    "--glob", "!dist",
    "--glob", "!build",
    "--glob", "!.next",
  ];
  const r = await runCmd(rgBin(), args, { cwd: base, timeoutMs: 4000 });
  if (r.code === 0 || r.code === 1) {
    files = String(r.stdout || "").split("\n").filter(Boolean).map((s) => s.replace(/\\/g, "/"));
  }
  if (!files || (files.length === 0 && r.error)) {
    files = walkFiles(base, { hidden }).map((f) => f.replace(/\\/g, "/"));
  }
  files.sort((a, b) => a.localeCompare(b, "zh-CN"));
  fileListCache.set(cacheKey, { files, at: Date.now() });
  return files;
}

/** 给 @ 引用用的模糊匹配：子序列 / 连续子串 / 文件名优先 */
export function matchFiles(files, query, limit = 20) {
  const q = String(query || "").trim().toLowerCase();
  if (!q) return files.slice(0, limit);
  const scored = [];
  for (const f of files) {
    const low = f.toLowerCase();
    const name = low.slice(low.lastIndexOf("/") + 1);
    let score = -1;
    const idx = low.indexOf(q);
    if (idx >= 0) score = 100 - Math.min(idx, 40) - Math.min(low.length - name.length, 30) * 0.2;
    if (name.includes(q)) score = Math.max(score, 120);
    if (name.startsWith(q)) score = Math.max(score, 140);
    if (score < 0) {
      // 子序列匹配（例如 ptl -> pet/launch.ps1）
      let pos = 0;
      let ok = true;
      for (const ch of q) {
        const next = low.indexOf(ch, pos);
        if (next < 0) { ok = false; break; }
        pos = next + 1;
      }
      if (ok) score = 40 - Math.min(low.length, 120) * 0.1;
    }
    if (score >= 0) scored.push({ f, score });
  }
  scored.sort((a, b) => b.score - a.score || a.f.length - b.f.length || a.f.localeCompare(b.f));
  return scored.slice(0, limit).map((s) => s.f);
}

export async function searchFiles(root, query, limit = 20, { hidden = false } = {}) {
  const files = await listWorkspaceFiles(root, { hidden });
  return { root: resolve(root), files: matchFiles(files, query, limit), total: files.length };
}

/** 全文搜索：`rg --json`，返回 { results: [{ path, line, text }], truncated } */
export async function searchContent(root, { query, regex = false, caseSensitive = false, limit = 80, hidden = false } = {}) {
  const base = resolve(root);
  const q = String(query ?? "");
  if (!q.trim()) throw new Error("搜索词为空");
  if (q.length > 200) throw new Error("搜索词过长");
  const args = [
    "--json",
    "--line-number",
    "--no-heading",
    "--color", "never",
    "--max-columns", "320",
    "--max-columns-preview",
    ...(hidden ? ["--hidden"] : []),
    "--glob", "!.git",
    "--glob", "!.git/**",
    "--glob", "!node_modules",
    "--glob", "!node_modules/**",
    "--glob", "!.venv",
    "--glob", "!venv",
    "--glob", "!__pycache__",
    "--glob", "!dist",
    "--glob", "!build",
  ];
  if (caseSensitive) args.push("--case-sensitive"); else args.push("--smart-case");
  if (regex) args.push("--regexp", q); else args.push("--fixed-strings", "--regexp", q);
  const started = Date.now();
  const r = await runCmd(rgBin(), args, { cwd: base, timeoutMs: 6000, maxBytes: 6 * 1024 * 1024 });
  if (r.code !== 0 && r.code !== 1) {
    if (r.code === -1) throw new Error(`搜索失败：${r.stderr || "无法启动 rg"}`);
    throw new Error(`搜索失败：${(r.stderr || "").slice(0, 300) || `rg exit ${r.code}`}`);
  }
  const results = [];
  let truncated = !!r.truncated;
  for (const line of String(r.stdout || "").split("\n")) {
    if (!line.trim()) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (ev?.type !== "match") continue;
    const data = ev.data || {};
    const path = String(data.path?.text ?? "").replace(/\\/g, "/");
    const text = String(data.lines?.text ?? "").replace(/\r?\n$/, "");
    results.push({ path, line: Number(data.line_number) || 0, text: text.slice(0, 400) });
    if (results.length >= limit) { truncated = true; break; }
  }
  return { query: q, root: base, results, truncated, elapsedMs: Date.now() - started };
}

/** 测试/内部用：清掉文件列表缓存 */
export function resetCaches() {
  fileListCache.clear();
}

/** 目录浏览器：列出一个目录下的子目录（给工作区选择器用） */
export function browseDirs(input) {
  let raw = String(input ?? "").trim();
  if (!raw) raw = homedir();
  else if (raw === "~") raw = homedir();
  else if (raw.startsWith("~/")) raw = join(homedir(), raw.slice(2));
  const target = normalizeTargetPath(raw);
  let abs = resolve(target || homedir());
  let st;
  try { st = statSync(abs); } catch (e) {
    if (e?.code === "ENOENT") throw new Error(`目录不存在：${abs}`);
    if (e?.code === "EACCES" || e?.code === "EPERM") throw new Error("没有权限读取该目录");
    throw e;
  }
  if (!st.isDirectory()) abs = dirname(abs);
  let items = [];
  try { items = readdirSync(abs, { withFileTypes: true }); } catch (e) {
    if (e?.code === "EACCES" || e?.code === "EPERM") throw new Error("没有权限读取该目录");
    throw e;
  }
  const dirs = [];
  for (const d of items) {
    if (d.name === ".git") continue;
    let isDir = d.isDirectory();
    if (!isDir && (d.isSymbolicLink() || !d.isFile())) {
      try { isDir = statSync(join(abs, d.name)).isDirectory(); } catch {}
    }
    if (isDir) dirs.push({ name: d.name, path: join(abs, d.name) });
  }
  dirs.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
  const shortcuts = [];
  const addShortcut = (name, p) => { if (p && existsSync(p)) shortcuts.push({ name, path: p }); };
  addShortcut("主目录", homedir());
  addShortcut("pi-project", join(homedir(), "pi-project"));
  addShortcut("C 盘", "/mnt/c");
  addShortcut("D 盘", "/mnt/d");
  const parent = dirname(abs);
  return {
    path: abs,
    parent: parent === abs ? null : parent,
    dirs: dirs.slice(0, 500),
    shortcuts,
    home: homedir(),
  };
}

/** 读取当前 git 分支（非仓库返回空字符串） */
export function currentBranch(root) {
  try {
    let gitDir = join(resolve(root), ".git");
    if (!existsSync(gitDir)) return "";
    const st = lstatSync(gitDir);
    if (st.isFile()) {
      const s = readFileSync(gitDir, "utf8").trim();
      const m = /^gitdir:\s*(.+)$/.exec(s);
      if (!m) return "";
      gitDir = isAbsolute(m[1]) ? m[1] : resolve(root, m[1]);
    }
    const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
    const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
    if (ref) return ref[1];
    if (/^[0-9a-f]{7,40}$/i.test(head)) return head.slice(0, 7);
    return "";
  } catch {
    return "";
  }
}
