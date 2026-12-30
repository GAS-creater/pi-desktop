/**
 * 桌宠桥 —— WSL 侧控制 Windows 的 pi-pet（D:\pi-project\pi-desktop\pet）。
 *
 * 桌宠是 Windows 原生进程（PowerShell + WinForms），这里通过三种方式联动：
 *  1. 读 state.json —— pi 扩展写，桌宠轮询（已有通道，只读）
 *  2. 起停 —— 启动 pet.ps1 / 写 quit.flag
 *  3. 皮肤 —— 读写 skins.json（桌宠启动时加载，换肤需重启）
 */
import { spawn, execFile } from "node:child_process";
import { readFileSync, writeFileSync, appendFileSync, existsSync, readdirSync, rmSync, mkdirSync, renameSync, statSync, copyFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { homedir } from "node:os";
import sharp from "sharp";
import { providerPreset, brandOf, brandLabelOf, brandEnglishName } from "./model-presets.js";
import { readJsonFile, writeJsonAtomic } from "./jsonio.js";

const IS_WSL = existsSync("/mnt/c/Windows");
const PS = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
const PS_WIN = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const DEFAULT_SHARED_DIR = "/mnt/d/pi-project/pi-desktop/pet";
const DEFAULT_PORT = 8900;

const toWinPath = (p) => String(p).replace(
  /^\/mnt\/([a-z])\/(.*)$/,
  (_m, d, rest) => `${d.toUpperCase()}:\\${rest.replace(/\//g, "\\")}`
);

// 共享资源目录（皮肤库 / balance.json / pet.ps1 脚本本体）
let SHARED_DIR_WSL = process.env.PI_PET_SHARED_DIR || process.env.PI_PET_DIR || DEFAULT_SHARED_DIR;
// 每个后端实例独立的运行目录（events / actions / config / state / pos / quit.flag / skins.json / shell.pid）
let STATE_DIR_WSL = process.env.PI_PET_DIR || SHARED_DIR_WSL;
let SHARED_DIR_WIN = "";
let STATE_DIR_WIN = "";
let petScriptWsl = "";
let petScriptWin = "";
let instanceId = "prod";
let defaultPosOffsetX = 0;

let stateFile = "";
export let PET_STATE_FILE = "";
export let PET_STATE_DIR = "";
let eventsFile = "";
let actionsFile = "";
let posFile = "";
let configFile = "";
let balanceFile = "";
let balanceExampleFile = "";
let skinFile = "";
let quitFile = "";
let shellPidFile = "";
let skinsDir = "";

// 是否在运行（按实例匹配，先声明供 configure 重置）
let runningCache = { at: 0, value: false };
let actionsOffset = 0;
// F-04: 后端启动生成 epoch；桌宠发现 epoch 变化重置 seq
export const PET_EPOCH = `${Date.now()}-${process.pid}`;
const PET_EVENTS_MAX_BYTES = 512 * 1024;

function applyPetPaths() {
  SHARED_DIR_WSL = String(SHARED_DIR_WSL || DEFAULT_SHARED_DIR).replace(/\/+$/, "");
  STATE_DIR_WSL = String(STATE_DIR_WSL || SHARED_DIR_WSL).replace(/\/+$/, "");
  SHARED_DIR_WIN = toWinPath(SHARED_DIR_WSL);
  STATE_DIR_WIN = toWinPath(STATE_DIR_WSL);
  petScriptWsl = join(SHARED_DIR_WSL, "pet.ps1");
  petScriptWin = `${SHARED_DIR_WIN}\\pet.ps1`;
  stateFile = join(STATE_DIR_WSL, "state.json");
  PET_STATE_FILE = stateFile;
  PET_STATE_DIR = STATE_DIR_WSL;
  eventsFile = join(STATE_DIR_WSL, "pet.events.jsonl");
  actionsFile = join(STATE_DIR_WSL, "pet.actions.jsonl");
  posFile = join(STATE_DIR_WSL, "pet-pos.json");
  configFile = join(STATE_DIR_WSL, "pet.config.json");
  balanceFile = join(SHARED_DIR_WSL, "balance.json");
  balanceExampleFile = join(SHARED_DIR_WSL, "balance.example.json");
  skinFile = join(STATE_DIR_WSL, "skins.json");
  quitFile = join(STATE_DIR_WSL, "quit.flag");
  shellPidFile = join(STATE_DIR_WSL, "shell.pid");
  skinsDir = join(SHARED_DIR_WSL, "skins");
}
applyPetPaths();

/**
 * 按后端端口配置独立桌宠通道：
 *  - 8900 正式实例：继续用共享目录 D:\pi-project\pi-desktop\pet（兼容已有皮肤/位置/配置）
 *  - 其它端口（如 8898 调试实例）：独立运行目录 pet-<port>，皮肤/余额共享，状态/位置/事件/动作/退出标记完全隔离
 *  - PI_PET_DIR 显式覆盖时优先（测试用）
 */
export function configurePetChannel({ port = DEFAULT_PORT, sharedDir = "", stateDir = "", id = "" } = {}) {
  const p = Number(port) || DEFAULT_PORT;
  const shared = sharedDir || process.env.PI_PET_SHARED_DIR || process.env.PI_PET_DIR || DEFAULT_SHARED_DIR;
  SHARED_DIR_WSL = shared;
  if (stateDir) STATE_DIR_WSL = stateDir;
  else if (process.env.PI_PET_DIR) STATE_DIR_WSL = process.env.PI_PET_DIR;
  else if (p === DEFAULT_PORT) STATE_DIR_WSL = shared;
  else STATE_DIR_WSL = `${String(shared).replace(/\/+$/, "")}-${p}`;
  instanceId = id || (p === DEFAULT_PORT ? "prod" : `port-${p}`);
  defaultPosOffsetX = p === DEFAULT_PORT ? 0 : -220;
  applyPetPaths();
  runningCache = { at: 0, value: false };
  shellPidCache = { raw: "", at: 0, pid: 0 };
  actionsOffset = 0;
  try {
    mkdirSync(STATE_DIR_WSL, { recursive: true });
    if (STATE_DIR_WSL !== SHARED_DIR_WSL) {
      // 独立实例首次创建：继承一份配置/当前皮肤，状态与位置不继承（避免两只桌宠重叠/串状态）
      for (const f of ["pet.config.json", "skins.json"]) {
        const from = join(SHARED_DIR_WSL, f);
        const to = join(STATE_DIR_WSL, f);
        if (existsSync(from) && !existsSync(to)) { try { copyFileSync(from, to); } catch {} }
      }
    }
  } catch {}
  try { rotatePetEventsIfNeeded(); } catch {}
  return petChannelInfo();
}

export function petChannelInfo() {
  return {
    instanceId,
    origin: petOrigin,
    stateDir: STATE_DIR_WSL,
    stateDirWin: STATE_DIR_WIN,
    sharedDir: SHARED_DIR_WSL,
    sharedDirWin: SHARED_DIR_WIN,
    script: petScriptWin,
  };
}

// 当前后端实例的 origin（桌宠菜单「打开工作台 / 设置 / 查看详情」用，禁止写死旧端口）
let petOrigin = process.env.PI_PET_ORIGIN || "http://127.0.0.1:8900";
export function setPetOrigin(origin) {
  const clean = String(origin || "").trim().replace(/\/+$/, "");
  if (/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(clean)) petOrigin = clean;
  return petOrigin;
}
export function getPetOrigin() {
  return petOrigin;
}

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

/** 是否在运行：只匹配本实例的 pet.ps1（按命令行 -InstanceId，缺省视为 prod） */
export async function isPetRunning({ force = false } = {}) {
  if (!IS_WSL) return false;
  if (!force && Date.now() - runningCache.at < 15000) return runningCache.value;
  const out = await ps(
    "Get-CimInstance Win32_Process -Filter \"Name='powershell.exe'\" | Where-Object { $_.CommandLine -match 'pet\\.ps1' } | Select-Object -ExpandProperty CommandLine"
  );
  const lines = String(out || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const value = lines.some((line) => {
    const m = line.match(/-InstanceId\s+["']?([A-Za-z0-9._-]+)/i);
    const id = m ? m[1] : "prod";
    return id === instanceId;
  });
  runningCache = { at: Date.now(), value };
  return value;
}

/** 不吃 PowerShell 冷启动的同步缓存；没查过返回 null，别让首屏等 CIM */
export function cachedPetRunning() {
  return runningCache.at ? runningCache.value : null;
}

/** 热更新指令队列：追加一行 JSON，桌宠 400ms 内消费
 *  cmd: state(state,msg,ts?) | bubble(msg,secs?) | skin(skin) | reload | config */
export function rotatePetEventsIfNeeded(force = false) {
  try {
    if (!existsSync(eventsFile)) return false;
    const st = statSync(eventsFile);
    if (!force && st.size < PET_EVENTS_MAX_BYTES) return false;
    // 轮转：旧文件留一份 .old（覆盖），新文件从空开始；桌宠检测文件变短重置读取偏移
    try { renameSync(eventsFile, `${eventsFile}.old`); } catch {}
    writeFileSync(eventsFile, "", "utf8");
    return true;
  } catch { return false; }
}

export function sendPetEvent(ev) {
  rotatePetEventsIfNeeded();
  const rec = { ...ev, epoch: ev?.epoch ?? PET_EPOCH, ts: ev?.ts ?? Date.now() };
  appendFileSync(eventsFile, JSON.stringify(rec) + "\n", "utf8");
  return { ok: true, event: rec };
}

/** 桌宠 -> 后端 的动作队列（pet.actions.jsonl）：审批快捷回应 / 打开工作台 / 设置 / 定位详情 */
export function drainPetActions() {
  const out = [];
  try {
    if (!existsSync(actionsFile)) return out;
    const fi = statSync(actionsFile);
    if (fi.size < actionsOffset) actionsOffset = 0;
    if (fi.size === actionsOffset) return out;
    const buf = readFileSync(actionsFile);
    let start = actionsOffset;
    const slice = buf.subarray(start);
    const text = slice.toString("utf8");
    const lastNl = text.lastIndexOf("\n");
    if (lastNl < 0) return out;
    const consumedText = text.slice(0, lastNl + 1);
    actionsOffset += Buffer.byteLength(consumedText, "utf8");
    for (const line of consumedText.split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      try { out.push(JSON.parse(t)); } catch {}
    }
    // 文件消费完且偏大时清空，避免无限增长（服务重启后旧动作还有 ts 过期兜底）
    if (actionsOffset >= fi.size && fi.size > 8192) {
      writeFileSync(actionsFile, "", "utf8");
      actionsOffset = 0;
    }
  } catch {}
  return out;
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
const TASKLIST = "/mnt/c/Windows/System32/tasklist.exe";
let shellPidCache = { raw: "", at: 0, pid: 0 };

function winProcessNameFast(pid) {
  return new Promise((resolve) => {
    if (!IS_WSL) return resolve(null);
    execFile(TASKLIST, ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { timeout: 2500 }, (err, stdout) => {
      if (err) return resolve(null); // tasklist 不可用时再退回 PowerShell
      const line = String(stdout || "").split(/\r?\n/).find((l) => l.includes(`"${pid}"`));
      const m = line && line.match(/^"([^"]+)"/);
      resolve(m ? m[1] : "");
    });
  });
}

async function shellPid() {
  let raw = "";
  try { raw = readFileSync(shellPidFile, "utf8").trim(); } catch { return 0; }
  const pid = parseInt(raw, 10) || 0;
  if (!pid) return 0;
  if (raw === shellPidCache.raw && Date.now() - shellPidCache.at < 15000) return shellPidCache.pid;
  let name = await winProcessNameFast(pid);
  if (name === null) {
    name = (await ps(
      `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue).Name`
    )).trim();
  }
  const valid = /^(pythonw?|pi-desktop)(\.exe)?$/i.test(name) ? pid : 0;
  shellPidCache = { raw, at: Date.now(), pid: valid };
  return valid;
}

/** pet.ps1 的启动参数（抽出来跟 shellPid 一起可单测） */
export function petStartArgs(parentPid = 0, origin = petOrigin) {
  const args = [
    "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", petScriptWin,
    "-StateDir", STATE_DIR_WIN,
    "-ResourceDir", SHARED_DIR_WIN,
    "-InstanceId", instanceId,
    "-BalanceConfig", `${SHARED_DIR_WIN}\\balance.json`,
    "-Origin", origin || "http://127.0.0.1:8900",
  ];
  if (parentPid) args.push("-ParentPid", String(parentPid));
  if (defaultPosOffsetX) args.push("-PosOffsetX", String(defaultPosOffsetX));
  return args;
}

export { shellPid };

/** 启动桌宠（不阻塞 WSL 调用方） */
export async function startPet() {
  if (!IS_WSL) throw new Error("桌宠只能在 WSL 环境下启动");
  if (!existsSync(petScriptWsl)) throw new Error(`找不到 ${petScriptWsl}`);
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

// ---------- 桌宠配置（pet.config.json：动画速度 / 注视半径 / 勿扰） ----------
const PET_CFG_DEFAULTS = {
  ttl: 20,
  speed: 1.0,
  gazeRadius: 520,
  dndUntil: 0,
};

function readPetConfigRaw() {
  let raw = {};
  try { raw = JSON.parse(readFileSync(configFile, "utf8").replace(/^\uFEFF/, "")); } catch {}
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) raw = {};
  return raw;
}

export function getPetConfig() {
  const raw = readPetConfigRaw();
  const speed = Number.isFinite(Number(raw.speed)) ? Number(raw.speed) : PET_CFG_DEFAULTS.speed;
  const gazeRadius = Number.isFinite(Number(raw.gazeRadius)) ? Number(raw.gazeRadius) : PET_CFG_DEFAULTS.gazeRadius;
  const dndUntil = Number.isFinite(Number(raw.dndUntil)) ? Number(raw.dndUntil) : 0;
  const ttl = Number.isFinite(Number(raw.ttl)) ? Number(raw.ttl) : PET_CFG_DEFAULTS.ttl;
  return {
    ttl,
    speed: Math.min(3, Math.max(0.25, speed)),
    gazeRadius: Math.min(2400, Math.max(0, Math.round(gazeRadius))),
    dndUntil: Math.max(0, Math.round(dndUntil)),
    states: raw.states && typeof raw.states === "object" ? raw.states : {},
  };
}

export function isDndActive(now = Date.now()) {
  return getPetConfig().dndUntil > now;
}

export function savePetConfig(patch = {}) {
  const raw = readPetConfigRaw();
  const cur = getPetConfig();
  const next = { ...raw, ...cur };
  if (patch.speed !== undefined) {
    const v = Number(patch.speed);
    if (!Number.isFinite(v) || v < 0.25 || v > 3) throw new Error("动画速度需在 0.25~3 之间");
    next.speed = v;
  }
  if (patch.gazeRadius !== undefined) {
    const v = Number(patch.gazeRadius);
    if (!Number.isFinite(v) || v < 0 || v > 2400) throw new Error("注视半径需在 0~2400 之间");
    next.gazeRadius = Math.round(v);
  }
  if (patch.dndUntil !== undefined) {
    const v = Number(patch.dndUntil);
    if (!Number.isFinite(v) || v < 0) throw new Error("勿扰截止时间不合法");
    next.dndUntil = Math.round(v);
  }
  if (patch.ttl !== undefined) {
    const v = Number(patch.ttl);
    if (!Number.isFinite(v) || v < 0 || v > 600) throw new Error("ttl 需在 0~600 之间");
    next.ttl = v;
  }
  const obj = {
    ttl: next.ttl,
    speed: next.speed,
    gazeRadius: next.gazeRadius,
    dndUntil: next.dndUntil,
    states: next.states || {},
  };
  writeFileSync(configFile, JSON.stringify(obj, null, 2) + "\n", "utf8");
  try { sendPetEvent({ cmd: "config" }); } catch {}
  return getPetConfig();
}

/** 位置记忆：重置后下次启动回默认右下角；运行中通过事件立即归位 */
export function resetPetPos() {
  try { rmSync(posFile, { force: true }); } catch {}
  try { sendPetEvent({ cmd: "resetPos" }); } catch {}
  return { ok: true };
}

export function petPos() {
  try { return JSON.parse(readFileSync(posFile, "utf8").replace(/^\uFEFF/, "")); } catch { return null; }
}

// ---------- 余额配置（balance.json，设置页可视化编辑） ----------
function maskApiKey(key) {
  const s = String(key || "");
  if (!s) return "";
  if (s.length <= 6) return "••••" + s.slice(-2);
  return s.slice(0, Math.min(3, s.length - 4)) + "••••••" + s.slice(-4);
}

function sanitizeBalanceProvider(p, i = 0) {
  const type = p?.type === "json" ? "json" : "deepseek";
  const out = {
    name: String(p?.name ?? "").trim(),
    type,
    disabled: !!p?.disabled,
    apiKeyMasked: maskApiKey(p?.apiKey),
    hasApiKey: !!String(p?.apiKey || "").trim(),
  };
  if (type === "json") {
    out.url = String(p?.url ?? "").trim();
    out.amountPath = String(p?.amountPath ?? "").trim();
    out.currencyPath = String(p?.currencyPath ?? "").trim();
    out.scale = Number.isFinite(Number(p?.scale)) ? Number(p?.scale) : 1;
    out.unit = String(p?.unit ?? "").trim();
    out.label = String(p?.label ?? "").trim();
    out.authHeader = String(p?.authHeader ?? "").trim();
    out.authPrefix = String(p?.authPrefix ?? "").trim();
    out.extraPath = String(p?.extraPath ?? "").trim();
  } else {
    out.baseUrl = String(p?.baseUrl ?? "https://api.deepseek.com").trim();
  }
  out._index = i;
  return out;
}

function readBalanceRaw() {
  try {
    const parsed = JSON.parse(readFileSync(balanceFile, "utf8").replace(/^\uFEFF/, ""));
    if (parsed && typeof parsed === "object") {
      if (!Array.isArray(parsed.providers)) parsed.providers = [];
      if (!Array.isArray(parsed.manualProviders)) parsed.manualProviders = parsed.providers.filter((p) => p && p._auto !== "pi");
      return parsed;
    }
  } catch {}
  return { providers: [], manualProviders: [] };
}

/** 手动配置的余额供应商（followPi 开启时不再混在 providers 里误导桌宠） */
function manualProvidersOf(raw) {
  const list = raw && Array.isArray(raw.manualProviders)
    ? raw.manualProviders
    : (raw && Array.isArray(raw.providers) ? raw.providers : []);
  return list.filter((p) => p && p._auto !== "pi");
}

const AUTH_FILE = () => process.env.PI_AUTH_FILE || join(homedir(), ".pi", "agent", "auth.json");
const MODELS_FILE = () => process.env.PI_MODELS_FILE || join(homedir(), ".pi", "agent", "models.json");

function readPiAuth() {
  const obj = readJsonFile(AUTH_FILE(), {});
  return obj && typeof obj === "object" && !Array.isArray(obj) ? obj : {};
}

export function readProviderApiKey(provider) {
  const auth = readPiAuth();
  const rec = auth[provider];
  if (!rec) return "";
  if (typeof rec === "string") return rec.trim();
  if (typeof rec === "object") {
    const k = rec.key ?? rec.apiKey ?? rec.api_key ?? "";
    return String(k || "").trim();
  }
  return "";
}

/** 根据 pi 当前模型构造自动余额条目（只对已知余额接口的供应商生效） */
export function buildAutoBalance(provider, modelId = "") {
  const pid = String(provider || "").trim();
  if (!pid) return { entry: null, reason: "no-provider" };
  const preset = providerPreset(pid);
  if (!preset) return { entry: null, reason: "custom" };
  if (!preset.balance) return { entry: null, reason: "unsupported" };
  const key = readProviderApiKey(pid);
  const b = preset.balance;
  const name = brandEnglishName(pid) || b.name || preset.brand || preset.label || pid;
  const entry = { name, type: b.type === "json" ? "json" : "deepseek", disabled: !key, apiKey: key, _auto: "pi" };
  if (entry.type === "json") {
    entry.url = b.url;
    entry.authHeader = b.authHeader || "Authorization";
    entry.authPrefix = b.authPrefix || "Bearer ";
    entry.amountPath = b.amountPath || "";
    entry.currencyPath = b.currencyPath || "";
    entry.scale = Number.isFinite(Number(b.scale)) ? Number(b.scale) : 1;
    entry.unit = b.unit || "";
    entry.label = b.label || "余额";
    entry.extraPath = "";
  } else {
    entry.baseUrl = b.baseUrl || "https://api.deepseek.com";
  }
  return {
    entry,
    meta: {
      provider: pid, modelId: modelId || "", name, brand: preset.brand, brandLabel: preset.brandLabel || preset.brand,
      supported: true, hasApiKey: !!key, apiKeyMasked: maskApiKey(key),
      note: key ? "" : "缺少 API Key",
    },
  };
}

/** 把 pi 当前模型的余额同步进 balance.json（保留用户手动配置的条目） */
export function syncPiBalance(provider, modelId = "") {
  const raw = readBalanceRaw();
  const manual = manualProvidersOf(raw);
  const followPi = raw.followPi !== false;
  let { entry, meta } = buildAutoBalance(provider, modelId);
  if (!meta) {
    const pid = String(provider || "");
    meta = {
      provider: pid, modelId: modelId || "", name: brandEnglishName(pid) || brandLabelOf(pid) || pid || "未配置模型",
      brand: brandOf(pid) || pid, supported: false, hasApiKey: false, apiKeyMasked: "",
      note: pid ? "该模型品牌暂不支持自动查余额" : "pi 尚未选择模型",
    };
  }
  // providers 只放当前生效条目（自动或关闭跟随后的手动）；手动配置单独存 manualProviders
  const providers = followPi ? (entry ? [entry] : []) : manual;
  const out = {
    ...raw,
    followPi,
    manualProviders: manual,
    piAuto: { ...meta, updatedAt: Date.now(), entry: entry || null },
    providers,
  };
  try {
    mkdirSync(SHARED_DIR_WSL, { recursive: true });
    writeJsonAtomic(balanceFile, out, { backup: false, mode: 0o600 });
  } catch {}
  return { provider, modelId, meta, followPi };
}

/** 只切换「跟随 pi 当前模型」开关，保留已有手动配置与自动条目 */
export function setBalanceFollowPi(followPi) {
  const raw = readBalanceRaw();
  const flag = !!followPi;
  const autoEntry = (raw.piAuto && raw.piAuto.entry && typeof raw.piAuto.entry === "object" ? raw.piAuto.entry : null)
    || (raw.providers || []).find((p) => p && p._auto === "pi")
    || null;
  const manual = manualProvidersOf(raw);
  const providers = flag ? (autoEntry ? [autoEntry] : []) : manual;
  const out = { ...raw, followPi: flag, manualProviders: manual, providers };
  try {
    mkdirSync(SHARED_DIR_WSL, { recursive: true });
    writeJsonAtomic(balanceFile, out, { backup: false, mode: 0o600 });
  } catch {}
  return getBalanceConfig();
}

export function getBalanceConfig() {
  const raw = readBalanceRaw();
  const autoInfo = raw.piAuto && typeof raw.piAuto === "object" ? raw.piAuto : null;
  return {
    exists: existsSync(balanceFile),
    path: winPath(balanceFile),
    followPi: raw.followPi !== false,
    piAuto: autoInfo ? {
      provider: autoInfo.provider || "",
      modelId: autoInfo.modelId || "",
      name: autoInfo.name || "",
      supported: !!autoInfo.supported,
      hasApiKey: !!autoInfo.hasApiKey,
      apiKeyMasked: autoInfo.apiKeyMasked || "",
      note: autoInfo.note || "",
    } : null,
    providers: manualProvidersOf(raw).map((p, i) => sanitizeBalanceProvider(p, i)),
  };
}

export function saveBalanceConfig(providers, opts = {}) {
  if (!Array.isArray(providers)) throw new Error("providers 必须是数组");
  if (providers.length > 20) throw new Error("供应商最多 20 个");
  const oldRaw = readBalanceRaw();
  const oldList = manualProvidersOf(oldRaw);
  const nextProviders = [];
  const httpUrl = /^https?:\/\//i;
  providers.forEach((p, i) => {
    if (!p || typeof p !== "object") throw new Error(`第 ${i + 1} 个供应商格式不对`);
    const type = p.type === "json" ? "json" : "deepseek";
    const name = String(p.name ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim();
    if (!name) throw new Error(`第 ${i + 1} 个供应商缺少名称`);
    if ([...name].length > 40) throw new Error(`第 ${i + 1} 个供应商名称太长`);
    const hasOrig = p.originalIndex !== undefined && p.originalIndex !== null && p.originalIndex !== ""
      && Number.isInteger(Number(p.originalIndex)) && Number(p.originalIndex) >= 0;
    const prev = hasOrig ? (oldList[Number(p.originalIndex)] || null) : null;
    let apiKey = String(p.apiKey ?? "").trim();
    if (!apiKey && p.keepKey && prev?.apiKey) apiKey = prev.apiKey;

    if (type === "json") {
      const url = String(p.url ?? "").trim();
      if (!url || !httpUrl.test(url)) throw new Error(`「${name}」的余额接口 URL 需以 http(s):// 开头`);
      const scale = p.scale === "" || p.scale === undefined ? 1 : Number(p.scale);
      if (!Number.isFinite(scale)) throw new Error(`「${name}」的 scale 必须是数字`);
      nextProviders.push({
        name,
        type,
        disabled: !!p.disabled,
        url,
        apiKey,
        authHeader: String(p.authHeader ?? "").trim() || "Authorization",
        authPrefix: String(p.authPrefix ?? "").trim() || "Bearer ",
        amountPath: String(p.amountPath ?? "").trim(),
        currencyPath: String(p.currencyPath ?? "").trim(),
        scale,
        unit: String(p.unit ?? "").trim(),
        label: String(p.label ?? "").trim(),
        extraPath: String(p.extraPath ?? "").trim(),
      });
    } else {
      const baseUrl = String(p.baseUrl ?? "").trim() || "https://api.deepseek.com";
      if (!httpUrl.test(baseUrl)) throw new Error(`「${name}」的 baseUrl 需以 http(s):// 开头`);
      if (!p.disabled && !apiKey) throw new Error(`「${name}」还没填 API 密钥`);
      nextProviders.push({ name, type: "deepseek", disabled: !!p.disabled, apiKey, baseUrl });
    }
  });
  const oldAuto = (oldRaw.piAuto && oldRaw.piAuto.entry && typeof oldRaw.piAuto.entry === "object" ? oldRaw.piAuto.entry : null)
    || (oldRaw.providers || []).find((p) => p && p._auto === "pi")
    || null;
  const followPi = opts.followPi === undefined ? oldRaw.followPi !== false : !!opts.followPi;
  const out = { ...oldRaw, followPi, manualProviders: nextProviders, providers: followPi ? (oldAuto ? [oldAuto] : []) : nextProviders };
  mkdirSync(SHARED_DIR_WSL, { recursive: true });
  writeJsonAtomic(balanceFile, out, { backup: false, mode: 0o600 });
  return getBalanceConfig();
}

export async function openBalanceConfigFile() {
  if (!IS_WSL) throw new Error("仅 WSL 环境可打开 Windows 目录");
  if (!existsSync(balanceFile)) {
    try {
      if (existsSync(balanceExampleFile)) writeFileSync(balanceFile, readFileSync(balanceExampleFile, "utf8"), "utf8");
      else writeFileSync(balanceFile, JSON.stringify({ providers: [] }, null, 2) + "\n", "utf8");
    } catch (e) { throw new Error(`生成余额配置失败: ${e.message}`); }
  }
  await ps(`Start-Process notepad.exe '${winPath(balanceFile)}'`);
  return { ok: true, path: winPath(balanceFile) };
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

  mkdirSync(STATE_DIR_WSL, { recursive: true });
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
