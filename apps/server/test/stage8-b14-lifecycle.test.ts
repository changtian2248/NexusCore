import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ADAPTER_PROTOCOL_VERSION, type AdapterEvent, type AdapterRun, type AdapterRunInput, type HarnessAdapter } from "@nexuscore/contracts";
import { killTree, markRealChild } from "../src/adapters/common/process.js";
import { createApp } from "../src/app.js";
import { Store } from "../src/db.js";
import { WakeService } from "../src/scheduling/wakes.js";

function makeTempDir(prefix: string): string {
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

test("B14: app.close() cleanly terminates active child harness process with zero orphans", async () => {
  const dir = makeTempDir("nxc-b14-exit-");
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
        description: "b14 orphan test",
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

  const token = "b14-test-token-12345";
  const app = await createApp(
    {
      NEXUSCORE_DATA_DIR: dir,
      NEXUSCORE_HOST: "127.0.0.1",
      NEXUSCORE_PORT: "0",
      NEXUSCORE_AUTH_TOKEN: token,
      NEXUSCORE_CREDENTIAL_BACKEND: "passphrase_vault",
      NEXUSCORE_VAULT_PASSPHRASE: "b14-passphrase-123",
    },
    [longChildAdapter],
    {
      teams: { startWorker: false },
      missions: { startWorker: false },
      nxmAutomation: { startWorker: false },
    },
  );
  try {
    const pres = await fetch(`${app.server.url}/api/v1/runtime/presence`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(pres.status, 200);
    const presence = (await pres.json()) as Record<string, unknown>;
    assert.equal(presence["background_service"], false);
    assert.equal(presence["tray"], false);
    assert.equal(presence["tray_backend_ready"], true);
    assert.equal(presence["tray_status"], "ready_backend_awaiting_ui");
    assert.equal(presence["autostart"], false);
    assert.equal(presence["autostart_status"], "disabled");
    assert.equal(presence["effective_close_behavior"], "quit");
    assert.equal(presence["clean_shutdown"], true);

    const sRes = await fetch(`${app.server.url}/api/v1/sessions`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ harness: "mock", title: "b14-child" }),
    });
    assert.equal(sRes.status, 201);
    const sessId = ((await sRes.json()) as { session: { id: string } }).session.id;
    const mRes = await fetch(`${app.server.url}/api/v1/sessions/${sessId}/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ text: "stay running" }),
    });
    assert.equal(mRes.status, 202);
    await spawned;
    assert.ok(spawnedPid && pidAlive(spawnedPid), "child process should be alive before close");

    await app.close();
    // Allow brief kernel reap window
    let alive = pidAlive(spawnedPid!);
    for (let i = 0; i < 20 && alive; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
      alive = pidAlive(spawnedPid!);
    }
    assert.equal(alive, false, `orphan child pid=${spawnedPid} survived app.close()`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B14: restart misfire policy (catchup once vs skip), dedupe, and firing crash recovery", async () => {
  const dir = makeTempDir("nxc-b14-wake-");
  const store = new Store(dir);
  try {
    let clock = "2026-12-21T00:00:00.000Z";
    const now = () => clock;
    let posted = 0;
    const wakes = new WakeService(store, {
      async postMessage() {
        posted += 1;
        return {};
      },
    }, now);

    // Seed a mission in sleeping state
    store.db.prepare(
      `INSERT INTO missions (id, owner_id, title, status, current_version, contract_json, created_at, updated_at)
       VALUES ('m_b14', 'owner', 'b14-mission', 'sleeping', 1, '{}', ?, ?)`,
    ).run(clock, clock);

    const wOnce = wakes.create({
      owner_kind: "mission",
      owner_id: "m_b14",
      kind: "interval",
      interval_seconds: 60,
      catchup: "once",
      reason: "catchup once",
    });
    const wSkip = wakes.create({
      owner_kind: "mission",
      owner_id: "m_b14",
      kind: "interval",
      interval_seconds: 60,
      catchup: "skip",
      reason: "catchup skip",
    });

    // Simulate 5 minutes offline -> 5 missed intervals
    clock = "2026-12-21T00:05:30.000Z";
    const tick1 = await wakes.tick();
    assert.equal(tick1.fired, 1);
    const onceAfter = wakes.get(wOnce.id);
    const skipAfter = wakes.get(wSkip.id);
    assert.ok(onceAfter.missed_count >= 4);
    assert.match(String(onceAfter.last_result), /^fired_catchup_missed_/);
    assert.ok(skipAfter.missed_count >= 4);
    assert.match(String(skipAfter.last_result), /^skipped_missed_/);

    // Duplicate tick at same timestamp must NOT fire again
    const tick2 = await wakes.tick();
    assert.equal(tick2.fired, 0);
    const triggers = store.db.prepare("SELECT COUNT(*) AS n FROM trigger_events WHERE mission_id='m_b14'").get() as { n: number };
    assert.equal(triggers.n, 1);

    // Simulate mid-fire crash (`firing:...`) -> recover marks unknown, does not auto-replay
    store.db.prepare("UPDATE wake_schedules SET last_result='firing:2026-12-21T00:05:00.000Z' WHERE id=?").run(wOnce.id);
    assert.equal(wakes.recover(), 1);
    assert.match(String(wakes.get(wOnce.id).last_result), /^unknown:/);
    assert.equal(posted, 0);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
