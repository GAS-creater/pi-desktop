#!/usr/bin/env node
/**
 * 版本号统一管理工具（唯一手改入口：仓库根 VERSION）
 *
 * 用法：
 *   node scripts/version.mjs            # 打印当前版本
 *   node scripts/version.mjs sync       # 按 VERSION 同步 package.json / package-lock.json / README / 启动说明
 *   node scripts/version.mjs check      # 校验各处版本与 VERSION 一致（发布前/测试用）
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const VERSION_FILE = join(ROOT, "VERSION");
const PKG_FILE = join(ROOT, "package.json");
const LOCK_FILE = join(ROOT, "package-lock.json");
const README_FILE = join(ROOT, "README.md");
const START_TXT = join(ROOT, "release", "启动说明.txt");

function readVersion() {
  const v = readFileSync(VERSION_FILE, "utf8").trim();
  if (!/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(v)) throw new Error(`VERSION 格式不合法: ${v}`);
  return v;
}

function replaceFirst(text, re, repl) {
  if (!re.test(text)) return text;
  return text.replace(re, repl);
}

function syncReadme(s, v) {
  // 状态行
  s = replaceFirst(s, /^> 状态：v[^\s]+ —— /m, `> 状态：v${v} —— `);
  // 最新版本小节标题与加粗摘要（只改第一个 = 当前版本）
  s = replaceFirst(s, /^## 已实现（v[^）]+）/m, `## 已实现（v${v}）`);
  s = replaceFirst(s, /^\*\*v[^\s]+ /m, `**v${v} `);
  // 当前安装包链接（只改第一个）
  s = replaceFirst(s, /（Windows 安装包已同步：`release\/pi-desktop-v[^`]+-win64\.zip`/, `（Windows 安装包已同步：\`release/pi-desktop-v${v}-win64.zip\``);
  // 下载区链接
  s = replaceFirst(s, /https:\/\/github\.com\/GAS-creater\/pi-desktop\/raw\/main\/release\/pi-desktop-v[^\s]+-win64\.zip/, `https://github.com/GAS-creater/pi-desktop/raw/main/release/pi-desktop-v${v}-win64.zip`);
  return s;
}

function syncStartTxt(s, v) {
  s = replaceFirst(s, /^pi desktop v[^\s]+ /m, `pi desktop v${v} `);
  s = replaceFirst(s, /^v[^\s]+ 更新摘要$/m, `v${v} 更新摘要`);
  return s;
}

function sync() {
  const v = readVersion();
  const pkg = JSON.parse(readFileSync(PKG_FILE, "utf8"));
  pkg.version = v;
  writeFileSync(PKG_FILE, JSON.stringify(pkg, null, 2) + "\n", "utf8");
  if (existsSync(LOCK_FILE)) {
    const lock = JSON.parse(readFileSync(LOCK_FILE, "utf8"));
    lock.version = v;
    if (lock.packages && lock.packages[""] && typeof lock.packages[""] === "object") lock.packages[""].version = v;
    writeFileSync(LOCK_FILE, JSON.stringify(lock, null, 2) + "\n", "utf8");
  }
  if (existsSync(README_FILE)) {
    const s = syncReadme(readFileSync(README_FILE, "utf8"), v);
    writeFileSync(README_FILE, s, "utf8");
  }
  if (existsSync(START_TXT)) {
    const s = syncStartTxt(readFileSync(START_TXT, "utf8"), v);
    writeFileSync(START_TXT, s, "utf8");
  }
  console.log(`已同步版本号 -> v${v}（package.json / package-lock.json / README.md / 启动说明.txt）`);
}

function check() {
  const v = readVersion();
  const errors = [];
  const pkg = JSON.parse(readFileSync(PKG_FILE, "utf8"));
  if (pkg.version !== v) errors.push(`package.json=${pkg.version} != ${v}`);
  if (existsSync(LOCK_FILE)) {
    const lock = JSON.parse(readFileSync(LOCK_FILE, "utf8"));
    if (lock.version !== v) errors.push(`package-lock.json=${lock.version} != ${v}`);
    if (lock.packages?.[""]?.version && lock.packages[""].version !== v) errors.push(`package-lock root=${lock.packages[""].version} != ${v}`);
  }
  if (existsSync(README_FILE)) {
    const s = readFileSync(README_FILE, "utf8");
    if (!s.includes(`> 状态：v${v} —— `)) errors.push("README 状态行未同步");
    if (!s.includes(`## 已实现（v${v}）`)) errors.push("README 最新版本标题未同步");
    if (!s.includes(`release/pi-desktop-v${v}-win64.zip`)) errors.push("README 安装包链接未同步");
  }
  if (existsSync(START_TXT)) {
    const s = readFileSync(START_TXT, "utf8");
    if (!s.startsWith(`pi desktop v${v} `)) errors.push("启动说明首行未同步");
    if (!s.includes(`v${v} 更新摘要`)) errors.push("启动说明更新摘要未同步");
  }
  const zip = `release/pi-desktop-v${v}-win64.zip`;
  if (!existsSync(join(ROOT, zip))) errors.push(`缺少安装包 ${zip}`);
  const html = readFileSync(join(ROOT, "web", "index.html"), "utf8");
  if (new RegExp(`v\\d+\\.\\d+\\.\\d+`).test(html)) errors.push("web/index.html 不应硬编码版本号");
  const serverIndex = readFileSync(join(ROOT, "server", "index.js"), "utf8");
  if (!serverIndex.includes('from "./version.js"')) errors.push("server/index.js 未使用统一版本模块");
  const appPy = readFileSync(join(ROOT, "desktop", "app.py"), "utf8");
  if (new RegExp(`["']${v.replace(/\./g, "\\.")}["']`).test(appPy)) errors.push("desktop/app.py 不应硬编码当前版本号");
  if (errors.length) {
    console.error("版本号检查失败：\n - " + errors.join("\n - "));
    process.exit(1);
  }
  console.log(`版本号统一检查通过 v${v}`);
}

const cmd = process.argv[2] || "show";
if (cmd === "show") console.log(readVersion());
else if (cmd === "sync") sync();
else if (cmd === "check") check();
else {
  console.error(`未知命令: ${cmd}（可用: show / sync / check）`);
  process.exit(1);
}
