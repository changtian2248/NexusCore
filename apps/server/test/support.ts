import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HarnessAdapter, NexusEvent, SessionView } from "@nexuscore/contracts";
import { WebSocket } from "ws";
import { createApp, type AppHandle } from "../src/app.js";

export interface TestApp extends AppHandle {
  token: string;
  base: string;
  dir: string;
}

export async function boot(
  adapters?: HarnessAdapter[],
  port?: number,
  options: { strictTakeover?: boolean } = {},
): Promise<TestApp> {
  const dir = mkdtempSync(join(tmpdir(), "nexuscore-test-"));
  const app = await createApp(
    {
      ...process.env,
      NEXUSCORE_DATA_DIR: dir,
      NEXUSCORE_PORT: String(port ?? 0),
      NEXUSCORE_AUTH_TOKEN: "test-token",
    },
    adapters,
  );
  // C10：产品默认严格，没证明的真执行器不启动。这些测试用假进程冒充
  // 真执行器测的是别的事，所以像用户逐家放宽那样显式切兼容——不是把
  // 闸拆了。闸本身由 c10-takeover.test.ts 用 strictTakeover 真测。
  if (options.strictTakeover !== true) app.memoryTakeover.patchSettings({ default_mode: "compat" });
  const address = app.server.app.server.address();
  if (address === null || typeof address === "string") throw new Error("没绑上端口");
  return { ...app, token: "test-token", base: `http://127.0.0.1:${address.port}`, dir };
}

export async function api(
  app: TestApp,
  method: string,
  path: string,
  options: { body?: unknown; token?: string | null } = {},
): Promise<{ status: number; json: unknown }> {
  const headers: Record<string, string> = {};
  if (options.token !== null) headers["authorization"] = `Bearer ${options.token ?? app.token}`;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  const init: RequestInit = { method, headers };
  if (options.body !== undefined) init.body = JSON.stringify(options.body);
  const response = await fetch(`${app.base}${path}`, init);
  const json = (await response.json()) as unknown;
  return { status: response.status, json };
}

export function sessionOf(json: unknown): SessionView {
  return (json as { session: SessionView }).session;
}

export function errorCode(json: unknown): string {
  return (json as { error: { code: string } }).error.code;
}

export function collectSocket(
  app: TestApp,
  afterSeq: number,
): Promise<{ messages: { type: string; event?: NexusEvent; head_seq?: number }[]; ws: WebSocket }> {
  const ws = new WebSocket(`${app.base.replace("http", "ws")}/ws?token=${app.token}&after_seq=${afterSeq}`);
  const messages: { type: string; event?: NexusEvent; head_seq?: number }[] = [];
  return new Promise((resolve, reject) => {
    ws.on("message", (data) => {
      const parsed = JSON.parse(String(data)) as {
        type: string;
        event?: NexusEvent;
        head_seq?: number;
      };
      messages.push(parsed);
      if (parsed.type === "ready") resolve({ messages, ws });
    });
    ws.on("error", reject);
  });
}

export function nextEvents(ws: WebSocket, count: number): Promise<NexusEvent[]> {
  const events: NexusEvent[] = [];
  return new Promise((resolve, reject) => {
    const onMessage = (data: unknown): void => {
      const parsed = JSON.parse(String(data)) as { type: string; event?: NexusEvent };
      if (parsed.type !== "event" || !parsed.event) return;
      events.push(parsed.event);
      if (events.length >= count) {
        ws.off("message", onMessage);
        resolve(events);
      }
    };
    ws.on("message", onMessage);
    ws.on("error", reject);
  });
}

/**
 * 假 cc-haha sidecar 必须长得像宿主本机的。A13 之后 sidecarNameOk
 * 会拒掉别家平台的三元组，POSIX 分支又真查可执行位——Windows
 * 文件系统上那个位恒为零。写死 linux-gnu 在 Linux 上全绿，到
 * Windows CI 就整片探不到入口（主线 f7499e0 修过同款，第五阶段
 * 的新名字规则把坑带了回来）。平台和架构都跟宿主走。
 */
const HOST_ARCH_WORD = process.arch === "arm64" ? "aarch64" : "x86_64";
export const HOST_SIDECAR =
  process.platform === "win32"
    ? `claude-sidecar-${HOST_ARCH_WORD}-pc-windows-msvc.exe`
    : process.platform === "darwin"
      ? `claude-sidecar-${HOST_ARCH_WORD}-apple-darwin`
      : `claude-sidecar-${HOST_ARCH_WORD}-unknown-linux-gnu`;
