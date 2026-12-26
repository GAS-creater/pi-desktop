/**
 * workbench —— pi 桌面工具台的基础状态机 / 本地事件总线
 *
 * 目标：把 pi 的会话、执行(run)、步骤(step)、审批、改动、上下文与 UI 状态
 * 收敛到同一份本地状态，供后续时间线 / diff / 审批 / 通知 / 桌宠联动复用。
 *
 * 这一版刻意保持小：
 *  - 不调用任何模型，只消费 pi RPC 已有事件和本地控制命令
 *  - 追加写 events.jsonl（可回放），定时落盘 state.json（快照）
 *  - 流式增量（message_update / tool_execution_update）只更新内存，不写事件日志
 *
 * 目录：默认 ~/.config/pi-desktop/workbench（可用 PI_WORKBENCH_DIR 覆盖）
 */
import { EventEmitter } from "node:events";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
import { approvalKeyFor, matchPolicy } from "./approvals.js";
import {
  backupCurrentForRollback,
  captureBaselineSnapshot,
  changeIdForPath,
  checkpointIdForPath,
  collectChangeDiff,
  createCheckpoint,
  probeFile,
  relPathOf,
  restoreCheckpoint,
  MAX_BACKUP_BYTES,
  MAX_CHANGE_DIFF_BYTES,
} from "./changes.js";

const MAX_STEPS_PER_RUN = 160;
const MAX_RUNS = 20;
const MAX_TEXT = 3000;
const MAX_PREVIEW = 600;
const MAX_EVENTS_MEM = 500;
const MAX_UI_HISTORY = 50;
const MAX_RECENT_CHANGES = 200;
const MAX_EVENT_LOG_BYTES = 8 * 1024 * 1024;
const KEEP_EVENT_LOG_BYTES = 4 * 1024 * 1024;
const PI_STR_MAX = MAX_TEXT + 200;

const truncate = (s, n = MAX_PREVIEW) => {
  const str = typeof s === "string" ? s : String(s ?? "");
  return str.length > n ? str.slice(0, n) + "…" : str;
};

const contentText = (content) => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b && (b.type === "text" || typeof b === "string"))
    .map((b) => (typeof b === "string" ? b : b.text || ""))
    .join("");
};

const countImages = (content) => {
  if (!Array.isArray(content)) return 0;
  return content.filter((b) => b && b.type === "image").length;
};

const usageSummary = (u) => {
  if (!u || typeof u !== "object") return null;
  const cost = typeof u.cost === "number" ? u.cost : (u.cost && typeof u.cost.total === "number" ? u.cost.total : 0);
  return {
    input: Number(u.input) || 0,
    output: Number(u.output) || 0,
    cacheRead: Number(u.cacheRead) || 0,
    cacheWrite: Number(u.cacheWrite) || 0,
    totalTokens: Number(u.totalTokens) || 0,
    cost,
  };
};

const addUsage = (target, u) => {
  const s = usageSummary(u);
  if (!s) return;
  target.input += s.input;
  target.output += s.output;
  target.cacheRead += s.cacheRead;
  target.cacheWrite += s.cacheWrite;
  target.totalTokens += s.totalTokens;
  target.cost = Math.round((target.cost + s.cost) * 1e6) / 1e6;
};

const modelSummary = (m) => {
  if (!m || typeof m !== "object") return null;
  return {
    id: m.id || m.modelId || m.model || null,
    name: m.name || null,
    provider: m.provider || null,
    contextWindow: m.contextWindow || null,
  };
};

const argsPreviewOf = (args) => {
  if (!args || typeof args !== "object") return truncate(args ?? "", 300);
  if (typeof args.command === "string") return truncate(args.command, 400);
  if (typeof args.path === "string") return truncate(args.path, 400);
  try { return truncate(JSON.stringify(args), MAX_PREVIEW); } catch { return "[object]"; }
};

const targetPathOf = (args) => {
  if (!args || typeof args !== "object") return null;
  const p = args.path || args.filePath || args.file_path;
  return typeof p === "string" ? p : null;
};

const queuePreview = (items) => {
  if (!Array.isArray(items)) return [];
  return items.slice(0, 20).map((it) => {
    if (typeof it === "string") return truncate(it, 300);
    if (it && typeof it === "object") {
      const content = it.content ?? it.message?.content ?? it.message;
      const text = contentText(content) || (typeof it.message === "string" ? it.message : "");
      return truncate(text || JSON.stringify(it), 300);
    }
    return truncate(String(it), 300);
  });
};

/** 写进事件日志的 pi 事件裁剪：状态机只用到少量字段，agent_end.messages / 图片 base64 / 工具大输出会把日志撑到上百 MB */
function compactPiEvent(rec) {
  if (!rec || typeof rec !== "object") return rec;
  const trunc = (s, n = PI_STR_MAX) => (typeof s === "string" && s.length > n ? s.slice(0, n) + "…" : s);
  const compactArgs = (args) => {
    if (args == null || typeof args !== "object") return trunc(args, 600);
    const out = {};
    for (const [k, v] of Object.entries(args)) {
      if (typeof v === "string") out[k] = trunc(v, 600);
      else if (v == null || typeof v === "number" || typeof v === "boolean") out[k] = v;
      else { try { out[k] = trunc(JSON.stringify(v), 600); } catch { out[k] = ""; } }
    }
    return out;
  };
  const compactContent = (content, textMax) => {
    if (typeof content === "string") return trunc(content, textMax);
    if (!Array.isArray(content)) return content;
    return content.slice(0, 40).map((b) => {
      if (typeof b === "string") return trunc(b, textMax);
      if (!b || typeof b !== "object") return b;
      if (b.type === "image") return { type: "image" };
      if (b.type === "text") return { type: "text", text: trunc(b.text || "", textMax) };
      if (b.type === "thinking") return { type: "thinking", thinking: trunc(b.thinking || "", textMax) };
      if (b.type === "toolCall") return { type: "toolCall", id: b.id, name: b.name, arguments: compactArgs(b.arguments) };
      const out = { type: b.type };
      if (typeof b.text === "string") out.text = trunc(b.text, textMax);
      return out;
    });
  };
  const compactMessage = (m) => {
    if (!m || typeof m !== "object") return m;
    const out = { role: m.role };
    for (const k of ["timestamp", "model", "provider", "stopReason", "errorMessage", "toolCallId", "toolName", "isError", "usage"]) {
      if (m[k] !== undefined) out[k] = m[k];
    }
    out.content = compactContent(m.content, m.role === "toolResult" ? MAX_PREVIEW + 200 : PI_STR_MAX);
    return out;
  };
  const type = rec.type;
  if (type === "message_update") {
    const a = rec.assistantMessageEvent || {};
    return { type, assistantMessageEvent: { type: a.type, delta: trunc(a.delta, 2000), content: trunc(a.content, 2000) }, usage: rec.usage };
  }
  if (type === "tool_execution_update") {
    return { type, toolCallId: rec.toolCallId, toolName: rec.toolName, partialResult: { content: compactContent(rec.partialResult?.content, MAX_PREVIEW + 200) } };
  }
  if (type === "message_start" || type === "message_end") return { type, message: compactMessage(rec.message) };
  if (type === "tool_execution_start") return { type, toolCallId: rec.toolCallId, toolName: rec.toolName, args: compactArgs(rec.args) };
  if (type === "tool_execution_end") {
    return {
      type, toolCallId: rec.toolCallId, toolName: rec.toolName, isError: !!rec.isError, durationMs: rec.durationMs,
      args: compactArgs(rec.args), result: { content: compactContent(rec.result?.content, MAX_PREVIEW + 200) },
    };
  }
  if (type === "agent_end") return { type, willRetry: !!rec.willRetry };
  if (type === "agent_settled") return { type, aborted: !!rec.aborted };
  if (type === "agent_start" || type === "turn_start" || type === "turn_end") return { type };
  if (type === "queue_update") return { type, steering: queuePreview(rec.steering), followUp: queuePreview(rec.followUp) };
  if (type === "session_info_changed") return { type, name: rec.name ?? null };
  if (type === "thinking_level_changed") return { type, level: rec.level ?? null };
  if (type === "compaction_start") return { type, reason: rec.reason || null };
  if (type === "compaction_end") {
    const res = rec.result || null;
    return {
      type, aborted: !!rec.aborted, errorMessage: rec.errorMessage || null,
      result: res ? { tokensBefore: res.tokensBefore ?? null, estimatedTokensAfter: res.estimatedTokensAfter ?? null } : null,
    };
  }
  if (["auto_retry_start", "auto_retry_end", "summarization_retry_scheduled", "summarization_retry_finished"].includes(type)) {
    const out = { type };
    for (const k of ["attempt", "maxAttempts", "delayMs", "errorMessage", "success", "finalError"]) {
      if (rec[k] !== undefined) out[k] = typeof rec[k] === "string" ? trunc(rec[k], 400) : rec[k];
    }
    return out;
  }
  if (type === "extension_error") {
    return { type, error: trunc(String(rec.error || ""), 400), extensionPath: rec.extensionPath || null, event: rec.event || null };
  }
  // 未知事件：只保留浅层基础字段，重型数组直接折叠
  const out = { type };
  for (const [k, v] of Object.entries(rec)) {
    if (k === "type" || k === "messages" || k === "toolResults" || k === "partialResult") continue;
    if (typeof v === "string") out[k] = trunc(v, 1000);
    else if (v == null || typeof v === "number" || typeof v === "boolean") out[k] = v;
    else if (Array.isArray(v)) out[k] = v.length > 20 ? { count: v.length } : v.map((x) => (typeof x === "string" ? trunc(x, 500) : (x && typeof x === "object" ? { type: x.type } : x)));
  }
  return out;
}

/** 只读文件尾部（按行对齐），用于事件日志裁剪 / 回放 */
function readTailText(file, keepBytes) {
  const size = statSync(file).size;
  const start = Math.max(0, size - keepBytes);
  const len = size - start;
  const buf = Buffer.alloc(len);
  const fd = openSync(file, "r");
  try { readSync(fd, buf, 0, len, start); } finally { closeSync(fd); }
  let text = buf.toString("utf8");
  if (start > 0) {
    const nl = text.indexOf("\n");
    text = nl >= 0 ? text.slice(nl + 1) : "";
  }
  return text;
}

const summarizeControlPayload = (payload) => {
  if (!payload || typeof payload !== "object") return {};
  const out = {};
  for (const k of ["message", "command", "skin", "level", "provider", "modelId", "sessionPath", "path", "name"]) {
    if (payload[k] !== undefined) out[k] = truncate(String(payload[k]), 300);
  }
  if (Array.isArray(payload.images)) out.images = payload.images.length;
  if (payload.mode !== undefined) out.mode = payload.mode;
  return out;
};

function initialState() {
  return {
    schema: 1,
    seq: 0,
    updatedAt: null,
    process: { pid: null, cwd: null, alive: false, phase: "idle", bootedAt: null, readyAt: null, exitedAt: null, lastExit: null },
    session: {
      id: null,
      file: null,
      name: null,
      cwd: null,
      model: null,
      thinkingLevel: null,
      isStreaming: false,
      isCompacting: false,
      messageCount: 0,
      pendingMessageCount: 0,
      updatedAt: null,
    },
    queue: { steering: [], followUp: [] },
    currentRunId: null,
    runs: [],
    approvals: { pending: [], history: [] },
    context: {
      tokens: null,
      contextWindow: null,
      percent: null,
      totalMessages: 0,
      userMessages: 0,
      assistantMessages: 0,
      toolCalls: 0,
      toolResults: 0,
      sessionTokens: null,
      cost: null,
      updatedAt: null,
    },
    ui: { notifications: [], status: {}, widgets: {}, title: null, editorText: null },
    control: { last: null, history: [] },
    lastError: null,
  };
}

const ACTIVE_RUN_STATUSES = new Set(["running", "waiting", "retrying"]);
const FILE_CHANGE_TOOLS = new Set(["edit", "write", "create", "delete"]);

const isFileChangeTool = (name) => FILE_CHANGE_TOOLS.has(String(name || ""));

const changeKindForTool = (toolName, existed) => {
  if (toolName === "delete") return "delete";
  if (toolName === "create") return "create";
  if (toolName === "write") return existed ? "write" : "create";
  return "edit";
};

export class WorkbenchState extends EventEmitter {
  constructor({ dir = process.env.PI_WORKBENCH_DIR || join(homedir(), ".config", "pi-desktop", "workbench") } = {}) {
    super();
    this.dir = dir;
    this.eventsFile = join(this.dir, "events.jsonl");
    this.stateFile = join(this.dir, "state.json");
    this.state = initialState();
    this.backupsDir = join(this.dir, "backups");
    this.events = []; // 最近 500 条归一化事件（含 transient，仅供实时调试）
    this._logBytes = 0;
    this._saveTimer = null;
    this._changeTimer = null;
    this._diffTimers = new Map();
    this._approvalTimers = new Map();
    this._load();
  }

  // ---------------- 持久化 / 回放 ----------------
  _load() {
    try { mkdirSync(this.dir, { recursive: true }); } catch {}
    let loaded = false;
    if (existsSync(this.eventsFile)) {
      try {
        let text;
        const size = statSync(this.eventsFile).size;
        if (size > MAX_EVENT_LOG_BYTES) {
          // 日志超限：只回放尾部，并立即裁掉旧内容（避免 100MB+ 日志拖慢启动、占用磁盘）
          text = readTailText(this.eventsFile, KEEP_EVENT_LOG_BYTES);
          try {
            const tmp = `${this.eventsFile}.tmp`;
            writeFileSync(tmp, text, "utf8");
            renameSync(tmp, this.eventsFile);
          } catch {}
        } else {
          text = readFileSync(this.eventsFile, "utf8");
        }
        this._logBytes = Buffer.byteLength(text, "utf8");
        const lines = text.split("\n");
        for (const line of lines) {
          if (!line.trim()) continue;
          let ev;
          try { ev = JSON.parse(line); } catch { continue; }
          if (!ev || typeof ev.kind !== "string") continue;
          this.state.seq = Math.max(this.state.seq, Number(ev.seq) || 0);
          this.state.updatedAt = ev.ts || this.state.updatedAt;
          this._apply(ev, { replay: true });
          loaded = true;
        }
      } catch {}
    }
    if (!loaded && existsSync(this.stateFile)) {
      try {
        const saved = JSON.parse(readFileSync(this.stateFile, "utf8"));
        if (saved && saved.schema === 1) {
          this.state = { ...initialState(), ...saved };
        }
      } catch {}
    }
  }

  _append(ev) {
    try {
      mkdirSync(this.dir, { recursive: true });
      const line = JSON.stringify(ev) + "\n";
      appendFileSync(this.eventsFile, line, "utf8");
      this._logBytes = (this._logBytes || 0) + Buffer.byteLength(line, "utf8");
      if (this._logBytes > MAX_EVENT_LOG_BYTES) this._trimEventLog();
    } catch (e) {
      this.state.lastError = { message: `写事件日志失败: ${e.message}`, at: Date.now() };
    }
  }

  _trimEventLog() {
    try {
      const text = readTailText(this.eventsFile, KEEP_EVENT_LOG_BYTES);
      const tmp = `${this.eventsFile}.tmp`;
      writeFileSync(tmp, text, "utf8");
      renameSync(tmp, this.eventsFile);
      this._logBytes = Buffer.byteLength(text, "utf8");
    } catch {}
  }

  _scheduleSave(delay = 400) {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.saveState();
    }, delay);
    this._saveTimer.unref?.();
  }

  saveState() {
    try {
      mkdirSync(this.dir, { recursive: true });
      const tmp = `${this.stateFile}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.state, null, 2) + "\n", "utf8");
      renameSync(tmp, this.stateFile);
    } catch {}
  }

  _emitChange(ev) {
    this.emit("event", ev);
    if (this._changeTimer) return;
    this._changeTimer = setTimeout(() => {
      this._changeTimer = null;
      this.emit("change");
    }, 120);
    this._changeTimer.unref?.();
  }

  _recordEvent(ev, { persist = true, transient = false } = {}) {
    this.events.push(ev);
    if (this.events.length > MAX_EVENTS_MEM) this.events.splice(0, this.events.length - MAX_EVENTS_MEM);
    this._apply(ev, { replay: false });
    if (persist) this._append(ev);
    this._scheduleSave();
    this._emitChange(ev);
  }

  _record(kind, data, opts) {
    const ts = Date.now();
    const seq = this.state.seq + 1;
    this.state.seq = seq;
    this.state.updatedAt = ts;
    const ev = { seq, ts, kind, data };
    this._recordEvent(ev, opts);
    return ev;
  }

  _recordTransient(kind, data) {
    const ts = Date.now();
    const ev = { seq: this.state.seq, ts, kind, data, transient: true };
    // transient 不写文件、不推进 seq、不落盘（F-05：流式输出只更新内存 + 合并推送）
    this.events.push(ev);
    if (this.events.length > MAX_EVENTS_MEM) this.events.splice(0, this.events.length - MAX_EVENTS_MEM);
    this._apply(ev, { replay: false });
    this._emitChange(ev);
  }

  // ---------------- 对外入口 ----------------
  processBoot({ cwd = null, pid = null } = {}) {
    this._record("process", { event: "boot", cwd, pid });
  }

  processReady({ cwd = null, pid = null } = {}) {
    this._record("process", { event: "ready", cwd, pid });
  }

  processExit({ code = null, signal = null } = {}) {
    this._record("process", { event: "exit", code, signal });
  }

  /** 卡死重载 / 主动中止：把进行中的 run 标记 interrupted 并过期待审批 */
  markInterrupted(message = "运行中断", { status = "interrupted", reason = "" } = {}) {
    const ts = Date.now();
    const active = this._activeRun() || this._currentRun();
    let changed = false;
    if (active && ACTIVE_RUN_STATUSES.has(active.status)) {
      active.status = status === "aborted" ? "aborted" : "interrupted";
      active.endedAt = ts;
      active.error = status === "aborted" ? null : (message || "运行中断");
      changed = true;
    }
    this._expireApprovals("expired");
    this.state.session.isStreaming = false;
    this.state.session.isCompacting = false;
    if (changed || reason) {
      this._record("control", {
        command: reason || "mark_interrupted",
        payload: { reason: message || "" },
        ok: true,
        error: null,
        note: message || null,
      });
    }
    return { changed, runId: active?.id || null };
  }

  syncSession(state) {
    if (!state || typeof state !== "object") return;
    this._record("session", {
      id: state.sessionId ?? null,
      file: state.sessionFile ?? null,
      name: state.sessionName ?? null,
      model: modelSummary(state.model),
      thinkingLevel: state.thinkingLevel ?? null,
      isStreaming: !!state.isStreaming,
      isCompacting: !!state.isCompacting,
      messageCount: state.messageCount ?? 0,
      pendingMessageCount: state.pendingMessageCount ?? 0,
    });
  }

  updateModel(model) {
    this._record("model", { model: modelSummary(model) });
  }

  applyStats(stats) {
    if (!stats || typeof stats !== "object") return;
    const cu = stats.contextUsage || {};
    const tokens = stats.tokens || {};
    const next = {
      tokens: cu.tokens ?? null,
      contextWindow: cu.contextWindow ?? null,
      percent: cu.percent ?? null,
      totalMessages: stats.totalMessages ?? 0,
      userMessages: stats.userMessages ?? 0,
      assistantMessages: stats.assistantMessages ?? 0,
      toolCalls: stats.toolCalls ?? 0,
      toolResults: stats.toolResults ?? 0,
      sessionTokens: {
        input: tokens.input || 0,
        output: tokens.output || 0,
        cacheRead: tokens.cacheRead || 0,
        cacheWrite: tokens.cacheWrite || 0,
        total: tokens.total || 0,
      },
      cost: stats.cost ?? null,
    };
    const cur = this.state.context;
    const same = cur.tokens === next.tokens
      && cur.contextWindow === next.contextWindow
      && cur.percent === next.percent
      && cur.totalMessages === next.totalMessages
      && cur.userMessages === next.userMessages
      && cur.assistantMessages === next.assistantMessages
      && cur.toolCalls === next.toolCalls
      && cur.toolResults === next.toolResults
      && cur.cost === next.cost
      && JSON.stringify(cur.sessionTokens) === JSON.stringify(next.sessionTokens);
    if (same) return;
    this._record("stats", next);
  }

  noteControl(command, payload = {}, result = {}) {
    this._record("control", {
      command,
      payload: summarizeControlPayload(payload),
      ok: result.ok !== false,
      error: result.error ? truncate(String(result.error), 300) : null,
      note: result.note ? truncate(String(result.note), 300) : null,
    });
  }

  handlePiEvent(rec) {
    if (!rec || typeof rec !== "object") return;
    const transient = rec.type === "message_update" || rec.type === "tool_execution_update";
    const compact = compactPiEvent(rec);
    if (transient) this._recordTransient("pi", compact);
    else this._record("pi", compact);
    if (!transient) this._afterLivePiEvent(rec);
  }

  /** 实时 pi 事件之后的本地副作用（检查点备份 / diff 调度）；回放时不执行 */
  _afterLivePiEvent(rec) {
    const run = this._activeRun() || this._currentRun();
    if (!run) return;
    try {
      if (!run.baseline && ["agent_start", "turn_start", "message_start", "tool_execution_start"].includes(rec.type)) {
        const cwd = run.cwd || this.state.process.cwd || this.state.session.cwd || process.cwd();
        const baseline = captureBaselineSnapshot(cwd);
        this._record("baseline", { runId: run.id, baseline });
      }
      if (rec.type === "tool_execution_start" && isFileChangeTool(rec.toolName) && targetPathOf(rec.args)) {
        this._captureCheckpointForTool(run, rec);
      } else if (rec.type === "tool_execution_end" && isFileChangeTool(rec.toolName)) {
        this._scheduleDiff(run.id, 100);
      } else if (rec.type === "agent_settled") {
        this._scheduleDiff(run.id, 40);
      }
    } catch (e) {
      this.state.lastError = { message: `改动采集失败: ${e?.message || e}`, at: Date.now() };
      this._scheduleSave();
    }
  }

  handleUiRequest(rec) {
    if (!rec || typeof rec !== "object") return;
    const derived = this._approvalMeta(rec);
    this._record("ui_request", derived ? { ...rec, ...derived } : rec);
  }

  /** 为需要回包的弹窗补充审批键 / 项目 cwd / 过期时间（写进事件日志，回放可恢复） */
  _approvalMeta(rec, baseTs = Date.now()) {
    if (!rec || !["select", "confirm", "input", "editor"].includes(rec.method)) return null;
    const cwd = this._currentRun()?.cwd || this.state.process.cwd || this.state.session.cwd || null;
    const approvalKey = approvalKeyFor({ cwd, method: rec.method, title: rec.title, message: rec.message });
    const timeout = Number(rec.timeout);
    const expiresAt = Number.isFinite(timeout) && timeout > 0 ? baseTs + timeout : null;
    return { approvalKey, cwd, expiresAt };
  }

  handleUiResponse(id, payload = {}) {
    this._record("ui_response", { id: String(id), payload: summarizeUiResponse(payload) });
  }

  reset() {
    for (const t of this._diffTimers.values()) clearTimeout(t);
    this._diffTimers.clear();
    for (const t of this._approvalTimers.values()) clearTimeout(t);
    this._approvalTimers.clear();
    this.state = initialState();
    this.events = [];
    try { mkdirSync(this.dir, { recursive: true }); writeFileSync(this.eventsFile, "", "utf8"); } catch {}
    try { rmSync(this.backupsDir, { recursive: true, force: true }); } catch {}
    this.saveState();
    this.emit("change");
  }

  recentEvents(limit = 100) {
    const n = Math.max(1, Math.min(MAX_EVENTS_MEM, Number(limit) || 100));
    return this.events.slice(-n);
  }

  runs({ limit = 10, full = false } = {}) {
    const n = Math.max(1, Math.min(MAX_RUNS, Number(limit) || 10));
    const list = this.state.runs.slice(-n);
    return {
      currentRunId: this.state.currentRunId,
      runs: full ? list : list.map(runSummary),
    };
  }

  run(id) {
    return this.state.runs.find((r) => r.id === id) || null;
  }

  snapshot() {
    return JSON.parse(JSON.stringify(this.state));
  }

  summary() {
    const cur = this._currentRun();
    return {
      seq: this.state.seq,
      updatedAt: this.state.updatedAt,
      process: this.state.process,
      session: this.state.session,
      queue: this.state.queue,
      currentRunId: this.state.currentRunId,
      currentRun: cur ? runSummary(cur) : null,
      approvals: {
        pending: this.state.approvals.pending,
        historyCount: this.state.approvals.history.length,
      },
      context: this.state.context,
      ui: {
        title: this.state.ui.title,
        status: this.state.ui.status,
        notificationCount: this.state.ui.notifications.length,
        lastNotification: this.state.ui.notifications.slice(-1)[0] || null,
      },
      lastError: this.state.lastError,
      schema: this.state.schema,
      sessionStates: this.sessionStates(),
    };
  }

  /** 每个会话最近一次 Run 的状态（侧栏运行中/待审批/出错徽章、后台任务提示用） */
  sessionStates() {
    const out = {};
    for (const r of this.state.runs || []) {
      const sid = r.sessionId;
      if (!sid) continue;
      const prev = out[sid];
      const started = Number(r.startedAt) || 0;
      if (!prev || started >= prev._startedAt) {
        out[sid] = {
          runId: r.id,
          status: r.status,
          startedAt: r.startedAt || null,
          endedAt: r.endedAt || null,
          error: r.error || null,
          changeCount: Array.isArray(r.changes) ? r.changes.length : 0,
          pendingApprovals: 0,
          _startedAt: started,
        };
      }
    }
    for (const a of this.state.approvals.pending || []) {
      const sid = a.sessionId;
      if (!sid) continue;
      if (!out[sid]) {
        out[sid] = {
          runId: a.runId || null,
          status: "waiting",
          startedAt: a.requestedAt || null,
          endedAt: null,
          error: null,
          changeCount: 0,
          pendingApprovals: 0,
          _startedAt: Number(a.requestedAt) || 0,
        };
      }
      out[sid].pendingApprovals = (out[sid].pendingApprovals || 0) + 1;
      out[sid].status = "waiting";
    }
    for (const v of Object.values(out)) delete v._startedAt;
    return out;
  }

  // ---------------- reducer / state helpers ----------------
  _currentRun() {
    return this.state.runs.find((r) => r.id === this.state.currentRunId) || null;
  }

  _activeRun() {
    const r = this._currentRun();
    return r && ACTIVE_RUN_STATUSES.has(r.status) ? r : null;
  }

  _ensureRun(ev, { agentStart = false } = {}) {
    let run = this._activeRun();
    if (run) {
      if (agentStart) {
        run.agentRuns = (run.agentRuns || 0) + 1;
        run.status = "running";
      }
      return run;
    }
    let id = `run-${ev.seq}`;
    while (this.state.runs.some((r) => r.id === id)) id += "x";
    run = {
      id,
      sessionId: this.state.session.id || null,
      status: "running",
      startedAt: ev.ts,
      endedAt: null,
      cwd: this.state.process.cwd || this.state.session.cwd || null,
      promptPreview: "",
      agentRuns: agentStart ? 1 : 0,
      turns: 0,
      steps: [],
      changes: [],
      checkpoints: [],
      baseline: null,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: 0 },
      error: null,
    };
    this.state.runs.push(run);
    if (this.state.runs.length > MAX_RUNS) this.state.runs.shift();
    this.state.currentRunId = id;
    return run;
  }

  _pushStep(run, step) {
    run.steps.push(step);
    if (run.steps.length > MAX_STEPS_PER_RUN) run.steps.splice(0, run.steps.length - MAX_STEPS_PER_RUN);
    return step;
  }

  _findRunningStep(run, predicate) {
    if (!run) return null;
    for (let i = run.steps.length - 1; i >= 0; i--) {
      const s = run.steps[i];
      if (s.status === "running" && predicate(s)) return s;
    }
    return null;
  }

  _findToolStep(run, toolCallId) {
    if (!run || !toolCallId) return null;
    for (let i = run.steps.length - 1; i >= 0; i--) {
      const s = run.steps[i];
      if (s.kind === "tool" && s.toolCallId === toolCallId) return s;
    }
    return null;
  }

  _expireApprovals(status = "expired") {
    const pending = this.state.approvals.pending;
    if (!pending.length) return;
    for (const t of this._approvalTimers.values()) clearTimeout(t);
    this._approvalTimers.clear();
    const ts = Date.now();
    for (const a of pending) {
      a.status = status;
      a.resolvedAt = ts;
      this.state.approvals.history.push(a);
    }
    this.state.approvals.pending = [];
    if (this.state.approvals.history.length > MAX_UI_HISTORY) {
      this.state.approvals.history.splice(0, this.state.approvals.history.length - MAX_UI_HISTORY);
    }
  }

  _apply(ev, { replay = false } = {}) {
    const { kind, ts } = ev;
    const data = ev.data;
    if (!kind) return;
    if (kind === "process") { this._applyProcess(data || {}, ts); return; }
    if (kind === "session") { this._applySession(data || {}, ts); return; }
    if (kind === "baseline") { this._applyBaseline(data || {}, ts); return; }
    if (kind === "change") { this._applyChange(data || {}, ts); return; }
    if (kind === "model") {
      this.state.session.model = data?.model || null;
      return;
    }
    if (kind === "stats") { this._applyStats(data || {}, ts); return; }
    if (kind === "control") { this._applyControl(data || {}, ts); return; }
    if (kind === "ui_request") { this._applyUiRequest(data || {}, ts); return; }
    if (kind === "ui_response") { this._applyUiResponse(data || {}, ts); return; }
    if (kind === "pi") { this._applyPi(data || {}, ev, ts); return; }
  }

  _applyProcess(data, ts) {
    const p = this.state.process;
    if (data.event === "boot") {
      const active = this._activeRun();
      if (active) {
        active.status = "interrupted";
        active.endedAt = ts;
        active.error = "服务重启，运行中断";
      }
      this._expireApprovals("expired");
      this.state.session.isStreaming = false;
      this.state.session.isCompacting = false;
      Object.assign(p, { pid: data.pid ?? null, cwd: data.cwd ?? p.cwd, alive: false, phase: "booting", bootedAt: ts, readyAt: null, exitedAt: null, lastExit: null });
      return;
    }
    if (data.event === "ready") {
      Object.assign(p, { pid: data.pid ?? p.pid, cwd: data.cwd ?? p.cwd, alive: true, phase: "ready", readyAt: ts, exitedAt: null });
      if (data.cwd) p.cwd = data.cwd;
      return;
    }
    if (data.event === "exit") {
      const active = this._activeRun();
      if (active) {
        active.status = "interrupted";
        active.endedAt = ts;
        active.error = `pi 进程退出 (code=${data.code ?? "?"}, signal=${data.signal ?? "?"})`;
      }
      this._expireApprovals("expired");
      this.state.session.isStreaming = false;
      this.state.session.isCompacting = false;
      Object.assign(p, { alive: false, phase: "exited", exitedAt: ts, lastExit: { code: data.code ?? null, signal: data.signal ?? null, at: ts } });
    }
  }

  _applySession(data, ts) {
    const s = this.state.session;
    const prevSessionId = s.id;
    s.id = data.id ?? null;
    s.file = data.file ?? null;
    s.name = data.name ?? null;
    s.model = data.model ?? null;
    s.thinkingLevel = data.thinkingLevel ?? null;
    s.isStreaming = !!data.isStreaming;
    s.isCompacting = !!data.isCompacting;
    s.messageCount = data.messageCount ?? s.messageCount;
    s.pendingMessageCount = data.pendingMessageCount ?? s.pendingMessageCount;
    s.cwd = this.state.process.cwd || s.cwd;
    s.updatedAt = ts;
    const cur = this._currentRun();
    const curSid = cur?.sessionId || null;
    if (cur && !curSid && s.id) cur.sessionId = s.id;
    // 新会话 / 切换到其它会话：旧会话的 Run（包括已中断/失败）不再算当前 Run
    if (s.id && prevSessionId && s.id !== prevSessionId) {
      if (cur && (!curSid || curSid !== s.id)) this.state.currentRunId = null;
    }
  }

  _applyStats(data, ts) {
    const c = this.state.context;
    c.tokens = data.tokens ?? c.tokens;
    c.contextWindow = data.contextWindow ?? c.contextWindow;
    c.percent = data.percent ?? c.percent;
    c.totalMessages = data.totalMessages ?? c.totalMessages;
    c.userMessages = data.userMessages ?? c.userMessages;
    c.assistantMessages = data.assistantMessages ?? c.assistantMessages;
    c.toolCalls = data.toolCalls ?? c.toolCalls;
    c.toolResults = data.toolResults ?? c.toolResults;
    c.sessionTokens = data.sessionTokens ?? c.sessionTokens;
    c.cost = data.cost ?? c.cost;
    c.updatedAt = ts;
  }

  _applyControl(data, ts) {
    const entry = {
      command: data.command || null,
      payload: data.payload || {},
      ok: data.ok !== false,
      error: data.error || null,
      note: data.note || null,
      at: ts,
    };
    this.state.control.last = entry;
    this.state.control.history.push(entry);
    if (this.state.control.history.length > 20) this.state.control.history.shift();
  }

  _applyUiRequest(rec, ts) {
    const method = rec.method;
    if (method === "notify") {
      this.state.ui.notifications.push({
        message: truncate(rec.message || "", 400),
        notifyType: rec.notifyType || "info",
        at: ts,
      });
      if (this.state.ui.notifications.length > 20) this.state.ui.notifications.shift();
      return;
    }
    if (method === "setStatus") {
      if (rec.statusText === undefined || rec.statusText === null) delete this.state.ui.status[rec.statusKey];
      else this.state.ui.status[rec.statusKey] = truncate(rec.statusText, 300);
      return;
    }
    if (method === "setWidget") {
      if (!rec.widgetLines || !rec.widgetLines.length) delete this.state.ui.widgets[rec.widgetKey];
      else this.state.ui.widgets[rec.widgetKey] = rec.widgetLines.slice(0, 20).map((l) => truncate(l, 300));
      return;
    }
    if (method === "setTitle") {
      this.state.ui.title = rec.title ?? null;
      return;
    }
    if (method === "set_editor_text") {
      this.state.ui.editorText = truncate(rec.text || "", 1000);
      return;
    }
    // 需要回包的弹窗：select / confirm / input / editor
    if (!["select", "confirm", "input", "editor"].includes(method)) return;
    const run = this._activeRun();
    const derived = this._approvalMeta(rec, ts);
    const cwd = rec.cwd ?? derived?.cwd ?? null;
    const approvalKey = rec.approvalKey || derived?.approvalKey || approvalKeyFor({ cwd, method, title: rec.title || "", message: rec.message || "" });
    const timeout = Number(rec.timeout);
    const expiresAt = Number.isFinite(Number(rec.expiresAt)) && Number(rec.expiresAt) > 0
      ? Number(rec.expiresAt)
      : (Number.isFinite(timeout) && timeout > 0 ? ts + timeout : null);
    const item = {
      id: rec.id,
      runId: run ? run.id : null,
      sessionId: this.state.session.id || null,
      approvalKey,
      cwd,
      project: cwd ? basename(cwd) : null,
      method,
      title: truncate(rec.title || "", 300),
      message: truncate(rec.message || "", 600),
      options: Array.isArray(rec.options) ? rec.options.map((o) => truncate(String(o), 200)) : null,
      placeholder: rec.placeholder ?? null,
      prefill: rec.prefill !== undefined ? truncate(String(rec.prefill), 1000) : null,
      timeout: rec.timeout ?? null,
      expiresAt,
      policy: matchPolicy({ cwd, approvalKey }),
      status: "pending",
      requestedAt: ts,
      resolvedAt: null,
      response: null,
    };
    this.state.approvals.pending = this.state.approvals.pending.filter((a) => a.id !== item.id);
    this.state.approvals.pending.push(item);
    if (run) run.status = "waiting";
    this._scheduleApprovalExpiry(item);
  }

  _scheduleApprovalExpiry(item) {
    if (!item || item.id == null) return;
    const prev = this._approvalTimers.get(item.id);
    if (prev) clearTimeout(prev);
    if (!item.expiresAt) return;
    const delay = Math.max(0, Number(item.expiresAt) - Date.now());
    if (delay > 24 * 60 * 60 * 1000) return;
    const timer = setTimeout(() => {
      this._approvalTimers.delete(item.id);
      if (!this.state.approvals.pending.some((a) => a.id === item.id)) return;
      // pi 侧到时会自动用默认值回包；本地把记录标成 expired，避免待审批计数一直挂着
      this._record("ui_response", { id: String(item.id), payload: { expired: true } });
    }, delay);
    timer.unref?.();
    this._approvalTimers.set(item.id, timer);
  }

  _applyUiResponse(data, ts) {
    const id = data.id;
    const payload = data.payload || {};
    const timer = this._approvalTimers.get(id);
    if (timer) clearTimeout(timer);
    this._approvalTimers.delete(id);
    const idx = this.state.approvals.pending.findIndex((a) => a.id === id);
    if (idx < 0) return;
    const [a] = this.state.approvals.pending.splice(idx, 1);
    a.status = payload.expired ? "expired" : payload.cancelled ? "cancelled" : "answered";
    a.resolvedAt = ts;
    a.response = payload;
    this.state.approvals.history.push(a);
    if (this.state.approvals.history.length > MAX_UI_HISTORY) this.state.approvals.history.shift();
    const run = a.runId ? this.state.runs.find((r) => r.id === a.runId) : null;
    if (run && run.status === "waiting" && !this.state.approvals.pending.some((p) => p.runId === run.id)) {
      run.status = "running";
    }
  }

  /** 策略文件变化后刷新待审批项的命中提示（仅提示，不自动回包） */
  refreshApprovalPolicies() {
    let changed = false;
    for (const a of this.state.approvals.pending || []) {
      const next = matchPolicy({ cwd: a.cwd, approvalKey: a.approvalKey });
      if (JSON.stringify(next) !== JSON.stringify(a.policy || null)) {
        a.policy = next;
        changed = true;
      }
    }
    if (changed) {
      this._scheduleSave();
      this._emitChange({ seq: this.state.seq, ts: Date.now(), kind: "permissions", data: {} });
    }
    return changed;
  }

  approvalsSnapshot() {
    return {
      pending: this.state.approvals.pending,
      history: this.state.approvals.history,
      updatedAt: this.state.updatedAt,
    };
  }

  /** 给 Windows 托盘 / 原生通知轮询的轻量摘要 */
  brief() {
    const pending = this.state.approvals.pending || [];
    const cur = this._currentRun();
    return {
      seq: this.state.seq,
      updatedAt: this.state.updatedAt,
      pendingApprovals: pending.length,
      approvalTitles: pending.slice(0, 3).map((a) => a.title || a.message || a.method),
      run: cur ? {
        id: cur.id,
        status: cur.status,
        endedAt: cur.endedAt,
        error: cur.error || null,
        promptPreview: cur.promptPreview || "",
      } : null,
      session: { id: this.state.session.id || null, file: this.state.session.file || null },
      process: { alive: !!this.state.process.alive, phase: this.state.process.phase || null },
    };
  }

  _applyPi(rec, ev, ts) {
    const type = rec?.type;
    if (!type) return;
    if (type === "message_update") {
      this._applyMessageUpdate(rec, ts);
      return;
    }
    if (type === "tool_execution_update") {
      const run = this._activeRun();
      const step = this._findToolStep(run, rec.toolCallId);
      if (step) {
        const text = contentText(rec.partialResult?.content);
        if (text) step.progressPreview = truncate(text, 500);
      }
      return;
    }

    const run = () => this._ensureRun(ev);
    switch (type) {
      case "agent_start": {
        const r = this._ensureRun(ev, { agentStart: true });
        r.status = "running";
        if (r.endedAt) r.endedAt = null;
        // 新一轮/自动重试开始：清掉上一轮的错误，避免重试成功后仍被误判 failed
        r.error = null;
        this.state.lastError = null;
        this.state.session.isStreaming = true;
        break;
      }
      case "turn_start": {
        run();
        break;
      }
      case "message_start": {
        const msg = rec.message || {};
        if (msg.role === "user") {
          const r = run();
          this._pushStep(r, {
            id: `step-${ev.seq}-u`,
            kind: "message",
            role: "user",
            status: "running",
            startedAt: ts,
            endedAt: null,
            text: contentText(msg.content),
            images: countImages(msg.content),
            messageTimestamp: msg.timestamp ?? null,
          });
        } else if (msg.role === "assistant") {
          const r = run();
          this._pushStep(r, {
            id: `step-${ev.seq}-a`,
            kind: "message",
            role: "assistant",
            status: "running",
            startedAt: ts,
            endedAt: null,
            text: "",
            thinking: "",
            toolCalls: [],
            model: msg.model || null,
            provider: msg.provider || null,
            usage: null,
            stopReason: null,
            error: null,
            messageTimestamp: msg.timestamp ?? null,
          });
        }
        break;
      }
      case "message_end": {
        const msg = rec.message || {};
        const r = run();
        if (msg.role === "user") {
          const step = this._findRunningStep(r, (s) => s.kind === "message" && s.role === "user");
          const text = contentText(msg.content);
          if (step) {
            step.text = text;
            step.images = countImages(msg.content);
            step.status = "done";
            step.endedAt = ts;
          }
          if (!r.promptPreview) r.promptPreview = truncate(text.replace(/\s+/g, " "), 400);
        } else if (msg.role === "assistant") {
          const step = this._findRunningStep(r, (s) => s.kind === "message" && s.role === "assistant")
            || this._pushStep(r, {
              id: `step-${ev.seq}-a`, kind: "message", role: "assistant", status: "running",
              startedAt: ts, endedAt: null, text: "", thinking: "", toolCalls: [],
            });
          const blocks = Array.isArray(msg.content) ? msg.content : [];
          const text = blocks.filter((b) => b?.type === "text").map((b) => b.text || "").join("");
          const thinking = blocks.filter((b) => b?.type === "thinking").map((b) => b.thinking || "").join("");
          const toolCalls = blocks.filter((b) => b?.type === "toolCall").map((b) => ({
            id: b.id || null,
            name: b.name || null,
            argsPreview: argsPreviewOf(b.arguments),
          }));
          step.text = truncate(text, MAX_TEXT);
          step.thinking = truncate(thinking, MAX_TEXT);
          step.toolCalls = toolCalls;
          step.model = msg.model || step.model || null;
          step.provider = msg.provider || step.provider || null;
          step.usage = usageSummary(msg.usage);
          step.stopReason = msg.stopReason || null;
          step.error = msg.errorMessage || null;
          step.status = msg.stopReason === "error" ? "failed" : "done";
          step.endedAt = ts;
          if (msg.stopReason === "error") {
            // 仅记录最近一次尝试错误；自动重试成功时会在 agent_start / 成功 message_end 清掉
            r.error = truncate(msg.errorMessage || "模型调用失败", 400);
          } else {
            r.error = null;
          }
          if (msg.usage) addUsage(r.usage, msg.usage);
          // 用最新容量更新一下上下文估算（精确值仍以 get_session_stats 为准）
          if (msg.usage) {
            const u = msg.usage;
            const est = (Number(u.input) || 0) + (Number(u.cacheRead) || 0) + (Number(u.cacheWrite) || 0);
            if (est > 0) this.state.context.tokens = est;
          }
        } else if (msg.role === "toolResult") {
          const step = this._findToolStep(r, msg.toolCallId);
          const text = contentText(msg.content);
          const isError = !!msg.isError;
          if (step) {
            if (!step.resultPreview && text) step.resultPreview = truncate(text, 500);
            step.isError = isError;
            if (isError) step.status = "failed";
            if (step.status === "running") {
              step.status = isError ? "failed" : "done";
              step.endedAt = ts;
            }
          } else if (msg.toolCallId) {
            this._pushStep(r, {
              id: `step-${ev.seq}-t`,
              kind: "tool",
              toolCallId: msg.toolCallId,
              toolName: msg.toolName || "unknown",
              argsPreview: "",
              targetPath: null,
              progressPreview: "",
              resultPreview: truncate(text, 500),
              isError,
              status: isError ? "failed" : "done",
              startedAt: ts,
              endedAt: ts,
              durationMs: null,
            });
          }
          if (msg.usage) addUsage(r.usage, msg.usage);
        }
        break;
      }
      case "turn_end": {
        const r = run();
        r.turns++;
        break;
      }
      case "agent_end": {
        const r = run();
        r.lastAgentEndAt = ts;
        if (rec.willRetry) {
          r.status = "retrying";
          // 自动重试期间按进行中处理，不把可恢复错误记成整轮失败
          r.error = null;
        }
        break;
      }
      case "agent_settled": {
        const r = run();
        if (rec.aborted) {
          r.status = "aborted";
          r.error = null; // 用户主动中止不是错误
        } else if (r.error) {
          r.status = "failed";
          this.state.lastError = { message: r.error, at: ts };
        } else {
          r.status = "done";
          this.state.lastError = null;
        }
        r.endedAt = ts;
        r.lastAgentEndAt = ts;
        this.state.session.isStreaming = false;
        break;
      }
      case "tool_execution_start": {
        const r = run();
        const targetPath = targetPathOf(rec.args);
        this._pushStep(r, {
          id: `step-${ev.seq}-t`,
          kind: "tool",
          toolCallId: rec.toolCallId || null,
          toolName: rec.toolName || "unknown",
          targetPath,
          argsPreview: argsPreviewOf(rec.args),
          progressPreview: "",
          resultPreview: "",
          isError: false,
          status: "running",
          startedAt: ts,
          endedAt: null,
          durationMs: null,
        });
        break;
      }
      case "tool_execution_end": {
        const r = run();
        let step = this._findToolStep(r, rec.toolCallId);
        if (!step) {
          step = this._pushStep(r, {
            id: `step-${ev.seq}-t`,
            kind: "tool",
            toolCallId: rec.toolCallId || null,
            toolName: rec.toolName || "unknown",
            targetPath: null,
            argsPreview: "",
            progressPreview: "",
            resultPreview: "",
            isError: false,
            status: "running",
            startedAt: ts,
            endedAt: null,
            durationMs: null,
          });
        }
        step.status = rec.isError ? "failed" : "done";
        step.isError = !!rec.isError;
        step.endedAt = ts;
        step.durationMs = Number.isFinite(rec.durationMs) ? rec.durationMs : (ts - (step.startedAt || ts));
        step.resultPreview = truncate(contentText(rec.result?.content) || step.resultPreview || "", 500);
        const toolName = rec.toolName || step.toolName;
        if (targetPathOf(rec.args) && !step.targetPath) step.targetPath = targetPathOf(rec.args);
        if (isFileChangeTool(toolName) && step.targetPath) {
          if (!Array.isArray(r.changes)) r.changes = [];
          const cwd = r.cwd || this.state.process.cwd || this.state.session.cwd || process.cwd();
          const rawTarget = step.targetPath;
          const abs = isAbsolute(rawTarget) ? resolve(rawTarget) : resolve(cwd, rawTarget);
          const existing = r.changes.find((c) => c && c.path === abs);
          if (!existing) {
            const kind = changeKindForTool(toolName, false);
            this._upsertChangeRaw(r, {
              id: changeIdForPath(abs),
              path: abs,
              relPath: relPathOf(cwd, abs),
              kind,
              toolName,
              toolCallId: rec.toolCallId || null,
              stepId: step.id,
              at: ts,
              status: "pending",
              diff: null,
              checkpoint: null,
              reviewedAt: null,
              afterHash: null,
              afterExists: null,
              afterSize: null,
              diffAt: null,
              error: null,
            });
          } else {
            this._upsertChangeRaw(r, {
              path: abs,
              toolName: toolName || existing.toolName,
              toolCallId: rec.toolCallId || existing.toolCallId || null,
              stepId: step.id,
              at: ts,
            });
          }
        }
        break;
      }
      case "queue_update": {
        this.state.queue = {
          steering: queuePreview(rec.steering),
          followUp: queuePreview(rec.followUp),
        };
        break;
      }
      case "session_info_changed": {
        this.state.session.name = rec.name ?? null;
        break;
      }
      case "thinking_level_changed": {
        this.state.session.thinkingLevel = rec.level ?? null;
        break;
      }
      case "compaction_start": {
        const r = run();
        this.state.session.isCompacting = true;
        this._pushStep(r, {
          id: `step-${ev.seq}-c`,
          kind: "compaction",
          status: "running",
          reason: rec.reason || null,
          startedAt: ts,
          endedAt: null,
          tokensBefore: null,
          tokensAfter: null,
          error: null,
        });
        break;
      }
      case "compaction_end": {
        const r = run();
        this.state.session.isCompacting = false;
        const step = this._findRunningStep(r, (s) => s.kind === "compaction")
          || this._pushStep(r, { id: `step-${ev.seq}-c`, kind: "compaction", status: "running", startedAt: ts });
        const res = rec.result || null;
        step.status = rec.aborted ? "aborted" : res ? "done" : "failed";
        step.endedAt = ts;
        step.tokensBefore = res?.tokensBefore ?? null;
        step.tokensAfter = res?.estimatedTokensAfter ?? null;
        step.error = rec.errorMessage || null;
        if (res?.estimatedTokensAfter !== undefined) this.state.context.tokens = res.estimatedTokensAfter;
        break;
      }
      case "auto_retry_start": {
        const r = run();
        r.status = "retrying";
        this._pushStep(r, {
          id: `step-${ev.seq}-r`,
          kind: "retry",
          source: "assistant",
          status: "running",
          attempt: rec.attempt ?? null,
          maxAttempts: rec.maxAttempts ?? null,
          delayMs: rec.delayMs ?? null,
          errorMessage: rec.errorMessage || null,
          startedAt: ts,
          endedAt: null,
        });
        break;
      }
      case "auto_retry_end": {
        const r = run();
        const step = this._findRunningStep(r, (s) => s.kind === "retry");
        if (step) {
          step.status = rec.success ? "done" : "failed";
          step.endedAt = ts;
          if (rec.finalError) step.errorMessage = rec.finalError;
        }
        if (!rec.success && rec.finalError) r.error = truncate(rec.finalError, 400);
        if (rec.success) r.status = "running";
        break;
      }
      case "summarization_retry_scheduled": {
        const r = run();
        this._pushStep(r, {
          id: `step-${ev.seq}-r`,
          kind: "retry",
          source: "summarization",
          status: "running",
          attempt: rec.attempt ?? null,
          maxAttempts: rec.maxAttempts ?? null,
          delayMs: rec.delayMs ?? null,
          errorMessage: rec.errorMessage || null,
          startedAt: ts,
          endedAt: null,
        });
        break;
      }
      case "summarization_retry_finished": {
        const r = this._activeRun();
        const step = r && this._findRunningStep(r, (s) => s.kind === "retry" && s.source === "summarization");
        if (step) { step.status = "done"; step.endedAt = ts; }
        break;
      }
      case "extension_error": {
        this.state.lastError = {
          message: truncate(rec.error || "extension error", 400),
          extensionPath: rec.extensionPath || null,
          event: rec.event || null,
          at: ts,
        };
        const r = this._activeRun();
        if (r) {
          this._pushStep(r, {
            id: `step-${ev.seq}-e`,
            kind: "error",
            status: "failed",
            message: this.state.lastError.message,
            extensionPath: rec.extensionPath || null,
            event: rec.event || null,
            startedAt: ts,
            endedAt: ts,
          });
        }
        break;
      }
      default:
        // entry_appended / bash_execution_update / 未来新增事件：保留在事件日志里，状态暂不处理
        break;
    }
  }

  _applyBaseline(data, _ts) {
    const run = this.state.runs.find((r) => r.id === data.runId);
    if (!run) return;
    run.baseline = data.baseline || null;
  }

  _applyChange(data, _ts) {
    const run = this.state.runs.find((r) => r.id === data.runId);
    if (!run) return;
    if (!Array.isArray(run.changes)) run.changes = [];
    if (!Array.isArray(run.checkpoints)) run.checkpoints = [];
    for (const cp of data.checkpoints || []) {
      if (!cp || !cp.path) continue;
      const i = run.checkpoints.findIndex((x) => x.path === cp.path);
      if (i >= 0) run.checkpoints[i] = { ...run.checkpoints[i], ...cp };
      else run.checkpoints.push(cp);
    }
    for (const ch of data.changes || []) {
      if (!ch || !ch.path) continue;
      this._upsertChangeRaw(run, ch);
    }
  }

  _upsertChangeRaw(run, partial) {
    if (!Array.isArray(run.changes)) run.changes = [];
    const i = run.changes.findIndex((c) => c && c.path === partial.path);
    if (i < 0) {
      run.changes.push({
        id: partial.id || changeIdForPath(partial.path),
        path: partial.path,
        relPath: partial.relPath ?? relPathOf(run.cwd || this.state.process.cwd || process.cwd(), partial.path),
        kind: partial.kind || "edit",
        toolName: partial.toolName ?? null,
        toolCallId: partial.toolCallId ?? null,
        stepId: partial.stepId ?? null,
        at: partial.at ?? 0,
        status: partial.status || "pending",
        diff: partial.diff ?? null,
        checkpoint: partial.checkpoint ?? null,
        reviewedAt: partial.reviewedAt ?? null,
        afterHash: partial.afterHash ?? null,
        afterExists: partial.afterExists ?? null,
        afterSize: partial.afterSize ?? null,
        diffAt: partial.diffAt ?? null,
        error: partial.error ?? null,
      });
      if (run.changes.length > MAX_RECENT_CHANGES) run.changes.shift();
      return;
    }
    const cur = run.changes[i];
    for (const [k, v] of Object.entries(partial)) {
      if (v !== undefined) cur[k] = v;
    }
  }

  /** 工具执行前记录目标文件的检查点（备份 + 检查点事件），同一 Run 同一路径只备份首次 */
  _captureCheckpointForTool(run, rec) {
    const raw = targetPathOf(rec.args);
    if (!raw) return;
    const cwd = run.cwd || this.state.process.cwd || this.state.session.cwd || process.cwd();
    const abs = isAbsolute(raw) ? resolve(raw) : resolve(cwd, raw);
    if (!Array.isArray(run.checkpoints)) run.checkpoints = [];
    if (!Array.isArray(run.changes)) run.changes = [];
    const existingCp = run.checkpoints.find((c) => c.path === abs);
    const isNewCp = !existingCp;
    const cp = existingCp || createCheckpoint({
      backupDir: join(this.backupsDir, run.id),
      path: abs,
      relPath: relPathOf(cwd, abs),
      maxBytes: MAX_BACKUP_BYTES,
      now: Date.now(),
    });
    const step = this._findToolStep(run, rec.toolCallId);
    const existing = run.changes.find((c) => c.path === abs);
    const now = Date.now();
    const partial = {
      id: existing?.id || changeIdForPath(abs),
      path: abs,
      relPath: cp.relPath || relPathOf(cwd, abs),
      kind: changeKindForTool(rec.toolName, cp.existed),
      toolName: rec.toolName || "unknown",
      toolCallId: rec.toolCallId || null,
      stepId: step?.id || existing?.stepId || null,
      at: now,
      status: "pending",
      diff: null,
      checkpoint: cp.id || checkpointIdForPath(abs),
      reviewedAt: null,
      afterHash: null,
      afterExists: null,
      afterSize: null,
      diffAt: null,
      error: null,
    };
    const data = { runId: run.id, changes: [partial], at: now };
    if (isNewCp) data.checkpoints = [cp];
    this._record("change", data);
  }

  _scheduleDiff(runId, delay = 80) {
    if (!runId) return;
    const prev = this._diffTimers.get(runId);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this._diffTimers.delete(runId);
      try {
        this._collectRunDiffs(runId);
      } catch (e) {
        this.state.lastError = { message: `diff 采集失败: ${e?.message || e}`, at: Date.now() };
        this._scheduleSave();
      }
    }, Math.max(0, Number(delay) || 0));
    timer.unref?.();
    this._diffTimers.set(runId, timer);
  }

  _collectDiffUpdates(run, changes) {
    const cwd = run.cwd || this.state.process.cwd || this.state.session.cwd || process.cwd();
    const cps = new Map((run.checkpoints || []).map((cp) => [cp.path, cp]));
    const updates = [];
    for (const ch of changes || []) {
      if (!ch || !ch.path) continue;
      let res;
      try {
        res = collectChangeDiff({
          cwd,
          change: ch,
          checkpoint: cps.get(ch.path) || null,
          baseline: run.baseline || null,
          maxFileBytes: MAX_BACKUP_BYTES,
          maxDiffBytes: MAX_CHANGE_DIFF_BYTES,
        });
      } catch (e) {
        const msg = String(e?.message || e);
        res = {
          diff: { unified: "", additions: 0, deletions: 0, truncated: false, binary: false, tooLarge: false, error: msg, source: "error" },
          afterHash: null,
          afterExists: null,
          afterSize: null,
          diffAt: Date.now(),
          error: msg,
        };
      }
      updates.push({ id: ch.id, path: ch.path, relPath: ch.relPath, ...res });
    }
    return updates;
  }

  _collectRunDiffs(runId, { force = false, onlyPath = null } = {}) {
    const run = this.run(runId);
    if (!run) return [];
    const targets = (run.changes || []).filter((ch) => {
      if (!ch || !ch.path) return false;
      if (onlyPath && ch.path !== onlyPath) return false;
      if (ch.status === "rolled-back") return false;
      if (force) return true;
      return ch.status === "pending" && !ch.diffAt;
    });
    if (!targets.length) return [];
    const updates = this._collectDiffUpdates(run, targets);
    if (updates.length) this._record("change", { runId, changes: updates, at: Date.now() });
    return updates;
  }

  _findChange(run, path) {
    if (!run || !path) return null;
    const raw = String(path);
    const cwd = run.cwd || this.state.process.cwd || this.state.session.cwd || process.cwd();
    const abs = isAbsolute(raw) ? resolve(raw) : resolve(cwd, raw);
    for (const ch of run.changes || []) {
      if (!ch) continue;
      if (ch.path === raw || ch.path === abs || ch.relPath === raw || ch.id === raw) return ch;
    }
    return null;
  }

  /** GET changes：改动列表 + 检查点 */
  runChanges(runId) {
    const run = this.run(runId);
    if (!run) return null;
    const hasBash = (run.steps || []).some((s) => s && s.kind === "tool" && /^(bash|shell|exec)$/i.test(s.toolName || ""));
    return {
      runId: run.id,
      changes: run.changes || [],
      checkpoints: run.checkpoints || [],
      run: runSummary(run),
      baseline: run.baseline || null,
      hasBash,
    };
  }

  /** GET diff：必要时同步采集一次 diff */
  runDiff(runId, path) {
    const run = this.run(runId);
    if (!run) return null;
    const ch = this._findChange(run, path);
    if (!ch) return { error: "change-not-found" };
    if (!ch.diffAt || ch.afterHash === undefined || ch.afterExists === undefined) {
      this._collectRunDiffs(runId, { force: true, onlyPath: ch.path });
    }
    const latestRun = this.run(runId);
    const latest = this._findChange(latestRun, ch.path);
    if (!latest) return { error: "change-not-found" };
    const d = latest.diff || {};
    return {
      path: latest.path,
      relPath: latest.relPath,
      diff: d.unified || "",
      unified: d.unified || "",
      additions: d.additions || 0,
      deletions: d.deletions || 0,
      binary: !!d.binary,
      truncated: !!d.truncated,
      tooLarge: !!d.tooLarge,
      status: latest.status,
      error: d.error || latest.error || null,
    };
  }

  /** diff.patch：纯文本 unified diff（可指定单个文件） */
  runDiffPatch(runId, path = null) {
    const run = this.run(runId);
    if (!run) return null;
    let targets = run.changes || [];
    if (path) {
      const ch = this._findChange(run, path);
      if (!ch) return { error: "change-not-found" };
      targets = [ch];
    }
    const chunks = [];
    for (const ch of targets) {
      const d = ch.diff;
      if (d && d.unified) chunks.push(d.unified.endsWith("\n") ? d.unified : d.unified + "\n");
      else {
        const reason = !d ? "尚未采集 diff" : d.binary ? "二进制文件，需手动处理" : d.tooLarge ? "文件过大，需手动处理" : d.error || "无差异";
        chunks.push(`# ${ch.relPath || ch.path}: ${reason}\n`);
      }
    }
    return { text: chunks.join(""), run };
  }

  /** 接受改动（path 省略 = 该 Run 全部接受） */
  acceptChanges(runId, path = null) {
    const run = this.run(runId);
    if (!run) return { ok: false, status: 404, error: "run 不存在" };
    let targets;
    if (path) {
      const ch = this._findChange(run, path);
      if (!ch) return { ok: false, status: 404, error: "该 Run 中没有这个文件改动" };
      targets = [ch];
    } else {
      targets = [...(run.changes || [])];
    }
    const now = Date.now();
    const accepted = [];
    const updates = [];
    for (const ch of targets) {
      if (!ch || !ch.path) continue;
      if (ch.status === "rolled-back") continue;
      if (ch.status !== "accepted") updates.push({ path: ch.path, status: "accepted", reviewedAt: now });
      accepted.push(ch.path);
    }
    if (updates.length) {
      this._record("change", { runId, changes: updates, action: "accept", at: now });
    }
    return { ok: true, run: this.run(runId), accepted };
  }

  /** 回滚改动（path 省略 = 该 Run 全部回滚；stale 需 force 才覆盖） */
  rollbackChanges(runId, path = null, { force = false } = {}) {
    const run = this.run(runId);
    if (!run) return { ok: false, status: 404, error: "run 不存在" };
    let targets;
    if (path) {
      const ch = this._findChange(run, path);
      if (!ch) return { ok: false, status: 404, error: "该 Run 中没有这个文件改动" };
      targets = [ch];
    } else {
      targets = [...(run.changes || [])].filter((c) => c && c.status !== "rolled-back");
    }
    const now = Date.now();

    // 补齐缺失的 diff / 运行后指纹，用于 stale 校验
    const needDiff = targets.filter((ch) => ch && ch.path && ch.status !== "rolled-back" && (!ch.diffAt || ch.afterHash === undefined || ch.afterExists === undefined));
    if (needDiff.length) {
      const updates = this._collectDiffUpdates(run, needDiff);
      if (updates.length) this._record("change", { runId, changes: updates, at: Date.now() });
    }

    const cwd = run.cwd || this.state.process.cwd || this.state.session.cwd || process.cwd();
    const cps = new Map((run.checkpoints || []).map((cp) => [cp.path, cp]));
    const backupDir = join(this.backupsDir, run.id);
    const rolledBack = [];
    const skipped = [];
    const changeUpdates = [];
    let staleBlocked = 0;

    for (const ch of targets) {
      if (!ch || !ch.path) continue;
      const relPath = ch.relPath || relPathOf(cwd, ch.path);
      const skip = (reason, extra = {}) => skipped.push({ path: ch.path, relPath, reason, ...extra });

      if (ch.status === "rolled-back") { skip("already-rolled-back"); continue; }
      const cp = cps.get(ch.path) || null;
      if (!cp) { skip("no-checkpoint"); continue; }
      if (cp.binary) { skip("binary"); continue; }
      if (cp.tooLarge) { skip("too-large"); continue; }
      if (cp.error) { skip("checkpoint-error", { error: cp.error }); continue; }
      if (cp.existed && (!cp.backupFile || !existsSync(cp.backupFile))) { skip("no-backup"); continue; }

      const cur = probeFile(ch.path, { maxBytes: MAX_BACKUP_BYTES });
      if (cur.error === "is-directory" || cur.error === "not-regular-file") { skip("is-directory"); continue; }
      if (cur.exists && !cur.isFile) { skip("is-directory"); continue; }
      if (cur.tooLarge || ch.diff?.tooLarge) { skip("too-large"); continue; }
      if (cur.binary) { skip("binary"); continue; }

      const curExists = !!cur.isFile;
      let stale = false;
      if (ch.afterExists == null) stale = true;
      else if (curExists !== !!ch.afterExists) stale = true;
      else if (curExists && ch.afterExists) {
        if (!ch.afterHash || !cur.hash) stale = true;
        else if (cur.hash !== ch.afterHash) stale = true;
      }

      if (stale && !force) {
        staleBlocked++;
        changeUpdates.push({ path: ch.path, status: "stale" });
        skip("stale", { afterHash: ch.afterHash || null, currentHash: cur.hash || null });
        continue;
      }

      try {
        const rb = backupCurrentForRollback({ backupDir, targetPath: ch.path, now: Date.now() });
        const res = restoreCheckpoint({ checkpoint: cp, targetPath: ch.path, backupDir, now: Date.now() });
        if (!res.ok) {
          skip(res.reason || "error", res.error ? { error: res.error } : {});
          continue;
        }
        rolledBack.push({
          path: ch.path,
          relPath,
          kind: ch.kind,
          restored: res.restored,
          backupFile: cp.backupFile || null,
          rollbackBackup: rb.file || null,
          rollbackBackupError: rb.error || null,
          forced: !!(stale && force),
        });
        changeUpdates.push({ path: ch.path, status: "rolled-back", reviewedAt: Date.now() });
      } catch (e) {
        skip("error", { error: String(e?.message || e) });
      }
    }

    if (changeUpdates.length) {
      this._record("change", {
        runId,
        changes: changeUpdates,
        action: "rollback",
        rolledBack: rolledBack.map((r) => r.path),
        skipped: skipped.map((s) => ({ path: s.path, reason: s.reason })),
        at: Date.now(),
      });
    }
    return {
      ok: skipped.length === 0,
      run: this.run(runId),
      rolledBack,
      skipped,
      stale: staleBlocked > 0,
    };
  }

  _applyMessageUpdate(rec, ts) {
    const run = this._activeRun();
    if (!run) return;
    const step = this._findRunningStep(run, (s) => s.kind === "message" && s.role === "assistant");
    if (!step) return;
    const evt = rec.assistantMessageEvent || {};
    if (evt.type === "text_delta") {
      step.text = truncate((step.text || "") + (evt.delta || ""), MAX_TEXT);
    } else if (evt.type === "thinking_delta") {
      step.thinking = truncate((step.thinking || "") + (evt.delta || ""), MAX_TEXT);
    } else if (evt.type === "error") {
      step.error = truncate(evt.error || evt.reason || "stream error", 400);
    }
    if (rec.usage) step.usage = usageSummary(rec.usage);
  }
}

function summarizeUiResponse(payload) {
  const out = {};
  if (payload.cancelled) out.cancelled = true;
  if (payload.value !== undefined) out.value = truncate(String(payload.value), 500);
  if (payload.confirmed !== undefined) out.confirmed = !!payload.confirmed;
  return out;
}

function runSummary(r) {
  if (!r) return null;
  const last = r.steps.length ? r.steps[r.steps.length - 1] : null;
  return {
    id: r.id,
    sessionId: r.sessionId,
    status: r.status,
    startedAt: r.startedAt,
    endedAt: r.endedAt,
    promptPreview: r.promptPreview,
    agentRuns: r.agentRuns,
    turns: r.turns,
    stepCount: r.steps.length,
    toolCount: r.steps.filter((s) => s.kind === "tool").length,
    changeCount: r.changes.length,
    usage: r.usage,
    error: r.error,
    lastStep: last ? {
      kind: last.kind || null,
      role: last.role || null,
      toolName: last.toolName || null,
      targetPath: last.targetPath || null,
      status: last.status || null,
      startedAt: last.startedAt || null,
    } : null,
  };
}
