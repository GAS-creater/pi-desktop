/**
 * JSON 文件安全写入：读备份 / 原子替换 / 权限控制。
 * 用于 auth.json、models.json、balance.json 等凭据类文件。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, chmodSync, readdirSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export function readJsonFile(file, fallback = null) {
  try {
    if (!existsSync(file)) return fallback;
    return JSON.parse(String(readFileSync(file, "utf8")).replace(/^\uFEFF/, ""));
  } catch {
    return fallback;
  }
}

/** 只保留最近 keep 份 .bak-* 备份，避免含明文 Key 的备份无限堆积 */
export function pruneBackups(file, keep = 3) {
  const n = Number(keep);
  if (!Number.isFinite(n) || n <= 0) return;
  const dir = dirname(file);
  const prefix = `${basename(file)}.bak-`;
  let names = [];
  try { names = readdirSync(dir); } catch { return; }
  const list = names
    .filter((name) => name.startsWith(prefix))
    .map((name) => {
      const tail = name.slice(prefix.length);
      const ts = parseInt(tail, 10);
      return { name, ts: Number.isFinite(ts) ? ts : 0 };
    })
    .sort((a, b) => b.ts - a.ts || b.name.localeCompare(a.name));
  for (const item of list.slice(n)) {
    try { unlinkSync(join(dir, item.name)); } catch {}
  }
}

/**
 * 原子写 JSON：先备份旧文件（.bak-时间戳），再写临时文件 rename 覆盖。
 * 写坏不覆盖原文件；mode 默认 0600（凭据文件）。
 * keepBackups 默认 3，只保留最近几份备份。
 */
export function writeJsonAtomic(file, obj, { backup = true, mode = 0o600, keepBackups = 3 } = {}) {
  mkdirSync(dirname(file), { recursive: true });
  let bak = "";
  if (backup && existsSync(file)) {
    const stamp = Date.now();
    bak = `${file}.bak-${stamp}`;
    let i = 1;
    while (existsSync(bak)) bak = `${file}.bak-${stamp}-${i++}`;
    copyFileSync(file, bak);
    try { chmodSync(bak, mode); } catch {}
  }
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", { encoding: "utf8", mode });
  try { chmodSync(tmp, mode); } catch {}
  renameSync(tmp, file);
  try { chmodSync(file, mode); } catch {}
  if (backup) pruneBackups(file, keepBackups);
  return { backup: bak, file };
}
