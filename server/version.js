/**
 * 版本号单一来源：仓库根 VERSION 文件。
 * 环境变量 PI_DESK_VERSION_FILE 可覆盖（测试/打包用）。
 * 找不到 VERSION 时退回 package.json 的 version，仍不存在则返回 "0.0.0"。
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export function readAppVersion(root = ROOT) {
  const cands = [process.env.PI_DESK_VERSION_FILE, join(root, "VERSION")];
  for (const f of cands) {
    try {
      if (f && existsSync(f)) {
        const v = readFileSync(f, "utf8").trim();
        if (v) return v;
      }
    } catch {}
  }
  try {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    if (pkg && typeof pkg.version === "string" && pkg.version.trim()) return pkg.version.trim();
  } catch {}
  return "0.0.0";
}

export const APP_VERSION = readAppVersion();
