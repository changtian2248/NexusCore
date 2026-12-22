/**
 * 测试用假子进程（A9 收成一份，以前六家各抄一份）。
 * pid 固定 4242 且不在真进程登记表里，killTree 只调它的 kill()，
 * 永远不会真杀系统里的同号进程。stdout 可以按 Buffer 块推，
 * UTF-8 分片和半行这类故障注入就靠它。
 */
import { EventEmitter } from "node:events";
import { Readable, Writable } from "node:stream";
import type { ChildLike } from "./process.js";

export interface FakeProcess extends ChildLike {
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  killed: boolean;
  stdinText: string;
  stdinEnded: boolean;
}

export function fakeChild(options: {
  stdout?: (string | Buffer)[];
  stderr?: (string | Buffer)[];
  exitCode?: number;
  signal?: NodeJS.Signals | null;
  hang?: boolean;
  /** stdout 关了但进程不退（Codex broken pipe 形态）。kill 后才退。 */
  stdoutClosesButHangs?: boolean;
  spawnError?: NodeJS.ErrnoException;
  /** 每块之间的延迟，长静默测试用。 */
  chunkDelayMs?: number;
  pid?: number;
}): FakeProcess {
  const stdout = new Readable({ read() {} });
  const stderr = new Readable({ read() {} });
  const emitter = new EventEmitter();
  let exited = false;
  const exit = (code: number | null, signal: NodeJS.Signals | null): void => {
    if (exited) return;
    exited = true;
    emitter.emit("exit", code, signal);
  };
  const proc: FakeProcess = {
    stdin: new Writable({
      write(chunk, _enc, cb) {
        proc.stdinText += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
        cb();
      },
      final(cb) {
        proc.stdinEnded = true;
        cb();
      },
    }),
    stdout,
    stderr,
    pid: options.pid ?? 4242,
    killed: false,
    stdinText: "",
    stdinEnded: false,
    kill() {
      proc.killed = true;
      queueMicrotask(() => {
        try { stdout.push(null); } catch { /* 已关 */ }
        try { stderr.push(null); } catch { /* 已关 */ }
        exit(null, "SIGKILL");
      });
      return true;
    },
    once(event: "error" | "exit", listener: (...args: never[]) => void) {
      emitter.once(event, listener as (...args: unknown[]) => void);
      return proc;
    },
  };
  void (async () => {
    await Promise.resolve();
    if (options.spawnError) {
      try { stdout.push(null); } catch { /* 已关 */ }
      try { stderr.push(null); } catch { /* 已关 */ }
      emitter.emit("error", options.spawnError);
      return;
    }
    for (const chunk of options.stderr ?? []) stderr.push(chunk);
    if (options.hang) return;
    for (const chunk of options.stdout ?? []) {
      if (options.chunkDelayMs) await new Promise((r) => setTimeout(r, options.chunkDelayMs));
      if (exited) return;
      stdout.push(chunk);
    }
    stdout.push(null);
    stderr.push(null);
    if (options.stdoutClosesButHangs) return;
    queueMicrotask(() => exit(options.signal ? null : (options.exitCode ?? 0), options.signal ?? null));
  })();
  return proc;
}
