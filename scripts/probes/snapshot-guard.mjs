// A2 受保护路径快照守卫（S1A-5 的本项目重写；旧 docs/VERIFY_ENV.md 指向
// 旧工作区，snapshot_guard.py 在本仓库不存在）。
//
// 规矩：跑任何探针 / 真测之前对受保护路径拍快照，跑完再拍一次比对。
// 只要有任何新增、删除、内容或元数据变化，这次验证作废并报警——探针
// 本应只写自己的隔离 HOME / 数据目录，写到用户真实目录说明隔离失效。
//
// 快照只记元数据与内容哈希，绝不读出文件内容入库。超过哈希上限的文件
// 只记大小 + mtime 并标 hashed:false，比对时按这两项判变化。
//
// CLI：
//   node snapshot-guard.mjs snapshot --out before.json [--path P ...]
//   node snapshot-guard.mjs check --before before.json   # 退出码 0 干净 / 2 有变化
// 不给 --path 时用 defaultProtectedPaths()（真实 HOME 下各家原目录）。
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const HASH_LIMIT_BYTES = 16 * 1024 * 1024;

/** 用户真实目录下各家原目录 + NexusCore 真实数据目录的常见位置。 */
export function defaultProtectedPaths(home = homedir()) {
  return [
    ".claude", ".claude.json", ".codex", ".gemini", ".hermes", ".minimax",
    ".dsh", ".config/dsh", ".local/share/cc-haha-cli", ".local/bin/cc-haha.cmd",
    ".config/claude", ".config/codex", ".config/antigravity",
    ".nexuscore", ".config/nexuscore", ".local/share/nexuscore",
  ].map((p) => join(home, p));
}

function snapshotOne(path, entries, depth = 0) {
  let st;
  try {
    st = lstatSync(path);
  } catch {
    entries[path] = { exists: false };
    return;
  }
  if (st.isSymbolicLink()) {
    entries[path] = { exists: true, type: "symlink", target: readlinkSync(path) };
    return;
  }
  if (st.isDirectory()) {
    entries[path] = { exists: true, type: "dir" };
    if (depth > 12) return;
    for (const name of readdirSync(path).sort()) snapshotOne(join(path, name), entries, depth + 1);
    return;
  }
  const entry = {
    exists: true,
    type: st.isFile() ? "file" : "other",
    size: st.size,
    mtime_ms: Math.round(st.mtimeMs),
    hashed: false,
  };
  if (st.isFile() && st.size <= HASH_LIMIT_BYTES) {
    try {
      entry.sha256 = createHash("sha256").update(readFileSync(path)).digest("hex");
      entry.hashed = true;
    } catch {
      entry.unreadable = true;
    }
  }
  entries[path] = entry;
}

export function takeSnapshot(paths) {
  const entries = {};
  for (const p of paths) snapshotOne(p, entries);
  return { schema: "nexuscore.snapshot/1", taken_at: new Date().toISOString(), roots: paths, entries };
}

export function diffSnapshots(before, after) {
  const changes = [];
  const keys = new Set([...Object.keys(before.entries), ...Object.keys(after.entries)]);
  for (const key of [...keys].sort()) {
    const a = before.entries[key];
    const b = after.entries[key];
    if (!a || (a.exists === false && b?.exists)) { changes.push({ path: key, kind: "added" }); continue; }
    if (!b || (a.exists && b.exists === false)) { changes.push({ path: key, kind: "removed" }); continue; }
    if (!a.exists && !b.exists) continue;
    if (a.type !== b.type) { changes.push({ path: key, kind: "type-changed", from: a.type, to: b.type }); continue; }
    if (a.type === "symlink" && a.target !== b.target) { changes.push({ path: key, kind: "symlink-retargeted" }); continue; }
    if (a.type === "file") {
      if (a.hashed && b.hashed) {
        if (a.sha256 !== b.sha256) changes.push({ path: key, kind: "content-changed" });
      } else if (a.size !== b.size || a.mtime_ms !== b.mtime_ms) {
        changes.push({ path: key, kind: "metadata-changed-unhashed", size: [a.size, b.size], mtime_ms: [a.mtime_ms, b.mtime_ms] });
      }
    }
  }
  return { clean: changes.length === 0, changes };
}

/** 包住一段探针：前后快照，返回 `{ result, guard }`（调用方需检查 `guard.clean`，脏了应作废验证）。 */
export async function guarded(paths, fn) {
  const before = takeSnapshot(paths);
  const result = await fn();
  const diff = diffSnapshots(before, takeSnapshot(paths));
  return { result, guard: diff };
}

// `file://${process.argv[1]}` 在 Windows 上拼出来是 file://D:\...，和
// import.meta.url 的 file:///D:/... 永远对不上，CLI 在那边会静默什么都不做。
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, ...rest] = process.argv.slice(2);
  const opt = (name) => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : null; };
  const paths = rest.flatMap((a, i) => (a === "--path" ? [rest[i + 1]] : []));
  if (cmd === "snapshot") {
    const snap = takeSnapshot(paths.length ? paths : defaultProtectedPaths());
    const out = opt("--out");
    if (out) writeFileSync(out, JSON.stringify(snap, null, 2));
    console.log(`快照完成：${Object.keys(snap.entries).length} 个条目${out ? ` -> ${out}` : ""}`);
  } else if (cmd === "check") {
    const before = JSON.parse(readFileSync(opt("--before"), "utf8"));
    const diff = diffSnapshots(before, takeSnapshot(before.roots));
    if (diff.clean) console.log("守卫干净：受保护路径无变化");
    else {
      console.error(`守卫报警：${diff.changes.length} 处变化，这次验证作废`);
      for (const c of diff.changes) console.error(`  ${c.kind}  ${c.path}`);
      process.exit(2);
    }
  } else {
    console.error("用法：snapshot-guard.mjs snapshot --out F [--path P...] | check --before F");
    process.exit(1);
  }
}
export { existsSync as _existsSync };
