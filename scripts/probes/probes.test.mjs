// A2 录制器 + 快照守卫的自有测试：node --test scripts/probes/
// 全部用本机 node 造的假进程，不碰任何真实 harness、不联网。
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { getSystemErrorName } from "node:util";
import { basename, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createRedactor, recordProbe, RedactionError, startRecording } from "./recorder.mjs";
import { defaultProtectedPaths, diffSnapshots, guarded, takeSnapshot } from "./snapshot-guard.mjs";

const FAKE_KEY = "sk-ant-fakeprobe0123456789abcdef";
const baseEnv = { PATH: process.env.PATH, HOME: "/tmp/probe-home" };
const node = (script) => ({ command: process.execPath, args: ["-e", script], env: baseEnv, cwd: tmpdir() });

test("显式秘密在 argv/stdin/stdout/stderr 四处都被抹掉", async () => {
  const ev = await recordProbe({
    ...node(`process.stdout.write("out ${FAKE_KEY} "+process.argv[1]);process.stderr.write("err ${FAKE_KEY}");let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>process.stdout.write(" in:"+d))`),
    args: ["-e", `process.stdout.write("out ${FAKE_KEY} "+process.argv[1]);process.stderr.write("err ${FAKE_KEY}");let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>process.stdout.write(" in:"+d))`, FAKE_KEY],
    stdin: `hello ${FAKE_KEY}`,
    secrets: [FAKE_KEY],
  });
  assert.ok(!JSON.stringify(ev).includes(FAKE_KEY));
  assert.ok(ev.stdout.text.includes("<redacted:explicit-secret>"));
  assert.equal(ev.exit.code, 0);
});

test("没登记的凭据形态也按模式抹：sk-/Bearer/JWT/kv/URL 口令/邮箱", () => {
  const { redact, assertClean } = createRedactor();
  const dirty = [
    "key sk-proj-abcdefgh12345678",
    "Authorization: Bearer abcdef1234567890XYZ",
    "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturepart",
    '"api_key": "totallysecretvalue"',
    "ANTHROPIC_API_KEY=plainsecretvalue",
    "https://user:hunter2pass@example.com/x",
    "mail someone@example.com",
    "ghp_abcdefghijklmnopqrstuvwxyz0123",
  ].join("\n");
  const clean = redact(dirty);
  for (const s of ["sk-proj", "abcdef1234567890", "eyJhbGci", "totallysecretvalue", "plainsecretvalue", "hunter2pass", "someone@example", "ghp_"]) {
    assert.ok(!clean.includes(s), `残留 ${s}: ${clean}`);
  }
  assertClean(clean); // 抹完必须能过自己的残留扫描
});

test("用户名从三类 home 路径里抹掉，已知根换占位符", () => {
  const { redact, assertClean } = createRedactor({ pathMap: [["/tmp/a2/home", "<PROBE_HOME>"], ["/tmp/a2", "<PROBE>"]] });
  const clean = redact("/tmp/a2/home/.claude /tmp/a2/work /home/zhangsan/.codex /Users/lisi/x C:\\Users\\wangwu\\AppData D:/Users/zhaoliu/y");
  assert.equal(clean, "<PROBE_HOME>/.claude <PROBE>/work /home/<user>/.codex /Users/<user>/x C:\\Users\\<user>\\AppData D:/Users/<user>/y");
  assertClean(clean);
});

test("UUID 稳定映射：同一个 id 全文同名，不同 id 不同名", () => {
  const { redact } = createRedactor();
  const a = "11111111-2222-4333-8444-555555555555";
  const b = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  assert.equal(redact(`${a} ${b} ${a}`), "<uuid-1> <uuid-2> <uuid-1>");
});

test("抹不干净就拒绝产出：残留扫描对漏网形态抛 RedactionError", () => {
  const { assertClean } = createRedactor({ secrets: ["my-explicit-secret"] });
  assert.throws(() => assertClean("x my-explicit-secret y"), RedactionError);
  assert.throws(() => assertClean("Bearer abcdef1234567890"), RedactionError);
  assert.throws(() => assertClean("/home/realuser/.claude"), RedactionError);
  assert.throws(() => assertClean("id 11111111-2222-4333-8444-555555555555"), RedactionError);
});

test("env 只记键名：凭据值不进证据，白名单路径值脱敏后保留", async () => {
  const ev = await recordProbe({
    ...node(""),
    env: { ...baseEnv, ANTHROPIC_API_KEY: FAKE_KEY, CLAUDE_CONFIG_DIR: "/home/realuser/.claude" },
    secrets: [FAKE_KEY],
  });
  assert.ok(ev.env.keys.includes("ANTHROPIC_API_KEY"));
  assert.ok(!("ANTHROPIC_API_KEY" in ev.env.public_values));
  assert.equal(ev.env.public_values.CLAUDE_CONFIG_DIR, "/home/<user>/.claude");
  assert.ok(!JSON.stringify(ev).includes(FAKE_KEY));
});

test("退出码、stderr、字节数、时序如实记录", async () => {
  const ev = await recordProbe(node('process.stderr.write("boom\\n");setTimeout(()=>{process.stdout.write("late\\n");process.exit(3)},60)'));
  assert.equal(ev.exit.code, 3);
  assert.equal(ev.stderr.text, "boom\n");
  assert.equal(ev.stdout.bytes, 5);
  assert.ok(ev.timing.duration_ms >= 50);
  assert.ok(ev.timing.first_byte_ms !== null && ev.timing.first_byte_ms <= ev.timing.duration_ms);
  assert.equal(ev.timing.stdout_chunks.reduce((n, c) => n + c.bytes, 0), 5);
});

test("未安装形态：ENOENT 记 spawn_error，不抛", async () => {
  const ev = await recordProbe({ command: join(tmpdir(), "a2-definitely-not-installed", "bin"), args: ["-p", "x"], env: baseEnv, cwd: tmpdir() });
  assert.equal(ev.exit.spawn_error.code, "ENOENT");
  // 数字是 libuv 的平台 errno，不是进程退出码：Linux -2，Windows -4058
  // （UV_ENOENT，第一次 CI 真跑就是这么红的）。让 Node 自己把本机数字翻回
  // 名字来断言，两个平台都真验「录制器如实记了这个数字」，不写死任何一边，
  // 也不猜 os.constants 的符号约定。
  assert.equal(getSystemErrorName(ev.exit.spawn_error.errno), "ENOENT");
  assert.ok(
    ev.exit.code === null || ev.exit.code === ev.exit.spawn_error.errno,
    `spawn 失败的 close 码应该是 spawn_error.errno ${ev.exit.spawn_error.errno} 或 null，实得 ${ev.exit.code}`,
  );
});

test("工作目录不存在：spawn_error 也是 ENOENT（和未安装同码，调用方必须先查 cwd）", async () => {
  const ev = await recordProbe({ ...node(""), cwd: join(tmpdir(), "a2-no-such-dir-xyz") });
  assert.equal(ev.exit.spawn_error.code, "ENOENT");
});

test("超时：录制器杀整棵树并标 timed_out", async () => {
  const ev = await recordProbe({ ...node("setInterval(()=>{},1000)"), timeoutMs: 200 });
  assert.equal(ev.exit.timed_out, true);
  assert.equal(ev.exit.killed_by_recorder.signal, "SIGKILL");
  // Windows 上整树杀走 taskkill /T /F（.cmd 垫片的真进程只杀垫片杀不掉），
  // 被杀进程回的是退出码不是信号——signal 在那边如实为 null，不许编一个。
  if (process.platform === "win32") assert.notEqual(ev.exit.code, 0);
  else assert.equal(ev.exit.signal, "SIGKILL");
  assert.ok(ev.timing.duration_ms < 5000);
});

test("被杀：killAfterMs 记信号与时刻", async () => {
  const ev = await recordProbe({ ...node('process.stdout.write("ready\\n");setInterval(()=>{},1000)'), killAfterMs: 900, killSignal: "SIGTERM" });
  assert.equal(ev.exit.killed_by_recorder.signal, "SIGTERM");
  assert.equal(ev.stdout.text, "ready\n");
});

test("stdout 提前关闭被记录，录制器不挂", async () => {
  const ev = await recordProbe({
    ...node('const t=setInterval(()=>{try{process.stdout.write("x".repeat(4096))}catch{}},10);setTimeout(()=>{clearInterval(t);process.exit(0)},400);process.stdout.on("error",()=>process.exit(7))'),
    closeStdoutAfterMs: 100,
    timeoutMs: 5000,
  });
  assert.ok(ev.exit.stdout_closed_by_recorder);
  assert.ok(ev.exit.code === 0 || ev.exit.code === 7 || ev.exit.signal);
});

test("交互会话：waitForStdout 拿到 id 再发下一条（codex JSON-RPC 驱动方式）", async () => {
  const s = startRecording(node(`
    let buf="";process.stdin.on("data",c=>{buf+=c;const lines=buf.split("\\n").filter(Boolean);
      if(lines.length===1) process.stdout.write(JSON.stringify({id:1,result:{thread:{id:"thread-42"}}})+"\\n");
      if(lines.length===2){process.stdout.write("got:"+lines[1]+"\\n");process.exit(0)}})`));
  s.send('{"id":1,"method":"thread/start"}\n');
  const text = await s.waitForStdout(/thread-42/, 3000);
  const id = JSON.parse(text.trim().split("\n")[0]).result.thread.id;
  s.send(JSON.stringify({ id: 2, method: "turn/start", params: { threadId: id } }) + "\n");
  const ev = await s.finish();
  assert.ok(ev.stdout.text.includes("thread-42"));
  assert.equal(ev.stdin.length, 2);
  assert.equal(ev.exit.code, 0);
});

test("非 UTF-8 输出不炸，标 valid_utf8:false", async () => {
  const ev = await recordProbe(node("process.stdout.write(Buffer.from([0xff,0xfe,0x41]))"));
  assert.equal(ev.stdout.valid_utf8, false);
  assert.equal(ev.stdout.bytes, 3);
});

// ---- 快照守卫 ----

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "a2-guard-"));
  mkdirSync(join(root, "sub"));
  writeFileSync(join(root, "auth.json"), '{"fake":true}');
  writeFileSync(join(root, "sub", "config.toml"), "x=1\n");
  return root;
}

test("守卫：没变化就是干净，包括不存在的路径", () => {
  const root = fixture();
  const paths = [root, join(root, "never-existed")];
  assert.equal(diffSnapshots(takeSnapshot(paths), takeSnapshot(paths)).clean, true);
  rmSync(root, { recursive: true, force: true });
});

test("守卫：新增/删除/改内容/新建原不存在目录都抓得到", () => {
  const root = fixture();
  const ghost = join(root, "..", `a2-ghost-${process.pid}`);
  const before = takeSnapshot([root, ghost]);
  writeFileSync(join(root, "new.log"), "leak");
  writeFileSync(join(root, "auth.json"), '{"fake":false}');
  rmSync(join(root, "sub", "config.toml"));
  mkdirSync(ghost);
  const diff = diffSnapshots(before, takeSnapshot([root, ghost]));
  assert.equal(diff.clean, false);
  // basename，别 split("/")：Windows 上守卫记的是反斜杠路径，按 "/" 切
  // 切不开，键变成整条路径，kinds["new.log"] 就是 undefined（CI 上实测）。
  const kinds = Object.fromEntries(diff.changes.map((c) => [basename(c.path), c.kind]));
  assert.equal(kinds["new.log"], "added");
  assert.equal(kinds["auth.json"], "content-changed");
  assert.equal(kinds["config.toml"], "removed");
  assert.ok(diff.changes.some((c) => c.path === ghost && c.kind === "added"));
  rmSync(root, { recursive: true, force: true });
  rmSync(ghost, { recursive: true, force: true });
});

test("守卫：同大小改内容靠哈希抓（mtime 骗不过）", () => {
  const root = fixture();
  const before = takeSnapshot([root]);
  writeFileSync(join(root, "auth.json"), '{"fake":truX}');
  assert.equal(diffSnapshots(before, takeSnapshot([root])).changes[0].kind, "content-changed");
  rmSync(root, { recursive: true, force: true });
});

test("守卫：符号链接改向抓得到；guarded() 包住一段工作", async (t) => {
  const root = fixture();
  try {
    symlinkSync(join(root, "auth.json"), join(root, "link"));
  } catch (e) {
    // Windows 没开开发者模式时建符号链接要管理员权限——这是测试机器的能力问题，
    // 不是守卫的。明确 skip 并写清原因，别让 CI 在那边假红，也别静默吞。
    if (process.platform === "win32" && (e.code === "EPERM" || e.code === "EACCES")) {
      t.skip(`win32 无符号链接权限（${e.code}），这条只在能建链接的机器上验`);
      rmSync(root, { recursive: true, force: true });
      return;
    }
    throw e;
  }
  const { result, guard } = await guarded([root], async () => {
    rmSync(join(root, "link"));
    symlinkSync(join(root, "sub"), join(root, "link"));
    return 42;
  });
  assert.equal(result, 42);
  assert.equal(guard.changes[0].kind, "symlink-retargeted");
  rmSync(root, { recursive: true, force: true });
});

test("默认受保护路径覆盖七家原目录", () => {
  const paths = defaultProtectedPaths("/home/someone");
  for (const p of [".claude", ".codex", ".gemini", ".hermes", ".minimax", ".dsh", "cc-haha-cli"]) {
    assert.ok(paths.some((x) => x.includes(p)), `缺 ${p}`);
  }
});

test("守卫 CLI 真能跑：snapshot 落盘，脏了 check 退出 2", () => {
  // 入口判断以前是 `file://${process.argv[1]}`，Windows 上和 import.meta.url
  // 永远对不上，CLI 静默什么都不做还退 0——守卫假装干净比没守卫更危险。
  const root = fixture();
  const cli = fileURLToPath(new URL("./snapshot-guard.mjs", import.meta.url));
  const before = join(root, "..", `a2-before-${process.pid}.json`);
  const run = (args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
  const snap = run(["snapshot", "--out", before, "--path", root]);
  assert.equal(snap.status, 0, snap.stderr);
  assert.match(snap.stdout, /快照完成/);
  assert.equal(run(["check", "--before", before]).status, 0);
  writeFileSync(join(root, "leak.log"), "x");
  const dirty = run(["check", "--before", before]);
  assert.equal(dirty.status, 2, `脏了必须退 2，实得 ${dirty.status}: ${dirty.stdout}${dirty.stderr}`);
  assert.match(dirty.stderr, /leak\.log/);
  rmSync(root, { recursive: true, force: true });
  rmSync(before, { force: true });
});
