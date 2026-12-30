/**
 * pi RPC 客户端 —— 用 JSONL 协议驱动 `pi --mode rpc` 子进程。
 *
 * 协议要点（docs/rpc.md / docs/json.md）：
 *  - stdin 写命令，每行一个 JSON 对象；可选 id，响应带同一个 id
 *  - stdout 只输出协议记录：response / 会话事件 / extension_ui_request
 *  - 必须按 \n 切分（不能用 readline，它还会按 U+2028/U+2029 切）
 */
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { StringDecoder } from "node:string_decoder";

export class PiSession extends EventEmitter {
  #proc = null;
  #decoder = new StringDecoder("utf8");
  #buf = "";
  #seq = 0;
  #pending = new Map();
  #started = false;
  #stopping = false;
  #startTimeoutMs = 15000;

  constructor({ cwd = process.cwd(), piPath = "pi", args = [], env = {}, sessionPath = "", startTimeoutMs = 15000 } = {}) {
    super();
    this.cwd = cwd;
    this.piPath = piPath;
    const base = [...args];
    if (sessionPath && !base.includes("--session")) base.push("--session", sessionPath);
    this.baseArgs = base;
    this.sessionPath = sessionPath || "";
    this.extraEnv = env;
    this.alive = false;
    this.uiRequests = new Map(); // id -> request，等前端回 extension_ui_response
    this.#startTimeoutMs = startTimeoutMs;
  }

  get pid() { return this.#proc?.pid || null; }

  async start() {
    if (this.#started) return this;
    this.#started = true;

    const args = ["--mode", "rpc", ...this.baseArgs];
    this.#proc = spawn(this.piPath, args, {
      cwd: this.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1", ...this.extraEnv },
    });

    this.#proc.stdout.on("data", (chunk) => this.#onData(chunk));
    this.#proc.stderr.on("data", (chunk) => {
      const text = chunk.toString("utf8").trim();
      if (text) this.emit("stderr", text);
    });
    if (this.#proc.stdin) {
      // 子进程挂掉/关闭管道后再写 stdin 会抛 EPIPE；必须兜住，否则整个后端会崩
      this.#proc.stdin.on("error", (err) => {
        this.emit("stdin_error", err);
      });
    }
    const failPending = (msg) => {
      this.alive = false;
      for (const p of this.#pending.values()) {
        try { clearTimeout(p.timer); } catch {}
        try { p.reject(new Error(msg)); } catch {}
      }
      this.#pending.clear();
    };
    this.#proc.on("exit", (code, signal) => {
      failPending(`pi 进程已退出 (code=${code}, signal=${signal})`);
      this.emit("exit", { code, signal });
    });
    // F-08: spawn 失败（pi 不存在 / 无权限）必须立刻拒绝挂起命令，不能干等 15s 启动超时
    this.#proc.on("error", (err) => {
      const msg = `pi 启动失败: ${err?.message || err}`;
      failPending(msg);
      this.emit("fatal", err);
      this.emit("spawn_failed", msg);
    });
    this.#proc.on("close", (code, signal) => {
      if (this.#pending.size) failPending(`pi 进程已关闭 (code=${code}, signal=${signal})`);
    });

    // 探活：拿到 get_state 才算就绪（15s 超时，避免启动永久挂起）
    let state;
    try {
      state = await this.command("get_state", {}, this.#startTimeoutMs);
    } catch (err) {
      this.alive = false;
      this.emit("start_timeout", err);
      throw err;
    }
    this.alive = true;
    this.emit("ready", state);
    return state;
  }

  #onData(chunk) {
    this.#buf += this.#decoder.write(chunk);
    let idx;
    while ((idx = this.#buf.indexOf("\n")) >= 0) {
      let line = this.#buf.slice(0, idx);
      this.#buf = this.#buf.slice(idx + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (!line.trim()) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        this.emit("stderr", `[bad json] ${line.slice(0, 200)}`);
        continue;
      }
      this.#dispatch(rec);
    }
  }

  #dispatch(rec) {
    if (rec.type === "response") {
      const p = this.#pending.get(rec.id);
      let ms = 0;
      if (p) {
        ms = Date.now() - (p.since || Date.now());
        this.#pending.delete(rec.id);
        if (rec.success) p.resolve(rec.data);
        else p.reject(new Error(rec.error || `命令 ${rec.command} 失败`));
      }
      this.emit("response", rec, ms);
      return;
    }
    if (rec.type === "extension_ui_request") {
      this.uiRequests.set(rec.id, rec);
      this.emit("ui_request", rec);
      return;
    }
    this.emit("event", rec);
  }

  /** 发一条命令，等它的 response */
  command(type, payload = {}, timeoutMs = 30000) {
    const proc = this.#proc;
    if (!proc || proc.killed || proc.exitCode !== null || proc.signalCode !== null) {
      return Promise.reject(new Error("pi 进程未运行"));
    }
    // get_state 本身就是就绪探针；其余命令在就绪前直接拒绝，避免首屏请求挂到超时
    if (this.#started && !this.alive && type !== "get_state") {
      return Promise.reject(new Error("pi 正在启动，请稍候"));
    }
    const stdin = proc.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) {
      const err = new Error("pi stdin 不可写");
      this.emit("stdin_error", err);
      return Promise.reject(err);
    }
    const id = `c${++this.#seq}`;
    const rec = { id, type, ...payload };
    return new Promise((resolve, reject) => {
      const startedAt = Date.now();
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`命令 ${type} 超时 (${timeoutMs}ms)`));
      }, timeoutMs);
      const finish = (fn, v) => { clearTimeout(timer); this.#pending.delete(id); fn(v); };
      this.#pending.set(id, {
        type,
        timeoutMs,
        since: startedAt,
        timer,
        resolve: (v) => finish(resolve, v),
        reject: (e) => { clearTimeout(timer); this.#pending.delete(id); reject(e); },
      });
      try {
        stdin.write(JSON.stringify(rec) + "\n", (err) => {
          if (!err) return;
          const p = this.#pending.get(id);
          if (!p) return;
          this.#pending.delete(id);
          clearTimeout(timer);
          this.emit("stdin_error", err);
          p.reject(new Error(`pi stdin 写入失败: ${err.message}`));
        });
      } catch (e) {
        this.#pending.delete(id);
        clearTimeout(timer);
        this.emit("stdin_error", e);
        reject(new Error(`pi stdin 写入失败: ${e.message}`));
      }
    });
  }

  /** 当前挂起命令（卡死检测用来豁免 compact / bash 等自带超时的长命令） */
  pendingCommands() {
    return [...this.#pending.values()].map((p) => ({ type: p.type, timeoutMs: p.timeoutMs, since: p.since }));
  }

  // ---- 常用命令封装 ----
  getState() { return this.command("get_state"); }
  getMessages() { return this.command("get_messages"); }
  getCommands() { return this.command("get_commands"); }
  getStats() { return this.command("get_session_stats"); }
  getModels() { return this.command("get_available_models"); }

  prompt(message, mode, images) {
    const extra = Array.isArray(images) && images.length ? { images } : {};
    if (mode === "steer") return this.command("steer", { message, ...extra });
    if (mode === "followUp") return this.command("follow_up", { message, ...extra });
    return this.command("prompt", { message, ...extra }, 120000);
  }
  steer(message, images) { return this.command("steer", { message, ...(images?.length ? { images } : {}) }); }
  followUp(message, images) { return this.command("follow_up", { message, ...(images?.length ? { images } : {}) }); }
  abort() { return this.command("abort", {}, 60000); }

  setModel(provider, modelId) { return this.command("set_model", { provider, modelId }); }
  setThinkingLevel(level) { return this.command("set_thinking_level", { level }); }
  getAvailableThinkingLevels() { return this.command("get_available_thinking_levels"); }
  compact(customInstructions) {
    const payload = typeof customInstructions === "string" && customInstructions.trim()
      ? { customInstructions: customInstructions.trim() }
      : {};
    return this.command("compact", payload, 180000);
  }
  switchSession(sessionPath) { return this.command("switch_session", { sessionPath }, 60000); }
  newSession() { return this.command("new_session", {}, 60000); }
  bash(command) { return this.command("bash", { command }, 300000); }
  exportHtml() { return this.command("export_html"); }

  /** 回应扩展 UI 请求（确认框 / 选择框） */
  respondUi(id, payload) {
    if (!this.#proc) return false;
    const stdin = this.#proc.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) {
      this.emit("stdin_error", new Error("pi stdin 不可写"));
      return false;
    }
    this.uiRequests.delete(id);
    try {
      stdin.write(JSON.stringify({ type: "extension_ui_response", id, ...payload }) + "\n");
    } catch (e) {
      this.emit("stdin_error", e);
      return false;
    }
    return true;
  }

  /** 优雅关闭：先关 stdin（2s），未退再 SIGTERM，2s 后 SIGKILL */
  async stop(graceMs = 2000) {
    const proc = this.#proc;
    if (!proc || this.#stopping) return;
    this.#stopping = true;
    try { proc.stdin?.end(); } catch {}
    await new Promise((resolve) => {
      let done = false;
      let t1 = null;
      let t2 = null;
      const finish = () => {
        if (done) return;
        done = true;
        if (t1) clearTimeout(t1);
        if (t2) clearTimeout(t2);
        resolve();
      };
      t1 = setTimeout(() => {
        try { proc.kill("SIGTERM"); } catch {}
        t2 = setTimeout(() => {
          try { proc.kill("SIGKILL"); } catch {}
          finish();
        }, 2000);
        t2.unref?.();
      }, graceMs);
      t1.unref?.();
      proc.once("exit", finish);
      if (proc.exitCode !== null || proc.signalCode !== null || proc.killed) finish();
    });
    this.#proc = null;
    this.#started = false;
    this.#stopping = false;
  }
}
