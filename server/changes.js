/**
 * changes —— Phase 1 文件改动审查的本地文件操作
 *
 *  - 检查点备份：工具执行前把目标文件原样复制到 workbench/backups/<runId>/
 *  - diff 采集：优先 git（工作区干净时），否则用检查点备份与当前文件对比
 *  - 回滚：hash 校验 + 二次备份 + 只允许恢复记录的 path
 *
 * 纯本地 IO，不调用任何模型；错误统一返回结构化结果。
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  buildNewFileDiff,
  getFileDiff,
  getRepoInfo,
  getStatus,
  parseUnifiedDiff,
  toRepoRelPath,
  truncateDiff,
} from "./git.js";

export const MAX_BACKUP_BYTES = 1024 * 1024;       // 超过 1MB 不备份、不生成 diff
export const MAX_CHANGE_DIFF_BYTES = 128 * 1024;   // 状态里保存的 diff 上限
const BINARY_SNIFF_BYTES = 8000;
const GIT_TIMEOUT_MS = 8000;
const GIT_MAX_BUFFER = 8 * 1024 * 1024;

const sha1 = (s) => createHash("sha1").update(String(s)).digest("hex");
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

export const changeIdForPath = (absPath) => `chg-${sha1(absPath).slice(0, 10)}`;
export const checkpointIdForPath = (absPath) => `cp-${sha1(absPath).slice(0, 10)}`;

const toPosix = (p) => String(p).split(sep).join("/");

/** 相对 cwd 的展示路径；在 cwd 外则返回绝对路径 */
export function relPathOf(cwd, absPath) {
  const abs = resolve(absPath);
  if (!cwd) return toPosix(abs);
  const rel = relative(resolve(cwd), abs);
  if (!rel || rel === ".." || rel.startsWith(".." + sep) || rel.startsWith("../") || isAbsolute(rel)) return toPosix(abs);
  return toPosix(rel);
}

const sniffBinary = (buf) => {
  const n = Math.min(buf.length, BINARY_SNIFF_BYTES);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
};

const isInsideDir = (root, file) => {
  const rel = relative(resolve(root), resolve(file));
  return !!rel && rel !== ".." && !rel.startsWith(".." + sep) && !rel.startsWith("../") && !isAbsolute(rel);
};

/** 探测文件当前状态（不超过 maxBytes 时顺带计算 hash 与二进制标记） */
export function probeFile(absPath, { maxBytes = MAX_BACKUP_BYTES } = {}) {
  const out = { exists: false, isFile: false, size: 0, binary: false, tooLarge: false, hash: null, error: null };
  let st;
  try {
    st = statSync(absPath);
  } catch (e) {
    if (e && e.code !== "ENOENT") out.error = String(e.message || e);
    return out;
  }
  out.exists = true;
  if (!st.isFile()) {
    out.error = st.isDirectory() ? "is-directory" : "not-regular-file";
    return out;
  }
  out.isFile = true;
  out.size = st.size;
  if (st.size > maxBytes) {
    out.tooLarge = true;
    return out;
  }
  try {
    const buf = readFileSync(absPath);
    out.hash = sha256(buf);
    out.binary = sniffBinary(buf);
  } catch (e) {
    out.error = String(e.message || e);
  }
  return out;
}

/**
 * 为工具执行前的文件创建检查点。
 * 二进制 / 超过 maxBytes 的文件不备份，只记录元信息（existed/size/binary/tooLarge）。
 */
export function createCheckpoint({ backupDir, path: absPath, relPath = null, maxBytes = MAX_BACKUP_BYTES, now = Date.now() }) {
  const abs = resolve(absPath);
  const probe = probeFile(abs, { maxBytes });
  const cp = {
    id: checkpointIdForPath(abs),
    path: abs,
    relPath,
    existed: !!(probe.exists && probe.isFile),
    backupFile: null,
    size: probe.size || 0,
    hash: probe.hash || null,
    binary: !!probe.binary,
    tooLarge: !!probe.tooLarge,
    createdAt: now,
    error: probe.error || null,
  };
  if (!cp.existed || cp.binary || cp.tooLarge || cp.error) return cp;
  try {
    mkdirSync(backupDir, { recursive: true });
    const dest = join(backupDir, `${cp.id}.bak`);
    copyFileSync(abs, dest);
    cp.backupFile = dest;
  } catch (e) {
    cp.error = `备份失败: ${e.message || e}`;
    cp.backupFile = null;
  }
  return cp;
}

const splitLines = (text) => {
  const s = String(text ?? "");
  if (s === "") return [];
  return s.replace(/\n$/, "").split(/\r?\n/);
};

function buildDeletedFileDiff(relPath, content) {
  const lines = splitLines(content);
  const header = [
    `diff --git a/${relPath} b/${relPath}`,
    "deleted file mode 100644",
    `--- a/${relPath}`,
    "+++ /dev/null",
  ];
  if (!lines.length) {
    header.push("@@ -0,0 +0,0 @@");
    return header.join("\n") + "\n";
  }
  return [...header, `@@ -1,${lines.length} +0,0 @@`, ...lines.map((l) => `-${l}`)].join("\n") + "\n";
}

function rewriteNoIndexDiff(raw, relPath) {
  const lines = String(raw || "").split(/\r?\n/);
  const firstHunk = lines.findIndex((l) => l.startsWith("@@"));
  if (firstHunk < 0) return "";
  const hunks = lines.slice(firstHunk).join("\n");
  return `diff --git a/${relPath} b/${relPath}\n--- a/${relPath}\n+++ b/${relPath}\n${hunks}${hunks.endsWith("\n") ? "" : "\n"}`;
}

function naiveUnifiedDiff(relPath, oldText, newText) {
  if (oldText === newText) return "";
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);
  const oh = oldLines.length ? `-1,${oldLines.length}` : "-0,0";
  const nh = newLines.length ? `+1,${newLines.length}` : "+0,0";
  return [
    `diff --git a/${relPath} b/${relPath}`,
    `--- a/${relPath}`,
    `+++ b/${relPath}`,
    `@@ ${oh} ${nh} @@`,
    ...oldLines.map((l) => `-${l}`),
    ...newLines.map((l) => `+${l}`),
  ].join("\n") + "\n";
}

function runNoIndexDiff(backupFile, currentPath) {
  try {
    const res = spawnSync(
      "git",
      ["diff", "--no-index", "--no-color", "--unified=3", "--", backupFile, currentPath],
      {
        encoding: "utf8",
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER,
        windowsHide: true,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" },
      },
    );
    if (res.error) return { ok: false, error: String(res.error.message || res.error) };
    if (res.status === 0) return { ok: true, stdout: "" };
    if (res.status === 1) return { ok: true, stdout: res.stdout || "" };
    return { ok: false, error: (res.stderr || "").trim() || `git diff exited with ${res.status}` };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

const emptyDiff = (extra = {}) => ({
  unified: "",
  additions: 0,
  deletions: 0,
  truncated: false,
  binary: false,
  tooLarge: false,
  error: null,
  ...extra,
});

/**
 * 用检查点备份与当前文件对比生成 diff（不依赖 git 仓库；git no-index 仅用于生成更漂亮的 hunk）
 */
export function diffAgainstCheckpoint({ relPath, checkpoint, currentPath, currentMeta, maxDiffBytes = MAX_CHANGE_DIFF_BYTES }) {
  const cp = checkpoint;
  const cur = currentMeta || probeFile(currentPath);
  if (!cp) return emptyDiff({ error: "no-checkpoint", source: "none" });
  if (cp.binary || cp.tooLarge || cur.binary || cur.tooLarge) {
    return emptyDiff({
      binary: !!(cp.binary || cur.binary),
      tooLarge: !!(cp.tooLarge || cur.tooLarge),
      source: "metadata",
    });
  }
  let unified = "";
  if (!cp.existed) {
    if (!cur.isFile) return emptyDiff({ source: "checkpoint" });
    try {
      unified = buildNewFileDiff(relPath, readFileSync(currentPath, "utf8"));
    } catch (e) {
      return emptyDiff({ error: String(e.message || e), source: "checkpoint" });
    }
  } else {
    if (!cp.backupFile || !existsSync(cp.backupFile)) {
      return emptyDiff({ error: "no-backup", source: "checkpoint" });
    }
    if (!cur.isFile) {
      try {
        unified = buildDeletedFileDiff(relPath, readFileSync(cp.backupFile, "utf8"));
      } catch (e) {
        return emptyDiff({ error: String(e.message || e), source: "checkpoint" });
      }
    } else if (cp.hash && cur.hash && cp.hash === cur.hash) {
      unified = "";
    } else {
      const r = runNoIndexDiff(cp.backupFile, currentPath);
      if (r.ok) {
        unified = r.stdout ? rewriteNoIndexDiff(r.stdout, relPath) : "";
      } else {
        try {
          const oldText = readFileSync(cp.backupFile, "utf8");
          const newText = readFileSync(currentPath, "utf8");
          unified = naiveUnifiedDiff(relPath, oldText, newText);
        } catch (e) {
          return emptyDiff({ error: String(e.message || e), source: "checkpoint" });
        }
      }
    }
  }
  const parsed = parseUnifiedDiff(unified);
  if (parsed.binary) return emptyDiff({ binary: true, source: "checkpoint" });
  const cut = truncateDiff(unified, maxDiffBytes);
  return {
    unified: cut.unified,
    additions: parsed.additions,
    deletions: parsed.deletions,
    truncated: cut.truncated,
    binary: false,
    tooLarge: false,
    error: null,
    source: "checkpoint",
  };
}

const isDirtyAtBaseline = (baseline, absPath) => {
  if (!baseline || !baseline.isRepo || !baseline.root) return false;
  const rel = toRepoRelPath(baseline.root, absPath, null);
  if (!rel) return false;
  return Array.isArray(baseline.dirty) && baseline.dirty.includes(rel);
};

const checkpointDiffers = (cp, cur) => {
  if (!cp) return false;
  const curExists = !!cur.isFile;
  if (!!cp.existed !== curExists) return true;
  if (!cp.existed && !curExists) return false;
  if (cp.hash && cur.hash) return cp.hash !== cur.hash;
  return true;
};

/**
 * 采集单个改动的最新 diff 与运行后文件指纹（用于 stale 校验）。
 * 返回值适合直接合并进 change 对象。
 */
export function collectChangeDiff({
  cwd,
  change,
  checkpoint = null,
  baseline = null,
  maxFileBytes = MAX_BACKUP_BYTES,
  maxDiffBytes = MAX_CHANGE_DIFF_BYTES,
  now = Date.now(),
}) {
  const abs = change.path;
  const cur = probeFile(abs, { maxBytes: maxFileBytes });
  const relPath = change.relPath || relPathOf(cwd, abs);
  const out = {
    diff: null,
    afterHash: cur.exists && cur.isFile ? cur.hash || null : null,
    afterExists: !!(cur.exists && cur.isFile),
    afterSize: cur.exists && cur.isFile ? cur.size : 0,
    diffAt: now,
    error: null,
  };

  const binary = !!cur.binary || !!checkpoint?.binary;
  const tooLarge = !!cur.tooLarge || !!checkpoint?.tooLarge;
  if (binary || tooLarge) {
    out.diff = emptyDiff({
      binary,
      tooLarge,
      error: cur.error && !cur.error.includes("directory") ? cur.error : null,
      source: "metadata",
    });
    out.error = out.diff.error;
    return out;
  }

  const baselineFiltered = isDirtyAtBaseline(baseline, abs);
  let res = null;

  // 档 A：git 仓库且该文件在 Run 开始时是干净的，优先用 git diff
  if (baseline && baseline.isRepo && !baselineFiltered) {
    try {
      const g = getFileDiff(cwd, abs, { repoRoot: baseline.root, maxFileBytes, maxDiffBytes });
      const cpDiffers = checkpointDiffers(checkpoint, cur);
      if (!g.error && (g.unified || !cpDiffers)) {
        res = {
          unified: g.unified || "",
          additions: g.additions || 0,
          deletions: g.deletions || 0,
          truncated: !!g.truncated,
          binary: !!g.binary,
          tooLarge: !!g.tooLarge,
          error: null,
          source: "git",
          baselineFiltered: false,
        };
      }
    } catch {
      res = null;
    }
  }

  // 档 B：检查点备份对比（非 git、仓库外，或工作区原本就有未提交改动）
  if (!res) {
    try {
      res = diffAgainstCheckpoint({ relPath, checkpoint, currentPath: abs, currentMeta: cur, maxDiffBytes });
      res.baselineFiltered = baselineFiltered;
    } catch (e) {
      const msg = String(e?.message || e);
      res = emptyDiff({ error: msg, source: "error", baselineFiltered });
    }
  }

  out.diff = res;
  if (res.error) out.error = res.error;
  return out;
}

/** 取当前仓库状态作为 Run 基线（HEAD + 已存在的未提交改动清单） */
export function captureBaselineSnapshot(cwd) {
  const at = Date.now();
  try {
    const info = getRepoInfo(cwd);
    if (!info.isRepo) {
      return { isRepo: false, root: null, head: null, dirty: [], dirtyTruncated: false, at, reason: info.reason || null, error: info.error || null };
    }
    const st = getStatus(info.root);
    const dirty = st.entries.map((e) => e.path);
    return {
      isRepo: true,
      root: info.root,
      head: info.head || null,
      dirty: dirty.slice(0, 2000),
      dirtyTruncated: dirty.length > 2000,
      at,
      error: st.error || null,
    };
  } catch (e) {
    return { isRepo: false, root: null, head: null, dirty: [], dirtyTruncated: false, at, error: String(e?.message || e) };
  }
}

/** 回滚前把当前文件再备份一份（rollback-<ts>-<id>.bak），防止二次误操作 */
export function backupCurrentForRollback({ backupDir, targetPath, now = Date.now() }) {
  try {
    const st = statSync(targetPath);
    if (!st.isFile()) return { ok: false, file: null, error: "not-regular-file" };
    mkdirSync(backupDir, { recursive: true });
    const dest = join(backupDir, `rollback-${now}-${sha1(targetPath).slice(0, 6)}.bak`);
    copyFileSync(targetPath, dest);
    return { ok: true, file: dest, error: null };
  } catch (e) {
    if (e && e.code === "ENOENT") return { ok: true, file: null, error: null };
    return { ok: false, file: null, error: String(e?.message || e) };
  }
}

/** 按检查点恢复文件 / 删除运行中新建的文件；路径边界与备份目录安全校验 */
export function restoreCheckpoint({ checkpoint, targetPath, backupDir, now = Date.now() }) {
  const cp = checkpoint;
  if (!cp) return { ok: false, reason: "no-checkpoint" };
  if (cp.binary) return { ok: false, reason: "binary" };
  if (cp.tooLarge) return { ok: false, reason: "too-large" };
  if (cp.error) return { ok: false, reason: "checkpoint-error", error: cp.error };

  const abs = resolve(targetPath);
  // 只允许针对记录过的绝对路径；且目标不能在备份目录内
  if (!isAbsolute(targetPath) || abs !== resolve(cp.path)) return { ok: false, reason: "path-mismatch" };
  if (isInsideDir(backupDir, abs)) return { ok: false, reason: "unsafe-target" };

  try {
    if (cp.existed) {
      if (!cp.backupFile || !existsSync(cp.backupFile)) return { ok: false, reason: "no-backup" };
      if (!isInsideDir(backupDir, cp.backupFile)) return { ok: false, reason: "unsafe-backup" };
      mkdirSync(dirname(abs), { recursive: true });
      copyFileSync(cp.backupFile, abs);
      return { ok: true, reason: null, restored: "content", at: now };
    }
    if (existsSync(abs)) {
      const st = statSync(abs);
      if (!st.isFile()) return { ok: false, reason: "is-directory" };
      unlinkSync(abs);
      return { ok: true, reason: null, restored: "deleted", at: now };
    }
    return { ok: true, reason: null, restored: "absent", at: now };
  } catch (e) {
    return { ok: false, reason: "error", error: String(e?.message || e) };
  }
}
