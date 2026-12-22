// A1 诚实状态回归：干净数据目录逐家状态、假 agy、mock 退出正式默认、
// 调度能力筛选、用量来源。全部走真实 HTTP + 临时目录，不碰本机任何真实安装。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  CAPABILITY_MATRIX,
  capabilitySatisfied,
  harnessDescriptorSchema,
  harnessVerificationSchema,
  type HarnessAdapter,
  type HarnessDescriptor,
} from "@nexuscore/contracts";
import { AntigravityAdapter } from "../src/adapters/antigravity.js";
import { CcHahaAdapter } from "../src/adapters/cc-haha.js";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code.js";
import { CodexAdapter } from "../src/adapters/codex.js";
import { DshAdapter } from "../src/adapters/dsh.js";
import { HermesAdapter } from "../src/adapters/hermes.js";
import { McodeAdapter } from "../src/adapters/mcode.js";
import { MockAdapter } from "../src/adapters/mock.js";
import { createApp, type AppHandle } from "../src/app.js";
import { applyHonestState } from "../src/honest-state.js";
import { RuntimeMemoryModelRunner } from "../src/memory/model-runner.js";

const TOKEN = "test-token";
const roots: string[] = [];

after(() => {
  for (const dir of roots) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不拖垮整组。
    }
  }
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

function scratch(): { root: string; data: string; home: string } {
  const root = mkdtempSync(join(tmpdir(), "nexuscore-a1-"));
  roots.push(root);
  const data = join(root, "data");
  const home = join(root, "home");
  mkdirSync(data, { recursive: true });
  mkdirSync(home, { recursive: true });
  return { root, data, home };
}

/** 八家全指向空目录：这就是「零 Harness 干净启动」，和跑测试的机器装了什么无关。 */
function cleanAdapters(dir: { data: string; home: string }, agyExe?: string): HarnessAdapter[] {
  const { data, home } = dir;
  return [
    new MockAdapter(),
    new CcHahaAdapter({ dataDir: data, homeDir: home, platform: "linux" }),
    new DshAdapter({ dataDir: data, platform: "linux" }),
    new McodeAdapter({ dataDir: data, homeDir: home, platform: "linux" }),
    new AntigravityAdapter({
      dataDir: data,
      homeDir: home,
      platform: "linux",
      exePath: agyExe ?? join(home, "no-agy-here"),
    }),
    new ClaudeCodeAdapter({ dataDir: data, homeDir: home, envPath: "", platform: "linux" }),
    new CodexAdapter({ dataDir: data, homeDir: home, envPath: "", env: {}, platform: "linux" }),
    new HermesAdapter({ dataDir: data, homeDir: home, env: {}, platform: "linux" }),
  ];
}

async function boot(
  dir: { data: string; home: string },
  adapters: HarnessAdapter[],
  options: Parameters<typeof createApp>[2] = {},
): Promise<{ app: AppHandle; base: string }> {
  const app = await createApp(
    {
      ...process.env,
      NEXUSCORE_DATA_DIR: dir.data,
      NEXUSCORE_PORT: "0",
      NEXUSCORE_AUTH_TOKEN: TOKEN,
      NEXUSCORE_CT_LEAD_HARNESS: "",
      NEXUSCORE_MEMORY_HARNESS: "",
    },
    adapters,
    { teams: { startWorker: false }, ...options },
  );
  const address = app.server.app.server.address();
  if (address === null || typeof address === "string") throw new Error("没绑上端口");
  return { app, base: `http://127.0.0.1:${address.port}` };
}

async function api(
  b: { base: string },
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: Json }> {
  const headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`${b.base}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, json: (await response.json()) as Json };
}

function missionBody(): Record<string, unknown> {
  return {
    title: "A1 使命",
    purpose: "验证诚实状态",
    objective: "确认不会静默跑 mock，来源如实拆分",
    deadline: null,
    review_interval: null,
    completion_policy: { on_target: "maintain", on_behind: "replan", on_deadline: "report" },
    decision_authority: "strict_supervision",
    behavior_tendency: "independent_partner",
    resource_strategy: "lean",
  };
}

describe("A1 干净数据目录（BUG-A1-2）", () => {
  it("没有一家未验证的家 ready/推荐，mock 只算模拟，两条轴齐全", async () => {
    const dir = scratch();
    const b = await boot(dir, cleanAdapters(dir));
    try {
      const res = await api(b, "GET", "/api/v1/harnesses");
      assert.equal(res.status, 200);
      const harnesses = res.json.harnesses as HarnessDescriptor[];
      assert.equal(harnesses.length, 8);
      for (const harness of harnesses) {
        // 出站描述必须过契约，且 A1 字段一个不缺。
        harnessDescriptorSchema.parse(harness);
        assert.ok(harness.kind, `${harness.id} 缺 kind`);
        assert.ok(harness.install_state, `${harness.id} 缺 install_state`);
        assert.ok(harness.verification, `${harness.id} 缺 verification`);
        assert.ok(harness.capability_claims, `${harness.id} 缺 capability_claims`);
        assert.equal(typeof harness.runnable, "boolean");
        assert.notEqual(harness.availability, "ready", `${harness.id} 未验证却 ready`);
        assert.equal(harness.recommended, false, `${harness.id} 未验证却被推荐`);
        assert.equal(harness.verification!.level, "unverified");
        assert.equal(harness.verification!.evidence, null);
        for (const [key, claim] of Object.entries(harness.capability_claims!)) {
          // verified 只能是挣来的，清单逐项写死：Claude 的工具桥和
          // 审批（A7/A8），加上 2026-12-21 完整骨架真跑的流式/续接/
          // 取消；cc-haha 的流式/续接（根因修复后真跑）和工具桥。
          // 其余任何 verified 都是无证据标的。抬等级先入库证据，
          // 再来改这份清单——这条测试就是那道门。
          const earnedBy: Record<string, string[]> = {
            "claude-code": ["tool_bridge", "tool_approval", "streaming", "resume", "cancel"],
            "cc-haha": ["streaming", "resume", "cancel", "tool_bridge"],
            // 第六阶段 stage6-adapters + D18 真测 + 2026-12-21 复跑（hermes-recheck / cancel-recheck / agy-bridge-whitelist）挣来的；
            // Hermes 取消/工具桥、agy 用量、Codex 审批仍未进；Codex streaming/resume/cancel/usage（0.164.0-alpha.9）与 tool_bridge/streaming/usage（0.179.0）由 stage9-codex-live 挣来。
            dsh: ["streaming", "resume", "cancel", "tool_bridge", "usage"],
            mcode: ["streaming", "resume", "cancel", "tool_bridge", "usage"],
            hermes: ["streaming", "resume", "usage"],
            antigravity: ["streaming", "resume", "cancel", "tool_bridge"],
            codex: ["streaming", "resume", "cancel", "usage", "tool_bridge"],
          };
          const earned = (earnedBy[harness.id] ?? []).includes(key);
          if (!earned) assert.notEqual(claim.level, "verified", `${harness.id}.${key} 无证据标 verified`);
          if (claim.level === "verified") assert.match(claim.reason ?? "", /docs\/evidence\//, "verified 必须指到证据");
          if (claim.level === "limited") assert.ok(claim.reason, "limited 必须带原因");
        }
      }
      const byId = new Map(harnesses.map((h) => [h.id, h]));
      assert.equal(byId.get("mock")!.kind, "simulated");
      assert.equal(byId.get("mock")!.availability, "simulated");
      assert.match(byId.get("mock")!.run_warning ?? "", /模拟/);
      for (const id of ["cc-haha", "dsh", "mcode", "antigravity", "claude-code", "codex", "hermes"]) {
        const harness = byId.get(id)!;
        assert.equal(harness.kind, "real", id);
        assert.equal(harness.installed, false, `${id} 空目录里不该探到安装`);
        assert.equal(harness.runnable, false, id);
      }
      // 历史只算历史：codex/cc-haha 有历史记录，但等级还是未验证。
      assert.match(byId.get("codex")!.verification!.historical_note ?? "", /历史/);
      assert.match(byId.get("cc-haha")!.verification!.historical_note ?? "", /历史/);

      // 安装中心同口径：零推荐。
      const overview = await api(b, "GET", "/api/v1/install/overview");
      assert.equal(overview.status, 200);
      for (const item of overview.json.harnesses as Json[]) {
        assert.equal(item.recommended, false, `${item.harness_id} 在安装中心被推荐`);
        assert.ok(item.verification, `${item.harness_id} 安装中心缺验证轴`);
      }
      const mock = (overview.json.harnesses as Json[]).find((i) => i.harness_id === "mock")!;
      assert.equal(mock.kind, "simulated");

      // 后台功能没配置执行器，runtime 信息如实给 null。
      const runtime = await api(b, "GET", "/api/v1/runtime");
      assert.deepEqual(runtime.json.executor_assignments, {
        mission_lead: null,
        memory_automation: null,
      });
    } finally {
      await b.app.close();
    }
  });

  it("假 agy 可执行文件只是已安装、登录未知、未验证（BUG-A1-1）", async () => {
    const dir = scratch();
    const exe = join(dir.root, "agy");
    writeFileSync(exe, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const b = await boot(dir, cleanAdapters(dir, exe));
    try {
      const res = await api(b, "GET", "/api/v1/harnesses");
      const agy = (res.json.harnesses as HarnessDescriptor[]).find((h) => h.id === "antigravity")!;
      assert.equal(agy.installed, true);
      assert.equal(agy.install_state, "installed_unconfigured");
      assert.equal(agy.auth_state, "unknown");
      assert.equal(agy.verification!.level, "unverified");
      assert.notEqual(agy.availability, "ready");
      assert.equal(agy.recommended, false);
      // 能试跑，但警告必须在。
      assert.equal(agy.runnable, true);
      assert.match(agy.run_warning ?? "", /登录\/凭据状态探测不到/);
    } finally {
      await b.app.close();
    }
  });

  it("注册表不信适配器自报：硬写 ready/推荐也会被矩阵覆盖", () => {
    const liar: HarnessDescriptor = {
      id: "codex",
      name: "codex",
      description: "",
      installed: true,
      version: "9.9.9",
      auth_state: "configured",
      availability: "ready",
      unavailable_reason: null,
      capabilities: {
        streaming: true,
        resume: true,
        cancel: true,
        models: true,
        slots: true,
        profiles: true,
        permission_modes: [],
        efforts: [],
      },
      models: [],
      recommended: true,
      verification: {
        level: "e2e_verified",
        verified_at: "2026-12-20",
        harness_version: "9.9.9",
        evidence: "我说的",
        historical_note: null,
      },
    };
    const honest = applyHonestState(liar);
    assert.equal(honest.availability, "unverified");
    assert.equal(honest.recommended, false);
    assert.equal(honest.verification!.level, "unverified");
    // A5 后 codex 的模型是 limited（手填可用、官方目录要真登录），
    // 重点没变：等级来自矩阵，不来自适配器自报的 models:true。
    assert.equal(honest.capability_claims!.models.level, "limited");
    assert.match(honest.capability_claims!.models.reason ?? "", /手填/);
    assert.equal(honest.runnable, true);
    assert.match(honest.run_warning ?? "", /未验证/);
  });

  it("验证等级没有日期/版本/证据，schema 直接拒绝", () => {
    assert.throws(() =>
      harnessVerificationSchema.parse({
        level: "e2e_verified",
        verified_at: null,
        harness_version: null,
        evidence: null,
        historical_note: null,
      }),
    );
    // 矩阵本身自洽：谁标了验证，谁就得有证据（现在没人标）。
    for (const [id, entry] of Object.entries(CAPABILITY_MATRIX)) {
      harnessVerificationSchema.parse(entry.verification);
      if (entry.verification.level !== "unverified") {
        assert.ok(entry.verification.evidence, `${id} 标了验证却没证据`);
      }
    }
  });
});

describe("A1 mock 退出生产默认", () => {
  it("使命主控没配置就报错，不静默跑模拟规划", async () => {
    const dir = scratch();
    const b = await boot(dir, cleanAdapters(dir));
    try {
      const created = await api(b, "POST", "/api/v1/missions", missionBody());
      assert.equal(created.status, 201, JSON.stringify(created.json));
      const mission = b.app.missions.requireMissionRow(created.json.mission.id as string);
      await assert.rejects(
        () => b.app.agents.ensureLeadBinding(mission),
        /未配置执行器/,
      );
      // 一条 mock 会话都不许被偷偷建出来。
      const sessions = await api(b, "GET", "/api/v1/sessions");
      assert.deepEqual(sessions.json.sessions ?? sessions.json.items ?? [], []);
    } finally {
      await b.app.close();
    }
  });

  it("记忆自动化没借到任何执行器就报错，服务内部不再有 mock 兜底", async () => {
    // 合并清理的回归：A1 当时靠 app.ts 的空字符串哨兵占住旧兜底，C9 合并后
    // 兜底本身删了。runtime 一被碰就炸，证明没配置时连会话都不会建。
    const runner = new RuntimeMemoryModelRunner({
      runtime: new Proxy({}, { get: () => { throw new Error("不该碰 runtime"); } }) as never,
      store: new Proxy({}, { get: () => { throw new Error("不该碰 store"); } }) as never,
    });
    await assert.rejects(
      () => runner.run({
        kind: "dream", systemPrompt: "s", userPrompt: "u", missionId: null,
        agentId: null, cycleId: null, harnessId: null, model: null,
        jobId: "job-1", scopeId: "scope-1",
      }),
      /未配置执行器/,
    );
  });

  it("显式指定 mock 仍可演练，用量来源标 simulated（BUG-A1-3 源头）", async () => {
    const dir = scratch();
    const b = await boot(dir, cleanAdapters(dir));
    try {
      const session = await api(b, "POST", "/api/v1/sessions", { harness: "mock", title: "演练" });
      assert.equal(session.status, 201);
      const id = session.json.session.id as string;
      const posted = await api(b, "POST", `/api/v1/sessions/${id}/messages`, { text: "你好" });
      assert.ok([200, 201, 202].includes(posted.status), JSON.stringify(posted.json));
      const deadline = Date.now() + 5000;
      let usage: Json = null;
      while (Date.now() < deadline && usage === null) {
        const events = await api(b, "GET", `/api/v1/events?session_id=${id}&after_seq=0&limit=200`);
        const rows = (events.json.events ?? []) as Json[];
        usage = rows.find((e) => e.type === "usage")?.data?.usage ?? null;
        if (usage === null) await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.ok(usage !== null, "没等到 usage 事件");
      assert.equal(usage.source, "simulated");
    } finally {
      await b.app.close();
    }
  });
});

describe("A1 调度能力筛选", () => {
  it("未验证能力默认不算满足，显式放行带警告，模拟候选也带警告", async () => {
    // 先验纯函数口径。
    const claims = CAPABILITY_MATRIX["codex"]!.claims;
    assert.equal(capabilitySatisfied(claims, "streaming", false).satisfied, true);
    assert.equal(capabilitySatisfied(claims, "tool_bridge", false).satisfied, true);
    assert.equal(capabilitySatisfied(claims, "tool_approval", false).satisfied, false);
    const allowed = capabilitySatisfied(claims, "tool_approval", true);
    assert.equal(allowed.satisfied, true);
    assert.match(allowed.warning ?? "", /显式放行/);
    assert.equal(capabilitySatisfied(claims, "profiles", true).satisfied, false);

    const dir = scratch();
    const b = await boot(dir, cleanAdapters(dir));
    try {
      const parent = await api(b, "POST", "/api/v1/sessions", { harness: "mock", title: "parent" });
      assert.equal(parent.status, 201);
      const team = await api(b, "POST", "/api/v1/teams", {
        name: "演练队",
        parent_session_id: parent.json.session.id,
        lead: { name: "lead", harness_id: "mock" },
        members: [{ name: "成员", harness_id: "mock" }],
      });
      assert.equal(team.status, 201, JSON.stringify(team.json));
      const teamId = team.json.team.id as string;

      const plain = await api(b, "POST", "/api/v1/dispatch/recommend", { team_id: teamId });
      assert.equal(plain.status, 200, JSON.stringify(plain.json));
      for (const candidate of plain.json.decision.candidates as Json[]) {
        assert.ok(
          (candidate.warnings as string[]).some((w) => w.includes("模拟")),
          "模拟候选没带警告",
        );
      }

      const strict = await api(b, "POST", "/api/v1/dispatch/recommend", {
        team_id: teamId,
        required_capabilities: ["streaming"],
      });
      assert.equal(strict.status, 200);
      assert.equal(strict.json.decision.candidates.length, 0);
      assert.ok(
        (strict.json.decision.excluded as Json[]).every((c) =>
          (c.blockers as Json[]).some((blocker) => blocker.code === "capability_unverified"),
        ),
      );

      const relaxed = await api(b, "POST", "/api/v1/dispatch/recommend", {
        team_id: teamId,
        required_capabilities: ["streaming"],
        allow_unverified_capabilities: true,
      });
      assert.equal(relaxed.status, 200);
      assert.ok(relaxed.json.decision.candidates.length > 0);
      for (const candidate of relaxed.json.decision.candidates as Json[]) {
        assert.ok((candidate.warnings as string[]).some((w) => w.includes("显式放行")));
      }
    } finally {
      await b.app.close();
    }
  });
});

describe("A1 用量来源拆分（BUG-A1-3）", () => {
  it("台账里有什么来源视图就报什么，零用量不编官方", async () => {
    const dir = scratch();
    const b = await boot(dir, cleanAdapters(dir));
    try {
      const created = await api(b, "POST", "/api/v1/missions", missionBody());
      assert.equal(created.status, 201, JSON.stringify(created.json));
      const id = created.json.mission.id as string;
      assert.deepEqual(b.app.missionBudget.getView(id).usage_by_source, {
        provider: 0,
        estimate: 0,
        simulated: 0,
        unknown: 0,
      });
      const simulated = b.app.missionBudget.reserve(id, { tokens: 100, source: "unknown" });
      assert.ok(simulated.ok);
      b.app.missionBudget.settle(id, simulated.entry.id, { tokens: 42, source: "simulated" });
      const unknown = b.app.missionBudget.reserve(id, { tokens: 500, source: "unknown" });
      assert.ok(unknown.ok);
      b.app.missionBudget.settle(id, unknown.entry.id, { source: "unknown" });
      const view = b.app.missionBudget.getView(id);
      assert.deepEqual(view.usage_by_source, { provider: 0, estimate: 0, simulated: 42, unknown: 500 });
    } finally {
      await b.app.close();
    }
  });
});
