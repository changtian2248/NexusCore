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
  if (portRaw !== undefined && portRaw !== "" && portRaw.trim() === "") {
    throw new Error(`NEXUSCORE_PORT 非法：${JSON.stringify(portRaw)}`);
  }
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

  // C1：远程入口先关掉。单个静态 token 等于全部 API 全权，没有设备配对、
  // 每设备凭据和权限分级之前，非回环绑定一律拒绝——给了 token 也不行。
  // 远程要不要做等青柠拍板，做了就按设备信任重新开，不复活这条路。
  if (!isLoopbackHost(host)) {
    throw new Error(
      `远程模式已禁用：NEXUSCORE_HOST=${host} 不是回环地址。` +
        "单个静态令牌暴露全部 API 的做法不再支持；请绑定 127.0.0.1，" +
        "远程访问等设备配对与权限分级做好再开。",
    );
  }

  return { host, port, dataDir, token, tokenGenerated };
}
