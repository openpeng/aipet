/**
 * 本地通知 Channel —— 出站（P0 插件规划）。
 *
 * 本地/局域网推送边界内的兜底提醒：写入本地通知文件（data/notify.log），
 * 可选桌面弹窗（零依赖 PowerShell WinForms NotifyIcon，尽力而为）。
 * 不依赖外部消息平台在线，写失败不抛错（best-effort）。
 */
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import type { Channel, ChannelStatus } from "./types.js";

export interface LocalNotifyConfig {
  /** 桌面弹窗（默认关闭）。 */
  popup: boolean;
}

export class LocalNotifyChannel implements Channel {
  readonly id = "local_notify";
  readonly direction = "out" as const;
  private state: ChannelStatus["state"] = "disabled";

  constructor(
    private readonly notifyPath: string,
    private readonly config: LocalNotifyConfig,
  ) {}

  /** 本地通知始终可用（isConfigured 恒真，startAll 会启动）。 */
  isConfigured(): boolean {
    return true;
  }

  getStatus(): ChannelStatus {
    return {
      configured: true,
      state: this.state,
      lastError: null,
      receivedCount: 0,
      lastMessageAt: null,
    };
  }

  start(): void {
    this.state = "running";
  }

  stop(): void {
    this.state = "disabled";
  }

  /** 写入本地通知文件 + 可选桌面弹窗。 */
  async send(target: string, content: string): Promise<void> {
    const line = `[${new Date().toISOString()}] ${target ? `${target}: ` : ""}${content}\n`;
    try {
      fs.mkdirSync(path.dirname(this.notifyPath), { recursive: true });
      fs.appendFileSync(this.notifyPath, line, "utf8");
    } catch (err) {
      // 本地通知是尽力而为：写入失败只告警，不打断调用方。
      console.warn("[local_notify] 写入通知文件失败:", err);
    }
    if (this.config.popup) this.popup(content);
  }

  /** 桌面弹窗：Windows PowerShell NotifyIcon（无第三方依赖）。 */
  private popup(content: string): void {
    const safe = content.replace(/'/g, "''");
    try {
      const ps = `Add-Type -AssemblyName System.Windows.Forms;Add-Type -AssemblyName System.Drawing;$n=New-Object System.Windows.Forms.NotifyIcon;$n.Icon=[System.Drawing.SystemIcons]::Information;$n.BalloonTipTitle='aibotnote';$n.BalloonTipText='${safe}';$n.Visible=$true;$n.ShowBalloonTip(5000);Start-Sleep -Seconds 6;$n.Dispose()`;
      const child = spawn("powershell.exe", ["-NoProfile", "-Command", ps], {
        windowsHide: true,
        stdio: "ignore",
      });
      child.unref();
    } catch {
      // 弹窗失败不影响通知文件写入。
    }
  }
}
