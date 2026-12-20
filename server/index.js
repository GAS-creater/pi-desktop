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
import { writeFileSync, readFileSync, existsSync, mkdirSync, readdirSync, unlinkSync, statSync, copyFileSync, renameSync } from "node:fs";
import { spawn } from "node:child_process";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = join(__dirname, "..", "web");

const DEFAULT_PORT = 8900;
const argOf = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};
const PORT = parseInt(argOf("port", process.env.PI_DESK_PORT || String(DEFAULT_PORT)), 10);
const ORIGIN = `http://127.0.0.1:${PORT}`;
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

const createPi = (cwd) => new PiSession({ cwd, env: { PI_PET_STATE_FILE: pet.PET_STATE_FILE, PI_PET_DISABLE: "1" } });
let pi = createPi(CWD);

// 最近一次已知状态，给新连接做快照
let lastState = null;
let lastModels = null;
let lastCommands = null;
let piStarting = true;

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

function syncPetApprovals(force = false) {
  if (!PET_DRIVE) return;
  try {
    const items = approvalViewItems();
    const sig = JSON.stringify(items.map((i) => [i.id, i.title, i.tool, i.confirmable]));
    if (!force && sig === petLastApprovalSig) return;
    petLastApprovalSig = sig;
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
      petTransientDone = view.key;
      petLastKey = view.key;
      petLastSentAt = now;
      petSeq++;
      pet.sendPetEvent({ cmd: "state", state: view.state, msg: view.msg, origin: ORIGIN, ts: now, seq: petSeq, authoritative: true });
      const revertKey = view.key;
      const t = setTimeout(() => {
        try {
          if (petTransientDone !== revertKey) return;
          petSeq++;
          pet.sendPetEvent({ cmd: "state", state: "idle", msg: "", origin: ORIGIN, ts: Date.now(), seq: petSeq, authoritative: true });
          petLastKey = "idle";
        } catch {}
      }, view.revertAfter || 2200);
      t.unref?.();
      return;
    }
    const needSend = force || view.key !== petLastKey || (view.heartbeat && now - petLastSentAt > 2400);
    if (!needSend) return;
    petLastKey = view.key;
    petLastSentAt = now;
    petSeq++;
    pet.sendPetEvent({ cmd: "state", state: view.state, msg: view.msg, origin: ORIGIN, ts: now, seq: petSeq, authoritative: true });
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

setInterval(async () => {
  try {
    if (!PET_DRIVE) return;   // PI_DESK_PET_DRIVE=0 时才禁用
    for (const act of pet.drainPetActions()) {
      try { await handlePetAction(act); } catch {}
    }
  } catch {}
}, 300).unref?.();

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

function attachPiListeners(p) {
  p.on("event", (rec) => {
    if (rec.type === "thinking_level_changed") lastState = { ...(lastState || {}), thinkingLevel: rec.level };
    try { wb.handlePiEvent(rec); } catch (e) { console.log("[workbench] pi event error:", e.message); }
    if (["agent_end", "agent_settled", "compaction_end"].includes(rec.type)) refreshWorkbenchStats(250);
    broadcast({ type: "event", data: rec });
  });
  p.on("ui_request", (rec) => {
    try { wb.handleUiRequest(rec); } catch {}
    broadcast({ type: "ui", data: rec });
  });
  p.on("stderr", (text) => broadcast({ type: "stderr", data: text }));
  p.on("ready", async (state) => {
    piStarting = false;
    lastState = state;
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
    piStarting = false;
    try { wb.processExit({ code, signal }); } catch {}
    broadcast({ type: "status", data: { alive: false, starting: false, code } });
  });
  p.on("fatal", (err) => {
    if (p !== pi) return;
    piStarting = false;
    broadcast({ type: "fatal", data: String(err && err.message || err) });
  });
}
attachPiListeners(pi);

/** 切换工作区：用新的 cwd 重启 pi 子进程（旧的 run 会被标记 interrupted） */
async function restartPi(nextCwd) {
  const old = pi;
  try { old.removeAllListeners(); } catch {}
  await old.stop().catch(() => {});
  CWD = nextCwd;
  activeSessionPath = "";
  HIST_CACHE.clear();
  lastState = null;
  lastModels = null;
  lastCommands = null;
  piStarting = true;
  try { wb.processBoot({ cwd: CWD, pid: process.pid }); } catch {}
  pi = createPi(CWD);
  attachPiListeners(pi);
  pi.start().catch((e) => {
    piStarting = false;
    console.error(`[pi-desktop] pi 启动失败: ${e.message}`);
    broadcast({ type: "fatal", data: `pi 启动失败: ${e.message}` });
  });
}

async function snapshot() {
  let state = lastState;
  // pi 还没就绪时不要发 get_state 等命令：它们会一直等到 pi 启动完（最长 30s）
  if (pi.alive) {
    try { state = await pi.getState(); lastState = state; } catch {}
    if (state?.sessionFile) activeSessionPath = state.sessionFile;
    if (!lastModels) { try { lastModels = await pi.getModels(); } catch {} }
    if (!lastCommands) { try { lastCommands = await pi.getCommands(); } catch {} }
  }
  return {
    cwd: CWD,
    alive: pi.alive,
    starting: piStarting,
    state,
    models: lastModels,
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
  };
}

// ---------- HTTP API ----------
app.get("/api/health", (_req, res) => res.json({ ok: true, app: "pi-desktop", pid: process.pid, port: PORT, origin: ORIGIN, cwd: CWD, alive: pi.alive, starting: piStarting, petChannel: pet.petChannelInfo() }));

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
  res.json({
    total: all.length,
    groups: groupSessions(all),
    states: wb.sessionStates(),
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
    res.json({ ok: true, id, meta, total: all.length, groups: groupSessions(all), states: wb.sessionStates() });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// 会话导出：写 Markdown / jsonl 到 ~/.config/pi-desktop/exports/
app.post("/api/sessions/export", (req, res) => {
  try {
    const abs = safeSessionPath(String(req.body?.path || ""));
    if (!abs || !existsSync(abs)) return res.status(400).json({ error: "会话文件不存在或不在 sessions 目录" });
    const format = req.body?.format === "jsonl" ? "jsonl" : "md";
    const result = exporter.exportSession(abs, { format });
    wb.noteControl("session_export", { path: abs, format }, { ok: true, note: result.path });
    res.json(result);
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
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
    wb.noteControl("switch_session", { sessionPath: path }, { ok: true });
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
    wb.noteControl("new_session", {}, { ok: true });
    syncWorkbenchSession();
    refreshWorkbenchStats(250);
    res.json({ ok: true });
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

app.post("/api/prompt", async (req, res) => {
  const { message, mode, images } = req.body || {};
  if (!message || !String(message).trim()) return res.status(400).json({ error: "消息为空" });
  const imgs = Array.isArray(images)
    ? images.filter((i) => i && i.data && i.mimeType).slice(0, 8).map((i) => ({ type: "image", data: i.data, mimeType: i.mimeType }))
    : [];
  try {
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
  const imgs = Array.isArray(images)
    ? images.filter((i) => i && i.data && i.mimeType).slice(0, 8).map((i) => ({ type: "image", data: i.data, mimeType: i.mimeType }))
    : [];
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
    await pi.abort();
    wb.noteControl("abort", {}, { ok: true });
    res.json({ ok: true });
  } catch (e) {
    wb.noteControl("abort", {}, { ok: false, error: e.message });
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/model", async (req, res) => {
  const { provider, modelId } = req.body || {};
  try {
    const model = await pi.setModel(provider, modelId);
    lastState = { ...(lastState || {}), model };
    wb.updateModel(model);
    wb.noteControl("set_model", { provider, modelId }, { ok: true });
    broadcast({ type: "status", data: { model } });
    res.json({ ok: true, model });
  } catch (e) {
    wb.noteControl("set_model", { provider, modelId }, { ok: false, error: e.message });
    res.status(500).json({ error: e.message });
  }
});

// 导入模型：把 models.json 片段合并进 ~/.pi/agent/models.json（自动备份）
const MODELS_FILE = process.env.PI_MODELS_FILE || join(homedir(), ".pi", "agent", "models.json");

app.post("/api/models/import", (req, res) => {
  try {
    const raw = req.body?.data ?? req.body;
    const obj = typeof raw === "string" ? JSON.parse(raw) : raw;
    const providers = obj?.providers && typeof obj.providers === "object" ? obj.providers
      : (obj && typeof obj === "object" && !Array.isArray(obj) ? obj : null);
    if (!providers) return res.status(400).json({ error: "JSON 里没有 providers" });

    let cur = {};
    try { cur = JSON.parse(readFileSync(MODELS_FILE, "utf8")); } catch {}
    if (!cur || typeof cur !== "object" || Array.isArray(cur)) cur = {};
    if (!cur.providers || typeof cur.providers !== "object") cur.providers = {};

    const touched = [];
    let modelCount = 0;
    for (const [pid, pv] of Object.entries(providers)) {
      if (!pid || !pv || typeof pv !== "object" || Array.isArray(pv)) continue;
      const models = Array.isArray(pv.models) ? pv.models.filter((m) => m && typeof m.id === "string" && m.id.trim()) : [];
      if (!models.length && !pv.baseUrl) continue;
      const prev = cur.providers[pid] || {};
      const next = { ...prev, ...pv };
      if (models.length) {
        const byId = new Map((Array.isArray(prev.models) ? prev.models : []).map((m) => [m?.id, m]));
        for (const m of models) {
          byId.set(m.id, { ...(byId.get(m.id) || {}), ...m });
          modelCount++;
        }
        next.models = [...byId.values()];
      }
      cur.providers[pid] = next;
      touched.push(pid);
    }
    if (!touched.length) return res.status(400).json({ error: "没找到可导入的 provider/model（需要 baseUrl 或 models[].id）" });

    mkdirSync(dirname(MODELS_FILE), { recursive: true });
    let backup = "";
    if (existsSync(MODELS_FILE)) {
      backup = `${MODELS_FILE}.bak-${Date.now()}`;
      copyFileSync(MODELS_FILE, backup);
    }
    const tmp = `${MODELS_FILE}.tmp`;
    writeFileSync(tmp, JSON.stringify(cur, null, 2) + "\n", "utf8");
    renameSync(tmp, MODELS_FILE);
    res.json({ ok: true, providers: touched, models: modelCount, backup, note: "重启 pi 后生效" });
  } catch (e) {
    res.status(400).json({ error: `导入失败：${e.message}` });
  }
});

app.post("/api/thinking", async (req, res) => {
  const level = String(req.body.level);
  try {
    const data = await pi.setThinkingLevel(level);
    wb.noteControl("set_thinking_level", { level }, { ok: true });
    res.json({ ok: true, data });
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
// 调试用：注入一条 pi 事件（仅本机 127.0.0.1 服务）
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
    workspace.rememberRoot(root);
    wb.noteControl("switch_workspace", { path: root }, { ok: true });
    broadcast({ type: "workspace", data: { cwd: root } });
    res.json({ ok: true, cwd: root, snapshot: await snapshot() });
  } catch (e) {
    res.status(400).json({ error: e.message });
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
app.post("/api/compact", async (req, res) => {
  if (!pi.alive) return res.status(503).json({ error: "pi 尚未就绪" });
  if (lastState?.isStreaming) return res.status(409).json({ error: "pi 正在执行本轮任务，先等结束或中止后再压缩" });
  const instructions = String(req.body?.instructions || "").trim().slice(0, 1000);
  try {
    const result = await pi.compact(instructions || undefined);
    wb.noteControl("compact", { customInstructions: instructions || undefined }, {
      ok: true,
      note: result?.tokensBefore != null && result?.estimatedTokensAfter != null
        ? `${result.tokensBefore} → ${result.estimatedTokensAfter}` : undefined,
    });
    refreshWorkbenchStats(120);
    setTimeout(syncWorkbenchSession, 200);
    res.json({ ok: true, result });
  } catch (e) {
    wb.noteControl("compact", { customInstructions: instructions || undefined }, { ok: false, error: e.message });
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
app.get("/api/pet/balance", (_req, res) => {
  try { res.json(pet.getBalanceConfig()); } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post("/api/pet/balance", (req, res) => {
  try { res.json(pet.saveBalanceConfig(req.body?.providers)); }
  catch (e) { res.status(400).json({ error: e.message }); }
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
  try { res.json({ settings: config.saveSettings(req.body || {}) }); }
  catch (e) { res.status(500).json({ error: e.message }); }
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
    const distro = process.env.WSL_DISTRO_NAME || "Ubuntu";
    const winPath = `\\\\wsl.localhost\\${distro}${abs.replace(/\//g, "\\")}`;
    const child = spawn("explorer.exe", [winPath], { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
    res.json({ ok: true, path: abs });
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

app.get("/api/pi/version", async (_req, res) => {
  try { res.json(await resources.checkUpdate()); }
  catch (e) { res.status(500).json({ error: e.message }); }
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

/** 只允许操作 ~/.pi/agent/sessions 下的 .jsonl */
function safeSessionPath(p) {
  const root = join(homedir(), ".pi", "agent", "sessions");
  if (!p || !p.endsWith(".jsonl")) return "";
  const abs = resolve(p);
  const rel = relative(root, abs);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return "";
  return abs;
}

wss.on("connection", async (ws) => {
  try { ws.send(JSON.stringify({ type: "snapshot", data: await snapshot() })); } catch {}
  ws.on("message", async (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (msg.type === "ping") ws.send(JSON.stringify({ type: "pong", t: Date.now() }));
    if (msg.type === "refresh-state") {
      try { ws.send(JSON.stringify({ type: "snapshot", data: await snapshot() })); } catch {}
    }
    if (msg.type === "workbench-state") {
      try { ws.send(JSON.stringify({ type: "workbench-state", data: wb.snapshot() })); } catch {}
    }
  });
});

// ---------- 启动 ----------
// 先让端口通（health/静态页/接口可用），pi 的冷启动放到后台；
// 否则壳要等 pi 完全就绪才敢开窗口。
server.listen(PORT, "127.0.0.1", () => {
  console.log(`[pi-desktop] http://127.0.0.1:${PORT}  (cwd=${CWD}, petChannel=${PET_CHANNEL.instanceId} stateDir=${PET_CHANNEL.stateDirWin})`);
  pi.start().catch((e) => {
    piStarting = false;
    console.error(`[pi-desktop] pi 启动失败: ${e.message}`);
    broadcast({ type: "fatal", data: `pi 启动失败: ${e.message}` });
  });
});

async function shutdown() {
  console.log("[pi-desktop] 关闭中…");
  try { await pi.stop(); } catch {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
