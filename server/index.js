/**
 * pi-desktop 本地服务：HTTP API + WebSocket 事件流 + 静态前端。
 *
 * 一个进程持有一个 pi RPC 会话（切换会话走 switch_session，不重启进程）。
 * 前端刷新后靠 snapshot + get_messages 重建界面。
 */
import express from "express";
import { WebSocketServer } from "ws";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { PiSession } from "./pi.js";
import { listSessions, groupSessions } from "./sessions.js";
import * as pet from "./pet.js";
import * as themes from "./themes.js";
import * as config from "./config.js";
import * as files from "./files.js";
import * as resources from "./resources.js";
import * as titles from "./titles.js";
import { WorkbenchState } from "./workbench.js";
import * as approvals from "./approvals.js";
import * as workspace from "./workspace.js";
import * as editor from "./editor.js";
import * as sessionmeta from "./sessionmeta.js";
import * as exporter from "./exporter.js";
import { homedir } from "node:os";
import { resolve, relative, isAbsolute } from "node:path";
import { writeFileSync, readFileSync, existsSync, mkdirSync, readdirSync, unlinkSync, statSync, copyFileSync, renameSync, appendFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { watch } from "node:fs";
import { APP_VERSION } from "./version.js";
import { PROVIDER_PRESETS, providerPreset, brandOf, brandLabelOf, brandList } from "./model-presets.js";
import { readJsonFile, writeJsonAtomic } from "./jsonio.js";
import { modelsFile, authFile, readAuthJson, readModelsJson, providerApiKey, mergeModelsProviders, removeModelsProvider, removeModelsFromProvider, writeProviderAuth, removeProviderKey, listProviders, validProviderId, buildModelCatalog, maskApiKey as maskKey } from "./model-store.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = join(__dirname, "..", "web");

const DEFAULT_PORT = 8900;
const argOf = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};
const PORT = parseInt(argOf("port", process.env.PI_DESK_PORT || String(DEFAULT_PORT)), 10);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const CONFIG_DIR = process.env.PI_DESK_CONFIG_DIR || join(homedir(), ".config", "pi-desktop");
const LOG_DIR = join(CONFIG_DIR, "logs");
const LOG_FILE_NAME = `server-${PORT}.log`;
const LOG_FILE = join(LOG_DIR, LOG_FILE_NAME);
const PID_FILE = join(CONFIG_DIR, `server-${PORT}.pid`);
const STARTED_AT = Date.now();

// ---------- 后端日志落盘（2MB × 3 滚动） ----------
function rotateLogIfNeeded() {
  try {
    if (!existsSync(LOG_FILE)) return;
    const size = statSync(LOG_FILE).size;
    if (size < 2 * 1024 * 1024) return;
    const f3 = `${LOG_FILE}.3`;
    const f2 = `${LOG_FILE}.2`;
    const f1 = `${LOG_FILE}.1`;
    try { if (existsSync(f3)) unlinkSync(f3); } catch {}
    try { if (existsSync(f2)) renameSync(f2, f3); } catch {}
    try { if (existsSync(f1)) renameSync(f1, f2); } catch {}
    renameSync(LOG_FILE, f1);
  } catch {}
}
function appendLogLine(line) {
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    rotateLogIfNeeded();
    appendFileSync(LOG_FILE, line, "utf8");
  } catch {}
}
const _origConsoleLog = console.log.bind(console);
const _origConsoleError = console.error.bind(console);
const _origConsoleWarn = console.warn.bind(console);
const _fmtLogArgs = (args) => args.map((a) => {
  if (a instanceof Error) return a.stack || a.message;
  if (typeof a === "string") return a;
  try { return JSON.stringify(a); } catch { return String(a); }
}).join(" ");
const _stamp = () => new Date().toISOString();
console.log = (...args) => { appendLogLine(`${_stamp()} [info] ${_fmtLogArgs(args)}\n`); _origConsoleLog(...args); };
console.warn = (...args) => { appendLogLine(`${_stamp()} [warn] ${_fmtLogArgs(args)}\n`); _origConsoleWarn(...args); };
console.error = (...args) => { appendLogLine(`${_stamp()} [error] ${_fmtLogArgs(args)}\n`); _origConsoleError(...args); };

// ---------- 客户端 token 边界 ----------
// 8900 正式实例强制校验；8898 等调试实例与 PI_DESK_OPEN=1 / PI_DESK_DEBUG=1 放行。
const AUTH_TOKEN = String(process.env.PI_DESK_TOKEN || "");
const FORCE_AUTH = process.env.PI_DESK_AUTH === "1"; // 调试/自测用：非 8900 端口也强制校验
const OPEN_ACCESS = !FORCE_AUTH && (
  process.env.PI_DESK_OPEN === "1"
  || process.env.PI_DESK_DEBUG === "1"
  || PORT !== DEFAULT_PORT
);
const AUTH_REQUIRED = !OPEN_ACCESS;
const tokenOfReq = (req) => {
  const q = req.query && typeof req.query.token === "string" ? req.query.token : "";
  return String(req.get ? (req.get("x-pi-desk-token") || "") : "") || q || "";
};
const tokenOk = (req) => !AUTH_REQUIRED || (!!AUTH_TOKEN && tokenOfReq(req) === AUTH_TOKEN);
pet.setPetOrigin(ORIGIN);
// 每个后端实例一条独立桌宠通道：8900 = prod（共享 pet 目录），8898 等 = pet-<port>
const PET_CHANNEL = pet.configurePetChannel({
  port: PORT,
  sharedDir: process.env.PI_PET_SHARED_DIR || "",
  stateDir: process.env.PI_PET_DIR || "",
  id: process.env.PI_PET_INSTANCE || "",
});
let CWD = argOf("cwd", process.env.PI_DESK_CWD || process.cwd());

const app = express();
app.use(express.json({ limit: "32mb" }));
// 请求体过大 / JSON 解析失败：返回可读中文错误（F-10）
app.use((err, req, res, next) => {
  if (err && (err.type === "entity.too.large" || err.status === 413)) {
    return res.status(413).json({ error: "请求内容过大（超过 32MB），请减少图片数量或压缩后再发送" });
  }
  if (err && err.type === "entity.parse.failed") {
    return res.status(400).json({ error: "请求 JSON 格式有误" });
  }
  return next(err);
});

// 鉴权：静态资源放行（前端自会显示「仅供桌面客户端使用」兜底页），/api/health 公开，其余 /api/* 需 token
app.use((req, res, next) => {
  if (!AUTH_REQUIRED) return next();
  if (!req.path.startsWith("/api/")) return next();
  if (req.path === "/api/health") return next();
  if (tokenOk(req)) return next();
  return res.status(401).json({ error: "unauthorized" });
});

// 开发期请求日志（PI_DESK_LOG_REQ=1 才开）
if (process.env.PI_DESK_LOG_REQ) {
  app.use((req, _res, next) => {
    if (req.path.startsWith("/api/") || req.path.endsWith(".js")) {
      console.log(`${new Date().toISOString().slice(11, 19)} ${req.method} ${req.path}`);
    }
    next();
  });
}

const server = createServer(app);
const wss = new WebSocketServer({ server, path: "/ws" });
// ws 会把底层 server 的 error 再 emit 一次；不接住会导致端口占用时未捕获异常直接崩
wss.on("error", (err) => {
  if (err && err.code !== "EADDRINUSE") console.error(`[pi-desktop] WS 服务错误: ${err.message || err}`);
});

const createPi = (cwd, sessionPath = "") => new PiSession({
  cwd,
  sessionPath,
  env: { PI_PET_STATE_FILE: pet.PET_STATE_FILE, PI_PET_DISABLE: "1" },
});
let pi = createPi(CWD);

// 最近一次已知状态，给新连接做快照
let lastState = null;
let lastThinkingLevels = null; // 当前模型实际支持的思考档位（get_available_thinking_levels）
let lastModels = null;
let lastCommands = null;
let remoteModelState = {};   // provider -> 最近一次远端 /models 探测结果
let pendingModelReload = false; // 有活跃任务时暂缓的模型配置重载
let piStarting = true;

// ---- pi 生命周期 / 自愈状态 ----
let piRestarts = 0;
let lastPiExit = null;
let lastPiError = null;
let rpcLastMs = 0;
let recovering = false;
let recoverReason = null;
let lastRecoveredAt = 0;
let piLastActivityAt = Date.now();
let lastActivitySource = "";
let lastPromptAt = 0;
let promptPendingSince = 0;
let lastSessionSwitchAt = 0;
let abortingUntil = 0;
let workspaceSwitching = false;
let stoppingAll = false;
let piRestartTimer = null;
let crashTimes = [];
const activeTools = new Map(); // toolCallId -> startedAt
let toolAbortAt = 0;
const stallReloadTimes = [];
let stallHistory = [];
let stallLimitNotified = false;
let eventLoopLagMs = 0;
let lastLagTick = Date.now();
const lagTimer = setInterval(() => {
  const now = Date.now();
  eventLoopLagMs = Math.max(0, now - lastLagTick - 1000);
  lastLagTick = now;
}, 1000);
lagTimer.unref?.();

function stallConfig() {
  const st = config.getSettings().stall || {};
  const envMs = parseInt(process.env.PI_DESK_STALL_MS || "", 10);
  const periodMs = Math.max(1000, envMs > 0 ? envMs : (Number(st.periodMs) || 15000));
  const envGrace = parseInt(process.env.PI_DESK_STALL_GRACE_MS || "", 10);
  return {
    enabled: process.env.PI_DESK_STALL_DISABLED === "1" ? false : st.enabled !== false,
    periodMs,
    graceMs: Math.max(500, envGrace > 0 ? envGrace : 30000),
  };
}

function noteStall(type, detail = {}) {
  const rec = { type, at: Date.now(), ...detail };
  stallHistory.push(rec);
  if (stallHistory.length > 10) stallHistory.shift();
  return rec;
}

function markPiActivity(source = "") {
  piLastActivityAt = Date.now();
  lastActivitySource = source;
}

function resetStallSignals() {
  activeTools.clear();
  toolAbortAt = 0;
  promptPendingSince = 0;
  markPiActivity("reset");
}

function captureLastUserMessage() {
  try {
    const cur = (wb.state.runs || []).find((r) => r.id === wb.state.currentRunId) || null;
    if (cur) {
      const steps = cur.steps || [];
      for (let i = steps.length - 1; i >= 0; i--) {
        const st = steps[i];
        if (st && st.role === "user" && st.text) return String(st.text);
      }
      if (cur.promptPreview) return String(cur.promptPreview);
    }
  } catch {}
  return "";
}

function broadcast(msg) {
  const data = JSON.stringify(msg);
  for (const client of wss.clients) {
    if (client.readyState === 1) client.send(data);
  }
}

// ---------- 工作台状态机（server/workbench.js） ----------
// 消费 pi RPC 现有事件 + 控制命令，输出统一状态；不额外调用模型。
// 不同端口（如日常 8900 / 调试 8898）用独立数据目录，避免两个实例互相覆盖事件日志。
const WB_DIR = process.env.PI_WORKBENCH_DIR || join(homedir(), ".config", "pi-desktop", PORT === DEFAULT_PORT ? "workbench" : `workbench-${PORT}`);
const wb = new WorkbenchState({ dir: WB_DIR });
wb.processBoot({ cwd: CWD, pid: process.pid });

// 桌宠联动：工作台作为唯一状态出口。现在每个实例有自己的桌宠通道（独立 StateDir + InstanceId），
// 8900 驱动正式桌宠，8898 等调试实例驱动自己的测试桌宠，互不抢占。
// 走 pet.events.jsonl（带 seq + authoritative），不直接改 state.json，避免和 pi-pet 扩展互相覆盖
const PET_DRIVE = process.env.PI_DESK_PET_DRIVE !== "0";
let petSeq = 0;
let petLastKey = "";
let petLastSentAt = 0;
let petTransientDone = "";
let petLastApprovalSig = "";
const PET_TOOL_MSG = {
  bash: "正在执行命令…", read: "正在读文件…", write: "正在写文件…", edit: "正在改文件…",
  grep: "正在搜索代码…", find: "正在找文件…", ls: "正在看目录…",
  web_search: "正在查资料…", deepseek_search: "正在联网搜索…", deepseek_fetch: "正在抓网页…",
};

function cleanOneLine(s) {
  return String(s ?? "").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
}

function clipText(s, max) {
  const arr = [...String(s ?? "")];
  return arr.length > max ? arr.slice(0, max - 1).join("") + "…" : arr.join("");
}

/** 审批条目 -> 桌宠展示用标题（工具名 + 文件名，脱敏/截断，不带完整路径或命令） */
function approvalDisplay(a = {}) {
  const msg = String(a.message || "");
  let tool = "";
  let target = "";
  const mt = msg.match(/工具[：:]\s*([^\r\n]+)/);
  if (mt) tool = cleanOneLine(mt[1]);
  const mo = msg.match(/对象[：:]\s*([^\r\n]+)/);
  if (mo) target = cleanOneLine(mo[1]);
  if (!tool || !target) {
    const t = cleanOneLine(a.title);
    const m = t.match(/^(?:工具[：:]\s*)?([A-Za-z][\w-]*)\s+(.+)$/);
    if (m) { if (!tool) tool = m[1]; if (!target) target = cleanOneLine(m[2]); }
    else if (!tool) tool = t || cleanOneLine(a.method) || "操作";
  }
  if (target) {
    if (tool === "bash") target = "";
    else target = target.replace(/\\/g, "/").split("/").filter(Boolean).pop() || target;
  }
  if (!tool) tool = cleanOneLine(a.method) || "操作";
  const raw = [tool, target].filter(Boolean).join(" ").trim() || "需要确认";
  return {
    id: String(a.id),
    tool,
    title: clipText(raw, 20),
    bubble: clipText(raw, 24),
    confirmable: a.method === "confirm",
  };
}

function approvalViewItems() {
  return (wb.state?.approvals?.pending || []).map(approvalDisplay);
}

function petViewState() {
  const pending = wb.state?.approvals?.pending || [];
  if (pending.length) {
    return {
      key: `wait:${pending.map((a) => a.id).join(",")}`,
      state: "waiting",
      // 气泡只提示待审批数量，具体文件/工具放右键菜单与审批中心
      msg: `待审批 ${pending.length} 项`,
      heartbeat: true,
    };
  }
  const runs = wb.state?.runs || [];
  const curRunId = wb.state?.currentRunId || null;
  const cur = curRunId ? (runs.find((r) => r.id === curRunId) || null) : null;
  const curSessionId = wb.state?.session?.id || null;
  // 当前 Run 属于旧会话（切会话/新会话后遗留）时，桌宠不再持续报旧状态
  if (!cur || (cur.sessionId && curSessionId && cur.sessionId !== curSessionId)) {
    return { key: "idle", state: "idle", msg: "", heartbeat: false };
  }
  switch (cur.status) {
    case "running":
    case "retrying": {
      const last = cur.steps && cur.steps.length ? cur.steps[cur.steps.length - 1] : null;
      const tool = last && last.kind === "tool" ? last.toolName : "";
      const msg = cur.status === "retrying" ? "重试中…" : (PET_TOOL_MSG[tool] || "正在干活…");
      return { key: `work:${cur.id}:${cur.status}`, state: "review", msg, heartbeat: true };
    }
    case "waiting":
      return { key: `waitrun:${cur.id}`, state: "waiting", msg: "等你确认", heartbeat: true };
    case "failed":
      return { key: `fail:${cur.id}`, state: "failed", msg: "这轮出错了，等你来看…", heartbeat: true };
    case "interrupted":
      // 中断只提示一次（随后回 idle），不再 heartbeat 常驻报错
      return { key: `intr:${cur.id}`, state: "failed", msg: "运行中断了", transient: true, revertAfter: 3200 };
    case "done":
      return { key: `done:${cur.id}`, state: "waving", msg: "搞定啦！", transient: true, revertAfter: 2400 };
    case "aborted":
      return { key: `abort:${cur.id}`, state: "idle", msg: "已停下", transient: true, revertAfter: 1200 };
    default:
      return { key: `idle:${cur.id}`, state: "idle", msg: "", heartbeat: false };
  }
}

let petTransientTimer = null;
function clearPetTransient() {
  if (petTransientTimer) { clearTimeout(petTransientTimer); petTransientTimer = null; }
  petTransientDone = "";
}

function syncPetApprovals(force = false) {
  if (!PET_DRIVE) return;
  try {
    const items = approvalViewItems();
    const sig = JSON.stringify(items.map((i) => [i.id, i.title, i.tool, i.confirmable]));
    if (!force && sig === petLastApprovalSig) return;
    petLastApprovalSig = sig;
    // F-13: 审批变化时取消旧瞬时状态定时器，防止稍后把状态覆写成 idle
    clearPetTransient();
    petSeq++;
    pet.sendPetEvent({ cmd: "approval", items, origin: ORIGIN, ts: Date.now(), seq: petSeq });
  } catch {}
}

function syncPetViewState(force = false) {
  if (!PET_DRIVE) return;
  try {
    syncPetApprovals(force);
    const view = petViewState();
    const now = Date.now();
    if (view.transient) {
      if (petTransientDone === view.key) return;
      clearPetTransient();
      petTransientDone = view.key;
      petLastKey = view.key;
      petLastSentAt = now;
      const runId = wb.state?.currentRunId || null;
      petSeq++;
      pet.sendPetEvent({ cmd: "state", state: view.state, msg: view.msg, origin: ORIGIN, ts: now, seq: petSeq, authoritative: true, runId });
      const revertKey = view.key;
      petTransientTimer = setTimeout(() => {
        try {
          if (petTransientDone !== revertKey) return;
          // 状态带 runId 校验：已经切到新 run 就不再用旧瞬时状态覆写
          if ((wb.state?.currentRunId || null) !== runId) return;
          petTransientTimer = null;
          petTransientDone = "";
          petSeq++;
          pet.sendPetEvent({ cmd: "state", state: "idle", msg: "", origin: ORIGIN, ts: Date.now(), seq: petSeq, authoritative: true, runId });
          petLastKey = "idle";
        } catch {}
      }, view.revertAfter || 2200);
      petTransientTimer.unref?.();
      return;
    }
    const needSend = force || view.key !== petLastKey || (view.heartbeat && now - petLastSentAt > 2400);
    if (!needSend) return;
    // 新状态到来：取消旧的瞬时状态恢复定时器并清标记
    clearPetTransient();
    petLastKey = view.key;
    petLastSentAt = now;
    petSeq++;
    pet.sendPetEvent({ cmd: "state", state: view.state, msg: view.msg, origin: ORIGIN, ts: now, seq: petSeq, authoritative: true, runId: wb.state?.currentRunId || null });
  } catch {}
}
setInterval(() => { try { syncPetViewState(false); } catch {} }, 2000).unref?.();

// ---------- 桌宠 -> 后端动作（pet.actions.jsonl）----------
let uiThemeSnapshot = null;
let uiActionSeq = 0;
let pendingUiActions = [];
function queueUiAction(action) {
  const rec = { id: ++uiActionSeq, ts: Date.now(), ...action };
  pendingUiActions.push(rec);
  const now = Date.now();
  pendingUiActions = pendingUiActions.filter((a) => now - a.ts < 12000).slice(-8);
  return rec;
}
function recentUiActions() {
  const now = Date.now();
  pendingUiActions = pendingUiActions.filter((a) => now - a.ts < 12000);
  return pendingUiActions;
}
function openExternalUrl(url) {
  const rundll32 = process.platform === "win32" ? "rundll32.exe" : "/mnt/c/Windows/System32/rundll32.exe";
  const child = spawn(rundll32, ["url.dll,FileProtocolHandler", String(url)], { detached: true, stdio: "ignore", windowsHide: true });
  child.on("error", () => {});
  child.unref();
}

function applyUiResponse(id, payload, source = "ui") {
  const pending = wb.state?.approvals?.pending || [];
  const item = pending.find((a) => String(a.id) === String(id));
  if (!item) return { ok: false, error: "这条审批已失效" };
  if (item.expiresAt && Date.now() > Number(item.expiresAt)) return { ok: false, error: "这条审批已过期" };
  const ok = pi.respondUi(item.id, payload);
  if (ok) {
    try { wb.handleUiResponse(item.id, payload); } catch {}
    try { wb.noteControl("ui_response", { id: String(item.id), source }, { ok: true }); } catch {}
    try { syncPetViewState(true); } catch {}
    try { broadcast({ type: "workbench", data: wb.summary() }); } catch {}
  }
  return ok ? { ok: true } : { ok: false, error: "pi 未连接" };
}

const petHandledIds = new Set();
async function handlePetOpenAction(act) {
  const raw = String(act.target || "workbench");
  const kind = raw === "settings" ? "settings" : raw === "approval" || raw === "approvals" ? "approval" : raw === "error" ? "error" : "workbench";
  const targetId = act.id ? String(act.id) : null;
  // 1) 先通过 WebSocket 通知已打开的前端执行页面动作（不阻塞，窗口最小化恢复后也能处理）
  try { broadcast({ type: "ui-action", data: { kind, targetId } }); } catch {}
  // 2) 有桌面壳时：只让壳做原生窗口唤起/还原（tray 轮询执行，不再同步 evaluate_js）
  const shell = await pet.shellPid();
  if (shell) {
    queueUiAction({ kind, ...(targetId ? { targetId } : {}) });
    return;
  }
  // 3) 没有桌面壳才用浏览器兜底
  let url = `${ORIGIN}/`;
  if (kind === "settings") url = `${ORIGIN}/?pet=settings`;
  else if (kind === "approval") url = `${ORIGIN}/?approval=${encodeURIComponent(targetId || "all")}`;
  else if (kind === "error") url = `${ORIGIN}/?focus=error`;
  try { openExternalUrl(url); } catch {}
}

async function handlePetAction(act) {
  if (!act || typeof act !== "object" || !PET_DRIVE) return;
  const now = Date.now();
  const ts = Number(act.ts || 0);
  if (ts > 0 && (now - ts > 60000 || ts - now > 60000)) return; // 过期动作忽略
  if (act.type === "approval") {
    const id = String(act.id ?? "");
    const decision = act.decision === "allow" ? "allow" : act.decision === "deny" ? "deny" : "";
    if (!id || !decision) return;
    const item = (wb.state?.approvals?.pending || []).find((a) => String(a.id) === id);
    if (!item || item.method !== "confirm") return;
    if (item.expiresAt && now > Number(item.expiresAt)) return;
    const key = `approval:${item.id}`;
    if (petHandledIds.has(key)) return;
    petHandledIds.add(key);
    if (petHandledIds.size > 300) petHandledIds.delete(petHandledIds.values().next().value);
    applyUiResponse(item.id, { confirmed: decision === "allow" }, "pet");
  } else if (act.type === "open") {
    await handlePetOpenAction(act);
  }
}

let actionsDrainTimer = null;
let actionsDraining = false;
async function drainPetActionsSoon(delay = 40) {
  if (actionsDrainTimer) clearTimeout(actionsDrainTimer);
  actionsDrainTimer = setTimeout(async () => {
    actionsDrainTimer = null;
    if (actionsDraining) return;
    actionsDraining = true;
    try {
      if (!PET_DRIVE) return;
      for (const act of pet.drainPetActions()) {
        try { await handlePetAction(act); } catch {}
      }
    } catch {} finally { actionsDraining = false; }
  }, delay);
  actionsDrainTimer.unref?.();
}
// F-11: 桌宠动作队列用 fs.watch 即时触发，低频兜底轮询
try {
  const actionsPath = join(pet.PET_STATE_DIR, "pet.actions.jsonl");
  const watcher = watch(pet.PET_STATE_DIR, { persistent: false }, (_evt, filename) => {
    if (!filename || String(filename).includes("pet.actions")) drainPetActionsSoon(40);
  });
  watcher.on("error", () => {});
} catch {}
setInterval(() => { drainPetActionsSoon(0); }, 2000).unref?.();

wb.on("event", (ev) => {
  broadcast({ type: "workbench-event", data: { seq: ev.seq, ts: ev.ts, kind: ev.kind, transient: !!ev.transient } });
});
let wbBroadcastTimer = null;
wb.on("change", () => {
  try { syncPetViewState(); } catch {}
  if (wbBroadcastTimer) return;
  wbBroadcastTimer = setTimeout(() => {
    wbBroadcastTimer = null;
    broadcast({ type: "workbench", data: wb.summary() });
  }, 120);
  wbBroadcastTimer.unref?.();
});

let statsTimer = null;
function refreshWorkbenchStats(delay = 300) {
  if (statsTimer) clearTimeout(statsTimer);
  statsTimer = setTimeout(async () => {
    statsTimer = null;
    if (!pi.alive) return;
    try { wb.applyStats(await pi.getStats()); } catch {}
  }, delay);
  statsTimer.unref?.();
}

async function syncWorkbenchSession() {
  if (!pi.alive) return;
  try { wb.syncSession(await pi.getState()); } catch {}
}

/** 拉取当前模型支持的思考档位；失败时保留旧值 */
async function refreshThinkingLevels() {
  if (!pi.alive) return lastThinkingLevels;
  try {
    const d = await pi.getAvailableThinkingLevels();
    const levels = Array.isArray(d?.levels) && d.levels.length ? d.levels : null;
    if (levels) lastThinkingLevels = levels;
  } catch (e) {
    console.warn(`[pi-desktop] 获取思考档位失败: ${e.message}`);
  }
  return lastThinkingLevels;
}

const THINKING_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** 模型不支持所设档位时，就近上取一个支持的档位（宁多想一点，不少想） */
function pickThinkingFallback(want, levels) {
  if (!Array.isArray(levels) || !levels.length || !want) return want;
  if (levels.includes(want)) return want;
  const rank = (l) => { const i = THINKING_ORDER.indexOf(l); return i < 0 ? THINKING_ORDER.length : i; };
  const sorted = levels.slice().sort((a, b) => rank(a) - rank(b));
  const atLeast = sorted.find((l) => rank(l) >= rank(want));
  return atLeast || sorted[sorted.length - 1] || want;
}

/**
 * 记忆机制：把 pi-desktop 设置里保存的模型 / 思考等级套到当前 pi 会话上。
 * 用于 pi 重启、切工作区、以及「新建会话」（pi 新会话会回落到 ~/.pi/agent/settings.json 默认模型）之后。
 * 返回 { state, changed }，state 为套用后的状态。
 */
async function applySavedModelAndThinking(p, state) {
  let effectiveState = state || {};
  let changed = false;
  try {
    const saved = config.getSettings().model || {};
    if (saved.provider && saved.id) {
      const cur = effectiveState.model || {};
      if (cur.provider !== saved.provider || cur.id !== saved.id) {
        try {
          const model = await p.setModel(saved.provider, saved.id);
          effectiveState = { ...effectiveState, model };
          changed = true;
        } catch (e) {
          console.warn(`[pi-desktop] 恢复上次模型失败: ${e.message}`);
        }
      }
    }
    const levels = await refreshThinkingLevels();
    const desired = saved.thinking || effectiveState.thinkingLevel;
    if (desired) {
      // 保存的档位可能在当前模型上不存在（如 deepseek 的 medium 被映射为 null），就近上取
      const target = pickThinkingFallback(desired, levels);
      if (effectiveState.thinkingLevel !== target) {
        try {
          await p.setThinkingLevel(target);
          effectiveState = { ...effectiveState, thinkingLevel: target };
          changed = true;
        } catch (e) {
          console.warn(`[pi-desktop] 恢复思考等级失败: ${e.message}`);
        }
      }
      // 注意：不把收敛后的档位回写设置。保存的意图属于用户可能切去的其它模型，
      // 例如在 qwen（无思考）上启动不应抹掉为 deepseek 选的 low；真正提交以 /api/thinking 为准。
    }
  } catch {}
  return { state: effectiveState, changed };
}

function attachPiListeners(p) {
  p.on("event", (rec) => {
    markPiActivity("event:" + (rec?.type || ""));
    promptPendingSince = 0;
    if (rec.type === "tool_execution_start") {
      if (rec.toolCallId) activeTools.set(rec.toolCallId, Date.now());
      else activeTools.set(`anon-${Date.now()}`, Date.now());
    } else if (rec.type === "tool_execution_end") {
      if (rec.toolCallId) activeTools.delete(rec.toolCallId);
      if (!activeTools.size) toolAbortAt = 0;
    }
    if (rec.type === "thinking_level_changed") lastState = { ...(lastState || {}), thinkingLevel: rec.level };
    try { wb.handlePiEvent(rec); } catch (e) { console.log("[workbench] pi event error:", e.message); }
    if (["agent_end", "agent_settled", "compaction_end"].includes(rec.type)) refreshWorkbenchStats(250);
    broadcast({ type: "event", data: rec });
  });
  p.on("response", (_rec, ms) => {
    markPiActivity("response");
    if (Number.isFinite(ms) && ms >= 0) rpcLastMs = ms;
  });
  p.on("ui_request", (rec) => {
    markPiActivity("ui_request");
    try { wb.handleUiRequest(rec); } catch {}
    broadcast({ type: "ui", data: rec });
  });
  p.on("stderr", (text) => broadcast({ type: "stderr", data: text }));
  p.on("stdin_error", (err) => {
    if (p !== pi) return;
    lastPiError = `stdin: ${err?.message || err}`;
    console.error("[pi-desktop] " + lastPiError);
    if (!recovering && !p.__stopping) scheduleCrashRecovery("stdin_error");
  });
  p.on("start_timeout", (err) => {
    if (p !== pi) return;
    lastPiError = `启动超时: ${err?.message || err}`;
    console.error("[pi-desktop] " + lastPiError);
  });
  p.on("ready", async (state) => {
    piStarting = false;
    recovering = false;
    recoverReason = null;
    lastPiExit = null;
    lastPiError = null;
    lastRecoveredAt = Date.now();
    lastState = state;
    // 稳定运行 60 秒后才清零崩溃计数（期间再次崩溃仍计入预算）
    try {
      const stableTimer = setTimeout(() => {
        if (p === pi && pi.alive) crashTimes = [];
      }, 60000);
      stableTimer.unref?.();
    } catch {}
    // 记忆机制：重新打开/刷新（含后端重启、切工作区、pi 恢复）后恢复上次选择的模型与思考等级
    const restored = await applySavedModelAndThinking(p, state);
    state = restored.state;
    if (restored.changed) {
      lastState = state;
      try { wb.syncSession(state); } catch {}
    }
    lastState = state;
    // pi 就绪后同步一次桌宠余额 / 保存当前模型归属
    try {
      const mm = state?.model || null;
      if (mm?.provider) syncBalanceForModel(mm.provider, mm.id || "");
    } catch {}
    try {
      wb.processReady({ pid: p.pid, cwd: CWD });
      wb.syncSession(state);
      refreshWorkbenchStats(100);
    } catch {}
    console.log(`[pi-desktop] pi 已就绪  model=${state?.model?.id}  cwd=${CWD}`);
    broadcast({ type: "ready", data: { alive: true, starting: false } });
    // pi 就绪前首屏可能只拿到空 models/空历史，这里补一份完整快照
    try { broadcast({ type: "snapshot", data: await snapshot() }); } catch {}
  });
  p.on("exit", ({ code, signal }) => {
    if (p !== pi) return;
    if (p.__stopping) return;
    piStarting = false;
    lastPiExit = { code: code ?? null, signal: signal ?? null, at: Date.now() };
    try { wb.processExit({ code, signal }); } catch {}
    broadcast({ type: "status", data: { alive: false, starting: false, code, signal } });
    console.warn(`[pi-desktop] pi 进程退出 (code=${code}, signal=${signal})`);
    if (!stoppingAll) scheduleCrashRecovery("crash");
  });
  p.on("fatal", (err) => {
    if (p !== pi) return;
    lastPiError = String(err && err.message || err);
    piStarting = false;
    broadcast({ type: "fatal", data: lastPiError });
    if (!stoppingAll && !p.__stopping) scheduleCrashRecovery("fatal");
  });
}
attachPiListeners(pi);

/** 崩溃/启动失败退避：1s → 2s → 4s，30 秒内最多 3 次 */
function scheduleCrashRecovery(reason = "crash") {
  if (stoppingAll || recovering || piRestartTimer) return;
  const now = Date.now();
  // F-08: 只有稳定运行满 60 秒才算恢复（ready 不再清空 crashTimes）
  crashTimes = crashTimes.filter((t) => now - t < 60000);
  if (crashTimes.length >= 3) {
    const msg = "pi 连续多次启动失败，已停止自动重启，请手动检查或重启";
    console.error("[pi-desktop] " + msg);
    noteStall("give_up", { reason });
    broadcast({ type: "status", data: { alive: false, starting: false, restarting: false, givingUp: true, reason } });
    broadcast({ type: "fatal", data: msg });
    return;
  }
  crashTimes.push(now);
  const attempt = crashTimes.length;
  const delay = [1000, 2000, 4000][Math.min(attempt - 1, 2)];
  broadcast({ type: "status", data: { alive: false, starting: true, restarting: true, attempt, reason, delay } });
  piRestartTimer = setTimeout(() => {
    piRestartTimer = null;
    recoverPi(reason, { attempt }).catch(() => {});
  }, delay);
  piRestartTimer.unref?.();
}

/** 统一恢复入口：主动重启（切工作区）/ 手动重启 / 崩溃重启 / 卡死重载共用，带互斥锁 */
async function recoverPi(reason, opts = {}) {
  if (recovering) return { ok: false, busy: true };
  recovering = true;
  recoverReason = reason;
  const stallReload = reason === "stall";
  const draft = stallReload ? captureLastUserMessage() : "";
  const old = pi;
  const prevSessionPath = opts.workspaceChange || opts.resetSession
    ? ""
    : (activeSessionPath || lastState?.sessionFile || "");
  const keepSession = opts.sessionPath !== undefined ? opts.sessionPath : prevSessionPath;

  if (stallReload) {
    try { wb.markInterrupted("任务长时间无响应，已自动重新加载", { reason: "stall_reload" }); } catch {}
    try { wb.noteControl("stall_reload", { reason }, { ok: true, note: "检测到任务无响应，自动重新加载" }); } catch {}
    noteStall("reload", { reason, draft: draft ? draft.slice(0, 120) : "" });
  } else if (reason === "workspace" || reason === "manual") {
    try { wb.markInterrupted(reason === "workspace" ? "切换工作区，运行中断" : "手动重启 pi，运行中断", { reason: `pi_${reason}` }); } catch {}
    if (reason === "manual") { stallReloadTimes.length = 0; stallLimitNotified = false; }
  }
  try { syncPetViewState(true); } catch {}
  broadcast({
    type: "status",
    data: {
      recovering: true, reason, alive: false, starting: true, restarting: true,
      attempt: opts.attempt || 0, restartingPi: true,
    },
  });

  if (old) {
    old.__stopping = true;
    try { old.removeAllListeners(); } catch {}
    await old.stop(2000).catch(() => {});
  }
  if (opts.workspaceChange) {
    CWD = opts.cwd || CWD;
    activeSessionPath = "";
    HIST_CACHE.clear();
    lastState = null;
    lastModels = null;
    lastCommands = null;
  } else if (opts.cwd) {
    CWD = opts.cwd;
  }
  if (opts.resetSession) activeSessionPath = "";
  // 重启 pi 后模型/命令列表可能变化（例如刚加了供应商 Key），强制重新拉取
  lastModels = null;
  lastCommands = null;
  resetStallSignals();

  piStarting = true;
  lastPiExit = null;
  const newPi = createPi(CWD, keepSession || "");
  pi = newPi;
  attachPiListeners(newPi);
  try {
    try { wb.processBoot({ cwd: CWD, pid: process.pid }); } catch {}
    await newPi.start();
    piRestarts++;
    // ready 监听器已同步更新标志，这里兜底保证锁释放
    recovering = false;
    recoverReason = null;
    piStarting = false;
    pendingModelReload = false;
    lastRecoveredAt = Date.now();
    if (stallReload) {
      noteStall("reloaded", { reason: "stall", restarts: piRestarts });
      broadcast({
        type: "status",
        data: { recovering: false, alive: true, starting: false, reason: "stall", reloaded: true, draft: draft || "", restarts: piRestarts },
      });
    } else {
      broadcast({
        type: "status",
        data: { recovering: false, alive: true, starting: false, reason, restarts: piRestarts },
      });
    }
    return { ok: true, restarts: piRestarts };
  } catch (e) {
    recovering = false;
    recoverReason = null;
    piStarting = false;
    lastPiError = e?.message || String(e);
    noteStall("recover_failed", { reason, error: lastPiError });
    console.error(`[pi-desktop] pi 恢复失败（${reason}）: ${lastPiError}`);
    broadcast({ type: "status", data: { recovering: false, alive: false, starting: false, reason, error: lastPiError } });
    if (!stoppingAll) scheduleCrashRecovery(reason);
    return { ok: false, error: lastPiError };
  }
}

/** 当前是否有活跃任务/生成中（模型配置变更重载前检查） */
function modelChangeBlocked() {
  try {
    if (isBusy()) return true;
    if (promptPendingSince > 0) return true;
    if (lastState?.isStreaming) return true;
  } catch {}
  return false;
}

/** 模型配置变更后重载 pi（等正在进行的重启结束；busy 时暂缓并返回 pending） */
async function reloadPiForModelChange({ force = false } = {}) {
  if (recovering) {
    for (let i = 0; i < 50 && recovering; i++) await new Promise((r) => setTimeout(r, 200));
    if (recovering) return { ok: false, error: "pi 正在重启中，请稍后重试" };
  }
  if (!force && modelChangeBlocked()) {
    pendingModelReload = true;
    return { ok: false, busy: true, pending: true, error: "当前有任务正在运行，模型配置将在任务结束后生效" };
  }
  pendingModelReload = false;
  return recoverPi("model", {});
}

/** 活跃任务结束后自动应用暂缓的模型配置重载（避免打断流式回答） */
function maybeApplyPendingModelReload() {
  if (!pendingModelReload || recovering || stoppingAll || !pi.alive || modelChangeBlocked()) return;
  pendingModelReload = false;
  recoverPi("model", {}).then(async (r) => {
    if (r && r.ok) await refreshAvailableModels();
  }).catch(() => {});
}
setInterval(maybeApplyPendingModelReload, 1500).unref?.();

/** 拉取 pi 可用模型并刷新快照缓存 */
async function refreshAvailableModels() {
  if (!pi.alive) return [];
  try {
    const raw = await pi.getModels();
    const list = Array.isArray(raw) ? raw : (raw?.models || []);
    lastModels = list;
    return list;
  } catch { return []; }
}

async function ensureModelsLoaded() {
  if (pi.alive && (!lastModels || !Array.isArray(lastModels))) await refreshAvailableModels();
  return Array.isArray(lastModels) ? lastModels : [];
}

/** 过滤掉远端 /models 已确认下线的模型（目录和快照都一致隐藏） */
function visibleAvailableModels(list) {
  const arr = Array.isArray(list) ? list : (Array.isArray(list?.models) ? list.models : []);
  const offlineByProv = new Map();
  for (const [pid, st] of Object.entries(remoteModelState || {})) {
    if (st && Array.isArray(st.offline) && st.offline.length) offlineByProv.set(pid, new Set(st.offline.map(String)));
  }
  if (!offlineByProv.size) return arr;
  return arr.filter((m) => {
    if (!m || !m.provider || !m.id) return true;
    const set = offlineByProv.get(String(m.provider));
    return !(set && set.has(String(m.id)));
  });
}

/** 组装后端统一的模型目录（品牌 → 槽位 → 模型） */
function currentModelCatalog() {
  const cur = lastState?.model?.provider || config.getSettings()?.model?.provider || "";
  const available = Array.isArray(lastModels) ? lastModels : (Array.isArray(lastModels?.models) ? lastModels.models : []);
  return buildModelCatalog({ available, remoteState: remoteModelState, currentProvider: cur });
}

function conservativeModel(id, name = "") {
  return {
    id: String(id),
    name: String(name || id),
    reasoning: false,
    input: ["text"],
    contextWindow: 128000,
    maxTokens: 16384,
  };
}

const SIX_MONTHS_MS = 183 * 24 * 60 * 60 * 1000;

/** 解析远端模型上线时间（秒/毫秒/ISO 字符串） */
function parseModelCreated(v) {
  if (v == null || v === "") return 0;
  if (typeof v === "number" && Number.isFinite(v)) return v > 1e12 ? v : v * 1000;
  if (typeof v === "string") {
    const str = v.trim();
    if (!str) return 0;
    if (/^\d+$/.test(str)) {
      const n = Number(str);
      return n > 1e12 ? n : n * 1000;
    }
    const t = Date.parse(str);
    if (Number.isFinite(t)) return t;
  }
  return 0;
}

/** 没有 created 元数据时，从模型 ID 里的日期（如 2024-05-13 / 20240513）粗略判断上线时间 */
function guessCreatedFromId(id) {
  const m = String(id || "").match(/(?:^|[-_])(20\d{2})[-_]?(\d{2})[-_]?(\d{2})(?:$|[-_])/);
  if (!m) return 0;
  const y = Number(m[1]), mo = Number(m[2]), day = Number(m[3]);
  if (mo < 1 || mo > 12 || day < 1 || day > 31) return 0;
  const t = Date.UTC(y, mo - 1, day);
  return Number.isFinite(t) ? t : 0;
}

/** 远端探测结果里筛出“本地没有且上线未超过 6 个月”的新模型，按上线时间倒序 */
function freshDiscoveredFromProbe(chk, localIds = new Set()) {
  const meta = chk && typeof chk.modelMeta === "object" ? chk.modelMeta : {};
  const cutoff = Date.now() - SIX_MONTHS_MS;
  const out = [];
  for (const rawId of Array.isArray(chk?.models) ? chk.models : []) {
    const id = String(rawId || "").trim();
    if (!id || localIds.has(id)) continue;
    const m = meta[id] || {};
    const created = parseModelCreated(m.created) || guessCreatedFromId(id);
    if (created && created < cutoff) continue; // 不显示 6 个月前上线的旧模型
    out.push({ id, name: m.name || id, created: created || 0 });
  }
  out.sort((a, b) => (Number(b.created) || 0) - (Number(a.created) || 0) || a.id.localeCompare(b.id));
  return out;
}

/** 用探测结果更新某个槽位的远端发现/下线状态（不落盘；下线模型不展示） */
function updateRemoteStateFromProbe(provider, chk, available, { autoAdded = [] } = {}) {
  const now = Date.now();
  const prev = remoteModelState[provider] || {};
  if (!chk || !chk.ok) {
    remoteModelState[provider] = {
      ...prev, checkedAt: now, ok: false,
      error: (chk && chk.error) || "探测失败",
      discovered: [], offline: [],
    };
    return;
  }
  const remoteIds = [...new Set((chk.models || []).map((x) => String(x)).filter(Boolean))];
  const localIds = new Set((Array.isArray(available) ? available : [])
    .filter((m) => m && m.provider === provider && m.id)
    .map((m) => String(m.id)));
  const discovered = freshDiscoveredFromProbe(chk, localIds);
  const offline = remoteIds.length ? [...localIds].filter((id) => !remoteIds.includes(id)) : [];
  remoteModelState[provider] = {
    ...prev, checkedAt: now, ok: true, error: "",
    remoteIds,
    discovered,
    offline,
    autoAdded: [...new Set([...(prev.autoAdded || []), ...autoAdded.map(String)])],
  };
}

/** 把远端发现的新模型写入 models.json（内置槽位只写 models；自定义/needsModels 槽位带 baseUrl/api） */
function mergeDiscoveredModelIds(provider, ids, slot, displayNames = {}) {
  const clean = [...new Set((ids || []).map((x) => String(x || "").trim()).filter(Boolean))].slice(0, 60);
  if (!clean.length) return null;
  const preset = providerPreset(provider);
  const builtin = !!(slot?.builtin ?? preset?.builtin);
  const needsModels = !!(slot?.needsModels ?? preset?.needsModels);
  const models = clean.map((id) => conservativeModel(id, displayNames[id] || ""));
  const fragment = { models };
  if (!builtin || needsModels) {
    const baseUrl = slot?.baseUrl || preset?.baseUrl || readModelsJson().providers?.[provider]?.baseUrl || "";
    if (baseUrl) fragment.baseUrl = baseUrl;
    fragment.api = slot?.api || preset?.api || "openai-completions";
  }
  return mergeModelsProviders({ [provider]: fragment });
}

/** 刷新模型目录：清缓存重拉 pi；对已配置槽位探测远端 /models，记录发现/下线，不自动删模型 */
async function refreshModelsWithProbe() {
  lastModels = null;
  let available = await refreshAvailableModels();
  const slots = listProviders();
  const modelsRoot = readModelsJson();
  const jobs = [];
  for (const slot of slots) {
    if (!slot.hasKey) continue;
    const key = providerApiKey(slot.id);
    const baseUrl = slot.baseUrl || modelsRoot.providers?.[slot.id]?.baseUrl || providerPreset(slot.id)?.baseUrl || "";
    if (!key || !baseUrl) continue;
    jobs.push((async () => {
      const chk = await probeProviderConnection(slot.id, baseUrl, key);
      return { slot, chk };
    })());
  }
  const results = await Promise.all(jobs);
  const autoAddedProviders = [];
  const offlineRemovedProviders = [];
  for (const { slot, chk } of results) {
    const pid = slot.id;
    if (!chk.ok) {
      const prev = remoteModelState[pid] || {};
      remoteModelState[pid] = { ...prev, checkedAt: Date.now(), ok: false, error: chk.error || "探测失败", discovered: [], offline: [] };
      continue;
    }
    const localIds = new Set(available.filter((m) => m && m.provider === pid && m.id).map((m) => String(m.id)));
    const remoteIds = [...new Set((chk.models || []).map(String).filter(Boolean))];
    const discovered = freshDiscoveredFromProbe(chk, localIds);
    const offline = remoteIds.length ? [...localIds].filter((id) => !remoteIds.includes(id)) : [];
    const customLike = !slot.builtin || slot.needsModels;
    let autoAdded = [];
    let remainingDiscovered = discovered;
    if (customLike && discovered.length) {
      try {
        const picked = discovered.slice(0, 60);
        const ids = picked.map((d) => d.id);
        const names = Object.fromEntries(picked.map((d) => [d.id, d.name]));
        const mr = mergeDiscoveredModelIds(pid, ids, slot, names);
        if (mr) {
          autoAdded = ids;
          autoAddedProviders.push(pid);
          remainingDiscovered = discovered.filter((d) => !ids.includes(d.id));
        }
      } catch {}
    }
    // 远端下线的本地模型直接下掉：models.json 里有就从本地清单删掉；内置目录里的由 remoteState 过滤
    if (offline.length) {
      try {
        const rem = removeModelsFromProvider(pid, offline);
        if (rem.removed) offlineRemovedProviders.push(pid);
      } catch {}
    }
    remoteModelState[pid] = {
      ...(remoteModelState[pid] || {}),
      checkedAt: Date.now(), ok: true, error: "", remoteIds,
      discovered: remainingDiscovered, offline,
      autoAdded: [...new Set([...(remoteModelState[pid]?.autoAdded || []), ...autoAdded])],
    };
  }
  // 清理已不存在槽位的远端状态
  for (const pid of Object.keys(remoteModelState)) {
    if (!slots.some((s) => s.id === pid)) delete remoteModelState[pid];
  }
  let rr = null;
  if (autoAddedProviders.length || offlineRemovedProviders.length) {
    rr = await reloadPiForModelChange();
    if (rr.ok) available = await refreshAvailableModels();
  }
  return { autoAddedProviders, offlineRemovedProviders, reload: rr };
}

/** 切换工作区：用新的 cwd 重启 pi 子进程（旧的 run 会被标记 interrupted） */
async function restartPi(nextCwd) {
  if (recovering) throw new Error("正在重启 pi，请稍候");
  workspaceSwitching = true;
  try {
    const r = await recoverPi("workspace", { cwd: nextCwd, workspaceChange: true });
    if (!r.ok) throw new Error(r.error || "重启 pi 失败");
  } finally {
    workspaceSwitching = false;
  }
}

/** 任务卡死自动检测（每 15 秒，PI_DESK_STALL_MS 可调） */
function triggerStallReload(source = "stall", extra = {}) {
  if (recovering || stoppingAll) return;
  const now = Date.now();
  while (stallReloadTimes.length && now - stallReloadTimes[0] > 10 * 60 * 1000) stallReloadTimes.shift();
  if (stallReloadTimes.length >= 3) {
    if (!stallLimitNotified) {
      stallLimitNotified = true;
      const msg = "任务卡住，已自动重载 3 次仍未恢复，请手动检查";
      noteStall("limit_reached", { source });
      console.warn("[stall] " + msg);
      broadcast({
        type: "status",
        data: {
          alive: false, starting: false, recovering: false, stalled: true, limitReached: true,
          reason: source, reloads: stallReloadTimes.length, message: msg,
        },
      });
      broadcast({ type: "stall-notice", data: { level: "error", message: msg } });
    }
    return;
  }
  stallReloadTimes.push(now);
  noteStall("stall_detected", { source, idleMs: extra.idle || 0, reloads: stallReloadTimes.length });
  console.warn(`[stall] 检测到任务无响应（${source}），自动重新加载（10 分钟内第 ${stallReloadTimes.length} 次）`);
  recoverPi("stall", { attempt: stallReloadTimes.length }).catch(() => {});
}

function stallTick() {
  const cfg = stallConfig();
  if (!cfg.enabled || recovering || stoppingAll || !pi.alive || piStarting) return;
  const now = Date.now();
  const cur = (wb.state.runs || []).find((r) => r.id === wb.state.currentRunId) || null;
  const activeRun = !!cur && ["running", "retrying"].includes(cur.status);
  const pendingPrompt = promptPendingSince > 0;
  if (!activeRun && !pendingPrompt) {
    activeTools.clear();
    toolAbortAt = 0;
    return;
  }
  // 豁免：待审批 / 刚发 prompt / 刚切会话 / 刚恢复 / 用户主动 abort / 切工作区
  if ((wb.state.approvals?.pending || []).length) return;
  if (now - lastRecoveredAt < cfg.graceMs) return;
  if (now - lastSessionSwitchAt < cfg.graceMs) return;
  if (lastPromptAt && now - lastPromptAt < cfg.graceMs) return;
  if (promptPendingSince && now - promptPendingSince < cfg.graceMs) return;
  if (now < abortingUntil) return;
  if (workspaceSwitching) return;
  // 自带超时的长命令（compact 180s / bash 300s 等）不纳入卡死判定
  const pend = pi.pendingCommands().filter((c) =>
    c.type === "compact" || c.type === "bash" || c.type === "export_html"
    || c.type === "switch_session" || c.type === "new_session" || c.timeoutMs >= 60000);
  if (pend.length) return;

  const idle = now - piLastActivityAt;
  if (activeTools.size) {
    if (idle >= 60000 && !toolAbortAt) {
      toolAbortAt = now;
      noteStall("tool_abort", { idle });
      console.warn(`[stall] 工具执行 ${Math.round(idle / 1000)}s 无输出，发送 abort`);
      try { pi.abort().catch(() => {}); } catch {}
      return;
    }
    if (toolAbortAt && now - toolAbortAt >= 10000) triggerStallReload("tool_timeout", { idle });
    return;
  }
  if (idle >= cfg.periodMs) triggerStallReload("stall", { idle });
}

let stallTimer = null;
function configureStallGuard() {
  const { periodMs } = stallConfig();
  if (stallTimer) clearInterval(stallTimer);
  stallTimer = setInterval(stallTick, periodMs);
  stallTimer.unref?.();
}

async function snapshot() {
  let state = lastState;
  // pi 还没就绪时不要发 get_state 等命令：它们会一直等到 pi 启动完（最长 30s）
  if (pi.alive) {
    try { state = await pi.getState(); lastState = state; } catch {}
    if (state?.sessionFile) activeSessionPath = state.sessionFile;
    if (state?.model?.provider) { try { syncBalanceForModel(state.model.provider, state.model.id || ""); } catch {} }
    if (!lastModels || !Array.isArray(lastModels)) { try { await refreshAvailableModels(); } catch {} }
    if (!lastCommands) { try { lastCommands = await pi.getCommands(); } catch {} }
    if (!lastThinkingLevels) { try { await refreshThinkingLevels(); } catch {} }
  }
  return {
    cwd: CWD,
    alive: pi.alive,
    starting: piStarting,
    state,
    models: visibleAvailableModels(lastModels),
    commands: lastCommands,
    pet: {
      state: pet.petState(),
      // 不走 PowerShell 实时查进程，避免首屏多等 2-5 秒；前端 /api/pet/state 会补
      running: pet.cachedPetRunning(),
      config: pet.getPetConfig(),
      origin: ORIGIN,
      channel: pet.petChannelInfo(),
      ...pet.skins(),
    },
    workbench: wb.summary(),
    version: APP_VERSION,
    thinkingLevels: lastThinkingLevels,
    modelSettings: config.getSettings().model || {},
  };
}

// ---------- HTTP API ----------
// 公开探活（壳与旧版兼容用）：不暴露敏感细节
app.get("/api/health", (_req, res) => res.json({ ok: true, app: "pi-desktop", port: PORT, version: APP_VERSION }));

// 详细健康信息（需 token；调试放行实例直接可读）
app.get("/api/health/detail", (_req, res) => {
  const cfg = stallConfig();
  res.json({
    ok: true,
    app: "pi-desktop",
    version: APP_VERSION,
    pid: process.pid,
    port: PORT,
    uptimeMs: Date.now() - STARTED_AT,
    cwd: CWD,
    auth: { required: AUTH_REQUIRED, open: OPEN_ACCESS },
    pi: {
      alive: !!pi.alive,
      starting: !!piStarting,
      pid: pi.pid || null,
      restarts: piRestarts,
      lastExit: lastPiExit,
      lastError: lastPiError,
      rpcLastMs,
      recovering: !!recovering,
      recoverReason,
      sessionFile: activeSessionPath || lastState?.sessionFile || null,
      pendingCommands: pi.pendingCommands ? pi.pendingCommands().map((c) => ({ type: c.type, timeoutMs: c.timeoutMs })) : [],
    },
    ws: { clients: [...wss.clients].filter((c) => c.readyState === 1).length },
    stall: {
      enabled: cfg.enabled,
      periodMs: cfg.periodMs,
      graceMs: cfg.graceMs,
      lastActivityAt: piLastActivityAt,
      lastActivitySource,
      reloads: stallReloadTimes.length,
      limitReached: stallLimitNotified,
      history: stallHistory.slice(-10),
    },
    eventLoopLagMs,
    logs: { dir: LOG_DIR, file: LOG_FILE_NAME },
  });
});

function sessionGroupOptions(states) {
  return {
    currentCwd: CWD,
    workspaceRoots: workspace.recentRoots(),
    states: states || wb.sessionStates(),
  };
}

// ---------- 历史消息缓存 ----------
// 切换大会话时 pi 要重新解析 jsonl（7MB 约 1-3 秒，23MB 能到 7 秒）。
// 这里按「路径 + mtime + size」缓存一份，来回切时省掉 get_messages 那趟。
const HIST_CACHE = new Map();
let activeSessionPath = ""; // pi 当前打开的会话文件，用于 /api/messages 命中缓存
const HIST_MAX_BYTES = 26 * 1024 * 1024; // 单条 JSON 上限（23MB 的会话也能缓存）
const HIST_TOTAL_BYTES = 40 * 1024 * 1024; // 总占用上限，超了先丢最旧的
const HIST_TTL = 10 * 60 * 1000;

function stampOf(path) {
  try {
    const st = statSync(path);
    return { mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return null;
  }
}

function histGet(path, stamp) {
  const e = HIST_CACHE.get(path);
  if (!e || !stamp) return null;
  if (e.mtimeMs !== stamp.mtimeMs || e.size !== stamp.size) {
    HIST_CACHE.delete(path);
    return null;
  }
  if (Date.now() - e.at > HIST_TTL) {
    HIST_CACHE.delete(path);
    return null;
  }
  e.at = Date.now();
  return e.json;
}

// 缓存的是序列化后的 JSON 字符串：23MB 会话只吃 23MB，不用把对象图也留着
function histSet(path, stamp, json) {
  if (!stamp || !json || json.length > HIST_MAX_BYTES) return;
  HIST_CACHE.delete(path);
  HIST_CACHE.set(path, { ...stamp, json, at: Date.now() });
  let total = 0;
  for (const e of HIST_CACHE.values()) total += e.json.length;
  while (HIST_CACHE.size > 3 || total > HIST_TOTAL_BYTES) {
    const oldest = HIST_CACHE.keys().next().value;
    total -= HIST_CACHE.get(oldest)?.json.length || 0;
    HIST_CACHE.delete(oldest);
    if (!HIST_CACHE.size) break;
  }
}

app.get("/api/sessions", (_req, res) => {
  const all = listSessions();
  const states = wb.sessionStates();
  res.json({
    total: all.length,
    groups: groupSessions(all, sessionGroupOptions(states)),
    currentWorkspace: CWD,
    states,
    current: { sessionId: wb.state.session.id || null, file: wb.state.session.file || null },
  });
});

// 会话元信息：重命名 / 置顶 / 归档（本地操作，不改 pi 会话正文）
app.post("/api/sessions/meta", (req, res) => {
  try {
    const body = req.body || {};
    const id = String(body.id || "").trim();
    if (!id) return res.status(400).json({ error: "缺少会话 id" });
    if (typeof body.title === "string") {
      const title = body.title.trim().slice(0, 80);
      if (title) titles.setTitle(id, title);
      else titles.removeTitle(id);
    }
    const meta = sessionmeta.setMeta(id, {
      ...(typeof body.pinned === "boolean" ? { pinned: body.pinned } : {}),
      ...(typeof body.archived === "boolean" ? { archived: body.archived } : {}),
    });
    const all = listSessions({ force: true });
    wb.noteControl("session_meta", { id, title: typeof body.title === "string" ? body.title : undefined, pinned: meta.pinned, archived: meta.archived }, { ok: true });
    broadcast({ type: "sessions-meta", data: { id, meta } });
    const states = wb.sessionStates();
    res.json({ ok: true, id, meta, total: all.length, groups: groupSessions(all, sessionGroupOptions(states)), currentWorkspace: CWD, states });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// 会话导出：写 Markdown / jsonl 到 ~/.config/pi-desktop/exports/
app.post("/api/sessions/export", (req, res) => {
  try {
    const abs = safeSessionPath(String(req.body?.path || ""));
    if (!abs || !existsSync(abs)) return res.status(400).json({ error: "会话文件不存在或不在 sessions 目录" });
    const format = ["jsonl", "html"].includes(req.body?.format) ? req.body.format : "md";
    const result = exporter.exportSession(abs, { format });
    wb.noteControl("session_export", { path: abs, format }, { ok: true, note: result.path });
    res.json(result);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// 导出为 Markdown 字符串（不落盘，供「复制为 Markdown」用）
app.post("/api/sessions/markdown", (req, res) => {
  try {
    const abs = safeSessionPath(String(req.body?.path || ""));
    if (!abs || !existsSync(abs)) return res.status(400).json({ error: "会话文件不存在或不在 sessions 目录" });
    const { markdown } = exporter.sessionToMarkdown(abs);
    res.json({ ok: true, markdown });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.post("/api/sessions/switch", async (req, res) => {
  const path = String(req.body?.path || "");
  try {
    const stamp = stampOf(path);
    const cachedJson = histGet(path, stamp);
    const data = await pi.switchSession(path);
    if (data && data.cancelled) {
      wb.noteControl("switch_session", { sessionPath: path }, { ok: false, error: "扩展取消了切换" });
      return res.status(409).json({ error: "扩展取消了切换" });
    }
    activeSessionPath = path;
    lastSessionSwitchAt = Date.now();
    markPiActivity("switch_session");
    wb.noteControl("switch_session", { sessionPath: path }, { ok: true });
    refreshThinkingLevels().catch(() => {});
    syncWorkbenchSession();
    refreshWorkbenchStats(250);
    if (cachedJson) {
      res.set("Content-Type", "application/json; charset=utf-8");
      return res.send(`{"ok":true,"cached":true,"messages":${cachedJson}}`);
    }
    const raw = await pi.getMessages().catch(() => null);
    const messages = Array.isArray(raw) ? raw : (raw && raw.messages) || [];
    const json = JSON.stringify(messages);
    histSet(path, stamp, json);
    res.set("Content-Type", "application/json; charset=utf-8");
    res.send(`{"ok":true,"cached":false,"messages":${json}}`);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/sessions/new", async (_req, res) => {
  try {
    const data = await pi.newSession();
    if (data && data.cancelled) {
      wb.noteControl("new_session", {}, { ok: false, error: "扩展取消了新建" });
      return res.status(409).json({ error: "扩展取消了新建" });
    }
    activeSessionPath = "";
    lastSessionSwitchAt = Date.now();
    markPiActivity("new_session");
    wb.noteControl("new_session", {}, { ok: true });
    // 新建会话时 pi 会按全局默认模型重建运行时，这里恢复 pi-desktop 记住的模型与思考等级，
    // 避免"新建会话后模型被切回默认"（模型与界面记忆不一致）
    let restoredNew = { state: lastState, changed: false };
    try {
      const st = await pi.getState().catch(() => lastState);
      restoredNew = await applySavedModelAndThinking(pi, st);
    } catch (e) {
      console.warn(`[pi-desktop] 新会话恢复模型失败: ${e.message}`);
    }
    if (restoredNew.changed) {
      lastState = restoredNew.state;
      try { wb.syncSession(lastState); } catch {}
      try { if (lastState?.model) wb.updateModel(lastState.model); } catch {}
      try {
        if (lastState?.model?.provider) syncBalanceForModel(lastState.model.provider, lastState.model.id || "");
      } catch {}
      broadcast({
        type: "status",
        data: {
          model: lastState?.model,
          thinkingLevel: lastState?.thinkingLevel,
          thinkingLevels: lastThinkingLevels,
        },
      });
    } else {
      syncWorkbenchSession();
    }
    refreshWorkbenchStats(250);
    res.json({ ok: true, model: lastState?.model || null, thinkingLevel: lastState?.thinkingLevel || null, levels: lastThinkingLevels });
  } catch (e) {
    wb.noteControl("new_session", {}, { ok: false, error: e.message });
    res.status(500).json({ error: e.message });
  }
});

// 删除会话文件（只允许删 sessions 目录内的 jsonl）
app.delete("/api/sessions", (req, res) => {
  const abs = safeSessionPath(String(req.query.path || ""));
  if (!abs) return res.status(400).json({ error: "只能删除 sessions 目录下的会话文件" });
  try {
    // 先读文件头拿 sessionId，再删标题记录
    let sid = "";
    try {
      const head = readFileSync(abs, "utf8").split("\n", 1)[0];
      sid = JSON.parse(head)?.id || "";
    } catch {}
    unlinkSync(abs);
    if (sid) titles.removeTitle(sid);
    if (sid) sessionmeta.removeMeta(sid);
    listSessions({ force: true });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 给新会话生成一次标题
app.post("/api/session/title", async (req, res) => {
  try {
    const text = String(req.body?.text || "").trim();
    if (!text) return res.status(400).json({ error: "缺少文本" });
    const st = await pi.getState();
    const sid = st?.sessionId;
    if (!sid) return res.status(409).json({ error: "拿不到 sessionId" });
    if (titles.getTitle(sid)) return res.json({ ok: true, skipped: true });

    const title = await titles.summarizeTitle(text);
    if (!title) return res.status(502).json({ error: "标题为空" });
    titles.setTitle(sid, title);
    broadcast({ type: "title", data: { sessionId: sid, title } });
    res.json({ ok: true, title, sessionId: sid });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 上下文用量（圆环用）
app.get("/api/session/stats", async (_req, res) => {
  try {
    const d = await pi.getStats();
    try { wb.applyStats(d); } catch {}
    const cu = d?.contextUsage || {};
    res.json({
      tokens: cu.tokens || 0,
      contextWindow: cu.contextWindow || 0,
      percent: cu.percent ?? (cu.contextWindow ? Math.round((cu.tokens / cu.contextWindow) * 1000) / 10 : 0),
      totalMessages: d?.totalMessages || 0,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/messages", async (_req, res) => {
  try {
    const stamp = activeSessionPath ? stampOf(activeSessionPath) : null;
    const cached = stamp ? histGet(activeSessionPath, stamp) : null;
    if (cached) {
      res.set("Content-Type", "application/json; charset=utf-8");
      return res.send(cached);
    }
    const raw = await pi.getMessages();
    const messages = Array.isArray(raw) ? raw : (raw && raw.messages) || [];
    const json = JSON.stringify(messages);
    if (activeSessionPath) histSet(activeSessionPath, stamp, json);
    res.set("Content-Type", "application/json; charset=utf-8");
    res.send(json);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

function normalizeIncomingImages(images, res) {
  const list = Array.isArray(images) ? images.filter((i) => i && i.data && i.mimeType) : [];
  if (list.length > 8) {
    res.status(413).json({ error: `图片最多 8 张（本次 ${list.length} 张），请减少后重试` });
    return null;
  }
  let bytes = 0;
  for (const i of list) bytes += Math.ceil(String(i.data || "").length * 0.75);
  if (bytes > 24 * 1024 * 1024) {
    res.status(413).json({ error: `图片总大小超过 24MB（当前约 ${Math.round(bytes / 1024 / 1024)}MB），请压缩后再发送` });
    return null;
  }
  return list.map((i) => ({ type: "image", data: i.data, mimeType: i.mimeType }));
}

app.post("/api/prompt", async (req, res) => {
  const { message, mode, images } = req.body || {};
  if (!message || !String(message).trim()) return res.status(400).json({ error: "消息为空" });
  const imgs = normalizeIncomingImages(images, res);
  if (imgs === null) return;
  try {
    lastPromptAt = Date.now();
    promptPendingSince = Date.now();
    abortingUntil = 0;
    markPiActivity("prompt");
    const data = await pi.prompt(String(message), mode, imgs);
    wb.noteControl("prompt", { message, mode, images: imgs }, { ok: true, note: data && data.disposition });
    res.json({ ok: true, disposition: data && data.disposition });
  } catch (e) {
    wb.noteControl("prompt", { message, mode, images: imgs }, { ok: false, error: e.message });
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/steer", async (req, res) => {
  const { message, images } = req.body || {};
  // 插话也可能带图（截图/参考图），和 prompt 用同一套规范化
  const imgs = normalizeIncomingImages(images, res);
  if (imgs === null) return;
  try {
    const data = await pi.steer(String(message || ""), imgs);
    wb.noteControl("steer", { message, images: imgs }, { ok: true, note: data && data.disposition });
    res.json(data);
  } catch (e) {
    wb.noteControl("steer", { message, images: imgs }, { ok: false, error: e.message });
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/followup", async (req, res) => {
  try {
    const data = await pi.followUp(String(req.body.message || ""));
    wb.noteControl("follow_up", { message: req.body.message }, { ok: true, note: data && data.disposition });
    res.json(data);
  } catch (e) {
    wb.noteControl("follow_up", { message: req.body.message }, { ok: false, error: e.message });
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/abort", async (_req, res) => {
  try {
    promptPendingSince = 0;
    abortingUntil = Date.now() + 15000;
    markPiActivity("abort");
    await pi.abort();
    wb.noteControl("abort", {}, { ok: true });
    res.json({ ok: true });
  } catch (e) {
    wb.noteControl("abort", {}, { ok: false, error: e.message });
    res.status(500).json({ error: e.message });
  }
});

// 手动重启 pi（诊断面板用；与崩溃/卡死恢复共用 recoverPi 入口）
app.post("/api/pi/restart", async (_req, res) => {
  if (recovering) return res.status(409).json({ error: "pi 正在重启中，请稍候" });
  try {
    const r = await recoverPi("manual", {});
    if (!r.ok) return res.status(500).json({ error: r.error || "重启失败" });
    res.json({ ok: true, restarts: r.restarts, snapshot: await snapshot() });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/model", async (req, res) => {
  const { provider, modelId } = req.body || {};
  try {
    const model = await pi.setModel(provider, modelId);
    lastState = { ...(lastState || {}), model };
    // 切模型后：刷新新模型支持的档位，把当前档位收敛到支持范围内
    const levels = await refreshThinkingLevels();
    let thinkingLevel = lastState?.thinkingLevel || null;
    try {
      const st = await pi.getState();
      if (st?.thinkingLevel) { thinkingLevel = st.thinkingLevel; lastState = { ...(lastState || {}), thinkingLevel }; }
    } catch {}
    const target = pickThinkingFallback(thinkingLevel, levels);
    if (target && target !== thinkingLevel) {
      try { await pi.setThinkingLevel(target); thinkingLevel = target; lastState = { ...(lastState || {}), thinkingLevel }; } catch {}
      // 同理不覆写保存档位，保留用户在有思考模型上的选择意图
    }
    wb.updateModel(model);
    wb.noteControl("set_model", { provider, modelId }, { ok: true });
    // N-02: 主状态 + 每 provider 上次使用的模型（切品牌时恢复）
    try {
      const patch = { model: { provider: provider || model?.provider || "", id: modelId || model?.id || "" } };
      if (provider && modelId) patch.model.lastByProvider = { [provider]: modelId };
      config.saveSettings(patch);
    } catch {}
    // 模型切换后同步桌宠余额查询目标（跟随 pi 当前模型）
    syncBalanceForModel(provider || model?.provider, modelId || model?.id);
    broadcast({ type: "status", data: { model, thinkingLevel, thinkingLevels: lastThinkingLevels } });
    res.json({ ok: true, model, thinkingLevel, levels: lastThinkingLevels });
  } catch (e) {
    wb.noteControl("set_model", { provider, modelId }, { ok: false, error: e.message });
    res.status(500).json({ error: e.message });
  }
});

// 导入模型：把 models.json 片段合并进 ~/.pi/agent/models.json（自动备份）
/** 当前 pi 模型变化后同步桌宠余额自动项（同一模型只写一次） */
let lastBalanceSig = "";
function syncBalanceForModel(provider, modelId, force = false) {
  try {
    if (!provider) return null;
    const sig = `${provider}::${modelId || ""}`;
    if (!force && sig === lastBalanceSig) {
      // 不能只信内存签名：balance.json 可能被其它实例/手动修改，文件里 piAuto 不对就重新同步
      try {
        const cfg = pet.getBalanceConfig();
        if (cfg?.piAuto && cfg.piAuto.provider === provider && cfg.piAuto.modelId === (modelId || "")) return null;
      } catch {}
    }
    lastBalanceSig = sig;
    return pet.syncPiBalance(provider || "", modelId || "");
  } catch { return null; }
}

function currentPiModel() {
  return lastState?.model || (config.getSettings().model || {});
}

app.get("/api/models/providers", (_req, res) => {
  try {
    res.json({ ok: true, providers: listProviders(), brands: brandList(), pendingRestart: pendingModelReload });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// v1.4.6: 后端统一模型目录（品牌 → 凭据槽 → 模型，含来源标注）
app.get("/api/models/catalog", async (_req, res) => {
  try {
    await ensureModelsLoaded();
    const catalog = currentModelCatalog();
    res.json({ ok: true, ...catalog, pendingRestart: pendingModelReload });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/** 用 key 调 /models 验证连接；返回 {ok, status, error, models}，不落盘不写日志 */
async function probeProviderConnection(provider, baseUrl, apiKey) {
  const base = String(baseUrl || "").trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(base)) return { ok: false, error: "缺少合法的 Base URL" };
  let url = `${base}/models`;
  const headers = { Accept: "application/json" };
  if (provider === "anthropic" || base.includes("anthropic.com")) {
    headers["x-api-key"] = apiKey;
    headers["anthropic-version"] = "2023-06-01";
  } else if (provider === "google" || provider === "gemini" || base.includes("generativelanguage.googleapis.com")) {
    url += `?key=${encodeURIComponent(apiKey)}`;
  } else {
    headers["Authorization"] = `Bearer ${apiKey}`;
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 8000);
  let r;
  try {
    r = await fetch(url, { method: "GET", headers, signal: ac.signal });
  } catch (e) {
    clearTimeout(timer);
    const msg = e?.name === "AbortError" ? "连接超时（8 秒）" : `网络不可达：${e?.message || e}`;
    return { ok: false, network: true, error: msg };
  }
  clearTimeout(timer);
  if (r.status === 401 || r.status === 403) return { ok: false, status: r.status, error: `API Key 无效或无权限（HTTP ${r.status}）` };
  if (!r.ok) return { ok: false, status: r.status, error: `接口返回 HTTP ${r.status}（可继续保存，可能只是 /models 路径差异）` };
  let data;
  try {
    data = await r.json();
  } catch {
    return { ok: false, status: r.status, parseError: true, error: "接口返回不是 JSON（可继续保存，模型清单保留不变）" };
  }
  const arr = Array.isArray(data?.data) ? data.data : (Array.isArray(data?.models) ? data.models : []);
  const models = [];
  const modelMeta = {};
  const seen = new Set();
  for (const item of arr) {
    const id = String(item?.id ?? item?.name ?? "").trim();
    if (!id || seen.has(id)) continue;
    if (models.length >= 200) break;
    seen.add(id);
    models.push(id);
    const name = String(item?.name ?? item?.display_name ?? item?.displayName ?? "").trim();
    const createdRaw = item?.created ?? item?.created_at ?? item?.createdAt ?? item?.release_date ?? item?.releaseDate ?? item?.released_at ?? item?.released;
    const created = parseModelCreated(createdRaw) || guessCreatedFromId(id);
    modelMeta[id] = { id, name: name || id, created };
  }
  return { ok: true, models, modelMeta };
}

// 测试连接（可选增强）：保存前用 key 调 /models 验证；不落盘任何配置
app.post("/api/models/providers/test", async (req, res) => {
  try {
    const body = req.body || {};
    const provider = String(body.provider || "").trim();
    const apiKey = String(body.apiKey || "").trim();
    if (!provider || !apiKey) return res.status(400).json({ ok: false, error: "请填写供应商与 API Key" });
    const preset = providerPreset(provider);
    const baseUrl = String(body.baseUrl || preset?.baseUrl || "").trim();
    const r = await probeProviderConnection(provider, baseUrl, apiKey);
    res.status(r.error && !r.status ? 400 : 200).json({ ok: !!r.ok, models: r.models || [], error: r.error || "" });
  } catch (e) {
    res.status(200).json({ ok: false, error: e.message });
  }
});

// v1.4.6: 通用凭据槽保存（同一品牌可并存多套 Key；替换只改所选槽位的 provider id）
app.post("/api/models/providers", async (req, res) => {
  try {
    const body = req.body || {};
    const provider = String(body.provider || "").trim();
    const apiKey = String(body.apiKey || "").trim();
    if (!provider || !validProviderId(provider)) {
      return res.status(400).json({ error: "供应商 id 不合法" });
    }
    if (!apiKey) return res.status(400).json({ error: "请填写 API Key" });
    if (apiKey.length > 512 || /\s/.test(apiKey)) return res.status(400).json({ error: "API Key 格式不对（不能包含空白）" });

    const preset = providerPreset(provider);
    if (preset && preset.builtin) {
      // 保存前验证 Key：明确 401/403 直接报错且不落盘；网络不可达等允许先保存并提示
      const chk = await probeProviderConnection(provider, preset.baseUrl, apiKey);
      if (chk.status === 401 || chk.status === 403) {
        return res.status(400).json({ error: chk.error });
      }
      const backup = writeProviderAuth(provider, apiKey);
      // pi 内置目录里没有该槽位的模型目录（needsModels，如百炼）：尚无 models 时补一份，
      // 优先用探测返回的模型 ID，失败再用 defaultModels 兜底。
      let modelsBackup = "";
      if (preset.needsModels) {
        const root = readModelsJson();
        const existing = Array.isArray(root.providers?.[provider]?.models) ? root.providers[provider].models.length : 0;
        if (!existing) {
          const probeIds = chk.ok && Array.isArray(chk.models) ? chk.models.slice(0, 40) : [];
          const ids = [...new Set((probeIds.length ? probeIds : (preset.defaultModels || [])).filter(Boolean))];
          if (ids.length) {
            const mr = mergeModelsProviders({
              [provider]: {
                baseUrl: preset.baseUrl,
                api: preset.api || "openai-completions",
                models: ids.map((id) => conservativeModel(id)),
              },
            });
            modelsBackup = mr.backup || "";
          }
        }
      }
      const rr = await reloadPiForModelChange();
      let available = [];
      if (rr.ok) {
        available = await refreshAvailableModels();
        updateRemoteStateFromProbe(provider, chk, available);
      }
      const modelCount = available.filter((m) => m.provider === provider).length;
      lastBalanceSig = "";
      const cm = currentPiModel();
      if (cm.provider) syncBalanceForModel(cm.provider, cm.id || "");
      return res.json({
        ok: true, provider, restartRequired: !!rr.busy, restarted: !!rr.ok,
        busy: !!rr.busy, pendingRestart: pendingModelReload,
        modelCount, backup, modelsBackup, authFile: authFile(),
        probeWarning: chk.ok ? "" : (chk.error || ""),
      });
    }

    // 自定义 / OpenAI 兼容端点
    const baseUrl = String(body.baseUrl || "").trim();
    if (!/^https?:\/\//i.test(baseUrl)) return res.status(400).json({ error: "自定义端点需要以 http(s):// 开头的 Base URL" });
    let ids = [];
    if (Array.isArray(body.models)) ids = body.models.map((x) => String(x ?? "").trim());
    else if (typeof body.models === "string") ids = body.models.split(/[,，\n]/).map((x) => x.trim());
    ids = [...new Set(ids.filter(Boolean))];
    if (!ids.length) return res.status(400).json({ error: "请填写至少一个模型 ID（逗号分隔）" });
    if (ids.length > 40) return res.status(400).json({ error: "模型 ID 最多 40 个" });
    const pid = body.customProviderId ? provider : (providerPreset(provider) ? `custom-${provider}` : provider);
    const chk = await probeProviderConnection(pid, baseUrl, apiKey);
    if (chk.status === 401 || chk.status === 403) {
      return res.status(400).json({ error: chk.error });
    }
    const fragment = {
      providers: {
        [pid]: {
          baseUrl,
          api: "openai-completions",
          models: ids.map((id) => conservativeModel(id)),
        },
      },
    };
    const mr = mergeModelsProviders(fragment.providers);
    const backup = writeProviderAuth(pid, apiKey);
    const rr = await reloadPiForModelChange();
    let available = [];
    if (rr.ok) {
      available = await refreshAvailableModels();
      updateRemoteStateFromProbe(pid, chk, available);
    }
    const modelCount = available.filter((m) => m.provider === pid).length;
    res.json({
      ok: true, provider: pid, restartRequired: !!rr.busy, restarted: !!rr.ok,
      busy: !!rr.busy, pendingRestart: pendingModelReload,
      modelCount, backup, models: mr.models, modelsFile: modelsFile(),
      probeWarning: chk.ok ? "" : (chk.error || ""),
    });
  } catch (e) {
    res.status(400).json({ error: `保存失败：${e.message}` });
  }
});

app.delete("/api/models/providers/:id", async (req, res) => {
  try {
    const id = String(req.params.id || "").trim();
    if (!validProviderId(id)) return res.status(400).json({ error: "供应商 id 不合法" });
    const cleanModels = req.body?.cleanModels === true || req.query.cleanModels === "1" || req.query.cleanModels === "true";
    const r = removeProviderKey(id);
    if (!r.removed) return res.json({ ok: true, provider: id, removed: false });
    let modelsRemoved = false;
    let modelsBackup = "";
    if (cleanModels && readModelsJson().providers?.[id]) {
      const mr = removeModelsProvider(id);
      modelsRemoved = !!mr.removed;
      modelsBackup = mr.backup || "";
    }
    delete remoteModelState[id];
    const rr = await reloadPiForModelChange();
    if (rr.ok) await refreshAvailableModels();
    lastBalanceSig = "";
    syncBalanceForModel(currentPiModel().provider || "", currentPiModel().id || "");
    res.json({
      ok: true, provider: id, removed: true, backup: r.backup,
      modelsRemoved, modelsBackup, restarted: !!rr.ok,
      busy: !!rr.busy, pendingRestart: pendingModelReload, restartRequired: !!rr.busy,
    });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.post("/api/models/import", async (req, res) => {
  try {
    const raw = req.body?.data ?? req.body;
    const obj = typeof raw === "string" ? JSON.parse(raw) : raw;
    const providers = obj?.providers && typeof obj.providers === "object" ? obj.providers
      : (obj && typeof obj === "object" && !Array.isArray(obj) ? obj : null);
    if (!providers) return res.status(400).json({ error: "JSON 里没有 providers" });
    const r = mergeModelsProviders(providers);
    const rr = await reloadPiForModelChange();
    if (rr.ok) await refreshAvailableModels();
    res.json({
      ok: true, providers: r.providers, models: r.models, backup: r.backup,
      restarted: !!rr.ok, busy: !!rr.busy, pendingRestart: pendingModelReload,
      note: rr.ok ? "已生效" : (rr.busy ? "配置已保存，当前任务结束后自动生效" : "请重启 pi 后生效"),
    });
  } catch (e) {
    res.status(400).json({ error: `导入失败：${e.message}` });
  }
});

// v1.4.6: 手动刷新模型（清缓存重拉 pi + 对已配置槽位探测远端 /models；不自动删模型）
app.post("/api/models/refresh", async (_req, res) => {
  try {
    const { autoAddedProviders, offlineRemovedProviders, reload: rr } = await refreshModelsWithProbe();
    const catalog = currentModelCatalog();
    res.json({
      ok: true,
      busy: !!(rr && rr.busy), pendingRestart: pendingModelReload, restarted: !!(rr && rr.ok),
      autoAddedProviders,
      offlineRemovedProviders: offlineRemovedProviders || [],
      discovered: catalog.discovered,
      offline: catalog.offline,
      errors: catalog.errors,
      catalog,
      checkedAt: Date.now(),
    });
  } catch (e) { res.status(500).json({ error: `刷新模型失败：${e.message}` }); }
});

// v1.4.6: 强制/确认重载 pi（活跃任务时由用户确认后调用）
app.post("/api/models/reload", async (req, res) => {
  try {
    const force = req.body?.force === true || req.query.force === "1" || req.query.force === "true";
    const rr = await reloadPiForModelChange({ force });
    if (rr.ok) await refreshAvailableModels();
    res.json({
      ok: !!rr.ok, busy: !!rr.busy, pendingRestart: pendingModelReload,
      restarted: !!rr.ok, error: rr.error || "", catalog: currentModelCatalog(),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// v1.4.6: 将远端发现的新模型手动加入本地 models.json（内置目录槽位不自动覆盖原有元数据）
app.post("/api/models/catalog/add", async (req, res) => {
  try {
    const body = req.body || {};
    const provider = String(body.provider || "").trim();
    if (!provider || !validProviderId(provider)) return res.status(400).json({ error: "供应商 id 不合法" });
    let ids = [];
    if (Array.isArray(body.modelIds)) ids = body.modelIds;
    else if (Array.isArray(body.models)) ids = body.models.map((m) => (m && typeof m === "object" ? (m.id || m.name) : m));
    else if (body.modelId) ids = [body.modelId];
    if (typeof ids === "string") ids = [ids];
    ids = [...new Set(ids.map((x) => String(x ?? "").trim()).filter(Boolean))];
    if (!ids.length) return res.status(400).json({ error: "缺少要加入的模型 ID" });
    if (ids.length > 40) return res.status(400).json({ error: "一次最多加入 40 个模型" });
    const slots = listProviders();
    const slot = slots.find((s) => s.id === provider) || { id: provider, builtin: false, baseUrl: readModelsJson().providers?.[provider]?.baseUrl || "", api: readModelsJson().providers?.[provider]?.api || "openai-completions" };
    if (!slot.builtin && !readModelsJson().providers?.[provider] && !providerPreset(provider)) {
      return res.status(400).json({ error: "未知槽位，无法写入模型配置" });
    }
    const mr = mergeDiscoveredModelIds(provider, ids, slot);
    if (!mr) return res.status(400).json({ error: "没有可写入的模型" });
    const prev = remoteModelState[provider] || {};
    remoteModelState[provider] = {
      ...prev,
      discovered: (prev.discovered || []).filter((d) => !ids.includes(String(typeof d === "object" ? d.id : d))),
      autoAdded: [...new Set([...(prev.autoAdded || []), ...ids])],
    };
    const rr = await reloadPiForModelChange();
    if (rr.ok) await refreshAvailableModels();
    res.json({
      ok: true, provider, added: ids, models: mr.models, backup: mr.backup,
      restarted: !!rr.ok, busy: !!rr.busy, pendingRestart: pendingModelReload,
      catalog: currentModelCatalog(),
    });
  } catch (e) { res.status(400).json({ error: `加入模型失败：${e.message}` }); }
});

app.post("/api/thinking", async (req, res) => {
  const level = String(req.body.level);
  try {
    const data = await pi.setThinkingLevel(level);
    try { config.saveSettings({ model: { thinking: level } }); } catch {}
    wb.noteControl("set_thinking_level", { level }, { ok: true });
    res.json({ ok: true, data, levels: lastThinkingLevels });
  } catch (e) {
    wb.noteControl("set_thinking_level", { level }, { ok: false, error: e.message });
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/ui-response", (req, res) => {
  const { id, value, cancelled, confirmed } = req.body || {};
  const payload = {};
  if (typeof value !== "undefined") payload.value = value;
  if (typeof confirmed !== "undefined") payload.confirmed = confirmed;
  if (cancelled) payload.cancelled = true;
  const pending = wb.state?.approvals?.pending || [];
  const item = pending.find((a) => String(a.id) === String(id));
  if (item) {
    const ret = applyUiResponse(item.id, payload, req.body?.source === "pet" ? "pet" : "ui");
    return res.json(ret);
  }
  // 状态机里没记录（旧事件/回放丢失）时保持原来的直通行为
  const ok = pi.respondUi(id, payload);
  if (ok) { try { wb.handleUiResponse(id, payload); } catch {} }
  res.json({ ok });
});

// ---------- 工作台状态机 API（基础版） ----------
const resolveRunId = (raw) => {
  const id = String(raw || "");
  return id === "current" ? (wb.state.currentRunId || "") : id;
};
app.get("/api/workbench/state", (_req, res) => res.json(wb.snapshot()));
app.get("/api/workbench/brief", (_req, res) => res.json({ ...wb.brief(), origin: ORIGIN, bootId: process.pid, theme: config.getSettings().theme || "light", uiTheme: uiThemeSnapshot, dnd: pet.isDndActive(), uiActions: recentUiActions(), petChannel: pet.petChannelInfo() }));
app.post("/api/ui/theme", (req, res) => {
  const b = req.body || {};
  const cut = (v) => String(v ?? "").replace(/[^#0-9a-zA-Z(),.%\s-]/g, "").slice(0, 64);
  uiThemeSnapshot = {
    dark: !!b.dark,
    bg: cut(b.bg),
    fg: cut(b.fg),
    border: cut(b.border),
    at: Date.now(),
  };
  res.json({ ok: true });
});
app.get("/api/workbench/approvals", (_req, res) => {
  res.json({ ...wb.approvalsSnapshot(), policies: approvals.listPolicies(), permissionsFile: approvals.permissionsFile() });
});
app.get("/api/workbench/permissions", (_req, res) => {
  res.json({ file: approvals.permissionsFile(), rules: approvals.listPolicies() });
});
app.post("/api/workbench/permissions", (req, res) => {
  try {
    const body = req.body || {};
    if (body.remove) {
      const r = approvals.removePolicy({ key: body.key, cwd: body.cwd, approvalKey: body.approvalKey });
      wb.refreshApprovalPolicies();
      return res.json({ ok: true, ...r, file: approvals.permissionsFile() });
    }
    const rule = approvals.setPolicy({
      cwd: body.cwd || null,
      approvalKey: body.approvalKey || null,
      method: body.method || null,
      title: body.title || null,
      decision: body.decision,
    });
    wb.refreshApprovalPolicies();
    wb.noteControl("approval_policy", { path: rule.key, name: rule.decision }, { ok: true, note: `${rule.decision} (record only)` });
    res.json({ ok: true, rule, rules: approvals.listPolicies(), file: approvals.permissionsFile() });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});
app.get("/api/workbench/runs", (req, res) => {
  res.json(wb.runs({ limit: Number(req.query.limit) || 10, full: req.query.full === "1" }));
});
app.get("/api/workbench/run/:id", (req, res) => {
  const run = wb.run(resolveRunId(req.params.id));
  if (!run) return res.status(404).json({ error: "run 不存在" });
  res.json(run);
});
app.get("/api/workbench/run/:id/changes", (req, res) => {
  const data = wb.runChanges(resolveRunId(req.params.id));
  if (!data) return res.status(404).json({ error: "run 不存在" });
  res.json(data);
});
app.get("/api/workbench/run/:id/diff", (req, res) => {
  const runId = resolveRunId(req.params.id);
  const path = req.query.path ? String(req.query.path) : "";
  if (!path) return res.status(400).json({ error: "缺少 path" });
  const data = wb.runDiff(runId, path);
  if (!data) return res.status(404).json({ error: "run 不存在" });
  if (data.error === "change-not-found") return res.status(404).json({ error: "该 Run 中没有这个文件改动" });
  res.json(data);
});
app.get("/api/workbench/run/:id/diff.patch", (req, res) => {
  const runId = resolveRunId(req.params.id);
  const path = req.query.path ? String(req.query.path) : null;
  const data = wb.runDiffPatch(runId, path);
  if (!data) return res.status(404).json({ error: "run 不存在" });
  if (data.error === "change-not-found") return res.status(404).json({ error: "该 Run 中没有这个文件改动" });
  const safeId = runId.replace(/[^a-zA-Z0-9._-]/g, "_");
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Content-Disposition", `inline; filename="${safeId}.patch"`);
  res.send(data.text || "");
});
app.post("/api/workbench/run/:id/changes/accept", (req, res) => {
  const runId = resolveRunId(req.params.id);
  const path = req.body && req.body.path ? String(req.body.path) : null;
  const result = wb.acceptChanges(runId, path);
  if (result.status === 404) {
    wb.noteControl("change_accept", { path }, { ok: false, error: result.error });
    return res.status(404).json({ error: result.error });
  }
  wb.noteControl("change_accept", { path }, { ok: result.ok, note: `accepted ${result.accepted.length}` });
  res.json({ ok: result.ok, run: result.run, accepted: result.accepted });
});
app.post("/api/workbench/run/:id/changes/rollback", (req, res) => {
  const runId = resolveRunId(req.params.id);
  const path = req.body && req.body.path ? String(req.body.path) : null;
  const force = !!(req.body && req.body.force);
  const result = wb.rollbackChanges(runId, path, { force });
  if (result.status === 404) {
    wb.noteControl("change_rollback", { path }, { ok: false, error: result.error });
    return res.status(404).json({ error: result.error });
  }
  wb.noteControl("change_rollback", { path }, {
    ok: result.ok,
    note: `rolledBack ${result.rolledBack.length}, skipped ${result.skipped.length}${force ? " (force)" : ""}`,
  });
  res.json({
    ok: result.ok,
    run: result.run,
    rolledBack: result.rolledBack,
    skipped: result.skipped,
    stale: !!result.stale,
  });
});
app.get("/api/workbench/events", (req, res) => {
  res.json({ events: wb.recentEvents(Number(req.query.limit) || 100) });
});
app.get("/api/workbench/dir", (_req, res) => {
  res.json({ dir: wb.dir, eventsFile: wb.eventsFile, stateFile: wb.stateFile });
});
// 调试用：注入一条 pi 事件（仅本机 127.0.0.1 服务；F-14 生产配置下不注册）
if (process.env.PI_DESK_DEBUG === "1") {
app.post("/api/workbench/debug/event", (req, res) => {
  try {
    const body = req.body || {};
    if (body.kind === "ui_request") wb.handleUiRequest(body.data || {});
    else if (body.kind === "ui_response") wb.handleUiResponse(body.data?.id, body.data?.payload || {});
    else wb.handlePiEvent(body);
    res.json({ ok: true, seq: wb.state.seq });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post("/api/workbench/debug/reset", (_req, res) => {
  wb.reset();
  res.json({ ok: true });
});
}

// ---------- 工作区（项目切换 / 文件树 / @ 文件索引 / 全文搜索） ----------
function isBusy() {
  const curRun = wb.state.runs.find((r) => r.id === wb.state.currentRunId);
  return !!((pi.alive && lastState?.isStreaming) || (curRun && ["running", "waiting", "retrying"].includes(curRun.status)));
}

app.get("/api/workspace", (_req, res) => {
  const sessions = listSessions();
  const counts = new Map();
  for (const s of sessions) {
    if (!s.cwd) continue;
    const e = counts.get(s.cwd) || { count: 0, updatedAt: 0 };
    e.count++;
    e.updatedAt = Math.max(e.updatedAt, s.updatedAt || 0);
    counts.set(s.cwd, e);
  }
  const roots = [];
  const add = (p, extra = {}) => {
    if (!p) return;
    let abs;
    try { abs = workspace.normalizeRoot(p, { base: CWD }); } catch { return; }
    if (roots.some((r) => r.path === abs)) return;
    const c = counts.get(abs);
    roots.push({
      path: abs,
      name: abs.split("/").filter(Boolean).pop() || abs,
      active: abs === CWD,
      sessions: c?.count || 0,
      updatedAt: c?.updatedAt || 0,
      ...extra,
    });
  };
  add(CWD, { active: true });
  for (const p of workspace.recentRoots()) add(p);
  const byCwd = [...counts.entries()].sort((a, b) => b[1].updatedAt - a[1].updatedAt);
  for (const [p] of byCwd) add(p);
  roots.sort((a, b) => (Number(b.active) - Number(a.active)) || (b.updatedAt - a.updatedAt));
  res.json({
    root: CWD,
    cwd: CWD,
    projects: roots.slice(0, 30),
    branch: workspace.currentBranch(CWD),
    busy: isBusy(),
  });
});

app.get("/api/workspace/browse", (req, res) => {
  try {
    res.json(workspace.browseDirs(String(req.query.path || "")));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post("/api/workspace", async (req, res) => {
  try {
    const raw = String(req.body?.cwd || "").trim();
    if (!raw) return res.status(400).json({ error: "缺少目录路径" });
    const root = workspace.normalizeRoot(raw, { base: CWD });
    if (root === CWD) return res.json({ ok: true, cwd: CWD, same: true, snapshot: await snapshot() });

    // 目录边界：允许 home / /mnt / /tmp / /media，以及从已有会话/最近项目来的路径
    const sessions = listSessions();
    const known = sessions.some((s) => s.cwd === root) || workspace.recentRoots().includes(root);
    const allowed = files.allowedRoots(CWD);
    const inAllowed = allowed.some((a) => root === a || root.startsWith(a.endsWith("/") ? a : a + "/"));
    if (!allowed.includes(root) && !known && !inAllowed) {
      return res.status(400).json({ error: "只能切换到主目录 / 挂载盘 / 已打开过的项目目录" });
    }

    if (isBusy()) return res.status(409).json({ error: "当前有任务在运行，先中止或等它结束再切换工作区" });

    await restartPi(root);
    lastSessionSwitchAt = Date.now();
    workspace.rememberRoot(root);
    wb.noteControl("switch_workspace", { path: root }, { ok: true });
    broadcast({ type: "workspace", data: { cwd: root } });
    res.json({ ok: true, cwd: root, snapshot: await snapshot() });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// 删除工作区：仅从左侧栏/近期记录中移除，并自动清理该工作区（含子目录）内的所有会话；不动磁盘目录和文件
app.post("/api/workspace/delete", (req, res) => {
  try {
    const raw = String(req.body?.cwd || "").trim();
    if (!raw) return res.status(400).json({ error: "缺少工作区路径" });
    let ws = files.normalizeTargetPath(raw);
    if (!ws.startsWith("/")) return res.status(400).json({ error: "工作区路径必须是 Linux 绝对路径" });
    ws = resolve(ws).replace(/\/+$/, "") || "/";
    if (ws === "/") return res.status(400).json({ error: "不能删除根目录" });

    const inside = (base, p) => p === base || p.startsWith(base === "/" ? "/" : base + "/");
    const protectedPaths = new Set([
      "/", "/home", "/home/gas", "/mnt", "/mnt/c", "/mnt/d", "/tmp", "/root", "/var", "/usr", "/etc",
      homedir(), CONFIG_DIR,
    ]);
    if (protectedPaths.has(ws) || ws.split("/").filter(Boolean).length < 3) {
      return res.status(400).json({ error: "该目录受保护，不能作为工作区删除" });
    }
    if (recovering) return res.status(409).json({ error: "pi 正在重启，请稍候再删除工作区" });
    if (isBusy()) return res.status(409).json({ error: "当前有任务在运行，先中止或等它结束再删除工作区" });
    // 当前工作区（或当前工作区的上级目录）不能删除，避免把正在使用的目录移走
    if (inside(ws, CWD)) return res.status(409).json({ error: "当前工作区正在使用，请先切换到其他工作区后再删除" });

    const all = listSessions({ force: true });
    const recent = workspace.recentRoots();
    const knownByRecent = recent.includes(ws);
    const targetSessions = all.filter((s) => s.cwd && inside(ws, resolve(s.cwd)));
    const knownBySession = targetSessions.length > 0;
    if (!knownByRecent && !knownBySession) return res.status(404).json({ error: "未找到这个工作区" });

    // 不允许把包含其他已记录工作区的上级目录一锅端
    const nestedRoots = recent.filter((r) => r !== ws && inside(ws, r));
    if (nestedRoots.length) {
      return res.status(409).json({ error: `该目录内还包含其他工作区（${nestedRoots[0]}），请先单独处理` });
    }
    // 当前打开的会话若属于该工作区，先让用户切走
    if (activeSessionPath) {
      const activeSess = all.find((s) => s.path === activeSessionPath);
      if (activeSess && activeSess.cwd && inside(ws, resolve(activeSess.cwd))) {
        return res.status(409).json({ error: "当前打开的会话属于该工作区，请先切换到其他会话或工作区" });
      }
    }

    // 注意：这里只是「从左侧栏移除工作区 + 清理该工作区内的对话」，
    // 绝不移动/删除工作区目录及其中任何项目文件。
    let dirExists = false;
    try { dirExists = existsSync(ws) && statSync(ws).isDirectory(); } catch {}

    let deletedSessions = 0;
    const failed = [];
    for (const s of targetSessions) {
      try {
        if (s.path && existsSync(s.path)) unlinkSync(s.path);
        if (s.id) {
          titles.removeTitle(s.id);
          sessionmeta.removeMeta(s.id);
        }
        deletedSessions++;
      } catch (e) {
        failed.push({ id: s.id, error: e.message });
      }
    }
    workspace.forgetRoot(ws);
    // 同步清掉落在该工作区内的其他近期记录
    for (const r of recent) if (r !== ws && inside(ws, r)) workspace.forgetRoot(r);
    HIST_CACHE.clear();
    workspace.resetCaches();
    listSessions({ force: true }); // 立刻失效会话索引缓存，避免已删对话继续出现在列表里
    wb.noteControl("workspace_delete", { path: ws, deletedSessions, folderKept: dirExists }, { ok: failed.length === 0, note: `deletedSessions=${deletedSessions}` });
    broadcast({ type: "workspace-removed", data: { cwd: ws, deletedSessions, failed } });
    broadcast({ type: "sessions-meta", data: { id: "", meta: {} } });
    res.json({
      ok: true, cwd: ws, deletedSessions, dirExists,
      failed,
      remainingSessions: all.length - deletedSessions,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/workspace/tree", (req, res) => {
  try {
    const hidden = req.query.hidden === "1" || req.query.hidden === "true";
    res.json(workspace.listTree(CWD, String(req.query.path || ""), { hidden }));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.get("/api/workspace/files", async (req, res) => {
  try {
    const hidden = req.query.hidden === "1" || req.query.hidden === "true";
    res.json(await workspace.searchFiles(CWD, String(req.query.q || ""), Math.min(50, Number(req.query.limit) || 20), { hidden }));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.get("/api/workspace/search", async (req, res) => {
  try {
    const out = await workspace.searchContent(CWD, {
      query: String(req.query.q || ""),
      regex: req.query.regex === "1" || req.query.regex === "true",
      caseSensitive: req.query.case === "1" || req.query.case === "true",
      limit: Math.min(200, Number(req.query.limit) || 80),
      hidden: req.query.hidden === "1" || req.query.hidden === "true",
    });
    wb.noteControl("workspace_search", { query: String(req.query.q || "").slice(0, 80) }, { ok: true, note: `${out.results.length} hits` });
    res.json(out);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// 上下文手动压缩（用户显式触发，会调用模型生成摘要）
const DEFAULT_COMPACT_INSTRUCTIONS = "默认保留重点：保留用户目标与关键决策、重要文件路径与已做改动、未完成事项/待办、关键报错与结论、用户偏好与约定；精简冗长工具输出、重复过程与无关细节，不要遗漏关键事实。";
app.post("/api/compact", async (req, res) => {
  if (!pi.alive) return res.status(503).json({ error: "pi 尚未就绪" });
  if (lastState?.isStreaming) return res.status(409).json({ error: "pi 正在执行本轮任务，先等结束或中止后再压缩" });
  const rawInstructions = String(req.body?.instructions || "").trim().slice(0, 1000);
  const instructions = rawInstructions || DEFAULT_COMPACT_INSTRUCTIONS;
  try {
    const result = await pi.compact(instructions);
    wb.noteControl("compact", { customInstructions: rawInstructions || undefined, defaultFocus: !rawInstructions }, {
      ok: true,
      note: result?.tokensBefore != null && result?.estimatedTokensAfter != null
        ? `${result.tokensBefore} → ${result.estimatedTokensAfter}` : undefined,
    });
    refreshWorkbenchStats(120);
    setTimeout(syncWorkbenchSession, 200);
    res.json({ ok: true, result, defaultFocus: !rawInstructions });
  } catch (e) {
    wb.noteControl("compact", { customInstructions: rawInstructions || undefined }, { ok: false, error: e.message });
    res.status(500).json({ error: e.message });
  }
});

// ---------- 桌宠 ----------
app.get("/api/pet/state", async (_req, res) => {
  // 轻量：轮询用。state.json 是本地读，running 走 15s 缓存
  res.json({ state: pet.petState(), running: await pet.isPetRunning(), config: pet.getPetConfig(), origin: ORIGIN, channel: pet.petChannelInfo() });
});

// 桌宠配置（速度 / 注视半径 / 勿扰）
app.get("/api/pet/config", (_req, res) => res.json({ config: pet.getPetConfig(), origin: ORIGIN, channel: pet.petChannelInfo() }));
app.post("/api/pet/config", (req, res) => {
  try { res.json({ ok: true, config: pet.savePetConfig(req.body || {}) }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

// 位置记忆重置
app.post("/api/pet/reset-pos", (_req, res) => {
  try { res.json(pet.resetPetPos()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// 设置页动作预览
app.post("/api/pet/preview", async (req, res) => {
  const allowed = ["idle", "running", "running-right", "running-left", "review", "waiting", "failed", "waving", "jumping"];
  const state = String(req.body?.state || "");
  if (!allowed.includes(state)) return res.status(400).json({ error: "未知动作状态" });
  try {
    if (!(await pet.isPetRunning())) return res.status(409).json({ error: "桌宠未在运行" });
    const msg = req.body?.msg ? String(req.body.msg).slice(0, 60) : "";
    const r = pet.sendPetEvent({ cmd: "preview", state, msg });
    res.json({ ok: true, state, event: r.event });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// 余额配置（可视化编辑 balance.json；密钥只回掩码）
// 自动跟随 pi 当前模型：GET 时先按当前模型同步一次 balance.json
app.get("/api/pet/balance", (_req, res) => {
  try {
    const m = currentPiModel();
    syncBalanceForModel(m.provider || "", m.id || "");
    res.json(pet.getBalanceConfig());
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post("/api/pet/balance", (req, res) => {
  try {
    if (req.body && Array.isArray(req.body.providers)) {
      const r = pet.saveBalanceConfig(req.body.providers, { followPi: req.body.followPi });
      if (r.followPi) { lastBalanceSig = ""; const m = currentPiModel(); syncBalanceForModel(m.provider || "", m.id || ""); }
      return res.json(pet.getBalanceConfig());
    }
    // 仅切换跟随开关（简化后的设置页只传 followPi）
    pet.setBalanceFollowPi(req.body?.followPi !== false);
    const m = currentPiModel();
    if (req.body?.followPi !== false && m.provider) {
      lastBalanceSig = "";
      syncBalanceForModel(m.provider || "", m.id || "");
    }
    res.json(pet.getBalanceConfig());
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});
app.post("/api/pet/balance/open", async (_req, res) => {
  try { res.json(await pet.openBalanceConfigFile()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.get("/api/pet/skin/:id", (req, res) => {
  try { res.json(pet.skinFrames(String(req.params.id))); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

app.get("/api/pet/skins", (_req, res) => res.json(pet.skins()));

app.get("/api/pet/skin-head/:id", async (req, res) => {
  try {
    const buf = await pet.skinHeadPng(String(req.params.id || ""));
    res.type("image/png");
    res.set("Cache-Control", "public, max-age=3600");
    res.send(buf);
  } catch (e) { res.status(404).json({ error: e.message }); }
});

app.get("/api/asset/pet/:skin/:state/:file", (req, res) => {
  try {
    const p = pet.petFramePath(String(req.params.skin), String(req.params.state), String(req.params.file));
    res.type("image/png");
    res.set("Cache-Control", "public, max-age=86400");
    res.send(readFileSync(p));
  } catch (e) { res.status(404).json({ error: e.message }); }
});

app.get("/api/pet", async (_req, res) => {
  // 这个接口给「打开应用时判断要不要拉起桌宠」用，必须拿真实状态，不能吃缓存
  res.json({ state: pet.petState(), running: await pet.isPetRunning({ force: true }), config: pet.getPetConfig(), origin: ORIGIN, channel: pet.petChannelInfo(), ...pet.skins() });
});

app.post("/api/pet/start", async (_req, res) => {
  try {
    const r = await pet.startPet();
    try { syncPetViewState(true); } catch {}
    res.json(r);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post("/api/pet/stop", async (_req, res) => {
  try { res.json(await pet.stopPet()); } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post("/api/pet/restart", async (_req, res) => {
  try { res.json(await pet.restartPet()); } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post("/api/pet/skin-active", async (req, res) => {
  try { res.json(await pet.setSkin(String(req.body?.skin || ""))); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

app.post("/api/pet/skin", async (req, res) => {
  try { res.json(await pet.setSkin(String(req.body.skin))); } catch (e) { res.status(500).json({ error: e.message }); }
});

// 热更新指令：写入 pet.events.jsonl，桌宠下一轮询即执行
app.post("/api/pet/event", (req, res) => {
  try { res.json(pet.sendPetEvent(req.body || {})); } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---------- 桌宠皮肤管理 ----------
app.post("/api/pet/skins/open", async (_req, res) => {
  try { res.json(await pet.openSkinsDir()); } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/pet/skins/import", async (req, res) => {
  const { name, data } = req.body || {};
  if (!data) return res.status(400).json({ error: "缺少 zip 数据" });
  try { res.json(await pet.importSkin(String(name || ""), String(data))); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

app.post("/api/pet/skins/:id/rename", (req, res) => {
  try { res.json(pet.renameSkin(String(req.params.id || ""), String(req.body?.name ?? ""))); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

app.delete("/api/pet/skins/:id", (req, res) => {
  try { res.json(pet.deleteSkin(String(req.params.id || ""))); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

// ---------- 设置 ----------
app.get("/api/settings", (_req, res) => {
  res.json({ settings: config.getSettings(), paths: config.configPaths() });
});

app.post("/api/settings", (req, res) => {
  try {
    const settings = config.saveSettings(req.body || {});
    configureStallGuard();
    res.json({ settings });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---------- 打开外部链接（默认浏览器） ----------
app.post("/api/open-url", (req, res) => {
  const url = String(req.body?.url || "");
  if (!/^https?:\/\//i.test(url)) return res.status(400).json({ error: "只支持 http/https 链接" });
  try {
    // rundll32 直接把 URL 交给默认浏览器；不走 cmd，带 & 的链接也不会被拆
    openExternalUrl(url);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// 头像 / 背景图不再提供单独上传入口：统一由「个性化主题」成套定义（/api/themes/*）。
// 旧的 ~/.config/pi-desktop/assets 与老 settings 字段保留在磁盘上，但不再被读取。

// ---------- 个性化主题（头像对 + 背景图 + UI 色相） ----------
app.get("/api/themes", (_req, res) => res.json(themes.listThemes()));

app.get("/api/theme-asset/:id/:file", (req, res) => {
  try {
    const p = themes.themeAssetPath(String(req.params.id), String(req.params.file));
    const ext = p.split(".").pop().toLowerCase();
    res.set("Cache-Control", "no-cache");
    res.type(ext === "png" ? "image/png" : ext === "jpg" || ext === "jpeg" ? "image/jpeg"
      : ext === "webp" ? "image/webp" : ext === "gif" ? "image/gif" : "application/octet-stream");
    res.send(readFileSync(p));
  } catch (e) { res.status(404).json({ error: e.message }); }
});

app.post("/api/themes/import", (req, res) => {
  try {
    const theme = themes.importTheme(req.body || {});
    res.json({ ok: true, theme, ...themes.listThemes() });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.post("/api/themes/:id/update", (req, res) => {
  try {
    const theme = themes.updateTheme(String(req.params.id), req.body || {});
    res.json({ ok: true, theme, ...themes.listThemes() });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.post("/api/themes/:id/rename", (req, res) => {
  try {
    themes.renameTheme(String(req.params.id), req.body?.name);
    res.json({ ok: true, ...themes.listThemes() });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.delete("/api/themes/:id", (req, res) => {
  try { res.json({ ok: true, ...themes.deleteTheme(String(req.params.id)), ...themes.listThemes() }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

app.post("/api/themes/active", (req, res) => {
  try { res.json({ ok: true, ...themes.setActive(String(req.body?.id || "")) }); }
  catch (e) { res.status(400).json({ error: e.message }); }
});

// 素材副本在哪：WSL 路径用 \\wsl.localhost\<发行版>\... 让资源管理器能打开
app.post("/api/themes/open", (_req, res) => {
  const dir = themes.themesDir();
  const distro = process.env.WSL_DISTRO_NAME || "Ubuntu";
  const unc = `\\\\wsl.localhost\\${distro}${dir.replace(/\//g, "\\")}`;
  try {
    const child = spawn("explorer.exe", [unc], { detached: true, stdio: "ignore" });
    child.unref();
    res.json({ ok: true, path: dir });
  } catch (e) { res.json({ ok: false, path: dir, error: e.message }); }
});

// ---------- 工作区写操作（新建 / 重命名 / 删除进回收站 / 恢复） ----------
const sendWriteError = (res, e) => {
  const status = e?.status || 400;
  const payload = { error: e?.message || String(e) };
  if (e?.conflict) payload.conflict = e.conflict;
  res.status(status).json(payload);
};
const guardBusy = (res) => {
  if (!isBusy()) return false;
  res.status(409).json({ error: "当前有任务在运行，暂不能修改文件" });
  return true;
};

app.post("/api/workspace/file/new", (req, res) => {
  if (guardBusy(res)) return;
  try {
    const r = editor.createPath(CWD, String(req.body?.path || ""), { dir: !!req.body?.dir, content: req.body?.content || "" });
    workspace.resetCaches();
    res.json(r);
  } catch (e) { sendWriteError(res, e); }
});

app.post("/api/workspace/file/rename", (req, res) => {
  if (guardBusy(res)) return;
  try {
    const r = editor.renamePath(CWD, String(req.body?.path || ""), String(req.body?.name || ""));
    workspace.resetCaches();
    res.json(r);
  } catch (e) { sendWriteError(res, e); }
});

app.post("/api/workspace/file/delete", (req, res) => {
  if (guardBusy(res)) return;
  try {
    const r = editor.deletePath(CWD, String(req.body?.path || ""));
    workspace.resetCaches();
    res.json(r);
  } catch (e) { sendWriteError(res, e); }
});

app.post("/api/workspace/trash/restore", (req, res) => {
  try {
    const r = editor.restoreTrash(String(req.body?.id || ""));
    workspace.resetCaches();
    res.json(r);
  } catch (e) { sendWriteError(res, e); }
});

// ---------- 文件面板 ----------
app.get("/api/file", (req, res) => {
  try {
    const r = files.readForPanel(CWD, String(req.query.path || ""));
    res.json(r);
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// 保存文件：只允许当前工作区内；带冲突检测与原子写
app.put("/api/file", (req, res) => {
  if (guardBusy(res)) return;
  try {
    const r = editor.saveFile(CWD, String(req.body?.path || ""), {
      content: req.body?.content,
      expectedHash: req.body?.expectedHash,
      expectedMtimeMs: req.body?.expectedMtimeMs,
      force: !!req.body?.force,
    });
    workspace.resetCaches();
    res.json(r);
  } catch (e) { sendWriteError(res, e); }
});

// 用系统默认应用打开文件（二进制 / 超大文件时用）
app.post("/api/open-file", (req, res) => {
  try {
    const abs = files.resolveSafe(CWD, String(req.body?.path || ""));
    const winPath = files.toWindowsPath(abs);
    const child = spawn("explorer.exe", [winPath], { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
    res.json({ ok: true, path: abs, winPath });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// 路径双向信息：Windows 路径 ↔ WSL 路径（工作区/文件菜单复制路径用）
app.post("/api/path/convert", (req, res) => {
  try {
    const info = files.pathInfo(String(req.body?.path || ""));
    res.json({ ok: true, ...info });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// 在资源管理器中显示（文件则选中，目录则打开）
app.post("/api/open-in-explorer", (req, res) => {
  try {
    const raw = String(req.body?.path || "").trim();
    if (!raw) return res.status(400).json({ error: "缺少路径" });
    const abs = files.normalizeTargetPath(raw);
    const st = statSync(abs);
    const winPath = files.toWindowsPath(abs);
    const args = st.isDirectory() ? [winPath] : ["/select,", winPath];
    const child = spawn("explorer.exe", args, { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
    res.json({ ok: true, path: abs, winPath });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// 用 Windows Terminal 打开 WSL 目录
app.post("/api/workspace/open-terminal", (req, res) => {
  try {
    const raw = String(req.body?.path || "").trim() || CWD;
    const root = workspace.normalizeRoot(raw, { base: CWD });
    const distro = process.env.WSL_DISTRO_NAME || "Ubuntu";
    try {
      const child = spawn("wt.exe", ["wsl.exe", "-d", distro, "--cd", root], { detached: true, stdio: "ignore" });
      child.on("error", () => {
        try {
          const fb = spawn("cmd.exe", ["/c", "start", "", "wt.exe", "wsl.exe", "-d", distro, "--cd", root], { detached: true, stdio: "ignore" });
          fb.on("error", () => {});
          fb.unref();
        } catch {}
      });
      child.unref();
    } catch {
      const fb = spawn("cmd.exe", ["/c", "start", "", "wt.exe", "wsl.exe", "-d", distro, "--cd", root], { detached: true, stdio: "ignore" });
      fb.on("error", () => {});
      fb.unref();
    }
    res.json({ ok: true, path: root });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// 右键/拖拽：把外部文件复制进当前工作区（不覆盖，重名自动加 -2）
app.post("/api/workspace/copy-in", (req, res) => {
  try {
    const rawPaths = Array.isArray(req.body?.paths) ? req.body.paths.map(String).filter(Boolean) : [];
    if (!rawPaths.length) return res.status(400).json({ error: "缺少文件路径" });
    const destRel = String(req.body?.dest || "");
    const destDir = workspace.resolveInside(CWD, destRel);
    let dst;
    try { dst = statSync(destDir); } catch { return res.status(400).json({ error: "目标目录不存在" }); }
    if (!dst.isDirectory()) return res.status(400).json({ error: "目标不是目录" });
    const copied = [];
    const skipped = [];
    for (const raw of rawPaths.slice(0, 20)) {
      try {
        const abs = files.normalizeTargetPath(raw);
        const st = statSync(abs);
        if (!st.isFile()) { skipped.push({ path: abs, error: "不是文件" }); continue; }
        const baseName = abs.split("/").filter(Boolean).pop() || "file";
        const dot = baseName.lastIndexOf(".");
        const stem = dot > 0 ? baseName.slice(0, dot) : baseName;
        const ext = dot > 0 ? baseName.slice(dot) : "";
        let name = baseName;
        let target = join(destDir, name);
        let i = 2;
        while (existsSync(target)) { name = `${stem}-${i++}${ext}`; target = join(destDir, name); }
        copyFileSync(abs, target);
        copied.push({ path: target, rel: relative(CWD, target).replace(/\\/g, "/"), name });
      } catch (e) {
        skipped.push({ path: raw, error: e.message });
      }
    }
    workspace.resetCaches();
    res.json({ ok: true, copied, skipped });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// 拖拽 / 原生选择得到的真实路径 → 附件（图片缩略图；文本读内容；大文件只给路径）
const ATTACH_TEXT_MAX = 300 * 1024;
const ATTACH_IMAGE_MAX = 12 * 1024 * 1024;
app.post("/api/file/attach-path", (req, res) => {
  try {
    const raw = String(req.body?.path || "").trim();
    if (!raw) return res.status(400).json({ error: "缺少路径" });
    const abs = files.normalizeTargetPath(raw);
    let st;
    try { st = statSync(abs); } catch { return res.status(400).json({ error: `路径不存在：${abs}` }); }
    const name = abs.split("/").filter(Boolean).pop() || abs;
    const winPath = files.toWindowsPath(abs);
    if (st.isDirectory()) {
      return res.json({ ok: false, dir: true, name, wsl: abs, winPath, size: 0 });
    }
    if (!st.isFile()) return res.status(400).json({ error: "不是文件或目录" });
    if (files.isImage(abs) && st.size <= ATTACH_IMAGE_MAX) {
      const mime = files.mimeOf(abs);
      const b64 = readFileSync(abs).toString("base64");
      return res.json({
        ok: true,
        att: { name, size: st.size, kind: "image", mime, dataUrl: `data:${mime};base64,${b64}`, path: abs, winPath },
      });
    }
    if (st.size <= ATTACH_TEXT_MAX) {
      const buf = readFileSync(abs);
      const binary = buf.subarray(0, 8192).includes(0);
      if (!binary) {
        return res.json({
          ok: true,
          att: { name, size: st.size, kind: "text", text: buf.toString("utf8"), path: abs, winPath },
        });
      }
    }
    return res.json({
      ok: true,
      att: { name, size: st.size, kind: "binary", path: abs, winPath },
    });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// 桌面端原生文件选择器拿到真实路径后，读成附件内容（仅本地 token 可调）
app.post("/api/file/from-path", (req, res) => {
  try {
    const raw = String(req.body?.path || "").trim();
    if (!raw) return res.status(400).json({ error: "缺少路径" });
    const abs = files.normalizeTargetPath(raw);
    const st = statSync(abs);
    if (!st.isFile()) return res.status(400).json({ error: "不是文件" });
    if (st.size > 16 * 1024 * 1024) return res.status(400).json({ error: "文件超过 16MB" });
    const buf = readFileSync(abs);
    res.json({
      ok: true,
      name: abs.split("/").filter(Boolean).pop() || "file",
      mimeType: files.mimeOf(abs),
      size: st.size,
      base64: buf.toString("base64"),
    });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.get("/api/asset/file", (req, res) => {
  try {
    const abs = files.resolveSafe(CWD, String(req.query.path || ""));
    if (!files.isImage(abs)) return res.status(400).json({ error: "不是图片" });
    res.type(files.mimeOf(abs));
    res.send(readFileSync(abs));
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// ---------- 资源 / 版本 ----------
app.get("/api/commands", async (_req, res) => {
  try {
    const data = await pi.getCommands();
    res.json(data && data.commands ? data : { commands: [] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get("/api/resources", (_req, res) => {
  try { res.json(resources.listResources()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.get("/api/pi/version", async (req, res) => {
  try { res.json(await resources.checkUpdate({ force: req.query.force === "1" })); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// 更新 pi 本体（前端弹窗确认后调用）；成功后自动重启 pi 让新版本生效
app.post("/api/pi/update", async (_req, res) => {
  if (recovering) return res.status(409).json({ error: "pi 正在重启，请稍候再更新" });
  try {
    const before = await resources.currentVersion();
    const r = await resources.updatePiSelf();
    if (!r.ok) {
      return res.status(500).json({ error: r.error || "pi 更新失败", output: r.stdout, stderr: r.stderr });
    }
    let restarted = false;
    try {
      if (!recovering) {
        const rr = await recoverPi("manual", {});
        restarted = !!rr.ok;
      }
    } catch {}
    const after = await resources.currentVersion();
    let latest = "";
    try { latest = await resources.latestVersion(); } catch {}
    try { resources.invalidateVersionCache(); } catch {}
    wb.noteControl("pi_update", { before, after }, { ok: true, note: `pi ${before || "?"} → ${after || "?"}` });
    res.json({ ok: true, before, after, latest, restarted, output: r.stdout.slice(-2000), stderr: r.stderr.slice(-1000) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ---------- 快照 / 静态 ----------
app.get("/api/snapshot", async (_req, res) => {
  try { res.json(await snapshot()); } catch (e) { res.status(500).json({ error: e.message }); }
});

app.use(express.static(WEB_DIR, {
  extensions: ["html"],
  etag: false,
  lastModified: false,
  setHeaders(res) {
    // WebView2 会缓存模块脚本，改了前端不生效；开发期一律不缓存
    res.setHeader("Cache-Control", "no-store, must-revalidate");
  },
}));

/** 只允许操作 sessions 目录下的 .jsonl（默认 ~/.pi/agent/sessions，可用 PI_SESSIONS_DIR 覆盖） */
function safeSessionPath(p) {
  const root = process.env.PI_SESSIONS_DIR || join(homedir(), ".pi", "agent", "sessions");
  if (!p || !p.endsWith(".jsonl")) return "";
  const abs = resolve(p);
  const rel = relative(root, abs);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return "";
  return abs;
}

wss.on("connection", async (ws, req) => {
  if (AUTH_REQUIRED) {
    let token = "";
    try { token = new URL(req.url, ORIGIN).searchParams.get("token") || ""; } catch {}
    if (!AUTH_TOKEN || token !== AUTH_TOKEN) {
      try { ws.close(4401, "unauthorized"); } catch {}
      return;
    }
  }
  ws.isAlive = true;
  ws.on("pong", () => { ws.isAlive = true; });
  try { ws.send(JSON.stringify({ type: "snapshot", data: await snapshot() })); } catch {}
  ws.on("message", async (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    ws.isAlive = true;
    if (msg.type === "ping") ws.send(JSON.stringify({ type: "pong", t: Date.now() }));
    if (msg.type === "refresh-state") {
      try { ws.send(JSON.stringify({ type: "snapshot", data: await snapshot() })); } catch {}
    }
    if (msg.type === "workbench-state") {
      try { ws.send(JSON.stringify({ type: "workbench-state", data: wb.snapshot() })); } catch {}
    }
  });
});

// 服务端 WS 保活：每 30s 原生 ping，二次无 pong 的僵尸连接 terminate
const wsPingTimer = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      try { ws.terminate(); } catch {}
      continue;
    }
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  }
}, 30000);
wsPingTimer.unref?.();

// 打开后端日志目录（资源管理器）
app.post("/api/diagnostics/open-logs", (_req, res) => {
  const distro = process.env.WSL_DISTRO_NAME || "Ubuntu";
  const unc = `\\\\wsl.localhost\\${distro}${LOG_DIR.replace(/\//g, "\\")}`;
  try {
    const child = spawn("explorer.exe", [unc], { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
    res.json({ ok: true, path: LOG_DIR, unc });
  } catch (e) { res.json({ ok: false, path: LOG_DIR, error: e.message }); }
});

// ---------- PID 文件 ----------
function writePidFile() {
  try {
    mkdirSync(dirname(PID_FILE), { recursive: true });
    writeFileSync(PID_FILE, String(process.pid), "utf8");
  } catch {}
}
function clearPidFile() {
  try {
    if (existsSync(PID_FILE) && readFileSync(PID_FILE, "utf8").trim() === String(process.pid)) unlinkSync(PID_FILE);
  } catch {}
}

// ---------- 启动 ----------
server.on("error", (err) => {
  if (err && err.code === "EADDRINUSE") {
    console.error(`[pi-desktop] 端口 ${PORT} 已被占用（EADDRINUSE），后端退出（exit 2）`);
    broadcast({ type: "fatal", data: `端口 ${PORT} 已被占用` });
    process.exitCode = 2;
    setTimeout(() => process.exit(2), 120);
    return;
  }
  console.error(`[pi-desktop] HTTP 服务错误: ${err?.message || err}`);
  broadcast({ type: "fatal", data: String(err?.message || err) });
});

// 先让端口通（health/静态页/接口可用），pi 的冷启动放到后台；
// 否则壳要等 pi 完全就绪才敢开窗口。
server.listen(PORT, "127.0.0.1", () => {
  writePidFile();
  configureStallGuard();
  console.log(`[pi-desktop] http://127.0.0.1:${PORT} v${APP_VERSION} (cwd=${CWD}, petChannel=${PET_CHANNEL.instanceId} stateDir=${PET_CHANNEL.stateDirWin}, auth=${AUTH_REQUIRED ? "token" : "open"}, log=${LOG_FILE})`);
  pi.start().catch((e) => {
    piStarting = false;
    lastPiError = e?.message || String(e);
    console.error(`[pi-desktop] pi 启动失败: ${lastPiError}`);
    broadcast({ type: "status", data: { alive: false, starting: true, restarting: true, reason: "start_failed", error: lastPiError } });
    if (!stoppingAll) scheduleCrashRecovery("start_failed");
  });
});

async function shutdown() {
  stoppingAll = true;
  if (stallTimer) clearInterval(stallTimer);
  if (piRestartTimer) clearTimeout(piRestartTimer);
  console.log("[pi-desktop] 关闭中…");
  try { await pi.stop(2000); } catch {}
  clearPidFile();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
