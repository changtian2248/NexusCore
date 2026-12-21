/**
 * CLI 的服务端客户端：找服务、拉服务、发请求、把错误信封翻成退出码。
 *
 * 为什么 CLI 不直接开数据库：桌面 UI 也不开。两边都调同一个服务端 REST，
 * 预算闸、审批、记忆强制、单实例锁才只有一份实现。CLI 直连 SQLite 看着
 * 省事，实际是把所有不变量绕过去，还会和正在跑的桌面实例抢写。
 *
 * 找服务的顺序：
 *   1. --server <url>（配 NEXUSCORE_AUTH_TOKEN）。显式给了就不自动拉起——
 *      你指了个地址，CLI 不该在本地另开一个假装那就是它。
 *   2. <数据目录>/runtime/server.json。桌面和 CLI 共用数据目录
 *      （--data-dir > NEXUSCORE_DATA_DIR > ~/.nexuscore），服务端每次启动
 *      都把真实端口写在这里，主人令牌单独放在同目录 owner-token（0600，C5）。这和桌面网关读的是同一份。
 *   3. 都没有、或文件在但进程死了：自己拉起一个分离进程的服务端，等它
 *      健康了再发请求。--no-start 时不拉，明确报错退出 5。
 *
 * 拉起时端口给 0 让系统分（桌面也是这么做的），免得和别的东西撞 43110。
 * 单实例锁在服务端那边：真有一个活着但不回话的实例占着数据目录，
 * 新进程会拒绝启动，CLI 把日志尾巴亮出来，而不是干等到超时。
 */
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { pick, STRINGS, type Locale } from "./i18n.js";

/**
 * 退出码。脚本靠它分情况，所以别随手改；改了要同步命令手册。
 *   0 成功
 *   1 服务端内部错误 / 这一轮失败 / 其它没归类的失败
 *   2 用法错误（命令、选项、参数不对）——请求根本没发出去
 *   3 没授权（401/403）
 *   4 找不到（404）
 *   5 服务端不可达，或拉不起来
 *   6 状态冲突（409：审批已被处理、预算闸拦下、使命状态不许这么干之类）
 *   7 服务端校验没过（400/422）
 */
export const EXIT = {
  ok: 0,
  failure: 1,
  usage: 2,
  auth: 3,
  notFound: 4,
  unreachable: 5,
  conflict: 6,
  validation: 7,
} as const;

export class CliError extends Error {
  readonly exitCode: number;
  readonly code: string | null;
  readonly hint: string | null;
  readonly status: number | null;

  constructor(
    exitCode: number,
    message: string,
    extra: { code?: string | null; hint?: string | null; status?: number | null } = {},
  ) {
    super(message);
    this.exitCode = exitCode;
    this.code = extra.code ?? null;
    this.hint = extra.hint ?? null;
    this.status = extra.status ?? null;
  }
}

export function exitCodeForStatus(status: number): number {
  if (status === 401 || status === 403) return EXIT.auth;
  if (status === 404) return EXIT.notFound;
  if (status === 409) return EXIT.conflict;
  if (status === 400 || status === 422) return EXIT.validation;
  return EXIT.failure;
}

export interface ClientOptions {
  dataDir: string;
  serverUrl?: string | undefined;
  noStart: boolean;
  locale: Locale;
  /** 拉起服务端时往 stderr 打一行提示。--json 时也打，因为它不进 stdout。 */
  announce: boolean;
  timeoutMs: number;
}

export interface RuntimeFile {
  host: string;
  port: number;
  token: string;
  pid: number;
  started_at: string;
  api_version?: string;
  server_version?: string;
}

export function resolveDataDir(flag: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
  if (flag !== undefined && flag !== "") return resolve(flag);
  const fromEnv = env["NEXUSCORE_DATA_DIR"];
  if (fromEnv !== undefined && fromEnv !== "") return resolve(fromEnv);
  return join(homedir(), ".nexuscore");
}

export function runtimeFilePath(dataDir: string): string {
  return join(dataDir, "runtime", "server.json");
}

export function readRuntimeFile(dataDir: string): RuntimeFile | null {
  try {
    const parsed = JSON.parse(readFileSync(runtimeFilePath(dataDir), "utf8")) as Record<string, unknown>;
    // C5：令牌在同目录的 owner-token 里，server.json 只有指针。
    // 旧版 server.json 的 token 字段还认（升级期旧服务端可能还活着）。
    let token = typeof parsed["token"] === "string" ? parsed["token"] : "";
    if (token === "" && typeof parsed["token_file"] === "string") {
      const name = parsed["token_file"];
      if (!/^[A-Za-z0-9._-]+$/.test(name)) return null;
      token = readFileSync(join(dataDir, "runtime", name), "utf8").trim();
    }
    if (
      typeof parsed["host"] !== "string" ||
      typeof parsed["port"] !== "number" ||
      token === "" ||
      typeof parsed["pid"] !== "number"
    ) {
      return null;
    }
    return {
      host: parsed["host"],
      port: parsed["port"],
      token,
      pid: parsed["pid"],
      started_at: typeof parsed["started_at"] === "string" ? parsed["started_at"] : "",
      ...(typeof parsed["api_version"] === "string" ? { api_version: parsed["api_version"] } : {}),
      ...(typeof parsed["server_version"] === "string" ? { server_version: parsed["server_version"] } : {}),
    };
  } catch {
    return null;
  }
}

export function baseUrlOf(runtime: RuntimeFile): string {
  const host = runtime.host.includes(":") ? `[${runtime.host}]` : runtime.host;
  return `http://${host}:${runtime.port}`;
}

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** 服务端入口：CLI 在 dist/cli/，服务端在 dist/main.js。打包后也是这个相对关系。 */
export function serverEntry(env: NodeJS.ProcessEnv = process.env): string {
  const override = env["NEXUSCORE_SERVER_ENTRY"];
  if (override !== undefined && override !== "") return resolve(override);
  return join(dirname(fileURLToPath(import.meta.url)), "..", "main.js");
}

export interface Connection {
  base: string;
  token: string;
  /** 这次连接是 CLI 现拉起的，还是接上了已经在跑的那个。 */
  startedByUs: boolean;
  runtime: RuntimeFile | null;
}

async function probeHealth(base: string, token: string, timeoutMs: number): Promise<boolean> {
  try {
    const response = await fetch(`${base}/api/v1/health`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    return response.ok;
  } catch {
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

/**
 * 已有实例的健康探测：pid 还活着就多给它一会儿。
 *
 * 一次 2.5 秒探测没回，不等于服务端死了——同步重活（使命唤醒、备份、
 * 迁移）或机器整体很卡时，事件循环能堵好几秒。以前 CLI 探一次没回就
 * 判定没服务端、自己拉一个，新进程撞上单实例锁退出，CLI 再把「已经有
 * 一个在跑」当失败报给用户（2026-12-21 Windows 打包 CI 真撞上过）。
 * pid 死了才立刻放弃；pid 活着就重试到截止，期间它死了也停。
 */
export async function probeExistingServer(
  runtime: RuntimeFile,
  totalMs = 20_000,
): Promise<boolean> {
  if (!pidAlive(runtime.pid)) return false;
  const deadline = Date.now() + totalMs;
  for (;;) {
    if (await probeHealth(baseUrlOf(runtime), runtime.token, 2_500)) return true;
    if (!pidAlive(runtime.pid) || Date.now() >= deadline) return false;
    await sleep(250);
  }
}

function logTail(file: string, lines = 12): string {
  try {
    const text = readFileSync(file, "utf8").trimEnd();
    return text.split("\n").slice(-lines).join("\n");
  } catch {
    return "";
  }
}

export async function startServerDetached(options: ClientOptions): Promise<RuntimeFile> {
  const entry = serverEntry();
  if (!existsSync(entry)) {
    throw new CliError(
      EXIT.unreachable,
      `${pick(options.locale, STRINGS.serverStartFailed)}：${entry} ${
        options.locale === "zh-CN" ? "不存在。安装不完整，或还没构建（pnpm build）。" : "does not exist. The install is incomplete, or the project has not been built (pnpm build)."
      }`,
    );
  }
  const runtimeDir = join(options.dataDir, "runtime");
  mkdirSync(runtimeDir, { recursive: true });
  const logFile = join(runtimeDir, "cli-server.log");
  const log = openSync(logFile, "a");
  const before = readRuntimeFile(options.dataDir);
  const child = spawn(process.execPath, [entry], {
    detached: true,
    stdio: ["ignore", log, log],
    windowsHide: true,
    env: {
      ...process.env,
      NEXUSCORE_DATA_DIR: options.dataDir,
      // 用户显式设了端口就尊重，没设就让系统分，真实端口在 server.json 里。
      NEXUSCORE_PORT: process.env["NEXUSCORE_PORT"] ?? "0",
      // CLI 不替用户决定主人令牌：环境里有就沿用，没有就让服务端现生成。
    },
  });
  closeSync(log);
  let childExit: number | null = null;
  let childGone = false;
  child.on("exit", (code) => {
    childGone = true;
    childExit = code;
  });
  // D9：spawn 的异步 error 没监听就是 uncaughtException，CLI 会以
  // 一坨堆栈死掉而不是说「服务端没起来」。
  child.on("error", () => { childGone = true; });
  child.unref();

  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const runtime = readRuntimeFile(options.dataDir);
    // 认新文件：pid 或启动时间变了才算这次的，不然会拿陈旧端口去探。
    if (
      runtime !== null &&
      (before === null || runtime.pid !== before.pid || runtime.started_at !== before.started_at) &&
      (await probeHealth(baseUrlOf(runtime), runtime.token, 2_000))
    ) {
      return runtime;
    }
    if (childGone) {
      const tail = logTail(logFile);
      throw new CliError(
        EXIT.unreachable,
        `${pick(options.locale, STRINGS.serverStartFailed)}（${options.locale === "zh-CN" ? "进程退出" : "process exited"} ${childExit ?? "?"}）。${pick(options.locale, STRINGS.serverLog)}：${logFile}${tail === "" ? "" : `\n${tail}`}`,
      );
    }
    await sleep(150);
  }
  const tail = logTail(logFile);
  throw new CliError(
    EXIT.unreachable,
    `${pick(options.locale, STRINGS.serverStartFailed)}：${options.locale === "zh-CN" ? "30 秒内没健康" : "not healthy within 30 seconds"}。${pick(options.locale, STRINGS.serverLog)}：${logFile}${tail === "" ? "" : `\n${tail}`}`,
  );
}

export async function connect(options: ClientOptions): Promise<Connection> {
  if (options.serverUrl !== undefined && options.serverUrl !== "") {
    const token = process.env["NEXUSCORE_AUTH_TOKEN"] ?? "";
    const base = options.serverUrl.replace(/\/+$/, "");
    if (!(await probeHealth(base, token, Math.min(options.timeoutMs, 5_000)))) {
      throw new CliError(
        EXIT.unreachable,
        options.locale === "zh-CN"
          ? `连不上 --server 指的 ${base}（或 NEXUSCORE_AUTH_TOKEN 不对）。显式给了地址，CLI 不会在本地另开一个冒充它。`
          : `Cannot reach ${base} from --server (or NEXUSCORE_AUTH_TOKEN is wrong). You named an address, so the CLI will not start a local server and pretend it is that one.`,
      );
    }
    return { base, token, startedByUs: false, runtime: null };
  }

  const existing = readRuntimeFile(options.dataDir);
  if (existing !== null && (await probeExistingServer(existing))) {
    return { base: baseUrlOf(existing), token: existing.token, startedByUs: false, runtime: existing };
  }
  if (options.noStart) {
    throw new CliError(EXIT.unreachable, pick(options.locale, STRINGS.noServer));
  }
  if (options.announce) process.stderr.write(`${pick(options.locale, STRINGS.startingServer)}\n`);
  try {
    const runtime = await startServerDetached(options);
    return { base: baseUrlOf(runtime), token: runtime.token, startedByUs: true, runtime };
  } catch (error) {
    // 拉起失败可能正是单实例锁在说「已经有一个在跑」：比如探测窗口里
    // 桌面刚把服务端拉起来。重读 server.json 再探一次，能接上就接上，
    // 接不上才把原来的失败（带日志尾巴）抛出去。
    const retry = readRuntimeFile(options.dataDir);
    if (retry !== null && (await probeExistingServer(retry, 10_000))) {
      return { base: baseUrlOf(retry), token: retry.token, startedByUs: false, runtime: retry };
    }
    throw error;
  }
}

export interface ApiResponse {
  status: number;
  json: unknown;
  headers: Headers;
}

export async function request(
  connection: Connection,
  options: ClientOptions,
  method: string,
  path: string,
  body?: unknown,
  extra: { raw?: Buffer; contentType?: string; timeoutMs?: number } = {},
): Promise<ApiResponse> {
  // 服务端按 Accept-Language 出双版（docs/I18N.md）：CLI 显式盖上自己选的语言，
  // 错误 message/hint、能力矩阵、诊断这些服务端文案才跟终端一门语言。
  const headers: Record<string, string> = { authorization: `Bearer ${connection.token}`, "accept-language": options.locale };
  let payload: string | Buffer | undefined;
  if (extra.raw !== undefined) {
    payload = extra.raw;
    headers["content-type"] = extra.contentType ?? "application/octet-stream";
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
    headers["content-type"] = "application/json";
  }
  let response: Response;
  try {
    response = await fetch(`${connection.base}${path}`, {
      method,
      headers,
      ...(payload !== undefined ? { body: payload as never } : {}),
      signal: AbortSignal.timeout(extra.timeoutMs ?? options.timeoutMs),
    });
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    throw new CliError(
      EXIT.unreachable,
      timedOut
        ? options.locale === "zh-CN"
          ? `${method} ${path} 超时了。服务端可能还在干活（连接测试、备份、canary 都慢）；--timeout 秒数 可以放宽。`
          : `${method} ${path} timed out. The server may still be working (connection tests, backups and canaries are slow); raise it with --timeout SECONDS.`
        : `${method} ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const text = await response.text();
  let json: unknown = {};
  if (text !== "") {
    try {
      json = JSON.parse(text) as unknown;
    } catch {
      json = { raw: text };
    }
  }
  if (!response.ok) {
    const envelope = (json as { error?: { code?: string; message?: string; hint?: string | null } }).error;
    throw new CliError(
      exitCodeForStatus(response.status),
      envelope?.message ?? `${pick(options.locale, STRINGS.requestFailed)}：HTTP ${response.status}`,
      { code: envelope?.code ?? null, hint: envelope?.hint ?? null, status: response.status },
    );
  }
  return { status: response.status, json, headers: response.headers };
}

/** 二进制下载（备份导出）。错误时服务端回的还是 JSON 信封，照样翻退出码。 */
export async function requestBytes(
  connection: Connection,
  options: ClientOptions,
  path: string,
): Promise<{ bytes: Buffer; filename: string | null }> {
  let response: Response;
  try {
    response = await fetch(`${connection.base}${path}`, {
      headers: { authorization: `Bearer ${connection.token}`, "accept-language": options.locale },
      signal: AbortSignal.timeout(options.timeoutMs),
    });
  } catch (error) {
    throw new CliError(EXIT.unreachable, `GET ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!response.ok) {
    let code: string | null = null;
    let message = `HTTP ${response.status}`;
    let hint: string | null = null;
    try {
      const parsed = JSON.parse(bytes.toString("utf8")) as { error?: { code?: string; message?: string; hint?: string | null } };
      code = parsed.error?.code ?? null;
      message = parsed.error?.message ?? message;
      hint = parsed.error?.hint ?? null;
    } catch {
      // 不是 JSON 就用状态码说事。
    }
    throw new CliError(exitCodeForStatus(response.status), message, { code, hint, status: response.status });
  }
  const disposition = response.headers.get("content-disposition") ?? "";
  const match = /filename="([^"]+)"/.exec(disposition);
  return { bytes, filename: match?.[1] ?? null };
}
