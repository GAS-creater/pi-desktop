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

  constructor({ cwd = process.cwd(), piPath = "pi", args = [], env = {} } = {}) {
    super();
    this.cwd = cwd;
    this.piPath = piPath;
    this.baseArgs = args;
    this.extraEnv = env;
    this.alive = false;
    this.uiRequests = new Map(); // id -> request，等前端回 extension_ui_response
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
    this.#proc.on("exit", (code, signal) => {
      this.alive = false;
      for (const { reject } of this.#pending.values()) {
        reject(new Error(`pi 进程已退出 (code=${code}, signal=${signal})`));
      }
      this.#pending.clear();
      this.emit("exit", { code, signal });
    });
    this.#proc.on("error", (err) => this.emit("fatal", err));

    // 探活：拿到 get_state 才算就绪
    const state = await this.command("get_state");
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
      if (p) {
        this.#pending.delete(rec.id);
        if (rec.success) p.resolve(rec.data);
        else p.reject(new Error(rec.error || `命令 ${rec.command} 失败`));
      }
      this.emit("response", rec);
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
    if (!this.#proc || this.#proc.killed) {
      return Promise.reject(new Error("pi 进程未运行"));
    }
    // get_state 本身就是就绪探针；其余命令在就绪前直接拒绝，避免首屏请求挂到超时
    if (this.#started && !this.alive && type !== "get_state") {
      return Promise.reject(new Error("pi 正在启动，请稍候"));
    }
    const id = `c${++this.#seq}`;
    const rec = { id, type, ...payload };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`命令 ${type} 超时 (${timeoutMs}ms)`));
      }, timeoutMs);
      this.#pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.#proc.stdin.write(JSON.stringify(rec) + "\n");
    });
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
    this.uiRequests.delete(id);
    this.#proc.stdin.write(JSON.stringify({ type: "extension_ui_response", id, ...payload }) + "\n");
    return true;
  }

  /** 优雅关闭：先关 stdin，等它自己退出 */
  async stop(graceMs = 8000) {
    if (!this.#proc || this.#stopping) return;
    this.#stopping = true;
    const proc = this.#proc;
    try { proc.stdin.end(); } catch {}
    await new Promise((resolve) => {
      const t = setTimeout(() => {
        try { proc.kill("SIGTERM"); } catch {}
        setTimeout(() => { try { proc.kill("SIGKILL"); } catch {} resolve(); }, 2000);
      }, graceMs);
      proc.once("exit", () => { clearTimeout(t); resolve(); });
      if (proc.exitCode !== null) { clearTimeout(t); resolve(); }
    });
    this.#proc = null;
    this.#started = false;
  }
}
