/**
 * C1 单实例锁：同一个数据目录只能有一个 runtime 在跑。
 *
 * 双实例不是小毛病——租约、预算预留、记忆 CAS 全都假设只有一个写者，
 * 两个进程一起跑会互相把对方的恢复逻辑当成崩溃残留清掉。
 *
 * 实现用排他创建锁文件（O_EXCL，三平台都成立），里面记 pid 和启动时间。
 * 锁被占时看 pid 还活着没：活着就拒绝并说清是谁，死了才当陈旧锁回收。
 * pid 复用理论上能误判成活着，代价是用户手动删一次锁文件，错误信息里写明了路径。
 */
import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";

export interface InstanceLock {
  readonly file: string;
  release(): void;
}

interface LockInfo {
  pid: number;
  hostname: string;
  started_at: string;
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM = 进程在，只是不是我们的。ESRCH 才是真没了。
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readLock(file: string): LockInfo | null {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    if (typeof parsed["pid"] !== "number") return null;
    return {
      pid: parsed["pid"],
      hostname: typeof parsed["hostname"] === "string" ? parsed["hostname"] : "",
      started_at: typeof parsed["started_at"] === "string" ? parsed["started_at"] : "",
    };
  } catch {
    return null;
  }
}

/** 拿锁，拿不到直接抛错（调用方别吞——静默继续就是双实例）。 */
export function acquireInstanceLock(dataDir: string): InstanceLock {
  const dir = join(dataDir, "runtime");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "instance.lock");
  const mine: LockInfo = {
    pid: process.pid,
    hostname: hostname(),
    started_at: new Date().toISOString(),
  };

  const payload = JSON.stringify(mine, null, 2);

  for (let attempt = 0; attempt < 4; attempt += 1) {
    // 写完临时文件再 hardlink 到锁路径，避免 `wx` 创建后尚未写完 JSON 时被竞争者误判为损坏锁删掉。
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    let created = false;
    try {
      writeFileSync(tmp, payload, { encoding: "utf8", flag: "wx" });
      try {
        linkSync(tmp, file);
        created = true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "EEXIST") throw error;
        // 某些文件系统不支持 hardlink：退回排他创建。
        writeFileSync(file, payload, { encoding: "utf8", flag: "wx" });
        created = true;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    } finally {
      rmSync(tmp, { force: true });
    }
    if (created) {
      let released = false;
      return {
        file,
        release: () => {
          if (released) return;
          released = true;
          // 只删自己那把锁：期间要是被人手动清掉又被别人拿了，不能顺手删别人的。
          const current = readLock(file);
          if (current?.pid === mine.pid && current.started_at === mine.started_at) {
            rmSync(file, { force: true });
          }
        },
      };
    }
    const holder = readLock(file);
    if (holder !== null && holder.hostname === mine.hostname && pidAlive(holder.pid)) {
      throw new Error(
        `这个数据目录已经有一个 NexusCore runtime 在跑（pid ${holder.pid}，${holder.started_at} 启动，锁文件 ${file}）。` +
          "先关掉那个实例；如果确定它已经不在了，删掉锁文件再启动。",
      );
    }
    if (holder !== null && holder.hostname !== "" && holder.hostname !== mine.hostname) {
      // 共享目录上另一台机器的锁，本机验不了它死活，保守拒绝。
      throw new Error(
        `数据目录被另一台机器（${holder.hostname}，pid ${holder.pid}）的 NexusCore 锁着（${file}）。` +
          "确认那台机器已经退出后，删掉锁文件再启动。",
      );
    }
    if (holder === null) {
      // 刚建出来还没写完的旧式锁文件给一点缓冲，避免误删并发启动者的锁。
      try {
        if (Date.now() - statSync(file).mtimeMs < 2000 && attempt < 2) continue;
      } catch {
        continue;
      }
    }
    // 持有者已死或锁文件确认损坏：回收后重试排他创建，竞争者只有一个能赢。
    rmSync(file, { force: true });
  }
  throw new Error(`拿不到单实例锁（${file}），可能有另一个 NexusCore 正在同时启动`);
}
