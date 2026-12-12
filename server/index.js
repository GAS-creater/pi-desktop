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
import * as config from "./config.js";
import * as files from "./files.js";
import * as resources from "./resources.js";
import * as titles from "./titles.js";
import { homedir } from "node:os";
import { resolve, relative, isAbsolute } from "node:path";
import { writeFileSync, readFileSync, existsSync, mkdirSync, readdirSync, unlinkSync } from "node:fs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = join(__dirname, "..", "web");

const argOf = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};
const PORT = parseInt(argOf("port", process.env.PI_DESK_PORT || "8899"), 10);
const CWD = argOf("cwd", process.env.PI_DESK_CWD || process.cwd());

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

const pi = new PiSession({ cwd: CWD });

// 最近一次已知状态，给新连接做快照
let lastState = null;
let lastModels = null;
let lastCommands = null;

function broadcast(msg) {
  const data = JSON.stringify(msg);
  for (const client of wss.clients) {
    if (client.readyState === 1) client.send(data);
  }
}

pi.on("event", (rec) => {
  if (rec.type === "thinking_level_changed") lastState = { ...(lastState || {}), thinkingLevel: rec.level };
  broadcast({ type: "event", data: rec });
});
pi.on("ui_request", (rec) => broadcast({ type: "ui", data: rec }));
pi.on("stderr", (text) => broadcast({ type: "stderr", data: text }));
pi.on("exit", ({ code }) => broadcast({ type: "status", data: { alive: false, code } }));
pi.on("fatal", (err) => broadcast({ type: "fatal", data: String(err && err.message || err) }));

async function snapshot() {
  let state = lastState;
  try { state = await pi.getState(); lastState = state; } catch {}
  if (!lastModels) { try { lastModels = await pi.getModels(); } catch {} }
  if (!lastCommands) { try { lastCommands = await pi.getCommands(); } catch {} }
  return {
    cwd: CWD,
    alive: pi.alive,
    state,
    models: lastModels,
    commands: lastCommands,
    pet: {
      state: pet.petState(),
      running: await pet.isPetRunning(),
      ...pet.skins(),
    },
  };
}

// ---------- HTTP API ----------
app.get("/api/health", (_req, res) => res.json({ ok: true, cwd: CWD, alive: pi.alive }));

app.get("/api/sessions", (_req, res) => {
  const all = listSessions();
  res.json({ total: all.length, groups: groupSessions(all) });
});

app.post("/api/sessions/switch", async (req, res) => {
  try {
    const data = await pi.switchSession(req.body.path);
    if (data && data.cancelled) return res.status(409).json({ error: "扩展取消了切换" });
    const raw = await pi.getMessages().catch(() => null);
    const messages = Array.isArray(raw) ? raw : (raw && raw.messages) || [];
    res.json({ ok: true, messages });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/sessions/new", async (_req, res) => {
  try {
    const data = await pi.newSession();
    if (data && data.cancelled) return res.status(409).json({ error: "扩展取消了新建" });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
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
    const raw = await pi.getMessages();
    res.json(Array.isArray(raw) ? raw : (raw && raw.messages) || []);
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
    res.json({ ok: true, disposition: data && data.disposition });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/steer", async (req, res) => {
  try { res.json(await pi.steer(String(req.body.message || ""))); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/followup", async (req, res) => {
  try { res.json(await pi.followUp(String(req.body.message || ""))); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/abort", async (_req, res) => {
  try { await pi.abort(); res.json({ ok: true }); } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/model", async (req, res) => {
  const { provider, modelId } = req.body || {};
  try {
    const model = await pi.setModel(provider, modelId);
    lastState = { ...(lastState || {}), model };
    broadcast({ type: "status", data: { model } });
    res.json({ ok: true, model });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/thinking", async (req, res) => {
  try {
    const data = await pi.setThinkingLevel(String(req.body.level));
    res.json({ ok: true, data });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/ui-response", (req, res) => {
  const { id, value, cancelled, confirmed } = req.body || {};
  const payload = {};
  if (typeof value !== "undefined") payload.value = value;
  if (typeof confirmed !== "undefined") payload.confirmed = confirmed;
  if (cancelled) payload.cancelled = true;
  const ok = pi.respondUi(id, payload);
  res.json({ ok });
});

// ---------- 桌宠 ----------
app.get("/api/pet/state", async (_req, res) => {
  // 轻量：轮询用。state.json 是本地读，running 走 15s 缓存
  res.json({ state: pet.petState(), running: await pet.isPetRunning() });
});

app.get("/api/pet/skin/:id", (req, res) => {
  try { res.json(pet.skinFrames(String(req.params.id))); }
  catch (e) { res.status(400).json({ error: e.message }); }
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
  res.json({ state: pet.petState(), running: await pet.isPetRunning({ force: true }), ...pet.skins() });
});

app.post("/api/pet/start", async (_req, res) => {
  try { res.json(await pet.startPet()); } catch (e) { res.status(500).json({ error: e.message }); }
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

// ---------- 设置 ----------
app.get("/api/settings", (_req, res) => {
  res.json({ settings: config.getSettings(), paths: config.configPaths() });
});

app.post("/api/settings", (req, res) => {
  try { res.json({ settings: config.saveSettings(req.body || {}) }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ---------- 背景图 ----------
const BG_DIR = config.configPaths().dir;

app.post("/api/asset/bg", (req, res) => {
  const { data, mimeType } = req.body || {};
  if (!data) return res.status(400).json({ error: "缺少图片数据" });
  const ext = mimeType === "image/jpeg" ? "jpg" : mimeType === "image/webp" ? "webp" : mimeType === "image/gif" ? "gif" : "png";
  const buf = Buffer.from(String(data).replace(/^data:[^;]+;base64,/, ""), "base64");
  if (buf.length > 12 * 1024 * 1024) return res.status(413).json({ error: "图片超过 12MB" });
  try {
    mkdirSync(BG_DIR, { recursive: true });
    const name = `bg-${Date.now()}.${ext}`;
    writeFileSync(join(BG_DIR, name), buf);
    // 清理旧背景
    try {
      for (const f of readdirSync(BG_DIR)) {
        if (f.startsWith("bg-") && f !== name) unlinkSync(join(BG_DIR, f));
      }
    } catch {}
    res.json({ ok: true, url: `/api/asset/bg/${name}` });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get("/api/asset/bg/:name", (req, res) => {
  const name = String(req.params.name || "").replace(/[^\w.-]/g, "");
  const p = join(BG_DIR, name);
  if (!existsSync(p)) return res.status(404).end();
  res.type(name.endsWith(".png") ? "image/png" : name.endsWith(".jpg") ? "image/jpeg" : "application/octet-stream");
  res.send(readFileSync(p));
});

// ---------- 文件面板 ----------
app.get("/api/file", (req, res) => {
  try {
    const r = files.readForPanel(CWD, String(req.query.path || ""));
    res.json(r);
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
  });
});

// ---------- 启动 ----------
(async () => {
  try {
    const state = await pi.start();
    lastState = state;
    console.log(`[pi-desktop] pi 已就绪  model=${state.model?.id}  cwd=${CWD}`);
  } catch (e) {
    console.error(`[pi-desktop] pi 启动失败: ${e.message}`);
  }
  server.listen(PORT, "127.0.0.1", () => {
    console.log(`[pi-desktop] http://127.0.0.1:${PORT}  (cwd=${CWD})`);
  });
})();

async function shutdown() {
  console.log("[pi-desktop] 关闭中…");
  try { await pi.stop(); } catch {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
