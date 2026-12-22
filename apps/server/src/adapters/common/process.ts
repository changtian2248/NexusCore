/**
 * A9 适配器公共运行时：进程生命周期、行缓冲、诊断、成功判定。
 *
 * 七家以前各写各的，同一个 bug 修好一家、其余六家照犯：Codex 的
 * taskkill 挂了 error 监听，六家的 killTree 还能被一个 ENOENT 带走
 * 整个 runtime；Codex 学会了长静默不判死，Hermes 还在 30 秒判轮次
 * 失败；五家 CLI 只要退出码 0 就算成功，协议猜错了也报「成功但没
 * 回复」。现在这些语义只写一份，逐家只留协议映射。
 *
 * 几条公共语义，改之前先看 A2 证据（docs/evidence/a2-probes/）：
 *
 * - 静默不是失败。dsh 冷启动首字节能到 59 秒，Codex 传输回退静默
 *   两分钟以上，agy 没登录会弹 OAuth 链接等满 60 秒。静默只发一条
 *   「仍在运行」，总时限才判超时；agy 那种有特征串的挂住靠
 *   stderrWatch 提前杀，不陪它等。
 * - 退出码 0 加零事件不是成功。至少见过终局事件或文本，否则报
 *   协议不匹配并附原始输出摘要。
 * - 未知事件不静默丢。计数、采样、进诊断和收据，超阈值明说
 *   「这家的协议可能变了」。
 * - stdout 关了进程还不退（Codex 实测 Broken pipe 后继续活着）：
 *   等一个宽限期就整树清理，不无限等。
 * - 取消和失败都整树清理：Windows taskkill /T（挂 error 监听，
 *   失败回退 child.kill），POSIX 杀进程组。假进程不进真进程登记表，
 *   测试里的 pid 4242 永远不会被真杀。
 */
import { spawn as nodeSpawn, type SpawnOptions } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { Readable, type Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { ERROR_CODES, NxcError, type AdapterEvent } from "@nexuscore/contracts";
import { classified, classifyFailure, clip, failureError, redact } from "./errors.js";

export interface ChildLike {
  stdin?: Writable | null;
  stdout: Readable | null;
  stderr: Readable | null;
  pid?: number | undefined;
  kill(signal?: NodeJS.Signals | number): boolean;
  once(event: "error", listener: (error: Error) => void): this;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
}

export interface KillHooks {
  killProcess?: ((pid: number, signal: NodeJS.Signals | number) => void) | undefined;
  taskkillSpawn?:
    | ((
        command: string,
        args: readonly string[],
        options: SpawnOptions,
      ) => { on(event: "error", listener: (error: Error) => void): unknown })
    | undefined;
}

/** 真 spawn 出来的子进程。测试注入的假进程不在里面，killTree 只调它的 kill()。 */
const realChildren = new WeakSet<object>();

export function realSpawn(command: string, args: readonly string[], options: SpawnOptions): ChildLike {
  const child = nodeSpawn(command, [...args], options) as unknown as ChildLike;
  realChildren.add(child as object);
  return child;
}

export function isRealChild(child: object): boolean {
  return realChildren.has(child);
}

/**
 * 自己 spawn 的真子进程也登记进来，这样 killTree 才敢整树杀它。
 * 验收命令那条路就是漏了这一步：Windows 上超时只杀掉 cmd.exe，
 * shell 拉起的 node 还握着 stdout 管道，'close' 永远不来，门挂到天亮。
 * 假进程不许登记——pid 4242 是编的，真杀会杀到别人头上。
 */
export function markRealChild(child: object): void {
  realChildren.add(child);
}

/**
 * 公共 spawn 选项：POSIX 独立进程组（取消时连孙进程一起收），
 * Windows 隐藏窗口。以前只有 Codex 设了 detached。
 */
export function childSpawnOptions(platform: NodeJS.Platform, options: SpawnOptions): SpawnOptions {
  return { windowsHide: true, detached: platform !== "win32", ...options };
}

function collectLinuxDescendants(rootPid: number): number[] {
  if (process.platform !== "linux" || !Number.isInteger(rootPid) || rootPid <= 0) return [];
  const childrenByParent = new Map<number, number[]>();
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return [];
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid <= 0 || pid === process.pid) continue;
    let stat: string;
    try {
      stat = readFileSync(`/proc/${name}/stat`, "utf8");
    } catch {
      continue;
    }
    const rparen = stat.lastIndexOf(")");
    if (rparen < 0) continue;
    const after = stat.slice(rparen + 2).split(" ");
    const ppid = Number(after[1]);
    if (!Number.isInteger(ppid) || ppid <= 0) continue;
    const list = childrenByParent.get(ppid);
    if (list) list.push(pid);
    else childrenByParent.set(ppid, [pid]);
  }
  const seen = new Set<number>([rootPid]);
  const order: number[] = [];
  const stack: number[] = [rootPid];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    const kids = childrenByParent.get(cur);
    if (!kids) continue;
    for (const kid of kids) {
      if (seen.has(kid)) continue;
      seen.add(kid);
      order.push(kid);
      stack.push(kid);
    }
  }
  return order.reverse();
}

function signalAlive(targetPid: number): boolean {
  try {
    process.kill(targetPid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function killPidSafe(targetPid: number, killProcess: (pid: number, signal: NodeJS.Signals | number) => void): void {
  try {
    killProcess(targetPid, "SIGKILL");
  } catch {
    // 进程可能已退出
  }
}

export function killTree(child: ChildLike, platform: NodeJS.Platform, hooks: KillHooks = {}): void {
  const fallback = (): void => {
    try {
      child.kill("SIGKILL");
    } catch {
      // 进程可能已经退出
    }
  };
  const pid = child.pid;
  const real = realChildren.has(child as object);
  if (pid === undefined || pid <= 0) {
    fallback();
    return;
  }
  if (platform === "win32") {
    if (!real && !hooks.taskkillSpawn) {
      fallback();
      return;
    }
    const spawnKiller =
      hooks.taskkillSpawn ??
      ((command: string, args: readonly string[], opts: SpawnOptions) => nodeSpawn(command, [...args], opts));
    try {
      const killer = spawnKiller("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      // BUG-A9-1：taskkill 不在 PATH 是异步 'error' 事件，try/catch 接不住；
      // 没监听器就变成 uncaughtException，一个取消操作带走整个 runtime。
      killer.on("error", fallback);
    } catch {
      fallback();
    }
    return;
  }
  if (!real && !hooks.killProcess) {
    fallback();
    return;
  }
  const killProcess = hooks.killProcess ?? process.kill;
  // 先抓 Linux 后代 PID（覆盖 Bash 等可能另起 PGID / setsid 的子孙），再杀整组。
  const descendants = real && platform === "linux" ? collectLinuxDescendants(pid) : [];
  try {
    killProcess(-pid, "SIGKILL");
  } catch {
    fallback();
  }
  for (const descPid of descendants) {
    killPidSafe(descPid, killProcess);
  }
}

export interface KillWaitOptions {
  maxWaitMs?: number;
  reapDelayMs?: number;
  pollMs?: number;
  isExited?: () => boolean;
  waitGate?: () => Promise<void>;
  killHooks?: KillHooks | undefined;
}

export interface KillWaitResult {
  waitedMs: number;
  reapedAgain: boolean;
  aliveAfter: boolean;
}

/**
 * 取消/终止后的有界等待 + 二次回收。
 * - 先整树清理并记录 Linux 后代 PID（防 setsid 脱离 PGID）；
 * - 在有界时间内轮询 leader 退出、进程组 (-pid) 清空及已知后代退出；
 * - 若 leader 已退但组/后代仍在，或超过 reapDelayMs 仍存活，再做一次二次回收。
 */
export async function killTreeAndWait(
  child: ChildLike,
  platform: NodeJS.Platform,
  options: KillWaitOptions = {},
): Promise<KillWaitResult> {
  const startedAt = Date.now();
  const maxWaitMs = options.maxWaitMs ?? 1_500;
  const reapDelayMs = options.reapDelayMs ?? 200;
  const pollMs = options.pollMs ?? 25;
  const pid = child.pid;
  const real = realChildren.has(child as object);
  const trackedDescendants = new Set<number>();
  const trackDescendants = (): void => {
    if (real && platform === "linux" && pid !== undefined && pid > 0) {
      for (const d of collectLinuxDescendants(pid)) trackedDescendants.add(d);
    }
  };
  trackDescendants();
  killTree(child, platform, options.killHooks);

  const anyAlive = (): boolean => {
    if (!real || platform === "win32" || pid === undefined || pid <= 0) {
      return options.isExited ? !options.isExited() : false;
    }
    if (options.isExited && !options.isExited()) return true;
    if (signalAlive(-pid)) return true;
    for (const d of trackedDescendants) {
      if (signalAlive(d)) return true;
    }
    return false;
  };

  if (!real || pid === undefined || pid <= 0) {
    const fakeDeadline = startedAt + Math.min(maxWaitMs, 100);
    while (options.isExited && !options.isExited() && Date.now() < fakeDeadline) {
      await (options.waitGate ? Promise.race([options.waitGate(), sleep(10)]) : sleep(10));
    }
    return { waitedMs: Date.now() - startedAt, reapedAgain: false, aliveAfter: anyAlive() };
  }
  if (platform === "win32") {
    const winDeadline = startedAt + maxWaitMs;
    let winReaped = false;
    while (options.isExited && !options.isExited() && Date.now() < winDeadline) {
      if (!winReaped && Date.now() - startedAt >= reapDelayMs) {
        winReaped = true;
        killTree(child, platform, options.killHooks);
      }
      await (options.waitGate ? Promise.race([options.waitGate(), sleep(pollMs)]) : sleep(pollMs));
    }
    return { waitedMs: Date.now() - startedAt, reapedAgain: winReaped, aliveAfter: anyAlive() };
  }

  const deadline = startedAt + maxWaitMs;
  let reapedAgain = false;
  const killProcess = options.killHooks?.killProcess ?? process.kill;
  const secondaryReap = (): void => {
    reapedAgain = true;
    trackDescendants();
    killTree(child, platform, options.killHooks);
    for (const d of trackedDescendants) {
      if (signalAlive(d)) killPidSafe(d, killProcess);
    }
  };

  while (anyAlive() && Date.now() < deadline) {
    const elapsed = Date.now() - startedAt;
    const leaderExited = options.isExited ? options.isExited() : !signalAlive(pid);
    if (!reapedAgain && (leaderExited || elapsed >= reapDelayMs)) {
      secondaryReap();
    }
    await (options.waitGate ? Promise.race([options.waitGate(), sleep(pollMs)]) : sleep(pollMs));
  }
  if (anyAlive() && !reapedAgain) secondaryReap();
  return { waitedMs: Date.now() - startedAt, reapedAgain, aliveAfter: anyAlive() };
}

/* ───────────────────────── 行缓冲 ───────────────────────── */

/**
 * 字节流 → 行。StringDecoder 兜住 UTF-8 多字节分片（中文字符被切在
 * 两个 chunk 中间不许变成 �），CRLF 和 LF 都认，flush 交出没换行的
 * 半行。无效 UTF-8 由解码器换成 U+FFFD，行本身不丢，诊断能看见。
 */
export class LineDecoder {
  private readonly decoder = new StringDecoder("utf8");
  private pending = "";

  push(chunk: Buffer | string): string[] {
    this.pending += typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    const lines = this.pending.split(/\r\n|\n|\r(?!\n)/);
    // 结尾是 \r 时先扣住：下一块可能以 \n 开头，提前切会多出一个空行。
    if (this.pending.endsWith("\r") && lines.length > 1) {
      const last = lines.pop() ?? "";
      const prev = lines.pop() ?? "";
      this.pending = `${prev}\r${last}`;
      return lines;
    }
    this.pending = lines.pop() ?? "";
    return lines;
  }

  flush(): string[] {
    this.pending += this.decoder.end();
    if (this.pending === "") return [];
    const line = this.pending.replace(/\r$/, "");
    this.pending = "";
    return [line];
  }
}

export class Gate {
  private pending = false;
  private resolve: (() => void) | null = null;

  open(): void {
    this.pending = true;
    this.resolve?.();
    this.resolve = null;
  }

  wait(): Promise<void> {
    if (this.pending) {
      this.pending = false;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.resolve = () => {
        this.pending = false;
        resolve();
      };
    });
  }
}

export function abortError(): Error {
  const error = new Error("aborted");
  error.name = "AbortError";
  return error;
}

export function isAbort(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.message === "aborted");
}

/* ───────────────────────── 启动形态 ───────────────────────── */

export function isCmdShim(exePath: string): boolean {
  return /\.(cmd|bat)$/i.test(exePath);
}

/**
 * Windows 命令行引用（从 claude-code 的现成正确答案搬过来，七家共用）。
 * 参数先过各家的白名单，prompt 永远不进这里；cmd 元字符用 ^ 转义，
 * 避免 /c 字符串被二次解释。
 */
export function quoteCmdArg(value: string): string {
  const clean = value.replace(/[\r\n]/g, " ");
  if (clean === "") return '""';
  // 双引号内 ^ 不再是转义符；含空白或 cmd 元字符时只包双引号（内部双引号转 ""），避免 literal ^ 污染参数。
  if (/[\s^&|<>()%!"]/.test(clean)) return `"${clean.replace(/"/g, '""')}"`;
  return clean;
}

export function quoteCmdLine(args: readonly string[]): string {
  return args.map(quoteCmdArg).join(" ");
}

export interface LaunchSpec {
  command: string;
  args: string[];
  options: SpawnOptions;
}

/**
 * 入口形态统一：.cmd/.bat 一律经 `cmd.exe /d /s /c`（不用 shell:true，
 * 引号会被解释两次）；JS 入口用 node 起；Python 入口（.py）用给定的
 * python 起；其余（.exe / 无扩展名可执行）直接 spawn。
 */
export function launchSpecFor(input: {
  exe: string;
  args: readonly string[];
  platform: NodeJS.Platform;
  options: SpawnOptions;
  nodePath?: string;
  pythonPath?: string;
}): LaunchSpec {
  const options = childSpawnOptions(input.platform, input.options);
  if (isCmdShim(input.exe)) {
    // cmd /d /s /c 会剥掉最外层成对引号，整条命令再套一层引号确保含空格的 exe 路径不被切碎。
    return {
      command: process.env["ComSpec"] ?? "cmd.exe",
      args: ["/d", "/s", "/c", `"${quoteCmdLine([input.exe, ...input.args])}"`],
      options: { ...options, windowsVerbatimArguments: true },
    };
  }
  if (/\.(?:c|m)?js$/i.test(input.exe)) {
    return { command: input.nodePath ?? process.execPath, args: [input.exe, ...input.args], options };
  }
  if (/\.py$/i.test(input.exe) && input.pythonPath) {
    return { command: input.pythonPath, args: [input.exe, ...input.args], options };
  }
  return { command: input.exe, args: [...input.args], options };
}

/** prompt 走 stdin 的统一写法：EPIPE 不拖垮轮次，写完就关。 */
export function writeStdin(child: ChildLike, text: string): void {
  const stdin = child.stdin;
  if (!stdin) return;
  stdin.on("error", () => undefined);
  try {
    stdin.write(text, "utf8", () => {
      try {
        stdin.end();
      } catch {
        // 管道可能已经断了
      }
    });
  } catch {
    // 同上，等退出路径报错
  }
}

/* ───────────────────────── 诊断 ───────────────────────── */

const SAMPLE_LIMIT = 5;
const RAW_TAIL = 20;
export const UNKNOWN_EVENT_WARNING_THRESHOLD = 10;

export interface RunDiagnosticsJson {
  unknown_events: number;
  unknown_kinds: Record<string, number>;
  invalid_lines: number;
  truncated: string[];
  degraded: string[];
  samples: string[];
}

/**
 * 一轮的诊断账：未知事件、无效 JSON、截断、降级，全都计数加采样。
 * 样本进账前先脱敏截断。轮次结束时 summary() 给收据，warning()
 * 给事件流——未知事件超阈值要在卡片上看得见「协议可能变了」。
 */
export class RunDiagnostics {
  private unknownCount = 0;
  private readonly unknownKinds = new Map<string, number>();
  private readonly unknownExcerpts = new Map<string, string>();
  private invalidCount = 0;
  private readonly truncatedNotes: string[] = [];
  private readonly degradedNotes: string[] = [];
  private readonly sampleList: string[] = [];
  readonly rawTail: string[] = [];

  private sample(text: string): void {
    if (this.sampleList.length < SAMPLE_LIMIT) this.sampleList.push(redact(clip(text, 300)));
  }

  /** 没解析出来的原始行（无效 JSON、纯文本噪声）。 */
  invalid(line: string): void {
    this.invalidCount += 1;
    this.sample(line);
    this.raw(line);
  }

  raw(line: string): void {
    this.rawTail.push(line.length > 500 ? line.slice(0, 500) : line);
    if (this.rawTail.length > RAW_TAIL) this.rawTail.shift();
  }

  /** 认得是事件、但适配器没映射的类型。洪流也只采样五条，不撑爆内存。 */
  unknown(kind: string, line?: string): void {
    this.unknownCount += 1;
    const key = kind.slice(0, 80) || "(空)";
    if (this.unknownKinds.size < 32 || this.unknownKinds.has(key)) {
      this.unknownKinds.set(key, (this.unknownKinds.get(key) ?? 0) + 1);
      if (line !== undefined && !this.unknownExcerpts.has(key)) {
        this.unknownExcerpts.set(key, redact(clip(line, 300)));
      }
    }
    if (line !== undefined) this.sample(line);
  }

  truncated(what: string): void {
    if (this.truncatedNotes.length < 10 && !this.truncatedNotes.includes(what)) this.truncatedNotes.push(what);
  }

  degraded(note: string): void {
    if (this.degradedNotes.length < 10 && !this.degradedNotes.includes(note)) this.degradedNotes.push(note);
  }

  get unknownEvents(): number {
    return this.unknownCount;
  }

  get invalidLines(): number {
    return this.invalidCount;
  }

  get clean(): boolean {
    return (
      this.unknownCount === 0 &&
      this.invalidCount === 0 &&
      this.truncatedNotes.length === 0 &&
      this.degradedNotes.length === 0
    );
  }

  excerpt(limit = 300): string {
    return redact(clip(this.rawTail.join("\n"), limit));
  }

  summary(): RunDiagnosticsJson {
    return {
      unknown_events: this.unknownCount,
      unknown_kinds: Object.fromEntries(this.unknownKinds),
      invalid_lines: this.invalidCount,
      truncated: [...this.truncatedNotes],
      degraded: [...this.degradedNotes],
      samples: [...this.sampleList],
    };
  }

  /**
   * 独立 v2 事件：按去重后的原生事件类型产出 `adapter.unknown_event`，
   * 摘录已脱敏截断（每种类型最多一条，避免洪流撑爆事件表）。
   */
  unknownEventItems(): AdapterEvent<"adapter.unknown_event">[] {
    const out: AdapterEvent<"adapter.unknown_event">[] = [];
    for (const nativeType of this.unknownKinds.keys()) {
      out.push({
        type: "adapter.unknown_event",
        data: {
          native_type: nativeType,
          excerpt: this.unknownExcerpts.get(nativeType) ?? "",
        },
      });
    }
    return out;
  }

  /**
   * 给事件流的一条警告（干净时没有）。runtime 把它收进收据诊断，
   * 所以未知事件和截断不会无声无息。
   */
  warning(harness: string): AdapterEvent | null {
    if (this.clean) return null;
    const parts: string[] = [];
    if (this.unknownCount > 0) {
      const kinds = [...this.unknownKinds.entries()].map(([k, n]) => `${k}×${n}`).join("、");
      parts.push(
        this.unknownCount >= UNKNOWN_EVENT_WARNING_THRESHOLD
          ? `${this.unknownCount} 条未知事件（${kinds}），这家的协议可能变了`
          : `${this.unknownCount} 条未知事件（${kinds}）`,
      );
    }
    if (this.invalidCount > 0) parts.push(`${this.invalidCount} 行不是合法 JSON`);
    if (this.truncatedNotes.length > 0) parts.push(`截断：${this.truncatedNotes.join("；")}`);
    if (this.degradedNotes.length > 0) parts.push(`降级：${this.degradedNotes.join("；")}`);
    return {
      type: "adapter.warning",
      data: {
        code:
          this.unknownCount >= UNKNOWN_EVENT_WARNING_THRESHOLD ? "PROTOCOL_MAY_HAVE_CHANGED" : "RUN_DIAGNOSTICS",
        message: `${harness} 本轮诊断：${parts.join("；")}。diagnostics=${JSON.stringify(this.summary())}`,
      },
    };
  }
}

/* ───────────────────────── 子进程主循环 ───────────────────────── */

export interface ChildOutcome {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  spawnError: Error | null;
  stderr: string;
  /** 协议映射给出的致命错误（result.is_error 之类），进程已被整树清理。 */
  fatal: NxcError | null;
  timedOut: boolean;
  /** stderrWatch 命中后提前杀的原因（如 agy 的 OAuth 等待）。 */
  earlyKill: string | null;
  /** stdout 关了但进程不退，宽限期后被我们杀掉。 */
  stdoutClosedEarly: boolean;
  sawText: boolean;
  eventCount: number;
  durationMs: number;
}

export interface RunLineChildOptions {
  harness: string;
  platform: NodeJS.Platform;
  diagnostics: RunDiagnostics;
  isAborted: () => boolean;
  /** 取消时 reject 的 promise；没有就靠 isAborted 轮询。 */
  abortWait?: Promise<never> | undefined;
  /** 总时限。B6-4：null/缺省走默认上限（普通会话也不许无限长跑），0 = 明着不限。 */
  totalTimeoutMs?: number | null | undefined;
  /** 静默这么久发一条「仍在运行」。0 = 不发。默认 60 秒。 */
  silenceNoticeMs?: number | undefined;
  /** stdout 关闭后等进程退出的宽限。默认 5 秒。 */
  stdoutCloseGraceMs?: number | undefined;
  /** stderr 出现特征串就提前杀（agy 未登录等 OAuth、Codex broken pipe）。 */
  stderrWatch?: readonly { pattern: RegExp; reason: string }[] | undefined;
  killHooks?: KillHooks | undefined;
  /** 终局事件到了就不用等 stdout 关（agy stream-json 关 stdin 后才退之类）。 */
  isDone?: (() => boolean) | undefined;
  /** 挂在审批上时总时限暂停（A7 语义，Codex 在自己的 deadline 上做了同一件事）。 */
  isPaused?: (() => boolean) | undefined;
}

export type LineHandler = (line: string) => { events: AdapterEvent[]; fatal?: NxcError | null } | AdapterEvent[];

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export const DEFAULT_TURN_TIMEOUT_MS = 4 * 60 * 60 * 1000;

/**
 * 跑一个 NDJSON/行协议的子进程到结束，事件边到边 yield。
 * 取消抛 AbortError（整树已清）；其余一切结局都装进 ChildOutcome
 * 交给 finalizeRun 判定，适配器不许自己再写成功判定。
 */
export async function* runLineChild(
  child: ChildLike,
  opts: RunLineChildOptions,
  handle: LineHandler,
): AsyncGenerator<AdapterEvent, ChildOutcome> {
  const startedAt = Date.now();
  const gate = new Gate();
  const decoder = new LineDecoder();
  const stderrDecoder = new StringDecoder("utf8");
  const pending: string[] = [];
  let stderr = "";
  let exitCode: number | null = null;
  let signal: NodeJS.Signals | null = null;
  let spawnError: Error | null = null;
  let stdoutDone = false;
  let exited = false;
  let exitedAt: number | null = null;
  let fatal: NxcError | null = null;
  let timedOut = false;
  let earlyKill: string | null = null;
  let stdoutClosedEarly = false;
  let sawText = false;
  let eventCount = 0;
  let lastOutputAt = startedAt;
  let lastNoticeAt = startedAt;

  const stdout = child.stdout ?? Readable.from([]);
  const stderrStream = child.stderr ?? Readable.from([]);
  stdout.on("data", (chunk: Buffer | string) => {
    lastOutputAt = Date.now();
    pending.push(...decoder.push(chunk));
    gate.open();
  });
  stdout.on("end", () => {
    pending.push(...decoder.flush());
    stdoutDone = true;
    gate.open();
  });
  stdout.on("error", () => {
    stdoutDone = true;
    gate.open();
  });
  stderrStream.on("data", (chunk: Buffer | string) => {
    // stderr 不等换行：agy 的「Waiting for authentication」可能就停在半行。
    const text = typeof chunk === "string" ? chunk : stderrDecoder.write(chunk);
    if (text !== "") {
      stderr += text;
      if (stderr.length > 16_384) stderr = stderr.slice(-8192);
      if (earlyKill === null) {
        for (const watch of opts.stderrWatch ?? []) {
          if (watch.pattern.test(stderr)) {
            earlyKill = watch.reason;
            killTree(child, opts.platform, opts.killHooks);
            break;
          }
        }
      }
    }
    gate.open();
  });
  stderrStream.on("error", () => undefined);
  child.once("error", (error) => {
    spawnError = error;
    exited = true;
    stdoutDone = true;
    gate.open();
  });
  child.once("exit", (code, sig) => {
    exitCode = code;
    signal = sig;
    exited = true;
    exitedAt = Date.now();
    gate.open();
  });

  const outcome = (): ChildOutcome => ({
    exitCode,
    signal,
    spawnError,
    stderr: stderr + stderrDecoder.end(),
    fatal,
    timedOut,
    earlyKill,
    stdoutClosedEarly,
    sawText,
    eventCount,
    durationMs: Date.now() - startedAt,
  });

  // B6-4：普通会话以前没设实例超时就是无限长跑，挂死的进程能挂到
  // 天亮。默认四小时——长任务够用，挂死有界；实例里设了就听实例的，
  // 明写 0 才不限。等审批的时间照样暂停计时。
  const totalTimeoutMs = opts.totalTimeoutMs === undefined || opts.totalTimeoutMs === null
    ? DEFAULT_TURN_TIMEOUT_MS
    : opts.totalTimeoutMs;
  let deadline = totalTimeoutMs > 0 ? startedAt + totalTimeoutMs : null;
  let lastTickAt = startedAt;
  const silenceMs = opts.silenceNoticeMs ?? 60_000;

  try {
    for (;;) {
      while (pending.length > 0) {
        if (opts.isAborted()) throw abortError();
        const produced = handle(pending.shift()!);
        const events = Array.isArray(produced) ? produced : produced.events;
        if (!Array.isArray(produced) && produced.fatal) fatal = produced.fatal;
        for (const event of events) {
          eventCount += 1;
          if (event.type === "item.text.delta") sawText = true;
          yield event;
        }
        if (fatal) {
          await killTreeAndWait(child, opts.platform, { isExited: () => exited, waitGate: () => gate.wait(), killHooks: opts.killHooks });
          return outcome();
        }
        if (opts.isDone?.()) {
          // 终局到了：给进程一个短宽限自己退，不退就整树清理。
          const until = Date.now() + (opts.stdoutCloseGraceMs ?? 5_000);
          while (!exited && Date.now() < until && !opts.isAborted()) {
            if (pending.length > 0) break;
            await Promise.race([gate.wait(), sleep(100)]);
          }
          if (pending.length === 0) {
            if (opts.isAborted()) {
              if (!exited) {
                await killTreeAndWait(child, opts.platform, { isExited: () => exited, waitGate: () => gate.wait(), killHooks: opts.killHooks });
              }
              throw abortError();
            }
            if (!exited) {
              await killTreeAndWait(child, opts.platform, { isExited: () => exited, waitGate: () => gate.wait(), killHooks: opts.killHooks });
            }
            return outcome();
          }
          continue;
        }
      }
      if (opts.isAborted()) throw abortError();
      // exit 事件可以抢在 stdout 最后一块数据前面到（真子进程也一样），
      // 所以 exited 不算读完；等 stdout 真关，实在不关才在宽限后收口。
      if (stdoutDone) break;
      if (exitedAt !== null && Date.now() - exitedAt > 2_000) break;
      if (deadline !== null && opts.isPaused?.()) {
        // 等人批的时间整段还给轮次；静默提示也跟着往后挪，别在等审批时喊「没输出」。
        const tick = Date.now();
        deadline += tick - lastTickAt;
        lastOutputAt += tick - lastTickAt;
        lastNoticeAt += tick - lastTickAt;
      }
      lastTickAt = Date.now();
      if (deadline !== null && Date.now() >= deadline) {
        timedOut = true;
        await killTreeAndWait(child, opts.platform, { isExited: () => exited, waitGate: () => gate.wait(), killHooks: opts.killHooks });
        return outcome();
      }
      // 静默只报「仍在运行」，绝不判失败（BUG-A9-2 的公共语义）。
      const now = Date.now();
      if (silenceMs > 0 && now - lastOutputAt >= silenceMs && now - lastNoticeAt >= silenceMs) {
        lastNoticeAt = now;
        yield {
          type: "adapter.warning",
          data: {
            code: "HARNESS_STILL_RUNNING",
            message: `${opts.harness} 已经 ${Math.round((now - lastOutputAt) / 1000)} 秒没输出，进程还活着，继续等（长思考和长工具都正常）`,
          },
        };
      }
      const waits = [gate.wait(), sleep(200)];
      await (opts.abortWait ? Promise.race([...waits, opts.abortWait]) : Promise.race(waits));
    }

    if (!exited) {
      // stdout 关了进程还不退：宽限期后整树清理（Codex broken pipe 实测）。
      const until = Date.now() + (opts.stdoutCloseGraceMs ?? 5_000);
      while (!exited && Date.now() < until) {
        if (opts.isAborted()) throw abortError();
        await Promise.race([gate.wait(), sleep(100)]);
      }
      if (!exited) {
        stdoutClosedEarly = true;
        await killTreeAndWait(child, opts.platform, { isExited: () => exited, waitGate: () => gate.wait(), killHooks: opts.killHooks });
      }
    }
    if (opts.isAborted()) throw abortError();
    return outcome();
  } catch (error) {
    if (isAbort(error) || opts.isAborted()) {
      await killTreeAndWait(child, opts.platform, { isExited: () => exited, waitGate: () => gate.wait(), killHooks: opts.killHooks });
      throw abortError();
    }
    await killTreeAndWait(child, opts.platform, { isExited: () => exited, waitGate: () => gate.wait(), killHooks: opts.killHooks });
    throw error;
  }
}

/**
 * 成功判定只此一份（BUG-A9-3）。返回 null = 成功；有文本没终局算
 * 成功但记降级；退出码 0 加零事件/零文本是协议不匹配，附原始摘要。
 */
export function finalizeRun(input: {
  harness: string;
  outcome: ChildOutcome;
  diagnostics: RunDiagnostics;
  sawTerminal: boolean;
  spawnFailure: (error: unknown) => NxcError;
  /** stderrWatch 提前杀时的分类（agy 未登录）。 */
  earlyKillClass?: "not_logged_in" | undefined;
}): NxcError | null {
  const { outcome, diagnostics } = input;
  const details = { diagnostics: diagnostics.summary(), duration_ms: outcome.durationMs };
  if (outcome.fatal) {
    // 协议层已经分类过；把诊断补进去，别让未知事件无声。
    return new NxcError(outcome.fatal.code, outcome.fatal.message, outcome.fatal.hint, {
      ...outcome.fatal.details,
      ...details,
    });
  }
  if (outcome.spawnError) return input.spawnFailure(outcome.spawnError);
  if (outcome.timedOut) {
    return failureError(classified("timeout", "signal"), `${input.harness} 轮次超时（总时限到点，进程已整树清理）`, details);
  }
  if (outcome.earlyKill !== null) {
    const cls = input.earlyKillClass ?? "not_logged_in";
    return failureError(
      classified(cls, "stderr_text"),
      `${input.harness} ${outcome.earlyKill}：${redact(clip(outcome.stderr, 300))}`,
      details,
    );
  }
  if (input.sawTerminal) return null;
  if (outcome.exitCode !== 0 || outcome.signal !== null) {
    if (outcome.exitCode === null && outcome.signal === null) {
      // stdout 关了、杀了也没等到 exit：没有终局就是没有终局。
      return failureError(
        classified("no_terminal_event", "signal"),
        `${input.harness} 关闭了 stdout 但没退出、也没给终局事件，宽限期后已整树清理。原始输出摘要：${diagnostics.excerpt() || "（空）"}`,
        details,
      );
    }
    const verdict = classifyFailure({
      harness: input.harness,
      exit_code: outcome.exitCode,
      signal: outcome.signal,
      stdout: diagnostics.rawTail.join("\n"),
      stderr: outcome.stderr,
    });
    const tail = redact(clip(outcome.stderr || diagnostics.rawTail.join("\n"), 400));
    const codeText = outcome.signal !== null ? `信号 ${outcome.signal}` : `退出码 ${outcome.exitCode ?? "null"}`;
    return failureError(verdict, tail === "" ? `${input.harness} ${codeText}` : `${input.harness} ${codeText}：${tail}`, details);
  }
  if (outcome.sawText) {
    diagnostics.degraded("退出码 0 且有文本，但没等到终局事件");
    return null;
  }
  return failureError(
    classified("no_terminal_event", "structured_event"),
    `${input.harness} 退出码 0，但没给终局事件也没有文本——协议可能对不上，不当成功算。原始输出摘要：${diagnostics.excerpt() || redact(clip(outcome.stderr, 300)) || "（stdout 和 stderr 都是空的）"}`,
    details,
  );
}

/** spawn 失败的公共判定：ENOENT 是未安装（cwd 已在 spawn 前 stat 过）。 */
export function spawnFailureFor(harness: string, error: unknown, hint: string): NxcError {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === "ENOENT") {
    return failureError(classified("not_installed", "preflight_stat"), `未找到 ${harness} 可执行文件`);
  }
  const message = error instanceof Error ? error.message : `无法启动 ${harness}`;
  const err = failureError(classified("runtime_broken", "stderr_text", "pending_real_call"), message);
  return new NxcError(err.code, err.message, hint, err.details);
}

export { ERROR_CODES };

/* ───────────────────────── JSON-RPC 通道（Codex / Hermes） ───────────────────────── */

export interface RpcMessage {
  id?: unknown;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string };
}

/** 换行分隔 JSON-RPC。无效 JSON 进诊断并以 non-json 交给调用方，不静默丢。 */
export class RpcChannel {
  private readonly lines = new LineDecoder();
  private readonly queue: RpcMessage[] = [];
  private readonly gate = new Gate();
  private closed = false;
  lastOutputAt = Date.now();

  constructor(
    stdout: Readable,
    private readonly diagnostics?: RunDiagnostics,
  ) {
    stdout.on("data", (chunk: Buffer | string) => {
      this.lastOutputAt = Date.now();
      for (const line of this.lines.push(chunk)) this.accept(line);
      this.gate.open();
    });
    stdout.on("end", () => {
      for (const line of this.lines.flush()) this.accept(line);
      this.closed = true;
      this.gate.open();
    });
    stdout.on("error", () => {
      this.closed = true;
      this.gate.open();
    });
  }

  markClosed(): void {
    this.closed = true;
    this.gate.open();
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private accept(line: string): void {
    const trimmed = line.trim();
    if (trimmed === "") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      this.diagnostics?.invalid(trimmed);
      this.queue.push({ method: "non-json", params: { raw: clip(trimmed, 500) } });
      return;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      this.diagnostics?.invalid(trimmed);
      return;
    }
    const record = parsed as Record<string, unknown>;
    const message: RpcMessage = {};
    if ("id" in record) message.id = record["id"];
    if (typeof record["method"] === "string") message.method = record["method"];
    const params = record["params"];
    if (params !== null && typeof params === "object" && !Array.isArray(params)) {
      message.params = params as Record<string, unknown>;
    }
    if ("result" in record) message.result = record["result"];
    const error = record["error"];
    if (error !== null && typeof error === "object" && !Array.isArray(error)) {
      const err = error as Record<string, unknown>;
      message.error = {
        ...(typeof err["code"] === "number" ? { code: Math.trunc(err["code"]) } : {}),
        message: String(err["message"] ?? ""),
      };
    }
    this.queue.push(message);
  }

  /** 单次等待。超时返回 null 只是「这段时间没消息」，调用方不许当轮次结束。 */
  async next(timeoutMs: number, aborted: () => boolean): Promise<RpcMessage | null> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (aborted()) throw abortError();
      const message = this.queue.shift();
      if (message) return message;
      if (this.closed) return null;
      const left = deadline - Date.now();
      if (left <= 0) return null;
      await Promise.race([this.gate.wait(), sleep(Math.min(left, 250))]);
    }
  }
}

/**
 * spawn 前 stat 工作目录。ENOENT 分不开未安装和坏目录（A2 横切结论），
 * 所以坏目录必须在这里就报 bad_cwd，不许等 spawn。
 */
export function resolveWorkspace(
  workspacePath: string | null,
  fallback: () => string,
  stat: (path: string) => { isDirectory(): boolean } | null,
): string {
  if (workspacePath !== null && workspacePath !== "") {
    if (stat(workspacePath)?.isDirectory() !== true) {
      throw failureError(classified("bad_cwd", "preflight_stat"), `工作目录不存在: ${workspacePath}`);
    }
    return workspacePath;
  }
  return fallback();
}

/**
 * 双向 RPC 家（Codex/Hermes gateway）的进程跟踪：stderr 累积（不等
 * 换行）、error/exit 都挂监听、退出时关通道。主循环还是各家的协议，
 * 但「stdout 关了进程还活着」和成功判定走 finalizeRun 同一份。
 */
export interface TrackedChild {
  channel: RpcChannel;
  stderr(): string;
  exitCode(): number | null;
  signal(): NodeJS.Signals | null;
  spawnError(): Error | null;
  exited(): boolean;
  outcome(extra: { fatal?: NxcError | null; timedOut?: boolean; sawText?: boolean }): ChildOutcome;
}

export function trackRpcChild(child: ChildLike, diagnostics: RunDiagnostics): TrackedChild {
  const startedAt = Date.now();
  const channel = new RpcChannel(child.stdout ?? Readable.from([]), diagnostics);
  const decoder = new StringDecoder("utf8");
  let stderr = "";
  let exitCode: number | null = null;
  let signal: NodeJS.Signals | null = null;
  let spawnError: Error | null = null;
  let exited = false;
  const err = child.stderr ?? Readable.from([]);
  err.on("data", (chunk: Buffer | string) => {
    stderr += typeof chunk === "string" ? chunk : decoder.write(chunk);
    if (stderr.length > 16_384) stderr = stderr.slice(-8192);
  });
  err.on("error", () => undefined);
  child.stdin?.on("error", () => undefined);
  child.once("error", (error) => {
    spawnError = error;
    exited = true;
    channel.markClosed();
  });
  child.once("exit", (code, sig) => {
    exitCode = code;
    signal = sig;
    exited = true;
    channel.markClosed();
  });
  return {
    channel,
    stderr: () => stderr,
    exitCode: () => exitCode,
    signal: () => signal,
    spawnError: () => spawnError,
    exited: () => exited,
    outcome: (extra) => ({
      exitCode,
      signal,
      spawnError,
      stderr,
      fatal: extra.fatal ?? null,
      timedOut: extra.timedOut ?? false,
      earlyKill: null,
      stdoutClosedEarly: channel.isClosed && !exited,
      sawText: extra.sawText ?? false,
      eventCount: 0,
      durationMs: Date.now() - startedAt,
    }),
  };
}
