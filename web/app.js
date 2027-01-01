/* pi-desktop 前端 v0.3 —— 无构建、无框架 */
import { md, esc, safeUrl } from "./markdown.js";

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const ico = (name, cls = "") => `<span class="ico${cls ? " " + cls : ""} ico-${name}" aria-hidden="true"></span>`;
const truncateText = (s, n = 80) => {
  const str = String(s ?? "").replace(/\s+/g, " ").trim();
  return str.length > n ? str.slice(0, n - 1) + "…" : str;
};
const cssEscape = (v) => (window.CSS && CSS.escape ? CSS.escape(String(v)) : String(v).replace(/["\\]/g, "\\$&"));

// ---------------- 桌面端 token 注入 / 请求头 ----------------
const AUTH_STORAGE_KEY = "pi.desktop.token";
function readInjectedToken() {
  try {
    const hash = location.hash || "";
    const m = hash.match(/[#&?]t=([^&]+)/);
    if (m) {
      const t = decodeURIComponent(m[1]);
      try { sessionStorage.setItem(AUTH_STORAGE_KEY, t); } catch {}
      try { history.replaceState(null, "", location.pathname + location.search); } catch { location.hash = ""; }
      return t;
    }
    const qs = new URLSearchParams(location.search);
    if (qs.get("token")) {
      const t = qs.get("token");
      try { sessionStorage.setItem(AUTH_STORAGE_KEY, t); } catch {}
      qs.delete("token");
      const q = qs.toString();
      try { history.replaceState(null, "", location.pathname + (q ? "?" + q : "") + location.hash); } catch {}
      return t;
    }
    return sessionStorage.getItem(AUTH_STORAGE_KEY) || "";
  } catch { return ""; }
}
const AUTH_TOKEN = readInjectedToken();
function authHeaders(extra = {}) {
  return AUTH_TOKEN ? { "X-Pi-Desk-Token": AUTH_TOKEN, ...extra } : { ...extra };
}
/** <img src> / CSS url() 不会带自定义请求头，受 token 保护的同源 /api 资源统一补 ?token= */
function assetUrl(url) {
  const s = String(url || "");
  if (!AUTH_TOKEN || !s.startsWith("/api/")) return s;
  if (/[?&]token=/.test(s)) return s;
  return s + (s.includes("?") ? "&" : "?") + "token=" + encodeURIComponent(AUTH_TOKEN);
}
function lsGet(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw == null ? fallback : JSON.parse(raw);
  } catch { return fallback; }
}
function lsSet(key, val) {
  try { localStorage.setItem(key, JSON.stringify(val)); } catch {}
}

// ---------------- 全局状态 ----------------
const S = {
  ws: null,
  alive: false,
  streaming: false,
  currentTurn: null,
  models: [],
  model: null,
  thinking: null,
  thinkingLevels: null, // 当前模型支持的档位；null = 未知（退回默认列表）
  discoveredPage: 0,
  providers: [],
  brands: [],
  msgsEl: $("messages"),
  sessions: [],
  activePath: null,
  petRunning: false,
  petConfig: null,
  petSkinFrames: null,
  balance: null,
  petGazeTimer: 0,
  skinSelected: null,
  skinState: null,
  retry: 0,
  settings: null,
  themes: { active: "", list: [] },
  attachments: [],
  cfgPaths: {},
  bgUrl: "",
  fpPath: null,
  managing: false,
  needTitle: false,
  ctxBusy: false,
  historyLoaded: false,
  historyPath: null,
  switching: false,
  switchPromise: null,
  historyPromise: null,
  historyCache: new Map(),
  steers: [],      // 已排队、还没交给 pi 的插话 { id, el }
  steerLoad: null, // 底部「pi 正在处理插话」加载气泡
  steerSeq: 0,

  // ---- 工作台摘要 / 本轮改动 / 审批中心（Phase 1 收尾 + Phase 2）----
  wb: null,
  wbInited: false,
  wbLastPending: new Set(),
  wbLastRun: null,
  wbRunSig: "",
  notifiedKeys: new Set(),
  notifPermission: typeof Notification !== "undefined" ? Notification.permission : "unsupported",
  fpTab: "file",
  fpFile: {
    title: "文件", fullPath: "", meta: "", data: null, editing: false, dirty: false,
    savedText: "", mdMode: "preview", jsonPretty: true, csvTable: true, lineNo: 0, scrollTop: 0,
  },
  fpWrapPrefs: (() => { try { return JSON.parse(localStorage.getItem("pi.fp.wrapByExt") || "{}") || {}; } catch { return {}; } })(),
  fpConflict: null,
  fpEditor: null,
  fpMenuTarget: null,
  wsHidden: (() => { try { return localStorage.getItem("pi.fp.hidden") === "1"; } catch { return false; } })(),
  wsBusy: false,
  wsBranch: "",
  wsInline: null,
  wsHistory: [],
  wsHistoryIdx: -1,
  dirPicker: { path: "", parent: null, dirs: [], shortcuts: [], back: [], forward: [] },
  wbChangeSeen: null,
  qo: { open: false, items: [], idx: 0, seq: 0, timer: 0 },
  fpChanges: { runId: null, data: null, loading: false, busy: false, error: null },
  openDiffs: new Set(),   // `${runId}::${path}`
  chgFocusPath: null,
  chgLoadSeq: 0,
  uiRequests: new Map(),  // approval id -> { req, card, busy }
  apvOpen: false,
  apvData: null,
  apvFocusId: null,
  apvLoading: false,

  // ---- Phase 3：会话状态 / 工作区 / 运行时间线 / @ 引用 / 上下文 ----
  sessionStates: {},      // sessionId -> { status, pendingApprovals, ... }
  wbSessionPrev: {},      // 上一次会话状态（后台任务完成通知用）
  showArchived: false,
  sessMenuTarget: null,
  wsProjects: [],
  currentSessionId: null,
  wsTree: new Map(),      // rel -> { entries, loading, error }
  wsTreeOpen: new Set(),
  wsSearchResults: null,
  wsSearchBusy: false,
  wsSearchSeq: 0,
  mention: { open: false, items: [], idx: 0, query: "", start: -1, end: -1, seq: 0, timer: 0, loading: false },
  runDetail: { runId: null, run: null, loading: false, error: null, seq: 0 },
  runOpen: false,
  ctxOpen: false,
  ctxStats: null,
  compactBusy: false,
  compactArmed: false,
  compactArmedTimer: 0,

  // ---- UI 优化：草稿 / 滚动位置 / 弹窗焦点 ----
  drafts: new Map(),
  fpScroll: {},
  modalReturnFocus: null,
  runTimer: 0,
  msgScroll: new Map(),
  refreshState: null,
  attentionTitle: "",
  find: { open: false, query: "", hits: [], idx: -1 },
  imageViewer: null,

  // ---- v1.3：双端连接状态 / 诊断 / 侧栏组织 / 桌面桥接 ----
  gateShown: false,
  svcState: "connecting",
  svcReason: "",
  piState: "starting",
  piReason: null,
  piMessage: "",
  netBarSource: "",
  lastMsgAt: 0,
  lastPingAt: 0,
  pingTimer: 0,
  wsReconnectTimer: 0,
  connDetail: null,
  diagData: null,
  shellDiag: null,
  oldBackend: false,
  currentWorkspace: "",
  onlyCurrent: lsGet("pi.sess.onlyCurrent", false),
  collapsedGroups: new Set(lsGet("pi.sess.collapsed", [])),
  groupLimits: new Map(),
  drillDownGroups: new Set(),
  scrollActiveOnRender: false,
  shell: { desktop: false, caps: [], info: null, api: null, dropReady: false },
  stallReloading: false,
  continuingTask: false,
};

const NEAR_BOTTOM = 160;      // 离底多近算「在底部」（自动跟随）
const FAR_FROM_BOTTOM = 240;  // 超过这个距离才出「回到最新」按钮

// ---------------- 基础请求 ----------------
async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: authHeaders({ "Content-Type": "application/json", ...(opts.headers || {}) }),
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401) showDesktopGate();
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function showDesktopGate() {
  if (S.gateShown) return;
  S.gateShown = true;
  try {
    const g = $("desktopGate");
    if (g) g.hidden = false;
    const app = $("app");
    if (app) app.style.display = "none";
    const nb = $("netBar");
    if (nb) nb.hidden = true;
  } catch {}
}

function toast(text, isErr = false, opts = {}) {
  const t = $("toast");
  if (!t) return;
  t.innerHTML = "";
  t.className = "toast show" + (isErr ? " err" : "") + (opts.action ? " has-action" : "");
  const raw = String(text ?? "").replace(/\s+/g, " ").trim();
  const chars = Array.from(raw);
  const shown = chars.length > 20 ? chars.slice(0, 19).join("") + "…" : raw;
  const span = document.createElement("span");
  span.textContent = shown;
  t.title = raw; // 悬停可看完整内容
  t.appendChild(span);
  if (opts.action) {
    const b = document.createElement("button");
    b.className = "toast-act";
    b.type = "button";
    b.textContent = opts.action.label || "撤销";
    b.onclick = () => {
      t.className = "toast";
      t.innerHTML = "";
      clearTimeout(t._h);
      try { opts.action.fn?.(); } catch (e) { toast(e.message || String(e), true); }
    };
    t.appendChild(b);
  }
  clearTimeout(t._h);
  t._h = setTimeout(() => {
    t.className = "toast";
    t.innerHTML = "";
  }, opts.ms || (opts.action ? 6000 : 3000));
}

// 是否有任务在运行（前端侧判断，和服务端 isBusy 对齐）
function isBusy() {
  const st = S.wb?.currentRun?.status;
  return !!S.streaming || ["running", "waiting", "retrying"].includes(st || "");
}

function refreshBusyUi() {
  try { if (S.fpTab === "file" && S.fpFile.data) renderFileToolbar(); } catch {}
  try { updateWsToolbarBusy(); } catch {}
  try { updateWsHistoryButtons(); } catch {}
}

const normPath = (p) => String(p || "").replace(/\\/g, "/").replace(/\/+$/, "");

function copyText(text, okMsg = "已复制") {
  return writeClipboardText(String(text ?? ""))
    .then(() => { toast(okMsg); return true; })
    .catch(() => { toast("复制失败", true); return false; });
}

// ---------------- v1.4 应用内确认 / 提示弹窗 ----------------
let appDialogResolve = null;
function closeAppDialog(result) {
  const ov = $("appDialogOverlay");
  if (!ov) return;
  if (!ov.hidden) closeModalFocus(ov);
  const r = appDialogResolve;
  appDialogResolve = null;
  if (r) r(!!result);
}
function appConfirm({
  title = "请确认",
  message = "",
  detail = "",
  path = "",
  confirmText = "确定",
  cancelText = "取消",
  danger = false,
} = {}) {
  return new Promise((resolve) => {
    if (appDialogResolve) { const prev = appDialogResolve; appDialogResolve = null; prev(false); }
    appDialogResolve = resolve;
    $("appDialogTitle").textContent = title;
    $("appDialogMsg").textContent = message || "";
    const d = $("appDialogDetail");
    if (detail) { d.textContent = detail; d.hidden = false; } else { d.textContent = ""; d.hidden = true; }
    const pth = $("appDialogPath");
    if (path) { pth.textContent = path; pth.hidden = false; } else { pth.textContent = ""; pth.hidden = true; }
    const ok = $("appDialogOk");
    ok.textContent = confirmText;
    ok.className = "btn" + (danger ? " danger" : "");
    const cancel = $("appDialogCancel");
    cancel.textContent = cancelText;
    cancel.hidden = false;
    $("appDialogClose").hidden = false;
    openModalFocus($("appDialogOverlay"), danger ? cancel : ok);
  });
}
function appAlert({ title = "提示", message = "", detail = "", path = "", confirmText = "知道了" } = {}) {
  return new Promise((resolve) => {
    if (appDialogResolve) { const prev = appDialogResolve; appDialogResolve = null; prev(false); }
    appDialogResolve = resolve;
    $("appDialogTitle").textContent = title;
    $("appDialogMsg").textContent = message || "";
    const d = $("appDialogDetail");
    if (detail) { d.textContent = detail; d.hidden = false; } else { d.textContent = ""; d.hidden = true; }
    const pth = $("appDialogPath");
    if (path) { pth.textContent = path; pth.hidden = false; } else { pth.textContent = ""; pth.hidden = true; }
    const ok = $("appDialogOk");
    ok.textContent = confirmText;
    ok.className = "btn";
    const cancel = $("appDialogCancel");
    cancel.hidden = true;
    $("appDialogClose").hidden = true;
    openModalFocus($("appDialogOverlay"), ok);
  });
}

// ---------------- v1.4 原图查看器：大小随图片、样式随主题 ----------------
function closeImageLightbox() {
  const ov = $("imageViewerOverlay");
  if (!ov || ov.hidden) return;
  closeModalFocus(ov);
  S.imageViewer = null;
  const img = $("imageViewerImg");
  if (img) { img.onload = null; img.onerror = null; img.removeAttribute("src"); }
  const card = ov.querySelector(".image-viewer");
  if (card) card.style.width = "";
  const stage = $("imageViewerStage");
  if (stage) { stage.style.width = ""; stage.style.height = ""; stage.scrollTop = 0; stage.scrollLeft = 0; }
}
function layoutImageLightbox(actual = false) {
  const info = S.imageViewer;
  const img = $("imageViewerImg");
  const stage = $("imageViewerStage");
  const card = $("imageViewerOverlay")?.querySelector(".image-viewer");
  const ov = $("imageViewerOverlay");
  if (!info || !img || !stage || !card || !ov || ov.hidden) return;
  const nw = img.naturalWidth || info.naturalW || 0;
  const nh = img.naturalHeight || info.naturalH || 0;
  if (!nw || !nh) return;
  info.naturalW = nw; info.naturalH = nh;
  const maxW = Math.max(200, window.innerWidth - 40);
  const maxH = Math.max(160, window.innerHeight - 40);
  const maxStageW = Math.max(200, maxW);
  const maxStageH = Math.max(140, window.innerHeight - 140);
  let w = nw, h = nh;
  if (!actual) {
    const scale = Math.min(1, maxStageW / nw, maxStageH / nh);
    w = Math.max(1, Math.round(nw * scale));
    h = Math.max(1, Math.round(nh * scale));
  }
  const cardW = Math.min(maxW, Math.max(220, Math.min(w, maxStageW)));
  card.style.width = cardW + "px";
  stage.style.width = Math.min(w, maxStageW) + "px";
  stage.style.height = Math.min(h, maxStageH) + "px";
  img.style.width = w + "px";
  img.style.height = h + "px";
  img.classList.toggle("actual", !!actual);
  info.actual = !!actual;
  const btn = $("imageViewerActual");
  if (btn) btn.textContent = actual ? "适应窗口" : "原尺寸";
  const meta = $("imageViewerMeta");
  if (meta) {
    const parts = [`${nw}×${nh}`];
    if (info.size) parts.push(fmtSize(info.size));
    meta.textContent = parts.join(" · ");
  }
}
function openImageLightbox({ src, name = "图片", path = "", size = 0 } = {}) {
  if (!src) return;
  const ov = $("imageViewerOverlay"), img = $("imageViewerImg");
  if (!ov || !img) return;
  S.imageViewer = { src, name, path, size, naturalW: 0, naturalH: 0, actual: false };
  $("imageViewerTitle").textContent = name || "图片";
  $("imageViewerMeta").textContent = size ? fmtSize(size) : "";
  const exp = $("imageViewerExplorer"), opn = $("imageViewerOpen");
  if (exp) exp.hidden = !path;
  if (opn) opn.hidden = !path;
  $("imageViewerActual").hidden = false;
  img.style.width = ""; img.style.height = ""; img.classList.remove("actual");
  const stage = $("imageViewerStage");
  if (stage) { stage.style.width = ""; stage.style.height = ""; stage.scrollTop = 0; stage.scrollLeft = 0; }
  const card = ov.querySelector(".image-viewer");
  if (card) card.style.width = "";
  img.alt = name || "图片";
  img.title = "双击切换原尺寸 / 适应窗口";
  const onReady = () => {
    if (!S.imageViewer) return;
    S.imageViewer.naturalW = img.naturalWidth || 0;
    S.imageViewer.naturalH = img.naturalHeight || 0;
    layoutImageLightbox(false);
  };
  img.onload = onReady;
  img.onerror = () => {
    const meta = $("imageViewerMeta");
    if (meta) meta.textContent = "图片加载失败";
  };
  img.src = src;
  if (img.complete && img.naturalWidth) onReady();
  openModalFocus(ov, $("imageViewerClose"));
}

// ---------------- v1.4 刷新窗口：刷新前保存，刷新后恢复 ----------------
const REFRESH_STATE_KEY = "pi.refresh.state";
const MSG_SCROLL_KEY = "pi.msg.scroll";
function loadMsgScroll() {
  try {
    const raw = lsGet(MSG_SCROLL_KEY, {});
    if (raw && typeof raw === "object") for (const [k, v] of Object.entries(raw)) S.msgScroll.set(k, v);
  } catch {}
}
function persistMsgScroll() {
  try {
    const obj = {};
    let n = 0;
    for (const [k, v] of S.msgScroll.entries()) {
      if (n++ > 120) break;
      obj[k] = v;
    }
    lsSet(MSG_SCROLL_KEY, obj);
  } catch {}
}
function captureMsgScroll(path = S.activePath) {
  const m = S.msgsEl;
  if (!m) return;
  const key = path || "__new__";
  const nearBottom = m.scrollHeight - m.scrollTop - m.clientHeight < NEAR_BOTTOM;
  const v = { top: nearBottom ? null : Math.round(m.scrollTop), atBottom: nearBottom, at: Date.now() };
  S.msgScroll.delete(key);
  S.msgScroll.set(key, v);
  if (S.msgScroll.size > 120) {
    const first = S.msgScroll.keys().next().value;
    S.msgScroll.delete(first);
  }
  persistMsgScroll();
}
function restoreMsgScroll(path = S.activePath) {
  const m = S.msgsEl;
  if (!m) return;
  const key = path || "__new__";
  const rs = S.refreshState;
  if (rs && rs.path === path && Date.now() - (rs.at || 0) < 5 * 60 * 1000) {
    S.refreshState = null;
    try { sessionStorage.removeItem(REFRESH_STATE_KEY); } catch {}
    if (typeof rs.draft === "string" && $("input") && !$("input").value) {
      $("input").value = rs.draft;
      autoGrow(); updateSendBtn();
    }
    requestAnimationFrame(() => {
      if (rs.atBottom || rs.top == null) m.scrollTop = m.scrollHeight;
      else m.scrollTop = Math.min(rs.top, Math.max(0, m.scrollHeight - m.clientHeight));
      updateToBottom();
    });
    return;
  }
  const saved = S.msgScroll.get(key);
  if (saved && (saved.top != null || saved.atBottom)) {
    requestAnimationFrame(() => {
      if (saved.atBottom || saved.top == null) m.scrollTop = m.scrollHeight;
      else m.scrollTop = Math.min(saved.top, Math.max(0, m.scrollHeight - m.clientHeight));
      updateToBottom();
    });
    return;
  }
  scrollBottom(true);
}
function saveRefreshState() {
  try {
    const input = $("input");
    const m = S.msgsEl;
    const nearBottom = m ? (m.scrollHeight - m.scrollTop - m.clientHeight < NEAR_BOTTOM) : true;
    const st = {
      path: S.activePath || null,
      top: nearBottom ? null : Math.round(m?.scrollTop || 0),
      atBottom: nearBottom,
      draft: input ? input.value : "",
      at: Date.now(),
    };
    sessionStorage.setItem(REFRESH_STATE_KEY, JSON.stringify(st));
    captureMsgScroll(S.activePath);
  } catch {}
}
function loadRefreshState() {
  try {
    const raw = sessionStorage.getItem(REFRESH_STATE_KEY);
    if (!raw) return;
    const st = JSON.parse(raw);
    if (st && typeof st === "object") S.refreshState = st;
  } catch {}
}
function refreshWindow() {
  saveRefreshState();
  location.reload();
}

// ---------------- v1.4 窗口不在前台时的标题/任务栏提醒 ----------------
function setAttentionTitle(prefix) {
  const next = prefix || "";
  if (S.attentionTitle === next) return;
  S.attentionTitle = next;
  document.title = next ? `${next} · pi desktop` : "pi desktop";
}
function clearAttention() {
  setAttentionTitle("");
}
function flashTaskbar() {
  try {
    if (S.shell?.desktop && S.shell.api?.flash_window) S.shell.api.flash_window();
  } catch {}
}

// ---------------- 系统通知（任务完成 / 失败 / 等待确认） ----------------
function ensureNotificationPermission() {
  if (typeof Notification === "undefined") { S.notifPermission = "unsupported"; return; }
  if (Notification.permission !== "default") { S.notifPermission = Notification.permission; return; }
  try {
    Notification.requestPermission().then((p) => { S.notifPermission = p; }).catch(() => {});
  } catch {}
}

function thinkingOpenByDefault() {
  return S.settings?.chat?.collapseThinking !== true;
}

function applyThinkingCollapse() {
  const open = thinkingOpenByDefault();
  document.querySelectorAll("details.thinking").forEach((d) => { d.open = open; });
}

function showSystemNotification({ key, title, body, tag, onClick }) {
  if (isPetDndActive()) return;
  if (key) {
    if (S.notifiedKeys.has(key)) return;
    S.notifiedKeys.add(key);
  }
  const focused = !document.hidden && document.hasFocus?.();
  const desktopShell = !!(S.shell?.desktop && S.shell.api);
  if (!focused) {
    const att = /等待确认|等待你的输入|待确认|待审批/.test(title) ? "● 待确认"
      : /完成/.test(title) ? "✓ 已完成"
      : /失败|中断/.test(title) ? "! 任务异常" : "";
    if (att) { setAttentionTitle(att); flashTaskbar(); }
    // F-11: 桌面端原生通知统一由壳发出（单通道）；前端只发页内 toast，不再双通道重复
    if (!desktopShell) {
      try {
        if (typeof Notification !== "undefined" && Notification.permission === "granted") {
          const n = new Notification(title, { body: body || "", tag: tag || key || undefined, icon: "/icon-64.png" });
          n.onclick = () => { try { window.focus(); } catch {} try { n.close(); } catch {} onClick?.(); };
          return;
        }
      } catch {}
    }
  }
  // 窗口在前台/桌面壳接管原生通知时：页内 toast（不自动跳会话/弹窗）
  toast(body ? `${title}：${body}` : title);
}

function fmtTime(ms) {
  const d = new Date(ms);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
  const diff = (now - d) / 86400000;
  if (diff < 7) return d.toLocaleDateString("zh-CN", { weekday: "short" });
  return d.toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" });
}

function fmtSize(n) {
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  return (n / 1024 / 1024).toFixed(1) + " MB";
}

// ---------------- 设置应用 ----------------
function currentTheme() {
  const t = S.settings?.theme || "light";
  if (t === "system") return matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  return t;
}

function syncThemeToggle() {
  const b = $("themeToggle");
  if (!b) return;
  const light = currentTheme() === "light";
  b.dataset.theme = light ? "light" : "dark";
  b.setAttribute("aria-checked", light ? "true" : "false");
  b.title = light ? "切换深浅色（当前：浅色）" : "切换深浅色（当前：深色）";
  b.setAttribute("aria-label", light ? "切换深浅色主题，当前浅色" : "切换深浅色主题，当前深色");
  const railIco = $("railThemeIco");
  if (railIco) railIco.className = "ico " + (light ? "ico-sun" : "ico-moon");
  const railTheme = $("railTheme");
  if (railTheme) railTheme.title = light ? "切换深浅色（当前：浅色）" : "切换深浅色（当前：深色）";
}

// ---------------- 个性化主题 ----------------
/** 当前生效的主题（头像对 + 背景图 + 色相） */
function activeTheme() {
  const id = S.settings?.themes?.active;
  if (!id) return null;
  return (S.themes?.list || []).find((t) => t.id === id) || null;
}

/** 主题只调 hue/sat，整套色板由 CSS 里的 hsl() 现算（亮/暗各一套） */
function applyThemeDom() {
  const root = document.documentElement;
  const t = activeTheme();
  if (t) {
    root.dataset.toned = "1";
    root.style.setProperty("--theme-h", String(t.hue));
    root.style.setProperty("--theme-s", (Number(t.sat) || 32) + "%");
  } else {
    delete root.dataset.toned;
    root.style.removeProperty("--theme-h");
    root.style.removeProperty("--theme-s");
  }
}

/** 换主题后把已经渲染到 DOM 里的头像同步换掉（不然得重新加载历史） */
function refreshAvatarsDom() {
  for (const a of document.querySelectorAll(".avatar[data-role]")) {
    const role = a.dataset.role;
    if (role !== "user" && role !== "assistant") continue;
    a.outerHTML = avatarFor(role);
  }
}

function pushShellTitlebar() {
  try {
    const dark = document.documentElement.dataset.theme === "dark";
    const bodyStyle = getComputedStyle(document.body);
    const bg = bodyStyle.backgroundColor;
    const fg = bodyStyle.color;
    let border = "";
    try {
      const probe = document.createElement("div");
      probe.style.cssText = "position:absolute;visibility:hidden;pointer-events:none;color:var(--border)";
      document.body.appendChild(probe);
      border = getComputedStyle(probe).color;
      probe.remove();
    } catch {}
    fetch("/api/ui/theme", {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ dark: !!dark, bg, fg, border }),
    }).catch(() => {});
    return true;
  } catch { return false; }
}

function applySettings(st) {
  S.settings = st;
  // URL 参数优先级最高（截图/调试用）
  const qsTheme = new URLSearchParams(location.search).get("theme");
  document.documentElement.dataset.theme = (qsTheme === "light" || qsTheme === "dark") ? qsTheme : currentTheme();
  document.documentElement.style.setProperty("--font-size", (st.chat.fontSize || 16) + "px");
  document.documentElement.dataset.font = st.chat.font || "sans";
  document.getElementById("app").classList.remove("density-compact", "density-normal", "density-relaxed");
  document.getElementById("app").classList.add("density-" + (st.chat.density || "normal"));

  const bg = $("messagesBg");
  const th = activeTheme();
  // 聊天背景只来自主题（单独设背景的入口已经下线）
  const bgUrl = th?.bgImage || "";
  const bgOp = th?.bgOpacity ?? 0.25;
  if (bgUrl) {
    bg.style.backgroundImage = `url("${assetUrl(bgUrl)}")`;
    bg.style.opacity = String(bgOp);
  } else {
    bg.style.backgroundImage = "none";
    bg.style.opacity = "0";
  }

  applyThemeDom();

  // 空态封面：当前主题的 pi 头像；没有主题就用应用图标
  const em = $("emptyMark")?.querySelector("img");
  if (em) {
    const want = assetUrl(activeTheme()?.piAvatar || "icon.png");
    if (em.getAttribute("src") !== want) em.setAttribute("src", want);
  }
  document.documentElement.dataset.bubble = st.chat.bubble || "gray";
  $("sidebar").classList.toggle("collapsed", !!st.ui.sidebarCollapsed);
  applyLayoutWidths();
  syncSidebarToggleUi();
  syncThemeToggle();
  pushShellTitlebar();
}

async function patchSettings(patch) {
  try {
    const r = await api("/api/settings", { method: "POST", body: patch });
    applySettings(r.settings);
    return r.settings;
  } catch (e) {
    toast(e.message, true);
  }
}

// ---------------- 头像 ----------------
function avatarFor(role) {
  // 头像跟着主题走：没有主题就用「我 / π」占位（单独设头像的入口已经下线）
  const th = activeTheme();
  const src = role === "user" ? th?.meAvatar : th?.piAvatar;
  if (src) return `<div class="avatar" data-role="${role}"><img src="${esc(assetUrl(src))}" alt=""></div>`;
  return `<div class="avatar ${role === "assistant" ? "pi" : ""}" data-role="${role}">${role === "user" ? "我" : "π"}</div>`;
}

// ---------------- 工具卡 ----------------
function toolSummary(args) {
  if (args == null) return "";
  if (typeof args === "string") return args;
  return args.command || args.path || args.filePath || args.query || args.pattern || JSON.stringify(args);
}

function fileLinkOf(args) {
  if (!args || typeof args !== "object") return null;
  return args.path || args.filePath || args.file_path || null;
}

const FILE_CHANGE_TOOLS = new Set(["edit", "write", "create", "delete"]);

function toolCardHtml(id, name, args, result, status) {
  const summary = toolSummary(args);
  const out = result ? extractText(result) : "";
  const fp = fileLinkOf(args);
  const isFileChange = FILE_CHANGE_TOOLS.has(String(name || "").toLowerCase());
  const summaryText = String(summary ?? "");
  const showSummary = summaryText && !(fp && (summaryText === fp || summaryText === String(fp)));
  return `<div class="tool-card${status === "err" ? " err" : ""}" data-tool="${esc(id || "")}">
    <div class="tool-head">
      <span class="tool-status ${status === "ok" ? "ok" : status === "err" ? "err" : ""}"></span>
      <span class="tool-name">${esc(name || "tool")}</span>
      ${fp ? `<span class="tool-file" data-file="${esc(fp)}" title="${esc(fp)} · 在右侧打开">${esc(String(fp).split("/").pop())}</span>` : ""}
      ${fp && isFileChange ? `<button class="tool-diff" data-file="${esc(fp)}" title="在右侧看这次改动的 diff">改动</button>` : ""}
      ${showSummary ? `<span class="tool-summary">${esc(summaryText.slice(0, 150))}</span>` : ""}
    </div>
    <div class="tool-body">
      ${args != null ? `<div class="tool-args">${esc(JSON.stringify(args, null, 2))}</div>` : ""}
      <pre>${esc(out || "（无输出）")}</pre>
    </div>
  </div>`;
}

function extractText(result) {
  if (!result) return "";
  if (typeof result === "string") return result;
  if (Array.isArray(result?.content)) {
    return result.content
      .map((c) => (c?.type === "text" ? c.text : c?.type === "image" ? "[图片]" : ""))
      .filter(Boolean)
      .join("\n");
  }
  if (typeof result?.output === "string") return result.output;
  return JSON.stringify(result, null, 2);
}

function bindCards(root = S.msgsEl) {
  for (const head of root.querySelectorAll(".tool-head")) {
    if (head._bound) continue;
    head._bound = true;
    head.onclick = (e) => {
      const diffBtn = e.target.closest(".tool-diff");
      if (diffBtn) { e.stopPropagation(); openChangesPanel(diffBtn.dataset.file); return; }
      const link = e.target.closest(".tool-file");
      if (link) { e.stopPropagation(); openFile(link.dataset.file); return; }
      head.parentElement.classList.toggle("open");
    };
  }
}

// ---------------- 消息渲染 ----------------
function contentBlocks(m, results) {
  if (typeof m.content === "string") return md(m.content);
  if (!Array.isArray(m.content)) return "";
  let html = "";
  let textBuf = "";
  const showThinking = S.settings?.chat.showThinking !== false;
  const showTools = S.settings?.chat.showTools !== false;

  const flush = () => {
    if (!textBuf) return;
    // 统一包一层 .body-text：历史消息和流式输出结构一致，
    // 后面的「结果与思考/指令之间的竖向间距」才能只作用于结果
    html += `<div class="body-text">${md(textBuf)}</div>`;
    textBuf = "";
  };

  for (const b of m.content) {
    if (!b) continue;
    if (b.type === "text") {
      textBuf += b.text || "";
    } else if (b.type === "thinking" && showThinking) {
      flush();
      html += `<details class="thinking"${thinkingOpenByDefault() ? " open" : ""}><summary>思考过程</summary><div class="th-text">${esc(b.thinking || b.text || "")}</div></details>`;
    } else if (b.type === "toolCall" && showTools) {
      flush();
      const r = results?.get(b.id);
      html += toolCardHtml(b.id, b.name, b.arguments ?? b.args, r || null, r ? (r.isError ? "err" : "ok") : "ok");
    }
  }
  flush();
  return html;
}

/** 空态（新会话）：封面用当前主题的 pi 头像，没有主题时用应用图标 */
function emptyStateHtml() {
  const src = assetUrl(activeTheme()?.piAvatar || "icon.png");
  return `<div class="empty"><div class="empty-mark" id="emptyMark"><img src="${esc(src)}" alt=""></div>`
    + `<h1>开始一段对话</h1><p>这个窗口直接驱动本机的 pi 会话，工具调用与桌宠状态同步。</p></div>`;
}

// ---------------- 用户消息与附件 ----------------
const byteLength = (text) => {
  try { return new TextEncoder().encode(String(text ?? "")).length; } catch { return String(text ?? "").length; }
};

/** 从历史消息文本里拆出「附件：xxx（+路径）+ 代码块」与「无法读取的附件」，返回干净文本和文件列表 */
function extractAttachmentsFromText(raw) {
  let text = String(raw ?? "");
  const files = [];
  const attachRe = /\n\n附件：([^\n]+)\n(?:路径：([^\n]+)\n)?```\n([\s\S]*?)\n```(?=\n\n(?:附件：|（无法读取内容的附件：)|$)/g;
  text = text.replace(attachRe, (_m, name, path, body) => {
    const cleanName = name.trim();
    if (cleanName) files.push({ name: cleanName, path: (path || "").trim() || undefined, kind: "text", size: byteLength(body), text: body });
    return "";
  });
  const skippedRe = /\n\n（无法读取内容的附件：([^）]+)）/g;
  text = text.replace(skippedRe, (_m, names) => {
    for (const n of names.split("、")) {
      const part = n.trim();
      if (!part) continue;
      const idx = part.indexOf(" @ ");
      const cleanName = (idx >= 0 ? part.slice(0, idx) : part).trim();
      const path = (idx >= 0 ? part.slice(idx + 3) : "").trim();
      if (cleanName) files.push({ name: cleanName, path: path || undefined, kind: "binary", size: 0 });
    }
    return "";
  });
  return { text: text.replace(/\n+$/, ""), files };
}

function attachmentFromImageBlock(b, idx) {
  const mime = b.mimeType || b.mime || "image/png";
  const data = b.data || b.source?.data || "";
  if (!data) return null;
  const ext = (mime.split("/")[1] || "png").replace("jpeg", "jpg").replace(/[^a-z0-9]/gi, "") || "png";
  return {
    name: `图片${idx}.${ext}`,
    kind: "image",
    mime,
    size: Math.round(data.length * 3 / 4),
    dataUrl: `data:${mime};base64,${data}`,
  };
}

/** 用户历史消息 → { text, files }：文本里的附件块与 image blocks 都变成气泡下方的文件卡 */
function userMessageView(m) {
  let rawText = "";
  const imageFiles = [];
  if (typeof m?.content === "string") {
    rawText = m.content;
  } else if (Array.isArray(m?.content)) {
    for (const b of m.content) {
      if (!b) continue;
      if (b.type === "text") rawText += b.text || "";
      else if (b.type === "image") {
        const a = attachmentFromImageBlock(b, imageFiles.length + 1);
        if (a) imageFiles.push(a);
      }
    }
  }
  const parsed = extractAttachmentsFromText(rawText);
  return { text: parsed.text, files: [...imageFiles, ...parsed.files] };
}

function attachmentCardEl(a) {
  const card = el("button", "msg-file");
  card.type = "button";
  card.title = `点击在右侧查看：${a.name}`;
  if (a.kind === "image" && a.dataUrl) {
    const img = el("img");
    img.src = a.dataUrl;
    img.alt = a.name;
    card.appendChild(img);
  } else {
    card.appendChild(el("span", "msg-file-ico", a.kind === "text" ? "文" : "件"));
  }
  const meta = el("span", "msg-file-meta");
  meta.appendChild(el("span", "msg-file-name", a.name));
  meta.appendChild(el("span", "msg-file-size", `${fmtSize(a.size || 0)}${a.kind === "binary" ? " · 路径引用" : ""}`));
  if (a.path) meta.appendChild(el("span", "msg-file-path", a.path));
  card.appendChild(meta);
  card.title = `${a.kind === "image" ? "点击查看大图" : "点击查看"}：${a.name}${a.path ? "\n" + a.path : ""}`;
  card.onclick = () => openAttachment(a);
  return card;
}

function filesStripEl(files) {
  if (!files || !files.length) return null;
  const box = el("div", "msg-files");
  for (const a of files) box.appendChild(attachmentCardEl(a));
  return box;
}

function addMsgCopy(root) {
  if (!root || root.querySelector(".msg-copy")) return;
  const b = el("button", "msg-copy", "复制");
  b.type = "button";
  b.title = "复制这条消息";
  root.appendChild(b);
}

/** 构造用户消息：气泡 + 气泡下方的附件卡 + 头像 */
function buildUserMessageEl({ text = "", files = [], pending = false } = {}) {
  const root = el("div", "msg user" + (pending ? " steer-pending" : ""));
  const col = el("div", "user-col");
  const showBubble = !!text || pending;
  if (showBubble) {
    const bubble = el("div", "content");
    bubble.innerHTML = md(text) + (pending ? '<span class="steer-flag">排队中</span>' : "");
    col.appendChild(bubble);
  }
  const filesEl = filesStripEl(files);
  if (filesEl) col.appendChild(filesEl);
  root.appendChild(col);
  root.insertAdjacentHTML("beforeend", avatarFor("user"));
  return root;
}

function renderHistory(messages) {
  S.msgsEl.innerHTML = "";
  // 整块重画后原来的插话占位节点已不在 DOM 里，引用一并清掉
  S.steers = [];
  S.steerLoad = null;
  S.historyLoaded = true;
  if (!messages || !messages.length) {
    S.msgsEl.innerHTML = emptyStateHtml();
    restorePendingApprovalCards();
    restoreMsgScroll(S.activePath);
    if (S.find.open && S.find.query) { S.find.hits = []; S.find.idx = -1; updateFindCount(); }
    return;
  }
  const results = new Map();
  for (const m of messages) if (m.role === "toolResult" && m.toolCallId) results.set(m.toolCallId, m);

  const frag = document.createDocumentFragment();
  // 连续的 assistant 消息（思考 / 指令 / 结果）属于同一个 pi 回合：
  // 合并进同一个 .msg.assistant，只出一个头像、一条气泡列。
  let turn = null;
  for (const m of messages) {
    if (m.role === "user") {
      turn = null;
      frag.appendChild(buildUserMessageEl(userMessageView(m)));
    } else if (m.role === "assistant") {
      if (!turn) {
        turn = el("div", "msg assistant");
        turn.innerHTML = `${avatarFor("assistant")}<div class="content"><div class="body"></div></div>`;
        frag.appendChild(turn);
      }
      turn.querySelector(".body").insertAdjacentHTML("beforeend", contentBlocks(m, results));
    }
  }
  S.msgsEl.appendChild(frag);
  for (const m of S.msgsEl.querySelectorAll(".msg.assistant")) addMsgCopy(m);
  bindCards();
  restorePendingApprovalCards();
  restoreMsgScroll(S.activePath);
  if (S.find.open && S.find.query) setTimeout(() => runFind(S.find.query, { keepIdx: true }), 30);
}

/** 重画消息区（切会话/重载历史）后把待审批卡补回来，避免被 innerHTML 清掉 */
function restorePendingApprovalCards() {
  for (const [id, entry] of [...S.uiRequests.entries()]) {
    if (!entry.card || !entry.card.isConnected) S.uiRequests.delete(id);
  }
  const pending = S.wb?.approvals?.pending || [];
  for (const a of pending) {
    if (a && a.id != null && APPROVAL_METHODS.has(a.method) && !S.uiRequests.has(a.id)) renderUiRequest(a);
  }
}

// 正在拉历史时又要求重拉（比如后端重启后会话变了）→ 等这趟结束再补一次
let histReloadQueued = false;

async function loadHistory(force = false) {
  if (S.switching) return;
  if (S.historyPromise) {
    if (force) histReloadQueued = true;
    return S.historyPromise;
  }
  const startedPath = S.activePath;
  const wasLoaded = S.historyLoaded;
  S.historyPromise = (async () => {
    if (!S.historyLoaded) showHistoryLoading();
    const m = await api("/api/messages");
    const messages = Array.isArray(m) ? m : (m && m.messages) || [];
    // 请求期间已经渲染过 → 不重复盖
    if (!force && (wasLoaded || S.historyLoaded)) return;
    // 请求期间会话变了 → 丢掉这份，按新会话重拉
    if (startedPath && S.activePath && startedPath !== S.activePath) {
      histReloadQueued = true;
      return;
    }
    renderHistory(messages);
    S.historyPath = startedPath;
    if (startedPath) cacheHistory(startedPath, messages);
  })().finally(() => {
    S.historyPromise = null;
    if (histReloadQueued) {
      histReloadQueued = false;
      loadHistory(true).catch(() => {});
    }
  });
  return S.historyPromise;
}

function showHistoryLoading() {
  S.msgsEl.innerHTML = `<div class="history-loading"><div class="spin"></div><div>正在载入会话…</div><div class="muted">会话比较大时需要几秒</div></div>`;
  restorePendingApprovalCards();
}

// 切过的会话缓存一份：再切回来先秒开，后端结果到了再校对
const HISTORY_CACHE_MAX = 4;

function sigOf(messages) {
  const last = messages[messages.length - 1];
  // 消息只追加不修改，条数 + 最后一条的时间戳足够判断有没有变化
  return `${messages.length}:${last?.timestamp || ""}`;
}

function cacheHistory(path, messages) {
  if (!path) return;
  S.historyCache.delete(path);
  S.historyCache.set(path, { messages, sig: sigOf(messages), at: Date.now() });
  while (S.historyCache.size > HISTORY_CACHE_MAX) {
    S.historyCache.delete(S.historyCache.keys().next().value);
  }
}

function dropHistoryCache(path = S.activePath) {
  if (path) S.historyCache.delete(path);
}

function scrollBottom(force = false) {
  const m = S.msgsEl;
  if (force || m.scrollHeight - m.scrollTop - m.clientHeight < NEAR_BOTTOM) m.scrollTop = m.scrollHeight;
  updateToBottom();
}

/** 右下角「回到最新」按钮：滚远了才出来 */
function updateToBottom() {
  const btn = $("toBottom");
  if (!btn) return;
  const m = S.msgsEl;
  const far = m.scrollHeight - m.scrollTop - m.clientHeight > FAR_FROM_BOTTOM;
  btn.classList.toggle("show", far);
}

// ---------------- v1.4 会话内查找（Ctrl+F） ----------------
function updateFindCount() {
  const el = $("findCount");
  if (!el) return;
  const n = S.find.hits.length;
  el.textContent = !S.find.query ? "" : (n ? `${S.find.idx + 1}/${n}` : "0/0");
}
function clearFindHits() {
  const marks = [...document.querySelectorAll("#messages mark.find-hit")];
  const parents = new Set();
  for (const m of marks) {
    const p = m.parentNode;
    if (!p) continue;
    parents.add(p);
    p.replaceChild(document.createTextNode(m.textContent), m);
  }
  for (const p of parents) { try { p.normalize(); } catch {} }
  S.find.hits = [];
  S.find.idx = -1;
}
function resetFind(closeBar = true) {
  clearFindHits();
  S.find.query = "";
  S.find.idx = -1;
  if (closeBar) {
    S.find.open = false;
    const bar = $("findBar");
    if (bar) bar.hidden = true;
  }
  updateFindCount();
}
function openFind() {
  const bar = $("findBar");
  if (!bar) return;
  bar.hidden = false;
  S.find.open = true;
  const inp = $("findInput");
  if (inp) {
    const sel = String(window.getSelection?.() || "").trim();
    if (sel && sel.length <= 80) inp.value = sel;
    inp.focus();
    inp.select();
    if (inp.value) runFind(inp.value);
  }
}
function closeFind() {
  const bar = $("findBar");
  if (bar) bar.hidden = true;
  resetFind(true);
}
function gotoFindHit(idx) {
  const hits = S.find.hits;
  if (!hits.length) { updateFindCount(); return; }
  S.find.idx = ((idx % hits.length) + hits.length) % hits.length;
  for (const m of hits) m.classList.remove("current");
  const cur = hits[S.find.idx];
  if (cur) {
    cur.classList.add("current");
    try { cur.scrollIntoView({ block: "center", behavior: "smooth" }); } catch { try { cur.scrollIntoView(); } catch {} }
  }
  updateFindCount();
}
function runFind(query, opts = {}) {
  const q = String(query ?? "").trim();
  S.find.query = q;
  clearFindHits();
  if (!q || !S.msgsEl) { updateFindCount(); return; }
  const lower = q.toLowerCase();
  const walker = document.createTreeWalker(S.msgsEl, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
      const p = node.parentElement;
      if (!p) return NodeFilter.FILTER_REJECT;
      if (p.closest("script,style,textarea,input,button,select,mark.find-hit,.sr-only,[hidden]")) return NodeFilter.FILTER_REJECT;
      if (!node.nodeValue.toLowerCase().includes(lower)) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  const nodes = [];
  let n;
  while ((n = walker.nextNode())) nodes.push(n);
  for (const node of nodes) {
    const text = node.nodeValue;
    const lowText = text.toLowerCase();
    const frag = document.createDocumentFragment();
    let last = 0;
    let pos = 0;
    while (pos <= lowText.length - lower.length) {
      const hit = lowText.indexOf(lower, pos);
      if (hit < 0) break;
      if (hit > last) frag.appendChild(document.createTextNode(text.slice(last, hit)));
      const mark = document.createElement("mark");
      mark.className = "find-hit";
      mark.textContent = text.slice(hit, hit + q.length);
      frag.appendChild(mark);
      S.find.hits.push(mark);
      last = hit + q.length;
      pos = last;
    }
    if (last === 0) continue;
    if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
    node.parentNode?.replaceChild(frag, node);
  }
  updateFindCount();
  if (!S.find.hits.length) { S.find.idx = -1; return; }
  let start = 0;
  if (opts.keepIdx && Number.isInteger(S.find.idx) && S.find.idx >= 0) start = Math.min(S.find.idx, S.find.hits.length - 1);
  gotoFindHit(start);
}

// ---------------- 流式回合 ----------------
function newTurnRoot() {
  const root = el("div", "msg assistant");
  root.innerHTML = `${avatarFor("assistant")}<div class="content"><div class="body"></div></div>`;
  addMsgCopy(root);
  return root;
}

/** 收尾一个回合：停掉帧调度、去掉光标 */
function finishTurn(t) {
  if (!t) return;
  if (t._raf) { cancelAnimationFrame(t._raf); t._raf = 0; }
  t.cursor?.remove();
  t.cursor = null;
  paintTurn(t);
}

/** 起一个 pi 回合。anchor 给了就插到它后面（插话后接力），否则接到最底部 */
function startTurn(anchor = null) {
  const root = newTurnRoot();
  if (anchor && anchor.isConnected) anchor.after(root);
  else S.msgsEl.appendChild(root);
  const t = { root, body: root.querySelector(".body"), text: "", thinking: null, thinkText: "", tools: new Map(), cursor: null, textEl: null, _raf: 0 };
  t.cursor = el("span", "cursor");
  t.body.appendChild(t.cursor);
  S.currentTurn = t;
  S.streaming = true;
  updateSendBtn();
  refreshBusyUi();
  scrollBottom(true);
  return t;
}

// ---------------- 插话（steer） ----------------
// pi 跑着的时候插的话先排队，等当前回合动作做完才接手。
// 排队期间先插一个虚线占位气泡，后面跟一个 pi 头像的加载气泡；
// pi 接手时占位气泡原地转正，新回合从它下面接着写（不再写到上一回合气泡里）。
function addPendingSteer(text, files = []) {
  const id = "steer-" + ++S.steerSeq;
  const root = buildUserMessageEl({ text, files, pending: true });
  root.dataset.steerId = id;
  S.msgsEl.appendChild(root);
  S.steers.push({ id, el: root });
  ensureSteerLoader();
  scrollBottom(true);
}

function ensureSteerLoader() {
  if (!S.steers.length) return clearSteerLoader();
  if (S.steerLoad) {
    // 始终贴在最后一条待插入气泡下面
    if (S.msgsEl.lastElementChild !== S.steerLoad) S.msgsEl.appendChild(S.steerLoad);
    return;
  }
  const root = el("div", "msg assistant steer-loading");
  root.innerHTML = `${avatarFor("assistant")}<div class="content"><div class="typing"><i></i><i></i><i></i><span>pi 正在处理插话…</span></div></div>`;
  S.msgsEl.appendChild(root);
  S.steerLoad = root;
}

function clearSteerLoader() {
  S.steerLoad?.remove();
  S.steerLoad = null;
}

/** 清掉所有没送到的插话占位 */
function clearPendingSteers() {
  for (const s of S.steers) s.el.remove();
  S.steers = [];
  clearSteerLoader();
}

/** 流式渲染：同一帧只跑一次，工具卡只插入不重建 */
function renderTurn(t) {
  if (t._raf) return;
  t._raf = requestAnimationFrame(() => {
    t._raf = 0;
    paintTurn(t);
  });
}

function paintTurn(t) {
  const showThinking = S.settings?.chat.showThinking !== false;

  if (t.thinking) {
    if (showThinking) {
      // 新的一段思考接在当前内容后面，多个思考盒按时间顺序堆叠
      if (!t.thinking.isConnected) t.body.insertBefore(t.thinking, t.cursor);
    } else if (t.thinking.isConnected) {
      t.thinking.remove();
    }
  }

  // 只在真有文字时才建正文盒：正文必须排在已经出现的思考/指令之后
  if (!t.textEl && t.text) {
    t.textEl = el("div", "body-text");
    t.body.insertBefore(t.textEl, t.cursor);
  }
  if (t.textEl) t.textEl.innerHTML = md(t.text);

  for (const card of t.tools.values()) {
    if (!card.isConnected) {
      // 卡片之前已输出过文字 → 之后的文字算新的一段（结果），落在卡片后面
      if (t.textEl && t.textEl.textContent.trim()) { t.textEl = null; t.text = ""; }
      t.body.insertBefore(card, t.cursor);
    }
  }

  if (t.cursor && t.cursor.parentElement !== t.body) t.body.appendChild(t.cursor);
  scrollBottom();
}

function updateSendBtn() {
  const b = $("send");
  if (S.streaming) {
    b.textContent = "停止";
    b.className = "send-btn stop";
  } else {
    b.textContent = "发送";
    b.className = "send-btn" + ($("input").value.trim() || S.attachments.length ? " active" : "");
  }
  const n = S.attachments.length;
  const hint = S.streaming ? "运行中 · 此时发送会插话（steer）" : n ? `已附加 ${n} 个文件` : "";
  const mh = $("modeHint");
  if (mh && mh.textContent !== hint) mh.textContent = hint;
  if (mh) mh.title = hint;
}

/** 输入框宽度自适应：窄时用短 placeholder / 收起快捷键提示，避免文字互相挤压 */
function updateComposerAdaptive() {
  const box = document.querySelector(".composer-box");
  if (!box) return;
  const w = box.clientWidth || 0;
  box.classList.toggle("narrow", w > 0 && w < 520);
  box.classList.toggle("tiny", w > 0 && w < 380);
  const input = $("input");
  if (input) {
    const long = "给 pi 发消息…（Enter 发送，Shift+Enter 换行）";
    const short = "给 pi 发消息…";
    const ph = w > 0 && w < 460 ? short : long;
    if (input.placeholder !== ph) input.placeholder = ph;
  }
}

function upsertTool(t, id, name, args, status) {
  let card = t.tools.get(id);
  if (!card) {
    const tmp = el("div");
    tmp.innerHTML = toolCardHtml(id, name, args, null, status);
    card = tmp.firstElementChild;
    card.querySelector(".tool-head").onclick = (e) => {
      const diffBtn = e.target.closest(".tool-diff");
      if (diffBtn) { e.stopPropagation(); openChangesPanel(diffBtn.dataset.file); return; }
      const link = e.target.closest(".tool-file");
      if (link) { e.stopPropagation(); openFile(link.dataset.file); return; }
      card.classList.toggle("open");
    };
    t.tools.set(id, card);
  }
  return card;
}

// ---------------- pi 事件 ----------------
function onEvent(ev) {
  switch (ev.type) {
    case "message_start": {
      const m = ev.message || {};
      if (m.role === "user") {
        dropHistoryCache();
        // 插话被 pi 接手：占位气泡原地转正，并在它后面起新回合，
        // 后续输出落在插话下面（否则会继续写进上一回合的气泡里，看着像被顶到底部）
        const steer = S.steers.shift();
        if (steer) {
          steer.el.classList.remove("steer-pending");
          steer.el.querySelector(".steer-flag")?.remove();
          finishTurn(S.currentTurn);
          startTurn(steer.el);
          if (S.steers.length) ensureSteerLoader();
          else clearSteerLoader();
          scrollBottom(true);
          break;
        }
        // send() 已经乐观插入过这条消息，服务端回放时只清标记，不重复插
        const pending = S.msgsEl.querySelector('.msg.user[data-local-user="1"]');
        if (pending) { pending.removeAttribute("data-local-user"); break; }
        S.msgsEl.appendChild(buildUserMessageEl(userMessageView(m)));
        scrollBottom(true);
      } else if (m.role === "assistant" && S.currentTurn) {
        // 新的一条 assistant 消息 = 新段落：思考/正文各自重新起盒，
        // 保证「先思考/指令、后输出结果」的 DOM 顺序
        const t = S.currentTurn;
        t.thinking = null;
        t.thinkEl = null;
        t.thinkText = "";
        t.textEl = null;
        t.text = "";
      }
      break;
    }

    case "message_update": {
      const a = ev.assistantMessageEvent;
      if (!a) break;
      let t = S.currentTurn || startTurn();

      if (a.type === "text_delta") { t.text += a.delta || ""; renderTurn(t); }
      else if (a.type === "text_end") { t.text = a.content ?? t.text; renderTurn(t); }
      else if (a.type === "thinking_start") {
        // 每段思考单独一个盒子（对应设计图的 思考内容1 / 思考内容2）
        const d = el("details", "thinking");
        d.open = thinkingOpenByDefault();
        d.appendChild(el("summary", null, "思考过程"));
        t.thinkEl = el("div", "th-text");
        d.appendChild(t.thinkEl);
        t.thinking = d;
        t.thinkText = "";
        renderTurn(t);
      } else if (a.type === "thinking_delta") {
        if (!t.thinking) {
          const d = el("details", "thinking");
          d.open = thinkingOpenByDefault();
          d.appendChild(el("summary", null, "思考过程"));
          t.thinkEl = el("div", "th-text");
          d.appendChild(t.thinkEl);
          t.thinking = d;
          t.thinkText = "";
        }
        t.thinkText += a.delta || "";
        t.thinkEl.textContent = t.thinkText;
        renderTurn(t);
      } else if (a.type === "thinking_end") {
        t.thinkText = a.content ?? t.thinkText;
        if (t.thinkEl) t.thinkEl.textContent = t.thinkText;
        renderTurn(t);
      } else if (a.type === "toolcall_end" && a.toolCall) {
        upsertTool(t, a.toolCall.id, a.toolCall.name, a.toolCall.arguments ?? a.toolCall.args, "pending");
        renderTurn(t);
      }
      updateUsage(ev.usage);
      break;
    }

    case "tool_execution_start": {
      const t = S.currentTurn || startTurn();
      upsertTool(t, ev.toolCallId, ev.toolName, ev.args, "pending");
      renderTurn(t);
      break;
    }

    case "tool_execution_end": {
      const t = S.currentTurn;
      if (!t) break;
      const card = upsertTool(t, ev.toolCallId, ev.toolName, ev.args, ev.isError ? "err" : "ok");
      card.querySelector(".tool-status").className = "tool-status " + (ev.isError ? "err" : "ok");
      const pre = card.querySelector(".tool-body pre");
      if (pre) pre.textContent = extractText(ev.result) || "（无输出）";
      if (ev.isError) card.classList.add("open");
      renderTurn(t);
      if (S.fpTab === "changes") scheduleChangesRefresh(350);
      break;
    }

    case "agent_settled": {
      S.streaming = false;
      refreshBusyUi();
      finishTurn(S.currentTurn);
      S.currentTurn = null;
      // 回合结束了还有没送到的插话 → pi 不会再接手，清掉并提示重发
      if (S.steers.length) {
        const n = S.steers.length;
        clearPendingSteers();
        toast(`有 ${n} 条插话未送达，请重新发送`, true);
      }
      updateSendBtn();
      refreshSnapshot().catch(() => {});
      refreshCtx(true);
      if (S.fpTab === "changes") scheduleChangesRefresh(500);
      break;
    }

    case "thinking_level_changed":
      S.thinking = ev.level;
      renderThinkingSelect();
      updateThinkSliderView(ev.level);
      renderModelPicker();
      break;

    case "session_info_changed":
      scheduleLoadSessions();
      break;

    default:
      break;
  }
}

let ctxStreamTick = 0;
function updateUsage(u) {
  if (!u) return;
  // 流式时 token 持续增长，节流刷新圆环
  const now = Date.now();
  if (now - ctxStreamTick > 1500) { ctxStreamTick = now; refreshCtx(); }
  const tok = u.totalTokens || ((u.input || 0) + (u.output || 0));
  const cost = u.cost?.total ?? u.cost;
  if (tok && $("tokenHint")) $("tokenHint").textContent = `${tok.toLocaleString()} tok${typeof cost === "number" && cost > 0 ? ` · $${cost.toFixed(4)}` : ""}`;
}

// ---------------- 审批卡 / 审批中心 ----------------
const APPROVAL_METHODS = new Set(["select", "confirm", "input", "editor"]);

/** 统一回包：内联卡片和审批中心共用，避免同一个审批重复提交 */
async function respondApproval(id, payload) {
  const entry = S.uiRequests.get(id);
  if (entry?.busy) return false;
  if (entry) entry.busy = true;
  try {
    const res = await api("/api/ui-response", { method: "POST", body: { id, ...payload } });
    if (res && res.ok === false) throw new Error("这条审批已失效，或 pi 未连接");
    if (entry) {
      try { entry.card?.remove(); } catch {}
      S.uiRequests.delete(id);
    }
    if (S.wb?.approvals?.pending) {
      S.wb.approvals.pending = S.wb.approvals.pending.filter((a) => a.id !== id);
      updateWorkbenchBadges(S.wb);
    }
    if (S.apvOpen) scheduleApprovalsRefresh(60);
    if (S.apvOpen) loadApprovals().catch(() => {});
    return true;
  } catch (e) {
    if (entry) entry.busy = false;
    toast(e.message, true);
    if (S.apvOpen) loadApprovals().catch(() => {});
    return false;
  }
}

function renderUiRequest(req) {
  if (!req || req.id == null) return;
  if (!APPROVAL_METHODS.has(req.method)) {
    // notify / setStatus 等不需要回包，沿用原来的轻量展示；只有标题时标题和按钮排同一行
    const card = el("div", "ui-card" + (req.message ? "" : " ui-card-inline"));
    card.appendChild(el("div", "ui-title", req.title || "pi 需要你的确认"));
    if (req.message) card.appendChild(el("div", "ui-msg", req.message));
    const btns = el("div", "ui-btns");
    const ok = el("button", null, "知道了"); ok.onclick = () => card.remove(); btns.appendChild(ok);
    card.appendChild(btns);
    S.msgsEl.appendChild(card);
    scrollBottom(true);
    return;
  }
  if (S.uiRequests.has(req.id)) return;

  const card = el("div", "ui-card");
  card.dataset.approvalId = String(req.id);
  card.setAttribute("role", "group");
  card.setAttribute("aria-label", req.title || "pi 需要你的确认");
  card.appendChild(el("div", "ui-title", req.title || "pi 需要你的确认"));
  if (req.message) card.appendChild(el("div", "ui-msg", req.message));

  const btns = el("div", "ui-btns");
  const respond = (payload) => respondApproval(req.id, payload);

  if (req.method === "confirm") {
    const yes = el("button", "primary", "允许"); yes.onclick = () => respond({ confirmed: true });
    const no = el("button", null, "拒绝"); no.onclick = () => respond({ confirmed: false });
    btns.append(yes, no);
  } else if (req.method === "select") {
    for (const opt of req.options || []) {
      const b = el("button", null, opt); b.onclick = () => respond({ value: opt }); btns.appendChild(b);
    }
    const cancel = el("button", null, "取消"); cancel.onclick = () => respond({ cancelled: true }); btns.appendChild(cancel);
  } else if (req.method === "input" || req.method === "editor") {
    const input = el("textarea");
    input.placeholder = req.placeholder || "";
    input.rows = 3;
    input.style.cssText = "width:100%;margin-top:9px;background:var(--panel-2);border:1px solid var(--border);border-radius:7px;color:var(--text);padding:7px;font:inherit;resize:vertical";
    if (req.prefill != null) input.value = String(req.prefill);
    card.appendChild(input);
    const ok = el("button", "primary", "提交"); ok.onclick = () => respond({ value: input.value });
    const cancel = el("button", null, "取消"); cancel.onclick = () => respond({ cancelled: true });
    btns.append(ok, cancel);
  }

  card.appendChild(btns);
  S.msgsEl.appendChild(card);
  S.uiRequests.set(req.id, { req, card, busy: false, createdAt: Date.now() });
  scrollBottom(true);
}

let approvalsRefreshTimer = null;
function scheduleApprovalsRefresh(delay = 180) {
  if (approvalsRefreshTimer) clearTimeout(approvalsRefreshTimer);
  approvalsRefreshTimer = setTimeout(() => {
    approvalsRefreshTimer = null;
    if (S.apvOpen) loadApprovals().catch(() => {});
  }, delay);
}

async function openApprovalCenter(approvalId = null) {
  S.apvOpen = true;
  S.apvFocusId = approvalId || null;
  openModalFocus($("approvalOverlay"), $("approvalClose"));
  $("approvalBody").innerHTML = '<div class="apv-empty">加载中…</div>';
  await loadApprovals();
}

function closeApprovalCenter() {
  S.apvOpen = false;
  S.apvFocusId = null;
  closeModalFocus($("approvalOverlay"));
}

async function loadApprovals() {
  if (S.apvLoading) return;
  S.apvLoading = true;
  try {
    S.apvData = await api("/api/workbench/approvals");
    renderApprovalCenter();
    if (S.wb) updateWorkbenchBadges(S.wb);
  } catch (e) {
    $("approvalBody").innerHTML = `<div class="apv-empty">读取审批失败：${esc(e.message)}</div>`;
  } finally {
    S.apvLoading = false;
  }
}

function approvalMethodLabel(m) {
  return { confirm: "确认", select: "选择", input: "输入", editor: "编辑" }[m] || m || "审批";
}

function pendingApprovalHtml(a) {
  const expires = a.expiresAt ? `到期 ${new Date(a.expiresAt).toLocaleTimeString("zh-CN", { hour12: false })}` : "";
  const policy = a.policy ? `已记录策略：${a.policy.decision === "allow" ? "总是允许" : "总是拒绝"}（仅记录，不会自动回包）` : "";
  let body = "";
  if (a.message) body += `<div class="apv-msg">${esc(a.message)}</div>`;
  if (a.options?.length) {
    body += `<div class="apv-options">` + a.options.map((o) => `<span class="apv-option">${esc(o)}</span>`).join("") + `</div>`;
  }
  if (policy) body += `<div class="apv-policy">${esc(policy)}</div>`;
  let controls = "";
  if (a.method === "confirm") {
    controls = `<div class="apv-actions">
      <button class="btn" data-apv-act="confirm-yes" data-id="${esc(a.id)}">允许</button>
      <button class="btn" data-apv-act="confirm-no" data-id="${esc(a.id)}">拒绝</button>
      <button class="btn ghost" data-apv-act="cancel" data-id="${esc(a.id)}">取消</button>
    </div>`;
  } else if (a.method === "select") {
    controls = `<div class="apv-actions">` + (a.options || []).map((o) =>
      `<button class="btn" data-apv-act="select" data-id="${esc(a.id)}" data-value="${esc(o)}">${esc(o)}</button>`
    ).join("") + `<button class="btn ghost" data-apv-act="cancel" data-id="${esc(a.id)}">取消</button></div>`;
  } else if (a.method === "input" || a.method === "editor") {
    controls = `<textarea class="apv-input" data-apv-input="${esc(a.id)}" placeholder="${esc(a.placeholder || "")}">${esc(a.prefill ?? "")}</textarea>
      <div class="apv-actions">
        <button class="btn" data-apv-act="submit" data-id="${esc(a.id)}">提交</button>
        <button class="btn ghost" data-apv-act="cancel" data-id="${esc(a.id)}">取消</button>
      </div>`;
  }
  const canRemember = a.approvalKey;
  const saveBtns = canRemember ? `<span class="apv-save">
      <button class="btn ghost" data-apv-act="policy-allow" data-id="${esc(a.id)}" title="只记入 permissions.json，不会自动回包">记为总是允许</button>
      <button class="btn ghost" data-apv-act="policy-deny" data-id="${esc(a.id)}" title="只记入 permissions.json，不会自动回包">记为总是拒绝</button>
    </span>` : "";
  return `<div class="apv-item" data-apv-item="${esc(a.id)}">
    <div class="apv-head">
      <span class="apv-method">${esc(approvalMethodLabel(a.method))}</span>
      <b>${esc(a.title || "pi 需要你的确认")}</b>
      <span class="apv-meta">${a.project ? esc(a.project) + " · " : ""}${expires}</span>
    </div>
    ${body}
    ${controls}
    <div class="apv-actions" style="margin-top:${controls ? 6 : 0}px">${saveBtns}</div>
  </div>`;
}

function renderApprovalCenter() {
  const data = S.apvData || { pending: [], history: [], policies: [] };
  const pending = data.pending || [];
  const history = (data.history || []).slice(-12).reverse();
  const rules = data.policies || [];
  let html = "";
  if (!pending.length) {
    html += '<div class="apv-empty">当前没有待处理的审批</div>';
  } else {
    html += pending.map(pendingApprovalHtml).join("");
  }
  if (history.length) {
    html += `<div class="apv-section-title">最近历史</div><div class="apv-history">` + history.map((a) =>
      `<div class="apv-history-row">
        <span class="apv-status ${esc(a.status || "")}">${esc(a.status === "answered" ? "已处理" : a.status === "cancelled" ? "已取消" : a.status === "expired" ? "已过期" : a.status || "")}</span>
        <span class="t">${esc(a.title || a.message || a.method || "")}</span>
        <span>${a.resolvedAt ? new Date(a.resolvedAt).toLocaleTimeString("zh-CN", { hour12: false }) : ""}</span>
      </div>`
    ).join("") + `</div>`;
  }
  html += `<div class="apv-section-title">策略记录 <span class="muted">${esc(data.permissionsFile || "")}</span></div>`;
  if (!rules.length) {
    html += `<div class="chg-note">还没有记录任何策略。策略仅作提示，不会自动回应 pi。</div>`;
  } else {
    html += rules.map((r) =>
      `<div class="apv-rule">
        <span class="apv-status ${r.decision === "allow" ? "answered" : "cancelled"}">${r.decision === "allow" ? "总是允许" : "总是拒绝"}</span>
        <span class="t" title="${esc(r.key)}">${esc(r.title || r.method || "审批")}${r.cwd ? ` · ${esc(r.cwd)}` : ""}</span>
        <span class="k">${esc(r.approvalKey || "")}</span>
        <button class="chg-btn danger" data-apv-act="policy-remove" data-key="${esc(r.key)}">删除</button>
      </div>`
    ).join("");
  }
  $("approvalBody").innerHTML = html;
  $("approvalHint").textContent = `${pending.length} 项待确认 · 历史 ${(data.history || []).length} 条`;
  if (S.apvFocusId) {
    const item = $("approvalBody").querySelector(`[data-apv-item="${cssEscape(S.apvFocusId)}"]`);
    if (item) { item.scrollIntoView({ block: "nearest" }); item.style.outline = "1px solid var(--warn)"; }
    S.apvFocusId = null;
  }
}

function findPendingApproval(id) {
  const lists = [S.apvData?.pending || [], S.wb?.approvals?.pending || []];
  for (const list of lists) {
    const hit = list.find((a) => String(a.id) === String(id));
    if (hit) return hit;
  }
  return null;
}

async function handleApprovalCenterClick(e) {
  const btn = e.target.closest("[data-apv-act]");
  if (!btn) return;
  const act = btn.dataset.apvAct;
  const id = btn.dataset.id;
  if (act === "policy-remove") {
    try {
      await api("/api/workbench/permissions", { method: "POST", body: { remove: true, key: btn.dataset.key } });
      toast("已删除策略记录");
      await loadApprovals();
    } catch (err) { toast(err.message, true); }
    return;
  }
  if (act === "policy-allow" || act === "policy-deny") {
    const a = findPendingApproval(id);
    if (!a) return toast("这条审批已结束", true);
    try {
      await api("/api/workbench/permissions", {
        method: "POST",
        body: {
          cwd: a.cwd || null,
          approvalKey: a.approvalKey,
          method: a.method,
          title: a.title || a.message || "",
          decision: act === "policy-allow" ? "allow" : "deny",
        },
      });
      toast("已记入策略（仅记录，不会自动回包）");
      await loadApprovals();
    } catch (err) { toast(err.message, true); }
    return;
  }
  if (!id) return;
  let payload = null;
  if (act === "confirm-yes") payload = { confirmed: true };
  else if (act === "confirm-no") payload = { confirmed: false };
  else if (act === "cancel") payload = { cancelled: true };
  else if (act === "select") payload = { value: btn.dataset.value ?? "" };
  else if (act === "submit") {
    const ta = $("approvalBody").querySelector(`[data-apv-input="${CSS.escape(String(id))}"]`);
    payload = { value: ta ? ta.value : "" };
  }
  if (!payload) return;
  const ok = await respondApproval(id, payload);
  if (ok) await loadApprovals();
}

// 审批弹窗里点按钮 / 回车提交


// ---------------- 附件 ----------------
const MAX_TEXT = 300 * 1024;
// F-10: 前后端统一的附件预算
const ATTACH_LIMITS = { files: 12, images: 8, bytes: 24 * 1024 * 1024 };

function attachmentsBytes(list = S.attachments) {
  return list.reduce((n, a) => n + (Number(a.size) || 0), 0);
}

function readAttachment(file) {
  return new Promise((resolve) => {
    const isImage = /^image\//.test(file.type) && file.size < 12 * 1024 * 1024;
    const reader = new FileReader();
    if (isImage) {
      reader.onload = () => resolve({ name: file.name, size: file.size, kind: "image", mime: file.type, dataUrl: String(reader.result) });
      reader.onerror = () => resolve({ name: file.name, size: file.size, kind: "binary" });
      reader.readAsDataURL(file);
    } else if (file.size <= MAX_TEXT) {
      reader.onload = () => resolve({ name: file.name, size: file.size, kind: "text", text: String(reader.result) });
      reader.onerror = () => resolve({ name: file.name, size: file.size, kind: "binary" });
      reader.readAsText(file);
    } else {
      resolve({ name: file.name, size: file.size, kind: "binary" });
    }
  });
}

function renderAttachments() {
  const box = $("attachments");
  box.innerHTML = "";
  S.attachments.forEach((a, i) => {
    const node = el("div", "att");
    if (a.path) node.classList.add("has-path");
    node.title = `${a.kind === "image" ? "点击查看大图" : "点击在右侧查看"}${a.path ? " · " + a.path : ""}`;
    if (a.kind === "image" && a.dataUrl) {
      const img = el("img");
      img.src = a.dataUrl;
      node.appendChild(img);
    }
    const meta = el("div", "att-meta");
    meta.appendChild(el("div", "att-name", a.name));
    meta.appendChild(el("div", "att-size", `${fmtSize(a.size)}${a.kind === "binary" ? " · 路径引用" : ""}`));
    if (a.path) {
      const pth = el("div", "att-path", a.path);
      pth.title = "点击在资源管理器中显示";
      meta.appendChild(pth);
    }
    node.appendChild(meta);
    const x = el("button", "att-x", "✕");
    x.title = "移除附件";
    x.onclick = (e) => {
      e.stopPropagation();
      S.attachments.splice(i, 1);
      renderAttachments();
      updateSendBtn();
    };
    node.appendChild(x);
    node.onclick = (e) => {
      if (e.target.closest(".att-x")) return;
      if (e.target.closest(".att-path") && a.path) { openInExplorer(a.path); return; }
      openAttachment(a);
    };
    box.appendChild(node);
  });
  updateSendBtn();
}

async function addFiles(fileList) {
  const files = [...(fileList || [])];
  if (!files.length) return 0;
  let added = 0;
  let blocked = "";
  for (const f of files) {
    if (S.attachments.length >= ATTACH_LIMITS.files) {
      blocked = `附件最多 ${ATTACH_LIMITS.files} 个`;
      break;
    }
    const isImg = /^image\//.test(f.type || "");
    if (isImg && S.attachments.filter((a) => a.kind === "image").length >= ATTACH_LIMITS.images) {
      blocked = `图片最多 ${ATTACH_LIMITS.images} 张`;
      break;
    }
    if (attachmentsBytes() + (Number(f.size) || 0) > ATTACH_LIMITS.bytes) {
      blocked = `附件总大小超过 ${Math.round(ATTACH_LIMITS.bytes / 1024 / 1024)}MB 上限`;
      break;
    }
    const a = await readAttachment(f);
    a.id = Math.random().toString(36).slice(2);
    S.attachments.push(a);
    added++;
  }
  renderAttachments();
  if (blocked) toast(`${blocked}（已添加 ${added} 个）`, true);
  return added;
}

// ---------------- v1.4 路径附件 / 拖拽 / 系统集成 ----------------
async function openInExplorer(path) {
  try {
    await api("/api/open-in-explorer", { method: "POST", body: { path } });
    toast("已在资源管理器中显示");
  } catch (e) { toast(e.message || String(e), true); }
}
async function openTerminal(path = S.wsRoot) {
  try {
    await api("/api/workspace/open-terminal", { method: "POST", body: { path } });
    toast("已在 Windows Terminal 打开工作区");
  } catch (e) { toast(e.message || String(e), true); }
}
async function copyPathInfo(path, kind = "wsl") {
  if (!path) return;
  try {
    const r = await api("/api/path/convert", { method: "POST", body: { path } });
    copyText(kind === "win" ? r.win : r.wsl, kind === "win" ? "Windows 路径已复制" : "WSL 路径已复制");
  } catch (e) { toast(e.message || String(e), true); }
}

/** 服务端 attach-path 结果 → 前端附件对象 */
function attachmentFromServer(att) {
  return {
    ...att,
    id: Math.random().toString(36).slice(2),
  };
}

/** 把真实路径添加为附件；遇到目录会收集起来交给调用方处理 */
async function addPathsAsAttachments(paths, { silent = false } = {}) {
  const list = (Array.isArray(paths) ? paths : [paths]).map((p) => {
    if (typeof p === "string") return p;
    return p?.pywebviewFullPath || p?.path || p?.name || "";
  }).filter(Boolean);
  const res = { added: 0, dirs: [], errors: [] };
  for (const p of list.slice(0, ATTACH_LIMITS.files)) {
    if (S.attachments.length >= ATTACH_LIMITS.files) { res.errors.push(`附件最多 ${ATTACH_LIMITS.files} 个`); break; }
    try {
      const r = await api("/api/file/attach-path", { method: "POST", body: { path: p } });
      if (r.dir) { res.dirs.push(r); continue; }
      if (r.ok && r.att) {
        if (r.att.path && S.attachments.some((x) => x.path === r.att.path && x.name === r.att.name)) continue;
        if (r.att.kind === "image" && S.attachments.filter((a) => a.kind === "image").length >= ATTACH_LIMITS.images) {
          res.errors.push(`图片最多 ${ATTACH_LIMITS.images} 张`); break;
        }
        if (attachmentsBytes() + (Number(r.att.size) || 0) > ATTACH_LIMITS.bytes) {
          res.errors.push(`附件总大小超过 ${Math.round(ATTACH_LIMITS.bytes / 1024 / 1024)}MB 上限`); break;
        }
        S.attachments.push(attachmentFromServer(r.att));
        res.added++;
      }
    } catch (e) {
      res.errors.push(e.message || String(e));
    }
  }
  renderAttachments();
  if (!silent && res.errors.length) toast(res.errors[0], true);
  return res;
}

/** 拖入窗口外部文件（壳层 pywebview DOM drop 拿到真实路径后调用） */
async function handleShellDrop(paths) {
  if (S.gateShown) return;
  const pt = window.__lastDropPoint;
  const overWs = !!(pt && pt.overWorkspace && Date.now() - (pt.at || 0) < 2000);
  if (overWs) { await handleWorkspaceDropPaths(paths); return; }
  const res = await addPathsAsAttachments(paths);
  if (res.dirs.length) {
    if (!res.added && res.dirs.length === 1) {
      const ok = await switchWorkspace(res.dirs[0].wsl);
      if (ok) toast(`已切换到 ${res.dirs[0].name || res.dirs[0].wsl}`);
    } else if (!res.added && res.dirs.length > 1) {
      toast("一次只能拖入一个文件夹来切换工作区", true);
    } else {
      toast("已添加文件；文件夹请单独拖入以切换工作区");
    }
  } else if (res.added) {
    toast(`已添加 ${res.added} 个附件`);
  }
}

/** 拖到右侧工作区面板：工作区内文件直接打开；外部文件询问是否复制进来 */
async function handleWorkspaceDropPaths(paths) {
  const list = (Array.isArray(paths) ? paths : [paths]).map((p) => (typeof p === "string" ? p : p?.pywebviewFullPath || p?.path || "")).filter(Boolean);
  if (!list.length) return;
  const root = normPath(wsRootPath());
  const external = [];
  let opened = 0;
  for (const raw of list.slice(0, 20)) {
    try {
      const info = await api("/api/path/convert", { method: "POST", body: { path: raw } });
      if (!info.exists) { toast(`路径不存在：${raw}`, true); continue; }
      if (info.isDir) { toast("目录请拖到窗口空白处或顶部工作区，以切换工作区", true); continue; }
      const wsl = normPath(info.wsl);
      if (root && (wsl === root || wsl.startsWith(root + "/"))) {
        const rel = wsl.slice(root.length + 1);
        if (rel && !opened) { openFile(rel); opened++; }
      } else {
        external.push({ abs: wsl, name: info.name || wsl.split("/").pop() });
      }
    } catch (e) { toast(e.message || String(e), true); }
  }
  if (!external.length) return;
  const names = external.map((x) => x.name).slice(0, 4).join("、") + (external.length > 4 ? ` 等 ${external.length} 个文件` : "");
  const copyOk = await appConfirm({
    title: "复制到当前工作区",
    message: `把 ${names} 复制到当前工作区根目录？`,
    detail: "不会覆盖同名文件（重名自动加序号）。",
    confirmText: "复制",
  });
  if (!copyOk) return;
  try {
    toast("正在复制文件…");
    const r = await api("/api/workspace/copy-in", { method: "POST", body: { paths: external.map((x) => x.abs) } });
    const copied = r.copied || [];
    if (copied.length) {
      toast(`已复制 ${copied.length} 个文件到当前工作区`);
      if (copied[0]?.rel) openFile(copied[0].rel);
      await refreshTreeDir("");
      S.wsTree = new Map();
      S.wsTreeOpen = new Set();
      loadTree("", true).catch(() => {});
    } else {
      toast("没有文件被复制", true);
    }
  } catch (e) { toast(e.message || String(e), true); }
}

function buildOutgoing(text) {
  const images = S.attachments
    .filter((a) => a.kind === "image" && a.dataUrl)
    .map((a) => ({ data: a.dataUrl.split(",")[1], mimeType: a.mime }));
  const textFiles = S.attachments.filter((a) => a.kind === "text");
  const skipped = S.attachments.filter((a) => a.kind === "binary");

  let msg = text;
  if (textFiles.length) {
    msg += "\n\n" + textFiles.map((f) => `附件：${f.name}${f.path ? `\n路径：${f.path}` : ""}\n\`\`\`\n${f.text.slice(0, MAX_TEXT)}\n\`\`\``).join("\n\n");
  }
  if (skipped.length) {
    msg += "\n\n（无法读取内容的附件：" + skipped.map((f) => f.path ? `${f.name} @ ${f.path}` : f.name).join("、") + "）";
  }
  return { message: msg, images, count: S.attachments.length };
}

// ---------------- 发送 ----------------
/** F-02: 失败回滚 —— 恢复输入、附件、草稿 */
function restoreComposer({ rawValue, files, key, prevDraft }) {
  const input = $("input");
  if (input) { input.value = rawValue; autoGrow(); }
  S.attachments = [...files];
  renderAttachments();
  if (String(rawValue || "").trim()) S.drafts.set(key, rawValue);
  else if (prevDraft != null) S.drafts.set(key, prevDraft);
  else S.drafts.delete(key);
  updateSendBtn();
  refreshBusyUi();
}

async function send() {
  const input = $("input");
  const rawValue = input.value;
  const text = rawValue.trim();
  if (!text && !S.attachments.length) return;

  // 切换还没落定就发，会发到上一个会话里去
  if (S.switching && S.switchPromise) {
    try { await S.switchPromise; } catch {}
  }

  const key = draftKey();
  const prevDraft = S.drafts.get(key);
  const sentFiles = [...S.attachments];
  const out = buildOutgoing(text);
  const clearComposer = () => {
    input.value = ""; autoGrow();
    S.drafts.delete(key);
    S.attachments = []; renderAttachments();
  };

  if (S.streaming) {
    clearComposer();
    try {
      const r = await api("/api/steer", { method: "POST", body: { message: out.message, images: out.images } });
      if (r?.disposition === "handled") toast("已由扩展处理");
      else { addPendingSteer(text, sentFiles); toast("已插话，pi 做完当前动作后接手"); }
    } catch (e) {
      restoreComposer({ rawValue, files: sentFiles, key, prevDraft });
      toast(e.message, true);
    }
    return;
  }

  clearComposer();

  const root = buildUserMessageEl({ text, files: sentFiles });
  // 打标记：pi 回放的 message_start(user) 只认领这条，不再重复插入
  root.dataset.localUser = "1";
  S.msgsEl.appendChild(root);
  // 本会话有新内容了，缓存作废（切回来时重新拉）
  dropHistoryCache();
  scrollBottom(true);

  S.streaming = true;
  S.currentTurn = null;
  updateSendBtn();
  refreshBusyUi();
  const optimisticTurn = startTurn();

  try {
    await api("/api/prompt", { method: "POST", body: { message: out.message, images: out.images } });

    // 新会话的第一条消息 → 生成一次标题（后续不更新）
    if (S.needTitle) {
      S.needTitle = false;
      api("/api/session/title", { method: "POST", body: { text } })
        .then(() => scheduleLoadSessions(800))
        .catch(() => {});
    }
  } catch (e) {
    // 失败回滚：移除乐观气泡和空 assistant 回合，恢复输入 / 附件 / 草稿
    try { finishTurn(optimisticTurn); } catch {}
    try { optimisticTurn?.root?.remove(); } catch {}
    try { root.remove(); } catch {}
    if (S.currentTurn === optimisticTurn) S.currentTurn = null;
    S.streaming = false;
    restoreComposer({ rawValue, files: sentFiles, key, prevDraft });
    toast(e.message, true);
  }
}

async function abort() {
  try { await api("/api/abort", { method: "POST", body: {} }); toast("已请求停止"); }
  catch (e) { toast(e.message, true); }
}

function autoGrow() {
  const t = $("input");
  t.style.height = "auto";
  t.style.height = Math.min(t.scrollHeight, 220) + "px";
}

// ---------------- 会话 ----------------
function allSessionsFlat() {
  const out = [];
  for (const g of S.sessions || []) for (const x of g.sessions || []) out.push(x);
  return out;
}

function findSessionById(id) {
  return allSessionsFlat().find((x) => String(x.id) === String(id)) || null;
}

function findSessionByPath(path) {
  return allSessionsFlat().find((x) => x.path === path) || null;
}

function isSessionActive(s) {
  if (!s) return false;
  if (S.activePath && s.path === S.activePath) return true;
  if (S.currentSessionId && String(s.id) === String(S.currentSessionId)) return true;
  return false;
}

function sessionStatusOf(s) {
  const st = S.sessionStates?.[s.id];
  if (!st) return null;
  const pending = Number(st.pendingApprovals) || 0;
  const active = isSessionActive(s);
  if (pending > 0 || st.status === "waiting") {
    return { key: "waiting", label: active ? (pending > 1 ? `待审批 ${pending}` : "待审批") : "后台待审批", title: "等待你的确认" };
  }
  if (st.status === "running" || st.status === "retrying") {
    return { key: "running", label: st.status === "retrying" ? "重试中" : (active ? "运行中" : "后台运行中"), title: active ? "本轮任务进行中" : "后台会话正在运行" };
  }
  if (st.status === "failed") return { key: "error", label: active ? "失败" : "后台失败", title: st.error || "本轮任务失败" };
  if (st.status === "interrupted") return { key: "error", label: "已中断", title: st.error || "服务重启，运行中断" };
  if (st.status === "aborted") return { key: "stopped", label: "已停止", title: "已手动停止" };
  return null;
}

function renderSessionItem(s) {
  const b = el("div", "session-item");
  if (isSessionActive(s)) b.classList.add("active");
  if (s.pinned) b.classList.add("pinned");
  if (s.archived) b.classList.add("archived");

  const titleRow = el("div", "sess-title-row");
  if (s.pinned) {
    const pin = el("span", "pin-mark");
    pin.innerHTML = ico("pin", "sm");
    pin.title = "已置顶";
    titleRow.appendChild(pin);
  }
  const t = el("span", "t", s.title);
  t.title = s.path;
  titleRow.appendChild(t);
  if (s.archived) titleRow.appendChild(el("span", "arch-mark", "已归档"));
  const st = sessionStatusOf(s);
  if (st) {
    const badge = el("span", "sess-badge " + st.key, st.label);
    badge.title = st.title || st.label;
    titleRow.appendChild(badge);
  }
  b.appendChild(titleRow);
  b.appendChild(el("span", "m", `${fmtTime(s.updatedAt)} · ${s.userCount + s.assistantCount} 条`));
  b.title = s.path;
  b.onclick = () => openSession(s.path);
  b.oncontextmenu = (e) => { e.preventDefault(); openSessMenu(e.clientX, e.clientY, s); };

  if (S.managing) {
    // 管理入口压成单个「更多」按钮（原 5 个按钮排一排太占宽度，标题被挤成省略号）
    const acts = el("div", "session-actions");
    const btn = el("button", "session-act session-manage-btn");
    btn.type = "button";
    btn.innerHTML = ico("more", "sm");
    btn.title = "管理此对话（重命名 / 置顶 / 导出 / 归档 / 删除）";
    btn.setAttribute("aria-label", "管理此对话");
    btn.onclick = (e) => {
      e.stopPropagation();
      const r = btn.getBoundingClientRect();
      openSessMenu(r.left, r.bottom + 4, s);
    };
    acts.appendChild(btn);
    b.appendChild(acts);
  }
  return b;
}

function renderSessions(groups, filter = "") {
  const box = $("sessions");
  if (!box) return;
  box.innerHTML = "";
  const q = (filter || "").trim().toLowerCase();
  const onlyCurrent = !!S.onlyCurrent;
  const currentWs = normPath(S.currentWorkspace || S.wsRoot || "");
  let shown = 0;
  let archivedCount = 0;

  // 当前会话所在组自动展开（仅在活动会话变化时触发，避免覆盖用户手动折叠）
  const activeSig = S.activePath || S.currentSessionId || "";
  if (activeSig && S._autoExpandActiveKey !== activeSig) {
    S._autoExpandActiveKey = activeSig;
    const activeGroup = (groups || []).find((g) => (g.sessions || []).some(isSessionActive));
    if (activeGroup) {
      const k = activeGroup.cwd || activeGroup.project || "";
      if (S.collapsedGroups.delete(k)) lsSet("pi.sess.collapsed", [...S.collapsedGroups]);
    }
  }

  for (const g of groups || []) {
    const all = g.sessions || [];
    for (const s of all) if (s.archived) archivedCount++;
    if (onlyCurrent && !g.isCurrent && !(currentWs && normPath(g.cwd || "") === currentWs)) continue;

    const items = all.filter((s) => {
      if (s.archived && !S.showArchived) return false;
      if (!q) return true;
      return String(s.title || "").toLowerCase().includes(q)
        || String(s.project || "").toLowerCase().includes(q)
        || String(s.cwd || "").toLowerCase().includes(q)
        || String(s.path || "").toLowerCase().includes(q);
    });
    if (!items.length) continue;
    shown += items.length;

    const key = g.cwd || g.project || "";
    const hasActive = all.some(isSessionActive);
    const collapsed = S.collapsedGroups.has(key) && !q;

    const head = el("div", "group-head" + (collapsed ? " collapsed" : "") + (g.isCurrent ? " is-current" : ""));
    head.dataset.group = key;
    head.appendChild(el("span", "g-caret", "▾"));
    head.appendChild(el("span", "g-name", g.project || g.cwd || "未命名"));
    if (g.isCurrent) head.appendChild(el("span", "g-cur-tag", "当前"));
    head.appendChild(el("span", "g-count", String(g.total ?? all.length)));
    if (q) head.appendChild(el("span", "g-hit", `命中 ${items.length}`));
    if (g.state && g.state !== "idle") {
      const dot = el("span", "g-state " + g.state);
      dot.title = g.state === "waiting" ? "有待审批" : g.state === "running" ? "运行中" : "有失败任务";
      head.appendChild(dot);
    }
    if (S.managing) {
      const mb = el("button", "group-act group-manage-ws");
      mb.type = "button";
      mb.innerHTML = ico("more", "sm");
      mb.title = "管理工作区（切换 / 复制路径 / 移除并清理对话）";
      mb.setAttribute("aria-label", "管理工作区");
      mb.onclick = (e) => {
        e.stopPropagation();
        const r = mb.getBoundingClientRect();
        openWsManageMenu(r.left, r.bottom + 4, g);
      };
      head.appendChild(mb);
    }
    const tips = [g.cwd || ""];
    if (g.mergedFrom && g.mergedFrom.length) tips.push("归并子目录：" + g.mergedFrom.join("、"));
    if (typeof g.total === "number" && g.total > all.length) tips.push(`共 ${g.total} 个会话`);
    head.title = tips.filter(Boolean).join("\n");
    head.onclick = () => {
      if (q) return; // 搜索时自动展开命中组
      if (S.collapsedGroups.has(key)) S.collapsedGroups.delete(key);
      else S.collapsedGroups.add(key);
      lsSet("pi.sess.collapsed", [...S.collapsedGroups]);
      renderSessions(S.sessions, $("search").value);
    };
    box.appendChild(head);

    if (collapsed) continue;

    const limit = Math.max(8, S.groupLimits.get(key) || 8);
    const visible = items.filter((s, i) => i < limit || isSessionActive(s));
    for (const s of visible) box.appendChild(renderSessionItem(s));
    if (items.length > visible.length) {
      const more = el("button", "show-more", `显示更多（剩 ${items.length - visible.length} 条）`);
      more.type = "button";
      more.onclick = (e) => {
        e.stopPropagation();
        S.groupLimits.set(key, Math.min(items.length, limit + 30));
        renderSessions(S.sessions, $("search").value);
      };
      box.appendChild(more);
    }
  }

  if (archivedCount === 0 && S.showArchived) S.showArchived = false;
  if (!shown) {
    box.appendChild(el("div", "group-label", q ? "没有匹配的会话"
      : (onlyCurrent ? "当前工作区还没有会话"
        : (archivedCount && !S.showArchived ? `还没有会话（有 ${archivedCount} 个已归档，点归档图标查看）` : "还没有会话"))));
  }
  const ab = $("archivedToggle");
  if (ab) {
    ab.hidden = archivedCount === 0;
    ab.classList.toggle("on", S.showArchived);
    ab.title = S.showArchived ? "隐藏已归档会话" : `查看已归档会话（${archivedCount} 个，不删除）`;
    ab.setAttribute("aria-pressed", S.showArchived ? "true" : "false");
    const cnt = $("archCount");
    if (cnt) cnt.textContent = String(archivedCount);
  }
  const banner = $("archivedBanner");
  if (banner) banner.hidden = !(S.showArchived && archivedCount > 0);
  const oc = $("onlyCurrentToggle");
  if (oc) {
    oc.classList.toggle("on", onlyCurrent);
    oc.title = onlyCurrent ? "显示全部工作区会话" : "只看当前工作区会话";
  }
  if (S.scrollActiveOnRender) {
    S.scrollActiveOnRender = false;
    requestAnimationFrame(() => {
      const a = box.querySelector(".session-item.active");
      if (a) { try { a.scrollIntoView({ block: "nearest" }); } catch {} }
    });
  }
}

/** 工作台会话运行状态变化 → 侧栏徽章 / 后台任务通知 */
function applySessionStates(states) {
  const next = states && typeof states === "object" ? states : {};
  const prev = S.wbSessionPrev || {};
  if (S.wbInited) {
    for (const [sid, cur] of Object.entries(next)) {
      const old = prev[sid];
      if (!old) continue;
      const wasActive = ["running", "waiting", "retrying"].includes(old.status);
      const nowEnd = ["done", "failed", "aborted", "interrupted"].includes(cur.status);
      if (!wasActive || !nowEnd) continue;
      // 当前会话的完成通知由 handleWorkbenchNotifications 处理，这里只报后台会话
      if (String(sid) === String(S.wb?.session?.id || "")) continue;
      const sess = findSessionById(sid);
      if (!sess) continue;
      const title = cur.status === "done" ? "后台任务完成" : (cur.status === "aborted" ? "后台任务已中止" : "后台任务失败");
      const body = `${sess.title}${cur.error ? " · " + cur.error : ""}`;
      showSystemNotification({
        key: `bg:${sid}:${cur.runId || ""}:${cur.status}`,
        title,
        body,
        tag: `pi-bg-${sid}`,
        onClick: () => focusSessionForNotification(sess.path),
      });
    }
  }
  S.wbSessionPrev = JSON.parse(JSON.stringify(next));
  S.sessionStates = next;
  const sig = JSON.stringify(next);
  if (sig !== S._sessionStatesSig) {
    S._sessionStatesSig = sig;
    renderSessions(S.sessions, $("search").value);
  }
  updateContinueBar();
}

function closeSessMenu() {
  const m = $("sessMenu");
  if (m) m.hidden = true;
  S.sessMenuTarget = null;
}

function openWsManageMenu(x, y, g) {
  const m = $("sessMenu");
  if (!m || !g) return;
  S.sessMenuTarget = null;
  m.innerHTML = "";
  const add = (text, fn, { danger = false, disabled = false, title = "" } = {}) => {
    const b = el("button", "sess-menu-item" + (danger ? " danger" : ""), text);
    b.type = "button";
    b.disabled = !!disabled;
    if (title) b.title = title;
    b.onclick = (e) => {
      e.stopPropagation();
      if (b.disabled) return;
      closeSessMenu();
      fn();
    };
    m.appendChild(b);
  };
  const busy = isBusy() || S.wsBusy;
  add(g.isCurrent ? "当前工作区" : "切换到此工作区", () => switchWorkspace(g.cwd), {
    disabled: g.isCurrent || busy,
    title: g.isCurrent ? "已经是当前工作区" : (busy ? "任务运行中，暂不能切换工作区" : ""),
  });
  add("打开工作区面板", async () => {
    if (!g.isCurrent) {
      const ok = await switchWorkspace(g.cwd);
      if (!ok) return;
    }
    openWorkspacePanel();
  }, { disabled: busy, title: busy ? "任务运行中，暂不能切换工作区" : "" });
  add("复制 WSL 路径", () => copyPathInfo(g.cwd, "wsl"));
  add("复制 Windows 路径", () => copyPathInfo(g.cwd, "win"));
  add("在资源管理器中打开", () => openInExplorer(g.cwd));
  add("在 Windows Terminal 打开", () => openTerminal(g.cwd));
  m.appendChild(el("div", "sess-menu-sep"));
  const total = Number(g.total ?? (g.sessions || []).length) || 0;
  add(`移除工作区并清理对话（${total} 条）…`, () => deleteWorkspaceGroup(g), {
    danger: true,
    disabled: g.isCurrent || busy,
    title: g.isCurrent ? "当前工作区正在使用，请先切换到其他工作区" : (busy ? "任务运行中，暂不能删除工作区" : ""),
  });
  m.hidden = false;
  const rect = m.getBoundingClientRect();
  const vw = window.innerWidth || 1200;
  const vh = window.innerHeight || 800;
  m.style.left = Math.max(4, Math.min(x, vw - rect.width - 6)) + "px";
  m.style.top = Math.max(4, Math.min(y, vh - rect.height - 6)) + "px";
}

async function deleteWorkspaceGroup(g) {
  if (!g || !g.cwd) return;
  if (g.isCurrent) return toast("当前工作区正在使用，请先切换到其他工作区后再删除", true);
  if (isBusy()) return toast("当前有任务在运行，暂不能删除工作区", true);
  const total = Number(g.total ?? (g.sessions || []).length) || 0;
  const name = g.project || g.cwd;
  const ok = await appConfirm({
    title: "移除工作区并清理对话",
    message: `从左侧栏移除工作区「${name}」并删除其中的对话？`,
    detail: `仅删除该工作区内（含子目录）的 ${total} 条对话记录；不会删除任何文件夹或项目文件。`,
    path: g.cwd,
    confirmText: "删除对话并移除",
    danger: true,
  });
  if (!ok) return;
  try {
    toast("正在删除工作区…");
    const r = await api("/api/workspace/delete", { method: "POST", body: { cwd: g.cwd } });
    toast(`已删除工作区，清理 ${r.deletedSessions} 条对话`);
    if (S.collapsedGroups.delete(g.cwd)) lsSet("pi.sess.collapsed", [...S.collapsedGroups]);
    S.groupLimits.delete(g.cwd);
    await loadSessions().catch(() => {});
    await loadWorkspace().catch(() => {});
    renderSessions(S.sessions, $("search").value);
  } catch (e) {
    toast(e.message || String(e), true);
  }
}

function openSessMenu(x, y, s) {
  const m = $("sessMenu");
  if (!m) return;
  S.sessMenuTarget = s;
  m.innerHTML = "";
  const add = (text, fn, danger = false) => {
    const b = el("button", "sess-menu-item" + (danger ? " danger" : ""), text);
    b.onclick = (e) => {
      e.stopPropagation();
      closeSessMenu();
      fn();
    };
    m.appendChild(b);
  };
  add("重命名…", () => {
    const item = [...document.querySelectorAll(".session-item")].find((n) => n.title === s.path);
    startSessionRename(s, item?.querySelector(".t"));
  });
  add(s.pinned ? "取消置顶" : "置顶", () => updateSessionMeta(s.id, { pinned: !s.pinned }));
  add(s.archived ? "取消归档" : "归档", () => updateSessionMeta(s.id, { archived: !s.archived }));
  m.appendChild(el("div", "sess-menu-sep"));
  add("导出 Markdown", () => exportSession(s, "md"));
  add("导出 HTML", () => exportSession(s, "html"));
  add("复制为 Markdown", () => copySessionMarkdown(s));
  add("导出原始 jsonl", () => exportSession(s, "jsonl"));
  m.appendChild(el("div", "sess-menu-sep"));
  add("删除对话", () => deleteSession(s.path), true);
  m.hidden = false;
  const rect = m.getBoundingClientRect();
  const vw = window.innerWidth || 1200;
  const vh = window.innerHeight || 800;
  m.style.left = Math.max(4, Math.min(x, vw - rect.width - 6)) + "px";
  m.style.top = Math.max(4, Math.min(y, vh - rect.height - 6)) + "px";
}

function startSessionRename(s, titleEl) {
  if (!s || !titleEl) return;
  const input = document.createElement("input");
  input.type = "text";
  input.className = "sess-rename";
  input.value = s.title || "";
  input.maxLength = 80;
  input.title = "回车确认，Esc 取消";
  let done = false;
  const finish = async (commit) => {
    if (done) return;
    done = true;
    const val = input.value.trim();
    if (commit && val && val !== s.title) {
      await updateSessionMeta(s.id, { title: val });
    } else {
      renderSessions(S.sessions, $("search").value);
    }
  };
  input.addEventListener("click", (e) => e.stopPropagation());
  input.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter") { e.preventDefault(); finish(true); }
    else if (e.key === "Escape") { e.preventDefault(); finish(false); }
  });
  input.addEventListener("blur", () => finish(true));
  titleEl.replaceWith(input);
  input.focus();
  input.select();
}

async function updateSessionMeta(id, patch) {
  try {
    const data = await api("/api/sessions/meta", { method: "POST", body: { id, ...patch } });
    if (data.groups) S.sessions = data.groups;
    if (data.states) applySessionStates(data.states);
    S._sessionStatesSig = "";
    renderSessions(S.sessions, $("search").value);
    loadWorkspace().catch(() => {});
    if (typeof patch.title === "string") toast("已重命名");
    else if (typeof patch.pinned === "boolean") toast(patch.pinned ? "已置顶" : "已取消置顶");
    else if (typeof patch.archived === "boolean") toast(patch.archived ? "已归档" : "已取消归档");
  } catch (e) {
    toast(e.message, true);
    renderSessions(S.sessions, $("search").value);
  }
}

async function exportSession(s, format = "md") {
  if (!s) return;
  try {
    const r = await api("/api/sessions/export", { method: "POST", body: { path: s.path, format } });
    toast(`已导出：${r.path}`);
  } catch (e) {
    toast(e.message, true);
  }
}

async function copySessionMarkdown(s) {
  if (!s) return;
  try {
    const r = await api("/api/sessions/markdown", { method: "POST", body: { path: s.path } });
    await copyText(r.markdown || "", "会话 Markdown 已复制");
  } catch (e) { toast(e.message, true); }
}

async function loadSessions() {
  const data = await api("/api/sessions");
  S.sessions = data.groups || [];
  if (data.currentWorkspace) S.currentWorkspace = data.currentWorkspace;
  if (data.current?.sessionId) S.currentSessionId = data.current.sessionId;
  if (data.states) applySessionStates(data.states);
  renderSessions(S.sessions, $("search").value);
}

// 会话列表会在 pi 每次切会话/改标题时广播刷新，全量扫 sessions 目录很贵，做个防抖
let sessionsTimer = 0;
function scheduleLoadSessions(delay = 800) {
  clearTimeout(sessionsTimer);
  sessionsTimer = setTimeout(() => {
    if (S.switching) return scheduleLoadSessions(600);
    loadSessions().catch(() => {});
  }, delay);
}

function draftKey(path = S.activePath) { return path || "__new__"; }
function saveDraft(path = S.activePath) {
  const input = $("input");
  if (!input) return;
  const v = input.value;
  if (v && v.trim()) S.drafts.set(draftKey(path), v);
  else S.drafts.delete(draftKey(path));
}
function restoreDraft(path = S.activePath) {
  const input = $("input");
  if (!input) return;
  input.value = S.drafts.get(draftKey(path)) || "";
  autoGrow();
  updateSendBtn();
}

async function openSession(path) {
  if (S.switching) {
    // 连点多个会话：记住最后一次，等当前这趟切完再跟上
    S.pendingSwitch = path;
    return;
  }

  // 点击其他工作区的会话时，先把工作区切过去（会重启 pi 到该目录），再打开目标会话
  const target = findSessionByPath(path);
  const targetCwd = normPath(target?.cwd || "");
  const curWs = normPath(S.wsRoot || S.currentWorkspace || "");
  if (targetCwd && curWs && targetCwd !== curWs) {
    if (isBusy() || S.wsBusy) { toast("当前有任务在运行，暂不能切换工作区", true); return; }
    return switchWorkspace(targetCwd, { openPath: path });
  }

  if (path === S.activePath && !S.switching) return;

  const prev = S.activePath;
  const prevId = S.currentSessionId;
  saveDraft(prev);
  captureMsgScroll(prev);
  resetFind(false);
  S.switching = true;
  S.activePath = path;          // 先高亮，不等后端
  S.currentSessionId = findSessionByPath(path)?.id || null;
  S.needTitle = false;
  restoreDraft(path);
  renderSessions(S.sessions, $("search").value);
  updateContinueBar();

  const hit = S.historyCache.get(path);
  if (hit) { renderHistory(hit.messages); S.historyPath = path; }
  else showHistoryLoading();

  S.switchPromise = (async () => {
    const data = await api("/api/sessions/switch", { method: "POST", body: { path } });
    const messages = data.messages || [];
    // 缓存命中且内容没变就不重建 DOM，避免白闪一下
    if (!hit || hit.sig !== sigOf(messages)) renderHistory(messages);
    S.historyPath = path;
    cacheHistory(path, messages);
    refreshCtx(true);
    if (data.states) applySessionStates(data.states);
    updateContinueBar();
    toast("已切换会话");
  })()
    .catch((e) => {
      S.activePath = prev;
      S.currentSessionId = prevId;
      restoreDraft(prev);
      renderSessions(S.sessions, $("search").value);
      const back = prev && S.historyCache.get(prev);
      if (back) { renderHistory(back.messages); S.historyPath = prev; }
      else { renderHistory([]); S.historyPath = null; }
      toast(e.message, true);
    })
    .finally(() => {
      S.switching = false;
      S.switchPromise = null;
      const next = S.pendingSwitch;
      S.pendingSwitch = null;
      if (next && next !== S.activePath) openSession(next);
    });

  return S.switchPromise;
}

function toggleManage() {
  S.managing = !S.managing;
  $("app").classList.toggle("managing", S.managing);
  $("manageBtn").classList.toggle("on", S.managing);
  renderSessions(S.sessions, $("search").value);
  if (S.managing) toast("管理模式：会话右侧 ⋯ 管理对话，工作区标题右侧 ⋯ 管理/删除整个工作区");
}

async function deleteSession(path) {
  const ok = await appConfirm({
    title: "删除对话",
    message: "删除这个对话？",
    detail: "会话文件会一起删掉，不可恢复。",
    confirmText: "删除",
    danger: true,
  });
  if (!ok) return;
  try {
    await api(`/api/sessions?path=${encodeURIComponent(path)}`, { method: "DELETE" });
    toast("对话已删除");
    if (path === S.activePath) {
      S.activePath = null;
      await newChat();
    }
    await loadSessions();
  } catch (e) {
    toast(e.message, true);
  }
}

async function newChat() {
  try {
    if (S.switching && S.switchPromise) await S.switchPromise;
    saveDraft(S.activePath);
    captureMsgScroll(S.activePath);
    resetFind(false);
    await api("/api/sessions/new", { method: "POST", body: {} });
    S.activePath = null;
    S.currentSessionId = null;
    S.historyPath = null;
    S.needTitle = true;
    restoreDraft(null);
    renderHistory([]);
    renderSessions(S.sessions, $("search").value);
    updateContinueBar();
    toast("新对话已开始");
  } catch (e) { toast(e.message, true); }
}

// ---------------- 工作区（项目切换 / 文件树 / 全文搜索） ----------------
async function loadWorkspace() {
  try {
    const data = await api("/api/workspace");
    S.wsRoot = data.root || data.cwd || S.wsRoot || "";
    S.wsProjects = data.projects || [];
    S.wsBusy = !!data.busy;
    S.wsBranch = data.branch || "";
    if (!S.wsHistory.length || S.wsHistoryIdx < 0) {
      S.wsHistory = [normPath(S.wsRoot)];
      S.wsHistoryIdx = 0;
    }
    updateWsHistoryButtons();
    return data;
  } catch {
    return null;
  }
}

function recordWsHistory(root) {
  const p = normPath(root || "");
  if (!p) return;
  if (!S.wsHistory.length || S.wsHistoryIdx < 0) {
    S.wsHistory = [p];
    S.wsHistoryIdx = 0;
    updateWsHistoryButtons();
    return;
  }
  if (S.wsHistory[S.wsHistoryIdx] === p) { updateWsHistoryButtons(); return; }
  S.wsHistory = S.wsHistory.slice(0, S.wsHistoryIdx + 1);
  S.wsHistory.push(p);
  if (S.wsHistory.length > 30) S.wsHistory.shift();
  S.wsHistoryIdx = S.wsHistory.length - 1;
  updateWsHistoryButtons();
}

function updateWsHistoryButtons() {
  const busy = isBusy();
  const back = $("wsBackBtn");
  const fwd = $("wsForwardBtn");
  if (back) {
    back.disabled = busy || S.wsHistoryIdx <= 0;
    back.title = busy ? "任务运行中，暂不能切换工作区" : "上一个工作区";
  }
  if (fwd) {
    fwd.disabled = busy || S.wsHistoryIdx < 0 || S.wsHistoryIdx >= S.wsHistory.length - 1;
    fwd.title = busy ? "任务运行中，暂不能切换工作区" : "下一个工作区";
  }
}

async function navigateWsHistory(delta) {
  const nextIdx = S.wsHistoryIdx + delta;
  if (nextIdx < 0 || nextIdx >= S.wsHistory.length) return;
  if (isBusy()) { toast("当前有任务在运行，暂不能切换工作区", true); return; }
  const target = S.wsHistory[nextIdx];
  const ok = await switchWorkspace(target, { fromHistory: true, historyIndex: nextIdx });
  if (ok) {
    S.wsHistoryIdx = nextIdx;
    updateWsHistoryButtons();
  }
}

function closeWsMenu() {
  const m = $("wsMenu");
  if (m) m.hidden = true;
}

function wsRootPath() {
  return normPath(S.wsRoot || "");
}

function wsAbs(rel) {
  const root = wsRootPath();
  const r = String(rel || "").replace(/^\/+/, "");
  return r ? `${root}/${r}` : root;
}

function relFromAbs(abs) {
  const root = wsRootPath();
  const p = normPath(abs);
  if (p === root) return "";
  if (p.startsWith(root + "/")) return p.slice(root.length + 1);
  return null;
}

const parentOfRel = (rel) => {
  const r = String(rel || "");
  const i = r.lastIndexOf("/");
  return i >= 0 ? r.slice(0, i) : "";
};

async function waitPiReady(timeout = 15000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    try {
      const s = await api("/api/snapshot");
      if (s?.alive) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 350));
  }
  return false;
}

async function openWsMenu() {
  const m = $("wsMenu");
  if (!m) return;
  m.hidden = false;
  m.innerHTML = '<div class="ws-loading">加载中…</div>';
  await loadWorkspace();
  const busy = isBusy() || S.wsBusy;
  const root = S.wsRoot || "";
  const rootName = root.split("/").filter(Boolean).pop() || root;
  m.innerHTML = "";

  // 当前工作区卡片
  const card = el("div", "ws-card");
  const cardTop = el("div", "ws-card-top");
  cardTop.appendChild(el("span", "ws-card-name", rootName || "未选择工作区"));
  if (S.wsBranch) cardTop.appendChild(el("span", "ws-branch", S.wsBranch));
  card.appendChild(cardTop);
  const pathBtn = el("button", "ws-card-path", root || "—");
  pathBtn.type = "button";
  pathBtn.title = "点击复制路径";
  pathBtn.onclick = (e) => { e.stopPropagation(); if (root) copyText(root, "路径已复制"); };
  card.appendChild(pathBtn);
  m.appendChild(card);

  if (busy) m.appendChild(el("div", "ws-busy-note", "任务运行中，暂时不能切换工作区"));

  // 过滤框
  const filterWrap = el("div", "ws-filter-wrap");
  const filter = el("input", "text-input ws-filter");
  filter.type = "search";
  filter.placeholder = "过滤项目名称或路径";
  filter.autocomplete = "off";
  filter.addEventListener("click", (e) => e.stopPropagation());
  filterWrap.appendChild(filter);
  m.appendChild(filterWrap);

  const listBox = el("div", "ws-list");
  m.appendChild(listBox);

  const wsItemEl = (p) => {
    const b = el("button", "ws-item" + (p.active ? " active" : ""));
    b.type = "button";
    b.disabled = busy && !p.active;
    if (busy && !p.active) b.title = "任务运行中，暂不能切换工作区";
    const itemTop = el("div", "ws-item-top");
    itemTop.appendChild(el("span", "ws-item-name", p.name || p.path));
    if (p.active) itemTop.appendChild(el("span", "ws-item-tag", "当前"));
    const cp = el("button", "ws-copy-btn", "复制");
    cp.type = "button";
    cp.title = "复制路径";
    cp.onclick = (e) => { e.stopPropagation(); copyText(p.path, "路径已复制"); };
    itemTop.appendChild(cp);
    b.appendChild(itemTop);
    b.appendChild(el("span", "ws-item-path", p.path));
    const metaText = `${p.sessions || 0} 个会话${p.updatedAt ? " · " + fmtTime(p.updatedAt) : ""}`;
    b.appendChild(el("span", "ws-item-meta", metaText));
    b.title = p.path;
    b.onclick = () => {
      if (busy && !p.active) return;
      if (p.active) { closeWsMenu(); return; }
      switchWorkspace(p.path);
    };
    return b;
  };

  const renderList = () => {
    const q = filter.value.trim().toLowerCase();
    listBox.innerHTML = "";
    const match = (p) => !q || String(p.name || "").toLowerCase().includes(q) || String(p.path || "").toLowerCase().includes(q);
    const others = (S.wsProjects || []).filter((p) => !p.active).filter(match);
    if (!others.length) {
      listBox.appendChild(el("div", "ws-empty", q ? "没有匹配的项目" : "还没有其他项目"));
      return;
    }
    const recent = others.slice(0, 6);
    const rest = others.slice(6);
    if (recent.length) {
      listBox.appendChild(el("div", "ws-group-title", "最近"));
      for (const p of recent) listBox.appendChild(wsItemEl(p));
    }
    if (rest.length) {
      listBox.appendChild(el("div", "ws-group-title", "其他"));
      for (const p of rest) listBox.appendChild(wsItemEl(p));
    }
  };
  renderList();
  filter.oninput = renderList;

  m.appendChild(el("div", "sess-menu-sep"));
  const browseBtn = el("button", "ws-act");
  browseBtn.type = "button";
  browseBtn.innerHTML = `<span class="ico sm ico-folder" aria-hidden="true"></span><span>浏览目录…</span>`;
  browseBtn.disabled = busy;
  if (busy) browseBtn.title = "任务运行中，暂不能切换工作区";
  browseBtn.onclick = async (e) => {
    e.stopPropagation();
    if (busy) return;
    closeWsMenu();
    if (S.shell.desktop && S.shell.caps.includes("pick_folder")) {
      try {
        const dir = await S.shell.api.pick_folder(S.wsRoot || "");
        if (dir) { await switchWorkspace(dir); return; }
        return; // 用户取消
      } catch (err) {
        toast(err.message || String(err), true);
      }
    }
    openDirPicker();
  };
  m.appendChild(browseBtn);

  const panelBtn = el("button", "ws-act");
  panelBtn.type = "button";
  panelBtn.innerHTML = `<span class="ico sm ico-panel" aria-hidden="true"></span><span>打开工作区面板</span>`;
  panelBtn.onclick = (e) => { e.stopPropagation(); closeWsMenu(); openWorkspacePanel(); };
  m.appendChild(panelBtn);

  const termBtn = el("button", "ws-act");
  termBtn.type = "button";
  termBtn.innerHTML = `<span class="ico sm ico-code" aria-hidden="true"></span><span>在 Windows Terminal 打开当前工作区</span>`;
  termBtn.onclick = (e) => { e.stopPropagation(); closeWsMenu(); openTerminal(S.wsRoot); };
  m.appendChild(termBtn);

  const custom = el("div", "ws-custom");
  const inp = el("input", "text-input");
  inp.type = "text";
  inp.placeholder = "/home/gas/pi-project/xxx 或 D:\\xxx";
  inp.title = "输入目录路径切换工作区（重启 pi 到该目录）";
  inp.addEventListener("keydown", (e) => e.stopPropagation());
  const btn = el("button", "btn ghost", "切换");
  btn.disabled = busy;
  if (busy) btn.title = "任务运行中，暂不能切换工作区";
  const go = () => {
    const v = inp.value.trim();
    if (!v || busy) return;
    switchWorkspace(v);
  };
  btn.onclick = go;
  inp.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); go(); }
  });
  custom.appendChild(inp);
  custom.appendChild(btn);
  m.appendChild(custom);
}

async function switchWorkspace(path, opts = {}) {
  closeWsMenu();
  if (isBusy() || S.wsBusy) { toast("当前有任务在运行，暂不能切换工作区", true); return false; }
  if (!(await guardUnsaved())) return false;
  toast("正在切换工作区…");
  try {
    saveDraft(S.activePath);
    captureMsgScroll(S.activePath);
    resetFind(false);
    const r = await api("/api/workspace", { method: "POST", body: { cwd: path } });
    S.wsRoot = r.cwd || path;
    S.currentWorkspace = S.wsRoot;
    S.scrollActiveOnRender = true;
    if (opts.fromHistory) {
      if (typeof opts.historyIndex === "number") S.wsHistoryIdx = opts.historyIndex;
    } else {
      recordWsHistory(S.wsRoot);
    }
    if (r.snapshot) applySnapshot(r.snapshot);
    S.activePath = r.snapshot?.state?.sessionFile || null;
    S.currentSessionId = r.snapshot?.state?.sessionId || null;
    S.historyPath = null;
    S.historyLoaded = false;
    S.wsTree = new Map();
    S.wsTreeOpen = new Set();
    S.wsSearchResults = null;
    S.wsInline = null;
    S.fpFile.data = null;
    S.fpFile.editing = false;
    S.fpFile.dirty = false;
    S.fpPath = null;
    renderFileToolbar();
    updateTitleDirty();
    if (S.fpTab === "file") showFileMessage("工作区已切换");
    S.runDetail = { runId: null, run: null, loading: false, error: null, seq: 0 };
    S.runOpen = false;
    const sq = $("wsSearch");
    if (sq) sq.value = "";
    renderHistory([]);
    renderWsSearchResults();
    renderRunStrip(null);
    await loadWorkspace().catch(() => {});
    await waitPiReady(16000);
    await loadSessions().catch(() => {});
    if (opts.openPath) {
      await openSession(opts.openPath).catch(() => {});
    } else {
      const root = normPath(S.wsRoot);
      const group = (S.sessions || []).find((g) => normPath(g.cwd || "") === root);
      const sess = group && (group.sessions.find((x) => !x.archived) || group.sessions[0]);
      if (sess && sess.path) {
        await openSession(sess.path).catch(() => {});
      } else {
        await newChat();
      }
    }
    loadHistory(true).catch(() => {});
    loadWorkspace().catch(() => {});
    if (S.fpTab === "workspace") renderWorkspacePanel();
    refreshCtx(true);
    const name = String(S.wsRoot).split("/").filter(Boolean).pop() || S.wsRoot;
    toast(`工作区已切换到 ${name}`);
    return true;
  } catch (e) {
    toast(e.message, true);
    return false;
  }
}

// ---- 目录选择器 ----
function openDirPicker() {
  if (isBusy()) { toast("当前有任务在运行，暂不能切换工作区", true); return; }
  const ov = $("dirPickerOverlay");
  if (!ov) return;
  S.dirPicker = { path: "", parent: null, dirs: [], shortcuts: [], back: [], forward: [] };
  $("dirPickerInput").value = "";
  $("dirPickerPath").textContent = "加载中…";
  $("dirPickerList").innerHTML = "";
  openModalFocus(ov, $("dirPickerInput"));
  browseDir("", { pushHistory: false });
}

async function browseDir(path, opts = {}) {
  try {
    const data = await api(`/api/workspace/browse?path=${encodeURIComponent(path || "")}`);
    const prev = S.dirPicker || {};
    const back = [...(prev.back || [])];
    const forward = [...(prev.forward || [])];
    if (!opts.fromHistory && opts.pushHistory !== false && prev.path && prev.path !== data.path) {
      back.push(prev.path);
      forward.length = 0;
    }
    S.dirPicker = { path: data.path, parent: data.parent, dirs: data.dirs || [], shortcuts: data.shortcuts || [], back, forward };
    renderDirPicker();
  } catch (e) {
    toast(e.message, true);
  }
}

async function dirPickerNavigate(delta) {
  const d = S.dirPicker;
  if (delta < 0) {
    const target = d.back?.[d.back.length - 1];
    if (!target) return;
    const curPath = d.path;
    const nextBack = d.back.slice(0, -1);
    const nextForward = [curPath, ...(d.forward || [])];
    await browseDir(target, { fromHistory: true });
    if (S.dirPicker.path === target) {
      S.dirPicker.back = nextBack;
      S.dirPicker.forward = nextForward;
      renderDirPicker();
    }
  } else {
    const target = d.forward?.[0];
    if (!target) return;
    const curPath = d.path;
    const nextBack = [...(d.back || []), curPath];
    const nextForward = d.forward.slice(1);
    await browseDir(target, { fromHistory: true });
    if (S.dirPicker.path === target) {
      S.dirPicker.back = nextBack;
      S.dirPicker.forward = nextForward;
      renderDirPicker();
    }
  }
}

function renderDirPicker() {
  const d = S.dirPicker;
  $("dirPickerPath").textContent = d.path || "—";
  $("dirPickerPath").title = d.path || "";
  $("dirPickerUp").disabled = !d.parent;
  const backBtn = $("dirPickerBack");
  const fwdBtn = $("dirPickerForward");
  if (backBtn) backBtn.disabled = !(d.back && d.back.length);
  if (fwdBtn) fwdBtn.disabled = !(d.forward && d.forward.length);
  const side = $("dirPickerSide");
  side.innerHTML = "";
  for (const s of d.shortcuts || []) {
    const b = el("button", "dp-shortcut" + (s.path === d.path ? " active" : ""), s.name);
    b.type = "button";
    b.title = s.path;
    b.onclick = () => browseDir(s.path);
    side.appendChild(b);
  }
  const list = $("dirPickerList");
  list.innerHTML = "";
  if (!d.dirs.length) list.appendChild(el("div", "dp-empty", "没有子目录"));
  for (const dir of d.dirs) {
    const b = el("button", "dp-dir");
    b.type = "button";
    b.title = dir.path;
    b.innerHTML = `<span class="ico sm ico-folder" aria-hidden="true"></span><span class="dp-dir-name">${esc(dir.name)}</span><span class="dp-dir-arrow">›</span>`;
    b.onclick = () => browseDir(dir.path);
    list.appendChild(b);
  }
}

async function pickDirAndSwitch(path = null) {
  const target = path || S.dirPicker.path;
  if (!target) return;
  const ok = await switchWorkspace(target);
  if (ok) closeModalFocus($("dirPickerOverlay"));
}

// ---- 文件树 ----
async function loadTree(rel = "", force = false) {
  const key = String(rel || "");
  const prev = S.wsTree.get(key);
  if (!force && prev && !prev.error && (prev.entries?.length || prev.loaded)) return;
  S.wsTree.set(key, { entries: prev?.entries || [], loading: true, error: null, loaded: prev?.loaded || false });
  renderWsTree();
  try {
    const hidden = S.wsHidden ? "&hidden=1" : "";
    const data = await api(`/api/workspace/tree?path=${encodeURIComponent(key)}${hidden}`);
    S.wsTree.set(key, { entries: data.entries || [], loading: false, error: null, loaded: true, truncated: !!data.truncated });
  } catch (e) {
    S.wsTree.set(key, { entries: [], loading: false, error: e.message || String(e), loaded: false });
  }
  renderWsTree();
}

async function refreshTreeDir(rel = "") {
  const key = rel || "";
  await loadTree(key, true).catch(() => {});
  if (($("wsSearch")?.value || "").trim()) runWorkspaceSearch().catch(() => {});
}

function updateWsToolbarBusy() {
  const busy = isBusy();
  const set = (id, onTitle, offTitle) => {
    const b = $(id);
    if (!b) return;
    b.disabled = busy;
    b.title = busy ? onTitle : offTitle;
  };
  set("wsNewFile", "任务运行中，暂不能新建文件", "新建文件");
  set("wsNewDir", "任务运行中，暂不能新建文件夹", "新建文件夹");
}

function renderWorkspacePanel() {
  const root = S.wsRoot || $("cwdPath")?.textContent || "";
  if (S.fpTab === "workspace") {
    $("fpTitle").textContent = "工作区";
    $("fpTitle").title = root;
    $("fpMeta").textContent = root ? (root.split("/").filter(Boolean).pop() || root) : "";
  }
  const hiddenToggle = $("wsShowHidden");
  if (hiddenToggle) hiddenToggle.checked = S.wsHidden;
  updateWsToolbarBusy();
  if (!S.wsTree.has("")) loadTree("").catch(() => {});
  else renderWsTree();
  renderWsSearchResults();
}

function renderInlineRow(depth, state) {
  const row = el("div", "ws-inline-row");
  row.style.paddingLeft = (8 + depth * 12) + "px";
  const inp = el("input", "ws-inline-input");
  inp.type = "text";
  inp.value = state.mode === "rename" ? state.name || "" : "";
  inp.placeholder = state.mode === "new-dir" ? "文件夹名称" : state.mode === "new-file" ? "文件名称" : "新名称";
  inp.autocomplete = "off";
  inp.spellcheck = false;
  let done = false;
  const finish = (ok, value) => {
    if (done) return;
    done = true;
    if (ok) commitInline(value);
    else { S.wsInline = null; renderWsTree(); }
  };
  inp.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter") { e.preventDefault(); finish(true, inp.value); }
    else if (e.key === "Escape") { e.preventDefault(); finish(false); }
  });
  inp.addEventListener("blur", () => {
    setTimeout(() => { if (!done) finish(true, inp.value); }, 40);
  });
  row.appendChild(inp);
  setTimeout(() => {
    try { inp.focus(); if (state.mode === "rename") inp.select(); } catch {}
  }, 0);
  return row;
}

function renderWsTree() {
  const box = $("wsTree");
  if (!box) return;
  box.innerHTML = "";
  const rootLine = el("div", "ws-tree-root", S.wsRoot || "");
  rootLine.title = S.wsRoot || "";
  rootLine.oncontextmenu = (e) => { e.preventDefault(); openFpMenu(e.clientX, e.clientY, { kind: "blank" }); };
  box.appendChild(rootLine);

  const build = (rel, depth, container) => {
    const node = S.wsTree.get(rel);
    if (!node) {
      container.appendChild(el("div", "ws-tree-msg", "加载中…"));
      return;
    }
    if (node.loading && !(node.entries || []).length) {
      container.appendChild(el("div", "ws-tree-msg", "加载中…"));
    }
    if (node.error) {
      container.appendChild(el("div", "ws-tree-msg err", node.error));
      return;
    }
    const entries = node.entries || [];
    if (!entries.length && !(S.wsInline && S.wsInline.mode !== "rename" && (S.wsInline.parentRel || "") === rel)) {
      if (depth > 0) container.appendChild(el("div", "ws-tree-msg", "（空目录）"));
    }
    for (const e of entries) {
      if (S.wsInline && S.wsInline.mode === "rename" && S.wsInline.rel === e.path) {
        container.appendChild(renderInlineRow(depth, S.wsInline));
        continue;
      }
      const open = e.dir && S.wsTreeOpen.has(e.path);
      const row = el("button", "ws-node" + (e.dir ? " dir" : "") + (open ? " open" : ""));
      row.type = "button";
      row.style.paddingLeft = (8 + depth * 12) + "px";
      row.appendChild(el("span", "ws-node-ico", e.dir ? (open ? "▾" : "▸") : "·"));
      row.appendChild(el("span", "ws-node-name", e.name));
      if (!e.dir && e.size) row.appendChild(el("span", "ws-node-size", fmtSize(e.size)));
      row.title = e.path;
      row.onclick = () => {
        if (e.dir) {
          if (S.wsTreeOpen.has(e.path)) S.wsTreeOpen.delete(e.path);
          else {
            S.wsTreeOpen.add(e.path);
            if (!S.wsTree.has(e.path)) loadTree(e.path).catch(() => {});
          }
          renderWsTree();
        } else {
          openFile(e.path);
        }
      };
      row.oncontextmenu = (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        openFpMenu(ev.clientX, ev.clientY, { kind: e.dir ? "dir" : "file", rel: e.path, name: e.name, dir: !!e.dir });
      };
      container.appendChild(row);
      if (e.dir && open) build(e.path, depth + 1, container);
    }
    if (S.wsInline && S.wsInline.mode !== "rename" && (S.wsInline.parentRel || "") === rel) {
      container.appendChild(renderInlineRow(depth, S.wsInline));
    }
    if (node.truncated) container.appendChild(el("div", "ws-tree-msg", "（条目过多，已截断）"));
  };
  build("", 0, box);
}

async function startInline(mode, parentRel = "", entry = null) {
  if (isBusy()) { toast("任务运行中，暂不能修改文件", true); return; }
  if (mode !== "rename") {
    const parent = parentRel || "";
    if (parent) {
      S.wsTreeOpen.add(parent);
      if (!S.wsTree.has(parent)) await loadTree(parent);
    } else if (!S.wsTree.has("")) {
      await loadTree("");
    }
  }
  S.wsInline = mode === "rename"
    ? { mode, parentRel: parentRel || "", rel: entry.rel, name: entry.name || "", isDir: !!entry.dir }
    : { mode, parentRel: parentRel || "", name: "" };
  renderWsTree();
}

async function commitInline(value) {
  const st = S.wsInline;
  if (!st) return;
  S.wsInline = null;
  const name = String(value ?? "").trim().replace(/[\/\\]/g, "");
  if (!name) { renderWsTree(); return; }
  try {
    if (st.mode === "rename") {
      if (name === st.name) { renderWsTree(); return; }
      const r = await api("/api/workspace/file/rename", { method: "POST", body: { path: st.rel, name } });
      if (st.isDir) {
        const remap = (p) => p === st.rel ? r.rel : p.startsWith(st.rel + "/") ? r.rel + p.slice(st.rel.length) : p;
        S.wsTreeOpen = new Set([...S.wsTreeOpen].map(remap));
        const nt = new Map();
        for (const [k, v] of S.wsTree) nt.set(remap(k), v);
        S.wsTree = nt;
      }
      await refreshTreeDir(st.parentRel || "");
      toast(`已重命名为 ${name}`);
      if (S.fpFile.data && S.fpFile.data.path) {
        const oldAbs = wsAbs(st.rel);
        if (S.fpFile.data.path === oldAbs || S.fpFile.data.path.startsWith(oldAbs + "/")) {
          const newAbs = wsAbs(r.rel);
          S.fpFile.data.path = S.fpFile.data.path === oldAbs ? newAbs : newAbs + S.fpFile.data.path.slice(oldAbs.length);
          S.fpPath = S.fpFile.data.path;
          setFpFileTitle(S.fpFile.data.name || name, S.fpFile.data.path);
        }
      }
    } else {
      const parent = st.parentRel || "";
      const fullRel = parent ? `${parent}/${name}` : name;
      await api("/api/workspace/file/new", { method: "POST", body: { path: fullRel, dir: st.mode === "new-dir" } });
      if (parent) S.wsTreeOpen.add(parent);
      await refreshTreeDir(parent);
      toast(st.mode === "new-dir" ? `已新建文件夹 ${name}` : `已新建文件 ${name}`);
      if (st.mode === "new-file") openFile(fullRel);
    }
  } catch (e) {
    toast(e.message || String(e), true);
    renderWsTree();
  }
}

// ---- 右键菜单（文件树） ----
function closeFpMenu() {
  const m = $("fpMenu");
  if (m) m.hidden = true;
  S.fpMenuTarget = null;
}

function openFpMenu(x, y, target) {
  const menu = $("fpMenu");
  if (!menu) return;
  closeWsMenu();
  closeSessMenu();
  S.fpMenuTarget = target;
  const busy = isBusy();
  const busyTitle = "任务运行中，暂不可用";
  const root = wsRootPath();
  const abs = target.kind === "blank" ? root : wsAbs(target.rel);
  const items = [];
  if (target.kind === "file") {
    items.push({ label: "打开", icon: "file", fn: () => openFile(target.rel) });
    items.push({ label: "用默认程序打开", icon: "export", fn: () => openExternalFile(abs) });
    items.push({ label: "在资源管理器中显示", icon: "folder", fn: () => openInExplorer(abs) });
    items.push({ sep: true });
    items.push({ label: "重命名", icon: "edit", disabled: busy, title: busy ? busyTitle : "", fn: () => startInline("rename", parentOfRel(target.rel), target) });
    items.push({ label: "删除", icon: "trash", danger: true, disabled: busy, title: busy ? busyTitle : "", fn: () => deleteTreeEntry(target) });
    items.push({ sep: true });
    items.push({ label: "复制 WSL 路径", icon: "copy", fn: () => copyPathInfo(abs, "wsl") });
    items.push({ label: "复制 Windows 路径", icon: "copy", fn: () => copyPathInfo(abs, "win") });
    items.push({ label: "复制相对路径", fn: () => copyText(target.rel, "相对路径已复制") });
  } else if (target.kind === "dir") {
    const open = S.wsTreeOpen.has(target.rel);
    items.push({ label: open ? "折叠" : "展开", icon: "chevron", fn: () => {
      if (open) S.wsTreeOpen.delete(target.rel);
      else {
        S.wsTreeOpen.add(target.rel);
        if (!S.wsTree.has(target.rel)) loadTree(target.rel).catch(() => {});
      }
      renderWsTree();
    }});
    items.push({ label: "新建文件", icon: "file", disabled: busy, title: busy ? busyTitle : "", fn: () => startInline("new-file", target.rel) });
    items.push({ label: "新建文件夹", icon: "folder", disabled: busy, title: busy ? busyTitle : "", fn: () => startInline("new-dir", target.rel) });
    items.push({ label: "作为工作区打开并跳转", icon: "panel", disabled: busy, title: busy ? busyTitle : "", fn: async () => {
      const ok = await switchWorkspace(abs);
      if (ok) openWorkspacePanel();
    }});
    items.push({ sep: true });
    items.push({ label: "在资源管理器中显示", icon: "folder", fn: () => openInExplorer(abs) });
    items.push({ label: "在 Windows Terminal 打开", icon: "code", fn: () => openTerminal(abs) });
    items.push({ label: "重命名", icon: "edit", disabled: busy, title: busy ? busyTitle : "", fn: () => startInline("rename", parentOfRel(target.rel), target) });
    items.push({ label: "删除", icon: "trash", danger: true, disabled: busy, title: busy ? busyTitle : "", fn: () => deleteTreeEntry(target) });
    items.push({ sep: true });
    items.push({ label: "复制 WSL 路径", icon: "copy", fn: () => copyPathInfo(abs, "wsl") });
    items.push({ label: "复制 Windows 路径", icon: "copy", fn: () => copyPathInfo(abs, "win") });
  } else {
    items.push({ label: "新建文件", icon: "file", disabled: busy, title: busy ? busyTitle : "", fn: () => startInline("new-file", "") });
    items.push({ label: "新建文件夹", icon: "folder", disabled: busy, title: busy ? busyTitle : "", fn: () => startInline("new-dir", "") });
    items.push({ sep: true });
    items.push({ label: "在资源管理器中打开", icon: "folder", fn: () => openInExplorer(abs) });
    items.push({ label: "在 Windows Terminal 打开", icon: "code", fn: () => openTerminal(abs) });
    items.push({ label: "复制 WSL 路径", icon: "copy", fn: () => copyPathInfo(abs, "wsl") });
    items.push({ label: "复制 Windows 路径", icon: "copy", fn: () => copyPathInfo(abs, "win") });
    items.push({ sep: true });
    items.push({ label: "刷新", icon: "refresh", fn: () => {
      S.wsTree = new Map();
      S.wsTreeOpen = new Set();
      S.wsInline = null;
      loadTree("", true).catch(() => {});
    }});
  }
  menu.innerHTML = "";
  for (const it of items) {
    if (it.sep) { menu.appendChild(el("div", "sess-menu-sep")); continue; }
    const b = el("button", "fp-menu-item" + (it.danger ? " danger" : ""));
    b.type = "button";
    b.setAttribute("role", "menuitem");
    b.disabled = !!it.disabled;
    if (it.title) b.title = it.title;
    if (it.icon) b.insertAdjacentHTML("beforeend", `<span class="ico sm ico-${it.icon}" aria-hidden="true"></span>`);
    b.appendChild(el("span", null, it.label));
    b.onclick = (e) => {
      e.stopPropagation();
      if (it.disabled) return;
      closeFpMenu();
      try { it.fn?.(); } catch (err) { toast(err.message || String(err), true); }
    };
    menu.appendChild(b);
  }
  menu.hidden = false;
  const rect = menu.getBoundingClientRect();
  const left = Math.min(x, window.innerWidth - rect.width - 8);
  const top = Math.min(y, window.innerHeight - rect.height - 8);
  menu.style.left = Math.max(4, left) + "px";
  menu.style.top = Math.max(4, top) + "px";
}

async function deleteTreeEntry(target) {
  if (isBusy()) { toast("任务运行中，暂不能删除", true); return; }
  try {
    const r = await api("/api/workspace/file/delete", { method: "POST", body: { path: target.rel } });
    const parent = parentOfRel(target.rel);
    S.wsTree.delete(target.rel);
    S.wsTreeOpen.delete(target.rel);
    await refreshTreeDir(parent);
    if (S.fpPath && (S.fpPath === r.originalPath || S.fpPath.startsWith(r.originalPath + "/"))) {
      S.fpFile.data = null;
      S.fpFile.editing = false;
      S.fpFile.dirty = false;
      S.fpPath = null;
      renderFileToolbar();
      updateTitleDirty();
      showFileMessage("文件已删除，可在提示条里撤销");
    }
    toast(`已删除 ${target.name}`, false, {
      action: {
        label: "撤销",
        fn: async () => {
          try {
            await api("/api/workspace/trash/restore", { method: "POST", body: { id: r.id } });
            await refreshTreeDir(parent);
            toast("已恢复");
          } catch (e) { toast(e.message, true); }
        },
      },
      ms: 8000,
    });
  } catch (e) {
    toast(e.message, true);
  }
}

async function runWorkspaceSearch() {
  const inp = $("wsSearch");
  const q = (inp?.value || "").trim();
  if (!q) {
    S.wsSearchResults = null;
    renderWsSearchResults();
    return;
  }
  const seq = ++S.wsSearchSeq;
  S.wsSearchBusy = true;
  renderWsSearchResults();
  const params = new URLSearchParams({ q, limit: "120" });
  if ($("wsRegex")?.checked) params.set("regex", "1");
  if ($("wsCase")?.checked) params.set("case", "1");
  if (S.wsHidden) params.set("hidden", "1");
  try {
    const data = await api(`/api/workspace/search?${params.toString()}`);
    if (seq !== S.wsSearchSeq) return;
    S.wsSearchResults = data;
  } catch (e) {
    if (seq !== S.wsSearchSeq) return;
    S.wsSearchResults = { error: e.message || String(e), results: [] };
  }
  if (seq === S.wsSearchSeq) S.wsSearchBusy = false;
  renderWsSearchResults();
}

function clearWorkspaceSearch() {
  S.wsSearchSeq++;
  S.wsSearchBusy = false;
  S.wsSearchResults = null;
  const inp = $("wsSearch");
  if (inp) inp.value = "";
  renderWsSearchResults();
}

function renderWsSearchResults() {
  const box = $("wsResults");
  if (!box) return;
  const q = ($("wsSearch")?.value || "").trim();
  if (!q && !S.wsSearchBusy) {
    box.hidden = true;
    box.innerHTML = "";
    return;
  }
  box.hidden = false;
  if (S.wsSearchBusy) {
    box.innerHTML = '<div class="ws-search-hint">正在搜索…</div>';
    return;
  }
  const data = S.wsSearchResults;
  if (!data) { box.innerHTML = ""; return; }
  if (data.error) {
    box.innerHTML = `<div class="ws-search-hint err">${esc(data.error)}</div>`;
    return;
  }
  const results = data.results || [];
  const head = el("div", "ws-search-head");
  head.appendChild(el("span", null, results.length ? `${results.length} 条结果` : "没有匹配"));
  if (data.elapsedMs != null) head.appendChild(el("span", "muted", `${data.elapsedMs} ms`));
  const close = el("button", "ws-search-clear", "清除");
  close.title = "清除搜索，回到文件树";
  close.onclick = clearWorkspaceSearch;
  head.appendChild(close);
  box.innerHTML = "";
  box.appendChild(head);
  if (!results.length) {
    box.appendChild(el("div", "ws-search-hint", "试试更短的关键词，或切换正则 / 区分大小写"));
    return;
  }
  const list = el("div", "ws-result-list");
  for (const r of results) {
    const b = el("button", "ws-result");
    b.type = "button";
    b.title = `${r.path}:${r.line}`;
    const loc = el("span", "ws-result-loc", `${r.path}:${r.line}`);
    const txt = el("span", "ws-result-text", (r.text || "").trim());
    b.appendChild(loc);
    b.appendChild(txt);
    b.onclick = () => openFile(r.path, { line: r.line });
    list.appendChild(b);
  }
  box.appendChild(list);
  if (data.truncated) box.appendChild(el("div", "ws-search-hint", "结果较多，仅显示前 " + results.length + " 条"));
}

// ---------------- 快速打开 (Ctrl+P) ----------------
function closeQuickOpen() {
  const q = $("quickOpen");
  if (q) q.hidden = true;
  S.qo.open = false;
  clearTimeout(S.qo.timer);
}
function updateQoActive() {
  const list = $("qoList");
  if (!list) return;
  [...list.children].forEach((c, i) => c.classList.toggle("active", i === S.qo.idx));
  list.children[S.qo.idx]?.scrollIntoView({ block: "nearest" });
}
function renderQuickOpen(total) {
  const list = $("qoList");
  if (!list) return;
  list.innerHTML = "";
  if (!S.qo.items.length) {
    $("qoCount").textContent = "";
    list.appendChild(el("div", "qo-empty", "没有匹配的文件"));
    return;
  }
  $("qoCount").textContent = total ? `${S.qo.items.length} / ${total}` : "";
  S.qo.items.forEach((f, i) => {
    const b = el("button", "qo-item" + (i === S.qo.idx ? " active" : ""));
    b.type = "button";
    b.setAttribute("role", "option");
    const name = f.split("/").pop();
    const dir = f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : "";
    b.innerHTML = `<span class="qo-name">${esc(name)}</span><span class="qo-path">${esc(dir)}</span>`;
    b.onmousemove = () => { if (S.qo.idx !== i) { S.qo.idx = i; updateQoActive(); } };
    b.onclick = () => chooseQuickOpen(i);
    list.appendChild(b);
  });
}
async function fetchQuickOpen(q) {
  const seq = ++S.qo.seq;
  try {
    const hidden = S.wsHidden ? "&hidden=1" : "";
    const data = await api(`/api/workspace/files?q=${encodeURIComponent(q)}&limit=50${hidden}`);
    if (seq !== S.qo.seq) return;
    S.qo.items = data.files || [];
    S.qo.idx = 0;
    renderQuickOpen(data.total);
  } catch (e) {
    if (seq !== S.qo.seq) return;
    const list = $("qoList");
    if (list) list.innerHTML = `<div class="qo-empty err">${esc(e.message || String(e))}</div>`;
  }
}
function openQuickOpen() {
  const q = $("quickOpen");
  if (!q) return;
  q.hidden = false;
  S.qo.open = true;
  S.qo.seq++;
  S.qo.items = [];
  S.qo.idx = 0;
  const inp = $("qoInput");
  inp.value = "";
  $("qoList").innerHTML = "";
  $("qoCount").textContent = "";
  inp.focus();
  fetchQuickOpen("");
}
function chooseQuickOpen(i) {
  const f = S.qo.items?.[i];
  if (!f) return;
  closeQuickOpen();
  openFile(f);
}

// ---------------- @ 文件引用 ----------------
function hideMention() {
  const m = S.mention;
  if (!m.open) return;
  m.open = false;
  clearTimeout(m.timer);
  const pop = $("mentionPop");
  if (pop) { pop.hidden = true; pop.innerHTML = ""; }
}

function renderMentionPopup() {
  const pop = $("mentionPop");
  const m = S.mention;
  if (!pop) return;
  if (!m.open) { pop.hidden = true; pop.innerHTML = ""; return; }
  pop.hidden = false;
  pop.innerHTML = "";
  if (m.loading) {
    pop.appendChild(el("div", "mention-hint", "搜索工作区文件…"));
    return;
  }
  if (!m.items.length) {
    pop.appendChild(el("div", "mention-hint", m.query ? "没有匹配的文件" : "输入文件名以引用（@path）"));
    return;
  }
  m.items.forEach((f, i) => {
    const b = el("button", "mention-item" + (i === m.idx ? " active" : ""));
    const slash = f.lastIndexOf("/");
    const dir = slash >= 0 ? f.slice(0, slash + 1) : "";
    const name = slash >= 0 ? f.slice(slash + 1) : f;
    if (dir) b.appendChild(el("span", "mention-dir", dir));
    b.appendChild(el("span", "mention-name", name));
    b.title = f;
    b.onmousedown = (e) => e.preventDefault();
    b.onclick = () => selectMention(i);
    pop.appendChild(b);
  });
}

function updateMentionPopup() {
  const input = $("input");
  if (!input) return;
  const pos = input.selectionStart ?? input.value.length;
  const before = input.value.slice(0, pos);
  const m = /(?:^|\s)@([^\s@]*)$/.exec(before);
  if (!m) { hideMention(); return; }
  const at = before.lastIndexOf("@");
  const mm = S.mention;
  mm.open = true;
  mm.start = at;
  mm.end = pos;
  mm.query = m[1];
  clearTimeout(mm.timer);
  mm.timer = setTimeout(() => fetchMentionFiles(mm.query), 110);
}

async function fetchMentionFiles(q) {
  const mm = S.mention;
  const seq = ++mm.seq;
  mm.loading = true;
  renderMentionPopup();
  try {
    const data = await api(`/api/workspace/files?q=${encodeURIComponent(q)}&limit=12`);
    if (seq !== mm.seq || !mm.open) return;
    mm.items = data.files || [];
    mm.idx = 0;
    mm.loading = false;
  } catch {
    if (seq !== mm.seq || !mm.open) return;
    mm.items = [];
    mm.loading = false;
  }
  renderMentionPopup();
}

function selectMention(idx) {
  const mm = S.mention;
  const f = mm.items[idx];
  const input = $("input");
  if (!f || !input) return;
  const endPos = mm.end;
  const insert = `@${f} `;
  input.value = input.value.slice(0, mm.start) + insert + input.value.slice(endPos);
  const caret = mm.start + insert.length;
  try { input.setSelectionRange(caret, caret); } catch {}
  hideMention();
  autoGrow();
  updateSendBtn();
}

/** 处理 @ 文件补全键盘事件；吃掉返回 true */
function handleMentionKey(e) {
  const mm = S.mention;
  if (!mm.open) return false;
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    if (!mm.items.length) return true;
    mm.idx = (mm.idx + (e.key === "ArrowDown" ? 1 : -1) + mm.items.length) % mm.items.length;
    renderMentionPopup();
    return true;
  }
  if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
    e.preventDefault();
    if (mm.items.length) selectMention(mm.idx);
    else hideMention();
    return true;
  }
  if (e.key === "Escape") {
    e.preventDefault();
    hideMention();
    return true;
  }
  return false;
}

// ---------------- 上下文预算 + 手动压缩 ----------------
function syncCompactBtn() {
  const btn = $("ctxCompactBtn");
  const hint = $("ctxCompactHint");
  if (!btn) return;
  btn.disabled = S.compactBusy;
  btn.classList.toggle("warn", S.compactArmed && !S.compactBusy);
  btn.textContent = S.compactBusy ? "压缩中…" : (S.compactArmed ? "确认压缩（会调用模型）" : "压缩上下文");
  if (hint) {
    hint.textContent = S.compactBusy
      ? "正在生成摘要，请稍候…"
      : (S.compactArmed ? "再点一次确认：将调用模型摘要历史上下文" : "手动压缩会调用模型生成摘要");
  }
}

function renderCtxPop() {
  const box = $("ctxPopBody");
  if (!box) return;
  const st = S.ctxStats;
  if (!st) {
    box.innerHTML = '<div class="muted">正在读取上下文用量…</div>';
    syncCompactBtn();
    return;
  }
  const cw = st.contextWindow || 0;
  const pct = Math.max(0, Math.min(100, Number(st.percent) || 0));
  box.innerHTML = `
    <div class="ctx-nums"><b>${Number(st.tokens || 0).toLocaleString()}</b> / ${cw ? cw.toLocaleString() : "?"} tok</div>
    <div class="ctx-bar"><i style="width:${pct}%" class="${pct >= 85 ? "err" : pct >= 60 ? "warn" : ""}"></i></div>
    <div class="ctx-detail">占用 ${pct.toFixed(1)}% · 当前会话 ${Number(st.totalMessages || 0)} 条消息</div>`;
  syncCompactBtn();
}

function toggleCtxPop(open) {
  S.ctxOpen = typeof open === "boolean" ? open : !S.ctxOpen;
  const pop = $("ctxPop");
  if (pop) pop.hidden = !S.ctxOpen;
  if (S.ctxOpen) {
    S.compactArmed = false;
    clearTimeout(S.compactArmedTimer);
    renderCtxPop();
    refreshCtx(true);
  } else {
    S.compactArmed = false;
    clearTimeout(S.compactArmedTimer);
  }
}

async function doCompact() {
  if (S.compactBusy) return;
  S.compactBusy = true;
  S.compactArmed = false;
  clearTimeout(S.compactArmedTimer);
  syncCompactBtn();
  try {
    const instructions = ($("ctxInstructions")?.value || "").trim();
    const r = await api("/api/compact", { method: "POST", body: { instructions } });
    const res = r.result || {};
    const before = res.tokensBefore != null ? Number(res.tokensBefore).toLocaleString() : "?";
    const after = res.estimatedTokensAfter != null ? Number(res.estimatedTokensAfter).toLocaleString() : "?";
    toast(`上下文已压缩：${before} → ${after} tok`);
    if ($("ctxInstructions")) $("ctxInstructions").value = "";
    await refreshCtx(true);
    await refreshSnapshot().catch(() => {});
    await loadHistory(true).catch(() => {});
  } catch (e) {
    toast(e.message, true);
  } finally {
    S.compactBusy = false;
    syncCompactBtn();
  }
}

// ---------------- 主界面：本次执行时间线 ----------------
const RUN_STATUS_LABEL = {
  running: "运行中", waiting: "等待确认", retrying: "重试中",
  done: "已完成", failed: "失败", aborted: "已停止", interrupted: "已中断",
};
const STEP_KIND_LABEL = { user: "你的消息", assistant: "pi 回复", tool: "工具", compaction: "压缩上下文" };

function fmtDuration(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return "";
  if (n < 1000) return `${Math.round(n)}ms`;
  if (n < 60000) return `${(n / 1000).toFixed(1)}s`;
  return `${Math.floor(n / 60000)}m${Math.round((n % 60000) / 1000)}s`;
}

const STEP_TOOL_LABEL = {
  read: "读取文件", write: "写文件", edit: "修改文件", bash: "执行命令",
  grep: "搜索代码", find: "查找文件", ls: "查看目录",
  web_search: "联网搜索", deepseek_search: "联网搜索", deepseek_fetch: "抓取网页",
};

function runStripLabel(cur) {
  if (!cur) return "";
  const last = cur.lastStep;
  if (cur.status === "waiting") return "等待确认";
  if (cur.status === "retrying") return "重试中";
  if (cur.status === "running" && last) {
    if (last.kind === "tool") {
      const name = STEP_TOOL_LABEL[last.toolName] || last.toolName || "工具";
      const target = last.targetPath ? String(last.targetPath).split("/").pop() : "";
      return target ? `${name} ${target}` : name;
    }
    if (last.kind === "compaction") return "压缩上下文";
    if (last.kind === "message") return last.role === "user" ? "读取指令" : "生成回复";
  }
  return RUN_STATUS_LABEL[cur.status] || cur.status || "—";
}

function stopRunTicker() {
  if (S.runTimer) { clearInterval(S.runTimer); S.runTimer = 0; }
}

function activeInterruptedInfo() {
  if (S.continuingTask || S.streaming) return null;
  const cur = S.wb?.currentRun;
  if (cur && (cur.status === "interrupted" || cur.status === "aborted")) {
    const paused = cur.status === "aborted";
    return { error: paused ? "" : (cur.error || "任务被中断"), paused, runId: cur.id || null, preview: cur.promptPreview || "" };
  }
  const sid = S.currentSessionId || S.wb?.session?.id || null;
  const st = sid ? S.sessionStates?.[sid] : null;
  if (st && (st.status === "interrupted" || st.status === "aborted")) {
    const paused = st.status === "aborted";
    return { error: paused ? "" : (st.error || "任务被中断"), paused, runId: st.runId || null, preview: "" };
  }
  return null;
}

function updateContinueBar() {
  const btn = $("continueTaskBtn");
  if (!btn) return;
  const info = activeInterruptedInfo();
  const box = document.querySelector(".composer-box");
  if (!info) {
    btn.hidden = true;
    if (box) box.classList.remove("has-continue");
    return;
  }
  btn.hidden = false;
  if (box) box.classList.add("has-continue");
  const busy = !!S.streaming || isBusy() || S.piState !== "connected";
  btn.disabled = busy;
  btn.title = info.error ? `继续任务（中断原因：${info.error}）` : (info.paused ? "继续刚才暂停的任务（不重复已完成步骤）" : "继续刚才被中断的任务（不重复已完成步骤）");
  btn.setAttribute("aria-label", info.error ? `继续任务：${info.error}` : "继续任务");
}

async function continueInterruptedTask() {
  if (S.continuingTask) return;
  if (S.streaming || isBusy()) return toast("当前有任务在运行，先等它结束或停止", true);
  if (S.piState !== "connected") return toast("pi 尚未就绪，请稍候再继续", true);
  const info = activeInterruptedInfo() || { error: "", preview: "" };
  const preview = String(info.preview || "").replace(/\s+/g, " ").trim();
  const input = $("input");
  // 输入框里已经有用户自己的需求时，直接按输入框内容发送，不用预设文案覆盖它
  const ownText = input ? input.value.trim() : "";
  const head = info.paused ? "继续刚才暂停的任务" : "继续刚才被中断的任务";
  let msg = `${head}：请从上次中断处接着完成，不要重复已经完成的步骤，并先确认当前工作区文件状态。`;
  if (preview) {
    msg = `${head}（原任务：${preview.slice(0, 240)}）。请从上次中断处接着完成，不要重复已经完成的步骤，并先确认当前工作区文件状态。`;
  }
  S.continuingTask = true;
  updateContinueBar();
  try {
    if (ownText) {
      await send();
      return;
    }
    if (input) {
      input.value = msg;
      autoGrow();
      updateSendBtn();
    }
    await send();
  } finally {
    S.continuingTask = false;
    updateContinueBar();
  }
}

function renderRunStrip(wb) {
  const strip = $("runStrip");
  const tl = $("runTimeline");
  if (!strip || !tl) return;
  const cur = wb?.currentRun;
  stopRunTicker();
  if (!cur) {
    strip.hidden = true;
    tl.hidden = true;
    updateContinueBar();
    return;
  }
  strip.hidden = false;
  strip.dataset.status = cur.status || "";
  const statusLabel = runStripLabel(cur);
  $("runStatus").textContent = statusLabel;
  const parts = [];
  if (cur.status === "failed" || cur.status === "interrupted") {
    if (cur.error) parts.push(truncateText(cur.error, 48));
  }
  if (cur.changeCount) parts.push(`${cur.changeCount} 处改动`);
  if (cur.stepCount) parts.push(`${cur.stepCount} 步`);
  if (cur.status === "done" && cur.usage?.totalTokens) parts.push(`${Number(cur.usage.totalTokens).toLocaleString()} tok`);
  $("runMeta").textContent = parts.join(" · ");
  const metaEl = $("runMeta");
  if (metaEl) metaEl.title = cur.error || parts.join(" · ");
  $("runToggleBtn").textContent = S.runOpen ? "收起 ▴" : "本次执行";
  $("runToggleBtn").setAttribute("aria-expanded", S.runOpen ? "true" : "false");
  tl.hidden = !S.runOpen;
  const elapsed = $("runElapsed");
  if (elapsed) {
    elapsed.textContent = "";
    if (["running", "retrying", "waiting"].includes(cur.status) && cur.startedAt) {
      const tick = () => {
        const el = $("runElapsed");
        if (!el) return;
        const secs = Math.max(0, Math.floor((Date.now() - cur.startedAt) / 1000));
        el.textContent = secs < 60 ? `${secs}s` : `${Math.floor(secs / 60)}m${secs % 60}s`;
      };
      tick();
      S.runTimer = setInterval(tick, 1000);
    } else if (cur.startedAt && cur.endedAt) {
      elapsed.textContent = fmtDuration(cur.endedAt - cur.startedAt);
    }
  }
  updateContinueBar();
}

function stepSummaryText(step) {
  if (!step) return "";
  if (step.kind === "compaction") {
    const b = step.tokensBefore != null ? Number(step.tokensBefore).toLocaleString() : "?";
    const a = step.tokensAfter != null ? Number(step.tokensAfter).toLocaleString() : "?";
    return `${b} → ${a} tok${step.error ? " · " + step.error : ""}`;
  }
  if (step.kind === "tool") {
    const out = [];
    if (step.argsPreview) out.push(step.argsPreview);
    else if (step.targetPath) out.push(step.targetPath);
    if (step.resultPreview && step.isError) out.push(step.resultPreview);
    return out.join(" · ").slice(0, 320);
  }
  const text = (step.text || step.thinking || "").replace(/\s+/g, " ").trim();
  return text.slice(0, 260);
}

function renderRunTimeline() {
  const box = $("runTimeline");
  if (!box) return;
  if (!S.runOpen || !S.wb?.currentRun) { box.hidden = true; return; }
  box.hidden = false;
  const d = S.runDetail;
  if (d.loading && !d.run) {
    box.innerHTML = '<div class="rt-empty">加载本次执行时间线…</div>';
    return;
  }
  if (d.error) {
    box.innerHTML = `<div class="rt-empty err">读取时间线失败：${esc(d.error)}</div>`;
    return;
  }
  const run = d.run;
  if (!run) { box.innerHTML = '<div class="rt-empty">暂无执行详情</div>'; return; }
  const steps = run.steps || [];
  const head = `<div class="rt-head">
    <span class="rt-id mono" title="${esc(run.id || "")}">${esc(run.promptPreview ? truncateText(run.promptPreview, 36) : (run.id || ""))}</span>
    <span class="rt-state ${esc(run.status || "")}">${esc(RUN_STATUS_LABEL[run.status] || run.status || "")}</span>
    <span class="rt-meta">${steps.length} 步${run.usage?.totalTokens ? ` · ${Number(run.usage.totalTokens).toLocaleString()} tok` : ""}</span>
    <button class="rt-link" data-rt-changes="1">查看本轮改动</button>
  </div>${run.error ? `<div class="rt-error">${esc(run.error)}</div>` : ""}`;
  if (!steps.length) {
    box.innerHTML = head + '<div class="rt-empty">本次 Run 还没有步骤</div>';
    return;
  }
  const rows = steps.map((st, i) => {
    const kind = st.kind === "message" ? (st.role || "assistant") : st.kind;
    const label = st.kind === "tool" ? (st.toolName || "tool") : (STEP_KIND_LABEL[kind] || kind || "步骤");
    const dur = st.durationMs != null ? st.durationMs : (st.startedAt && st.endedAt ? st.endedAt - st.startedAt : null);
    const status = st.status || "";
    const statusLabel = status === "running" ? "进行中" : status === "failed" ? "失败" : status === "done" ? "" : status === "aborted" ? "中止" : status;
    const summary = stepSummaryText(st);
    const canChg = st.kind === "tool" && st.targetPath && ["edit", "write", "create", "delete"].includes(st.toolName || "");
    return `<div class="rt-step ${esc(status)}">
      <span class="rt-dot"></span>
      <div class="rt-step-main">
        <div class="rt-step-head">
          <span class="rt-step-name">${i + 1}. ${esc(label)}</span>
          ${statusLabel ? `<span class="rt-step-status ${esc(status)}">${esc(statusLabel)}</span>` : ""}
          ${dur != null ? `<span class="rt-step-dur">${esc(fmtDuration(dur))}</span>` : ""}
        </div>
        ${summary ? `<div class="rt-step-text">${esc(summary)}</div>` : ""}
        ${canChg ? `<button class="rt-link" data-rt-chg-path="${esc(st.targetPath)}">查看改动</button>` : ""}
      </div>
    </div>`;
  }).join("");
  box.innerHTML = head + `<div class="rt-steps">${rows}</div>`;
}

async function loadRunDetail(runId, { silent = false } = {}) {
  if (!runId) return;
  const seq = ++S.runDetail.seq;
  if (S.runDetail.runId !== runId) {
    S.runDetail.runId = runId;
    S.runDetail.run = null;
    S.runDetail.error = null;
  }
  if (!silent) S.runDetail.loading = true;
  if (!silent) renderRunTimeline();
  try {
    const run = await api(`/api/workbench/run/${encodeURIComponent(runId)}`);
    if (seq !== S.runDetail.seq) return;
    S.runDetail.run = run;
    S.runDetail.error = null;
  } catch (e) {
    if (seq !== S.runDetail.seq) return;
    if (!silent) S.runDetail.error = e.message || String(e);
  }
  S.runDetail.loading = false;
  renderRunTimeline();
}

async function toggleRunTimeline() {
  S.runOpen = !S.runOpen;
  renderRunStrip(S.wb);
  if (S.runOpen) {
    const id = S.wb?.currentRun?.id;
    if (id) await loadRunDetail(id);
    else renderRunTimeline();
  }
}

// ---------------- 文件面板（文件 / 本轮改动 / 项目 三个 Tab） ----------------
const WRAP_CODE_EXT = new Set([
  ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".css", ".scss", ".less",
  ".html", ".htm", ".json", ".xml", ".yaml", ".yml", ".toml", ".py", ".c", ".h",
  ".cpp", ".hpp", ".cs", ".java", ".go", ".rs", ".rb", ".php", ".sh", ".bash",
  ".zsh", ".ps1", ".bat", ".cmd", ".sql", ".vue", ".svelte", ".ini", ".conf", ".env",
]);

const isMdPath = (p) => /\.(md|markdown|mdx)$/i.test(String(p || ""));
const isJsonPath = (p) => /\.json$/i.test(String(p || ""));
const isCsvPath = (p) => /\.(csv|tsv)$/i.test(String(p || ""));
const dirnamePosix = (p) => { const s = String(p || ""); const i = s.lastIndexOf("/"); return i > 0 ? s.slice(0, i) : "/"; };

function wrapKeyOf(p) {
  const m = /(\.[A-Za-z0-9]+)$/.exec(String(p || ""));
  return m ? m[1].toLowerCase() : "";
}
function wrapEnabledFor(p) {
  const ext = wrapKeyOf(p) || "*";
  const pref = S.fpWrapPrefs[ext];
  if (pref === "on") return true;
  if (pref === "off") return false;
  return !WRAP_CODE_EXT.has(ext);
}
function setWrapPref(p, on) {
  const ext = wrapKeyOf(p) || "*";
  S.fpWrapPrefs[ext] = on ? "on" : "off";
  try { localStorage.setItem("pi.fp.wrapByExt", JSON.stringify(S.fpWrapPrefs)); } catch {}
}

function resolveRelPath(baseDir, rel) {
  let decoded = String(rel || "");
  try { decoded = decodeURIComponent(decoded); } catch {}
  decoded = decoded.replace(/\\/g, "/").split(/[?#]/)[0];
  const parts = decoded.startsWith("/") ? [] : String(baseDir || "").split("/").filter(Boolean);
  for (const seg of decoded.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return "/" + parts.join("/");
}

function resolveMdAsset(src, filePath) {
  const raw = String(src || "");
  if (/^(https?:|data:|blob:)/i.test(raw)) return raw;
  if (raw.startsWith("//")) return "https:" + raw;
  if (/^mailto:/i.test(raw)) return raw;
  const abs = resolveRelPath(dirnamePosix(filePath), raw);
  return assetUrl(`/api/asset/file?path=${encodeURIComponent(abs)}`);
}

function fileMetaText(d, lineNo = 0) {
  if (!d) return "";
  if (d.dir) return `目录 · ${d.entries?.length || 0} 项`;
  const parts = [];
  if (d.kind === "text") {
    if (d.lines != null) parts.push(`${d.lines} 行`);
    if (d.text != null) parts.push(`${d.text.length.toLocaleString()} 字`);
  }
  if (d.size != null) parts.push(fmtSize(d.size));
  if (d.mtimeMs) parts.push(fmtTime(d.mtimeMs));
  if (d.kind === "image" && d._dims) parts.push(d._dims);
  if (lineNo) parts.push(`第 ${lineNo} 行`);
  return parts.join(" · ");
}

function updateFileMeta(d = S.fpFile.data, lineNo = 0) {
  const text = fileMetaText(d, lineNo);
  setFpMeta(text);
  const meta = $("fpMeta");
  if (meta) meta.title = text;
}

function setFpMeta(text) {
  const meta = String(text ?? "");
  S.fpFile.meta = meta;
  if (S.fpTab === "file" && $("fpMeta")) $("fpMeta").textContent = meta;
}

function setFpFileTitle(title, fullPath = "") {
  S.fpFile.title = title || "文件";
  S.fpFile.fullPath = fullPath || "";
  if (S.fpTab === "file") {
    $("fpTitle").textContent = S.fpFile.title;
    $("fpTitle").title = fullPath || S.fpFile.title;
  }
}

function updateTitleDirty() {
  const t = $("fpTitle");
  if (!t) return;
  t.classList.toggle("dirty", !!(S.fpTab === "file" && S.fpFile.editing && S.fpFile.dirty));
}

function showFilePanel(title, fullPath = "") {
  const panel = $("filePanel");
  if (!panel) return;
  panel.classList.remove("hidden");
  $("fpResize").classList.remove("hidden");
  applyLayoutWidths();
  if (S.fpTab !== "file") switchFpTab("file", { skipLoad: true });
  setFpFileTitle(title, fullPath);
  S.fpFile.data = null;
  S.fpFile.editing = false;
  S.fpFile.dirty = false;
  S.fpEditor = null;
  const body = $("fpBody");
  if (body) body.classList.remove("fp-editing");
  renderFileToolbar();
  updateTitleDirty();
}

function showFileMessage(msg, isError = false) {
  const body = $("fpBody");
  if (!body) return;
  body.classList.remove("fp-editing");
  body.innerHTML = "";
  body.appendChild(el("div", "fp-empty" + (isError ? " fp-error" : ""), msg));
  body.scrollTop = 0;
}

function fpBodyOf(tab) {
  return tab === "changes" ? $("fpChangesBody") : tab === "workspace" ? $("fpWorkspaceBody") : $("fpBody");
}

function switchFpTab(tab, { skipLoad = false } = {}) {
  const dirty = S.fpTab === "file" && tab !== "file" && S.fpFile.editing && S.fpFile.dirty;
  if (dirty) {
    guardUnsaved().then((ok) => { if (ok) switchFpTabNow(tab, { skipLoad }); });
    return;
  }
  switchFpTabNow(tab, { skipLoad });
}

function switchFpTabNow(tab, { skipLoad = false } = {}) {
  const prevTab = S.fpTab;
  if (prevTab === "file" && tab !== "file") {
    if (S.fpFile.data && $("fpBody")?.classList.contains("fp-editing")) {
      renderFpFile({ keepScroll: true });
    }
    S.fpFile.editing = false;
    S.fpFile.dirty = false;
    updateTitleDirty();
  }
  const prevBody = fpBodyOf(prevTab);
  if (prevBody) S.fpScroll[prevTab] = prevBody.scrollTop;
  S.fpTab = tab === "changes" ? "changes" : tab === "workspace" ? "workspace" : "file";
  const isChanges = S.fpTab === "changes";
  const isWorkspace = S.fpTab === "workspace";
  for (const b of document.querySelectorAll(".fp-tab")) {
    const on = b.dataset.fptab === S.fpTab;
    b.classList.toggle("active", on);
    b.setAttribute("aria-selected", on ? "true" : "false");
  }
  $("fpBody").classList.toggle("hidden", S.fpTab !== "file");
  $("fpChangesBody").classList.toggle("hidden", !isChanges);
  $("fpWorkspaceBody").classList.toggle("hidden", !isWorkspace);
  if (isChanges) {
    hideFpNotice();
    $("fpTitle").textContent = "本轮改动";
    $("fpTitle").title = "当前 Run 的文件改动（diff / 接受 / 回滚）";
    $("fpTitle").classList.remove("dirty");
    const n = S.fpChanges.data?.changes?.length ?? (S.wb?.currentRun?.changeCount || 0);
    $("fpMeta").textContent = n ? `${n} 个文件` : "";
    if (!skipLoad) loadChangesPanel().catch(() => {});
  } else if (isWorkspace) {
    $("fpTitle").textContent = "工作区";
    $("fpTitle").title = S.wsRoot || "";
    $("fpTitle").classList.remove("dirty");
    $("fpMeta").textContent = S.wsRoot ? (S.wsRoot.split("/").filter(Boolean).pop() || S.wsRoot) : "";
    if (!skipLoad) renderWorkspacePanel();
  } else {
    $("fpTitle").textContent = S.fpFile.title || "文件";
    $("fpTitle").title = S.fpFile.fullPath || S.fpFile.title || "";
    $("fpMeta").textContent = S.fpFile.meta || "";
    updateTitleDirty();
  }
  renderFileToolbar();
  const nextBody = fpBodyOf(S.fpTab);
  if (nextBody && prevTab !== S.fpTab) nextBody.scrollTop = S.fpScroll[S.fpTab] || 0;
}

/** 打开右侧工作区面板（文件树 + 全文搜索） */
function openWorkspacePanel() {
  $("filePanel").classList.remove("hidden");
  $("fpResize").classList.remove("hidden");
  applyLayoutWidths();
  switchFpTab("workspace");
}

/** 输入框里导入的附件（浏览器 File 对象，没有本地路径）直接在右侧预览 */
function openAttachment(a) {
  if (!a) return;
  if (a.path && a.kind === "binary") { openExternalFile(a.path); return; }
  if (a.kind === "image" && a.dataUrl) {
    openImageLightbox({ src: a.dataUrl, name: a.name, path: a.path || "", size: a.size || 0 });
    return;
  }
  showFilePanel(a.name, a.name);
  S.fpPath = null;
  const kindLabel = a.kind === "image" ? "图片" : a.kind === "text" ? "文本" : "二进制";
  setFpMeta(`${fmtSize(a.size)} · ${kindLabel}`);
  const body = $("fpBody");
  body.innerHTML = "";
  if (a.kind === "image" && a.dataUrl) {
    const img = el("img");
    img.src = a.dataUrl;
    img.alt = a.name;
    body.appendChild(img);
  } else if (a.kind === "text") {
    body.appendChild(renderTextLines(a.text ?? "", { wrap: true }));
  } else {
    body.appendChild(el("div", "fp-empty", "二进制文件，无法预览"));
  }
  body.scrollTop = 0;
}

function renderTextLines(text, { lineNo = 0, wrap = true, max = 6000 } = {}) {
  const box = el("div", "fp-text " + (wrap ? "wrap" : "nowrap"));
  const lines = String(text ?? "").split("\n");
  const shown = Math.min(lines.length, max);
  const frag = document.createDocumentFragment();
  for (let i = 0; i < shown; i++) {
    const row = el("div", "fp-line-row" + (i + 1 === lineNo ? " hl" : ""));
    row.dataset.line = String(i + 1);
    row.appendChild(el("span", "fp-line-no", String(i + 1)));
    row.appendChild(el("span", "fp-line-text", lines[i] || " "));
    frag.appendChild(row);
  }
  box.appendChild(frag);
  if (lines.length > max) {
    box.appendChild(el("div", "fp-line-cut", `… 仅显示前 ${max} 行（共 ${lines.length} 行）`));
  }
  box._hl = box.querySelector(".fp-line-row.hl");
  return box;
}

function parseCsvLite(text, delim) {
  const src = String(text ?? "");
  if (src.includes('"')) return null;
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  if (lines.length < 2) return null;
  const rows = [];
  for (const line of lines) {
    rows.push(line.split(delim).map((s) => s.trim()));
    if (rows.length >= 500) break;
  }
  if ((rows[0] || []).length < 2) return null;
  return rows;
}

function renderCsvView(text, delim) {
  const rows = parseCsvLite(text, delim);
  if (!rows) return null;
  const wrap = el("div", "fp-table-wrap");
  const table = el("table", "fp-table");
  const head = el("thead");
  const hr = el("tr");
  for (const c of rows[0]) hr.appendChild(el("th", null, c));
  head.appendChild(hr);
  table.appendChild(head);
  const body = el("tbody");
  for (const row of rows.slice(1)) {
    const tr = el("tr");
    for (let i = 0; i < rows[0].length; i++) tr.appendChild(el("td", null, row[i] ?? ""));
    body.appendChild(tr);
  }
  table.appendChild(body);
  wrap.appendChild(table);
  if (rows.length >= 500) wrap.appendChild(el("div", "fp-line-cut", "仅显示前 500 行"));
  return wrap;
}

function enhanceMdPreview(container, d) {
  container.querySelectorAll("pre").forEach((pre) => {
    if (pre.parentElement?.classList.contains("code-block")) return;
    const wrap = el("div", "code-block");
    pre.parentNode.insertBefore(wrap, pre);
    wrap.appendChild(pre);
    const btn = el("button", "code-copy", "复制");
    btn.type = "button";
    btn.title = "复制代码";
    btn.onclick = () => copyText(pre.innerText.replace(/\n$/, ""), "代码已复制");
    wrap.appendChild(btn);
  });
  container.addEventListener("click", (e) => {
    const a = e.target.closest?.("a[href]");
    if (!a) return;
    const href = a.getAttribute("href") || "";
    if (!safeUrl(href, "link")) { e.preventDefault(); return; }
    if (/^(https?:|mailto:)/i.test(href)) return;
    if (href.startsWith("#")) {
      e.preventDefault();
      const id = (() => { try { return decodeURIComponent(href.slice(1)); } catch { return href.slice(1); } })();
      if (!id) return;
      const target = container.querySelector(`[id="${cssEscape(id)}"]`) || document.getElementById(id);
      if (target) {
        const top = target.offsetTop - container.offsetTop;
        const body = $("fpBody");
        body.scrollTo({ top: Math.max(0, top - 12), behavior: "smooth" });
      }
      return;
    }
    e.preventDefault();
    const abs = href.startsWith("/") ? href : resolveRelPath(dirnamePosix(d.path), href);
    openFile(abs);
  });
}

function openExternalFile(abs) {
  api("/api/open-file", { method: "POST", body: { path: abs } })
    .then(() => toast("已用系统应用打开"))
    .catch((e) => toast(e.message, true));
}

function renderFileToolbar() {
  const bar = $("fpActions");
  if (!bar) return;
  const d = S.fpFile.data;
  const show = S.fpTab === "file" && d && !d.dir;
  bar.hidden = !show;
  bar.innerHTML = "";
  if (!show) return;
  const busy = isBusy();
  const wrap = wrapEnabledFor(d.path || d.name);
  const mk = (label, icon, opts = {}) => {
    const b = el("button", "fp-act" + (opts.active ? " active" : "") + (opts.primary ? " primary" : ""));
    b.type = "button";
    if (icon) b.insertAdjacentHTML("beforeend", `<span class="ico sm ico-${icon}" aria-hidden="true"></span>`);
    b.appendChild(el("span", null, label));
    if (opts.disabled) b.disabled = true;
    if (opts.title) b.title = opts.title;
    if (opts.onclick) b.onclick = opts.onclick;
    return b;
  };
  if (S.fpFile.editing) {
    bar.appendChild(mk("保存", "save", { primary: true, disabled: busy || !S.fpFile.dirty, title: busy ? "任务运行中，暂不能保存" : "Ctrl+S", onclick: () => saveCurrentFile() }));
    bar.appendChild(mk("放弃", "undo", { onclick: abandonEdit }));
    bar.appendChild(mk("重载", "refresh", { onclick: reloadCurrentFile }));
    bar.appendChild(mk("完成", "check", { onclick: exitEdit }));
    return;
  }
  const editable = d.kind === "text" && d.editable && !d.tooLarge;
  if (isMdPath(d.path)) {
    bar.appendChild(mk(S.fpFile.mdMode === "preview" ? "源码" : "预览", "code", { active: S.fpFile.mdMode === "preview", title: "预览 / 源码", onclick: toggleMdMode }));
  }
  if (d.kind === "text") {
    bar.appendChild(mk("换行", null, { active: wrap, title: wrap ? "自动换行：开" : "自动换行：关", onclick: toggleWrap }));
  }
  if (isJsonPath(d.path) && d.kind === "text") {
    bar.appendChild(mk(S.fpFile.jsonPretty ? "原文" : "美化", "code", { active: S.fpFile.jsonPretty, title: "切换美化 / 原文预览", onclick: toggleJsonPretty }));
  }
  if (isCsvPath(d.path) && d.kind === "text") {
    bar.appendChild(mk(S.fpFile.csvTable ? "原文" : "表格", "file", { active: S.fpFile.csvTable, title: "切换表格 / 原文预览", onclick: toggleCsvTable }));
  }
  if (editable) {
    const inWs = !!relFromAbs(d.path);
    const canEdit = inWs && !busy;
    const title = !inWs ? "只能编辑当前工作区内的文件" : busy ? "任务运行中，暂不能编辑" : "编辑";
    bar.appendChild(mk("编辑", "edit", { disabled: !canEdit, title, onclick: enterEdit }));
  }
  if (d.kind === "image") {
    bar.appendChild(mk("查看原图", "zoom-in", { title: "弹出原图查看器", onclick: () => openImageLightbox({ src: assetUrl(d.asset), name: d.name, path: d.path, size: d.size }) }));
  }
  if (d.path && !d.dir) {
    bar.appendChild(mk("定位", "folder", { title: "在资源管理器中显示", onclick: () => openInExplorer(d.path) }));
    bar.appendChild(mk("外部打开", "export", { title: "用 Windows 默认程序打开", onclick: () => openExternalFile(d.path) }));
  }
}

function toggleWrap() {
  const d = S.fpFile.data;
  if (!d) return;
  setWrapPref(d.path, !wrapEnabledFor(d.path));
  renderFpFile({ keepScroll: true });
  renderFileToolbar();
}
function toggleMdMode() {
  S.fpFile.mdMode = S.fpFile.mdMode === "preview" ? "source" : "preview";
  renderFpFile({ keepScroll: true });
  renderFileToolbar();
}
function toggleJsonPretty() { S.fpFile.jsonPretty = !S.fpFile.jsonPretty; renderFpFile({ keepScroll: true }); renderFileToolbar(); }
function toggleCsvTable() { S.fpFile.csvTable = !S.fpFile.csvTable; renderFpFile({ keepScroll: true }); renderFileToolbar(); }

function syncSaveButton() {
  const b = $("fpActions")?.querySelector(".fp-act.primary");
  if (b) b.disabled = isBusy() || !S.fpFile.dirty;
}

function renderFpFile({ keepScroll = true, scrollToLine = false } = {}) {
  const body = $("fpBody");
  if (!body) return;
  const d = S.fpFile.data;
  const prevScroll = keepScroll ? (S.fpFile.scrollTop || 0) : 0;
  const prevEditScroll = S.fpEditor?.ta?.scrollTop || 0;
  const prevEditValue = S.fpFile.editing && S.fpEditor?.ta ? S.fpEditor.ta.value : null;
  const editing = !!(d && S.fpFile.editing && d.kind === "text");
  body.classList.toggle("fp-editing", editing);
  body.innerHTML = "";
  S.fpEditor = null;
  if (!d) return;

  if (d.dir) {
    const list = el("div", "dir-list");
    for (const e of d.entries || []) {
      const b = el("button", "fp-dir-item", (e.dir ? "▸ " : "  ") + e.name);
      b.type = "button";
      b.onclick = () => openFile(d.path + "/" + e.name);
      list.appendChild(b);
    }
    body.appendChild(list);
    body.scrollTop = 0;
    return;
  }

  if (d.tooLarge) {
    const box = el("div", "fp-empty");
    box.appendChild(el("div", null, "文件超过 1.5MB，未在面板中预览"));
    const btn = el("button", "btn ghost", "用系统应用打开");
    btn.type = "button";
    btn.onclick = () => openExternalFile(d.path);
    box.appendChild(btn);
    body.appendChild(box);
    body.scrollTop = 0;
    return;
  }

  if (d.kind === "image") {
    const wrap = el("div", "fp-img-wrap");
    wrap.title = "点击查看原图";
    const img = el("img");
    img.src = assetUrl(d.asset);
    img.alt = d.name;
    wrap.appendChild(img);
    wrap.onclick = () => openImageLightbox({ src: assetUrl(d.asset), name: d.name, path: d.path, size: d.size });
    const onLoad = () => { d._dims = `${img.naturalWidth}×${img.naturalHeight}`; updateFileMeta(d, S.fpFile.lineNo); };
    img.addEventListener("load", onLoad);
    if (img.complete && img.naturalWidth) onLoad();
    body.appendChild(wrap);
    body.scrollTop = 0;
    return;
  }

  if (d.kind === "binary") {
    const box = el("div", "fp-empty");
    box.appendChild(el("div", null, "二进制文件，无法预览"));
    const btn = el("button", "btn ghost", "用系统应用打开");
    btn.type = "button";
    btn.onclick = () => openExternalFile(d.path);
    box.appendChild(btn);
    body.appendChild(box);
    body.scrollTop = 0;
    return;
  }

  const wrap = wrapEnabledFor(d.path || d.name);

  if (editing) {
    const initLines = String(d.text ?? "").split("\n").length;
    const wrapBox = el("div", "fp-edit " + (wrap ? "wrap" : "nowrap"));
    const gutter = el("div", "fp-edit-gutter");
    const ta = document.createElement("textarea");
    ta.className = "fp-edit-ta";
    ta.spellcheck = false;
    ta.setAttribute("aria-label", d.name || "编辑文件");
    ta.value = prevEditValue != null ? prevEditValue : (d.text ?? "");
    // F-12: 仅行数变化时重建行号栏；不做 6000 行硬截断，超过阈值时提示降级
    const GUTTER_LIMIT = 20000;
    let gutterCount = -1;
    let gutterWarned = false;
    let countTimer = 0;
    const paintGutter = (force = false) => {
      const count = ta.value.split("\n").length;
      if (!force && count === gutterCount) { gutter.scrollTop = ta.scrollTop; return; }
      gutterCount = count;
      if (count > GUTTER_LIMIT) {
        gutter.innerHTML = "";
        const note = el("div", "fp-edit-ln fp-edit-ln-note", `${GUTTER_LIMIT}+`);
        note.title = `共 ${count} 行：行号栏在超过 ${GUTTER_LIMIT} 行时降级显示`;
        gutter.appendChild(note);
        if (!gutterWarned) { gutterWarned = true; toast(`文件共 ${count} 行，行号栏已降级显示`, false); }
      } else {
        const frag = document.createDocumentFragment();
        for (let i = 1; i <= count; i++) frag.appendChild(el("div", "fp-edit-ln", String(i)));
        gutter.innerHTML = "";
        gutter.appendChild(frag);
      }
      gutter.scrollTop = ta.scrollTop;
    };
    ta.addEventListener("input", () => {
      S.fpFile.dirty = ta.value !== S.fpFile.savedText;
      // 行数变化才重建；输入防抖避免每次按键全量 split 大文件
      if (countTimer) clearTimeout(countTimer);
      countTimer = setTimeout(() => { countTimer = 0; paintGutter(false); }, 40);
      updateTitleDirty();
      syncSaveButton();
    });
    ta.addEventListener("scroll", () => {
      gutter.scrollTop = ta.scrollTop;
      S.fpFile.scrollTop = ta.scrollTop;
    });
    ta.addEventListener("keydown", (e) => {
      if (e.key === "Tab" && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        const start = ta.selectionStart, end = ta.selectionEnd;
        ta.setRangeText("  ", start, end, "end");
        ta.dispatchEvent(new Event("input", { bubbles: true }));
      }
    });
    wrapBox.appendChild(gutter);
    wrapBox.appendChild(ta);
    body.appendChild(wrapBox);
    S.fpEditor = { ta, gutter, paintGutter };
    paintGutter(true);
    const targetScroll = keepScroll ? (S.fpFile.scrollTop || prevEditScroll) : 0;
    ta.scrollTop = targetScroll;
    gutter.scrollTop = targetScroll;
    updateTitleDirty();
    return;
  }

  // Markdown 渲染预览
  if (isMdPath(d.path) && S.fpFile.mdMode === "preview") {
    const container = el("div", "md-preview " + (wrap ? "wrap" : "nowrap"));
    try {
      container.innerHTML = md(d.text ?? "", { resolveImage: (src) => resolveMdAsset(src, d.path) });
    } catch {
      container.textContent = d.text ?? "";
    }
    enhanceMdPreview(container, d);
    body.appendChild(container);
  } else {
    let text = d.text ?? "";
    let jsonValid = null;
    if (isJsonPath(d.path)) {
      try {
        const parsed = JSON.parse(text);
        jsonValid = true;
        if (S.fpFile.jsonPretty) text = JSON.stringify(parsed, null, 2);
      } catch (e) {
        jsonValid = false;
        body.appendChild(el("div", "fp-notice err", `JSON 非法：${e.message}`));
      }
      if (jsonValid) body.appendChild(el("div", "fp-notice ok", "JSON 合法"));
    }
    if (isCsvPath(d.path) && S.fpFile.csvTable) {
      const t = renderCsvView(d.text ?? "", d.path.toLowerCase().endsWith(".tsv") ? "\t" : ",");
      if (t) {
        body.appendChild(t);
      } else {
        body.appendChild(el("div", "fp-notice", "复杂引号内容已降级为文本预览"));
        body.appendChild(renderTextLines(text, { lineNo: S.fpFile.lineNo, wrap }));
      }
    } else {
      body.appendChild(renderTextLines(text, { lineNo: S.fpFile.lineNo, wrap }));
    }
  }

  if (scrollToLine) {
    const hl = body.querySelector(".fp-line-row.hl");
    if (hl) body.scrollTop = Math.max(0, (hl.offsetTop || 0) - body.clientHeight / 3);
    else body.scrollTop = 0;
  } else {
    body.scrollTop = prevScroll;
  }
  S.fpFile.scrollTop = body.scrollTop;
}

function enterEdit() {
  const d = S.fpFile.data;
  if (!d || d.kind !== "text" || !d.editable || !d.path) return;
  if (!relFromAbs(d.path)) { toast("只能编辑当前工作区内的文件", true); return; }
  if (isBusy()) { toast("任务运行中，暂不能编辑", true); return; }
  S.fpFile.savedText = d.text ?? "";
  S.fpFile.editing = true;
  S.fpFile.dirty = false;
  renderFileToolbar();
  renderFpFile({ keepScroll: true });
  updateTitleDirty();
  try { S.fpEditor?.ta?.focus(); } catch {}
}

function abandonEdit() {
  if (!S.fpFile.editing) return;
  S.fpFile.editing = false;
  S.fpFile.dirty = false;
  if (S.fpFile.data) S.fpFile.data.text = S.fpFile.savedText;
  renderFileToolbar();
  renderFpFile({ keepScroll: true });
  updateTitleDirty();
  toast("已放弃修改");
}

function exitEditNow() {
  if (S.fpFile.data) S.fpFile.data.text = S.fpFile.savedText;
  S.fpFile.editing = false;
  S.fpFile.dirty = false;
  renderFileToolbar();
  renderFpFile({ keepScroll: true });
  updateTitleDirty();
}

function exitEdit() {
  if (!S.fpFile.editing) return;
  if (!S.fpFile.dirty) { exitEditNow(); return; }
  appConfirm({
    title: "退出编辑",
    message: "有未保存的修改，放弃并退出编辑？",
    confirmText: "放弃修改",
    danger: true,
  }).then((ok) => { if (ok) exitEditNow(); });
}

async function guardUnsaved() {
  if (!(S.fpTab === "file" && S.fpFile.editing && S.fpFile.dirty)) return true;
  const ok = await appConfirm({
    title: "放弃未保存的修改",
    message: "当前文件有未保存的修改，确定放弃吗？",
    confirmText: "放弃修改",
    danger: true,
  });
  if (!ok) return false;
  if (S.fpFile.data) S.fpFile.data.text = S.fpFile.savedText;
  S.fpFile.editing = false;
  S.fpFile.dirty = false;
  updateTitleDirty();
  return true;
}

async function refreshAfterSave(d) {
  const rel = relFromAbs(d.path);
  if (rel != null) await refreshTreeDir(parentOfRel(rel));
  updateFileMeta(d, S.fpFile.lineNo);
}

function closeConflict() {
  const ov = $("conflictOverlay");
  if (ov) ov.hidden = true;
  S.fpConflict = null;
}

async function saveCurrentFile({ force = false } = {}) {
  if (!S.fpFile.editing) return;
  if (isBusy()) { toast("任务运行中，暂不能保存", true); return; }
  const ta = S.fpEditor?.ta;
  const d = S.fpFile.data;
  if (!ta || !d) return;
  const content = ta.value;
  const prevContent = S.fpFile.savedText;
  try {
    const r = await api("/api/file", {
      method: "PUT",
      body: {
        path: d.path,
        content,
        expectedHash: force ? undefined : d.hash,
        expectedMtimeMs: force ? undefined : d.mtimeMs,
        force,
      },
    });
    d.text = content;
    d.hash = r.hash;
    d.mtimeMs = r.mtimeMs;
    d.lines = r.lines;
    d.size = r.size;
    d.eol = r.eol;
    d.bom = r.bom;
    S.fpFile.savedText = content;
    S.fpFile.dirty = false;
    updateTitleDirty();
    renderFileToolbar();
    await refreshAfterSave(d);
    toast("已保存", false, {
      action: { label: "撤销", fn: () => undoSave(d, prevContent, r.hash) },
      ms: 6000,
    });
  } catch (e) {
    if (e.status === 409 && e.data?.conflict) {
      S.fpConflict = { conflict: e.data.conflict };
      const txt = $("conflictText");
      if (txt) txt.textContent = "磁盘上的文件内容已发生变化，请选择重新加载或覆盖保存。";
      openModalFocus($("conflictOverlay"), $("conflictReload"));
      return;
    }
    toast(e.message || "保存失败", true);
  }
}

async function undoSave(d, prevContent, expectedHash) {
  if (isBusy()) { toast("任务运行中，暂不能修改文件", true); return; }
  try {
    const r = await api("/api/file", {
      method: "PUT",
      body: { path: d.path, content: prevContent, expectedHash, force: false },
    });
    d.text = prevContent;
    d.hash = r.hash;
    d.mtimeMs = r.mtimeMs;
    d.lines = r.lines;
    d.size = r.size;
    S.fpFile.savedText = prevContent;
    S.fpFile.dirty = false;
    if (S.fpEditor?.ta) {
      S.fpEditor.ta.value = prevContent;
      S.fpEditor.paintGutter?.();
    }
    updateTitleDirty();
    renderFileToolbar();
    if (!S.fpFile.editing) renderFpFile({ keepScroll: true });
    await refreshAfterSave(d);
    toast("已撤销保存");
  } catch (e) {
    toast(e.message, true);
  }
}

async function reloadCurrentFile() {
  const d = S.fpFile.data;
  if (!d || !d.path) return;
  if (S.fpFile.dirty) {
    const ok = await appConfirm({
      title: "重新加载文件",
      message: "放弃未保存的修改并重新加载？",
      confirmText: "放弃并重新加载",
      danger: true,
    });
    if (!ok) return;
  }
  try {
    const fresh = await api(`/api/file?path=${encodeURIComponent(d.path)}`);
    S.fpFile.data = fresh;
    S.fpFile.savedText = fresh.text ?? "";
    S.fpFile.dirty = false;
    S.fpEditor = null;
    updateFileMeta(fresh, S.fpFile.lineNo);
    renderFileToolbar();
    renderFpFile({ keepScroll: true });
    updateTitleDirty();
    toast("已重新加载");
  } catch (e) {
    toast(e.message, true);
  }
}

function applyConflictReload() {
  const c = S.fpConflict?.conflict;
  const d = S.fpFile.data;
  if (!c || !d) { closeConflict(); return; }
  Object.assign(d, {
    text: c.text ?? "",
    hash: c.hash,
    mtimeMs: c.mtimeMs,
    lines: c.lines,
    size: c.size,
    eol: c.eol,
    bom: c.bom,
  });
  S.fpFile.savedText = d.text;
  S.fpFile.dirty = false;
  S.fpEditor = null;
  closeConflict();
  updateTitleDirty();
  renderFileToolbar();
  renderFpFile({ keepScroll: true });
  updateFileMeta(d, S.fpFile.lineNo);
  toast("已重新加载磁盘上的版本");
}

async function openFile(path, opts = {}) {
  const raw = String(path ?? "");
  const fallbackName = raw.split("/").pop() || "文件";
  if (S.fpFile.editing && S.fpFile.dirty) {
    if (!(await guardUnsaved())) return;
  }
  S.fpFile.editing = false;
  S.fpFile.dirty = false;
  showFilePanel(fallbackName, raw);
  setFpMeta("");
  S.fpPath = null;
  S.fpFile.data = null;
  renderFileToolbar();
  updateTitleDirty();
  showFileMessage("加载中…");
  const lineNo = Number(opts.line) || 0;
  try {
    const data = await api(`/api/file?path=${encodeURIComponent(raw)}`);
    S.fpPath = data.path;
    S.fpFile.data = data;
    S.fpFile.savedText = data.text ?? "";
    S.fpFile.editing = false;
    S.fpFile.dirty = false;
    S.fpFile.mdMode = (lineNo && isMdPath(data.path)) ? "source" : "preview";
    S.fpFile.jsonPretty = true;
    S.fpFile.csvTable = true;
    S.fpFile.lineNo = lineNo;
    S.fpFile.scrollTop = 0;
    S.fpFile.imgActual = false;
    setFpFileTitle(data.name, data.path);
    if (S.fpTab !== "file") switchFpTab("file", { skipLoad: true });
    updateFileMeta(data, lineNo);
    renderFileToolbar();
    renderFpFile({ keepScroll: false, scrollToLine: !!lineNo });
    updateTitleDirty();
  } catch (e) {
    showFilePanel(fallbackName, raw);
    setFpMeta("");
    S.fpPath = null;
    S.fpFile.data = null;
    renderFileToolbar();
    showFileMessage(`无法打开文件：${e.message || e}`, true);
    toast(e.message, true);
  }
}

function closeFilePanel() {
  if (S.fpTab === "file" && S.fpFile.editing && S.fpFile.dirty) {
    guardUnsaved().then((ok) => { if (ok) closeFilePanelNow(); });
    return;
  }
  closeFilePanelNow();
}

function closeFilePanelNow() {
  if (S.fpFile.data && $("fpBody")?.classList.contains("fp-editing")) {
    renderFpFile({ keepScroll: true });
  }
  hideFpNotice();
  $("filePanel").classList.add("hidden");
  $("fpResize").classList.add("hidden");
  applyLayoutWidths();
  S.fpPath = null;
  S.fpFile.editing = false;
  S.fpFile.dirty = false;
  updateTitleDirty();
}

// ---------------- 本轮改动面板（复用 /workbench.html 的 diff / 接受 / 回滚 API） ----------------
function normalizeChangePath(p) {
  return String(p || "").replace(/\\/g, "/").replace(/\/+$/, "");
}

function findChangeByPath(changes, rawPath) {
  const want = normalizeChangePath(rawPath);
  if (!want) return null;
  const exact = (changes || []).find((c) => {
    const p = normalizeChangePath(c.path);
    const r = normalizeChangePath(c.relPath);
    return p === want || r === want || c.id === rawPath;
  });
  if (exact) return exact;
  return (changes || []).find((c) => {
    const p = normalizeChangePath(c.path);
    const r = normalizeChangePath(c.relPath);
    return p.endsWith("/" + want) || want.endsWith("/" + r) || p.endsWith(want);
  }) || null;
}

function changeKindLabel(c) {
  if (c.kind === "create") return "A";
  if (c.kind === "delete") return "D";
  return "M";
}

function changeReasonLabel(reason) {
  const map = {
    stale: "文件在运行后又被修改，需要确认后强制回滚",
    binary: "二进制文件，需手动处理",
    "too-large": "文件过大，需手动处理",
    "no-backup": "缺少检查点备份，需手动处理",
    "no-checkpoint": "缺少检查点，需手动处理",
    "checkpoint-error": "检查点备份失败，需手动处理",
    "already-rolled-back": "已经回滚过",
    "is-directory": "目标是目录，已跳过",
    "path-mismatch": "路径校验不通过",
    "unsafe-target": "路径边界校验不通过",
    "unsafe-backup": "备份路径校验不通过",
    error: "操作出错",
  };
  return map[reason] || reason || "未知原因";
}

function renderDiffLines(unified) {
  const lines = String(unified || "").split("\n");
  const body = lines.map((line) => {
    let cls = "ctx";
    if (line.startsWith("@@")) cls = "hunk";
    else if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff ") || line.startsWith("index ")) cls = "meta";
    else if (line.startsWith("+")) cls = "add";
    else if (line.startsWith("-")) cls = "del";
    else if (line.startsWith("\\")) cls = "meta";
    return `<span class="diff-line ${cls}">${esc(line) || " "}</span>`;
  }).join("\n");
  return `<pre>${body}</pre>`;
}

let fpNoticeTimer = 0;
function hideFpNotice() {
  const bar = $("fpNotice");
  if (bar) bar.hidden = true;
  clearTimeout(fpNoticeTimer);
}
function showFpNotice(count) {
  const bar = $("fpNotice");
  if (!bar) return;
  const txt = $("fpNoticeText");
  if (txt) txt.textContent = count > 0 ? `检测到 ${count} 个文件改动` : "检测到文件改动";
  bar.hidden = false;
  clearTimeout(fpNoticeTimer);
  fpNoticeTimer = setTimeout(() => hideFpNotice(), 15000);
}
function flashChangesTab() {
  const tab = $("fpTabChanges");
  if (!tab) return;
  tab.classList.remove("flash");
  void tab.offsetWidth;
  tab.classList.add("flash");
  setTimeout(() => tab.classList.remove("flash"), 1600);
}
/** 文件出现改动时的提示：右边栏没开就先打开；开着则弹提示条 */
function handleFileChangesNotice(count) {
  const n = Number(count) || 0;
  const panel = $("filePanel");
  if (!panel) return;
  const wasHidden = panel.classList.contains("hidden");
  if (wasHidden) {
    panel.classList.remove("hidden");
    $("fpResize").classList.remove("hidden");
    applyLayoutWidths();
  }
  flashChangesTab();
  if (wasHidden) {
    hideFpNotice();
    if (S.fpTab !== "changes") switchFpTab("changes", { skipLoad: true });
    loadChangesPanel(true).catch(() => {});
    toast(n ? `检测到 ${n} 个文件改动` : "检测到文件改动");
  } else if (S.fpTab === "changes") {
    hideFpNotice();
    scheduleChangesRefresh(100);
  } else {
    showFpNotice(n);
    loadChangesPanel(false).catch(() => {});
    toast(n ? `检测到 ${n} 个文件改动` : "检测到文件改动");
  }
}

function updateChangesCountBadge(n) {
  const count = Number(n) || 0;
  const tab = $("fpChgCount");
  if (tab) { tab.hidden = !count; tab.textContent = String(count); }
  const badge = $("changesBadge");
  if (badge) { badge.hidden = !count; badge.textContent = String(count); }
}

function renderChangesPanel() {
  const box = $("fpChangesBody");
  if (!box) return;
  const st = S.fpChanges;
  if (S.fpTab === "changes") {
    const n = st.data?.changes?.length ?? (S.wb?.currentRun?.changeCount || 0);
    $("fpMeta").textContent = n ? `${n} 个文件` : "";
  }
  updateChangesCountBadge(st.data?.changes?.length ?? (S.wb?.currentRun?.changeCount || 0));
  if (st.loading && !st.data) {
    box.innerHTML = '<div class="fp-empty">加载本轮改动…</div>';
    return;
  }
  if (st.error) {
    box.innerHTML = `<div class="fp-empty fp-error">读取改动失败：${esc(st.error)}</div>`;
    return;
  }
  const data = st.data;
  if (!data) {
    box.innerHTML = '<div class="fp-empty">还没有可查看的 Run 改动</div>';
    return;
  }
  const run = data.run || {};
  const runId = data.runId || st.runId;
  const changes = data.changes || [];
  const busy = st.busy;
  const statusText = run.status ? ` · ${run.status}` : "";
  const promptText = run.promptPreview ? String(run.promptPreview).replace(/\s+/g, " ").slice(0, 80) : "";
  let html = `<div class="chg-head">
    <span class="chg-run" title="${esc(runId || "")}">${esc(runId || "")}${esc(statusText)}</span>
    ${changes.length ? `<span class="chg-actions">
      <button class="chg-btn ok" data-chg-act="all-accept" data-run="${esc(runId)}" ${busy ? "disabled" : ""}>全部接受</button>
      <button class="chg-btn danger" data-chg-act="all-rollback" data-run="${esc(runId)}" ${busy ? "disabled" : ""}>全部回滚</button>
    </span>` : ""}
  </div>`;
  if (promptText) html += `<div class="chg-note">${esc(promptText)}</div>`;
  if (!changes.length) {
    html += data.hasBash
      ? `<div class="chg-note">本 Run 只执行了命令或没有文件工具改动；bash 直接改动的文件无法自动追踪，请手动检查。</div>`
      : '<div class="fp-empty">本次 Run 没有文件改动</div>';
    html += `<div class="chg-note">完整运行时间线可在 <a href="/workbench.html" target="_blank" style="color:var(--accent)">状态调试页</a> 查看。</div>`;
    box.innerHTML = html;
    return;
  }
  const baseline = data.baseline;
  if (baseline && baseline.isRepo === false) {
    html += `<div class="chg-note">非 git 目录：改动通过检查点备份对比生成，回滚依赖备份。</div>`;
  } else if (baseline && Array.isArray(baseline.dirty) && baseline.dirty.length) {
    html += `<div class="chg-note">Run 开始前工作区已有 ${baseline.dirty.length} 个未提交改动，已从本次改动中隔离。</div>`;
  }
  html += `<div class="chg-list">` + changes.map((c) => {
    const key = `${runId}::${c.path}`;
    const open = S.openDiffs.has(key);
    const d = c.diff || {};
    const hasStat = d.additions != null || d.deletions != null;
    let metaNote = "";
    if (d.binary) metaNote = "二进制，需手动处理";
    else if (d.tooLarge) metaNote = "文件过大，需手动处理";
    else if (d.error) metaNote = "diff 获取失败";
    else if (d.baselineFiltered) metaNote = "仅本次改动";
    let diffHtml = "";
    if (open) {
      if (d.unified) diffHtml = renderDiffLines(d.unified);
      else if (d.binary) diffHtml = `<pre class="diff-msg">二进制文件不生成 diff，需手动处理。</pre>`;
      else if (d.tooLarge) diffHtml = `<pre class="diff-msg">文件超过大小上限，不生成 diff，需手动处理。</pre>`;
      else if (d.error) diffHtml = `<pre class="diff-msg">diff 获取失败：${esc(d.error)}</pre>`;
      else if (c.diffAt == null) diffHtml = `<pre class="diff-msg">正在采集 diff…</pre>`;
      else diffHtml = `<pre class="diff-msg">无差异（或内容未变化）</pre>`;
    }
    const status = c.status || "pending";
    const canAct = status !== "rolled-back";
    return `<div class="chg-item" data-chg-item="${esc(c.path)}">
      <div class="chg-row" data-chg-act="toggle" data-run="${esc(runId)}" data-path="${esc(c.path)}">
        <span class="kind-badge ${esc(c.kind || "edit")}" title="${esc(c.kind || "edit")}">${changeKindLabel(c)}</span>
        <span class="chg-path" title="${esc(c.path)}">${esc(c.relPath || c.path)}</span>
        ${metaNote ? `<span class="chg-meta-note" title="${esc(metaNote)}">${esc(metaNote)}</span>`
          : `<span class="chg-stat">${hasStat ? `<span class="add">+${d.additions ?? 0}</span> <span class="del">-${d.deletions ?? 0}</span>` : "—"}</span>`}
        <span class="chg-status ${esc(status)}">${esc(status === "pending" ? "待确认" : status === "accepted" ? "已接受" : status === "rolled-back" ? "已回滚" : status === "stale" ? "运行后又被修改" : status)}</span>
        <span class="chg-btns">
          ${canAct ? `<button class="chg-btn ok" data-chg-act="accept" data-run="${esc(runId)}" data-path="${esc(c.path)}" ${busy ? "disabled" : ""}>接受</button>
          <button class="chg-btn danger" data-chg-act="rollback" data-run="${esc(runId)}" data-path="${esc(c.path)}" ${busy ? "disabled" : ""}>回滚</button>` : ""}
        </span>
      </div>
      ${open ? `<div class="chg-diff">${diffHtml}</div>` : ""}
    </div>`;
  }).join("") + "</div>";
  if (data.hasBash) html += `<div class="chg-note">包含 bash 命令，其直接改动的文件无法自动追踪，请手动检查。</div>`;
  box.innerHTML = html;
}

let changesRefreshTimer = null;
function scheduleChangesRefresh(delay = 240) {
  if (changesRefreshTimer) clearTimeout(changesRefreshTimer);
  changesRefreshTimer = setTimeout(() => {
    changesRefreshTimer = null;
    if (S.fpTab === "changes" && !$("filePanel").classList.contains("hidden")) {
      loadChangesPanel().catch(() => {});
    }
  }, delay);
}

async function loadChangesPanel(showLoading = false) {
  if (S.fpChanges.busy) return;
  let runId = S.wb?.currentRunId || S.wb?.currentRun?.id || null;
  if (!runId) {
    try {
      const r = await api("/api/workbench/runs?limit=1&full=1");
      runId = r.currentRunId || (r.runs && r.runs[r.runs.length - 1]?.id) || null;
    } catch {}
  }
  if (!runId) {
    S.fpChanges = { ...S.fpChanges, runId: null, data: null, loading: false, error: null };
    renderChangesPanel();
    return;
  }
  const seq = ++S.chgLoadSeq;
  if (showLoading && (!S.fpChanges.data || S.fpChanges.runId !== runId)) {
    S.fpChanges.loading = true;
    renderChangesPanel();
  }
  try {
    const data = await api(`/api/workbench/run/${encodeURIComponent(runId)}/changes`);
    if (seq !== S.chgLoadSeq) return;
    S.fpChanges = { ...S.fpChanges, runId, data, loading: false, error: null };
    let focus = S.chgFocusPath;
    if (focus) {
      const ch = findChangeByPath(data.changes || [], focus);
      S.chgFocusPath = null;
      if (ch) {
        S.openDiffs.add(`${runId}::${ch.path}`);
        if (!ch.diffAt || ch.afterHash === undefined || ch.afterExists === undefined) {
          api(`/api/workbench/run/${encodeURIComponent(runId)}/diff?path=${encodeURIComponent(ch.path)}`)
            .then(() => { if (S.fpTab === "changes") loadChangesPanel().catch(() => {}); })
            .catch(() => {});
        }
      }
    }
    renderChangesPanel();
    const targetPath = focus && findChangeByPath(data.changes || [], focus)?.path;
    if (targetPath) {
      const item = $("fpChangesBody").querySelector(`[data-chg-item="${CSS.escape(String(targetPath))}"]`);
      if (item) item.scrollIntoView({ block: "center" });
    }
  } catch (e) {
    if (seq !== S.chgLoadSeq) return;
    S.fpChanges = { ...S.fpChanges, runId, loading: false, error: e.message || String(e) };
    renderChangesPanel();
  }
}

async function openChangesPanel(focusPath = null) {
  $("filePanel").classList.remove("hidden");
  $("fpResize").classList.remove("hidden");
  applyLayoutWidths();
  S.chgFocusPath = focusPath || null;
  switchFpTab("changes", { skipLoad: true });
  await loadChangesPanel(true).catch(() => {});
}

function toggleChangeDiff(runId, path) {
  const key = `${runId}::${path}`;
  if (S.openDiffs.has(key)) {
    S.openDiffs.delete(key);
    renderChangesPanel();
    return;
  }
  S.openDiffs.add(key);
  renderChangesPanel();
  const data = S.fpChanges.data;
  const ch = data && findChangeByPath(data.changes || [], path);
  if (ch && (!ch.diffAt || ch.afterHash === undefined || ch.afterExists === undefined)) {
    api(`/api/workbench/run/${encodeURIComponent(runId)}/diff?path=${encodeURIComponent(ch.path)}`)
      .then(() => { if (S.fpTab === "changes") loadChangesPanel().catch(() => {}); })
      .catch(() => {});
  }
}

async function changeAction(runId, action, path, force = false) {
  if (S.fpChanges.busy) return;
  S.fpChanges.busy = true;
  renderChangesPanel();
  let retryForce = false;
  try {
    const body = {};
    if (path) body.path = path;
    if (action === "rollback" && force) body.force = true;
    const data = await api(`/api/workbench/run/${encodeURIComponent(runId)}/changes/${action}`, { method: "POST", body });
    if (data.ok === false && data.stale) {
      const names = (data.skipped || []).map((s) => `- ${s.relPath || s.path}：${changeReasonLabel(s.reason)}`).join("\n");
      retryForce = await appConfirm({
        title: "强制回滚",
        message: "以下文件在运行后又被修改过，回滚会覆盖当前内容：",
        detail: names,
        confirmText: "确定强制回滚",
        danger: true,
      });
    } else if (data.skipped && data.skipped.length) {
      const names = data.skipped.map((s) => `- ${s.relPath || s.path}：${changeReasonLabel(s.reason)}${s.error ? `（${s.error}）` : ""}`).join("\n");
      await appAlert({
        title: "部分文件未回滚",
        message: `已回滚 ${data.rolledBack?.length || 0} 个，以下文件未回滚：`,
        detail: names,
        confirmText: "知道了",
      });
    } else if (action === "accept") {
      toast("已接受");
    } else if (action === "rollback" && data.rolledBack?.length) {
      toast(`已回滚 ${data.rolledBack.length} 个文件`);
    }
  } catch (e) {
    toast(`操作失败：${e.message || e}`, true);
  } finally {
    S.fpChanges.busy = false;
    await loadChangesPanel().catch(() => {});
  }
  if (retryForce) return changeAction(runId, "rollback", path, true);
}

function bindChangesPanelEvents() {
  $("fpChangesBody").addEventListener("click", (e) => {
    const elAct = e.target.closest("[data-chg-act]");
    if (!elAct) return;
    const act = elAct.dataset.chgAct;
    const runId = elAct.dataset.run;
    const path = elAct.dataset.path || null;
    if (act === "toggle") { if (path) toggleChangeDiff(runId, path); return; }
    if (act === "accept" || act === "rollback" || act === "all-accept" || act === "all-rollback") {
      e.preventDefault();
      e.stopPropagation();
      const action = act === "accept" || act === "all-accept" ? "accept" : "rollback";
      changeAction(runId, action, path);
    }
  });
  for (const b of document.querySelectorAll(".fp-tab")) {
    b.onclick = () => switchFpTab(b.dataset.fptab);
  }
}

// ---------------- 工作台摘要：审批徽章 / 改动徽章 / 通知 ----------------
function updateWorkbenchBadges(wb) {
  if (!wb) return;
  const pending = wb.approvals?.pending || [];
  const pendingN = pending.length;
  const btn = $("approvalBtn");
  if (btn) {
    btn.hidden = pendingN === 0;
    $("approvalBadge").textContent = String(pendingN);
    btn.title = pendingN ? `审批中心：${pendingN} 项待确认` : "审批中心";
  }
  const bar = $("approvalBar");
  if (bar) {
    if (!pendingN) {
      bar.hidden = true;
    } else {
      bar.hidden = false;
      const first = pending[0] || {};
      const title = first.title || first.message || "扩展请求";
      $("approvalBarTitle").textContent = pendingN > 1 ? `有 ${pendingN} 项需要你确认` : "有 1 项需要你确认";
      $("approvalBarSub").textContent = [first.project, title].filter(Boolean).join(" · ");
      $("approvalBarBtn").textContent = pendingN > 1 ? "查看全部" : "去处理";
    }
  }
  const changeN = wb.currentRun?.changeCount || 0;
  const badge = $("changesBadge");
  if (badge) {
    const loadedN = S.fpChanges.data?.runId === wb.currentRunId ? (S.fpChanges.data?.changes?.length ?? 0) : null;
    const n = loadedN != null ? loadedN : changeN;
    badge.hidden = !n;
    badge.textContent = String(n);
  }
}

/** 聚焦某条审批：优先滚到聊天里的内联卡片，没有则打开审批中心并定位 */
function focusApproval(id) {
  const entry = S.uiRequests.get(id);
  if (entry?.card && entry.card.isConnected) {
    try { entry.card.scrollIntoView({ block: "center", behavior: "smooth" }); } catch {}
    entry.card.classList.add("focus-flash");
    setTimeout(() => entry.card.classList.remove("focus-flash"), 1400);
    const btns = entry.card.querySelectorAll(".ui-btns button");
    const safe = [...btns].find((b) => !/拒绝|取消/.test(b.textContent || "")) || btns[0];
    try { safe?.focus(); } catch {}
    return;
  }
  openApprovalCenter(id).catch(() => {});
}

/** 审批中心/闸门：把工作台里的待审批与聊天里的内联卡对齐 */
function reconcileApprovalCards(wb) {
  const pending = wb.approvals?.pending || [];
  const ids = new Set(pending.map((a) => String(a.id)));
  const now = Date.now();
  for (const [id, entry] of [...S.uiRequests.entries()]) {
    if (entry.busy) continue;
    if (ids.has(String(id))) continue;
    // summary 可能比 ui_request 晚到，给新卡 1.5s 宽限；已结束（过期/外部处理）则清理
    if (now - (entry.createdAt || 0) > 1500 && (wb.updatedAt || 0) >= (entry.createdAt || 0)) {
      try { entry.card?.remove(); } catch {}
      S.uiRequests.delete(id);
    }
  }
  for (const a of pending) {
    if (!a || a.id == null || !APPROVAL_METHODS.has(a.method)) continue;
    if (!S.uiRequests.has(a.id)) renderUiRequest(a);
  }
}

async function focusSessionForNotification(sessionFile) {
  try { window.focus(); } catch {}
  if (sessionFile && sessionFile !== S.activePath) {
    await openSession(sessionFile).catch(() => {});
  } else {
    scrollBottom(true);
  }
}

function handleWorkbenchNotifications(wb) {
  const pending = wb.approvals?.pending || [];
  const pendingIds = new Set(pending.map((a) => String(a.id)));
  if (!S.wbInited) {
    S.wbInited = true;
    S.wbLastPending = pendingIds;
    S.wbLastRun = wb.currentRun ? { id: wb.currentRun.id, status: wb.currentRun.status } : null;
    return;
  }
  for (const a of pending) {
    if (S.wbLastPending.has(String(a.id))) continue;
    const title = a.method === "confirm" ? "等待确认" : "等待你的输入";
    const body = [a.title, a.message].filter(Boolean).join(" · ") || approvalMethodLabel(a.method);
    showSystemNotification({
      key: `approval:${a.id}`,
      title,
      body,
      tag: `pi-approval-${a.id}`,
      onClick: () => focusApproval(a.id),
    });
  }
  S.wbLastPending = pendingIds;

  const cur = wb.currentRun;
  const prev = S.wbLastRun;
  if (cur) {
    const activeStatus = ["running", "waiting", "retrying"];
    if (prev && prev.id === cur.id && activeStatus.includes(prev.status) && cur.status !== prev.status) {
      const prompt = String(cur.promptPreview || "").replace(/\s+/g, " ").slice(0, 80);
      const sessionFile = wb.session?.file || null;
      if (cur.status === "done") {
        showSystemNotification({
          key: `run:${cur.id}:${cur.status}`, title: "任务完成", body: prompt,
          tag: `pi-run-${cur.id}`, onClick: () => focusSessionForNotification(sessionFile),
        });
      } else if (cur.status === "failed") {
        showSystemNotification({
          key: `run:${cur.id}:${cur.status}`, title: "任务失败", body: cur.error || prompt,
          tag: `pi-run-${cur.id}`, onClick: () => focusSessionForNotification(sessionFile),
        });
      } else if (cur.status === "interrupted") {
        showSystemNotification({
          key: `run:${cur.id}:${cur.status}`, title: "任务被中断", body: cur.error || prompt,
          tag: `pi-run-${cur.id}`, onClick: () => focusSessionForNotification(sessionFile),
        });
      } else if (cur.status === "aborted") {
        // 用户主动停止：给中性 toast，不发错误通知
        toast("任务已停止");
      }
    }
    S.wbLastRun = { id: cur.id, status: cur.status };
  } else {
    S.wbLastRun = null;
  }
}

let runDetailTimer = 0;
function scheduleRunDetailRefresh(delay = 260) {
  clearTimeout(runDetailTimer);
  runDetailTimer = setTimeout(() => {
    runDetailTimer = 0;
    const id = S.wb?.currentRun?.id;
    if (S.runOpen && id) loadRunDetail(id, { silent: true }).catch(() => {});
  }, delay);
}

function onWorkbenchSummary(wb) {
  if (!wb) return;
  S.wb = wb;
  updateWorkbenchBadges(wb);
  reconcileApprovalCards(wb);
  handleWorkbenchNotifications(wb);
  if (wb.sessionStates) applySessionStates(wb.sessionStates);
  renderRunStrip(wb);
  refreshBusyUi();

  const pendingSig = (wb.approvals?.pending || []).map((a) => a.id).join("|");
  if (pendingSig !== S.apvSig) {
    S.apvSig = pendingSig;
    if (S.apvOpen) scheduleApprovalsRefresh();
  }
  const cur = wb.currentRun;
  const runSig = cur
    ? `${cur.id}:${cur.status || ""}:${cur.stepCount ?? ""}:${cur.changeCount ?? ""}:${cur.endedAt || ""}`
    : "";
  if (runSig !== S.wbRunSig) {
    S.wbRunSig = runSig;
    if (S.fpTab === "changes" && !$("filePanel").classList.contains("hidden")) scheduleChangesRefresh(100);
    if (S.runOpen && cur) scheduleRunDetailRefresh();
  }

  // 文件出现新的改动：弹右边栏提示（右边栏没开时先打开）
  const runKey = cur?.id || null;
  const changeCount = Number(cur?.changeCount) || 0;
  if (!S.wbChangeSeen) {
    S.wbChangeSeen = { runId: runKey, count: changeCount };
  } else if (runKey !== S.wbChangeSeen.runId) {
    const prevRun = S.wbChangeSeen.runId;
    const activeStatus = ["running", "waiting", "retrying"].includes(cur?.status || "");
    S.wbChangeSeen = { runId: runKey, count: changeCount };
    if (runKey && prevRun && changeCount > 0 && activeStatus) handleFileChangesNotice(changeCount);
  } else if (changeCount > S.wbChangeSeen.count) {
    S.wbChangeSeen.count = changeCount;
    handleFileChangesNotice(changeCount);
  } else if (changeCount < S.wbChangeSeen.count) {
    S.wbChangeSeen.count = changeCount;
    if (changeCount === 0) hideFpNotice();
  }
}

// ---------------- 桌宠 ----------------
const PET_LABEL = {
  idle: "待机", running: "干活中", "running-right": "冲刺中", "running-left": "冲刺中",
  review: "思考中", waiting: "等你确认", failed: "出错了", waving: "打招呼", jumping: "蹦跶",
};

function isPetDndActive() {
  return (S.petConfig?.dndUntil || 0) > Date.now();
}

function applyPetConfig(cfg) {
  if (!cfg) return;
  S.petConfig = cfg;
  const r = Math.max(0, Math.min(1200, Math.round(Number(cfg.gazeRadius) || 0)));
  if ($("petGazeOn")) $("petGazeOn").checked = r > 0;
  if ($("petGazeRadius")) $("petGazeRadius").value = r;
  if ($("petGazeOut")) $("petGazeOut").textContent = r > 0 ? `${r} px` : "关闭";
  const speed = Number(cfg.speed) || 1;
  if ($("petSpeedSeg")) {
    for (const b of $("petSpeedSeg").querySelectorAll("button")) b.classList.toggle("active", Math.abs(Number(b.dataset.v) - speed) < 0.01);
  }
  const dndOn = (cfg.dndUntil || 0) > Date.now();
  if ($("petDndSeg")) {
    for (const b of $("petDndSeg").querySelectorAll("button")) b.classList.toggle("active", b.dataset.v === "0" ? !dndOn : false);
  }
  if ($("petDndHint")) {
    $("petDndHint").textContent = dndOn
      ? `勿扰中，至 ${new Date(cfg.dndUntil).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}`
      : "未开启";
  }
}

const PET_PREVIEW_STATES = ["idle", "running", "running-right", "running-left", "review", "waiting", "failed", "waving", "jumping"];
const PET_PREVIEW_LABEL = { idle: "待机", running: "干活", "running-right": "右跑", "running-left": "左跑", review: "思考", waiting: "等待", failed: "出错", waving: "挥手", jumping: "蹦跶" };

function renderPetPreview() {
  const box = $("petPreviewGrid");
  if (!box) return;
  const frames = S.petSkinFrames?.states || null;
  const missing = [];
  box.innerHTML = "";
  for (const st of PET_PREVIEW_STATES) {
    const has = frames ? !!frames[st] : true;
    if (!has) missing.push(PET_PREVIEW_LABEL[st] || st);
    const b = el("button", "pet-preview-btn" + (has ? "" : " missing"), PET_PREVIEW_LABEL[st] || st);
    b.type = "button";
    b.title = has ? `预览动作：${st}` : `当前皮肤缺 ${st} 帧，预览会回落到待机`;
    b.onclick = async () => {
      try {
        await api("/api/pet/preview", { method: "POST", body: { state: st } });
        toast(`预览：${PET_PREVIEW_LABEL[st] || st}`);
      } catch (e) { toast(e.message, true); }
    };
    box.appendChild(b);
  }
  if ($("petPreviewHint")) {
    $("petPreviewHint").textContent = missing.length
      ? `当前皮肤缺帧：${missing.join("、")}（点击预览会回落到待机）`
      : `共 ${PET_PREVIEW_STATES.length} 个动作，点击即可在桌宠上播放并显示默认气泡`;
  }
}

function buildBalanceProvider(p, idx) {
  const row = el("div", "bal-provider");
  const srcIdx = p?._index ?? idx;
  row.dataset.srcIdx = Number.isFinite(Number(srcIdx)) && Number(srcIdx) >= 0 ? String(srcIdx) : "";
  row.dataset.keepKey = p?.hasApiKey ? "1" : "";
  const type = p?.type === "json" ? "json" : "deepseek";
  const keyPh = p?.hasApiKey ? (p.apiKeyMasked || "已保存（留空不修改）") : "填写 API 密钥";
  row.innerHTML = `
    <div class="bal-provider-head">
      <input class="text-input bal-name" data-f="name" type="text" maxlength="40" placeholder="供应商名称" value="${esc(p?.name || "")}">
      <select class="mini-select" data-f="type">
        <option value="deepseek">DeepSeek</option>
        <option value="json">JSON 接口</option>
      </select>
      <label class="bal-field bal-inline"><input type="checkbox" data-f="disabled" ${p?.disabled ? "checked" : ""}><span>停用</span></label>
      <button class="btn ghost" type="button" data-act="remove">删除</button>
    </div>
    <div class="bal-grid">
      <label class="bal-field wide"><span>API 密钥</span><input data-f="apiKey" type="password" autocomplete="new-password" placeholder="${esc(keyPh)}" value=""></label>
      <label class="bal-field wide" data-for="deepseek"><span>Base URL</span><input data-f="baseUrl" type="text" value="${esc(p?.baseUrl || "https://api.deepseek.com")}"></label>
      <label class="bal-field wide" data-for="json"><span>余额接口 URL</span><input data-f="url" type="text" placeholder="https://example.com/api/user/self" value="${esc(p?.url || "")}"></label>
      <label class="bal-field" data-for="json"><span>余额字段路径</span><input data-f="amountPath" type="text" placeholder="data.balance" value="${esc(p?.amountPath || "")}"></label>
      <label class="bal-field" data-for="json"><span>单位</span><input data-f="unit" type="text" placeholder="元" value="${esc(p?.unit || "")}"></label>
    </div>
    <details class="bal-adv" data-for="json">
      <summary>高级选项</summary>
      <div class="bal-grid">
        <label class="bal-field"><span>币种字段路径</span><input data-f="currencyPath" type="text" placeholder="data.currency" value="${esc(p?.currencyPath || "")}"></label>
        <label class="bal-field"><span>换算倍率 (scale)</span><input data-f="scale" type="text" placeholder="1" value="${esc(p?.scale ?? 1)}"></label>
        <label class="bal-field"><span>显示标签</span><input data-f="label" type="text" placeholder="余额" value="${esc(p?.label || "")}"></label>
        <label class="bal-field"><span>额外展示路径</span><input data-f="extraPath" type="text" placeholder="（可选）" value="${esc(p?.extraPath || "")}"></label>
        <label class="bal-field"><span>鉴权 Header</span><input data-f="authHeader" type="text" placeholder="Authorization" value="${esc(p?.authHeader || "")}"></label>
        <label class="bal-field"><span>鉴权前缀</span><input data-f="authPrefix" type="text" placeholder="Bearer " value="${esc(p?.authPrefix || "")}"></label>
      </div>
    </details>`;
  const typeSel = row.querySelector('[data-f="type"]');
  typeSel.value = type;
  const syncType = () => {
    const t = typeSel.value;
    for (const n of row.querySelectorAll("[data-for]")) n.hidden = n.dataset.for !== t;
  };
  typeSel.onchange = syncType;
  syncType();
  row.querySelector('[data-act="remove"]').onclick = () => {
    row.remove();
    if (!$("balForm").querySelector(".bal-provider")) $("balForm").innerHTML = '<div class="bal-empty">还没有配置余额供应商。</div>';
  };
  return row;
}

function renderBalanceForm() {
  const data = S.balance || {};
  if ($("balFollowPi")) $("balFollowPi").checked = data.followPi !== false;
}

function collectBalanceProviders() {
  const box = $("balForm");
  if (!box) return [];
  const rows = [...box.querySelectorAll(".bal-provider")];
  return rows.map((row) => {
    const val = (f) => row.querySelector(`[data-f="${f}"]`)?.value ?? "";
    const rawIdx = row.dataset.srcIdx;
    const orig = rawIdx === "" ? undefined : Number(rawIdx);
    const typedKey = val("apiKey").trim();
    const p = {
      name: val("name").trim(),
      type: row.querySelector('[data-f="type"]').value,
      disabled: !!row.querySelector('[data-f="disabled"]')?.checked,
      apiKey: typedKey,
      keepKey: row.dataset.keepKey === "1" && !typedKey,
    };
    if (orig !== undefined && Number.isFinite(orig) && orig >= 0) p.originalIndex = orig;
    if (p.type === "json") {
      p.url = val("url").trim();
      p.amountPath = val("amountPath").trim();
      p.currencyPath = val("currencyPath").trim();
      p.scale = val("scale").trim();
      p.unit = val("unit").trim();
      p.label = val("label").trim();
      p.authHeader = val("authHeader").trim();
      p.authPrefix = val("authPrefix").trim();
      p.extraPath = val("extraPath").trim();
    } else {
      p.baseUrl = val("baseUrl").trim();
    }
    return p;
  });
}

async function loadPetSettings() {
  try { const c = await api("/api/pet/config"); applyPetConfig(c.config || c); } catch {}
  try { S.balance = await api("/api/pet/balance"); renderBalanceForm(); } catch (e) { if ($("balHint")) $("balHint").textContent = "读取余额配置失败：" + e.message; }
  const cur = S.skinState?.current || S.skinSelected;
  if (cur) {
    try { S.petSkinFrames = await api(`/api/pet/skin/${encodeURIComponent(cur)}`); } catch { S.petSkinFrames = null; }
  }
  renderPetPreview();
}

function applyPet(p) {
  if (!p) return;
  if (p.config) applyPetConfig(p.config);
  // running 为 null 表示后端还没查过（避免首屏等 PowerShell 的 2-5 秒）
  if (typeof p.running === "boolean") {
    S.petRunning = p.running;
    const st = p.state || {};
    const label = !p.running ? "已关闭" : (PET_LABEL[st.state] || st.state || "未知");
    const age = p.running && typeof st.ageSec === "number" && st.ageSec < 3600 ? ` · ${st.ageSec}s 前` : "";

    $("petToggle").setAttribute("aria-checked", p.running ? "true" : "false");
    $("petStateText").textContent = label;
    if ($("petStateText2")) $("petStateText2").textContent = label + age;

    const cls = "dot" + (p.running ? (st.state === "failed" ? " err" : st.state === "idle" ? " on" : " busy") : "");
    $("petDot").className = cls;
    if ($("petDot2")) $("petDot2").className = cls;
  }

  if (Array.isArray(p.list)) {
    const prevCur = S.skinState?.current;
    S.skinState = p;
    renderSkinSelect();
    if (prevCur !== p.current) {
      S.petSkinFrames = null;
      const cur = p.current;
      if (cur) api(`/api/pet/skin/${encodeURIComponent(cur)}`).then((f) => { S.petSkinFrames = f; renderPetPreview(); }).catch(() => renderPetPreview());
      else renderPetPreview();
    }
  }
}

// 皮肤下拉：照搬个性化主题选择器，左边名字、右边待机首帧头部截图
let skinMenuClickTimer = null;

function skinList() {
  return S.skinState?.list || [];
}

function skinById(id) {
  return skinList().find((s) => s.id === id) || null;
}

function skinHeadHtml(s) {
  if (!s) return "";
  const src = assetUrl(s.head || `/api/pet/skin-head/${encodeURIComponent(s.id)}`);
  return `<img class="ts-face skin-head" src="${esc(src)}" alt="" loading="lazy">`;
}

function renderSkinSelect() {
  const p = S.skinState;
  const menu = $("skMenu");
  if (!menu || !p) return;
  const list = p.list || [];
  if (!S.skinSelected || !list.some((s) => s.id === S.skinSelected)) {
    S.skinSelected = p.current && list.some((s) => s.id === p.current) ? p.current : (list[0]?.id || null);
  }
  const cur = skinById(S.skinSelected) || list[0] || null;
  if ($("skinCount")) $("skinCount").textContent = list.length ? `(${list.length})` : "";
  $("skName").textContent = cur ? cur.name : "暂无皮肤";
  $("skRight").innerHTML = cur ? skinHeadHtml(cur) : "";
  menu.innerHTML = list.map((s) => {
    const tag = s.id === p.current ? `<span class="ts-row-tag">当前</span>` : "";
    return `<button class="ts-row${s.id === S.skinSelected ? " active" : ""}" data-id="${esc(s.id)}" role="option" aria-selected="${s.id === S.skinSelected}" title="单击选择，双击重命名">
      <span class="ts-row-name">${esc(s.name)}</span>${tag}
      <span class="ts-row-right">${skinHeadHtml(s)}</span>
    </button>`;
  }).join("");
}

function openSkinMenu(open) {
  const menu = $("skMenu");
  if (!menu) return;
  menu.hidden = !open;
  $("skTrigger")?.setAttribute("aria-expanded", open ? "true" : "false");
}

function selectSkinRow(id) {
  S.skinSelected = id;
  const cur = skinById(id);
  if ($("skName")) $("skName").textContent = cur ? cur.name : "暂无皮肤";
  if ($("skRight")) $("skRight").innerHTML = cur ? skinHeadHtml(cur) : "";
  for (const row of $("skMenu")?.children || []) {
    const on = row.dataset.id === id;
    row.classList.toggle("active", on);
    row.setAttribute("aria-selected", on ? "true" : "false");
  }
}

function bindSkinSelectEvents() {
  $("skTrigger").onclick = (e) => { e.stopPropagation(); openSkinMenu($("skMenu").hidden); };
  $("skMenu").onclick = (e) => {
    if (e.target.tagName === "INPUT") return;
    const row = e.target.closest(".ts-row");
    if (!row) return;
    if (e.detail > 1) { clearTimeout(skinMenuClickTimer); skinMenuClickTimer = null; return; }
    clearTimeout(skinMenuClickTimer);
    skinMenuClickTimer = setTimeout(() => {
      skinMenuClickTimer = null;
      selectSkinRow(row.dataset.id);
      openSkinMenu(false);
    }, 280);
  };
  $("skMenu").ondblclick = (e) => {
    clearTimeout(skinMenuClickTimer);
    skinMenuClickTimer = null;
    const row = e.target.closest(".ts-row");
    if (!row) return;
    const s = skinById(row.dataset.id);
    if (!s) return;
    e.preventDefault();
    startSkinRename(s);
  };
  document.addEventListener("click", (e) => {
    if ($("skMenu")?.hidden) return;
    if (e.target.closest?.("#skinSelectBox")) return;
    openSkinMenu(false);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || $("skMenu")?.hidden) return;
    e.stopImmediatePropagation();
    openSkinMenu(false);
  });
}

function startSkinRename(skin) {
  renderSkinSelect();
  openSkinMenu(true);
  const row = $("skMenu").querySelector(`.ts-row[data-id="${CSS.escape(skin.id)}"]`);
  const nameEl = row?.querySelector(".ts-row-name");
  if (!nameEl) return;
  const inp = el("input", "ts-rename-input");
  inp.type = "text";
  inp.value = skin.name;
  inp.maxLength = 40;
  inp.setAttribute("aria-label", "皮肤名字");
  nameEl.replaceWith(inp);
  inp.focus();
  inp.select();
  let done = false;
  const finish = async (save) => {
    if (done) return;
    done = true;
    const val = inp.value.replace(/\s+/g, " ").trim();
    if (save && val && val !== skin.name) {
      try {
        const r = await api(`/api/pet/skins/${encodeURIComponent(skin.id)}/rename`, { method: "POST", body: { name: val } });
        S.skinSelected = skin.id;
        applyPet(r);
        toast(`已重命名为「${val}」`);
      } catch (e) { toast(e.message, true); }
    }
    renderSkinSelect();
    openSkinMenu(false);
  };
  inp.onclick = (e) => e.stopPropagation();
  inp.ondblclick = (e) => e.stopPropagation();
  inp.onkeydown = (e) => {
    if (e.key !== "Enter" && e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    finish(e.key === "Enter");
  };
  inp.onblur = () => finish(true);
}

async function petRefresh() {
  try { applyPet(await api("/api/pet/state")); } catch {}
}

async function petToggle(on) {
  try {
    if (on) {
      const r = await api("/api/pet/start", { method: "POST", body: {} });
      toast(r.already ? "桌宠本来就在运行" : r.ok ? "桌宠已启动" : (r.error || "启动失败"), !r.ok && !r.already);
    } else {
      const r = await api("/api/pet/stop", { method: "POST", body: {} });
      toast(r.ok ? "桌宠已关闭" : (r.error || "关闭失败"), !r.ok);
    }
  } catch (e) { toast(e.message, true); }
  petRefresh();
}

async function applySkin() {
  const id = S.skinSelected;
  if (!id) return toast("先选一套皮肤", true);
  try {
    const r = await api("/api/pet/skin", { method: "POST", body: { skin: id } });
    toast(r.hot ? "皮肤已切换" : "已应用，桌宠未运行，下次启动生效");
    await patchSettings({ pet: { skin: id } });
    applyPet(await api("/api/pet/skins"));
  } catch (e) { toast(e.message, true); }
  setTimeout(petRefresh, 800);
}

// ---------------- 快照 / 模型 ----------------
function applySnapshot(s) {
  if (!s) return;
  // pi 的当前会话文件：首次加载/外部切换时用来高亮列表、给历史缓存建 key
  if (s.state?.sessionFile && !S.switching && s.state.sessionFile !== S.activePath) {
    S.activePath = s.state.sessionFile;
    renderSessions(S.sessions, $("search").value);
    // 后端重启/外部切了会话：界面还停在旧会话的话，把历史对齐过来
    if (S.historyPath && S.historyPath !== S.activePath) loadHistory(true).catch(() => {});
  }
  if (s.cwd) {
    const changed = !!S.wsRoot && s.cwd !== S.wsRoot;
    S.wsRoot = s.cwd;
    S.currentWorkspace = s.cwd;
    if (changed) {
      S.wsTree = new Map();
      S.wsTreeOpen = new Set();
      S.scrollActiveOnRender = true;
      if (S.sessions && S.sessions.length) renderSessions(S.sessions, $("search")?.value || "");
    }
  }
  if (s.state?.sessionId) S.currentSessionId = s.state.sessionId;
  const displayCwd = String(s.cwd || "—").replace(/^\/home\/gas(?=\/|$)/, "~");
  $("cwdPath").textContent = displayCwd;
  $("cwdPath").title = s.cwd || "";
  if ($("cwdPath2")) $("cwdPath2").textContent = s.cwd || "—";
  setConn(s.alive, s.starting);
  applyPet(s.pet);
  if (s.workbench) onWorkbenchSummary(s.workbench);

  if (Array.isArray(s.thinkingLevels) && s.thinkingLevels.length) S.thinkingLevels = s.thinkingLevels;
  if (s.state?.thinkingLevel) S.thinking = s.state.thinkingLevel;
  renderThinkingSelect();
  if (s.state?.model) S.model = s.state.model;
  if (s.modelSettings && S.settings) {
    const prev = S.settings.model || {};
    S.settings.model = {
      ...prev,
      ...s.modelSettings,
      lastByProvider: { ...(prev.lastByProvider || {}), ...(s.modelSettings.lastByProvider || {}) },
    };
  }
  if (s.version) applyAppVersion(s.version);

  if (s.models) {
    const models = Array.isArray(s.models) ? s.models : (s.models.models || []);
    // 兼容旧后端（返回空 models 时不要清掉已有列表），并补上槽位/来源元数据
    if (models.length || Array.isArray(s.models?.models)) S.models = enrichModelList(models);
  }
  renderSettingsModelSelect();
  renderModelPicker();
  updateContinueBar();
}

// ---------------- 模型 / 思考：品牌分层（N-02） ----------------
const THINK_LEVELS = ["off", "low", "medium", "high", "max"];
const THINK_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

// 当前模型实际支持的档位（后端取自 pi 的 get_available_thinking_levels）
function activeThinkLevels() {
  const list = (Array.isArray(S.thinkingLevels) && S.thinkingLevels.length ? S.thinkingLevels : THINK_LEVELS).slice();
  const rank = (l) => { const i = THINK_ORDER.indexOf(l); return i < 0 ? THINK_ORDER.length : i; };
  return list.sort((a, b) => rank(a) - rank(b));
}

function renderThinkingSelect() {
  const sel = $("thinkingSelect2");
  if (!sel) return;
  const levels = activeThinkLevels();
  if (S.thinking && !levels.includes(S.thinking)) levels.push(S.thinking);
  sel.innerHTML = levels.map((v) => `<option value="${esc(v)}">${esc(v)}</option>`).join("");
  sel.value = S.thinking || "medium";
  const noThink = levels.length === 1 && levels[0] === "off";
  sel.disabled = noThink;
  sel.title = noThink ? "当前模型不支持思考档位" : "仅显示当前模型支持的档位";
}

/** 后端统一模型目录：品牌 → 槽位 → 模型（前端不再维护第二套品牌映射） */
function catalogBrands() {
  return Array.isArray(S.catalog?.brands) ? S.catalog.brands : [];
}

function providerInfoOf(id) {
  const pid = String(id || "").trim();
  if (!pid) return null;
  const fromBrands = (S.catalog?.brands || []);
  for (const b of fromBrands) {
    const s = (b.slots || []).find((x) => x.id === pid);
    if (s) return s;
  }
  const byPrev = (S.providers || []).find((p) => p.id === pid);
  if (byPrev) return byPrev;
  for (const b of fromBrands) {
    const m = (b.models || []).find((x) => x.provider === pid);
    if (m) return { id: pid, brand: b.id, brandLabel: b.label, label: m.slotLabel || pid, shortLabel: m.shortLabel || m.slotLabel || pid, hasKey: true };
  }
  return null;
}

/** provider id → 品牌 id（品牌映射只由后端返回，未知回退 provider id） */
function brandOf(provider) {
  const pid = String(provider || "").trim();
  if (!pid) return "";
  const info = providerInfoOf(pid);
  if (info && info.brand) return info.brand;
  const brand = catalogBrands().find((b) => b.id === pid);
  if (brand) return brand.id;
  return pid;
}

/** 品牌/供应商显示名：不暴露 moonshotai-cn 这类内部 id */
function brandLabelFor(x) {
  const v = String(x || "").trim();
  if (!v) return "";
  const byId = providerInfoOf(v);
  if (byId && byId.brandLabel) return byId.brandLabel;
  const byBrand = catalogBrands().find((b) => b.id === v || (b.slots || []).some((s) => s.id === v));
  if (byBrand) return byBrand.label || byBrand.id;
  const byPrev = (S.providers || []).find((p) => p.brand === v && p.brandLabel);
  if (byPrev) return byPrev.brandLabel;
  return v;
}

/** 模型来源小标签（百炼 / Token Plan / Kimi Coding 等） */
function sourceLabelFor(provider) {
  const info = providerInfoOf(provider);
  if (info?.shortLabel) return info.shortLabel;
  if (info?.label) return info.label;
  return brandLabelFor(provider) || String(provider || "");
}

/** 给模型对象补齐槽位/来源元数据（后端目录优先，快照兜底） */
function enrichModelList(list) {
  const cat = new Map();
  for (const cm of S.catalog?.models || []) {
    if (cm && cm.provider && cm.id) cat.set(`${cm.provider}::${cm.id}`, cm);
  }
  for (const b of S.catalog?.brands || []) {
    for (const cm of b.models || []) {
      const k = `${cm.provider}::${cm.id}`;
      if (!cat.has(k)) cat.set(k, cm);
    }
    for (const slot of b.slots || []) {
      for (const cm of slot.models || []) {
        const k = `${cm.provider}::${cm.id}`;
        if (!cat.has(k)) cat.set(k, cm);
      }
    }
  }
  return (Array.isArray(list) ? list : []).map((m) => {
    if (!m || !m.provider || !m.id) return m;
    const c = cat.get(`${m.provider}::${m.id}`) || null;
    const info = providerInfoOf(m.provider);
    const source = m.source || c?.source || (info?.modelsFile ? "models" : "builtin");
    return {
      ...m,
      slotLabel: m.slotLabel || c?.slotLabel || info?.label || m.provider,
      shortLabel: m.shortLabel || c?.shortLabel || info?.shortLabel || info?.label || m.provider,
      source,
      sourceLabel: m.sourceLabel || c?.sourceLabel || (source === "remote" ? "远端发现" : (source === "models" ? "models.json" : "内置目录")),
    };
  });
}

/** 后端统一模型目录接口 → 前端状态（快照 / 刷新后都从这里对齐，避免多份清单不一致） */
function applyCatalog(cat) {
  if (!cat || typeof cat !== "object") return;
  S.catalog = cat;
  S.providers = cat.providers || [];
  S.brands = cat.brandList || (cat.brands || []).map((b) => ({ id: b.id, label: b.label }));
  S.pendingModelRestart = !!cat.pendingRestart;
  S.models = enrichModelList(cat.models || []);
}

function configuredBrands() {
  const map = new Map();
  for (const m of S.models || []) {
    const b = brandOf(m.provider);
    if (!b) continue;
    if (!map.has(b)) map.set(b, []);
    const arr = map.get(b);
    if (!arr.some((x) => x.provider === m.provider && x.id === m.id)) arr.push(m);
  }
  return map;
}

function currentModelObj() {
  const cur = S.model;
  if (!cur) return S.models[0] || null;
  return (S.models || []).find((m) => m.provider === cur.provider && m.id === cur.id) || cur;
}

function modelIsAvailable(m) {
  if (!m || !m.provider || !m.id) return false;
  const info = providerInfoOf(m.provider);
  if (info && info.builtin && info.hasKey === false) return false;
  return (S.models || []).some((x) => x.provider === m.provider && x.id === m.id);
}

/** 当前模型失效检测：明确提示，不静默切换到别的模型 */
function checkCurrentModelAvailability({ notify = false } = {}) {
  const cur = S.model;
  const bad = !!cur && ((S.models || []).length > 0 && !modelIsAvailable(cur));
  if (bad && notify) {
    toast(`当前模型 ${cur.provider}::${cur.id} 已不可用，请手动选择替代模型（会话与历史保留）`, true);
  }
  return !bad;
}

function unavailableHintText() {
  const cur = S.model;
  if (!cur) return "";
  const info = providerInfoOf(cur.provider);
  const missingKey = !!(info && info.builtin && info.hasKey === false);
  const inModels = (S.models || []).some((x) => x.provider === cur.provider && x.id === cur.id);
  if (!missingKey && !((S.models || []).length > 0 && !inModels)) return "";
  const why = missingKey ? "凭据已删除" : "模型已下线或不在清单";
  return `当前模型 ${cur.provider}::${cur.id} 已不可用（${why}），请手动选择替代模型；会话与历史保留。`;
}

/** 设置 → 模型：只列已配置 Key 且有可用模型的品牌 */
function renderSettingsModelSelect() {
  const sel = $("modelSelect2");
  if (!sel) return;
  const map = configuredBrands();
  const curProvider = S.model?.provider || "";
  const curBrand = curProvider ? brandOf(curProvider) : "";
  sel.innerHTML = "";
  for (const brand of map.keys()) {
    const o = el("option", null, brandLabelFor(brand));
    o.value = brand;
    sel.appendChild(o);
  }
  if (curProvider && !map.has(curBrand)) {
    const o = el("option", null, `${brandLabelFor(curProvider)}（当前 · 不可用）`);
    o.value = "__current__";
    sel.appendChild(o);
    sel.value = "__current__";
  } else if (curBrand && map.has(curBrand)) {
    sel.value = curBrand;
  }
  const row = $("modelUnavailableRow");
  const hint = $("modelUnavailableHint");
  const txt = unavailableHintText();
  if (row && hint) {
    row.hidden = !txt;
    hint.textContent = txt;
  }
}

function pickModelForBrand(brand, preferProvider = "") {
  const list = (configuredBrands().get(brand) || []).slice();
  if (!list.length) return null;
  if (preferProvider) {
    const inProv = list.find((m) => m.provider === preferProvider);
    if (inProv) {
      const last = S.settings?.model?.lastByProvider || {};
      return list.find((m) => m.provider === preferProvider && m.id === last[preferProvider]) || inProv;
    }
  }
  const last = S.settings?.model?.lastByProvider || {};
  for (const m of list) if (last[m.provider] === m.id) return m;
  if (S.model?.provider && brandOf(S.model.provider) === brand) {
    const hit = list.find((m) => m.provider === S.model.provider && m.id === S.model.id);
    if (hit) return hit;
  }
  return list[0];
}

async function switchBrand(brand) {
  if (brand === "__current__") return;
  const m = pickModelForBrand(brand);
  if (!m) return;
  await changeModel(`${m.provider}::${m.id}`);
}

/** 聊天区模型选择器：按当前品牌聚合（同 id 去重并优先当前 provider，保留来源标签） */
function brandedChatModels() {
  const cur = currentModelObj();
  const curProvider = cur?.provider || S.model?.provider || "";
  const brand = curProvider ? brandOf(curProvider) : "";
  const map = configuredBrands();
  const list = brand && map.has(brand) ? map.get(brand) : (S.models || []);
  const seen = new Map();
  for (const m of list) {
    const prev = seen.get(m.id);
    if (!prev || m.provider === curProvider) seen.set(m.id, m);
  }
  return { brand, list: [...seen.values()] };
}

function renderModelPicker() {
  const label = $("modelPickerLabel");
  if (!label) return;
  const cur = currentModelObj();
  const unavailable = !!cur && ((S.models || []).length > 0 && !modelIsAvailable(cur));
  const baseName = cur ? (cur.name || cur.id) : "选择模型";
  const name = cur ? (unavailable ? `${baseName}（不可用）` : baseName) : baseName;
  const th = S.thinking || "medium";
  const fullLabel = `${name} · 思考 ${th}`;
  if (label.dataset.label !== fullLabel) {
    label.dataset.label = fullLabel;
    label.innerHTML = `<span class="mp-name-part">${esc(name)}</span><span class="mp-think-part"> · 思考 ${esc(th)}</span>`;
  }
  const btn = $("modelPickerBtn");
  if (btn) {
    btn.title = unavailable
      ? `当前模型不可用，请选择替代模型（${baseName} · 思考 ${th}）`
      : `切换模型 / 思考强度（${baseName} · 思考 ${th}）`;
  }

  const list = $("mpModelList");
  if (list) {
    list.innerHTML = "";
    const { brand: curBrand, list: items } = brandedChatModels();
    if (!items.length) list.appendChild(el("div", "mp-empty", "还没有可用模型"));
    for (const m of items) {
      const on = !!cur && m.provider === cur.provider && m.id === cur.id;
      const b = el("button", "mp-item" + (on ? " on" : ""));
      b.type = "button";
      b.setAttribute("role", "option");
      b.setAttribute("aria-selected", on ? "true" : "false");
      const src = m.shortLabel || sourceLabelFor(m.provider) || brandLabelFor(m.provider) || "";
      b.title = `${brandLabelFor(m.provider)} · ${m.name || m.id}（来源：${m.sourceLabel || src}）`;
      const nm = el("span", "mp-name", m.name || m.id);
      const sub = el("span", "mp-sub", src);
      const ck = el("span", "ico ico-check");
      ck.setAttribute("aria-hidden", "true");
      b.append(nm, sub, ck);
      b.onclick = () => {
        if (on) { closeModelPicker(); return; }
        changeModel(`${m.provider}::${m.id}`);
      };
      list.appendChild(b);
    }
  }

  updateThinkSliderView(th);
}

// 档位含义只放在悬停 title 里，不占卡片版面
const THINK_HINTS = {
  off: "不思考，直接回答——适合纯机械操作",
  minimal: "极少思考，接近关闭",
  low: "少量思考——日常编码够用，快且省",
  medium: "适度思考，速度与深度折中",
  high: "深入思考——复杂调试、多文件联动",
  xhigh: "超深思考，接近上限",
  max: "极限推理——留给最难的题",
};
const THINK_SHORT = { minimal: "min", medium: "med", xhigh: "xhi" };

function updateThinkSliderView(level = S.thinking || "medium") {
  const range = $("mpThinkRange");
  const wrap = $("mpThink");
  if (!range || !wrap) return;
  const levels = activeThinkLevels();
  const noThink = levels.length === 1 && levels[0] === "off"; // pi 约定：不支持思考的模型只返回 ["off"]
  const n = levels.length;

  let idx = levels.indexOf(level);
  if (idx < 0) idx = Math.min(Math.max(0, THINK_ORDER.indexOf(level)), n - 1);
  const cur = levels[idx] || level;
  const frac = (i) => String(n > 1 ? i / (n - 1) : 0);

  range.max = String(Math.max(0, n - 1));
  range.value = String(idx);
  range.disabled = noThink;
  range.setAttribute("aria-valuetext", noThink ? "不支持" : cur);
  wrap.style.setProperty("--pct", frac(idx));
  wrap.dataset.level = String(idx);
  wrap.classList.toggle("mp-think-off", noThink);

  // 刻度点 + 档位名：按档位数量重建（签名变化才重建，避免每帧动 DOM）
  const ticks = $("mpThinkTicks");
  const labels = $("mpThinkLabels");
  const sig = levels.join(",");
  if (ticks && labels && ticks.dataset.sig !== sig) {
    ticks.dataset.sig = sig;
    ticks.innerHTML = "";
    labels.innerHTML = "";
    const abbr = n > 5; // 7 档时用缩写防挤压
    levels.forEach((l, i) => {
      const t = document.createElement("span");
      t.className = "mp-tick";
      t.style.setProperty("--f", frac(i));
      ticks.appendChild(t);
      const b = document.createElement("span");
      b.className = "mp-tlabel";
      b.style.setProperty("--f", frac(i));
      b.textContent = abbr ? (THINK_SHORT[l] || l) : l;
      b.title = `${l} · ${THINK_HINTS[l] || ""}`;
      b.onclick = () => { if (!range.disabled) changeThinking(l, { keepOpen: true }); };
      labels.appendChild(b);
    });
  }
  if (ticks) ticks.querySelectorAll(".mp-tick").forEach((tick, i) => {
    tick.dataset.hit = idx > 0 && i <= idx ? "1" : "0";
  });
  if (labels) labels.querySelectorAll(".mp-tlabel").forEach((b, i) => {
    b.classList.toggle("on", i === idx);
  });

  const val = $("mpThinkVal");
  if (val) val.textContent = noThink ? "不支持" : cur;
}

function openModelPicker() {
  const pop = $("modelPickerPop"), btn = $("modelPickerBtn");
  if (!pop || !btn) return;
  renderModelPicker();
  pop.hidden = false;
  btn.setAttribute("aria-expanded", "true");
  const on = pop.querySelector(".mp-item.on");
  if (on) on.scrollIntoView({ block: "nearest" });
}

function closeModelPicker() {
  const pop = $("modelPickerPop"), btn = $("modelPickerBtn");
  if (!pop || !btn) return;
  pop.hidden = true;
  btn.setAttribute("aria-expanded", "false");
}

function toggleModelPicker() {
  const pop = $("modelPickerPop");
  if (!pop) return;
  if (pop.hidden) openModelPicker(); else closeModelPicker();
}

async function changeModel(val) {
  const [provider, modelId] = String(val || "").split("::");
  if (!provider || !modelId) return;
  try {
    const r = await api("/api/model", { method: "POST", body: { provider, modelId } });
    S.model = { provider, id: modelId };
    if (Array.isArray(r?.levels) && r.levels.length) S.thinkingLevels = r.levels;
    if (r?.thinkingLevel) S.thinking = r.thinkingLevel;
    // 记住每个 provider 上次使用的版本（切品牌时恢复）
    if (S.settings) {
      S.settings.model = S.settings.model || {};
      S.settings.model.provider = provider;
      S.settings.model.id = modelId;
      S.settings.model.lastByProvider = { ...(S.settings.model.lastByProvider || {}), [provider]: modelId };
    }
    renderSettingsModelSelect();
    renderModelPicker();
    renderThinkingSelect();
    closeModelPicker();
    toast(`已切到 ${brandLabelFor(provider)} · ${modelId}`);
  } catch (err) { toast(err.message, true); }
}

async function changeThinking(level, { keepOpen = false } = {}) {
  try {
    const r = await api("/api/thinking", { method: "POST", body: { level } });
    S.thinking = level;
    if (Array.isArray(r?.levels) && r.levels.length) S.thinkingLevels = r.levels;
    if (S.settings) { S.settings.model = S.settings.model || {}; S.settings.model.thinking = level; }
    renderThinkingSelect();
    renderModelPicker();
    if (!keepOpen) closeModelPicker();
  } catch (err) {
    toast(err.message, true);
    renderModelPicker();
  }
}

// ---------------- 输入框：复制 / 粘贴 / 右键菜单 ----------------
async function writeClipboardText(text) {
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true; }
  } catch {}
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch { return false; }
}

async function readClipboardText() {
  try {
    if (navigator.clipboard?.readText) return await navigator.clipboard.readText();
  } catch {}
  return null;
}

function insertIntoInput(text) {
  const input = $("input");
  if (!input || text == null) return;
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? start;
  input.value = input.value.slice(0, start) + text + input.value.slice(end);
  const caret = start + text.length;
  try { input.setSelectionRange(caret, caret); } catch {}
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.focus();
  saveDraft();
}

function openInputMenu(x, y) {
  const input = $("input"), menu = $("inputMenu");
  if (!input || !menu) return;
  const start = input.selectionStart ?? 0;
  const end = input.selectionEnd ?? start;
  const sel = input.value.slice(start, end);
  const cutBtn = menu.querySelector('[data-act="cut"]');
  const copyBtn = menu.querySelector('[data-act="copy"]');
  const pasteBtn = menu.querySelector('[data-act="paste"]');
  const allBtn = menu.querySelector('[data-act="selectall"]');
  cutBtn.disabled = !sel;
  copyBtn.disabled = !input.value;
  copyBtn.firstElementChild.textContent = sel ? "复制" : "复制全部";
  pasteBtn.disabled = false;
  allBtn.disabled = !input.value;
  menu.hidden = false;
  const r = menu.getBoundingClientRect();
  menu.style.left = Math.max(8, Math.min(x, window.innerWidth - r.width - 8)) + "px";
  menu.style.top = Math.max(8, Math.min(y, window.innerHeight - r.height - 8)) + "px";
}

function closeInputMenu() {
  const menu = $("inputMenu");
  if (menu) menu.hidden = true;
}

async function runInputMenuAction(act) {
  const input = $("input");
  if (!input) return;
  const start = input.selectionStart ?? 0;
  const end = input.selectionEnd ?? start;
  const sel = input.value.slice(start, end);
  if (act === "selectall") {
    closeInputMenu();
    input.focus();
    input.select();
    return;
  }
  if (act === "cut" || act === "copy") {
    const text = sel || input.value;
    if (!text) { closeInputMenu(); return; }
    const ok = await writeClipboardText(text);
    if (!ok) { closeInputMenu(); toast("复制失败，请按 Ctrl+C 重试", true); return; }
    if (act === "cut" && sel) {
      input.value = input.value.slice(0, start) + input.value.slice(end);
      try { input.setSelectionRange(start, start); } catch {}
      input.dispatchEvent(new Event("input", { bubbles: true }));
      saveDraft();
    } else if (act === "copy") {
      try { input.setSelectionRange(start, end); } catch {}
    }
    closeInputMenu();
    input.focus();
    toast(act === "cut" ? "已剪切" : "已复制");
    return;
  }
  if (act === "paste") {
    const text = await readClipboardText();
    closeInputMenu();
    input.focus();
    try { input.setSelectionRange(start, end); } catch {}
    if (text == null) { toast("读取剪贴板被拒绝，请直接按 Ctrl+V 粘贴", true); return; }
    insertIntoInput(text);
  }
}

let ctxLast = { pct: -1, tokens: -1 };

async function refreshCtx(force = false) {
  if (S.ctxBusy) return;         // 避免慢请求叠加
  S.ctxBusy = true;
  try {
    const d = await api("/api/session/stats");
    const pct = Math.max(0, Math.min(100, Number(d.percent) || 0));
    const tokens = Number(d.tokens) || 0;

    // 变化太小就不动 DOM
    if (!force && Math.abs(pct - ctxLast.pct) < 0.05 && tokens === ctxLast.tokens) return;
    ctxLast = { pct, tokens };

    const C = 50.27; // 2πr, r=8
    const arc = $("ctxArc");
    if (!arc) return;
    arc.style.strokeDashoffset = String(C * (1 - pct / 100));
    arc.style.stroke = pct >= 85 ? "var(--err)" : pct >= 60 ? "var(--warn)" : "var(--accent)";

    const ring = $("ctxRing");
    ring.classList.toggle("warn", pct >= 60 && pct < 85);
    ring.classList.toggle("err", pct >= 85);
    ring.title = `上下文占用 ${pct.toFixed(1)}%（${tokens.toLocaleString()} / ${Number(d.contextWindow).toLocaleString()} tok，${d.totalMessages} 条消息）`;
    $("ctxPct").textContent = pct >= 0.5 ? Math.round(pct) + "%" : "";
    S.ctxStats = {
      tokens,
      contextWindow: Number(d.contextWindow) || 0,
      percent: pct,
      totalMessages: Number(d.totalMessages) || 0,
    };
    if (S.ctxOpen) renderCtxPop();
  } catch {
  } finally {
    S.ctxBusy = false;
  }
}

async function refreshSnapshot() {
  applySnapshot(await api("/api/snapshot"));
}

function setNetBar(kind, text, source = "") {
  const bar = $("netBar");
  if (!bar) return;
  if (!text) {
    if (!source || S.netBarSource === source) {
      bar.hidden = true;
      bar.textContent = "";
      S.netBarSource = "";
    }
    return;
  }
  S.netBarSource = source || "";
  bar.className = "net-bar" + (kind === "err" ? " err" : kind === "ok" ? " ok" : "");
  bar.textContent = text;
  bar.hidden = false;
}

function clearNetBar(source = "") {
  const bar = $("netBar");
  if (!bar) return;
  if (source && S.netBarSource && S.netBarSource !== source) return;
  bar.hidden = true;
  bar.textContent = "";
  S.netBarSource = "";
}

function updateConnUi() {
  const svcDot = $("svcDot");
  const piDot = $("piDot");
  const c = $("conn");
  if (svcDot) {
    svcDot.className = "conn-dot svc " + (S.svcState || "offline");
    svcDot.title = `服务连接：${{ online: "在线", connecting: "重连中", offline: "离线" }[S.svcState] || S.svcState}${S.svcReason ? " · " + S.svcReason : ""}`;
  }
  const piCls = S.piState === "connected" ? "ok" : (S.piState === "starting" || S.piState === "restarting") ? "starting" : "bad";
  if (piDot) {
    piDot.className = "conn-dot pi " + piCls;
    piDot.title = `pi 状态：${{ connected: "已连接", starting: "启动中", restarting: "重启中", disconnected: "已断开" }[S.piState] || S.piState}${S.piReason ? " · " + S.piReason : ""}`;
  }
  if (c) {
    const svcLabel = { online: "服务在线", connecting: "服务重连中", offline: "服务离线" }[S.svcState] || S.svcState;
    const piLabel = { connected: "pi 已连接", starting: "pi 启动中", restarting: "pi 重启中", disconnected: "pi 已断开" }[S.piState] || S.piState;
    const label = `${svcLabel} · ${piLabel}`;
    c.title = label + (S.svcReason ? `（${S.svcReason}）` : "");
    c.setAttribute("aria-label", label);
    const sr = c.querySelector(".sr-only");
    if (sr) sr.textContent = label;
  }
  const pop = $("connPop");
  if (pop && !pop.hidden) renderConnPop();
}

function setPiState(state, reason = null) {
  S.piState = state;
  S.piReason = reason || null;
  updateConnUi();
}

function setSvcState(state, reason = "") {
  S.svcState = state;
  S.svcReason = reason || "";
  updateConnUi();
}

function setConn(alive, starting = false, extra = {}) {
  S.alive = !!alive;
  if (starting) {
    setPiState(S.piState === "restarting" || extra.restarting ? "restarting" : "starting", extra.reason || S.piReason);
  } else if (alive) {
    setPiState("connected");
  } else {
    setPiState("disconnected", extra.reason || null);
  }
}

async function fetchHealthDetail() {
  try {
    const res = await fetch("/api/health/detail", { headers: authHeaders(), cache: "no-store" });
    if (res.status === 401) { showDesktopGate(); return null; }
    if (res.status === 404) { S.oldBackend = true; return null; }
    if (!res.ok) return null;
    const data = await res.json();
    S.diagData = data;
    S.oldBackend = false;
    return data;
  } catch { return null; }
}

async function refreshShellDiag() {
  if (!(S.shell.desktop && S.shell.api)) { S.shellDiag = null; return null; }
  try {
    const d = await S.shell.api.shell_diagnostics();
    S.shellDiag = d || null;
    if (d && d.oldBackend) S.oldBackend = true;
    return S.shellDiag;
  } catch { return null; }
}

function probeRowsHtml(probes = [], limit = 6) {
  const list = (probes || []).slice(-limit).reverse();
  if (!list.length) return '<div class="cp-sub">暂无探测记录</div>';
  return list.map((p) => {
    const t = fmtClock(p.at);
    const reason = p.ok ? "在线" : (p.reason || "失败");
    return `<div class="cp-probe${p.ok ? "" : " bad"}"><span>${esc(t)} · ${esc(reason)}</span><span>${p.ok ? "" : (p.latencyMs || 0) + "ms"}</span></div>`;
  }).join("");
}

function fmtClock(ms) {
  try {
    const d = new Date(Number(ms) || Date.now());
    const pad = (n) => String(n).padStart(2, "0");
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  } catch { return "—"; }
}

function renderConnPop() {
  const pop = $("connPop");
  if (!pop) return;
  const hd = S.diagData;
  const sd = S.shellDiag || {};
  const pi = hd?.pi || {};
  const svcLabel = { online: "在线", connecting: "重连中", offline: "离线" }[S.svcState] || S.svcState;
  const piLabel = { connected: "已连接", starting: "启动中", restarting: "重启中", disconnected: "已断开" }[S.piState] || S.piState;
  const petLabel = S.petRunning ? "运行中" : (S.petState ? "未运行" : "未知");
  const rows = [
    ["服务连接", svcLabel + (S.svcReason ? ` · ${S.svcReason}` : ""), S.svcState === "online" ? "ok" : S.svcState === "offline" ? "bad" : "connecting"],
    ["pi 状态", piLabel + (S.piReason ? ` · ${S.piReason}` : ""), S.piState === "connected" ? "ok" : S.piState === "disconnected" ? "bad" : "starting"],
    ["后端", hd ? `v${hd.version || "?"} · pid ${hd.pid || "?"} · ${Math.round((hd.uptimeMs || 0) / 1000)}s` : (S.oldBackend ? "版本过旧或不可达" : "不可达"), hd ? "ok" : "bad"],
    ["pi 进程", pi.alive ? `pid ${pi.pid || "?"} · 重启 ${pi.restarts || 0} 次 · RPC ${pi.rpcLastMs ?? "—"}ms` : (pi.starting ? "启动中" : "未运行"), pi.alive ? "ok" : "bad"],
    ["WS 客户端", hd?.ws ? String(hd.ws.clients ?? 1) : "—", ""],
    ["桌宠", petLabel, S.petRunning ? "ok" : ""],
    ["壳 / 桌面端", S.shell.desktop ? `桌面端 v${S.shell.info?.version || sd.version || "1.3.1"}` : "浏览器调试", S.shell.desktop ? "ok" : ""],
  ];
  const stall = hd?.stall;
  const html = [
    `<h4>连接详情</h4>`,
    ...rows.map(([k, v, cls]) => `<div class="cp-row"><span class="cp-k">${esc(k)}</span><span class="cp-v ${cls || ""}">${esc(v)}</span></div>`),
    S.oldBackend ? `<div class="cp-sub" style="color:var(--err)">后端版本过旧（缺少 /api/health/detail 或 token 校验），请重启后端。</div>` : "",
    stall ? `<div class="cp-sub">卡死检测：${stall.enabled ? "开启" : "关闭"} · 周期 ${Math.round((stall.periodMs || 15000) / 1000)}s · 10 分钟已重载 ${stall.reloads || 0} 次${stall.limitReached ? "（已达上限）" : ""}</div>` : "",
    `<div class="cp-sub">最近壳端探测（${(sd.probes || S.shell.info?.probes || []).length} 条）</div>`,
    probeRowsHtml(sd.probes || S.shell.info?.probes || [], 5),
    `<div class="cp-actions">
      <button class="btn ghost" type="button" data-act="reconnect">立即重连</button>
      <button class="btn ghost" type="button" data-act="recheck">重新检测</button>
      <button class="btn ghost" type="button" data-act="restartPi">重启 pi</button>
      <button class="btn ghost" type="button" data-act="diag">诊断面板</button>
    </div>`,
  ].join("");
  pop.innerHTML = html;
  pop.querySelector('[data-act="reconnect"]')?.addEventListener("click", (e) => { e.stopPropagation(); reconnectNow(true); });
  pop.querySelector('[data-act="recheck"]')?.addEventListener("click", (e) => { e.stopPropagation(); refreshConnDetails().then(() => toast("已重新检测")); });
  pop.querySelector('[data-act="restartPi"]')?.addEventListener("click", (e) => { e.stopPropagation(); restartPiFromUi(); });
  pop.querySelector('[data-act="diag"]')?.addEventListener("click", (e) => {
    e.stopPropagation();
    pop.hidden = true;
    openSettings();
    document.querySelector('.snav[data-tab="diag"]')?.click();
  });
}

async function refreshConnDetails() {
  await Promise.allSettled([fetchHealthDetail(), refreshShellDiag()]);
  renderConnPop();
  const ov = $("settingsOverlay");
  if (ov && !ov.hidden && document.querySelector('.snav[data-tab="diag"]')?.classList.contains("active")) {
    refreshDiagnostics().catch(() => {});
  }
}

async function setShellSettings(patch, okMsg = "") {
  if (!(S.shell.desktop && S.shell.api)) return false;
  try {
    const r = await S.shell.api.set_shell_settings(patch || {});
    if (S.shell.info) S.shell.info.settings = r;
    await refreshShellDiag();
    await refreshDiagnostics().catch(() => {});
    if (okMsg) toast(okMsg);
    return true;
  } catch (e) {
    toast(e.message || String(e), true);
    return false;
  }
}

async function restartPiFromUi() {
  if (S.piState === "restarting") return toast("pi 正在重启中");
  try {
    toast("正在重启 pi…");
    await api("/api/pi/restart", { method: "POST", body: {} });
    toast("pi 已重启");
    refreshConnDetails();
  } catch (e) {
    toast(e.message || String(e), true);
  }
}

async function refreshDiagnostics() {
  const hd = await fetchHealthDetail();
  await refreshShellDiag();
  const sd = S.shellDiag || {};
  const links = $("diagLinks");
  if (links) {
    const svcLabel = { online: "在线", connecting: "重连中", offline: "离线" }[S.svcState] || S.svcState;
    const piLabel = { connected: "已连接", starting: "启动中", restarting: "重启中", disconnected: "已断开" }[S.piState] || S.piState;
    const pi = hd?.pi || {};
    const rows = [
      ["壳（桌面端）", S.shell.desktop ? `桌面端 v${S.shell.info?.version || sd.version || "1.3.1"}` : "浏览器调试（非桌面端）", S.shell.desktop ? "ok" : "starting"],
      ["服务连接（WS）", svcLabel + (S.svcReason ? ` · ${S.svcReason}` : "") + (hd?.ws ? ` · ${hd.ws.clients ?? 1} 客户端` : ""), S.svcState === "online" ? "ok" : S.svcState === "offline" ? "bad" : "starting"],
      ["后端", hd ? `v${hd.version || "?"} · pid ${hd.pid || "?"} · ${Math.round((hd.uptimeMs || 0) / 1000)}s · 事件循环延迟 ${hd.eventLoopLagMs ?? 0}ms` : (S.oldBackend ? "版本过旧或不可达" : "不可达"), hd ? "ok" : "bad"],
      ["pi", pi.alive ? `已连接 · pid ${pi.pid || "?"} · 重启 ${pi.restarts || 0} 次 · RPC ${pi.rpcLastMs ?? "—"}ms` : (pi.starting ? "启动中" : "已断开"), pi.alive ? "ok" : "bad"],
      ["任务卡死检测", hd?.stall ? `${hd.stall.enabled ? "开启" : "关闭"} · 周期 ${Math.round((hd.stall.periodMs || 15000) / 1000)}s · 已重载 ${hd.stall.reloads || 0}/3` : "—", hd?.stall?.enabled ? "ok" : ""],
      ["桌宠", S.petRunning ? "运行中" : "未运行", S.petRunning ? "ok" : ""],
    ];
    links.innerHTML = rows.map(([k, v, cls]) => `<div class="diag-row"><span class="dk">${esc(k)}</span><span class="dv ${cls || ""}">${esc(v)}</span></div>`).join("");
  }
  const ver = $("diagVersion");
  if (ver) ver.textContent = `前端 v1.3.1 · 后端 ${hd ? "v" + hd.version : "—"} · 端口 ${location.port || "80"}${S.shell.desktop ? " · 桌面端" : " · 调试模式"}`;
  const wsl = $("diagWsl");
  if (wsl) {
    const w = sd.wsl || null;
    let text = "—";
    if (w) {
      const map = { running: "运行中", starting: "启动中", stopped: "已停止", unavailable: "不可用" };
      text = `${map[w.state] || w.state}${w.detail ? " · " + w.detail : ""}`;
      if (w.state === "unavailable" && sd.backendDiag?.reason) text += ` · ${sd.backendDiag.reason}`;
    } else if (sd.backendDiag?.reason) {
      text = sd.backendDiag.reason;
    } else if (hd) {
      text = "后端可达（WSL 状态由桌面端壳探测）";
    }
    wsl.textContent = text;
  }
  const lp = $("diagLogPath");
  if (lp) lp.textContent = hd?.logs ? `${hd.logs.dir}/${hd.logs.file}` : "—";
  const hint = $("diagHint");
  if (hint) {
    const msgs = [];
    if (S.oldBackend) msgs.push("后端版本过旧（缺少健康详情或 token 校验），请点击「重启后端」。");
    if (sd.hotkeyError) msgs.push("全局快捷键注册失败（可能被占用），已降级。");
    hint.textContent = msgs.join(" ");
  }
  // 卡死检测设置
  const se = $("diagStallEnabled");
  if (se && hd?.stall) se.checked = !!hd.stall.enabled;
  const sp = $("diagStallPeriod");
  if (sp && hd?.stall) {
    const val = String(hd.stall.periodMs || 15000);
    if (![...sp.options].some((o) => o.value === val)) {
      const o = document.createElement("option");
      o.value = val;
      o.textContent = `${Math.round(Number(val) / 1000)} 秒`;
      sp.appendChild(o);
    }
    sp.value = val;
  }
  const ss = $("diagStallState");
  if (ss && hd?.stall) ss.textContent = hd.stall.enabled ? `已开启 · 最近活动 ${fmtClock(hd.stall.lastActivityAt)}` : "已关闭";
  const hist = $("diagStallHistory");
  if (hist) {
    const list = (hd?.stall?.history || []).slice().reverse();
    hist.innerHTML = list.length
      ? list.map((h) => `<div class="diag-row"><span class="dk">${esc(fmtClock(h.at))} · ${esc(h.type || "")}</span><span class="dv">${esc(h.reason || h.error || h.source || (h.restarts ? "restarts " + h.restarts : ""))}</span></div>`).join("")
      : '<div class="set-val">暂无卡死或重载记录</div>';
  }
  // 桌面端设置
  const ds = sd.settings || S.shell.info?.settings || null;
  if (ds) {
    segSet("closeBehaviorSeg", ds.closeBehavior || "exit");
    if ($("shellAutostart")) $("shellAutostart").checked = !!ds.autostart;
    if ($("shellHotkey")) $("shellHotkey").checked = !!ds.hotkey;
    if ($("shellHint")) {
      const parts = [];
      if (ds.hotkeyError) parts.push("快捷键注册失败（冲突）");
      else if (ds.hotkey && ds.hotkeyRegistered) parts.push("快捷键已注册：Ctrl+Alt+P");
      if (S.oldBackend) parts.push("后端版本过旧，请重启后端");
      $("shellHint").textContent = parts.join(" · ");
    }
  }
  return hd;
}

// ---------------- WebSocket（心跳 / 退避重连 / 对齐） ----------------
function wsUrl() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const tok = AUTH_TOKEN ? `?token=${encodeURIComponent(AUTH_TOKEN)}` : "";
  return `${proto}://${location.host}/ws${tok}`;
}

function stopHeartbeat() {
  if (S.pingTimer) { clearInterval(S.pingTimer); S.pingTimer = 0; }
}

function startHeartbeat(ws) {
  stopHeartbeat();
  S.lastMsgAt = Date.now();
  S.lastPingAt = Date.now();
  S.pingTimer = setInterval(() => {
    if (S.ws !== ws || ws.readyState !== 1) return;
    const now = Date.now();
    if (now - S.lastPingAt >= 25000) {
      S.lastPingAt = now;
      try { ws.send(JSON.stringify({ type: "ping" })); } catch {}
    }
    if (now - S.lastMsgAt > 45000) {
      S.svcReason = "心跳超时，主动重连";
      try { ws.close(4000, "heartbeat timeout"); } catch {}
    }
  }, 5000);
}

function scheduleReconnect() {
  if (S.wsReconnectTimer) return;
  const base = Math.min(8000, 1000 * (2 ** Math.min(S.retry, 3)));
  const jitter = Math.round(Math.random() * 400);
  S.retry = Math.min(S.retry + 1, 4);
  setSvcState("connecting", "重连中…");
  S.wsReconnectTimer = setTimeout(() => {
    S.wsReconnectTimer = 0;
    connectWs();
  }, base + jitter);
}

function reconnectNow(force = false) {
  if (S.wsReconnectTimer) { clearTimeout(S.wsReconnectTimer); S.wsReconnectTimer = 0; }
  if (force && S.ws) {
    const old = S.ws;
    S.ws = null;
    try { old.close(4000, "manual reconnect"); } catch {}
  }
  if (S.ws && (S.ws.readyState === 0 || S.ws.readyState === 1)) {
    try { S.ws.send(JSON.stringify({ type: "ping" })); } catch {}
    refreshSnapshot().catch(() => {});
    return;
  }
  S.retry = 0;
  connectWs();
}

function alignAfterReconnect() {
  const reconnect = !!S.wsWasOpen;
  S.wsWasOpen = true;
  clearNetBar("svc");
  if (!S.historyLoaded) loadHistory().catch(() => {});
  else if (reconnect) loadHistory(true).catch(() => {});
  refreshSnapshot()
    .then(() => {
      if (!reconnect) { refreshCtx(true); return; }
      loadSessions().catch(() => {});
      refreshCtx(true);
      // 重连对齐：服务端当前 run 已不在运行 → 清掉本地流式占位状态
      if (S.streaming) {
        const cur = S.wb?.currentRun;
        if (!cur || !["running", "waiting", "retrying"].includes(cur.status)) {
          S.streaming = false;
          if (S.currentTurn) { try { finishTurn(S.currentTurn); } catch {} }
          S.currentTurn = null;
          updateSendBtn();
          refreshBusyUi();
        }
      }
      refreshConnDetails().catch(() => {});
    })
    .catch(() => {});
}

function handleStatusMessage(d = {}) {
  if (d.recovering) {
    const stall = d.reason === "stall";
    setPiState("restarting", d.reason || null);
    S.stallReloading = stall;
    // 切换工作区是用户主动操作，不弹「正在重新加载 pi」提示条
    if (d.reason !== "workspace") {
      setNetBar("warn", stall ? "检测到任务无响应，正在自动重新加载…" : `正在重新加载 pi…（${d.reason || "重启"}）`, stall ? "stall" : "pi");
    }
    return;
  }
  if (d.limitReached || d.givingUp) {
    setPiState("disconnected", d.reason || null);
    const msg = d.message || (d.givingUp ? "pi 多次启动失败，已停止自动重启，请手动检查" : "任务卡住，已自动重载 3 次仍未恢复，请手动检查");
    setNetBar("err", msg, "stall");
    toast(msg, true);
    return;
  }
  if (typeof d.alive === "boolean") {
    if (d.alive) {
      setConn(true, false);
      clearNetBar("pi");
      clearNetBar("stall");
      S.stallReloading = false;
      if (d.reloaded) {
        const draft = d.draft || "";
        if (draft) {
          const input = $("input");
          if (input && !input.value.trim()) {
            input.value = draft;
            autoGrow();
            updateSendBtn();
            saveDraft();
          }
        }
        toast(draft ? "已自动重新加载并恢复会话（最后一条消息已回填输入框）" : "已自动重新加载并恢复会话");
        fetchHealthDetail();
      }
      setPiState("connected");
    } else if (d.starting || d.restarting) {
      setPiState(d.restarting ? "restarting" : "starting", d.reason || null);
      if (d.restarting) {
        setNetBar("warn", `pi 重启中…${d.attempt ? `（第 ${d.attempt} 次）` : ""}`, "pi");
      }
    } else {
      setPiState("disconnected", d.reason || null);
    }
  }
  if (d.model || d.thinkingLevel || Array.isArray(d.thinkingLevels)) {
    const st = {};
    if (d.model) st.model = d.model;
    if (d.thinkingLevel) st.thinkingLevel = d.thinkingLevel;
    applySnapshot({ state: st, thinkingLevels: d.thinkingLevels, models: S.models, alive: true, cwd: $("cwdPath").textContent });
  }
}

function connectWs() {
  if (S.gateShown) return;
  if (S.ws && (S.ws.readyState === 0 || S.ws.readyState === 1)) return;
  setSvcState("connecting", "连接中…");
  let ws;
  try {
    ws = new WebSocket(wsUrl());
  } catch (e) {
    setSvcState("offline", "创建连接失败");
    scheduleReconnect();
    return;
  }
  S.ws = ws;

  ws.onopen = () => {
    if (S.ws !== ws) return;
    S.retry = 0;
    setSvcState("online", "");
    startHeartbeat(ws);
    alignAfterReconnect();
    refreshConnDetails().catch(() => {});
  };
  ws.onmessage = (e) => {
    if (S.ws !== ws) return;
    S.lastMsgAt = Date.now();
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    if (msg.type === "snapshot") applySnapshot(msg.data);
    else if (msg.type === "pong") { /* 心跳应答，lastMsgAt 已刷新 */ }
    else if (msg.type === "event") onEvent(msg.data);
    else if (msg.type === "ui") renderUiRequest(msg.data);
    else if (msg.type === "workbench") onWorkbenchSummary(msg.data);
    else if (msg.type === "workbench-event") {
      if (msg.data?.kind === "change" && S.fpTab === "changes") scheduleChangesRefresh(160);
    }
    else if (msg.type === "ui-action") {
      const act = msg.data || {};
      try {
        if (act.kind === "approval") window.__openApprovalCenter?.(act.targetId || null);
        else if (act.kind === "settings") window.__openPetSettings?.();
        else if (act.kind === "error") window.__focusError?.();
        else if (act.kind === "workbench") { try { window.focus(); } catch {} }
      } catch {}
    }
    else if (msg.type === "title") scheduleLoadSessions();
    else if (msg.type === "sessions-meta") scheduleLoadSessions(220);
    else if (msg.type === "workspace-removed") {
      loadSessions().catch(() => {});
      loadWorkspace().catch(() => {});
    }
    else if (msg.type === "workspace") {
      S.wsRoot = msg.data?.cwd || S.wsRoot;
      S.currentWorkspace = S.wsRoot;
      S.wsTree = new Map();
      S.wsTreeOpen = new Set();
      S.wsSearchResults = null;
      if (S.fpTab === "workspace") renderWorkspacePanel();
      loadWorkspace().catch(() => {});
      refreshSnapshot().catch(() => {});
    }
    else if (msg.type === "ready") {
      setConn(true, false);
      clearNetBar("pi");
      clearNetBar("stall");
      S.stallReloading = false;
      // pi 刚就绪（比如后端重启）：强制对齐一次历史，避免界面停在上一个会话
      loadHistory(true).catch(() => {});
      refreshSnapshot().catch(() => {});
      loadProviders().catch(() => {});
      refreshCtx(true);
      fetchHealthDetail();
    } else if (msg.type === "status") {
      handleStatusMessage(msg.data || {});
      fetchHealthDetail();
    } else if (msg.type === "stall-notice") {
      const txt = msg.data?.message || "任务卡住，请手动检查";
      setNetBar("err", txt, "stall");
      toast(txt, true);
    } else if (msg.type === "fatal") {
      toast("pi 连接异常：" + msg.data, true);
      setPiState("disconnected", String(msg.data || ""));
    }
  };
  ws.onclose = (ev) => {
    if (S.ws !== ws) return;
    stopHeartbeat();
    S.ws = null;
    if (ev && ev.code === 4401) {
      showDesktopGate();
      return;
    }
    setSvcState("offline", ev && ev.code === 4000 ? "连接断开" : "连接已断开");
    setNetBar("warn", "与本地服务断开，正在自动重连…", "svc");
    scheduleReconnect();
  };
  ws.onerror = () => {};
}

// ---------------- 设置页 ----------------
function segSet(id, value) {
  for (const b of $(id).querySelectorAll("button")) b.classList.toggle("active", b.dataset.v === value);
}

async function loadSettingsIntoUi() {
  const st = S.settings;
  if (!st) return;
  segSet("themeSeg", st.theme);
  $("fontSize").value = st.chat.fontSize;
  $("fontSizeOut").textContent = st.chat.fontSize;
  segSet("densitySeg", st.chat.density);
  segSet("fontSeg", st.chat.font || "sans");
  const bubble = st.chat.bubble || "gray";
  for (const x of document.querySelectorAll(".bubble-swatch")) x.classList.toggle("active", x.dataset.v === bubble);
  $("showThinking").checked = st.chat.showThinking !== false;
  if ($("collapseThinking")) $("collapseThinking").checked = st.chat.collapseThinking === true;
  $("showTools").checked = st.chat.showTools !== false;
  $("petAutoStart").checked = !!st.pet.autoStart;
  renderThemeSelect();
  renderSettingsModelSelect();
}

// ---------------- 应用版本号（单一来源：后端 /api/health + snapshot） ----------------
function applyAppVersion(v) {
  if (!v) return;
  const sv = document.querySelector(".settings-ver");
  if (sv) sv.textContent = `v${v}`;
  const av = document.querySelector(".about-ver");
  if (av) av.textContent = `pi-desktop v${v}`;
}

// ---------------- N-01 / v1.4.6 凭据槽管理 ----------------
function renderProviderSlotOptions(brand, preferId = "") {
  const sel = $("provSelect");
  const row = $("provSlotRow");
  if (!sel) return;
  sel.innerHTML = "";
  if (!brand || brand === "__custom__") {
    const o = el("option", null, "自定义端点");
    o.value = "__custom__";
    sel.appendChild(o);
    sel.value = "__custom__";
    if (row) row.hidden = true;
    syncProviderCustomRows();
    syncProviderKeyHint();
    return;
  }
  if (row) row.hidden = false;
  const list = (S.providers || []).filter((s) => s.brand === brand);
  for (const p of list) {
    const suffix = p.hasKey ? ` · 已配置（${p.apiKeyMasked || "已配置"}）` : "";
    const o = el("option", null, `${p.label || p.id}${suffix}`);
    o.value = p.id;
    sel.appendChild(o);
  }
  const curModelProv = S.model?.provider || "";
  let pick = "";
  if (preferId && list.some((p) => p.id === preferId)) pick = preferId;
  else if (curModelProv && list.some((p) => p.id === curModelProv)) pick = curModelProv;
  else pick = list[0]?.id || "";
  if (pick) sel.value = pick;
  syncProviderCustomRows();
  syncProviderKeyHint();
}

function renderProviderOptions() {
  const brandSel = $("provBrandSelect");
  const slotSel = $("provSelect");
  if (!brandSel || !slotSel) return;
  const slots = S.providers || [];
  const brandOrder = [];
  const byBrand = new Map();
  for (const s of slots) {
    if (!byBrand.has(s.brand)) { byBrand.set(s.brand, []); brandOrder.push(s.brand); }
    byBrand.get(s.brand).push(s);
  }
  const prevBrand = brandSel.value;
  const prevSlot = slotSel.value;
  const prevSlotInfo = (S.providers || []).find((p) => p.id === prevSlot);
  const curModelProv = S.model?.provider || "";
  let brandWanted = "";
  if (prevBrand === "__custom__") brandWanted = "__custom__";
  else if (prevBrand && brandOrder.includes(prevBrand)) brandWanted = prevBrand;
  else if (prevSlotInfo && brandOrder.includes(prevSlotInfo.brand)) brandWanted = prevSlotInfo.brand;
  else if (curModelProv) {
    const cb = brandOf(curModelProv);
    if (brandOrder.includes(cb)) brandWanted = cb;
  }
  if (!brandWanted) brandWanted = brandOrder[0] || "__custom__";
  let slotWanted = "";
  if (brandWanted !== "__custom__") {
    if (prevSlotInfo && prevSlotInfo.brand === brandWanted) slotWanted = prevSlotInfo.id;
    else if (curModelProv && brandOf(curModelProv) === brandWanted) slotWanted = curModelProv;
  }
  brandSel.innerHTML = "";
  for (const brand of brandOrder) {
    const list = byBrand.get(brand) || [];
    const configured = list.filter((s) => s.hasKey).length;
    const suffix = configured ? `（已配置 ${configured}）` : "";
    const o = el("option", null, `${brandLabelFor(brand) || brand}${suffix}`);
    o.value = brand;
    brandSel.appendChild(o);
  }
  const custom = el("option", null, "自定义 / OpenAI 兼容");
  custom.value = "__custom__";
  brandSel.appendChild(custom);
  if ([...brandSel.options].some((o) => o.value === brandWanted)) brandSel.value = brandWanted;
  renderProviderSlotOptions(brandSel.value || "__custom__", slotWanted);
}

function syncProviderKeyHint() {
  const pid = $("provSelect")?.value || "";
  const info = pid && pid !== "__custom__" ? providerInfoOf(pid) : null;
  const inp = $("provKey");
  if (inp) {
    inp.placeholder = info?.keyHint ? `${info.keyHint}...` : "sk-...";
    inp.title = info?.label ? `${info.label}${info.hasKey ? "（已有 Key，保存将替换该槽位）" : ""}` : "";
  }
}

function syncProviderCustomRows() {
  const brand = $("provBrandSelect")?.value || "";
  const custom = brand === "__custom__" || $("provSelect")?.value === "__custom__";
  for (const id of ["provCustomIdRow", "provCustomBaseRow", "provCustomModelsRow"]) {
    const row = $(id);
    if (row) row.hidden = !custom;
  }
}

/** 粘贴 Key 后按后端 keyHint 预选品牌与槽位（只预选，不强制改写） */
function maybePreselectSlotByKey() {
  const inp = $("provKey");
  const sel = $("provSelect");
  const brandSel = $("provBrandSelect");
  if (!inp || !sel) return;
  const v = inp.value.trim();
  if (!v) return;
  if (sel.value === "__custom__") return;
  const curInfo = providerInfoOf(sel.value);
  if (curInfo?.keyHint && v.startsWith(curInfo.keyHint)) return;
  const candidates = (S.providers || []).filter((p) => p.keyHint && v.startsWith(p.keyHint));
  if (!candidates.length) return;
  const curBrand = brandSel?.value && brandSel.value !== "__custom__" ? brandSel.value : (curInfo?.brand || "");
  const pick = candidates.find((p) => p.brand === curBrand) || candidates[0];
  if (sel.value === pick.id && (!brandSel || brandSel.value === pick.brand)) return;
  if (brandSel) brandSel.value = pick.brand;
  renderProviderSlotOptions(pick.brand, pick.id);
  const msg = $("provMsg");
  if (msg) msg.textContent = `已预选「${brandLabelFor(pick.brand)} · ${pick.label || pick.id}」，请确认槽位（个人/团队、国内/国际）`;
}

function renderProviderList() {
  const box = $("provList");
  if (!box) return;
  box.innerHTML = "";
  const configured = (S.providers || []).filter((p) => p.hasKey);
  if (!configured.length) { box.innerHTML = ""; return; }
  for (const p of configured) {
    const info = providerInfoOf(p.id);
    const mc = Array.isArray(info?.models) ? info.models.length : 0;
    const row = el("div", "res-item prov-item");
    row.appendChild(el("span", "rname", p.label || p.id));
    const desc = `${brandLabelFor(p.id)} · ${p.id}${p.custom ? " · 自定义" : ""} · ${p.apiKeyMasked || "已配置"}${mc ? ` · ${mc} 个模型` : ""}`;
    row.appendChild(el("span", "rdesc", desc));
    const actions = el("div", "prov-actions");
    const replaceBtn = el("button", "btn ghost", "替换");
    replaceBtn.type = "button";
    replaceBtn.title = `替换 ${p.label || p.id} 的 Key（不影响同品牌其它槽位）`;
    replaceBtn.onclick = () => {
      const brandSel = $("provBrandSelect");
      if (brandSel && [...brandSel.options].some((o) => o.value === p.brand)) brandSel.value = p.brand;
      renderProviderSlotOptions(p.brand, p.id);
      const key = $("provKey");
      if (key) { key.scrollIntoView({ behavior: "smooth", block: "center" }); try { key.focus(); } catch {} }
      const msg = $("provMsg");
      if (msg) msg.textContent = `请粘贴新 Key 替换「${p.label || p.id}」`;
    };
    const delBtn = el("button", "btn ghost", "删除");
    delBtn.type = "button";
    delBtn.onclick = () => deleteProviderKey(p.id, p.label || p.id);
    actions.append(replaceBtn, delBtn);
    row.appendChild(actions);
    box.appendChild(row);
  }
}

/** 远端发现的新模型 / 可能下线提示（不自动删除本地模型） */
const DISCOVERED_PAGE_SIZE = 10;

function formatModelDate(ms) {
  const n = Number(ms) || 0;
  if (!n) return "—";
  const d = new Date(n);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toISOString().slice(0, 10);
}

/** 远端发现的新模型：分页表格，每页最多 10 个未添加模型，不显示 6 个月前上线的旧模型 */
function renderDiscoveredModels() {
  const block = $("modelDiscoveredBlock");
  const box = $("modelDiscovered");
  if (!block || !box) return;
  const cutoff = Date.now() - 183 * 24 * 60 * 60 * 1000;
  const all = (S.catalog?.discovered || [])
    .filter((d) => d && d.id && (!Number(d.created) || Number(d.created) >= cutoff))
    .slice()
    .sort((a, b) => (Number(b.created) || 0) - (Number(a.created) || 0) || String(a.id).localeCompare(String(b.id)));
  const info = $("modelDiscoveredInfo");
  if (!all.length) {
    block.hidden = true;
    box.innerHTML = "";
    S.discoveredPage = 0;
    if (info) info.textContent = "";
    return;
  }
  block.hidden = false;
  const totalPages = Math.max(1, Math.ceil(all.length / DISCOVERED_PAGE_SIZE));
  let page = Math.min(Math.max(0, Number(S.discoveredPage) || 0), totalPages - 1);
  S.discoveredPage = page;
  const items = all.slice(page * DISCOVERED_PAGE_SIZE, (page + 1) * DISCOVERED_PAGE_SIZE);
  box.innerHTML = "";
  for (const d of items) {
    const row = el("div", "disc-row");
    const name = el("span", "disc-model-name", d.name || d.id);
    name.title = d.name && d.name !== d.id ? `${d.name} · ${d.id}` : d.id;
    const source = el("span", "disc-source", `${d.brandLabel || brandLabelFor(d.provider)} · ${d.slotLabel || sourceLabelFor(d.provider)}`);
    source.title = source.textContent;
    const date = el("span", "disc-date", formatModelDate(d.created));
    date.title = d.created ? `上线时间 ${formatModelDate(d.created)}` : "远端未提供上线时间";
    const btn = el("button", "btn", "加入本地");
    btn.type = "button";
    btn.onclick = () => addDiscoveredModel(d.provider, d.id, btn);
    row.append(name, source, date, btn);
    box.appendChild(row);
  }
  if (info) info.textContent = `共 ${all.length} 个未添加`;
  if ($("modelDiscoveredPage")) $("modelDiscoveredPage").textContent = `${page + 1} / ${totalPages}`;
  const prev = $("modelDiscoveredPrev");
  const next = $("modelDiscoveredNext");
  if (prev) {
    prev.disabled = page <= 0;
    prev.onclick = () => { if ((Number(S.discoveredPage) || 0) > 0) { S.discoveredPage = Number(S.discoveredPage) - 1; renderDiscoveredModels(); } };
  }
  if (next) {
    next.disabled = page >= totalPages - 1;
    next.onclick = () => { if ((Number(S.discoveredPage) || 0) < totalPages - 1) { S.discoveredPage = Number(S.discoveredPage) + 1; renderDiscoveredModels(); } };
  }
}

async function loadProviders() {
  try {
    const r = await api("/api/models/catalog");
    applyCatalog(r);
  } catch {}
  renderProviderOptions();
  renderProviderList();
  renderSettingsModelSelect();
  renderModelPicker();
  renderDiscoveredModels();
}

/** 模型配置变更后刷新快照与统一目录（后端已重载 pi，不再额外调 /api/pi/restart） */
async function refreshAfterModelChange() {
  for (let i = 0; i < 4; i++) {
    await refreshSnapshot().catch(() => {});
    await loadProviders();
    if ((S.models || []).length) break;
    await new Promise((res) => setTimeout(res, 250));
  }
  renderProviderOptions();
  renderProviderList();
  renderSettingsModelSelect();
  renderModelPicker();
  renderDiscoveredModels();
}

/** 配置变更遇到活跃任务：提示是否立即重启 pi，默认等任务结束后自动生效 */
async function handleBusyModelChange(r, msgEl) {
  if (!r?.busy) return { restarted: !!r?.restarted, pending: !!r?.pendingRestart };
  const ok = await appConfirm({
    title: "模型配置已保存",
    message: "当前有任务正在运行，已阻止自动重启 pi 打断回答。是否立即重启 pi 使配置生效？",
    detail: "取消：等当前任务结束后自动重载生效（当前会话与历史保留）",
    confirmText: "立即重启",
    cancelText: "任务结束后生效",
  });
  if (!ok) {
    if (msgEl) msgEl.textContent = "配置已保存，当前任务结束后自动生效";
    toast("配置已保存，当前任务结束后自动生效");
    return { restarted: false, pending: true };
  }
  try {
    if (msgEl) msgEl.textContent = "正在重启 pi…";
    const rr = await api("/api/models/reload", { method: "POST", body: { force: true } });
    if (rr.catalog) applyCatalog(rr.catalog);
    if (msgEl) msgEl.textContent = rr.ok ? "已重启 pi 并生效" : (rr.error || "重启失败");
    return { restarted: !!rr.ok, pending: !!rr.pendingRestart, error: rr.error || "" };
  } catch (e) {
    if (msgEl) msgEl.textContent = e.message;
    toast(e.message, true);
    return { restarted: false, pending: true, error: e.message };
  }
}

async function refreshModels() {
  const btn = $("modelRefresh");
  const msg = $("modelRefreshMsg");
  if (btn) btn.disabled = true;
  if (msg) msg.textContent = "正在刷新模型…";
  try {
    const r = await api("/api/models/refresh", { method: "POST", body: {} });
    if (r.catalog && !r.busy) applyCatalog(r.catalog);
    let forcedRestart = false;
    if (r.busy) {
      const h = await handleBusyModelChange(r, msg);
      forcedRestart = !!h?.restarted;
    }
    await refreshAfterModelChange();
    const parts = [];
    if (r.discovered?.length) parts.push(`发现 ${r.discovered.length} 个新模型`);
    if (r.offline?.length) parts.push(`已下架 ${r.offline.length} 个下线模型`);
    if (r.errors?.length) parts.push(`${r.errors.length} 个槽位探测失败`);
    if (r.autoAddedProviders?.length) parts.push(`已自动补入 ${r.autoAddedProviders.length} 个槽位`);
    if (S.pendingModelRestart) parts.push("配置将在当前任务结束后生效");
    else parts.push((r.restarted || forcedRestart) ? "已重载 pi 生效" : "已刷新");
    if (msg) msg.textContent = parts.join("；");
    toast(parts.join("；"));
    checkCurrentModelAvailability({ notify: true });
    renderSettingsModelSelect();
    renderModelPicker();
  } catch (e) {
    if (msg) msg.textContent = e.message;
    toast(e.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function addDiscoveredModel(provider, modelId, btn) {
  if (btn) btn.disabled = true;
  try {
    const r = await api("/api/models/catalog/add", { method: "POST", body: { provider, modelIds: [modelId] } });
    if (r.busy) await handleBusyModelChange(r, $("modelRefreshMsg"));
    if (r.catalog && !r.busy) applyCatalog(r.catalog);
    await refreshAfterModelChange();
    const msg = $("modelRefreshMsg");
    const pending = !!S.pendingModelRestart;
    if (msg) msg.textContent = pending ? `已写入 models.json（${modelId}），当前任务结束后生效` : `已加入本地并生效：${modelId}`;
    toast(pending ? `已加入本地（任务结束后生效）：${modelId}` : `已加入本地模型：${modelId}`);
  } catch (e) {
    toast(e.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function testProviderConnection() {
  const sel = $("provSelect")?.value || "";
  const apiKey = $("provKey")?.value.trim() || "";
  const msg = $("provMsg");
  if (!sel) return;
  if (!apiKey) { if (msg) msg.textContent = "请先填写 API Key"; return; }
  const body = { provider: sel === "__custom__" ? ($("provCustomId")?.value.trim() || "custom") : sel, apiKey };
  if (sel === "__custom__") body.baseUrl = $("provCustomBase")?.value.trim() || "";
  if (msg) msg.textContent = "正在测试连接…";
  try {
    const r = await api("/api/models/providers/test", { method: "POST", body });
    if (r.ok) {
      if (msg) msg.textContent = `连接成功${r.models?.length ? `（${r.models.length} 个模型）` : ""}`;
      toast("连接成功");
      if (sel === "__custom__" && r.models?.length && $("provCustomModels") && !$("provCustomModels").value.trim()) {
        $("provCustomModels").value = r.models.slice(0, 10).join(", ");
      }
    } else {
      if (msg) msg.textContent = r.error || "连接失败";
      toast(r.error || "连接失败", true);
    }
  } catch (e) { if (msg) msg.textContent = e.message; toast(e.message, true); }
}

async function saveProviderKey() {
  const sel = $("provSelect")?.value || "";
  const apiKey = $("provKey")?.value.trim() || "";
  const msg = $("provMsg");
  if (!sel) return;
  if (!apiKey) { if (msg) msg.textContent = "请填写 API Key"; return; }
  let payload = null;
  if (sel === "__custom__") {
    const pid = ($("provCustomId")?.value.trim() || "custom").replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 48);
    const baseUrl = $("provCustomBase")?.value.trim() || "";
    const models = $("provCustomModels")?.value.trim() || "";
    if (!/^https?:\/\//i.test(baseUrl)) { if (msg) msg.textContent = "Base URL 需以 http(s):// 开头"; return; }
    if (!models) { if (msg) msg.textContent = "请填写至少一个模型 ID"; return; }
    payload = { provider: pid, customProviderId: true, baseUrl, models, apiKey };
  } else {
    payload = { provider: sel, apiKey };
  }
  const btn = $("provSave");
  if (btn) btn.disabled = true;
  if (msg) msg.textContent = "正在保存…";
  try {
    const r = await api("/api/models/providers", { method: "POST", body: payload });
    if ($("provKey")) $("provKey").value = "";
    if (r.busy) {
      await handleBusyModelChange(r, msg);
      await refreshAfterModelChange();
      if (S.pendingModelRestart) {
        if (msg) msg.textContent = "配置已保存，当前任务结束后自动生效";
        toast("配置已保存，当前任务结束后自动生效");
        return;
      }
    }
    if (msg) msg.textContent = "正在加载新模型…";
    await refreshAfterModelChange();
    if (S.pendingModelRestart) {
      if (msg) msg.textContent = "配置已保存，当前任务结束后自动生效";
      toast("配置已保存，当前任务结束后自动生效");
      return;
    }
    const brand = brandOf(r.provider);
    const m = pickModelForBrand(brand, r.provider);
    if (r.probeWarning) toast("连接提示：" + r.probeWarning);
    if (m) {
      await changeModel(`${m.provider}::${m.id}`);
      if (msg) msg.textContent = "已启用";
      toast(`凭据已保存并启用：${brandLabelFor(brand)} · ${m.name || m.id}`);
    } else {
      if (msg) msg.textContent = "Key 已保存，但没有可用模型";
      toast("Key 已保存，但该槽位没有可用模型（请检查 Base URL / 模型 ID）", true);
    }
    await loadProviders();
  } catch (e) {
    if (msg) msg.textContent = e.message;
    toast(e.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function deleteProviderKey(provider, label) {
  const ok = await appConfirm({
    title: "删除凭据槽",
    message: `删除 ${label || provider} 的 API Key？同品牌其它槽位不受影响。`,
    confirmText: "删除",
    danger: true,
  });
  if (!ok) return;
  let cleanModels = false;
  const info = providerInfoOf(provider);
  if (info?.modelsFile) {
    cleanModels = await appConfirm({
      title: "清理模型配置",
      message: `是否同时清理 models.json 中「${label || provider}」的模型配置？`,
      detail: "选「仅删 Key」会保留 models.json 片段，之后可手动恢复。",
      confirmText: "一并清理",
      cancelText: "仅删 Key",
      danger: true,
    });
  }
  try {
    const r = await api(`/api/models/providers/${encodeURIComponent(provider)}`, { method: "DELETE", body: { cleanModels } });
    toast("Key 已清除，正在刷新模型…");
    if (r.busy) await handleBusyModelChange(r, $("provMsg"));
    await refreshAfterModelChange();
    // 不静默切换：明确提示当前模型不可用，由用户手动选择替代模型
    checkCurrentModelAvailability({ notify: true });
    renderSettingsModelSelect();
    renderModelPicker();
  } catch (e) { toast(e.message, true); }
}

// ---------------- 个性化主题下拉 ----------------
const DEFAULT_THEME = { id: "", name: "默认配色", hue: null, piAvatar: "", meAvatar: "", builtin: true };

/** 右侧那一组圆：两个头像 + 主题色 */
function themeRightHtml(t) {
  const isDefault = !t.id;
  const faces = isDefault
    ? `<span class="ts-face empty"></span><span class="ts-face empty"></span>`
    : `<img class="ts-face" src="${esc(assetUrl(t.piAvatar))}" alt="pi"><img class="ts-face" src="${esc(assetUrl(t.meAvatar))}" alt="me">`;
  const hue = isDefault
    ? `<span class="ts-hue none"></span>`
    : `<span class="ts-hue" style="--h:${Number(t.hue) || 220}"></span>`;
  return faces + hue;
}

/** 下拉菜单内容按需渲染：收起时不生成 <img>，避免启动时把全部主题头像都拉一遍 */
function themeMenuHtml() {
  const list = S.themes?.list || [];
  const activeId = activeTheme()?.id || "";
  return [DEFAULT_THEME, ...list]
    .map((t) => {
      const tag = t.id ? (t.builtin ? `<span class="ts-row-tag">内置</span>` : "") : `<span class="ts-row-tag">默认</span>`;
      return `<button class="ts-row${t.id === activeId ? " active" : ""}" data-id="${esc(t.id)}" role="option" aria-selected="${t.id === activeId}">
        <span class="ts-row-name">${esc(t.name)}</span>${tag}
        <span class="ts-row-right">${themeRightHtml(t)}</span>
      </button>`;
    })
    .join("");
}

function renderThemeSelect() {
  const menu = $("tsMenu");
  if (!menu) return;
  const list = S.themes?.list || [];
  const cur = activeTheme() || DEFAULT_THEME;
  $("themeCount").textContent = list.length ? `(${list.length})` : "";
  $("tsName").textContent = cur.name || "默认配色";
  $("tsRight").innerHTML = themeRightHtml(cur);
  if (!menu.hidden) menu.innerHTML = themeMenuHtml();
  // 默认配色没有素材可编辑/重命名/删除；内置主题可编辑/重命名但不能删
  if ($("themeEdit")) $("themeEdit").disabled = !cur.id;
  $("themeRename").disabled = !cur.id;
  $("themeDelete").disabled = !cur.id || !!cur.builtin;
}

function openThemeMenu(open) {
  const menu = $("tsMenu");
  menu.hidden = !open;
  if (open) menu.innerHTML = themeMenuHtml();
  $("tsTrigger").setAttribute("aria-expanded", open ? "true" : "false");
}

function bindThemeSelectEvents() {
  $("tsTrigger").onclick = (e) => { e.stopPropagation(); openThemeMenu($("tsMenu").hidden); };
  $("tsMenu").onclick = (e) => {
    if (e.target.tagName === "INPUT") return;
    const row = e.target.closest(".ts-row");
    if (!row) return;
    openThemeMenu(false);
    if (row.dataset.id !== (activeTheme()?.id || "")) applyThemeId(row.dataset.id);
  };
  // 点空白处 / Esc 收起
  // 点空白处 / Esc 收起：主题行自己的控件（重命名/删除按钮）不能算“点外面”，
  // 否则菜单刚展开就被关掉，看起来像点了没反应
  document.addEventListener("click", (e) => {
    if ($("tsMenu").hidden) return;
    if (e.target.closest?.("#themeSelect, .theme-pick-row")) return;
    openThemeMenu(false);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || $("tsMenu").hidden) return;
    // 只收下拉：不拦住的话，外面“Esc 关设置面板”会把整个设置一起关掉
    e.stopImmediatePropagation();
    openThemeMenu(false);
  });

  $("themeRename").onclick = (e) => {
    e.stopPropagation();
    const t = activeTheme();
    if (!t) return toast("默认配色没有名字可改", true);
    startThemeRename(t);
  };
  $("themeDelete").onclick = (e) => {
    e.stopPropagation();
    const t = activeTheme();
    if (!t) return;
    if (t.builtin) return toast("内置主题不能删除（可以重命名）", true);
    deleteThemeWithConfirm($("themeDelete"), t.id);
  };
}

async function applyThemeId(id, quiet = false) {
  try {
    const r = await api("/api/themes/active", { method: "POST", body: { id } });
    S.themes = { active: r.active, list: r.list };
    const st = await api("/api/settings");
    S.settings = st.settings;
    applySettings(st.settings);
    renderThemeSelect();
    refreshAvatarsDom();
    loadSettingsIntoUi();
    if (!quiet) toast(id ? `已套用「${(activeTheme() || {}).name || ""}」` : "已回到默认配色");
  } catch (e) { toast(e.message, true); }
}

function startThemeRename(t) {
  renderThemeSelect();
  openThemeMenu(true);
  const row = $("tsMenu").querySelector(`.ts-row[data-id="${CSS.escape(t.id)}"]`);
  const nameEl = row?.querySelector(".ts-row-name");
  if (!nameEl) return;
  const input = el("input", "ts-rename-input");
  input.value = t.name;
  nameEl.replaceWith(input);
  input.focus();
  input.select();
  let done = false;
  const finish = async (save) => {
    if (done) return;
    done = true;
    const name = input.value.trim();
    if (save && name && name !== t.name) {
      try {
        const r = await api(`/api/themes/${encodeURIComponent(t.id)}/rename`, { method: "POST", body: { name } });
        S.themes = { active: r.active, list: r.list };
      } catch (e) { toast(e.message, true); }
    }
    renderThemeSelect();
    openThemeMenu(false);
    loadSettingsIntoUi();
  };
  input.onkeydown = (e) => {
    if (e.key !== "Enter" && e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();   // 别让 Esc 顺带把设置面板关了
    finish(e.key === "Enter");
  };
  input.onblur = () => finish(true);
}

// 删除要二次确认：第一次点把按钮变成「确认删除」（3 秒后自动收回）
const themeDelPending = new Set();
async function deleteThemeWithConfirm(btn, id) {
  if (!themeDelPending.has(id)) {
    themeDelPending.add(id);
    btn.textContent = "确认删除";
    btn.classList.add("danger");
    setTimeout(() => {
      themeDelPending.delete(id);
      if (btn.isConnected) { btn.textContent = "删除"; btn.classList.remove("danger"); }
    }, 3000);
    return;
  }
  themeDelPending.delete(id);
  try {
    const r = await api(`/api/themes/${encodeURIComponent(id)}`, { method: "DELETE" });
    S.themes = { active: r.active, list: r.list };
    const st = await api("/api/settings");
    S.settings = st.settings;
    applySettings(st.settings);
    renderThemeSelect();
    refreshAvatarsDom();
    loadSettingsIntoUi();
    toast("主题已删除（素材副本一并删了）");
  } catch (e) { toast(e.message, true); }
}

// ---- 自定义主题向导 ----
const TD = { piAvatar: "", meAvatar: "", bg: "", palette: null, editing: null };

/** 从背景图取主色相（和服务端只存 hue/sat 的约定一致） */
function themePaletteOf(dataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      try {
        const W = 56;
        const H = Math.max(1, Math.round((img.height / img.width) * W));
        const cv = document.createElement("canvas");
        cv.width = W; cv.height = H;
        const g = cv.getContext("2d", { willReadFrequently: true });
        g.drawImage(img, 0, 0, W, H);
        const d = g.getImageData(0, 0, W, H).data;
        let sx = 0, sy = 0, sw = 0, satSum = 0, n = 0;
        for (let i = 0; i < d.length; i += 4) {
          const r = d[i] / 255, gg = d[i + 1] / 255, b = d[i + 2] / 255;
          const mx = Math.max(r, gg, b), mn = Math.min(r, gg, b);
          const l = (mx + mn) / 2;
          const s = mx === mn ? 0 : (mx - mn) / (1 - Math.abs(2 * l - 1));
          if (s < 0.08) continue;
          let h;
          if (mx === r) h = (60 * ((gg - b) / (mx - mn)) + 360) % 360;
          else if (mx === gg) h = 60 * ((b - r) / (mx - mn)) + 120;
          else h = 60 * ((r - gg) / (mx - mn)) + 240;
          const w = s * (1 - Math.abs(l - 0.52) * 1.4);
          if (w <= 0) continue;
          const a = (h * Math.PI) / 180;
          sx += Math.cos(a) * w;
          sy += Math.sin(a) * w;
          sw += w; satSum += s; n++;
        }
        if (!sw) return resolve({ hue: 220, sat: 30 });
        const hue = Math.round(((Math.atan2(sy, sx) * 180) / Math.PI + 360) % 360);
        resolve({ hue, sat: clamp(Math.round((satSum / (n || 1)) * 170), 16, 46) });
      } catch (e) { reject(e); }
    };
    img.onerror = () => reject(new Error("背景图读取失败"));
    img.src = dataUrl;
  });
}

const PICK_META = { piAvatar: ["pickPi", "pi 头像"], meAvatar: ["pickMe", "我的头像"], bg: ["pickBg", "背景图"] };

function tdReset(theme = null) {
  TD.piAvatar = TD.meAvatar = TD.bg = "";
  TD.palette = theme ? { hue: theme.hue, sat: theme.sat } : null;
  TD.editing = theme || null;
  for (const [k, [boxId, label]] of Object.entries(PICK_META)) {
    const box = $(boxId);
    const url = theme ? (k === "bg" ? theme.bgImage : theme[k]) : "";
    box.innerHTML = url ? `<img src="${esc(assetUrl(url))}" alt="${esc(label)}">` : `<span>${esc(label)}</span>`;
    box.classList.toggle("avatar", k !== "bg" && !!url);
  }
  // 初始名字基于现有主题数 + 1（如已有 4 套 -> 自定义主题5）
  const next = (S.themes?.list || []).length + 1;
  $("themeModalTitle").textContent = theme ? "编辑主题" : "新建自定义主题";
  $("themeModalSave").textContent = theme ? "保存修改" : "保存并套用";
  $("themeName").value = theme ? (theme.name || "") : "";
  $("themeName").placeholder = `自定义主题${next}`;
  $("themeModalHint").textContent = theme ? "可只替换其中一张图片，未更换的素材保持不变" : "";
  for (const b of document.querySelectorAll("[data-pick]")) b.textContent = theme ? "更换图片" : "选择图片";
}

function openThemeModal(theme = null) {
  tdReset(theme);
  openModalFocus($("themeModal"), $("themeName"));
  $("themeName").focus();
  if (theme) try { $("themeName").select(); } catch {}
}

function pickThemeImage(kind) {
  const inp = document.createElement("input");
  inp.type = "file";
  inp.accept = "image/*";
  inp.onchange = () => {
    const f = inp.files?.[0];
    if (!f) return;
    const limitMB = kind === "bg" ? 16 : 4;
    if (f.size > limitMB * 1024 * 1024) return toast(`图片超过 ${limitMB}MB`, true);
    const reader = new FileReader();
    reader.onload = async () => {
      TD[kind] = String(reader.result);
      const [boxId, label] = PICK_META[kind];
      const box = $(boxId);
      box.innerHTML = `<img src="${TD[kind]}" alt="${label}">`;
      box.classList.toggle("avatar", kind !== "bg");
      if (kind === "bg") {
        $("themeModalHint").textContent = "正在从背景图取色…";
        try {
          TD.palette = await themePaletteOf(TD.bg);
          $("themeModalHint").textContent = `主色相 ${TD.palette.hue}° · 配色自动适配`;
        } catch {
          TD.palette = null;
          $("themeModalHint").textContent = "取色失败，保存时用默认色（不影响使用）";
        }
      }
    };
    reader.readAsDataURL(f);
  };
  inp.click();
}

async function saveTheme() {
  const editing = TD.editing;
  if (editing) {
    const body = {};
    const name = $("themeName").value.trim();
    if (name && name !== editing.name) body.name = name;
    if (TD.piAvatar) body.piAvatar = TD.piAvatar;
    if (TD.meAvatar) body.meAvatar = TD.meAvatar;
    if (TD.bg) {
      body.bg = TD.bg;
      const pal = TD.palette || (await themePaletteOf(TD.bg).catch(() => ({ hue: editing.hue, sat: editing.sat })));
      body.hue = pal.hue;
      body.sat = pal.sat;
    }
    if (!Object.keys(body).length) { closeModalFocus($("themeModal")); return; }
    $("themeModalSave").disabled = true;
    $("themeModalHint").textContent = "正在保存修改…";
    try {
      const r = await api(`/api/themes/${encodeURIComponent(editing.id)}/update`, { method: "POST", body });
      S.themes = { active: r.active, list: r.list };
      closeModalFocus($("themeModal"));
      const st = await api("/api/settings");
      S.settings = st.settings;
      applySettings(st.settings);
      renderThemeSelect();
      refreshAvatarsDom();
      loadSettingsIntoUi();
      toast(`主题「${r.theme.name}」已更新`);
    } catch (e) {
      $("themeModalHint").textContent = e.message;
      toast(e.message, true);
    } finally {
      $("themeModalSave").disabled = false;
    }
    return;
  }
  if (!TD.piAvatar) return toast("先选 pi 头像", true);
  if (!TD.meAvatar) return toast("先选我的头像", true);
  if (!TD.bg) return toast("先选背景图", true);
  const pal = TD.palette || (await themePaletteOf(TD.bg).catch(() => ({ hue: 220, sat: 32 })));
  $("themeModalSave").disabled = true;
  $("themeModalHint").textContent = "正在保存…";
  try {
    const r = await api("/api/themes/import", {
      method: "POST",
      body: {
        name: $("themeName").value.trim(),
        piAvatar: TD.piAvatar,
        meAvatar: TD.meAvatar,
        bg: TD.bg,
        hue: pal.hue,
        sat: pal.sat,
      },
    });
    S.themes = { active: r.active, list: r.list };
    closeModalFocus($("themeModal"));
    await applyThemeId(r.theme.id, true);
    toast(`主题「${r.theme.name}」已保存并套用`);
  } catch (e) {
    $("themeModalHint").textContent = e.message;
    toast(e.message, true);
  } finally {
    $("themeModalSave").disabled = false;
  }
}

function bindThemeEvents() {
  $("themeNew").onclick = () => openThemeModal(null);
  $("themeEdit").onclick = () => {
    const t = activeTheme();
    if (!t) return toast("默认配色没有素材可编辑，先选一个主题或新建一个", true);
    openThemeModal(t);
  };
  $("themeOpenDir").onclick = async () => {
    try {
      const r = await api("/api/themes/open", { method: "POST", body: {} });
      toast(r.ok ? "已打开素材文件夹" : "资源管理器没打开，路径：" + r.path, !r.ok);
    } catch (e) { toast(e.message, true); }
  };
  $("themeModalClose").onclick = () => { $("themeModal").hidden = true; };
  $("themeModalCancel").onclick = () => closeModalFocus($("themeModal"));
  $("themeModalSave").onclick = saveTheme;
  $("themeModal").addEventListener("click", (e) => { if (e.target === $("themeModal")) closeModalFocus($("themeModal")); });
  for (const b of document.querySelectorAll("[data-pick]")) b.onclick = () => pickThemeImage(b.dataset.pick);

  bindThemeSelectEvents();
}

async function openSettings() {
  openModalFocus($("settingsOverlay"), $("settingsClose"));
  loadSettingsIntoUi();
  loadProviders().catch(() => {});
  loadResources().catch(() => {});
  loadVersion().catch(() => {});
  $("cfgPath").textContent = S.cfgPaths.file || "—";
}

function closeSettings() {
  closeModalFocus($("settingsOverlay"));
}

async function loadResources() {
  const data = await api("/api/resources");
  const fill = (id, arr, render) => {
    const box = $(id);
    box.innerHTML = "";
    if (!arr.length) { box.innerHTML = `<div class="muted">（无）</div>`; return; }
    for (const item of arr) {
      const row = el("div", "res-item");
      row.appendChild(el("span", "rname", render.name(item)));
      row.appendChild(el("span", "rdesc", render.desc(item)));
      box.appendChild(row);
    }
  };

  $("extCount").textContent = `(${data.extensions.length})`;
  fill("extList", data.extensions, { name: (x) => x.id, desc: (x) => x.description || "" });

  const cmds = await api("/api/commands").catch(() => ({ commands: [] }));
  const skillCmds = (cmds.commands || []).filter((c) => c.source === "skill");
  const skills = [...data.skills, ...skillCmds.map((c) => ({ id: c.name, description: c.description || "" }))];
  const seen = new Set();
  const uniq = skills.filter((s) => (seen.has(s.id) ? false : (seen.add(s.id), true)));
  $("skillCount").textContent = `(${uniq.length})`;
  fill("skillList", uniq, { name: (x) => x.id, desc: (x) => x.description || "" });

  const nonSkill = (cmds.commands || []).filter((c) => c.source !== "skill");
  fill("cmdList", nonSkill, { name: (x) => "/" + x.name, desc: (x) => `${x.source}${x.description ? " · " + x.description : ""}` });
}

function applyVersionUi(v) {
  if (!v) return;
  if ($("piVersion")) $("piVersion").textContent = v.current || "未知";
  if ($("piLatest")) $("piLatest").textContent = v.latest ? (v.hasUpdate ? `最新 ${v.latest}（可更新）` : `最新 ${v.latest}`) : "（无法检查 registry）";
}

async function loadVersion(force = false) {
  const v = await api("/api/pi/version" + (force ? "?force=1" : ""));
  applyVersionUi(v);
  return v;
}

function showPiUpdatePrompt(v) {
  const ov = $("piUpdateOverlay");
  if (!ov || !v) return;
  S.updateInfo = v;
  if ($("piUpdateCurrent")) $("piUpdateCurrent").textContent = v.current || "未知";
  if ($("piUpdateLatest")) $("piUpdateLatest").textContent = v.latest || "未知";
  const log = $("piUpdateLog");
  if (log) { log.hidden = true; log.textContent = ""; }
  const btn = $("piUpdateNow");
  if (btn) { btn.disabled = false; btn.textContent = "立即更新"; }
  const later = $("piUpdateLater");
  if (later) later.disabled = false;
  openModalFocus(ov, $("piUpdateNow"));
}

function closePiUpdatePrompt() {
  const ov = $("piUpdateOverlay");
  if (ov) closeModalFocus(ov);
}

async function checkPiUpdate({ auto = false } = {}) {
  let v;
  try { v = await loadVersion(!auto); } catch { return null; }
  if (!v || !v.hasUpdate) return v;
  if (auto && sessionStorage.getItem("pi.update.prompted") === "1") return v;
  if (auto) { try { sessionStorage.setItem("pi.update.prompted", "1"); } catch {} }
  showPiUpdatePrompt(v);
  return v;
}

async function runPiUpdate() {
  const btn = $("piUpdateNow");
  const later = $("piUpdateLater");
  const log = $("piUpdateLog");
  if (!btn || btn.disabled) return;
  btn.disabled = true;
  if (later) later.disabled = true;
  btn.textContent = "正在更新…";
  if (log) { log.hidden = false; log.textContent = "正在执行 pi update pi，请稍候…"; }
  try {
    const r = await api("/api/pi/update", { method: "POST", body: {} });
    const text = [
      "✓ 更新完成" + (r.after ? `：${r.before || "?"} → ${r.after}` : ""),
      r.restarted ? "pi 已自动重启" : "提示：请手动重启 pi 使新版本生效",
      r.output ? "\n" + r.output : "",
    ].join("\n").trim();
    if (log) log.textContent = text;
    toast("pi 已更新" + (r.after ? `到 ${r.after}` : ""));
    applyVersionUi({ current: r.after || (S.updateInfo?.current || ""), latest: r.latest || (S.updateInfo?.latest || ""), hasUpdate: !!(r.latest && r.after && r.latest !== r.after && r.hasUpdate) });
    setTimeout(() => { closePiUpdatePrompt(); refreshSnapshot().catch(() => {}); refreshConnDetails().catch(() => {}); }, 1200);
  } catch (e) {
    if (log) log.textContent = "✗ 更新失败：\n" + (e.message || String(e));
    toast(e.message || String(e), true);
    btn.disabled = false;
    btn.textContent = "重试更新";
    if (later) later.disabled = false;
  }
}

// ---------------- 主界面三栏宽度约束 ----------------
// 侧栏 / 聊天 / 右侧面板：持久化宽度、CSS 兜底和拖拽都走同一套动态约束，
// 保证聊天区永远保留最小宽度，侧栏与文件面板不能把布局挤坏。
const LAYOUT_LIMITS = {
  sbMin: 150,
  sbMax: 420,
  sbDefault: 268,
  railW: 56,
  fpMin: 180,
  fpMax: 720,
  fpDefault: 420,
  // 对话区至少 60% 宽度；左边栏最大 17%；右边栏最大 23%
  chatRatio: 0.6,
  sbRatioMax: 0.17,
  fpRatioMax: 0.23,
  resizerW: 5,
};

function layoutReadCssPx(name, fallback) {
  try {
    const raw = getComputedStyle(document.documentElement).getPropertyValue(name);
    const n = parseFloat(raw);
    return Number.isFinite(n) ? n : fallback;
  } catch { return fallback; }
}

function applyLayoutWidths(overrides = {}) {
  const root = document.documentElement;
  const sidebarEl = $("sidebar");
  const fileEl = $("filePanel");
  if (!sidebarEl || !fileEl) return null;
  const W = Math.max(320, window.innerWidth || root.clientWidth || 320);
  const collapsed = sidebarEl.classList.contains("collapsed");
  const fileOpen = !fileEl.classList.contains("hidden");
  const overlayMode = W < 960; // 窄窗媒体查询（≤959px）：左右栏转为绝对定位浮层，对话区占满
  const resizers = (collapsed ? 0 : LAYOUT_LIMITS.resizerW) + (fileOpen ? LAYOUT_LIMITS.resizerW : 0);
  const railW = LAYOUT_LIMITS.railW;
  const sbResizer = $("sbResize");
  if (sbResizer) sbResizer.classList.toggle("hidden", collapsed);

  const settingsUi = S.settings?.ui || {};
  const wantSbRaw = overrides.sb !== undefined ? overrides.sb : (settingsUi.sidebarWidth ?? LAYOUT_LIMITS.sbDefault);
  const wantFpRaw = overrides.fp !== undefined ? overrides.fp : (settingsUi.filePanelWidth ?? LAYOUT_LIMITS.fpDefault);
  const sbPref = clamp(Number(wantSbRaw) || LAYOUT_LIMITS.sbDefault, LAYOUT_LIMITS.sbMin, LAYOUT_LIMITS.sbMax);
  const fpPref = clamp(Number(wantFpRaw) || LAYOUT_LIMITS.fpDefault, LAYOUT_LIMITS.fpMin, LAYOUT_LIMITS.fpMax);

  // 对话区最小宽度 = 应用宽度 × 60%
  const chatMin = overlayMode ? 0 : Math.ceil(W * LAYOUT_LIMITS.chatRatio);
  // 扣掉对话最小宽度与拖拽条后，左右栏可用的总宽度
  const sideBudget = Math.max(0, W - chatMin - resizers);
  // 左右栏百分比硬上限
  const sbCap = Math.min(LAYOUT_LIMITS.sbMax, Math.floor(W * LAYOUT_LIMITS.sbRatioMax));
  const fpCap = Math.min(LAYOUT_LIMITS.fpMax, Math.floor(W * LAYOUT_LIMITS.fpRatioMax));

  let sbMinEff = collapsed ? railW : LAYOUT_LIMITS.sbMin;
  let fpMinEff = LAYOUT_LIMITS.fpMin;
  let sbMaxEff = sbCap;
  let fpMaxEff = fileOpen ? fpCap : 0;

  if (!overlayMode) {
    if (!collapsed && fileOpen) {
      // 两边都展开：在 40% 的侧栏预算里按 17:23 分配，保证对话区 ≥60%
      const pLeft = Math.floor(sideBudget * 17 / 40);
      const pRight = sideBudget - pLeft;
      sbMaxEff = Math.min(sbCap, pLeft);
      fpMaxEff = Math.min(fpCap, pRight);
    } else if (!collapsed && !fileOpen) {
      sbMaxEff = Math.min(sbCap, sideBudget);
    } else if (collapsed && fileOpen) {
      sbMinEff = railW;
      fpMaxEff = Math.min(fpCap, Math.max(LAYOUT_LIMITS.fpMin, sideBudget - railW));
    }
    sbMaxEff = Math.max(sbMinEff, sbMaxEff);
    fpMaxEff = fileOpen ? Math.max(fpMinEff, fpMaxEff) : 0;
  }

  let sb = collapsed ? railW : clamp(sbPref, sbMinEff, sbMaxEff);
  let fp = fileOpen ? clamp(fpPref, fpMinEff, fpMaxEff) : 0;
  if (overlayMode) {
    sb = collapsed ? railW : sbPref;
    fp = fileOpen ? fpPref : 0;
  }
  const sbEff = sb;

  // 拖拽时使用的动态上下限（基于当前另一侧实际宽度）
  const sbMaxNow = collapsed ? 0 : (overlayMode ? LAYOUT_LIMITS.sbMax : Math.min(sbMaxEff, fileOpen ? Math.max(sbMinEff, sideBudget - fp) : sbMaxEff));
  const fpMaxNow = fileOpen ? (overlayMode ? LAYOUT_LIMITS.fpMax : Math.min(fpMaxEff, Math.max(fpMinEff, sideBudget - sbEff))) : 0;
  // 注意：拖拽上限还要给另一侧当前宽度留空间，确保拖动过程中对话始终 ≥60%
  const sbDragMax = collapsed ? 0 : (overlayMode ? LAYOUT_LIMITS.sbMax : Math.min(sbMaxEff, sideBudget - (fileOpen ? fpMinEff : 0)));
  const fpDragMax = fileOpen ? (overlayMode ? LAYOUT_LIMITS.fpMax : Math.min(fpMaxEff, sideBudget - (collapsed ? railW : sbEff))) : 0;

  // 写入 CSS：折叠时 --sb-w 保留偏好宽度，实际宽度由 .sidebar.collapsed 固定为图标栏
  root.style.setProperty("--sb-w", (collapsed ? sbPref : sb) + "px");
  root.style.setProperty("--fp-w", (fileOpen ? fp : fpPref) + "px");
  root.style.setProperty("--chat-min", chatMin + "px");
  if (!overlayMode) {
    root.style.setProperty("--sb-min", (collapsed ? railW : sbMinEff) + "px");
    root.style.setProperty("--fp-min", (fileOpen ? fpMinEff : LAYOUT_LIMITS.fpMin) + "px");
    root.style.setProperty("--sb-max", (collapsed ? railW : sbMaxEff) + "px");
    root.style.setProperty("--fp-max", (fileOpen ? fpMaxEff : fpCap) + "px");
  } else {
    root.style.setProperty("--sb-min", LAYOUT_LIMITS.sbMin + "px");
    root.style.setProperty("--fp-min", LAYOUT_LIMITS.fpMin + "px");
    root.style.removeProperty("--sb-max");
    root.style.removeProperty("--fp-max");
  }
  const state = {
    W, collapsed, fileOpen, overlayMode, resizers, chatMin, sideBudget,
    sb: sbEff, sbPref, fp: fileOpen ? fp : 0, fpPref,
    sbMin: collapsed ? railW : sbMinEff, sbMax: sbDragMax,
    fpMin: fileOpen ? fpMinEff : LAYOUT_LIMITS.fpMin, fpMax: fpDragMax,
  };
  S.layout = state;
  return state;
}

// ---------------- 拖拽 ----------------
function setupResizer(id, varName, side, onEnd) {
  const bar = $(id);
  let startX = 0, startW = 0, dragging = false;

  bar.addEventListener("mousedown", (e) => {
    const cur = applyLayoutWidths() || S.layout;
    if (!cur) return;
    dragging = true;
    startX = e.clientX;
    const target = side === "left" ? $("sidebar") : $("filePanel");
    startW = target.getBoundingClientRect().width;
    bar.classList.add("dragging");
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    e.preventDefault();
  });

  window.addEventListener("mousemove", (e) => {
    if (!dragging) return;
    const cur = S.layout || applyLayoutWidths();
    if (!cur) return;
    const delta = side === "left" ? e.clientX - startX : startX - e.clientX;
    const raw = startW + delta;
    if (side === "left") {
      const w = clamp(raw, cur.sbMin, cur.sbMax);
      applyLayoutWidths({ sb: w, fp: cur.fp });
      bar._w = Math.round(w);
    } else {
      const w = clamp(raw, cur.fpMin, cur.fpMax);
      applyLayoutWidths({ sb: cur.sb, fp: w });
      bar._w = Math.round(w);
    }
  });

  window.addEventListener("mouseup", () => {
    if (!dragging) return;
    dragging = false;
    bar.classList.remove("dragging");
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    if (onEnd && bar._w) {
      const w = bar._w;
      bar._w = null;
      onEnd(Math.round(w));
    }
  });
}

// ---------------- 顶栏更多菜单 / 弹窗焦点管理 ----------------
function closeTopMenu() {
  const m = $("topMenu");
  if (m) m.hidden = true;
  const b = $("moreBtn");
  if (b) b.setAttribute("aria-expanded", "false");
}

function openModalFocus(overlay, preferred = null) {
  if (!overlay) return;
  S.modalReturnFocus = document.activeElement;
  overlay.hidden = false;
  setTimeout(() => {
    try {
      const target = preferred || overlay.querySelector("[autofocus], .modal-foot .btn, button, input, textarea, select, a[href]");
      target?.focus?.();
    } catch {}
  }, 0);
}

function closeModalFocus(overlay) {
  if (!overlay) return;
  overlay.hidden = true;
  const back = S.modalReturnFocus;
  S.modalReturnFocus = null;
  try { if (back && back.isConnected) back.focus?.(); } catch {}
}

function syncSidebarToggleUi() {
  const collapsed = $("sidebar")?.classList.contains("collapsed");
  const b = $("toggleSidebar");
  if (!b) return;
  const label = collapsed ? "展开侧栏" : "收起侧栏";
  b.title = label;
  b.setAttribute("aria-label", label);
}

async function setSidebarCollapsed(collapsed, opts = {}) {
  if (S.settings?.ui) S.settings.ui.sidebarCollapsed = !!collapsed;
  $("sidebar").classList.toggle("collapsed", !!collapsed);
  applyLayoutWidths();
  syncSidebarToggleUi();
  if (!collapsed && opts.focusSearch) {
    setTimeout(() => { try { $("search")?.focus(); } catch {} }, 60);
  }
  try { await patchSettings({ ui: { sidebarCollapsed: !!collapsed } }); } catch {}
}

// ---------------- 绑定 ----------------
function bindSettingsEvents() {
  for (const b of $("themeSeg").querySelectorAll("button")) {
    b.onclick = async () => {
      await patchSettings({ theme: b.dataset.v });
      segSet("themeSeg", b.dataset.v);
    };
  }

  for (const b of document.querySelectorAll(".bubble-swatch")) {
    b.onclick = async () => {
      await patchSettings({ chat: { bubble: b.dataset.v } });
      for (const x of document.querySelectorAll(".bubble-swatch")) x.classList.toggle("active", x === b);
    };
  }

  $("fontSize").oninput = (e) => { $("fontSizeOut").textContent = e.target.value; };
  $("fontSize").onchange = (e) => patchSettings({ chat: { fontSize: +e.target.value } });

  for (const b of $("densitySeg").querySelectorAll("button")) {
    b.onclick = async () => {
      await patchSettings({ chat: { density: b.dataset.v } });
      segSet("densitySeg", b.dataset.v);
    };
  }

  for (const b of $("fontSeg").querySelectorAll("button")) {
    b.onclick = async () => {
      await patchSettings({ chat: { font: b.dataset.v } });
      segSet("fontSeg", b.dataset.v);
    };
  }

  $("showThinking").onchange = (e) => patchSettings({ chat: { showThinking: e.target.checked } });
  if ($("collapseThinking")) $("collapseThinking").onchange = (e) => {
    patchSettings({ chat: { collapseThinking: e.target.checked } }).then(() => applyThinkingCollapse());
  };
  $("showTools").onchange = (e) => patchSettings({ chat: { showTools: e.target.checked } });
  $("petAutoStart").onchange = (e) => patchSettings({ pet: { autoStart: e.target.checked } });

  $("petResetPos").onclick = async () => {
    try { await api("/api/pet/reset-pos", { method: "POST", body: {} }); toast("桌宠位置已重置"); }
    catch (e) { toast(e.message, true); }
  };
  $("petGazeRadius").oninput = (e) => {
    const v = Number(e.target.value) || 0;
    if ($("petGazeOut")) $("petGazeOut").textContent = v > 0 ? `${v} px` : "关闭";
  };
  const savePetCfg = async (patch) => {
    try {
      const r = await api("/api/pet/config", { method: "POST", body: patch });
      applyPetConfig(r.config);
      toast("桌宠设置已应用");
    } catch (e) { toast(e.message, true); }
  };
  $("petGazeOn").onchange = (e) => {
    const on = e.target.checked;
    const cur = Number($("petGazeRadius").value) || 0;
    const r = on ? (cur > 0 ? cur : 520) : 0;
    $("petGazeRadius").value = r;
    savePetCfg({ gazeRadius: r });
  };
  $("petGazeRadius").onchange = (e) => {
    const v = Math.max(0, Number(e.target.value) || 0);
    $("petGazeOn").checked = v > 0;
    savePetCfg({ gazeRadius: v });
  };
  for (const b of $("petSpeedSeg").querySelectorAll("button")) {
    b.onclick = () => savePetCfg({ speed: Number(b.dataset.v) });
  }
  for (const b of $("petDndSeg").querySelectorAll("button")) {
    b.onclick = () => {
      const mins = Number(b.dataset.v) || 0;
      const until = mins > 0 ? Date.now() + mins * 60000 : 0;
      savePetCfg({ dndUntil: until }).then(() => {
        for (const x of $("petDndSeg").querySelectorAll("button")) x.classList.toggle("active", x === b);
      });
    };
  }
  bindThemeEvents();

  $("petToggle2").onclick = () => petToggle(!S.petRunning);
  bindSkinSelectEvents();
  $("skinApply").onclick = applySkin;

  // 皮肤管理：打开目录 / 导入 zip / 删除 / 刷新
  $("skinOpenDir").onclick = async () => {
    try { await api("/api/pet/skins/open", { method: "POST", body: {} }); toast("已打开皮肤文件夹"); }
    catch (e) { toast(e.message, true); }
  };
  $("skinRefresh").onclick = async () => {
    try { const r = await api("/api/pet/skins"); applyPet(r); toast(`已刷新，共 ${r.list?.length || 0} 套皮肤`); }
    catch (e) { toast(e.message, true); }
  };
  $("skinImport").onclick = () => {
    const inp = document.createElement("input");
    inp.type = "file";
    inp.accept = ".zip,application/zip";
    inp.onchange = () => {
      const f = inp.files?.[0];
      if (!f) return;
      if (f.size > 20 * 1024 * 1024) return toast("zip 超过 20MB", true);
      const name = (f.name.replace(/\.zip$/i, "") || "skin").replace(/[^\w.-]/g, "");
      const reader = new FileReader();
      reader.onload = async () => {
        toast("正在导入皮肤…");
        try {
          const r = await api("/api/pet/skins/import", { method: "POST", body: { name, data: String(reader.result) } });
          S.skinSelected = r.id;
          applyPet(r);
          const disp = r.list?.find((x) => x.id === r.id)?.name || r.name || r.id;
          toast(`皮肤「${disp}」已导入`);
        } catch (e) { toast(e.message, true); }
      };
      reader.readAsDataURL(f);
    };
    inp.click();
  };
  $("skinDelete").onclick = async () => {
    const btn = $("skinDelete");
    const id = S.skinSelected;
    if (!id) return toast("没有可删的皮肤", true);
    if (btn.dataset.arm !== id) {
      btn.dataset.arm = id;
      btn.textContent = `确认删除 ${id}？`;
      setTimeout(() => { if (btn.dataset.arm === id) { delete btn.dataset.arm; btn.textContent = "删除当前皮肤"; } }, 4000);
      return;
    }
    delete btn.dataset.arm;
    btn.textContent = "删除当前皮肤";
    try {
      const r = await api(`/api/pet/skins/${encodeURIComponent(id)}`, { method: "DELETE" });
      if (S.skinSelected === id) S.skinSelected = null;
      applyPet(r);
      toast(`皮肤 ${id} 已删除`);
    } catch (e) { toast(e.message, true); }
  };

  // 模型导入
  $("modelImport").onclick = () => {
    const inp = document.createElement("input");
    inp.type = "file";
    inp.accept = ".json,application/json";
    inp.onchange = () => {
      const f = inp.files?.[0];
      if (!f) return;
      if (f.size > 4 * 1024 * 1024) return toast("JSON 超过 4MB", true);
      const reader = new FileReader();
      reader.onload = async () => {
        try {
          const data = JSON.parse(String(reader.result));
          const r = await api("/api/models/import", { method: "POST", body: { data } });
          if (r.busy) await handleBusyModelChange(r, $("modelImportHint"));
          await refreshAfterModelChange();
          const pending = !!S.pendingModelRestart;
          const hinted = `已导入 ${r.models} 个模型：${r.providers.join(", ")}（${pending ? "当前任务结束后生效" : "已生效"}）`;
          $("modelImportHint").textContent = hinted;
          toast(pending ? "模型已导入，当前任务结束后生效" : "模型已导入并生效");
          checkCurrentModelAvailability({ notify: true });
        } catch (e) { toast(e.message, true); }
      };
      reader.readAsText(f);
    };
    inp.click();
  };
  $("checkUpdate").onclick = async () => {
    toast("检查中…");
    try {
      const v = await checkPiUpdate({ auto: false });
      toast(v?.hasUpdate ? "发现新版本" : "已是最新版本");
    } catch (e) { toast(e.message, true); }
  };
  $("piUpdateClose").onclick = closePiUpdatePrompt;
  $("piUpdateLater").onclick = closePiUpdatePrompt;
  $("piUpdateNow").onclick = runPiUpdate;
  $("piUpdateOverlay").addEventListener("mousedown", (e) => {
    if (e.target === $("piUpdateOverlay")) closePiUpdatePrompt();
  });

  $("modelSelect2").onchange = (e) => switchBrand(e.target.value);
  if ($("modelRefresh")) $("modelRefresh").onclick = () => refreshModels();
  $("thinkingSelect2").onchange = (e) => changeThinking(e.target.value);
  if ($("provBrandSelect")) $("provBrandSelect").onchange = () => {
    renderProviderSlotOptions($("provBrandSelect").value);
    const msg = $("provMsg"); if (msg) msg.textContent = "";
  };
  if ($("provSelect")) $("provSelect").onchange = () => { syncProviderCustomRows(); syncProviderKeyHint(); };
  if ($("provKey")) $("provKey").addEventListener("input", () => maybePreselectSlotByKey());
  if ($("provSave")) $("provSave").onclick = () => saveProviderKey();
  if ($("provTest")) $("provTest").onclick = () => testProviderConnection();
  if ($("balFollowPi")) $("balFollowPi").onchange = async () => {
    try {
      S.balance = await api("/api/pet/balance", {
        method: "POST",
        body: { followPi: $("balFollowPi").checked },
      });
      renderBalanceForm();
      toast($("balFollowPi").checked ? "已开启" : "已关闭");
    } catch (e) { toast(e.message, true); }
  };

  // ---- 连接与诊断面板 ----
  $("diagRecheck").onclick = async () => {
    await refreshDiagnostics().catch(() => {});
    toast("已重新检查");
  };
  $("diagReconnect").onclick = () => { reconnectNow(true); toast("正在重新连接…"); };
  $("diagRestartPi").onclick = () => restartPiFromUi();
  $("diagRestartBackend").onclick = async () => {
    if (S.shell.desktop && S.shell.api) {
      try {
        toast("正在重启后端…");
        await S.shell.api.restart_backend();
        setTimeout(() => { refreshDiagnostics().catch(() => {}); reconnectNow(true); }, 1200);
      } catch (e) { toast(e.message || String(e), true); }
    } else {
      toast("重启后端需在桌面端使用；调试实例请在终端重启", true);
    }
  };
  $("diagReload").onclick = () => { refreshWindow(); };
  $("diagOpenLogs").onclick = async () => {
    try {
      if (S.shell.desktop && S.shell.api && S.shell.api.open_logs) {
        const r = await S.shell.api.open_logs();
        if (r && r.ok) return;
      }
      await api("/api/diagnostics/open-logs", { method: "POST", body: {} });
    } catch (e) { toast(e.message || String(e), true); }
  };
  $("diagCopy").onclick = async () => {
    const hd = await fetchHealthDetail();
    const sd = S.shellDiag || (await refreshShellDiag()) || {};
    const lines = [
      "pi-desktop 诊断信息",
      `时间: ${new Date().toISOString()}`,
      `页面: ${location.href}`,
      `服务连接: ${S.svcState}${S.svcReason ? " (" + S.svcReason + ")" : ""}`,
      `pi 状态: ${S.piState}${S.piReason ? " (" + S.piReason + ")" : ""}`,
      `桌面端: ${S.shell.desktop ? (sd.version || "1.3.1") : "浏览器调试"}`,
      `壳设置: ${JSON.stringify(sd.settings || {})}`,
      `壳探测: ${JSON.stringify((sd.probes || []).slice(-20))}`,
      `健康详情: ${JSON.stringify(hd || { error: S.oldBackend ? "后端版本过旧" : "不可达" }, null, 2)}`,
    ];
    const ok = await copyText(lines.join("\n"), "诊断信息已复制");
    if (!ok) toast("复制失败", true);
  };
  $("diagStallEnabled").onchange = async (e) => {
    try {
      await patchSettings({ stall: { enabled: !!e.target.checked } });
      toast(e.target.checked ? "已开启卡死自动重载" : "已关闭卡死自动重载");
      refreshDiagnostics().catch(() => {});
    } catch (err) { toast(err.message, true); }
  };
  $("diagStallPeriod").onchange = async (e) => {
    try {
      await patchSettings({ stall: { periodMs: Math.max(1000, Number(e.target.value) || 15000) } });
      toast(`卡死检测周期已设为 ${Math.round(Number(e.target.value) / 1000)} 秒`);
      refreshDiagnostics().catch(() => {});
    } catch (err) { toast(err.message, true); }
  };
  // 桌面端：关闭行为 / 开机自启 / 全局快捷键
  for (const b of $("closeBehaviorSeg").querySelectorAll("button")) {
    b.onclick = async () => {
      segSet("closeBehaviorSeg", b.dataset.v);
      const ok = await setShellSettings({ closeBehavior: b.dataset.v }, b.dataset.v === "tray" ? "关闭窗口时将最小化到托盘" : "关闭窗口时将退出应用");
      if (!ok) toast("仅桌面端可设置", true);
    };
  }
  $("shellAutostart").onchange = async (e) => {
    const ok = await setShellSettings({ autostart: !!e.target.checked }, e.target.checked ? "已开启开机自启" : "已关闭开机自启");
    if (!ok) { e.target.checked = !e.target.checked; toast("仅桌面端可设置", true); }
  };
  $("shellHotkey").onchange = async (e) => {
    const ok = await setShellSettings({ hotkey: !!e.target.checked }, e.target.checked ? "已尝试注册 Ctrl+Alt+P" : "已关闭全局快捷键");
    if (!ok) { e.target.checked = !e.target.checked; toast("仅桌面端可设置", true); }
  };

  for (const b of document.querySelectorAll(".snav[data-tab]")) {
    b.onclick = () => {
      for (const x of document.querySelectorAll(".snav[data-tab]")) x.classList.toggle("active", x === b);
      for (const s of document.querySelectorAll(".stab")) s.hidden = s.dataset.tab !== b.dataset.tab;
      if (b.dataset.tab === "pet") loadPetSettings().catch(() => {});
      if (b.dataset.tab === "diag") refreshDiagnostics().catch(() => {});
    };
  }
  $("settingsClose").onclick = closeSettings;
  $("settingsOverlay").addEventListener("mousedown", (e) => {
    if (e.target === $("settingsOverlay")) closeSettings();
  });
}

// 聊天里的 http(s) 链接：交给 Windows 默认浏览器打开，别让 WebView 自己跳走
// F-01 第二道兜底：不在协议白名单内的链接一律拦截，不导航
document.addEventListener("click", (e) => {
  const a = e.target?.closest?.("a[href]");
  if (!a) return;
  const href = a.getAttribute("href") || "";
  if (!safeUrl(href, "link")) { e.preventDefault(); e.stopPropagation(); return; }
  if (!/^https?:\/\//i.test(href)) return;
  e.preventDefault();
  api("/api/open-url", { method: "POST", body: { url: a.href } })
    .catch((err) => toast(err.message, true));
});

function bind() {
  $("send").onclick = () => (S.streaming ? abort() : send());
  $("continueTaskBtn").onclick = () => continueInterruptedTask();
  $("newChat").onclick = newChat;
  $("manageBtn").onclick = toggleManage;
  $("search").oninput = () => renderSessions(S.sessions, $("search").value);
  $("archivedToggle").onclick = () => {
    S.showArchived = !S.showArchived;
    renderSessions(S.sessions, $("search").value);
  };
  $("archivedBack").onclick = () => {
    S.showArchived = false;
    renderSessions(S.sessions, $("search").value);
  };
  $("imageViewerClose").onclick = () => closeImageLightbox();
  $("imageViewerActual").onclick = () => {
    if (!S.imageViewer) return;
    layoutImageLightbox(!S.imageViewer.actual);
  };
  $("imageViewerExplorer").onclick = () => { if (S.imageViewer?.path) openInExplorer(S.imageViewer.path); };
  $("imageViewerOpen").onclick = () => { if (S.imageViewer?.path) openExternalFile(S.imageViewer.path); };
  $("imageViewerImg").addEventListener("dblclick", () => {
    if (!S.imageViewer) return;
    layoutImageLightbox(!S.imageViewer.actual);
  });
  $("imageViewerOverlay").addEventListener("mousedown", (e) => {
    if (e.target === $("imageViewerOverlay")) closeImageLightbox();
  });
  window.addEventListener("resize", () => {
    if (S.imageViewer && $("imageViewerOverlay") && !$("imageViewerOverlay").hidden) {
      layoutImageLightbox(!!S.imageViewer.actual);
    }
  });
  document.addEventListener("click", (e) => {
    const img = e.target.closest?.("#messages .body img");
    if (!img) return;
    e.preventDefault(); e.stopPropagation();
    openImageLightbox({ src: img.currentSrc || img.src, name: img.alt || "图片" });
  });
  $("appDialogOk").onclick = () => closeAppDialog(true);
  $("appDialogCancel").onclick = () => closeAppDialog(false);
  $("appDialogClose").onclick = () => closeAppDialog(false);
  $("appDialogOverlay").addEventListener("mousedown", (e) => {
    if (e.target === $("appDialogOverlay")) closeAppDialog(false);
  });
  $("onlyCurrentToggle").onclick = () => {
    S.onlyCurrent = !S.onlyCurrent;
    lsSet("pi.sess.onlyCurrent", S.onlyCurrent);
    renderSessions(S.sessions, $("search").value);
  };
  $("conn").onclick = (e) => {
    e.stopPropagation();
    const pop = $("connPop");
    if (!pop) return;
    if (pop.hidden) {
      pop.hidden = false;
      renderConnPop();
      refreshConnDetails().catch(() => {});
    } else pop.hidden = true;
  };
  $("connPop").addEventListener("click", (e) => e.stopPropagation());
  document.addEventListener("click", (e) => {
    if (!e.target.closest?.(".conn-wrap")) { const pop = $("connPop"); if (pop) pop.hidden = true; }
  });
  // 页面重新可见 / 网络恢复 / 窗口聚焦时立刻探测并重连
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && (!S.ws || S.ws.readyState > 1)) reconnectNow(true);
  });
  window.addEventListener("online", () => { if (!S.ws || S.ws.readyState > 1) reconnectNow(true); });
  window.addEventListener("focus", () => {
    clearAttention();
    if (!S.ws || S.ws.readyState > 1) reconnectNow(true);
    else if (Date.now() - S.lastMsgAt > 20000) {
      try { S.ws.send(JSON.stringify({ type: "ping" })); } catch {}
    }
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") clearAttention();
  });
  $("openSettings").onclick = openSettings;
  $("workspaceOpenBtn").onclick = () => { openWorkspacePanel(); };
  $("wsBackBtn").onclick = () => navigateWsHistory(-1);
  $("wsForwardBtn").onclick = () => navigateWsHistory(1);
  $("wsBtn").onclick = (e) => {
    e.stopPropagation();
    const m = $("wsMenu");
    if (m.hidden) openWsMenu().catch(() => {});
    else closeWsMenu();
  };
  $("wsMenu").addEventListener("click", (e) => e.stopPropagation());
  $("fpMenu").addEventListener("click", (e) => e.stopPropagation());
  document.addEventListener("click", () => { closeWsMenu(); closeSessMenu(); closeTopMenu(); closeFpMenu(); });
  $("toggleSidebar").onclick = async () => {
    const collapsed = $("sidebar").classList.contains("collapsed");
    await setSidebarCollapsed(!collapsed);
  };
  // 收起后的图标导航栏
  $("railExpand").onclick = () => setSidebarCollapsed(false);
  $("railNewChat").onclick = () => newChat();
  $("railSearch").onclick = () => setSidebarCollapsed(false, { focusSearch: true });
  $("railWorkspace").onclick = () => openWorkspacePanel();
  $("railApproval").onclick = () => { openApprovalCenter(null).catch(() => {}); };
  $("railPet").onclick = () => { openSettings(); document.querySelector('.snav[data-tab="pet"]')?.click(); };
  $("railSettings").onclick = () => openSettings();
  $("railTheme").onclick = () => $("themeToggle")?.click();

  const input = $("input");
  input.addEventListener("input", () => { autoGrow(); updateSendBtn(); updateMentionPopup(); });
  input.addEventListener("keydown", (e) => {
    if (handleMentionKey(e)) return;
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      send();
    }
  });
  input.addEventListener("blur", () => { setTimeout(() => { if (document.activeElement !== input) hideMention(); }, 150); });
  document.addEventListener("pointerdown", (e) => {
    if (e.target.closest?.("#mentionPop") || e.target.closest?.("#input")) return;
    hideMention();
  }, true);

  // 文件选择（桌面端优先走原生 pick_files，拿不到路径时回退 <input type=file>）
  $("attachBtn").onclick = async () => {
    if (S.shell.desktop && S.shell.caps.includes("pick_files")) {
      try {
        const paths = await S.shell.api.pick_files(true);
        if (Array.isArray(paths) && paths.length) {
          await addPathsAsAttachments(paths);
          return;
        }
        if (Array.isArray(paths)) return; // 用户取消
      } catch (e) {
        toast(e.message || String(e), true);
      }
    }
    $("filePicker").click();
  };
  $("filePicker").onchange = (e) => { addFiles(e.target.files); e.target.value = ""; };

  // 回到最新消息：滚远了才出来，点一下滑回底部
  S.msgsEl.addEventListener("scroll", updateToBottom, { passive: true });
  $("toBottom").onclick = () => S.msgsEl.scrollTo({ top: S.msgsEl.scrollHeight, behavior: "smooth" });

  // 拖拽文件
  const box = document.querySelector(".composer-box");
  ["dragenter", "dragover"].forEach((ev) =>
    box.addEventListener(ev, (e) => { e.preventDefault(); box.classList.add("dragover"); })
  );
  ["dragleave", "drop"].forEach((ev) =>
    box.addEventListener(ev, (e) => { e.preventDefault(); box.classList.remove("dragover"); })
  );
  box.addEventListener("drop", (e) => {
    // 桌面端由壳层拿真实路径后走 __handleShellDrop；壳层拖放未就绪时回退 File 读取
    if (S.shell.desktop && S.shell.caps.includes("drop_paths") && S.shell.dropReady) return;
    if (e.dataTransfer?.files?.length) addFiles(e.dataTransfer.files);
  });

  // 右侧工作区面板拖入文件
  const wsBody = $("fpWorkspaceBody");
  if (wsBody) {
    ["dragenter", "dragover"].forEach((ev) =>
      wsBody.addEventListener(ev, (e) => { e.preventDefault(); wsBody.classList.add("dragover"); })
    );
    ["dragleave", "drop"].forEach((ev) =>
      wsBody.addEventListener(ev, (e) => { e.preventDefault(); wsBody.classList.remove("dragover"); })
    );
    wsBody.addEventListener("drop", (e) => {
      if (e.dataTransfer?.files?.length) e.preventDefault();
      if (S.shell.desktop && S.shell.caps.includes("drop_paths") && S.shell.dropReady) return;
      toast("拖入外部文件复制到工作区仅桌面端支持；浏览器请用文件面板", true);
    });
  }

  // 模型 / 思考：合并后的单个选择器
  $("modelPickerBtn").onclick = (e) => { e.stopPropagation(); closeInputMenu(); toggleModelPicker(); };
  $("modelPickerPop").addEventListener("click", (e) => e.stopPropagation());
  renderModelPicker();
  renderThinkingSelect();

  // 思考强度滑块：刻度跟随当前模型支持的档位；拖动即时预览颜色，松手提交
  $("mpThinkRange").addEventListener("input", (e) => {
    const levels = activeThinkLevels();
    const idx = Math.max(0, Math.min(levels.length - 1, Number(e.target.value) || 0));
    updateThinkSliderView(levels[idx]);
  });
  $("mpThinkRange").addEventListener("change", (e) => {
    const levels = activeThinkLevels();
    const idx = Math.max(0, Math.min(levels.length - 1, Number(e.target.value) || 0));
    changeThinking(levels[idx], { keepOpen: true });
  });

  // 输入框：右键菜单（复制 / 粘贴 / 剪切 / 全选）
  $("inputMenu").addEventListener("click", (e) => {
    const btn = e.target.closest?.("button[data-act]");
    if (!btn || btn.disabled) return;
    runInputMenuAction(btn.dataset.act);
  });
  input.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    const start = input.selectionStart ?? 0, end = input.selectionEnd ?? start;
    if (document.activeElement !== input) input.focus();
    try { input.setSelectionRange(start, end); } catch {}
    closeModelPicker();
    openInputMenu(e.clientX, e.clientY);
  });
  document.addEventListener("click", (e) => {
    if (!e.target.closest?.("#modelPicker")) closeModelPicker();
    if (!e.target.closest?.("#inputMenu")) closeInputMenu();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if ($("modelPickerPop") && !$("modelPickerPop").hidden) {
      closeModelPicker();
      $("modelPickerBtn")?.focus();
    }
    closeInputMenu();
  });
  window.addEventListener("resize", () => { closeInputMenu(); });
  S.msgsEl.addEventListener("scroll", () => { closeInputMenu(); }, { passive: true });

  $("themeToggle").onclick = async () => {
    const next = currentTheme() === "dark" ? "light" : "dark";
    await patchSettings({ theme: next });
    if (S.settings) loadSettingsIntoUi();
    syncThemeToggle();
  };

  $("petToggle").onclick = (e) => { e.stopPropagation(); petToggle(!S.petRunning); };
  $("petPanelBtn").onclick = () => { openSettings(); document.querySelector('.snav[data-tab="pet"]')?.click(); };

  $("fpClose").onclick = closeFilePanel;
  $("fpNoticeClose").onclick = () => hideFpNotice();
  $("fpNoticeView").onclick = () => { hideFpNotice(); openChangesPanel(null); };
  bindChangesPanelEvents();

  // 工作区面板：搜索 / 文件树
  $("wsSearchBtn").onclick = () => runWorkspaceSearch();
  $("wsSearch").addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); runWorkspaceSearch(); }
    else if (e.key === "Escape") { e.preventDefault(); clearWorkspaceSearch(); }
  });
  let wsSearchTimer = 0;
  $("wsSearch").addEventListener("input", () => {
    clearTimeout(wsSearchTimer);
    const q = $("wsSearch").value.trim();
    if (!q) { clearWorkspaceSearch(); return; }
    if (q.length < 2) return;
    wsSearchTimer = setTimeout(() => runWorkspaceSearch(), 600);
  });
  $("wsRegex").onchange = () => { if ($("wsSearch").value.trim()) runWorkspaceSearch(); };
  $("wsCase").onchange = () => { if ($("wsSearch").value.trim()) runWorkspaceSearch(); };
  $("wsTreeRefresh").onclick = () => {
    S.wsTree = new Map();
    S.wsTreeOpen = new Set();
    S.wsInline = null;
    loadTree("", true).catch(() => {});
    if (($("wsSearch")?.value || "").trim()) runWorkspaceSearch().catch(() => {});
    toast("已刷新文件树");
  };
  $("wsNewFile").onclick = () => startInline("new-file", "");
  $("wsNewDir").onclick = () => startInline("new-dir", "");
  $("wsCollapseAll").onclick = () => { S.wsTreeOpen.clear(); renderWsTree(); };
  $("wsShowHidden").checked = !!S.wsHidden;
  $("wsShowHidden").onchange = (e) => {
    S.wsHidden = !!e.target.checked;
    try { localStorage.setItem("pi.fp.hidden", S.wsHidden ? "1" : "0"); } catch {}
    S.wsTree = new Map();
    S.wsTreeOpen = new Set();
    S.wsInline = null;
    loadTree("", true).catch(() => {});
    if (($("wsSearch")?.value || "").trim()) runWorkspaceSearch().catch(() => {});
  };
  $("wsQuickOpen").onclick = () => openQuickOpen();
  $("wsTree").addEventListener("contextmenu", (e) => {
    if (e.target.closest?.(".ws-node")) return;
    e.preventDefault();
    openFpMenu(e.clientX, e.clientY, { kind: "blank" });
  });
  $("wsTree").addEventListener("scroll", () => closeFpMenu(), { passive: true });

  // 目录选择器
  $("dirPickerClose").onclick = () => closeModalFocus($("dirPickerOverlay"));
  $("dirPickerCancel").onclick = () => closeModalFocus($("dirPickerOverlay"));
  $("dirPickerBack").onclick = () => dirPickerNavigate(-1);
  $("dirPickerForward").onclick = () => dirPickerNavigate(1);
  $("dirPickerUp").onclick = () => { if (S.dirPicker.parent) browseDir(S.dirPicker.parent); };
  $("dirPickerPick").onclick = () => pickDirAndSwitch();
  $("dirPickerInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      const v = e.target.value.trim();
      if (v) pickDirAndSwitch(v);
    }
  });

  // 保存冲突弹窗
  $("conflictCancel").onclick = () => closeConflict();
  $("conflictReload").onclick = () => applyConflictReload();
  $("conflictOverwrite").onclick = async () => { closeConflict(); await saveCurrentFile({ force: true }); };
  $("conflictOverlay").addEventListener("mousedown", (e) => { if (e.target === $("conflictOverlay")) closeConflict(); });

  // 快速打开
  $("quickOpen").addEventListener("mousedown", (e) => { if (e.target === $("quickOpen")) closeQuickOpen(); });
  $("quickOpen").querySelector(".qo-box")?.addEventListener("mousedown", (e) => e.stopPropagation());
  $("qoInput").addEventListener("input", (e) => {
    clearTimeout(S.qo.timer);
    const q = e.target.value;
    S.qo.timer = setTimeout(() => fetchQuickOpen(q), 120);
  });
  $("qoInput").addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "ArrowDown") { e.preventDefault(); if (S.qo.items.length) { S.qo.idx = (S.qo.idx + 1) % S.qo.items.length; updateQoActive(); } }
    else if (e.key === "ArrowUp") { e.preventDefault(); if (S.qo.items.length) { S.qo.idx = (S.qo.idx - 1 + S.qo.items.length) % S.qo.items.length; updateQoActive(); } }
    else if (e.key === "Enter") { e.preventDefault(); chooseQuickOpen(S.qo.idx); }
    else if (e.key === "Escape") { e.preventDefault(); closeQuickOpen(); }
  });

  // 文件面板滚动位置记忆
  $("fpBody").addEventListener("scroll", () => {
    if (!S.fpFile.editing) S.fpFile.scrollTop = $("fpBody").scrollTop;
  }, { passive: true });

  // 文件面板：Markdown 预览 / 源码头部按钮由 renderFileToolbar 绑定

  // 上下文预算 / 手动压缩
  $("ctxRing").onclick = (e) => { e.stopPropagation(); toggleCtxPop(); };
  $("ctxRing").addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); e.stopPropagation(); toggleCtxPop(); }
  });
  $("ctxPop").addEventListener("click", (e) => e.stopPropagation());
  $("ctxPopClose").onclick = () => toggleCtxPop(false);
  $("ctxCompactBtn").onclick = () => {
    if (S.compactBusy) return;
    if (!S.compactArmed) {
      S.compactArmed = true;
      clearTimeout(S.compactArmedTimer);
      S.compactArmedTimer = setTimeout(() => { S.compactArmed = false; syncCompactBtn(); }, 4000);
      syncCompactBtn();
      return;
    }
    doCompact();
  };
  document.addEventListener("click", (e) => {
    if (!S.ctxOpen) return;
    if (e.target.closest?.("#ctxPop") || e.target.closest?.("#ctxRing")) return;
    toggleCtxPop(false);
  });

  // 本次执行时间线
  $("runToggleBtn").onclick = () => toggleRunTimeline().catch(() => {});
  $("runTimeline").addEventListener("click", (e) => {
    const chg = e.target.closest?.("[data-rt-changes]");
    if (chg) { openChangesPanel(null); return; }
    const pathBtn = e.target.closest?.("[data-rt-chg-path]");
    if (pathBtn) { openChangesPanel(pathBtn.dataset.rtChgPath); }
  });

  // 顶栏：审批中心 / 本轮改动 / 审批固定条
  $("approvalBtn").onclick = () => openApprovalCenter(null);
  $("approvalBarBtn").onclick = () => {
    const first = (S.wb?.approvals?.pending || [])[0];
    if (first) focusApproval(first.id);
    else openApprovalCenter(null);
  };
  $("approvalClose").onclick = closeApprovalCenter;
  $("approvalClose2").onclick = closeApprovalCenter;
  $("approvalRefresh").onclick = () => loadApprovals().catch(() => {});
  $("approvalBody").addEventListener("click", handleApprovalCenterClick);
  $("approvalOverlay").addEventListener("mousedown", (e) => {
    if (e.target === $("approvalOverlay")) closeApprovalCenter();
  });
  // 通知授权：浏览器要求用户手势，首次点击/按键时申请一次
  const askNotify = () => {
    if (S.notifPermission === "default") ensureNotificationPermission();
    else if (typeof Notification !== "undefined") S.notifPermission = Notification.permission;
  };
  document.addEventListener("pointerdown", askNotify, { once: true });
  document.addEventListener("keydown", askNotify, { once: true });
  setTimeout(askNotify, 800);

  setupResizer("sbResize", "--sb-w", "left", (w) => {
    const st = applyLayoutWidths({ sb: w });
    patchSettings({ ui: { sidebarWidth: st ? Math.round(st.sb || w) : w } });
  });
  setupResizer("fpResize", "--fp-w", "right", (w) => {
    const st = applyLayoutWidths({ fp: w });
    patchSettings({ ui: { filePanelWidth: st ? Math.round(st.fp || w) : w } });
  });

  bindSettingsEvents();
  updateComposerAdaptive();
  try {
    if (window.ResizeObserver) {
      const box = document.querySelector(".composer-box");
      if (box) new ResizeObserver(() => updateComposerAdaptive()).observe(box);
    }
    window.addEventListener("resize", () => { applyLayoutWidths(); updateComposerAdaptive(); });
  } catch {}

  document.addEventListener("click", (e) => {
    const btn = e.target.closest?.(".msg-copy");
    if (!btn) return;
    e.preventDefault(); e.stopPropagation();
    const msg = btn.closest(".msg");
    if (!msg) return;
    const clone = msg.cloneNode(true);
    clone.querySelectorAll(".msg-copy,.avatar").forEach((n) => n.remove());
    copyText((clone.textContent || "").replace(/[ \t]+\n/g, "\n").trim(), "消息已复制");
  });

  // ---- v1.4 刷新快捷键 / 会话内查找 / 剪贴板截图 ----
  document.addEventListener("keydown", (e) => {
    const key = String(e.key || "").toLowerCase();
    if (e.key === "F5" || ((e.ctrlKey || e.metaKey) && !e.altKey && key === "r")) {
      e.preventDefault();
      if (!e.repeat) refreshWindow();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && !e.altKey && key === "f") {
      e.preventDefault();
      openFind();
    }
  });
  $("findInput").addEventListener("input", (e) => {
    S.find.idx = -1;
    runFind(e.target.value);
  });
  $("findInput").addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter") { e.preventDefault(); gotoFindHit(S.find.idx + (e.shiftKey ? -1 : 1)); }
    else if (e.key === "Escape") { e.preventDefault(); closeFind(); }
  });
  $("findPrev").onclick = () => gotoFindHit(S.find.idx - 1);
  $("findNext").onclick = () => gotoFindHit(S.find.idx + 1);
  $("findClose").onclick = () => closeFind();
  $("input").addEventListener("paste", (e) => {
    const items = [...(e.clipboardData?.items || [])];
    const imgs = items.filter((it) => it.kind === "file" && /^image\//i.test(it.type || ""));
    if (!imgs.length) return;
    const files = imgs.map((it) => it.getAsFile()).filter(Boolean);
    if (!files.length) return;
    e.preventDefault();
    addFiles(files).then((n) => { if (n > 0) toast(`已粘贴 ${n} 张图片`); });
  });

  // 拖拽时记录落点，供壳层拿到真实路径后决定是附件还是工作区操作
  document.addEventListener("dragover", (e) => {
    window.__lastDropPoint = {
      x: e.clientX, y: e.clientY,
      overComposer: !!e.target.closest?.(".composer-box"),
      overWorkspace: !!e.target.closest?.("#fpWorkspaceBody"),
      at: Date.now(),
    };
  }, true);
  document.addEventListener("dragover", (e) => { if (e.dataTransfer?.types?.includes("Files")) e.preventDefault(); }, false);
  document.addEventListener("drop", (e) => {
    if (e.dataTransfer?.types?.includes("Files")) e.preventDefault();
    window.__lastDropPoint = {
      x: e.clientX, y: e.clientY,
      overComposer: !!e.target.closest?.(".composer-box"),
      overWorkspace: !!e.target.closest?.("#fpWorkspaceBody"),
      at: Date.now(),
    };
  }, true);

  // Ctrl +/-/0 调字号
  document.addEventListener("keydown", async (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    const cur = S.settings?.chat?.fontSize || 16;
    let next = null;
    if (e.key === "=" || e.key === "+") next = clamp(cur + 1, 12, 22);
    else if (e.key === "-" || e.key === "_") next = clamp(cur - 1, 12, 22);
    else if (e.key === "0") next = 16;
    if (next === null) return;
    e.preventDefault();
    await patchSettings({ chat: { fontSize: next } });
    $("fontSize").value = next;
    $("fontSizeOut").textContent = next;
    toast(`字号 ${next}px`);
  });

  // Ctrl+S 保存当前编辑文件 / Ctrl+P 快速打开
  document.addEventListener("keydown", (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    const key = String(e.key || "").toLowerCase();
    if (key === "s" && S.fpTab === "file" && S.fpFile.editing) {
      e.preventDefault();
      if (!e.repeat) saveCurrentFile();
      return;
    }
    if (key === "p" && !e.shiftKey) {
      const modalOpen = !$("settingsOverlay").hidden || !$("approvalOverlay").hidden || !$("conflictOverlay").hidden || !$("dirPickerOverlay").hidden;
      if (modalOpen) return;
      e.preventDefault();
      walkQuickOpenToggle();
    }
  });
  function walkQuickOpenToggle() {
    const q = $("quickOpen");
    if (q && !q.hidden) closeQuickOpen();
    else openQuickOpen();
  }
  window.addEventListener("beforeunload", (e) => {
    saveRefreshState();
    if (S.fpTab === "file" && S.fpFile.editing && S.fpFile.dirty) {
      e.preventDefault();
      e.returnValue = "";
    }
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (!$("appDialogOverlay").hidden) { closeAppDialog(false); return; }
      if (!$("imageViewerOverlay").hidden) { closeImageLightbox(); return; }
      if (S.find.open && document.activeElement?.id !== "findInput") { closeFind(); return; }
      if (!$("piUpdateOverlay").hidden) closePiUpdatePrompt();
      else if (!$("conflictOverlay").hidden) closeConflict();
      else if (!$("dirPickerOverlay").hidden) closeModalFocus($("dirPickerOverlay"));
      else if ($("quickOpen") && !$("quickOpen").hidden) closeQuickOpen();
      else if (!$("fpMenu").hidden) closeFpMenu();
      else if (!$("approvalOverlay").hidden) closeApprovalCenter();
      else if (!$("settingsOverlay").hidden) closeSettings();
      else if (S.ctxOpen) toggleCtxPop(false);
      else if (!$("wsMenu").hidden) closeWsMenu();
      else if ($("topMenu") && !$("topMenu").hidden) closeTopMenu();
      else if (!$("sessMenu").hidden) closeSessMenu();
      else if (!$("filePanel").classList.contains("hidden") && !S.fpFile.editing) closeFilePanel();
    }
  });

  // 首次进入 / 壳就绪后补报一次页面计算色，确保壳标题栏与当前主题一致
  setTimeout(() => pushShellTitlebar(), 600);
  // 启动后静默检查 pi 是否有新版本；有则弹窗询问是否更新
  setTimeout(() => { checkPiUpdate({ auto: true }).catch(() => {}); }, 1800);

  // 供 Windows 壳的托盘/原生通知/桌宠菜单点击时调用
  window.__newChat = () => newChat();
  window.__refreshWindow = () => refreshWindow();
  window.__shellDropReady = () => { S.shell.dropReady = true; };
  window.__handleShellDrop = (paths) => { S.shell.dropReady = true; handleShellDrop(paths); };
  window.__openApprovalCenter = (id = null) => openApprovalCenter(id).catch(() => {});
  window.__focusFromNotification = (sessionFile = null) => focusSessionForNotification(sessionFile);
  window.__refreshWorkbench = () => refreshSnapshot().catch(() => {});
  window.__openPetSettings = () => {
    openSettings();
    document.querySelector('.snav[data-tab="pet"]')?.click();
  };
  window.__focusWorkbench = () => { try { window.focus(); } catch {} };
  window.__focusError = async (sessionFile = null) => {
    await focusSessionForNotification(sessionFile);
    setTimeout(() => {
      const nodes = [...document.querySelectorAll(".msg.assistant, .ui-card, .msg.user")];
      const hit = [...nodes].reverse().find((n) => /出错|失败|error|Error|异常/.test(n.textContent || ""));
      if (!hit) return;
      try { hit.scrollIntoView({ block: "center", behavior: "smooth" }); } catch {}
      hit.classList.add("focus-flash");
      setTimeout(() => hit.classList.remove("focus-flash"), 1400);
    }, 260);
  };

  matchMedia("(prefers-color-scheme: light)").addEventListener("change", () => {
    if (S.settings?.theme === "system") applySettings(S.settings);
  });
}

// ---------------- 桌面端桥接（window.pywebview.api） ----------------
function waitForPywebview(timeout = 450) {
  return new Promise((resolve) => {
    const hasApi = () => (window.pywebview && window.pywebview.api ? window.pywebview.api : null);
    if (hasApi()) return resolve(hasApi());
    let done = false;
    let iv = 0;
    let to = 0;
    const finish = () => {
      if (done) return;
      done = true;
      clearInterval(iv);
      clearTimeout(to);
      try { window.removeEventListener("pywebviewready", onReady); } catch {}
      resolve(hasApi());
    };
    const onReady = () => finish();
    window.addEventListener("pywebviewready", onReady, { once: true });
    iv = setInterval(() => { if (hasApi()) finish(); }, 50);
    to = setTimeout(finish, timeout);
  });
}

async function detectShell(timeout = 450) {
  try {
    const apiObj = await waitForPywebview(timeout);
    if (!apiObj) return false;
    S.shell.desktop = true;
    S.shell.api = apiObj;
    document.body.classList.add("desktop");
    try {
      const info = await apiObj.shell_info();
      S.shell.info = info || null;
      S.shell.caps = Array.isArray(info?.capabilities) ? info.capabilities : ["pick_folder", "pick_files", "notify"];
      if (info?.probes) S.shellDiag = { ...(S.shellDiag || {}), probes: info.probes };
    } catch {
      S.shell.caps = ["pick_folder", "pick_files", "notify"];
    }
    return true;
  } catch { return false; }
}

// ---------------- 启动 ----------------
(async function boot() {
  loadRefreshState();
  loadMsgScroll();
  bind();

  // 并行拉取首屏数据 + 探测桌面端桥接（pywebview api 带短超时）
  // 历史消息不参与首屏并行：大会话 /api/messages 可能要几秒，
  // 先让设置/会话列表/连接先出来，正文走带占位的 loadHistory。
  const [shellRes, stRes, snapRes, sessRes, thRes, provRes] = await Promise.allSettled([
    detectShell(450),
    api("/api/settings"),
    api("/api/snapshot"),
    api("/api/sessions"),
    api("/api/themes"),
    api("/api/models/catalog"),
  ]);
  if (S.gateShown) return;

  // 主题列表要在 applySettings 之前就位（要算 toned 色板和头像）
  if (thRes.status === "fulfilled") S.themes = thRes.value;

  if (stRes.status === "fulfilled") {
    S.settings = stRes.value.settings;
    S.cfgPaths = stRes.value.paths || {};
    applySettings(stRes.value.settings);
    renderThemeSelect();
  } else {
    toast("读取设置失败：" + stRes.reason, true);
  }

  if (provRes.status === "fulfilled") applyCatalog(provRes.value);
  if (snapRes.status === "fulfilled") applySnapshot(snapRes.value);
  else toast("连接本地服务失败：" + snapRes.reason, true);
  renderProviderOptions();
  renderProviderList();
  renderSettingsModelSelect();
  renderModelPicker();
  renderDiscoveredModels();

  if (sessRes.status === "fulfilled") {
    S.sessions = sessRes.value.groups || [];
    if (sessRes.value.currentWorkspace) S.currentWorkspace = sessRes.value.currentWorkspace;
    if (sessRes.value.states) applySessionStates(sessRes.value.states);
    renderSessions(S.sessions, "");
  }

  loadProviders().catch(() => {});
  api("/api/health").then((h) => applyAppVersion(h?.version)).catch(() => {});
  loadWorkspace().catch(() => {});
  connectWs();
  loadHistory().catch(() => {});
  refreshCtx();
  // F-11: 隐藏时停轮询，可见时降频（桌宠状态 / 上下文）
  setInterval(() => { if (document.visibilityState === "visible") petRefresh(); }, 12000);
  setInterval(() => { if (document.visibilityState === "visible") refreshCtx(); }, 5000);

  // 打开应用自动显示桌宠（后端无控制台窗口）
  // 打开应用时确保桌宠在跑（PowerShell 进程，无控制台窗口）
  if (S.settings?.pet?.autoStart !== false) {
    api("/api/pet")
      .then((p) => { if (!p.running) return api("/api/pet/start", { method: "POST", body: {} }); })
      .then(() => setTimeout(petRefresh, 1500))
      .catch(() => {});
  } else {
    petRefresh();
  }

  // 桌宠菜单在浏览器兜底打开时的定位参数
  try {
    const qs = new URLSearchParams(location.search);
    if (qs.get("pet") === "settings") setTimeout(() => window.__openPetSettings?.(), 300);
    if (qs.get("approval")) {
      const want = qs.get("approval");
      setTimeout(() => {
        const id = want === "all" ? (S.wb?.approvals?.pending?.[0]?.id ?? null) : want;
        window.__openApprovalCenter?.(id);
      }, 500);
    }
    if (qs.get("focus") === "error") setTimeout(() => window.__focusError?.(), 500);
  } catch {}
})();
