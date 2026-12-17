/**
 * pi-desktop 扩展 —— 从 pi 里一键打开桌面工作台。
 *
 * 命令：/desktop
 *   - 已经有窗口在跑时：壳自己会因单实例互斥退出，不会开第二个
 *   - 后端常驻时窗口秒开；后端没起来，壳会自己通过 wsl.exe 拉起
 *
 * 安装（自动发现位置）：
 *   mkdir -p ~/.pi/agent/extensions/pi-desktop
 *   cp index.ts ~/.pi/agent/extensions/pi-desktop/index.ts
 * 然后在 pi 里 /reload 或重启。
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

const CMD = "/mnt/c/Windows/System32/cmd.exe";
const EXE = "D:\\pi-project\\pi-desktop\\app\\pi-desktop.exe";
const VBS = "D:\\pi-project\\pi-desktop\\启动 pi-desktop.vbs";

/** 用 Windows 的 start 拉起；detached + stdio:ignore，别让启动子进程拖住 pi */
function open(target: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(CMD, ["/c", "start", "", target], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.on("error", reject);
    child.on("spawn", () => { child.unref(); resolve(); });
  });
}

export default function (pi: ExtensionAPI) {
  pi.registerCommand("desktop", {
    description: "打开 pi 桌面工作台（聊天界面 + 工具卡 + 桌宠）",
    handler: async (_args, ctx) => {
      if (existsSync("/mnt/d/pi-project/pi-desktop/app/pi-desktop.exe")) {
        await open(EXE);
        ctx.ui.notify("pi desktop 正在打开…（已经在运行的话不会重复开窗口）", "info");
        return;
      }
      if (existsSync("/mnt/d/pi-project/pi-desktop/启动 pi-desktop.vbs")) {
        await open(VBS);
        ctx.ui.notify("pi desktop 正在打开（VBS 启动器）…", "info");
        return;
      }
      ctx.ui.notify("找不到 D:\\pi-project\\pi-desktop\\app\\pi-desktop.exe，先跑一次打包", "error");
    },
  });
}
