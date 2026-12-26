/**
 * JSON 文件安全写入：读备份 / 原子替换 / 权限控制。
 * 用于 auth.json、models.json、balance.json 等凭据类文件。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, chmodSync } from "node:fs";
import { dirname } from "node:path";

export function readJsonFile(file, fallback = null) {
  try {
    if (!existsSync(file)) return fallback;
    return JSON.parse(String(readFileSync(file, "utf8")).replace(/^\uFEFF/, ""));
  } catch {
    return fallback;
  }
}

/**
 * 原子写 JSON：先备份旧文件（.bak-时间戳），再写临时文件 rename 覆盖。
 * 写坏不覆盖原文件；mode 默认 0600（凭据文件）。
 */
export function writeJsonAtomic(file, obj, { backup = true, mode = 0o600 } = {}) {
  mkdirSync(dirname(file), { recursive: true });
  let bak = "";
  if (backup && existsSync(file)) {
    bak = `${file}.bak-${Date.now()}`;
    copyFileSync(file, bak);
    try { chmodSync(bak, mode); } catch {}
  }
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", { encoding: "utf8", mode });
  try { chmodSync(tmp, mode); } catch {}
  renameSync(tmp, file);
  try { chmodSync(file, mode); } catch {}
  return { backup: bak, file };
}
