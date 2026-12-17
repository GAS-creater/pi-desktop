/**
 * 桌宠桥 —— WSL 侧控制 Windows 的 pi-pet（D:\pi-project\pi-desktop\pet）。
 *
 * 桌宠是 Windows 原生进程（PowerShell + WinForms），这里通过三种方式联动：
 *  1. 读 state.json —— pi 扩展写，桌宠轮询（已有通道，只读）
 *  2. 起停 —— 启动 pet.ps1 / 写 quit.flag
 *  3. 皮肤 —— 读写 skins.json（桌宠启动时加载，换肤需重启）
 */
import { spawn, execFile } from "node:child_process";
import { readFileSync, writeFileSync, appendFileSync, existsSync, readdirSync, rmSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import sharp from "sharp";

const IS_WSL = existsSync("/mnt/c/Windows");
const PS = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
const PS_WIN = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";

const STATE_DIR_WSL = process.env.PI_PET_DIR || "/mnt/d/pi-project/pi-desktop/pet";
const STATE_DIR_WIN = STATE_DIR_WSL
  .replace(/^\/mnt\/([a-z])\/(.*)$/, (_m, d, rest) => `${d.toUpperCase()}:\\${rest.replace(/\//g, "\\")}`);
const petScriptWin = `${STATE_DIR_WIN}\\pet.ps1`;

const stateFile = join(STATE_DIR_WSL, "state.json");
export const PET_STATE_FILE = stateFile;
const eventsFile = join(STATE_DIR_WSL, "pet.events.jsonl");
const skinFile = join(STATE_DIR_WSL, "skins.json");
const quitFile = join(STATE_DIR_WSL, "quit.flag");
const shellPidFile = join(STATE_DIR_WSL, "shell.pid");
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

/** 不吃 PowerShell 冷启动的同步缓存；没查过返回 null，别让首屏等 CIM */
export function cachedPetRunning() {
  return runningCache.at ? runningCache.value : null;
}

/** 热更新指令队列：追加一行 JSON，桌宠 400ms 内消费
 *  cmd: state(state,msg,ts?) | bubble(msg,secs?) | skin(skin) | reload | config */
export function sendPetEvent(ev) {
  const rec = { ...ev, ts: ev?.ts ?? Date.now() };
  appendFileSync(eventsFile, JSON.stringify(rec) + "\n", "utf8");
  return { ok: true, event: rec };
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
        return { id: d.name, name: display, frames, head: `/api/pet/skin-head/${encodeURIComponent(d.name)}` };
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

/** 壳（pi-desktop 窗口进程）的 pid。
 *
 * 壳启动时会把自己的 pid 写进 shell.pid（desktop/app.py write_shell_pid）。
 * 拉起桌宠时把这个 pid 作为 -ParentPid 传进去，于是：壳正常关窗 -> 写 quit.flag
 * （秒退），壳被强杀 / 崩溃 -> 桌宠的父进程看门狗 1s 内发现它没了，也自己退。
 * 先验证那 pid 还活着且确实是壳，避免旧文件把刚起来的桌宠判成“父进程已退”。
 */
async function shellPid() {
  let pid = 0;
  try { pid = parseInt(readFileSync(shellPidFile, "utf8").trim(), 10) || 0; } catch { return 0; }
  if (!pid) return 0;
  const name = (await ps(
    `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue).Name`
  )).trim();
  return /^(pythonw?|pi-desktop)(\.exe)?$/i.test(name) ? pid : 0;
}

/** pet.ps1 的启动参数（抽出来跟 shellPid 一起可单测） */
export function petStartArgs(parentPid = 0) {
  const args = [
    "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", petScriptWin,
    "-StateDir", STATE_DIR_WIN,
  ];
  if (parentPid) args.push("-ParentPid", String(parentPid));
  return args;
}

export { shellPid };

/** 启动桌宠（不阻塞 WSL 调用方） */
export async function startPet() {
  if (!IS_WSL) throw new Error("桌宠只能在 WSL 环境下启动");
  if (!existsSync(join(STATE_DIR_WSL, "pet.ps1"))) throw new Error(`找不到 ${join(STATE_DIR_WSL, "pet.ps1")}`);
  if (await isPetRunning({ force: true })) return { ok: true, already: true };
  try { rmSync(quitFile, { force: true }); } catch {}

  // 跟壳绑寿命：壳没了桌宠也走
  const parentPid = await shellPid();

  // 用 PowerShell 的 Start-Process 拉起（子进程独立于本 Node 进程）
  // 坑：走 cmd /c start 时 WSL→Windows 的引号会被吃，空标题参数丢失，起始不了
  let spawnErr = null;
  const inner = `Start-Process -FilePath '${PS_WIN}' -WindowStyle Hidden -ArgumentList ${petStartArgs(parentPid)
    .map((a) => `'${a}'`)
    .join(",")}`;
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
  return { ok: false, already: false, error: `桌宠进程未起来（看 ${STATE_DIR_WIN}\\pet.log）` };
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

/** 换肤：写 skins.json；桌宠运行中则追加 skin 事件热切换，无需重启 */
export async function setSkin(skinId) {
  const { list } = skins();
  if (!list.some((s) => s.id === skinId)) throw new Error(`没有皮肤: ${skinId}`);
  writeFileSync(skinFile, JSON.stringify({ skin: skinId }, null, 4), "utf8");
  if (await isPetRunning()) {
    sendPetEvent({ cmd: "skin", skin: skinId });
    return { ok: true, skin: skinId, hot: true, note: "已热切换，约 0.5 秒内生效" };
  }
  return { ok: true, skin: skinId, hot: false, note: "桌宠未运行，下次启动生效" };
}

// ---------- 皮肤管理（设置页用） ----------
const winPath = (p) => p.replace(/^\/mnt\/([a-z])\/(.*)$/, (_m, d, rest) => `${d.toUpperCase()}:\\${rest.replace(/\//g, "\\")}`);

/** 在资源管理器里打开皮肤目录 */
export async function openSkinsDir() {
  if (!IS_WSL) throw new Error("仅 WSL 环境可打开 Windows 目录");
  mkdirSync(skinsDir, { recursive: true });
  await ps(`Start-Process explorer.exe '${winPath(skinsDir)}'`);
  return { ok: true, path: skinsDir };
}

// Codex Pet 图集（v1: 8×9 / v2: 8×11，每格 192×208）
const ATLAS_COLS = 8;
const ATLAS_CELL_W = 192;
const ATLAS_CELL_H = 208;
// 行 0-8 与 pet.ps1 的状态目录一致
const ATLAS_ROWS = ["idle", "running-right", "running-left", "waving", "jumping", "failed", "waiting", "running", "review"];
// 行 9-10：16 个顺时针注视方向（与既有 look_*.png 命名一致，按文件名排序即 0→337.5°）
const LOOK_ANGLES = ["000", "022.5", "045", "067.5", "090", "112.5", "135", "157.5", "180", "202.5", "225", "247.5", "270", "292.5", "315", "337.5"];

/** 在解压目录里找 Codex Pet 包根目录（pet.json 所在层，最多向下 3 层） */
function findPackageRoot(dir, depth = 0) {
  if (existsSync(join(dir, "pet.json"))) return dir;
  if (depth >= 3) return null;
  let entries = [];
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  for (const d of entries) {
    if (!d.isDirectory() || d.name === "__MACOSX" || d.name.startsWith(".")) continue;
    const hit = findPackageRoot(join(dir, d.name), depth + 1);
    if (hit) return hit;
  }
  return null;
}

/** 包内 spritesheet 路径（限制在包目录内，防 ../ 越界） */
function findSpritesheet(root, manifest) {
  const rootAbs = resolve(root);
  const inside = (p) => {
    const r = resolve(p);
    return r === rootAbs || r.startsWith(rootAbs + sep);
  };
  const candidates = [];
  if (typeof manifest?.spritesheetPath === "string" && manifest.spritesheetPath.trim()) {
    candidates.push(join(rootAbs, manifest.spritesheetPath.trim().replace(/\\/g, "/")));
  }
  for (const f of ["spritesheet.webp", "spritesheet.png", "spritesheet.WEBP", "spritesheet.PNG"]) {
    candidates.push(join(rootAbs, f));
  }
  for (const p of candidates) {
    try {
      if (inside(p) && statSync(p).isFile()) return p;
    } catch {}
  }
  // 兜底：包根目录里任何 spritesheet.* 图片
  try {
    const f = readdirSync(rootAbs).find((n) => /^spritesheet\.(webp|png)$/i.test(n));
    if (f) return join(rootAbs, f);
  } catch {}
  return null;
}

/** 把 Codex Pet 图集切成 pet.ps1 / Web 预览要的 frames/<状态>/frame_XX.png + look_*.png */
async function convertAtlasToSkin(pkgRoot, manifest, stageDir, fallbackName) {
  const sheet = findSpritesheet(pkgRoot, manifest);
  if (!sheet) throw new Error("pet.json 同目录下没找到 spritesheet.webp / spritesheet.png");

  const meta = await sharp(sheet).metadata();
  const width = meta.width || 0;
  const height = meta.height || 0;
  const rows = height / ATLAS_CELL_H;
  if (width !== ATLAS_COLS * ATLAS_CELL_W || (rows !== 9 && rows !== 11)) {
    throw new Error(`图集尺寸不支持：${width}x${height}（应为 1536x1872 或 1536x2288）`);
  }

  const { data, info: rawInfo } = await sharp(sheet).toColourspace("srgb").ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  if (rawInfo.channels !== 4) throw new Error(`图集解码通道异常：${rawInfo.channels}`);

  const hasContent = (cx, cy) => {
    const top = cy * ATLAS_CELL_H;
    const left = cx * ATLAS_CELL_W;
    for (let y = 0; y < ATLAS_CELL_H; y++) {
      let idx = ((top + y) * width + left) * 4 + 3;
      for (let x = 0; x < ATLAS_CELL_W; x++, idx += 4) {
        if (data[idx] > 8) return true;
      }
    }
    return false;
  };

  const cellBuffers = new Map();
  const cellPng = async (cx, cy) => {
    const key = `${cx},${cy}`;
    if (cellBuffers.has(key)) return cellBuffers.get(key);
    const buf = Buffer.allocUnsafe(ATLAS_CELL_W * ATLAS_CELL_H * 4);
    for (let y = 0; y < ATLAS_CELL_H; y++) {
      const src = ((cy * ATLAS_CELL_H + y) * width + cx * ATLAS_CELL_W) * 4;
      data.copy(buf, y * ATLAS_CELL_W * 4, src, src + ATLAS_CELL_W * 4);
    }
    const png = await sharp(buf, { raw: { width: ATLAS_CELL_W, height: ATLAS_CELL_H, channels: 4 } }).png().toBuffer();
    cellBuffers.set(key, png);
    return png;
  };

  let frameTotal = 0;
  for (let r = 0; r < ATLAS_ROWS.length; r++) {
    const state = ATLAS_ROWS[r];
    let n = 0;
    for (let c = 0; c < ATLAS_COLS; c++) {
      if (!hasContent(c, r)) break;
      const dir = join(stageDir, "frames", state);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `frame_${String(n).padStart(2, "0")}.png`), await cellPng(c, r));
      n++;
      frameTotal++;
    }
    if (state === "idle" && n === 0) throw new Error("图集 idle 行没有可用帧");
  }
  if (frameTotal === 0) throw new Error("图集里没有可用的动作帧");

  // v2 才有最后两行的 16 向注视帧
  if (rows === 11) {
    let lookTotal = 0;
    for (let i = 0; i < LOOK_ANGLES.length; i++) {
      const c = i % ATLAS_COLS;
      const r = 9 + Math.floor(i / ATLAS_COLS);
      if (!hasContent(c, r)) continue;
      const dir = join(stageDir, "frames", "look");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `look_${LOOK_ANGLES[i]}.png`), await cellPng(c, r));
      lookTotal++;
    }
    if (lookTotal > 0 && lookTotal < 8) throw new Error(`图集注视帧不足（${lookTotal} 向，至少需要 8 向）`);
  }

  const display = String(manifest?.name || manifest?.displayName || manifest?.id || fallbackName || "").trim();
  const info = { name: display || fallbackName || "" };
  if (manifest?.description) info.description = String(manifest.description);
  writeFileSync(join(stageDir, "info.json"), JSON.stringify(info, null, 2) + "\n", "utf8");
}

/** 导入皮肤 zip：支持 frames 目录结构，也支持 Codex Pet 图集包（pet.json + spritesheet.webp/png） */
export async function importSkin(name, b64) {
  if (!IS_WSL) throw new Error("仅 WSL 环境支持导入");
  const requestedId = String(name || "").trim().replace(/[^\w.-]/g, "").replace(/^\.+/, "");
  if (!requestedId || requestedId === "." || requestedId === "..") {
    throw new Error("皮肤名不合法（用字母/数字/下划线/短横线）");
  }

  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const zip = join(STATE_DIR_WSL, `.import-${stamp}.zip`);
  const tmp = join(STATE_DIR_WSL, `.import-${stamp}`);
  const stage = join(tmp, "_stage");
  try {
    const buf = Buffer.from(String(b64).replace(/^data:[^;]+;base64,/, ""), "base64");
    if (!buf.length) throw new Error("zip 为空");
    writeFileSync(zip, buf);
    mkdirSync(tmp, { recursive: true });
    await ps(`Expand-Archive -LiteralPath '${winPath(zip)}' -DestinationPath '${winPath(tmp)}' -Force`, 30000);

    // 1) 旧格式：直接带 frames 目录（zip 里可能多包一层目录）
    let src = null;
    if (existsSync(join(tmp, "frames"))) src = tmp;
    else {
      for (const d of readdirSync(tmp, { withFileTypes: true })) {
        if (d.isDirectory() && existsSync(join(tmp, d.name, "frames"))) { src = join(tmp, d.name); break; }
      }
    }

    let id = requestedId;
    if (src) {
      const target = join(skinsDir, id);
      if (existsSync(target)) throw new Error(`皮肤 ${id} 已存在，先删掉旧的再导入`);
      mkdirSync(skinsDir, { recursive: true });
      renameSync(src, target);
      return { ok: true, id, ...skins() };
    }

    // 2) Codex Pet 图集包：pet.json + spritesheet.webp/png
    const pkgRoot = findPackageRoot(tmp);
    if (!pkgRoot) {
      throw new Error("zip 里既没有 frames 目录，也没有 pet.json + spritesheet 图集包");
    }
    let manifest = {};
    try {
      manifest = JSON.parse(readFileSync(join(pkgRoot, "pet.json"), "utf8").replace(/^\uFEFF/, ""));
    } catch (e) {
      throw new Error(`pet.json 解析失败：${e.message}`);
    }
    if (!manifest || typeof manifest !== "object") throw new Error("pet.json 内容不是对象");

    // 目录 id 优先用清单里的 ASCII id，不合法再退回上传文件名
    const manifestId = String(manifest.id || "").trim();
    if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(manifestId)) id = manifestId;
    const target = join(skinsDir, id);
    if (existsSync(target)) throw new Error(`皮肤 ${id} 已存在，先删掉旧的再导入`);

    mkdirSync(stage, { recursive: true });
    await convertAtlasToSkin(pkgRoot, manifest, stage, requestedId);
    mkdirSync(skinsDir, { recursive: true });
    renameSync(stage, target);
    const display = skins().list.find((s) => s.id === id)?.name || id;
    return { ok: true, id, name: display, ...skins() };
  } finally {
    rmSync(zip, { force: true });
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** 重命名皮肤显示名（改 info.json，不挪目录；当前运行的桌宠下轮 reload 生效） */
export function renameSkin(id, newName) {
  const clean = String(id || "");
  if (!/^[\w.-]+$/.test(clean) || clean === "." || clean === "..") throw new Error("皮肤名不合法");
  const dir = join(skinsDir, clean);
  if (!existsSync(dir)) throw new Error(`皮肤不存在: ${clean}`);
  const name = String(newName ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().replace(/\s+/g, " ");
  if (!name) throw new Error("名字不能为空");
  if ([...name].length > 40) throw new Error("名字最多 40 个字符");

  const infoFile = join(dir, "info.json");
  let info = {};
  try {
    const parsed = JSON.parse(readFileSync(infoFile, "utf8").replace(/^\uFEFF/, ""));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) info = parsed;
  } catch {}
  info.name = name;
  info.displayName = name;
  writeFileSync(infoFile, JSON.stringify(info, null, 2) + "\n", "utf8");
  try { sendPetEvent({ cmd: "reload" }); } catch {}
  return { ok: true, id: clean, name, ...skins() };
}

/** 删除皮肤（当前正在用的皮肤会回退到剩下的第一个） */
export function deleteSkin(id) {
  const clean = String(id || "");
  if (!/^[\w.-]+$/.test(clean) || clean === "." || clean === "..") throw new Error("皮肤名不合法");
  const dir = join(skinsDir, clean);
  if (!existsSync(dir)) throw new Error(`皮肤不存在: ${clean}`);

  let active = "";
  try { active = JSON.parse(readFileSync(skinFile, "utf8").replace(/^\uFEFF/, "")).skin || ""; } catch {}
  rmSync(dir, { recursive: true, force: true });

  if (active === clean) {
    const rest = skins().list;
    writeFileSync(skinFile, JSON.stringify({ skin: rest[0]?.id || "" }, null, 4), "utf8");
  }
  return { ok: true, id: clean, ...skins() };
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

// 皮肤头像：取待机第一帧，按透明边界裁出头部方块，缓存成 64x64 PNG（设置页下拉预览用）
const headCache = new Map();
export async function skinHeadPng(skinId) {
  const clean = String(skinId || "");
  if (!/^[\w.-]+$/.test(clean) || clean === "." || clean === "..") throw new Error("皮肤名不合法");
  const idleDir = join(skinsDir, clean, "frames", "idle");
  if (!existsSync(idleDir)) throw new Error(`皮肤没有待机帧: ${clean}`);
  const files = readdirSync(idleDir).filter((f) => /^frame_\d+\.png$/i.test(f)).sort();
  if (!files.length) throw new Error(`皮肤没有待机帧: ${clean}`);
  const file = join(idleDir, files[0]);
  const st = statSync(file);
  const key = `${clean}:${st.mtimeMs}:${st.size}`;
  if (headCache.has(key)) return headCache.get(key);

  const { data, info } = await sharp(file).toColourspace("srgb").ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const w = info.width, h = info.height, ch = info.channels;
  let minX = w, minY = h, maxX = -1, maxY = -1;
  for (let y = 0; y < h; y++) {
    let idx = (y * w) * ch + 3;
    for (let x = 0; x < w; x++, idx += ch) {
      if (data[idx] > 8) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  let box = { left: 0, top: 0, width: w, height: h };
  if (maxX >= 0) {
    const bw = maxX - minX + 1;
    const bh = maxY - minY + 1;
    let side = Math.max(8, Math.min(bw, Math.round(bh * 0.5)));
    side = Math.min(side, w, h);
    const cx = Math.round((minX + maxX) / 2);
    let left = Math.max(0, Math.min(cx - Math.floor(side / 2), w - side));
    let top = Math.max(0, Math.min(minY - 2, h - side));
    box = { left: Math.round(left), top: Math.round(top), width: side, height: side };
  }
  const png = await sharp(file).extract(box).resize(64, 64, { fit: "cover" }).png().toBuffer();
  headCache.set(key, png);
  if (headCache.size > 64) headCache.delete(headCache.keys().next().value);
  return png;
}
