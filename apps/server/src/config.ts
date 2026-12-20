import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_PORT = 43110;
export const SERVER_VERSION = "0.1.0";

export interface ServerConfig {
  host: string;
  port: number;
  dataDir: string;
  token: string;
  tokenGenerated: boolean;
}

/** 回环地址白名单：只有这些 host 允许在没有显式 token 时启动。 */
export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1";
}

export function resolveConfig(
  env: NodeJS.ProcessEnv = process.env,
): ServerConfig {
  const portRaw = env["NEXUSCORE_PORT"];
  const port = portRaw === undefined || portRaw === "" ? DEFAULT_PORT : Number(portRaw);
  // 0 表示让系统分配端口，测试用。
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`NEXUSCORE_PORT 非法：${portRaw ?? ""}`);
  }

  const dataDir =
    env["NEXUSCORE_DATA_DIR"] && env["NEXUSCORE_DATA_DIR"] !== ""
      ? env["NEXUSCORE_DATA_DIR"]
      : join(homedir(), ".nexuscore");

  const fromEnv = env["NEXUSCORE_AUTH_TOKEN"];
  const tokenGenerated = fromEnv === undefined || fromEnv === "";
  const token = tokenGenerated ? randomBytes(32).toString("hex") : fromEnv;

  // NEXUSCORE_HOST：未设或空串 → 回环；否则 trim 后使用。含空白、/ 或 :// 一律拒绝。
  const rawHost = env["NEXUSCORE_HOST"];
  const host = rawHost === undefined || rawHost === "" ? "127.0.0.1" : rawHost.trim();
  if (/\s/.test(host) || host.includes("/") || host.includes("://")) {
    // 错误信息里不带任何 token 值。
    throw new Error(`NEXUSCORE_HOST 非法：${rawHost}`);
  }

  // 启动安全闸：绑定非回环地址且未显式提供 token 时拒绝启动，防止随机 token 不可知或裸奔。
  if (!isLoopbackHost(host) && tokenGenerated) {
    throw new Error(
      `绑定非回环地址（NEXUSCORE_HOST=${host}）时必须显式设置 NEXUSCORE_AUTH_TOKEN`,
    );
  }

  return { host, port, dataDir, token, tokenGenerated };
}
