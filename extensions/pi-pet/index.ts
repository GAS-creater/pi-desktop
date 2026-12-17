/**
 * pi-pet 扩展：把 pi 的生命周期事件转换成桌宠状态，写入状态文件。
 * 状态文件默认: /mnt/d/pi-project/pi-desktop/pet/state.json
 *   （Windows 侧 D:\pi-project\pi-desktop\pet\state.json）
 *
 * 可用的桌宠状态（与 Sylas 动画集对应）:
 *   idle | running | running-left | running-right | review | waiting | failed | waving | jumping
 *
 * 事件映射:
 *   session_start        -> idle      （pi 启动，待机）
 *   turn_start           -> review    （思考/阅读代码）
 *   ui_prompt_start      -> waiting   （等用户确认/输入）
 *   ui_prompt_end        -> review    （继续干活）
 *   tool_execution_start -> running   （工具执行中，气泡带工具名）
 *   tool_execution_end   -> failed/review（出错则沮丧，否则整理结果）
 *   turn_end             -> idle/failed
 *   agent_settled        -> waving    （一轮搞定，庆祝）
 *   session_shutdown     -> idle
 *
 * 活动状态 (review/running/waiting) 每 2.5s 写一次心跳刷新 ts，
 * 桌宠端超过 ttl（默认 20s）没收到状态才兜底回 idle，长思考不会中途掉回待机。
 *
 * 安装: 复制本文件到 ~/.pi/agent/extensions/pi-pet/index.ts
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const STATE_FILE =
  process.env.PI_PET_STATE_FILE ??
  (process.env.PI_PET_DIR
    ? `${process.env.PI_PET_DIR.replace(/\/+$/, "")}/state.json`
    : "/mnt/d/pi-project/pi-desktop/pet/state.json");
const DEBUG = !!process.env.PI_PET_DEBUG;
const HEARTBEAT_MS = 2500;

const VALID_STATES = [
  "idle", "running", "running-left", "running-right",
  "review", "waiting", "failed", "waving", "jumping",
] as const;
type PetState = (typeof VALID_STATES)[number];

const ACTIVE_STATES = new Set<PetState>(["review", "running", "waiting"]);

const TOOL_MSG: Record<string, string> = {
  bash: "正在执行命令…",
  read: "正在读文件…",
  write: "正在写文件…",
  edit: "正在改文件…",
  grep: "正在搜索代码…",
  find: "正在找文件…",
  ls: "正在看目录…",
  web_search: "正在查资料…",
  deepseek_search: "正在联网搜索…",
  deepseek_fetch: "正在抓网页…",
  fetch: "正在抓网页…",
};

let lastState = "";
let lastMsg = "";
let lastAttemptError = "";
let heartbeat: ReturnType<typeof setInterval> | null = null;

function debug(...args: unknown[]) {
  if (DEBUG) console.error("[pi-pet]", ...args);
}

/** 原子写状态文件；tmp 带 pid，避免多个 pi 会话同时写时互相覆盖 */
function writePet(state: PetState, msg: string) {
  try {
    mkdirSync(dirname(STATE_FILE), { recursive: true });
    const payload = JSON.stringify({ state, msg, ts: Date.now(), pid: process.pid });
    const tmp = `${STATE_FILE}.${process.pid}.tmp`;
    writeFileSync(tmp, payload, "utf8");
    renameSync(tmp, STATE_FILE);
  } catch (e) {
    debug("写入失败:", e);
  }
}

/** 状态或文案变化时写；相同状态可 force 用于心跳刷新 ts */
function setPet(state: PetState, msg = "", force = false) {
  if (!force && state === lastState && msg === lastMsg) return;
  lastState = state;
  lastMsg = msg;
  writePet(state, msg);
  debug("state ->", state, msg);
  syncHeartbeat(state);
}

function stopHeartbeat() {
  if (heartbeat) {
    clearInterval(heartbeat);
    heartbeat = null;
  }
}

/** 活动状态定时刷新 ts，避免桌宠 TTL 兜底回 idle */
function syncHeartbeat(state: PetState) {
  if (ACTIVE_STATES.has(state)) {
    if (!heartbeat) {
      heartbeat = setInterval(() => {
        if (ACTIVE_STATES.has(lastState as PetState)) writePet(lastState as PetState, lastMsg);
      }, HEARTBEAT_MS);
      heartbeat.unref?.();
    }
  } else {
    stopHeartbeat();
  }
}

export default function (pi: ExtensionAPI) {
  // 由 pi-desktop GUI 驱动时（后端统一出口），扩展不再写 state.json，避免两个状态源互相覆盖
  if (process.env.PI_PET_DISABLE === "1") return;

  pi.on("session_start", async () => {
    lastAttemptError = "";
    lastState = "";
    lastMsg = "";
    setPet("idle", "我在待机哦～");
  });

  pi.on("turn_start", async () => {
    lastAttemptError = "";
    setPet("review", "嗯…让我想想");
  });

  pi.on("ui_prompt_start", async () => {
    setPet("waiting", "需要你确认哦～");
  });

  pi.on("ui_prompt_end", async () => {
    setPet("review", "收到，继续干活～");
  });

  pi.on("tool_execution_start", async (event: any) => {
    const name = typeof event?.toolName === "string" ? event.toolName : "";
    const msg = (name && TOOL_MSG[name]) || (name ? `正在用 ${name}…` : "正在努力干活…");
    setPet("running", msg);
  });

  pi.on("tool_execution_end", async (event: any) => {
    if (event?.isError) {
      // 工具级失败只是过程信息，agent 通常会换方案；不要升级成整轮失败
      setPet("review", "工具报错了，我在换思路…");
    } else {
      setPet("review", "正在整理结果…");
    }
  });

  pi.on("turn_end", async (event: any) => {
    const reason = String(event?.message?.stopReason || event?.stopReason || "");
    if (reason === "error") lastAttemptError = String(event?.message?.errorMessage || "模型调用失败");
    // 自动重试/后续工具调用还会继续时会再收到 turn_start/tool_execution_start
    if (lastAttemptError && reason === "error") setPet("failed", "这轮有点坎坷…");
    else if (!lastAttemptError) setPet("review", "继续中…");
  });

  pi.on("agent_settled", async (event: any) => {
    const aborted = !!event?.aborted;
    if (aborted) setPet("idle", "已停下");
    else if (lastAttemptError) setPet("failed", "这轮有点坎坷…");
    else setPet("waving", "搞定啦！");
    lastAttemptError = "";
  });

  pi.on("session_shutdown", async () => {
    stopHeartbeat();
    setPet("idle", "pi 休息了，我喝口茶");
  });
}
