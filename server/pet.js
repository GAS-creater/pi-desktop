/**
 * 桌宠桥 —— WSL 侧控制 Windows 的 pi-pet（D:\pi-pet）。
 *
 * 桌宠是 Windows 原生进程（PowerShell + WinForms），这里通过三种方式联动：
 *  1. 读 state.json —— pi 扩展写，桌宠轮询（已有通道，只读）
 *  2. 起停 —— 启动 pet.ps1 / 写 quit.flag
 *  3. 皮肤 —— 读写 skins.json（桌宠启动时加载，换肤需重启）
 */
import { spawn, execFile } from "node:child_process";
import { readFileSync, writeFileSync, existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const IS_WSL = existsSync("/mnt/c/Windows");
const PS = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
const PS_WIN = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";

const STATE_DIR_WSL = process.env.PI_PET_DIR || "/mnt/d/pi-desktop/pet";
const STATE_DIR_WIN = STATE_DIR_WSL
  .replace(/^\/mnt\/([a-z])\/(.*)$/, (_m, d, rest) => `${d.toUpperCase()}:\\${rest.replace(/\//g, "\\")}`);
const petScriptWin = `${STATE_DIR_WIN}\\pet.ps1`;

const stateFile = join(STATE_DIR_WSL, "state.json");
const skinFile = join(STATE_DIR_WSL, "skins.json");
const quitFile = join(STATE_DIR_WSL, "quit.flag");
const skinsDir = join(STATE_DIR_WSL, "skins");

function ps(script, timeout = 8000) {
  return new Promise((resolve) => {
    execFile(PS, ["-NoProfile", "-NonInteractive", "-Command", script], { timeout }, (err, stdout) => {
      resolve((stdout || "").trim());
    });
  });
}

/** 桌宠当前状态（由 pi 扩展写入） */
export function petState() {
  let raw = {};
  try { raw = JSON.parse(readFileSync(stateFile, "utf8")); } catch {}
  let ageSec = null;
  if (raw.ts) ageSec = Math.round((Date.now() - raw.ts) / 1000);
  return { ...raw, ageSec };
}

/** 是否在运行（CIM 查命令行含 pet.ps1 的 powershell 进程） */
let runningCache = { at: 0, value: false };
export async function isPetRunning({ force = false } = {}) {
  if (!IS_WSL) return false;
  if (!force && Date.now() - runningCache.at < 15000) return runningCache.value;
  const out = await ps(
    "Get-CimInstance Win32_Process -Filter \"Name='powershell.exe'\" | Where-Object { $_.CommandLine -match 'pet\\.ps1' } | Measure-Object | Select-Object -ExpandProperty Count"
  );
  const value = parseInt(out, 10) > 0;
  runningCache = { at: Date.now(), value };
  return value;
}

/** 可用皮肤 + 当前皮肤 */
export function skins() {
  let list = [];
  try {
    list = readdirSync(skinsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => {
        const dir = join(skinsDir, d.name);
        let display = d.name;
        try {
          const info = JSON.parse(readFileSync(join(dir, "info.json"), "utf8"));
          if (info.displayName || info.name) display = info.displayName || info.name;
        } catch {}
        const frames = existsSync(join(dir, "frames"));
        return { id: d.name, name: display, frames };
      })
      .filter((s) => s.frames);
  } catch {}

  let current = null;
  try {
    const cfg = JSON.parse(readFileSync(skinFile, "utf8").replace(/^\uFEFF/, ""));
    current = cfg.skin || null;
  } catch {}
  return { current, list };
}

/** 启动桌宠（不阻塞 WSL 调用方） */
export async function startPet() {
  if (!IS_WSL) throw new Error("桌宠只能在 WSL 环境下启动");
  if (!existsSync(join(STATE_DIR_WSL, "pet.ps1"))) throw new Error(`找不到 ${join(STATE_DIR_WSL, "pet.ps1")}`);
  if (await isPetRunning({ force: true })) return { ok: true, already: true };
  try { rmSync(quitFile, { force: true }); } catch {}

  const args = [
    "-NoProfile", "-ExecutionPolicy", "Bypass",
    "-File", petScriptWin,
    "-StateDir", STATE_DIR_WIN,
  ];
  void args;
  // 用 PowerShell 的 Start-Process 拉起（子进程独立于本 Node 进程）
  // 坑：走 cmd /c start 时 WSL→Windows 的引号会被吃，空标题参数丢失，起始不了
  let spawnErr = null;
  const inner = `Start-Process -FilePath '${PS_WIN}' -WindowStyle Hidden -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','${petScriptWin}','-StateDir','${STATE_DIR_WIN}'`;
  const child = spawn(PS, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", inner], {
    cwd: "/mnt/c",
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.on("error", (e) => { spawnErr = e; });
  child.unref();

  // PowerShell + WinForms 冷启动要 2-5 秒，轮询而不是硬等
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, 700));
    if (spawnErr) throw new Error(`拉起桌宠失败: ${spawnErr.message}`);
    if (await isPetRunning({ force: true })) return { ok: true, already: false };
  }
  return { ok: false, already: false, error: "桌宠进程未起来（看 D:\\pi-pet\\pet.log）" };
}

/** 停止桌宠：写退出标记，pet.ps1 的 watcher 1s 内收到 */
export async function stopPet() {
  if (!IS_WSL) throw new Error("仅 WSL 可用");
  try { writeFileSync(quitFile, String(Date.now()), "utf8"); } catch (e) { throw new Error(`写退出标记失败: ${e.message}`); }
  for (let i = 0; i < 12; i++) {
    await new Promise((r) => setTimeout(r, 500));
    if (!(await isPetRunning({ force: true }))) return { ok: true };
  }
  return { ok: false, error: "桌宠 6 秒内未退出（可能卡在某个对话框）" };
}

/** 换肤（写 skins.json，需重启桌宠才生效） */
export async function setSkin(skinId) {
  const { list } = skins();
  if (!list.some((s) => s.id === skinId)) throw new Error(`没有皮肤: ${skinId}`);
  writeFileSync(skinFile, JSON.stringify({ skin: skinId }, null, 4), "utf8");
  return { ok: true, skin: skinId, note: "已写入，重启桌宠后生效" };
}

export async function restartPet() {
  await stopPet().catch(() => {});
  await new Promise((r) => setTimeout(r, 800));
  return startPet();
}



// ---------- 给 WebView 渲染桌宠用的帧接口 ----------
const PET_STATES = ["idle", "running-right", "running-left", "waving", "jumping", "failed", "waiting", "running", "review"];

export function skinFrames(skinId) {
  const dir = join(skinsDir, skinId, "frames");
  if (!existsSync(dir)) throw new Error(`皮肤没有 frames 目录: ${skinId}`);

  const states = {};
  for (const st of PET_STATES) {
    const stDir = join(dir, st);
    if (!existsSync(stDir)) continue;
    const files = readdirSync(stDir).filter((f) => /^frame_\d+\.png$/i.test(f)).sort();
    if (files.length) {
      states[st] = files.map((f) => `/api/asset/pet/${encodeURIComponent(skinId)}/${encodeURIComponent(st)}/${encodeURIComponent(f)}`);
    }
  }

  let display = skinId;
  try {
    const info = JSON.parse(readFileSync(join(skinsDir, skinId, "info.json"), "utf8"));
    display = info.displayName || info.name || skinId;
  } catch {}

  return { id: skinId, name: display, states };
}

export function petFramePath(skinId, state, file) {
  if (!/^[\w.-]+$/.test(skinId) || !/^[\w.-]+$/.test(state) || !/^frame_\d+\.png$/i.test(file)) {
    throw new Error("非法路径");
  }
  const p = join(skinsDir, skinId, "frames", state, file);
  if (!existsSync(p)) throw new Error("帧不存在");
  return p;
}
