import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * 轮次临时文件（BUG-A4-2）。
 *
 * 原来的 unlinkQuiet 有两个毛病：临时 settings/prompt 用默认权限写，
 * Windows 上被占用删不掉时静默吞掉。临时 settings 里可能有明文密钥，
 * 删不掉又没人知道，这是最糟的组合。
 *
 * 现在：0600 写；删不掉不拖垮轮次（这条原来的行为是对的，保留），
 * 但留一条非敏感告警并进重试队列，服务端启动和每次写新临时文件时
 * 顺手重试。队列文件里只有路径、种类和错误码，永远没有内容。
 */

export interface CleanupQueueEntry {
  path: string;
  kind: string;
  attempts: number;
  last_error: string | null;
  queued_at: string;
  last_attempt_at: string | null;
}

export interface TempFileOptions {
  /** 测试注入：模拟 Windows 占用。 */
  rm?: (path: string) => void;
  warn?: (message: string) => void;
  now?: () => string;
}

const QUEUE_NAME = ".cleanup-queue.json";

function queuePath(dataDir: string): string {
  return join(dataDir, "tmp", QUEUE_NAME);
}

export function readCleanupQueue(dataDir: string): CleanupQueueEntry[] {
  try {
    const parsed = JSON.parse(readFileSync(queuePath(dataDir), "utf8")) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: CleanupQueueEntry[] = [];
    for (const item of parsed) {
      if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec["path"] !== "string" || rec["path"] === "") continue;
      out.push({
        path: rec["path"],
        kind: typeof rec["kind"] === "string" ? rec["kind"] : "unknown",
        attempts:
          typeof rec["attempts"] === "number" && Number.isFinite(rec["attempts"]) && rec["attempts"] >= 0
            ? Math.trunc(rec["attempts"])
            : 0,
        last_error: typeof rec["last_error"] === "string" ? rec["last_error"] : null,
        queued_at: typeof rec["queued_at"] === "string" ? rec["queued_at"] : "",
        last_attempt_at: typeof rec["last_attempt_at"] === "string" ? rec["last_attempt_at"] : null,
      });
    }
    return out;
  } catch {
    return [];
  }
}

function writeCleanupQueue(dataDir: string, entries: CleanupQueueEntry[]): void {
  const dir = join(dataDir, "tmp");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(queuePath(dataDir), `${JSON.stringify(entries, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "UNKNOWN";
}

/** 写一份 0600 的轮次临时文件，顺手重试一遍清理队列。 */
export function writeRestrictedTemp(
  dataDir: string,
  name: string,
  content: string,
  options: TempFileOptions = {},
): string {
  const dir = join(dataDir, "tmp");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  retryQueuedCleanups(dataDir, options);
  const file = join(dir, `${randomUUID()}.${name}`); // 后缀留在末尾，工具可能按扩展名认文件
  writeFileSync(file, content, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    // Windows 上 chmod 不保证；ACL 收紧是打包阶段的事，不在这里假装。
  }
  return file;
}

/**
 * 删轮次临时文件。删不掉：告警 + 入队，绝不抛——清理失败不能变成轮次失败，
 * 但也不能再没人知道。
 */
export function removeTempFile(
  dataDir: string,
  path: string,
  kind: string,
  options: TempFileOptions = {},
): boolean {
  const rm = options.rm ?? ((target: string) => rmSync(target, { force: true }));
  const now = options.now ?? (() => new Date().toISOString());
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      rm(path);
      if (!existsSync(path)) return true;
      lastError = new Error("rm 之后文件还在");
    } catch (error) {
      lastError = error;
    }
  }
  const code = errorCode(lastError);
  const warn = options.warn ?? ((message: string) => console.warn(message));
  // 非敏感告警：路径和错误码够排障了，内容一个字都不带。
  warn(
    `[nexuscore] 临时文件没删掉（${kind}，${code}）：${path}。已进清理重试队列，` +
      "服务端下次启动或下轮运行时会再删；这类文件可能含凭据，别手动转发它。",
  );
  const entries = readCleanupQueue(dataDir).filter((entry) => entry.path !== path);
  entries.push({
    path,
    kind,
    attempts: 3,
    last_error: code,
    queued_at: now(),
    last_attempt_at: now(),
  });
  try {
    writeCleanupQueue(dataDir, entries);
  } catch {
    // 队列都写不进去时告警已经发出去了，不再叠一层失败。
  }
  return false;
}

/** 重试队列。删掉的出队，还删不掉的记次数留着。返回还剩几条。 */
export function retryQueuedCleanups(dataDir: string, options: TempFileOptions = {}): number {
  const entries = readCleanupQueue(dataDir);
  if (entries.length === 0) return 0;
  const rm = options.rm ?? ((target: string) => rmSync(target, { force: true }));
  const now = options.now ?? (() => new Date().toISOString());
  const remaining: CleanupQueueEntry[] = [];
  for (const entry of entries) {
    try {
      rm(entry.path);
      if (existsSync(entry.path)) throw new Error("rm 之后文件还在");
    } catch (error) {
      remaining.push({
        ...entry,
        attempts: entry.attempts + 1,
        last_error: errorCode(error),
        last_attempt_at: now(),
      });
    }
  }
  try {
    writeCleanupQueue(dataDir, remaining);
  } catch {
    // 同上，不叠失败。
  }
  return remaining.length;
}
