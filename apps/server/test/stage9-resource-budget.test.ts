/**
 * 9.5：后台任务资源限流测试（硬件档位判定 + 动态同步团队并发上限 + HTTP 读写）。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createApp } from "../src/app.js";
import { detectHardwareProfile, getResourceBudget, setResourceBudgetProfile } from "../src/scheduling/resource-budget.js";
import { concurrencyLimits } from "../src/teams/worker.js";

describe("9.5 后台任务资源限流", () => {
  it("正确识别 2 核低配/4 核均衡/多核性能档位，切换档位立即同步 b8.concurrency", async () => {
    assert.equal(detectHardwareProfile({ cpuCores: 2, totalMemoryMb: 8192 }).profile, "low_spec");
    assert.equal(detectHardwareProfile({ cpuCores: 4, totalMemoryMb: 3072 }).profile, "low_spec");
    assert.equal(detectHardwareProfile({ cpuCores: 4, totalMemoryMb: 8192 }).profile, "balanced");
    assert.equal(detectHardwareProfile({ cpuCores: 8, totalMemoryMb: 16384 }).profile, "performance");

    const dir = mkdtempSync(join(tmpdir(), "nxc-s95-res-"));
    const token = "owner-token-95";
    const app = await createApp(
      { ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: token },
      undefined,
      { missions: { startWorker: false }, teams: { startWorker: false }, nxmAutomation: { startWorker: false } },
    );
    try {
      const baseUrl = app.server.url;
      const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

      const initial = getResourceBudget(app.store);
      assert.equal(initial.profile_mode, "auto");

      const setRes = await fetch(`${baseUrl}/api/v1/ops/resource-budget`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ profile: "low_spec" }),
      });
      assert.equal(setRes.status, 200);
      const low = (await setRes.json()) as {
        effective_profile: string;
        limits: {
          team_global_concurrency: number;
          team_per_harness_concurrency: number;
          team_poll_interval_ms: number;
          mission_poll_interval_ms: number;
          autodream_poll_interval_ms: number;
          cpu_duty_budget_pct: number;
        };
      };
      assert.equal(low.effective_profile, "low_spec");
      assert.equal(low.limits.team_global_concurrency, 1);
      assert.equal(low.limits.team_per_harness_concurrency, 1);
      assert.equal(low.limits.cpu_duty_budget_pct, 25);
      assert.ok(low.limits.team_poll_interval_ms >= 1500);
      assert.ok(low.limits.mission_poll_interval_ms >= 2000);
      assert.ok(low.limits.autodream_poll_interval_ms >= 15000);
      assert.deepEqual(concurrencyLimits(app.store), { global: 1, per_harness: 1, per_pool_default: null, per_pool: {} });

      const perf = setResourceBudgetProfile(app.store, "performance");
      assert.equal(perf.effective_profile, "performance");
      assert.deepEqual(concurrencyLimits(app.store), { global: 4, per_harness: 3, per_pool_default: null, per_pool: {} });

      const badRes = await fetch(`${baseUrl}/api/v1/ops/resource-budget`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ profile: "turbo" }),
      });
      assert.equal(badRes.status, 400);
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
