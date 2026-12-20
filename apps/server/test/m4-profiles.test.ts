// M4-BE-02：能力画像服务 + REST 端点测试（真实 HTTP + 临时 dataDir；worker 关闭）。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { createApp, type AppHandle } from "../src/app.js";

const TOKEN = "test-token";
const roots: string[] = [];

after(() => {
  for (const dir of roots) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 个别临时目录仍被占用时不让清理拖垮整组。
    }
  }
});

interface Booted {
  app: AppHandle;
  base: string;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

async function boot(): Promise<Booted> {
  const dir = mkdtempSync(join(tmpdir(), "nexuscore-m4-profiles-"));
  roots.push(dir);
  const app = await createApp(
    { ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: TOKEN },
    undefined,
    { teams: { startWorker: false } },
  );
  const address = app.server.app.server.address();
  if (address === null || typeof address === "string") throw new Error("没绑上端口");
  return { app, base: `http://127.0.0.1:${address.port}` };
}

async function api(
  b: Booted,
  method: string,
  path: string,
  options: { body?: unknown; token?: string | null } = {},
): Promise<{ status: number; json: Json }> {
  const headers: Record<string, string> = {};
  if (options.token !== null) headers["authorization"] = `Bearer ${options.token ?? TOKEN}`;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  const init: RequestInit = { method, headers };
  if (options.body !== undefined) init.body = JSON.stringify(options.body);
  const response = await fetch(`${b.base}${path}`, init);
  return { status: response.status, json: (await response.json()) as Json };
}

function byHarness(json: Json, harnessId: string): Json {
  const found = (json.profiles as Json[]).find((p) => p.harness_id === harnessId && p.model === null);
  assert.ok(found, `缺少 ${harnessId} 的默认画像`);
  return found;
}

/** 每个用例独占一个 app，失败也一定关闭，避免挂住测试进程。 */
async function withApp(run: (b: Booted) => Promise<void>): Promise<void> {
  const b = await boot();
  try {
    await run(b);
  } finally {
    await b.app.close();
  }
}

describe("M4 能力画像端点", () => {
  it("1. 默认种子：8 个 harness，种子值与来源正确", { timeout: 30_000 }, async () => {
    await withApp(async (b) => {
      const res = await api(b, "GET", "/api/v1/profiles");
      assert.equal(res.status, 200);
      const harnesses = new Set((res.json.profiles as Json[]).map((p) => p.harness_id));
      for (const id of ["dsh", "cc-haha", "hermes", "mcode", "mock", "claude-code", "codex", "antigravity"]) {
        assert.ok(harnesses.has(id), `缺少 ${id}`);
      }
      assert.deepEqual(byHarness(res.json, "dsh").subjective.ratings, { quality: 4, speed: 2, cost: 3 });
      assert.deepEqual(byHarness(res.json, "cc-haha").subjective.ratings, { quality: 5, speed: 3, cost: 2 });
      assert.deepEqual(byHarness(res.json, "hermes").subjective.ratings, { quality: 4, speed: 3, cost: 3 });
      assert.deepEqual(byHarness(res.json, "mcode").subjective.ratings, { quality: 3, speed: 4, cost: 5 });
      assert.equal(byHarness(res.json, "dsh").source, "seed");
      const codex = byHarness(res.json, "codex");
      assert.deepEqual(codex.subjective.ratings, { quality: 3, speed: 3, cost: 3 });
      assert.equal(codex.source, "default");
      assert.equal(codex.observed.sample_count, 0);
    });
  });

  it("2. 创建自定义 combo：同 combo 再 POST 只更新不新增", { timeout: 30_000 }, async () => {
    await withApp(async (b) => {
      const body = {
        harness_id: "codex",
        model: "gpt-6-luna",
        effort: "max",
        label: "GPT6Luna Max",
        subjective: {
          ratings: { quality: 5, speed: 3, cost: 3 },
          strengths: ["强"],
          weaknesses: [],
          best_for: ["复杂架构"],
          notes: "",
          flagship: true,
        },
      };
      const created = await api(b, "POST", "/api/v1/profiles", { body });
      assert.equal(created.status, 201);
      assert.ok(String(created.json.profile.key).includes("model=gpt-6-luna"));
      assert.ok(String(created.json.profile.key).includes("effort=max"));
      assert.equal(created.json.profile.source, "user");
      assert.equal(created.json.profile.user_overridden, true);

      const again = await api(b, "POST", "/api/v1/profiles", {
        body: { ...body, label: "GPT6Luna Max v2" },
      });
      assert.ok(again.status === 200 || again.status === 201);
      const list = await api(b, "GET", "/api/v1/profiles?harness_id=codex");
      const matches = (list.json.profiles as Json[]).filter((p) => p.model === "gpt-6-luna");
      assert.equal(matches.length, 1);
      assert.equal(matches[0].label, "GPT6Luna Max v2");
    });
  });

  it("3. PATCH：ratings 合并、数组保留、flagship/notes 生效", { timeout: 30_000 }, async () => {
    await withApp(async (b) => {
      const list = await api(b, "GET", "/api/v1/profiles");
      const dsh = byHarness(list.json, "dsh");
      const patched = await api(b, "PATCH", `/api/v1/profiles/${dsh.id}`, {
        body: { ratings: { quality: 4 }, flagship: false, notes: "改过备注" },
      });
      assert.equal(patched.status, 200);
      const subjective = patched.json.profile.subjective;
      assert.equal(subjective.ratings.quality, 4);
      assert.equal(subjective.ratings.speed, 2);
      assert.equal(subjective.ratings.cost, 3);
      assert.deepEqual(subjective.strengths, ["插件能力极强，几乎一切可自定义"]);
      assert.deepEqual(subjective.best_for, ["高度定制/插件化工作流"]);
      assert.equal(subjective.flagship, false);
      assert.equal(subjective.notes, "改过备注");
      assert.equal(patched.json.profile.user_overridden, true);
    });
  });

  it("4. 404：PATCH / reset 不存在的画像", { timeout: 30_000 }, async () => {
    await withApp(async (b) => {
      const patched = await api(b, "PATCH", "/api/v1/profiles/ghost", { body: { notes: "x" } });
      assert.equal(patched.status, 404);
      assert.equal(patched.json.error.code, "NXC-PROFILE-NOT_FOUND");
      const reset = await api(b, "POST", "/api/v1/profiles/ghost/reset");
      assert.equal(reset.status, 404);
      assert.equal(reset.json.error.code, "NXC-PROFILE-NOT_FOUND");
    });
  });

  it("5. reset：恢复种子主观画像", { timeout: 30_000 }, async () => {
    await withApp(async (b) => {
      const list = await api(b, "GET", "/api/v1/profiles");
      const cc = byHarness(list.json, "cc-haha");
      await api(b, "PATCH", `/api/v1/profiles/${cc.id}`, {
        body: { ratings: { quality: 1 }, label: "被我改了" },
      });
      const reset = await api(b, "POST", `/api/v1/profiles/${cc.id}/reset`);
      assert.equal(reset.status, 200);
      assert.deepEqual(reset.json.profile.subjective.ratings, { quality: 5, speed: 3, cost: 2 });
      assert.equal(reset.json.profile.label, "cc-haha");
      assert.equal(reset.json.profile.source, "seed");
      assert.equal(reset.json.profile.user_overridden, false);
      assert.equal(reset.json.profile.observed.sample_count, 0);
    });
  });

  it("6. 观测统计：按 combo 聚合 attempts", { timeout: 30_000 }, async () => {
    await withApp(async (b) => {
      const store = b.app.store;
      const now = new Date().toISOString();
      store.insertTeam({
        id: "team-1",
        name: "观测团队",
        parent_session_id: "sess-1",
        status: "active",
        lead_member_id: null,
        max_messages: 100,
        created_at: now,
        updated_at: now,
      });
      store.insertTeamMember({
        id: "member-1",
        team_id: "team-1",
        name: "codex 成员",
        role: "member",
        harness_id: "codex",
        harness_slot: null,
        harness_profile: null,
        model: "gpt-6-luna",
        effort: "max",
        permission_mode: null,
        writable_scope_json: null,
        status: "idle",
        session_id: "sess-m1",
        last_error_json: null,
        created_at: now,
        updated_at: now,
      });
      store.insertTeamTask({
        id: "task-1",
        team_id: "team-1",
        title: "任务",
        description: "",
        acceptance: null,
        assignee_member_id: "member-1",
        status: "running",
        priority: 0,
        depends_on_json: "[]",
        writable_scope_json: null,
        artifacts_json: "[]",
        max_attempts: 3,
        attempt_count: 3,
        result_summary: null,
        created_by_member_id: null,
        created_at: now,
        updated_at: now,
        started_at: now,
        ended_at: null,
      });
      const attempt = (
        id: string,
        attemptNo: number,
        status: string,
        usage: string | null,
        durationMs: number,
      ) => ({
        id,
        task_id: "task-1",
        member_id: "member-1",
        team_id: "team-1",
        attempt_no: attemptNo,
        status,
        session_id: "sess-m1",
        turn_id: null,
        error_json: null,
        usage_json: usage,
        result_text: null,
        created_at: now,
        started_at: new Date(1_000_000).toISOString(),
        ended_at: new Date(1_000_000 + durationMs).toISOString(),
      });
      store.insertTeamAttempt(attempt("att-1", 1, "succeeded", '{"total_tokens":1000}', 2000));
      store.insertTeamAttempt(attempt("att-2", 2, "failed", '{"total_tokens":3000}', 4000));
      store.insertTeamAttempt(attempt("att-3", 3, "succeeded", null, 1000));

      // 该 combo 的画像行由 POST 显式创建（列表只返回已存在的行）。
      const created = await api(b, "POST", "/api/v1/profiles", {
        body: {
          harness_id: "codex",
          model: "gpt-6-luna",
          effort: "max",
          label: "GPT6Luna Max",
          subjective: {
            ratings: { quality: 5, speed: 3, cost: 3 },
            strengths: [],
            weaknesses: [],
            best_for: [],
            notes: "",
            flagship: false,
          },
        },
      });
      assert.equal(created.status, 201);

      const list = await api(b, "GET", "/api/v1/profiles?harness_id=codex");
      const profile = (list.json.profiles as Json[]).find((p) => p.model === "gpt-6-luna");
      assert.ok(profile, "缺少 codex/gpt-6-luna 画像");
      const observed = profile.observed;
      assert.equal(observed.sample_count, 3);
      assert.equal(observed.success_count, 2);
      assert.equal(observed.failure_count, 1);
      assert.equal(observed.avg_tokens, 2000);
      assert.equal(observed.p90_tokens, 3000);
      assert.ok(Math.abs(observed.avg_duration_ms - 2333) <= 1);
      assert.equal(observed.retries, 2);
      assert.ok(observed.last_used_at !== null);
      assert.equal(observed.avg_tool_calls, null);
    });
  });

  it("7. include_observed=0：返回存储值（空统计）", { timeout: 30_000 }, async () => {
    await withApp(async (b) => {
      const res = await api(b, "GET", "/api/v1/profiles?include_observed=0");
      assert.equal(res.status, 200);
      for (const profile of res.json.profiles as Json[]) {
        assert.equal(profile.observed.sample_count, 0);
      }
    });
  });

  it("8. 鉴权：不带 Bearer → 401", { timeout: 30_000 }, async () => {
    await withApp(async (b) => {
      const res = await api(b, "GET", "/api/v1/profiles", { token: null });
      assert.equal(res.status, 401);
      assert.equal(res.json.error.code, "NXC-AUTH-UNAUTHORIZED");
    });
  });
});
