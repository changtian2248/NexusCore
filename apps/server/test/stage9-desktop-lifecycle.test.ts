import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { test } from "node:test";
import {
  ADAPTER_PROTOCOL_VERSION,
  type AdapterEvent,
  type AdapterRun,
  type AdapterRunInput,
  type HarnessAdapter,
} from "@nexuscore/contracts";
import { killTree, markRealChild } from "../src/adapters/common/process.js";
import { createApp } from "../src/app.js";
import { GLOBAL_PAUSE_KV_KEY } from "../src/desktop/global-pause.js";
import {
  AUTOSTART_REG_KEY,
  AUTOSTART_REG_VALUE,
  AutostartManager,
  AutostartValidationError,
  buildWindowsRegArgs,
  linuxAutostartPath,
  macosLaunchAgentPath,
  parseLinuxDesktopEntry,
  parseMacosLaunchAgentPlist,
  renderLinuxDesktopEntry,
} from "../src/desktop/autostart.js";

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

test("Autostart Linux (XDG): real enable/parse/disable, escaping, default off, and validation", () => {
  const dir = tempDir("nxc-autostart-linux-");
  const xdg = join(dir, "xdg config");
  const exe = join(dir, "Nexus Core", "nexuscore-desktop");
  mkdirSync(join(dir, "Nexus Core"), { recursive: true });
  writeFileSync(exe, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  try {
    const mgr = new AutostartManager({
      platform: "linux",
      homeDir: dir,
      env: { XDG_CONFIG_HOME: xdg, HOME: dir },
      desktopExecutable: exe,
    });
    const initial = mgr.status({ enabled: false, start_minimized: false, executable: null });
    assert.equal(initial.backend, "xdg_desktop");
    assert.equal(initial.supported, true);
    assert.equal(initial.default_enabled, false);
    assert.equal(initial.os_registered, false);
    assert.equal(initial.os_state, "disabled");
    assert.equal(initial.verified_on_host, process.platform === "linux");

    const enabled = mgr.apply(true, { startMinimized: true });
    assert.equal(enabled.applied, true);
    assert.equal(enabled.os_registered, true);
    assert.equal(enabled.os_state, "enabled");

    const file = linuxAutostartPath({ XDG_CONFIG_HOME: xdg }, dir);
    assert.equal(existsSync(file), true);
    const content = readFileSync(file, "utf8");
    // 测试在 Windows 上也会强制 platform: "linux" 并传入宿主 tmpdir（含反斜杠）；
    // 按 Freedesktop Exec 规范反斜杠会转义为 \\，期望值按实际 exe 独立计算而非写死 POSIX "/"。
    const quoteDesktopArg = (value: string) =>
      `"${value
        .replace(/\\/g, "\\\\")
        .replace(/"/g, '\\"')
        .replace(/`/g, "\\`")
        .replace(/\$/g, "\\$")
        .replace(/%/g, "%%")}"`;
    const expectedExec = `${quoteDesktopArg(exe)} --minimized`;
    assert.equal(content.split(/\r?\n/).includes(`Exec=${expectedExec}`), true);
    assert.equal(parseLinuxDesktopEntry(content).enabled, true);
    assert.equal(parseLinuxDesktopEntry(content).exec, expectedExec);

    // 显式双跑 POSIX 与 win32 路径语义，在任何宿主上都覆盖两种转义行为。
    const posixEntry = renderLinuxDesktopEntry({
      executable: "/opt/Nexus Core/nexuscore-desktop",
      startMinimized: true,
    });
    assert.equal(parseLinuxDesktopEntry(posixEntry).exec, '"/opt/Nexus Core/nexuscore-desktop" --minimized');
    const winExe = win32.join("C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\nxc-autostart", "Nexus Core", "nexuscore-desktop");
    const winEntry = renderLinuxDesktopEntry({
      executable: winExe,
      startMinimized: true,
    });
    assert.equal(
      parseLinuxDesktopEntry(winEntry).exec,
      '"C:\\\\Users\\\\RUNNER~1\\\\AppData\\\\Local\\\\Temp\\\\nxc-autostart\\\\Nexus Core\\\\nexuscore-desktop" --minimized',
    );

    const disabled = mgr.apply(false);
    assert.equal(disabled.applied, true);
    assert.equal(disabled.os_registered, false);
    assert.equal(existsSync(file), false);

    assert.throws(
      () => mgr.apply(true, { executable: "/bin/bad\nExec=evil" }),
      AutostartValidationError,
    );

    const noExeMgr = new AutostartManager({
      platform: "linux",
      homeDir: dir,
      env: { XDG_CONFIG_HOME: xdg, HOME: dir },
      desktopExecutable: null,
    });
    // Override candidate check when system lacks /usr/bin/nexuscore-desktop
    if (!existsSync("/usr/bin/nexuscore-desktop") && !existsSync("/opt/nexuscore/NexusCore")) {
      const missing = noExeMgr.apply(true);
      assert.equal(missing.applied, false);
      assert.equal(missing.os_state, "missing_executable");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Autostart macOS (LaunchAgent): plist write/parse/remove with XML escaping (not host-verified on Linux)", () => {
  const dir = tempDir("nxc-autostart-mac-");
  const exe = "/Applications/NexusCore & Dev.app/Contents/MacOS/NexusCore";
  try {
    const mgr = new AutostartManager({
      platform: "darwin",
      homeDir: dir,
      env: { HOME: dir },
      desktopExecutable: exe,
    });
    const enabled = mgr.apply(true, { startMinimized: true });
    assert.equal(enabled.backend, "launch_agent");
    assert.equal(enabled.applied, true);
    assert.equal(enabled.os_registered, true);
    assert.equal(enabled.verified_on_host, false);

    const plistPath = macosLaunchAgentPath(dir);
    assert.equal(existsSync(plistPath), true);
    const content = readFileSync(plistPath, "utf8");
    assert.match(content, /NexusCore &amp; Dev\.app/);
    assert.match(content, /<string>--minimized<\/string>/);
    const parsed = parseMacosLaunchAgentPlist(content);
    assert.equal(parsed.enabled, true);
    assert.equal(parsed.executable, exe);

    const disabled = mgr.apply(false);
    assert.equal(disabled.applied, true);
    assert.equal(disabled.os_registered, false);
    assert.equal(existsSync(plistPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Autostart Windows (HKCU Run): reg.exe argv arrays, fake runner add/query/delete, honest non-Windows block", () => {
  const calls: string[][] = [];
  const registry = new Map<string, string>();
  const mgr = new AutostartManager({
    platform: "win32",
    homeDir: "C:\\Users\\demo",
    env: {},
    desktopExecutable: "C:\\Program Files\\NexusCore\\NexusCore.exe",
    regRunner: (args) => {
      calls.push(args);
      if (args[0] === "query") {
        const val = registry.get(AUTOSTART_REG_VALUE);
        return val !== undefined
          ? { status: 0, stdout: `${AUTOSTART_REG_KEY}\n    ${AUTOSTART_REG_VALUE}    REG_SZ    ${val}\n`, stderr: "" }
          : { status: 1, stdout: "", stderr: "ERROR: The system was unable to find the specified registry key or value." };
      }
      if (args[0] === "add") {
        const dataIdx = args.indexOf("/d");
        registry.set(AUTOSTART_REG_VALUE, args[dataIdx + 1] ?? "");
        return { status: 0, stdout: "The operation completed successfully.", stderr: "" };
      }
      if (args[0] === "delete") {
        registry.delete(AUTOSTART_REG_VALUE);
        return { status: 0, stdout: "The operation completed successfully.", stderr: "" };
      }
      return { status: 1, stdout: "", stderr: "unknown" };
    },
  });

  const enabled = mgr.apply(true, { startMinimized: true });
  assert.equal(enabled.backend, "windows_registry");
  assert.equal(enabled.applied, true);
  assert.equal(enabled.os_registered, true);
  assert.equal(enabled.verified_on_host, false);
  assert.deepEqual(
    calls[0],
    buildWindowsRegArgs("add", "\"C:\\Program Files\\NexusCore\\NexusCore.exe\" --minimized"),
  );
  assert.equal(registry.get(AUTOSTART_REG_VALUE), "\"C:\\Program Files\\NexusCore\\NexusCore.exe\" --minimized");

  assert.throws(
    () => mgr.apply(true, { executable: "C:\\bad\"path\\NexusCore.exe" }),
    AutostartValidationError,
  );

  const disabled = mgr.apply(false);
  assert.equal(disabled.applied, true);
  assert.equal(disabled.os_registered, false);
  assert.equal(registry.has(AUTOSTART_REG_VALUE), false);

  if (process.platform !== "win32") {
    const unmocked = new AutostartManager({
      platform: "win32",
      homeDir: "/tmp/no-win",
      env: {},
      desktopExecutable: "C:\\NexusCore\\NexusCore.exe",
    });
    const res = unmocked.apply(true);
    assert.equal(res.applied, false);
    assert.match(String(res.error), /non-Windows/i);
  }
});

test("Desktop lifecycle HTTP API: default off, single instance, tray hide/restore/detach, autostart validation, clean quit", async () => {
  const dir = tempDir("nxc-desktop-api-");
  const xdg = join(dir, "xdg");
  const exe = join(dir, "nexuscore-desktop");
  writeFileSync(exe, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const prevXdg = process.env["XDG_CONFIG_HOME"];
  process.env["XDG_CONFIG_HOME"] = xdg;

  let spawnedPid: number | null = null;
  let resolveSpawned!: () => void;
  const spawned = new Promise<void>((r) => { resolveSpawned = r; });
  const longChildAdapter: HarnessAdapter = {
    id: "mock",
    protocol_version: ADAPTER_PROTOCOL_VERSION,
    async describe() {
      return {
        id: "mock",
        name: "mock",
        description: "desktop quit test",
        availability: "ready",
        auth_state: "configured",
        install_state: "configured",
        installed: true,
        version: "1.0.0",
        unavailable_reason: null,
        capabilities: { streaming: true, resume: false, cancel: true, models: false, slots: false, profiles: false, efforts: [], permission_modes: [] },
        models: [],
      };
    },
    run(input: AdapterRunInput): AdapterRun {
      const child = spawn(process.execPath, ["-e", "setInterval(()=>{}, 1000)"], {
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
      markRealChild(child);
      spawnedPid = child.pid ?? null;
      resolveSpawned();
      let done = false;
      const cancel = async () => {
        if (done) return;
        done = true;
        killTree(child, process.platform);
      };
      input.signal.addEventListener("abort", () => { void cancel(); }, { once: true });
      async function* events(): AsyncGenerator<AdapterEvent> {
        await new Promise<void>((resolve) => {
          child.once("exit", () => resolve());
        });
        yield { type: "item.text.delta", data: { item_id: "i", delta: "stopped" } };
      }
      return { events: events(), cancel };
    },
  };

  const token = "desktop-lifecycle-token-12345";
  const env = {
    NEXUSCORE_DATA_DIR: dir,
    NEXUSCORE_HOST: "127.0.0.1",
    NEXUSCORE_PORT: "0",
    NEXUSCORE_AUTH_TOKEN: token,
    NEXUSCORE_CREDENTIAL_BACKEND: "passphrase_vault",
    NEXUSCORE_VAULT_PASSPHRASE: "desktop-passphrase-123",
  };
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const app = await createApp(env, [longChildAdapter], {
    teams: { startWorker: false },
    missions: { startWorker: false },
    nxmAutomation: { startWorker: false },
  });

  try {
    // 单实例锁：同数据目录第二个实例必须被拒绝。
    await assert.rejects(
      () => createApp(env, [longChildAdapter], { teams: { startWorker: false }, missions: { startWorker: false }, nxmAutomation: { startWorker: false } }),
      /单实例|已经在跑|已经有一个/,
    );

    // 初始诚实状态：自启默认关、托盘后端就绪但未挂载 UI → effective_close_behavior 为 quit。
    const init = (await (await fetch(`${app.server.url}/api/v1/runtime/desktop`, { headers: { authorization: `Bearer ${token}` } })).json()) as Record<string, unknown>;
    assert.equal(init["tray_backend_ready"], true);
    assert.equal(init["tray"], false);
    assert.equal(init["tray_status"], "ready_backend_awaiting_ui");
    assert.equal(init["close_behavior"], "hide_to_tray");
    assert.equal(init["effective_close_behavior"], "quit");
    assert.equal(init["autostart"], false);
    assert.equal((init["single_instance"] as { enabled: boolean; lock_file: string }).enabled, true);
    assert.ok((init["single_instance"] as { lock_file: string }).lock_file.endsWith("instance.lock"));

    // 挂载托盘宿主后，close_requested 返回 hide_to_tray 且后台继续运行。
    const attached = (await (await fetch(`${app.server.url}/api/v1/runtime/tray/attach`, {
      method: "POST",
      headers,
      body: JSON.stringify({ attached: true, tray_available: true, platform: "linux", version: "0.1.0", pid: process.pid }),
    })).json()) as Record<string, unknown>;
    assert.equal(attached["tray"], true);
    assert.equal(attached["tray_status"], "active");
    assert.equal(attached["effective_close_behavior"], "hide_to_tray");

    const closeDecision = (await (await fetch(`${app.server.url}/api/v1/runtime/window-event`, {
      method: "POST",
      headers,
      body: JSON.stringify({ event: "close_requested" }),
    })).json()) as Record<string, unknown>;
    assert.equal(closeDecision["action"], "hide_to_tray");
    assert.equal(closeDecision["keep_background_running"], true);

    const hidden = (await (await fetch(`${app.server.url}/api/v1/runtime/window-event`, {
      method: "POST",
      headers,
      body: JSON.stringify({ event: "hidden_to_tray" }),
    })).json()) as Record<string, unknown>;
    assert.equal(hidden["window_visible"], false);

    const restored = (await (await fetch(`${app.server.url}/api/v1/runtime/window-event`, {
      method: "POST",
      headers,
      body: JSON.stringify({ event: "restored" }),
    })).json()) as Record<string, unknown>;
    assert.equal(restored["window_visible"], true);

    // 切到直接退出策略 -> close_requested 改为 quit。
    await fetch(`${app.server.url}/api/v1/runtime/desktop`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ close_behavior: "quit" }),
    });
    const quitDecision = (await (await fetch(`${app.server.url}/api/v1/runtime/window-event`, {
      method: "POST",
      headers,
      body: JSON.stringify({ event: "close_requested" }),
    })).json()) as Record<string, unknown>;
    assert.equal(quitDecision["action"], "quit");
    assert.equal(quitDecision["keep_background_running"], false);

    // 卸载托盘宿主 -> 恢复诚实状态。
    const detached = (await (await fetch(`${app.server.url}/api/v1/runtime/tray/attach`, {
      method: "POST",
      headers,
      body: JSON.stringify({ attached: false }),
    })).json()) as Record<string, unknown>;
    assert.equal(detached["tray"], false);
    assert.equal(detached["tray_status"], "ready_backend_awaiting_ui");

    // 校验非法自启参数返回 400。
    const badAuto = await fetch(`${app.server.url}/api/v1/runtime/autostart`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ enabled: true, executable: "/tmp/bad\nExec=boom" }),
    });
    assert.equal(badAuto.status, 400);

    // 开启/关闭真实 Linux XDG 自启并核验落盘与 presence 同步。
    const onRes = (await (await fetch(`${app.server.url}/api/v1/runtime/autostart`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ enabled: true, executable: exe, start_minimized: true }),
    })).json()) as Record<string, unknown>;
    assert.equal(onRes["applied"], true);
    assert.equal(onRes["os_registered"], true);

    const presence = (await (await fetch(`${app.server.url}/api/v1/runtime/presence`, {
      headers: { authorization: `Bearer ${token}` },
    })).json()) as Record<string, unknown>;
    assert.equal(presence["autostart"], true);
    assert.equal(presence["autostart_status"], "enabled");

    const offRes = (await (await fetch(`${app.server.url}/api/v1/runtime/autostart`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ enabled: false }),
    })).json()) as Record<string, unknown>;
    assert.equal(offRes["applied"], true);
    assert.equal(offRes["os_registered"], false);

    // 审计留痕检查。
    const actions = app.store.db.prepare("SELECT action FROM security_audit WHERE action LIKE 'desktop.%'").all() as { action: string }[];
    assert.ok(actions.some((a) => a.action === "desktop.tray.attach"));
    assert.ok(actions.some((a) => a.action === "desktop.autostart.enable"));
    assert.ok(actions.some((a) => a.action === "desktop.autostart.disable"));

    // 起一个真实子进程后经 /api/v1/runtime/quit 触发干净退出，确保无孤儿。
    const sRes = await fetch(`${app.server.url}/api/v1/sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ harness: "mock", title: "quit-child" }),
    });
    const sessId = ((await sRes.json()) as { session: { id: string } }).session.id;
    await fetch(`${app.server.url}/api/v1/sessions/${sessId}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "stay alive" }),
    });
    await spawned;
    assert.ok(spawnedPid && pidAlive(spawnedPid));

    const quitRes = await fetch(`${app.server.url}/api/v1/runtime/quit`, {
      method: "POST",
      headers,
      body: JSON.stringify({ reason: "stage9_test_quit" }),
    });
    assert.equal(quitRes.status, 200);

    let alive = pidAlive(spawnedPid!);
    for (let i = 0; i < 40 && alive; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
      alive = pidAlive(spawnedPid!);
    }
    assert.equal(alive, false, `orphan child pid=${spawnedPid} survived runtime/quit`);
    await app.close();
  } finally {
    if (prevXdg === undefined) delete process.env["XDG_CONFIG_HOME"];
    else process.env["XDG_CONFIG_HOME"] = prevXdg;
    await app.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Global pause API: reversible, non-cancelling, freezes background ticks & auto-drain, independent from emergency stop, fail-closed on corrupt KV", async () => {
  const dir = tempDir("nxc-global-pause-");
  const token = "global-pause-token-12345";
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  let releaseTurn!: () => void;
  const turnGate = new Promise<void>((r) => { releaseTurn = r; });
  let turnCancelled = false;
  let turnStarted!: () => void;
  const startedPromise = new Promise<void>((r) => { turnStarted = r; });
  let callIndex = 0;
  const slowAdapter: HarnessAdapter = {
    id: "mock",
    protocol_version: ADAPTER_PROTOCOL_VERSION,
    async describe() {
      return {
        id: "mock",
        name: "mock",
        description: "global pause test",
        availability: "ready",
        auth_state: "configured",
        install_state: "configured",
        installed: true,
        version: "1.0.0",
        unavailable_reason: null,
        capabilities: { streaming: true, resume: false, cancel: true, models: false, slots: false, profiles: false, efforts: [], permission_modes: [] },
        models: [],
      };
    },
    run(input: AdapterRunInput): AdapterRun {
      const idx = ++callIndex;
      const cancel = async () => { turnCancelled = true; releaseTurn(); };
      input.signal.addEventListener("abort", () => { void cancel(); }, { once: true });
      async function* events(): AsyncGenerator<AdapterEvent> {
        if (idx === 1) {
          turnStarted();
          await turnGate;
          yield { type: "item.text.delta", data: { item_id: "i1", delta: "finished-naturally" } };
        } else {
          yield { type: "item.text.delta", data: { item_id: `i${idx}`, delta: "ok" } };
        }
      }
      return { events: events(), cancel };
    },
  };
  const app = await createApp({
    NEXUSCORE_DATA_DIR: dir,
    NEXUSCORE_HOST: "127.0.0.1",
    NEXUSCORE_PORT: "0",
    NEXUSCORE_AUTH_TOKEN: token,
    NEXUSCORE_CREDENTIAL_BACKEND: "passphrase_vault",
    NEXUSCORE_VAULT_PASSPHRASE: "global-pause-passphrase",
  }, [slowAdapter], {
    teams: { startWorker: false },
    missions: { startWorker: false },
    nxmAutomation: { startWorker: false },
  });
  try {
    const init = (await (await fetch(`${app.server.url}/api/v1/runtime/pause`, { headers: { authorization: `Bearer ${token}` } })).json()) as Record<string, unknown>;
    assert.equal(init["paused"], false);
    assert.equal(init["reversible"], true);
    assert.equal(init["cancels_running_turns"], false);
    assert.equal(init["emergency_stop_engaged"], false);

    // 校验非法 reason 返回 400
    const badPause = await fetch(`${app.server.url}/api/v1/runtime/pause`, {
      method: "POST",
      headers,
      body: JSON.stringify({ reason: 123 }),
    });
    assert.equal(badPause.status, 400);

    // 起一轮正在运行的回合，再按下全局暂停：不能取消在跑轮次，必须自然完成。
    const sRes = await fetch(`${app.server.url}/api/v1/sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ harness: "mock", title: "pause-session" }),
    });
    const sessId = ((await sRes.json()) as { session: { id: string } }).session.id;
    await fetch(`${app.server.url}/api/v1/sessions/${sessId}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "long turn" }),
    });
    await startedPromise;

    const paused = (await (await fetch(`${app.server.url}/api/v1/runtime/pause`, {
      method: "POST",
      headers,
      body: JSON.stringify({ reason: "review_window" }),
    })).json()) as Record<string, unknown>;
    assert.equal(paused["paused"], true);
    assert.equal(paused["reason"], "review_window");
    assert.equal(paused["in_flight_turns"], 1);
    assert.deepEqual(paused["cancelled_turns"], []);
    assert.equal(turnCancelled, false);

    // 暂停期间：wakes.tick / quotaCenter.tick / drainQueue(auto) 全部冻结；桌面状态透出 global_paused。
    const desktopState = (await (await fetch(`${app.server.url}/api/v1/runtime/desktop`, { headers: { authorization: `Bearer ${token}` } })).json()) as Record<string, unknown>;
    assert.equal(desktopState["global_paused"], true);

    const wakeTick = await app.scheduling.wakes.tick();
    assert.equal(wakeTick.global_paused, true);
    assert.equal(wakeTick.fired, 0);

    const quotaTick = await app.quotaCenter.tick();
    assert.equal(quotaTick.global_paused, true);
    assert.equal(quotaTick.resumed_cooldowns, 0);

    // 排队一条消息：自动 drainQueue 被冻结；显式 explicit: true 仍放行。
    const autoDrain = await app.runtime.drainQueue(sessId);
    assert.deepEqual(autoDrain, { sent: null, reason: "global_paused" });

    // 让在跑轮次自然完成（证明没有被取消）
    releaseTurn();
    for (let i = 0; i < 40 && app.runtime.liveSessionIds().length > 0; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(turnCancelled, false);

    // 后台 worker tick 在暂停期间安全返回不派单。
    await app.worker.tick();
    await app.missionWorker.tick();
    await app.memoryAutomation.tick();

    // 显式人工交互发消息在全局暂停期间仍不受影响。
    const interactiveRes = await fetch(`${app.server.url}/api/v1/sessions/${sessId}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "interactive-while-paused" }),
    });
    assert.equal(interactiveRes.status, 202);
    for (let i = 0; i < 40 && app.runtime.liveSessionIds().length > 0; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }

    // 与紧急停止相互独立：开启紧急停止后恢复全局暂停，紧急停止仍处于开启状态。
    await app.emergencyStop.engage({ by: "owner", reason: "test_estop", cancelAll: async () => ({ cancelled: [], failed: [] }) });
    const resumed = (await (await fetch(`${app.server.url}/api/v1/runtime/resume`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    })).json()) as Record<string, unknown>;
    assert.equal(resumed["paused"], false);
    assert.equal(resumed["emergency_stop_engaged"], true);
    assert.equal(app.emergencyStop.engaged(), true);
    app.emergencyStop.release("owner");

    // 记录损坏时按安全方向失败关闭（paused: true）。
    app.store.setKv(GLOBAL_PAUSE_KV_KEY, "{broken-json", new Date().toISOString());
    const corrupt = (await (await fetch(`${app.server.url}/api/v1/runtime/pause`, { headers: { authorization: `Bearer ${token}` } })).json()) as Record<string, unknown>;
    assert.equal(corrupt["paused"], true);
    const recovered = (await (await fetch(`${app.server.url}/api/v1/runtime/resume`, { method: "POST", headers, body: "{}" })).json()) as Record<string, unknown>;
    assert.equal(recovered["paused"], false);

    // 审计留痕检查
    const pauseAudit = app.store.db.prepare("SELECT action FROM security_audit WHERE action LIKE 'runtime.global_%'").all() as { action: string }[];
    assert.ok(pauseAudit.some((a) => a.action === "runtime.global_pause"));
    assert.ok(pauseAudit.some((a) => a.action === "runtime.global_resume"));
  } finally {
    releaseTurn();
    await app.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});
