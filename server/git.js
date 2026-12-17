/**
 * git —— 本地 git 只读探测：仓库检测 / status / unified diff / numstat
 *
 * 供 workbench Phase 1 文件改动审查与回滚使用。
 * 纯本地 IO，不调用任何模型；所有函数失败时返回降级结果（带 error），不抛异常。
 * 解析类函数（parse* / truncateDiff / toRepoRelPath）为纯函数，便于单独测试。
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

export const DEFAULT_MAX_FILE_BYTES = 1024 * 1024;
export const DEFAULT_MAX_DIFF_BYTES = 256 * 1024;
const GIT_TIMEOUT_MS = 8000;
const GIT_MAX_BUFFER = 8 * 1024 * 1024;
const BINARY_SNIFF_BYTES = 8000;

const toPosix = (p) => String(p).split(sep).join("/");

/** 跑一条 git 命令，失败（含超时 / 非零退出）不抛异常，返回统一结构 */
function git(cwd, args, { timeout = GIT_TIMEOUT_MS, maxBuffer = GIT_MAX_BUFFER } = {}) {
  try {
    const res = spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout,
      maxBuffer,
      windowsHide: true,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" },
    });
    if (res.error) {
      return {
        ok: false,
        status: null,
        code: res.error.code || null,
        stdout: "",
        stderr: String(res.error.message || res.error),
      };
    }
    const stdout = res.stdout || "";
    const stderr = res.stderr || "";
    return {
      ok: res.status === 0,
      status: res.status,
      code: null,
      stdout,
      stderr,
      error: res.status === 0 ? null : stderr.trim() || `git exited with ${res.status}`,
    };
  } catch (err) {
    return { ok: false, status: null, code: null, stdout: "", stderr: String(err?.message || err), error: String(err?.message || err) };
  }
}

/** 目录不存在时向上找到最近的已存在目录；文件路径则取其所在目录 */
function nearestExistingDir(dir) {
  let cur = resolve(dir);
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) return cur;
    cur = parent;
  }
  try {
    if (!statSync(cur).isDirectory()) cur = dirname(cur);
  } catch {}
  return cur;
}

/** 检测目录（或其父级）是否在 git 仓库内 */
export function isGitRepo(dir) {
  if (!dir || typeof dir !== "string") {
    return { isRepo: false, root: null, reason: "invalid-path", error: "invalid path" };
  }
  const start = nearestExistingDir(dir);
  const res = git(start, ["rev-parse", "--show-toplevel"]);
  if (res.ok) {
    const top = res.stdout.trim();
    if (top) return { isRepo: true, root: resolve(top), reason: null, error: null };
  }
  const reason = res.code === "ENOENT" ? "git-unavailable" : "not-a-repo";
  return { isRepo: false, root: null, reason, error: res.error || null };
}

/** 当前 HEAD commit；空仓库（还没有提交）返回 null */
export function getHead(dir) {
  const info = isGitRepo(dir);
  if (!info.isRepo) return { isRepo: false, root: null, head: null, error: info.error };
  const res = git(info.root, ["rev-parse", "--verify", "HEAD"]);
  // 空仓库还没有提交，rev-parse 会失败，不算错误
  return {
    isRepo: true,
    root: info.root,
    head: res.ok ? res.stdout.trim() : null,
  };
}

/** 仓库检测 + HEAD + 仓库根，供 Run 开始时记录基线 */
export function getRepoInfo(dir) {
  const info = isGitRepo(dir);
  if (!info.isRepo) return { isRepo: false, root: null, head: null, reason: info.reason, error: info.error };
  const headRes = git(info.root, ["rev-parse", "--verify", "HEAD"]);
  return {
    isRepo: true,
    root: info.root,
    head: headRes.ok ? headRes.stdout.trim() : null,
    reason: null,
    error: null,
  };
}

/**
 * 解析 `git status --porcelain=v1 -z` 输出
 * 返回 [{ path, origPath, index, worktree, code, staged, unstaged, untracked, ignored }]
 */
export function parsePorcelainZ(input) {
  const tokens = String(input ?? "").split("\0");
  const entries = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token || token.length < 4) continue;
    const x = token[0];
    const y = token[1];
    const path = token.slice(3);
    let origPath = null;
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      const next = tokens[i + 1];
      if (next) {
        origPath = next;
        i++;
      }
    }
    const untracked = x === "?" && y === "?";
    const ignored = x === "!" && y === "!";
    entries.push({
      path,
      relPath: path,
      origPath,
      index: x,
      worktree: y,
      code: `${x}${y}`,
      staged: !untracked && !ignored && x !== " ",
      unstaged: !untracked && !ignored && y !== " ",
      untracked,
      ignored,
    });
  }
  return entries;
}

/** 获取工作区状态（含未跟踪文件，路径相对仓库根） */
export function getStatus(dir, { includeUntracked = true, untrackedAll = true } = {}) {
  const info = isGitRepo(dir);
  if (!info.isRepo) return { isRepo: false, root: null, entries: [], reason: info.reason, error: info.error };
  const args = ["status", "--porcelain=v1", "-z"];
  if (!includeUntracked) args.push("--untracked-files=no");
  else if (untrackedAll) args.push("--untracked-files=all");
  const res = git(info.root, args);
  if (res.error) {
    return { isRepo: true, root: info.root, entries: [], reason: null, error: res.error };
  }
  return { isRepo: true, root: info.root, entries: parsePorcelainZ(res.stdout), reason: null, error: null };
}

/** 解析 `git diff --numstat -z` 输出；二进制文件 additions/deletions 为 null */
export function parseNumstat(input) {
  const tokens = String(input ?? "").split("\0");
  const stats = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;
    const m = /^(\d+|-)\t(\d+|-)\t(.*)$/.exec(token);
    if (!m) continue;
    const [, addRaw, delRaw, pathRaw] = m;
    let path = pathRaw;
    let origPath = null;
    if (!path) {
      // 改名 / 复制：路径被拆成 old\0new\0
      const a = tokens[i + 1];
      const b = tokens[i + 2];
      if (a === undefined || b === undefined) continue;
      origPath = a;
      path = b;
      i += 2;
    }
    const binary = addRaw === "-" || delRaw === "-";
    stats.push({
      path,
      relPath: path,
      origPath,
      additions: binary ? null : Number(addRaw),
      deletions: binary ? null : Number(delRaw),
      binary,
    });
  }
  return stats;
}

/** 获取指定路径（或整个仓库）的 numstat 增删行数 */
export function getNumstat(dir, paths = null, { repoRoot, staged = false, base = null, timeout } = {}) {
  const root = repoRoot || isGitRepo(dir).root;
  if (!root) return { isRepo: false, root: null, stats: [], error: null };
  const args = ["diff", "--numstat", "-z", "--no-ext-diff"];
  if (staged) args.push("--cached");
  if (base) args.push(String(base));
  const rels = (Array.isArray(paths) ? paths : paths == null ? null : [paths])
    ?.map((p) => toRepoRelPath(root, p, dir))
    .filter(Boolean);
  if (rels && rels.length) args.push("--", ...rels);
  const res = git(root, args, { timeout });
  if (res.error) return { isRepo: true, root, stats: [], error: res.error };
  return { isRepo: true, root, stats: parseNumstat(res.stdout), error: null };
}

/**
 * 解析 unified diff：统计 +/- 行数、检测二进制
 * 只在 hunk 内计数，避免把头部 `+++` / `---` 当成增删行。
 */
export function parseUnifiedDiff(unified) {
  const text = String(unified ?? "");
  let additions = 0;
  let deletions = 0;
  let binary = false;
  let inHunk = false;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("diff --git ") || line.startsWith("diff --no-index ")) {
      inHunk = false;
      continue;
    }
    if (line.startsWith("@@ ")) {
      inHunk = true;
      continue;
    }
    if (line.startsWith("Binary files ") && line.endsWith(" differ")) {
      binary = true;
      continue;
    }
    if (line === "GIT binary patch" || line === "Binary file added" || line.startsWith("Binary file ")) {
      binary = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("+")) additions++;
    else if (line.startsWith("-")) deletions++;
  }
  return { additions, deletions, binary };
}

/** 按字节截断 diff 文本，尽量保留完整行 */
export function truncateDiff(unified, maxBytes = DEFAULT_MAX_DIFF_BYTES) {
  const text = String(unified ?? "");
  if (!(maxBytes > 0)) return { unified: text, truncated: false };
  const size = Buffer.byteLength(text, "utf8");
  if (size <= maxBytes) return { unified: text, truncated: false };
  let out = Buffer.from(text, "utf8").subarray(0, maxBytes).toString("utf8");
  out = out.replace(/\uFFFD+$/, "");
  const lastNl = out.lastIndexOf("\n");
  if (lastNl > 0) out = out.slice(0, lastNl + 1);
  out += "\n... [diff truncated] ...\n";
  return { unified: out, truncated: true };
}

/** 把绝对/相对路径转成相对仓库根的 POSIX 路径；越界（仓库外）返回 null */
export function toRepoRelPath(root, filePath, cwd) {
  if (!root || !filePath) return null;
  const abs = isAbsolute(filePath) ? resolve(filePath) : resolve(cwd || root, filePath);
  const rel = relative(resolve(root), abs);
  if (!rel || rel === ".." || rel.startsWith(".." + sep) || rel.startsWith("../") || isAbsolute(rel)) return null;
  return toPosix(rel);
}

const sniffBinary = (buf) => {
  const n = Math.min(buf.length, BINARY_SNIFF_BYTES);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
};

/** 手工构建「新文件」unified diff（用于未跟踪文件 / 非 git 对比前的兜底） */
export function buildNewFileDiff(relPath, content) {
  const text = String(content ?? "");
  const hasTrailingNewline = text.endsWith("\n");
  const lines = text === "" ? [] : text.replace(/\n$/, "").split("\n");
  const header = [
    `diff --git a/${relPath} b/${relPath}`,
    "new file mode 100644",
    "--- /dev/null",
    `+++ b/${relPath}`,
  ];
  if (lines.length === 0) {
    header.push("@@ -0,0 +0,0 @@");
    return header.join("\n") + "\n";
  }
  const body = lines.map((l) => `+${l}`);
  const hunk = `@@ -0,0 +1,${lines.length} @@`;
  return [...header, hunk, ...body].join("\n") + (hasTrailingNewline ? "\n" : "\n\\ No newline at end of file\n");
}

/**
 * 采集单个文件的 diff（git 仓库内）。
 * 未跟踪文件用 new-file diff 兜底；超过 maxFileBytes 只返回元信息不生成 diff。
 * 所有失败路径都返回结构化结果 + error，不抛异常。
 */
export function getFileDiff(dir, filePath, options = {}) {
  const {
    repoRoot = null,
    staged = false,
    base = null,
    unifiedContext = 3,
    maxFileBytes = DEFAULT_MAX_FILE_BYTES,
    maxDiffBytes = DEFAULT_MAX_DIFF_BYTES,
    timeout,
  } = options;

  const abs = isAbsolute(filePath) ? resolve(filePath) : resolve(dir || process.cwd(), filePath);
  const baseResult = {
    path: abs,
    relPath: null,
    repoRoot: null,
    isGit: false,
    staged: !!staged,
    base: base || null,
    unified: "",
    additions: 0,
    deletions: 0,
    binary: false,
    truncated: false,
    tooLarge: false,
    size: null,
    exists: false,
    error: null,
  };

  let stat = null;
  try {
    stat = statSync(abs);
    baseResult.exists = true;
    baseResult.size = stat.size;
  } catch {
    stat = null;
  }
  if (stat && stat.isDirectory()) {
    return { ...baseResult, error: "is-directory" };
  }

  const root = repoRoot || isGitRepo(dir || process.cwd()).root || isGitRepo(existsSync(abs) ? abs : dirname(abs)).root;
  if (!root) return { ...baseResult, error: "not-a-git-repo" };
  const relPath = toRepoRelPath(root, abs, dir);
  if (!relPath) return { ...baseResult, repoRoot: null, error: "outside-repo" };
  baseResult.relPath = relPath;
  baseResult.repoRoot = resolve(root);
  baseResult.isGit = true;

  if (stat && stat.size > maxFileBytes) {
    return { ...baseResult, tooLarge: true, truncated: true };
  }

  // 是否已被 git 跟踪
  const trackedRes = git(root, ["ls-files", "--error-unmatch", "--", relPath], { timeout });
  const tracked = trackedRes.ok;

  let diffText = "";
  if (!tracked && !base && !staged) {
    // 未跟踪的新文件：git diff 看不到，直接构建 new-file diff
    if (!stat) return baseResult; // 不存在的未跟踪文件
    try {
      const buf = readFileSync(abs);
      if (sniffBinary(buf)) {
        return { ...baseResult, binary: true, unified: "" };
      }
      diffText = buildNewFileDiff(relPath, buf.toString("utf8"));
    } catch (err) {
      return { ...baseResult, error: String(err?.message || err) };
    }
  } else {
    const ctx = Number(unifiedContext);
    const context = Number.isFinite(ctx) ? Math.max(0, Math.floor(ctx)) : 3;
    const args = ["diff", "--no-ext-diff", "--no-color", `--unified=${context}`];
    if (staged) args.push("--cached");
    if (base) args.push(String(base));
    args.push("--", relPath);
    const res = git(root, args, { timeout });
    if (res.error) return { ...baseResult, error: res.error };
    diffText = res.stdout;
  }

  const parsed = parseUnifiedDiff(diffText);
  if (parsed.binary) {
    return { ...baseResult, binary: true, unified: "" };
  }
  const cut = truncateDiff(diffText, maxDiffBytes);
  return {
    ...baseResult,
    unified: cut.unified,
    additions: parsed.additions,
    deletions: parsed.deletions,
    binary: false,
    truncated: cut.truncated,
  };
}
