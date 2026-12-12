/* pi-desktop 前端 v0.3 —— 无构建、无框架 */
import { md, esc } from "./markdown.js";

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

// ---------------- 全局状态 ----------------
const S = {
  ws: null,
  alive: false,
  streaming: false,
  currentTurn: null,
  models: [],
  msgsEl: $("messages"),
  sessions: [],
  activePath: null,
  petRunning: false,
  retry: 0,
  settings: null,
  attachments: [],
  cfgPaths: {},
  bgUrl: "",
  fpPath: null,
  managing: false,
  needTitle: false,
  ctxBusy: false,
};

// ---------------- 基础请求 ----------------
async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function toast(text, isErr = false) {
  const t = $("toast");
  t.textContent = text;
  t.className = "toast show" + (isErr ? " err" : "");
  clearTimeout(t._h);
  t._h = setTimeout(() => (t.className = "toast"), 3000);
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
  const t = S.settings?.theme || "dark";
  if (t === "system") return matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  return t;
}

function applySettings(st) {
  S.settings = st;
  // URL 参数优先级最高（截图/调试用）
  const qsTheme = new URLSearchParams(location.search).get("theme");
  document.documentElement.dataset.theme = (qsTheme === "light" || qsTheme === "dark") ? qsTheme : currentTheme();
  document.documentElement.style.setProperty("--font-size", (st.chat.fontSize || 14) + "px");
  document.getElementById("app").classList.remove("density-compact", "density-normal", "density-relaxed");
  document.getElementById("app").classList.add("density-" + (st.chat.density || "normal"));

  const bg = $("messagesBg");
  if (st.chat.bgImage) {
    bg.style.backgroundImage = `url("${st.chat.bgImage}")`;
    bg.style.opacity = String(st.chat.bgOpacity ?? 0.12);
  } else {
    bg.style.backgroundImage = "none";
    bg.style.opacity = "0";
  }

  document.documentElement.dataset.bubble = st.chat.bubble || "gray";
  document.documentElement.style.setProperty("--sb-w", (st.ui.sidebarWidth || 268) + "px");
  document.documentElement.style.setProperty("--fp-w", (st.ui.filePanelWidth || 420) + "px");
  $("sidebar").classList.toggle("collapsed", !!st.ui.sidebarCollapsed);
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
  const src = role === "user" ? S.settings?.chat.avatarUser : S.settings?.chat.avatarAssistant;
  if (src) return `<div class="avatar"><img src="${esc(src)}" alt=""></div>`;
  return `<div class="avatar ${role === "assistant" ? "pi" : ""}">${role === "user" ? "我" : "π"}</div>`;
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

function toolCardHtml(id, name, args, result, status) {
  const summary = toolSummary(args);
  const out = result ? extractText(result) : "";
  const fp = fileLinkOf(args);
  return `<div class="tool-card" data-tool="${esc(id || "")}">
    <div class="tool-head">
      <span class="tool-status ${status === "ok" ? "ok" : status === "err" ? "err" : ""}"></span>
      <span class="tool-name">${esc(name || "tool")}</span>
      ${fp ? `<span class="tool-file" data-file="${esc(fp)}" title="在右侧打开">${esc(String(fp).split("/").pop())}</span>` : ""}
      <span class="tool-summary">${esc(String(summary).slice(0, 150))}</span>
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
    html += md(textBuf);
    textBuf = "";
  };

  for (const b of m.content) {
    if (!b) continue;
    if (b.type === "text") {
      textBuf += b.text || "";
    } else if (b.type === "thinking" && showThinking) {
      flush();
      html += `<details class="thinking"><summary>思考过程</summary><div class="th-text">${esc(b.thinking || b.text || "")}</div></details>`;
    } else if (b.type === "toolCall" && showTools) {
      flush();
      const r = results?.get(b.id);
      html += toolCardHtml(b.id, b.name, b.arguments ?? b.args, r || null, r ? (r.isError ? "err" : "ok") : "ok");
    }
  }
  flush();
  return html;
}

function renderHistory(messages) {
  S.msgsEl.innerHTML = "";
  if (!messages || !messages.length) {
    S.msgsEl.innerHTML = `<div class="empty"><div class="empty-mark"></div><h1>开始一段对话</h1><p>这个窗口直接驱动本机的 pi 会话，工具调用与桌宠状态同步。</p></div>`;
    return;
  }
  const results = new Map();
  for (const m of messages) if (m.role === "toolResult" && m.toolCallId) results.set(m.toolCallId, m);

  const frag = document.createDocumentFragment();
  for (const m of messages) {
    if (m.role === "user") {
      const root = el("div", "msg user");
      root.innerHTML = `<div class="content">${contentBlocks(m, results)}</div>${avatarFor("user")}`;
      frag.appendChild(root);
    } else if (m.role === "assistant") {
      const root = el("div", "msg assistant");
      root.innerHTML = `${avatarFor("assistant")}<div class="content"><div class="role-line">pi</div><div class="body">${contentBlocks(m, results)}</div></div>`;
      frag.appendChild(root);
    }
  }
  S.msgsEl.appendChild(frag);
  bindCards();
  scrollBottom(true);
}

function scrollBottom(force = false) {
  const m = S.msgsEl;
  if (force || m.scrollHeight - m.scrollTop - m.clientHeight < 160) m.scrollTop = m.scrollHeight;
}

// ---------------- 流式回合 ----------------
function startTurn() {
  const root = el("div", "msg assistant");
  root.innerHTML = `${avatarFor("assistant")}<div class="content"><div class="role-line">pi</div><div class="body"></div></div>`;
  S.msgsEl.appendChild(root);
  const t = { root, body: root.querySelector(".body"), text: "", thinking: null, thinkText: "", tools: new Map(), cursor: null, textEl: null, _raf: 0 };
  t.cursor = el("span", "cursor");
  t.body.appendChild(t.cursor);
  S.currentTurn = t;
  S.streaming = true;
  updateSendBtn();
  scrollBottom(true);
  return t;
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
      if (!t.thinking.isConnected) t.body.insertBefore(t.thinking, t.body.firstChild);
    } else if (t.thinking.isConnected) {
      t.thinking.remove();
    }
  }

  if (!t.textEl) {
    t.textEl = el("div", "body-text");
    t.body.insertBefore(t.textEl, t.cursor);
  }
  t.textEl.innerHTML = md(t.text);

  for (const card of t.tools.values()) {
    if (!card.isConnected) t.body.insertBefore(card, t.cursor);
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
  if ($("modeHint").textContent !== hint) $("modeHint").textContent = hint;
}

function upsertTool(t, id, name, args, status) {
  let card = t.tools.get(id);
  if (!card) {
    const tmp = el("div");
    tmp.innerHTML = toolCardHtml(id, name, args, null, status);
    card = tmp.firstElementChild;
    card.querySelector(".tool-head").onclick = (e) => {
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
        const last = S.msgsEl.lastElementChild;
        if (last?.classList.contains("user")) break;
        const root = el("div", "msg user");
        root.innerHTML = `<div class="content">${contentBlocks(m)}</div>${avatarFor("user")}`;
        S.msgsEl.appendChild(root);
        scrollBottom(true);
      }
      break;
    }

    case "message_update": {
      const a = ev.assistantMessageEvent;
      if (!a) break;
      let t = S.currentTurn || startTurn();

      if (a.type === "text_delta") { t.text += a.delta || ""; renderTurn(t); }
      else if (a.type === "text_end") { t.text = a.content ?? t.text; renderTurn(t); }
      else if (a.type === "thinking_start" || a.type === "thinking_delta") {
        if (!t.thinking) {
          const d = el("details", "thinking");
          d.open = true;
          d.appendChild(el("summary", null, "思考过程"));
          t.thinkEl = el("div", "th-text");
          d.appendChild(t.thinkEl);
          t.thinking = d;
        }
        if (a.type === "thinking_delta") { t.thinkText += a.delta || ""; t.thinkEl.textContent = t.thinkText; }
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
      break;
    }

    case "agent_settled": {
      S.streaming = false;
      if (S.currentTurn) {
        const t = S.currentTurn;
        if (t._raf) { cancelAnimationFrame(t._raf); t._raf = 0; }
        t.cursor?.remove();
        t.cursor = null;
        paintTurn(t);
      }
      S.currentTurn = null;
      updateSendBtn();
      refreshSnapshot().catch(() => {});
      refreshCtx(true);
      break;
    }

    case "thinking_level_changed":
      $("thinkingSelect").value = ev.level;
      if ($("thinkingSelect2")) $("thinkingSelect2").value = ev.level;
      break;

    case "session_info_changed":
      loadSessions().catch(() => {});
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
  if (tok) $("tokenHint").textContent = `${tok.toLocaleString()} tok${typeof cost === "number" && cost > 0 ? ` · $${cost.toFixed(4)}` : ""}`;
}

// ---------------- 审批卡 ----------------
function renderUiRequest(req) {
  const card = el("div", "ui-card");
  card.appendChild(el("div", "ui-title", req.title || "pi 需要你的确认"));
  if (req.message) card.appendChild(el("div", "ui-msg", req.message));

  const btns = el("div", "ui-btns");
  const respond = async (payload) => {
    card.remove();
    try { await api("/api/ui-response", { method: "POST", body: { id: req.id, ...payload } }); }
    catch (e) { toast(e.message, true); }
  };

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
    card.appendChild(input);
    const ok = el("button", "primary", "提交"); ok.onclick = () => respond({ value: input.value });
    const cancel = el("button", null, "取消"); cancel.onclick = () => respond({ cancelled: true });
    btns.append(ok, cancel);
  } else {
    const ok = el("button", null, "知道了"); ok.onclick = () => card.remove(); btns.appendChild(ok);
  }

  card.appendChild(btns);
  S.msgsEl.appendChild(card);
  scrollBottom(true);
}

// ---------------- 附件 ----------------
const MAX_TEXT = 300 * 1024;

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
    if (a.kind === "image" && a.dataUrl) {
      const img = el("img");
      img.src = a.dataUrl;
      node.appendChild(img);
    }
    const meta = el("div", "att-meta");
    meta.appendChild(el("div", "att-name", a.name));
    meta.appendChild(el("div", "att-size", `${fmtSize(a.size)}${a.kind === "binary" ? " · 无法读取" : ""}`));
    node.appendChild(meta);
    const x = el("button", "att-x", "✕");
    x.onclick = () => { S.attachments.splice(i, 1); renderAttachments(); updateSendBtn(); };
    node.appendChild(x);
    box.appendChild(node);
  });
  updateSendBtn();
}

async function addFiles(fileList) {
  const files = [...fileList].slice(0, 8);
  for (const f of files) {
    const a = await readAttachment(f);
    a.id = Math.random().toString(36).slice(2);
    S.attachments.push(a);
  }
  renderAttachments();
}

function buildOutgoing(text) {
  const images = S.attachments
    .filter((a) => a.kind === "image" && a.dataUrl)
    .map((a) => ({ data: a.dataUrl.split(",")[1], mimeType: a.mime }));
  const textFiles = S.attachments.filter((a) => a.kind === "text");
  const skipped = S.attachments.filter((a) => a.kind === "binary");

  let msg = text;
  if (textFiles.length) {
    msg += "\n\n" + textFiles.map((f) => `附件：${f.name}\n\`\`\`\n${f.text.slice(0, MAX_TEXT)}\n\`\`\``).join("\n\n");
  }
  if (skipped.length) {
    msg += "\n\n（无法读取内容的附件：" + skipped.map((f) => f.name).join("、") + "）";
  }
  return { message: msg, images, count: S.attachments.length };
}

// ---------------- 发送 ----------------
async function send() {
  const input = $("input");
  const text = input.value.trim();
  if (!text && !S.attachments.length) return;

  if (S.streaming) {
    const { message, images } = buildOutgoing(text);
    input.value = ""; autoGrow();
    S.attachments = []; renderAttachments();
    try { await api("/api/steer", { method: "POST", body: { message, images } }); toast("已插话，pi 会在当前回合后处理"); }
    catch (e) { toast(e.message, true); }
    return;
  }

  const out = buildOutgoing(text);
  input.value = ""; autoGrow();
  S.attachments = []; renderAttachments();

  const root = el("div", "msg user");
  const filesHtml = out.images.length
    ? `<div class="msg-images">${out.images.map((i) => `<img src="data:${i.mimeType};base64,${i.data}">`).join("")}</div>`
    : "";
  root.innerHTML = `<div class="content">${filesHtml}${md(text)}</div>${avatarFor("user")}`;
  S.msgsEl.appendChild(root);
  scrollBottom(true);

  S.streaming = true;
  S.currentTurn = null;
  updateSendBtn();
  startTurn();

  try {
    await api("/api/prompt", { method: "POST", body: { message: out.message, images: out.images } });

    // 新会话的第一条消息 → 生成一次标题（后续不更新）
    if (S.needTitle) {
      S.needTitle = false;
      api("/api/session/title", { method: "POST", body: { text } })
        .then(() => setTimeout(() => loadSessions().catch(() => {}), 800))
        .catch(() => {});
    }
  } catch (e) {
    toast(e.message, true);
    S.streaming = false; S.currentTurn = null;
    updateSendBtn();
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
function renderSessions(groups, filter = "") {
  const box = $("sessions");
  box.innerHTML = "";
  const q = (filter || "").trim().toLowerCase();
  let shown = 0;

  for (const g of groups) {
    const items = g.sessions.filter((s) => !q || s.title.toLowerCase().includes(q) || s.project.toLowerCase().includes(q));
    if (!items.length) continue;
    shown += items.length;

    const label = el("div", "group-label");
    label.textContent = g.project || g.cwd;
    label.title = g.cwd;
    box.appendChild(label);

    for (const s of items.slice(0, 40)) {
      const b = el("div", "session-item");
      if (s.path === S.activePath) b.classList.add("active");
      b.appendChild(el("span", "t", s.title));
      b.appendChild(el("span", "m", `${fmtTime(s.updatedAt)} · ${s.userCount + s.assistantCount} 条`));
      b.title = s.path;
      b.onclick = () => openSession(s.path);

      if (S.managing) {
        const del = el("button", "session-del", "✕");
        del.title = "删除这个对话（连同会话文件）";
        del.onclick = (e) => { e.stopPropagation(); deleteSession(s.path); };
        b.appendChild(del);
      }
      box.appendChild(b);
    }
  }
  if (!shown) box.appendChild(el("div", "group-label", q ? "没有匹配的会话" : "还没有会话"));
}

async function loadSessions() {
  const data = await api("/api/sessions");
  S.sessions = data.groups;
  renderSessions(S.sessions, $("search").value);
}

async function openSession(path) {
  if (path === S.activePath) return;
  try {
    const data = await api("/api/sessions/switch", { method: "POST", body: { path } });
    S.activePath = path;
    S.needTitle = false;
    renderSessions(S.sessions, $("search").value);
    renderHistory(data.messages || []);
    refreshCtx(true);
    toast("已切换会话");
  } catch (e) { toast(e.message, true); }
}

function toggleManage() {
  S.managing = !S.managing;
  $("app").classList.toggle("managing", S.managing);
  $("manageBtn").classList.toggle("on", S.managing);
  renderSessions(S.sessions, $("search").value);
  if (S.managing) toast("管理模式：点会话右侧 ✕ 删除");
}

async function deleteSession(path) {
  if (!confirm("删除这个对话？\n\n会话文件会一起删掉，不可恢复。")) return;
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
    await api("/api/sessions/new", { method: "POST", body: {} });
    S.activePath = null;
    S.needTitle = true;
    renderHistory([]);
    renderSessions(S.sessions, $("search").value);
    toast("新对话已开始");
  } catch (e) { toast(e.message, true); }
}

// ---------------- 文件面板 ----------------
async function openFile(path) {
  try {
    const data = await api(`/api/file?path=${encodeURIComponent(path)}`);
    $("filePanel").classList.remove("hidden");
    $("fpResize").classList.remove("hidden");
    $("fpTitle").textContent = data.name;
    $("fpTitle").title = data.path;
    $("fpMeta").textContent = data.size ? fmtSize(data.size) : "";
    const body = $("fpBody");
    body.innerHTML = "";
    S.fpPath = data.path;

    if (data.dir) {
      const list = el("div", "dir-list");
      for (const e of data.entries) {
        const b = el("button", "fp-dir-item", (e.dir ? "▸ " : "  ") + e.name);
        b.onclick = () => openFile(data.path + "/" + e.name);
        list.appendChild(b);
      }
      body.appendChild(list);
    } else if (data.kind === "image") {
      const img = el("img");
      img.src = data.asset;
      body.appendChild(img);
    } else if (data.tooLarge) {
      body.innerHTML = `<div class="fp-empty">文件超过 1.5MB，不在面板预览</div>`;
    } else if (data.kind === "binary") {
      body.innerHTML = `<div class="fp-empty">二进制文件，无法预览</div>`;
    } else {
      const pre = el("pre", null, data.text);
      body.appendChild(pre);
    }
  } catch (e) {
    toast(e.message, true);
  }
}

function closeFilePanel() {
  $("filePanel").classList.add("hidden");
  $("fpResize").classList.add("hidden");
  S.fpPath = null;
}

// ---------------- 桌宠 ----------------
const PET_LABEL = {
  idle: "待机", running: "干活中", "running-right": "冲刺中", "running-left": "冲刺中",
  review: "思考中", waiting: "等你确认", failed: "出错了", waving: "打招呼", jumping: "蹦跶",
};

function applyPet(p) {
  if (!p) return;
  S.petRunning = !!p.running;
  const st = p.state || {};
  const label = !p.running ? "已关闭" : (PET_LABEL[st.state] || st.state || "未知");
  const age = p.running && typeof st.ageSec === "number" && st.ageSec < 3600 ? ` · ${st.ageSec}s 前` : "";

  $("petToggle").setAttribute("aria-checked", p.running ? "true" : "false");
  $("petStateText").textContent = label;
  if ($("petStateText2")) $("petStateText2").textContent = label + age;

  const cls = "dot" + (p.running ? (st.state === "failed" ? " err" : st.state === "idle" ? " on" : " busy") : "");
  $("petDot").className = cls;
  if ($("petDot2")) $("petDot2").className = cls;

  const sel = $("skinSelect");
  if (sel && p.list?.length) {
    const sig = p.list.map((x) => x.id).join(",");
    if (sel.dataset.sig !== sig) {
      sel.innerHTML = "";
      for (const s of p.list) {
        const o = el("option", null, s.name);
        o.value = s.id;
        sel.appendChild(o);
      }
      sel.dataset.sig = sig;
    }
    if (p.current) sel.value = p.current;
  }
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
  const id = $("skinSelect")?.value;
  if (!id) return;
  try {
    await api("/api/pet/skin", { method: "POST", body: { skin: id } });
    const r = await api("/api/pet/restart", { method: "POST", body: {} });
    toast(r.ok ? "皮肤已切换" : "皮肤已写入，但重启失败", !r.ok);
    await patchSettings({ pet: { skin: id } });
  } catch (e) { toast(e.message, true); }
  setTimeout(petRefresh, 800);
}

// ---------------- 快照 / 模型 ----------------
function applySnapshot(s) {
  if (!s) return;
  $("cwdPath").textContent = s.cwd || "—";
  $("cwdPath").title = s.cwd || "";
  if ($("cwdPath2")) $("cwdPath2").textContent = s.cwd || "—";
  setConn(s.alive);
  applyPet(s.pet);

  if (s.state?.thinkingLevel) {
    $("thinkingSelect").value = s.state.thinkingLevel;
    if ($("thinkingSelect2")) $("thinkingSelect2").value = s.state.thinkingLevel;
  }

  if (s.models) {
    const models = Array.isArray(s.models) ? s.models : (s.models.models || []);
    if (models.length) {
      S.models = models;
      const cur = s.state?.model;
      for (const selId of ["modelSelect", "modelSelect2"]) {
        const sel = $(selId);
        if (!sel) continue;
        sel.innerHTML = "";
        for (const m of models) {
          const o = el("option", null, m.name || m.id);
          o.value = `${m.provider}::${m.id}`;
          o.title = `${m.provider}/${m.id}`;
          sel.appendChild(o);
        }
        if (cur) sel.value = `${cur.provider}::${cur.id}`;
      }
    }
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
  } catch {
  } finally {
    S.ctxBusy = false;
  }
}

async function refreshSnapshot() {
  applySnapshot(await api("/api/snapshot"));
}

function setConn(alive) {
  S.alive = alive;
  const c = $("conn");
  c.className = "conn " + (alive ? "ok" : "bad");
  c.innerHTML = `<i></i>${alive ? "已连接 pi" : "pi 未连接"}`;
}

// ---------------- WebSocket ----------------
function connectWs() {
  const url = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`;
  const ws = new WebSocket(url);
  S.ws = ws;

  ws.onopen = () => { S.retry = 0; };
  ws.onmessage = (e) => {
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    if (msg.type === "snapshot") applySnapshot(msg.data);
    else if (msg.type === "event") onEvent(msg.data);
    else if (msg.type === "ui") renderUiRequest(msg.data);
    else if (msg.type === "title") loadSessions().catch(() => {});
    else if (msg.type === "status") {
      if (typeof msg.data?.alive === "boolean") setConn(msg.data.alive);
      if (msg.data?.model) applySnapshot({ state: { model: msg.data.model }, models: S.models, alive: true, cwd: $("cwdPath").textContent });
    } else if (msg.type === "fatal") {
      toast("pi 连接异常：" + msg.data, true);
      setConn(false);
    }
  };
  ws.onclose = () => {
    setConn(false);
    setTimeout(connectWs, Math.min(1500 * 2 ** S.retry++, 15000));
  };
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
  $("bgOpacity").value = Math.round((st.chat.bgOpacity ?? 0.12) * 100);
  $("bgOpacityOut").textContent = Math.round((st.chat.bgOpacity ?? 0.12) * 100);
  $("bgName").textContent = st.chat.bgImage ? "已设置" : "未设置";
  $("bgPreview").style.backgroundImage = st.chat.bgImage ? `url("${st.chat.bgImage}")` : "none";
  $("bgPreview").textContent = st.chat.bgImage ? "" : "无背景图";
  const bubble = st.chat.bubble || "gray";
  for (const x of document.querySelectorAll(".bubble-swatch")) x.classList.toggle("active", x.dataset.v === bubble);
  $("showThinking").checked = st.chat.showThinking !== false;
  $("showTools").checked = st.chat.showTools !== false;
  $("petAutoStart").checked = !!st.pet.autoStart;
  renderAvatarPreview("avatarUser", st.chat.avatarUser);
  renderAvatarPreview("avatarAssistant", st.chat.avatarAssistant);
}

function renderAvatarPreview(id, src) {
  const box = $(id + "Preview");
  if (!box) return;
  box.innerHTML = src ? `<img src="${esc(src)}" alt="">` : (id === "avatarUser" ? "我" : "π");
}

async function openSettings() {
  $("settingsOverlay").hidden = false;
  loadSettingsIntoUi();
  loadResources().catch(() => {});
  loadVersion().catch(() => {});
  $("cfgPath").textContent = S.cfgPaths.file || "—";
}

function closeSettings() {
  $("settingsOverlay").hidden = true;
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

async function loadVersion() {
  const v = await api("/api/pi/version");
  $("piVersion").textContent = v.current || "未知";
  $("piLatest").textContent = v.latest ? (v.hasUpdate ? `最新 ${v.latest}（可更新）` : `最新 ${v.latest}`) : "（无法检查 registry）";
}

// ---------------- 拖拽 ----------------
function setupResizer(id, varName, side, onEnd) {
  const bar = $(id);
  let startX = 0, startW = 0, dragging = false;

  bar.addEventListener("mousedown", (e) => {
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
    const delta = side === "left" ? e.clientX - startX : startX - e.clientX;
    const w = clamp(startW + delta, 180, 520);
    document.documentElement.style.setProperty(varName, w + "px");
    bar._w = w;
  });

  window.addEventListener("mouseup", () => {
    if (!dragging) return;
    dragging = false;
    bar.classList.remove("dragging");
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
    if (onEnd && bar._w) onEnd(Math.round(bar._w));
  });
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

  $("bgOpacity").oninput = (e) => {
    $("bgOpacityOut").textContent = e.target.value;
    $("messagesBg").style.opacity = String(e.target.value / 100);
  };
  $("bgOpacity").onchange = (e) => patchSettings({ chat: { bgOpacity: +e.target.value / 100 } });

  $("pickBg").onclick = () => {
    const inp = document.createElement("input");
    inp.type = "file";
    inp.accept = "image/*";
    inp.onchange = async () => {
      const f = inp.files?.[0];
      if (!f) return;
      if (f.size > 12 * 1024 * 1024) return toast("图片超过 12MB", true);
      const reader = new FileReader();
      reader.onload = async () => {
        try {
          const r = await api("/api/asset/bg", { method: "POST", body: { data: String(reader.result), mimeType: f.type } });
          await patchSettings({ chat: { bgImage: r.url } });
          loadSettingsIntoUi();
          toast("背景已设置");
        } catch (e) { toast(e.message, true); }
      };
      reader.readAsDataURL(f);
    };
    inp.click();
  };

  $("clearBg").onclick = async () => {
    await patchSettings({ chat: { bgImage: "" } });
    loadSettingsIntoUi();
  };

  for (const role of ["avatarUser", "avatarAssistant"]) {
    const btn = document.querySelector(`[data-avatar="${role}"]`);
    if (btn) {
      btn.onclick = () => {
        const inp = document.createElement("input");
        inp.type = "file";
        inp.accept = "image/*";
        inp.onchange = () => {
          const f = inp.files?.[0];
          if (!f) return;
          if (f.size > 3 * 1024 * 1024) return toast("头像超过 3MB", true);
          const reader = new FileReader();
          reader.onload = async () => {
            await patchSettings({ chat: { [role]: String(reader.result) } });
            loadSettingsIntoUi();
          };
          reader.readAsDataURL(f);
        };
        inp.click();
      };
    }
    const clr = document.querySelector(`[data-clear-avatar="${role}"]`);
    if (clr) clr.onclick = async () => { await patchSettings({ chat: { [role]: "" } }); loadSettingsIntoUi(); };
  }

  $("showThinking").onchange = (e) => patchSettings({ chat: { showThinking: e.target.checked } });
  $("showTools").onchange = (e) => patchSettings({ chat: { showTools: e.target.checked } });
  $("petAutoStart").onchange = (e) => patchSettings({ pet: { autoStart: e.target.checked } });

  $("petToggle2").onclick = () => petToggle(!S.petRunning);
  $("skinApply").onclick = applySkin;
  $("checkUpdate").onclick = async () => {
    toast("检查中…");
    try { await loadVersion(); toast("已检查"); } catch (e) { toast(e.message, true); }
  };

  $("modelSelect2").onchange = (e) => { $("modelSelect").value = e.target.value; $("modelSelect").onchange({ target: $("modelSelect") }); };
  $("thinkingSelect2").onchange = (e) => { $("thinkingSelect").value = e.target.value; $("thinkingSelect").onchange({ target: $("thinkingSelect") }); };

  for (const b of document.querySelectorAll(".snav[data-tab]")) {
    b.onclick = () => {
      for (const x of document.querySelectorAll(".snav[data-tab]")) x.classList.toggle("active", x === b);
      for (const s of document.querySelectorAll(".stab")) s.hidden = s.dataset.tab !== b.dataset.tab;
    };
  }
  $("settingsClose").onclick = closeSettings;
  $("settingsOverlay").addEventListener("mousedown", (e) => {
    if (e.target === $("settingsOverlay")) closeSettings();
  });
}

function bind() {
  $("send").onclick = () => (S.streaming ? abort() : send());
  $("newChat").onclick = newChat;
  $("manageBtn").onclick = toggleManage;
  $("search").oninput = () => renderSessions(S.sessions, $("search").value);
  $("openSettings").onclick = openSettings;
  $("toggleSidebar").onclick = async () => {
    const next = !S.settings.ui.sidebarCollapsed;
    document.documentElement.style.setProperty("--sb-w", next ? "0px" : (S.settings.ui.sidebarWidth || 268) + "px");
    $("sidebar").classList.toggle("collapsed", next);
    await patchSettings({ ui: { sidebarCollapsed: next } });
  };

  const input = $("input");
  input.addEventListener("input", () => { autoGrow(); updateSendBtn(); });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      send();
    }
  });

  // 文件选择
  $("attachBtn").onclick = () => $("filePicker").click();
  $("filePicker").onchange = (e) => { addFiles(e.target.files); e.target.value = ""; };

  // 拖拽文件
  const box = document.querySelector(".composer-box");
  ["dragenter", "dragover"].forEach((ev) =>
    box.addEventListener(ev, (e) => { e.preventDefault(); box.classList.add("dragover"); })
  );
  ["dragleave", "drop"].forEach((ev) =>
    box.addEventListener(ev, (e) => { e.preventDefault(); box.classList.remove("dragover"); })
  );
  box.addEventListener("drop", (e) => { if (e.dataTransfer?.files?.length) addFiles(e.dataTransfer.files); });

  // 模型 / 思考
  $("modelSelect").onchange = async (e) => {
    const [provider, modelId] = e.target.value.split("::");
    try { await api("/api/model", { method: "POST", body: { provider, modelId } }); toast(`已切到 ${modelId}`); }
    catch (err) { toast(err.message, true); }
  };
  $("thinkingSelect").onchange = async (e) => {
    try { await api("/api/thinking", { method: "POST", body: { level: e.target.value } }); }
    catch (err) { toast(err.message, true); }
  };

  $("themeBtn").onclick = async () => {
    const next = currentTheme() === "dark" ? "light" : "dark";
    await patchSettings({ theme: next });
    if (S.settings) loadSettingsIntoUi();
  };

  $("petToggle").onclick = (e) => { e.stopPropagation(); petToggle(!S.petRunning); };
  $("petPanelBtn").onclick = () => { openSettings(); document.querySelector('.snav[data-tab="pet"]')?.click(); };

  $("fpClose").onclick = closeFilePanel;

  setupResizer("sbResize", "--sb-w", "left", (w) => patchSettings({ ui: { sidebarWidth: w } }));
  setupResizer("fpResize", "--fp-w", "right", (w) => patchSettings({ ui: { filePanelWidth: w } }));

  bindSettingsEvents();

  // Ctrl +/-/0 调字号
  document.addEventListener("keydown", async (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    const cur = S.settings?.chat?.fontSize || 14;
    let next = null;
    if (e.key === "=" || e.key === "+") next = clamp(cur + 1, 12, 20);
    else if (e.key === "-" || e.key === "_") next = clamp(cur - 1, 12, 20);
    else if (e.key === "0") next = 14;
    if (next === null) return;
    e.preventDefault();
    await patchSettings({ chat: { fontSize: next } });
    $("fontSize").value = next;
    $("fontSizeOut").textContent = next;
    toast(`字号 ${next}px`);
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (!$("settingsOverlay").hidden) closeSettings();
      else if (!$("filePanel").classList.contains("hidden")) closeFilePanel();
    }
  });

  matchMedia("(prefers-color-scheme: light)").addEventListener("change", () => {
    if (S.settings?.theme === "system") applySettings(S.settings);
  });
}

// ---------------- 启动 ----------------
(async function boot() {
  bind();

  // 并行拉取首屏数据（之前是 4 个串行 RTT）
  const [stRes, snapRes, sessRes, msgRes] = await Promise.allSettled([
    api("/api/settings"),
    api("/api/snapshot"),
    api("/api/sessions"),
    api("/api/messages"),
  ]);

  if (stRes.status === "fulfilled") {
    S.settings = stRes.value.settings;
    S.cfgPaths = stRes.value.paths || {};
    applySettings(stRes.value.settings);
  } else {
    toast("读取设置失败：" + stRes.reason, true);
  }

  if (snapRes.status === "fulfilled") applySnapshot(snapRes.value);
  else toast("连接本地服务失败：" + snapRes.reason, true);

  if (sessRes.status === "fulfilled") {
    S.sessions = sessRes.value.groups;
    renderSessions(S.sessions, "");
  }

  if (msgRes.status === "fulfilled") {
    const m = msgRes.value;
    renderHistory(Array.isArray(m) ? m : (m && m.messages) || []);
  }

  connectWs();
  refreshCtx();
  setInterval(() => { if (document.visibilityState === "visible") petRefresh(); }, 8000);
  setInterval(() => { if (document.visibilityState === "visible") refreshCtx(); }, 3000);

  // 打开应用自动显示桌宠（后端无控制台窗口）
  window.__petAuto = "init";
  if (S.settings?.pet?.autoStart !== false) {
    window.__petAuto = "trying";
    api("/api/pet")
      .then((p) => {
        window.__petAuto = "running=" + p.running;
        if (!p.running) {
          return api("/api/pet/start", { method: "POST", body: {} }).then((r) => {
            window.__petAuto = "start:" + JSON.stringify(r);
          });
        }
      })
      .then(() => setTimeout(petRefresh, 1200))
      .catch((e) => { window.__petAuto = "err:" + (e && e.message); });
  } else {
    window.__petAuto = "disabled";
  }
})();
