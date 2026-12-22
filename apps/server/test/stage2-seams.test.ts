// 第二阶段五线合并的接缝测试：每条接缝至少一条真路径断言，
// 不靠手工补产品该做的那步。捕获适配器和注入的记忆 runner 是
// 替身，验的是 NexusCore 自己的接线；真模型缝合会话的证据在
// docs/evidence/stage2-seam/，这里不冒充它。
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  ADAPTER_PROTOCOL_VERSION,
  MEMORY_TOOL_DEFINITIONS,
  type AdapterEvent,
  type AdapterRun,
  type AdapterRunInput,
  type HarnessAdapter,
  type HarnessDescriptor,
} from "@nexuscore/contracts";
import { createApp, type AppHandle } from "../src/app.js";
import { Store } from "../src/db.js";
import { ToolBridgeService } from "../src/tool-bridge/service.js";
import { builtinRegistry } from "../src/tool-bridge/registry.js";
import { ledgerBudgetGate } from "../src/tool-bridge/budget.js";

const TOKEN = "test-owner-token";
const roots: string[] = [];
const booted: AppHandle[] = [];
after(async () => {
  for (const app of booted) await app.close().catch(() => undefined);
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

class CapturingAdapter implements HarnessAdapter {
  readonly protocol_version = ADAPTER_PROTOCOL_VERSION;
  readonly tool_channel = "mcp_stdio" as const;
  readonly inputs: AdapterRunInput[] = [];
  constructor(readonly id: string) {}
  async describe(): Promise<HarnessDescriptor> {
    return {
      id: this.id, name: this.id, description: "捕获", installed: true, version: "1",
      auth_state: "configured", availability: "ready", unavailable_reason: null,
      capabilities: { streaming: true, resume: true, cancel: true, models: false, slots: false, profiles: false, permission_modes: [], efforts: [] },
      models: [],
    };
  }
  run(input: AdapterRunInput): AdapterRun {
    this.inputs.push(input);
    const events = (async function* (): AsyncGenerator<AdapterEvent> {
      yield { type: "harness.session", data: { harness_session_id: `native-${input.session_id}` } };
      yield { type: "item.text.delta", data: { item_id: `${input.turn_id}:t`, delta: "好的，这条结论值得记住：接缝测试跑通了。" } };
      yield { type: "usage", data: { usage: { input_tokens: 100, output_tokens: 20, cache_read_tokens: null, cache_write_tokens: null, reasoning_tokens: null, total_tokens: 120, source: "provider", final: true } } };
    })();
    return { events, cancel: async () => undefined };
  }
}

async function boot() {
  const dir = mkdtempSync(join(tmpdir(), "nexuscore-seams-"));
  roots.push(dir);
  const capture = new CapturingAdapter("capture");
  const app = await createApp(
    { NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: TOKEN },
    [capture],
    {
      teams: { startWorker: false }, missions: { startWorker: false },
      nxmAutomation: {
        startWorker: false,
        // C14：没配后台执行器就不会跑；测试像用户那样显式选一家。
        defaultHarness: "capture",
        runner: { run: async () => ({ text: '{"candidates":[]}', usageTokens: 321, usageSource: "provider" as const, harnessSessionId: null }) },
      },
    },
  );
  booted.push(app);
  return { app, dir, capture };
}

async function waitTurn(app: AppHandle, turnId: string) {
  for (let i = 0; i < 400; i += 1) {
    if (app.store.getTurn(turnId)?.status !== "running") return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("回合没结束");
}

describe("迁移重排：三条旧库升级路径", () => {
  function oldDb(shape: "v7" | "b8" | "c7-8"): string {
    const dir = mkdtempSync(join(tmpdir(), "nexuscore-old-"));
    roots.push(dir);
    const store = new Store(dir);
    const ts = "2026-01-01T00:00:00.000Z";
    store.db.prepare(
      `INSERT INTO sessions (id,title,harness,status,adapter_protocol_version,created_at,updated_at,kind)
       VALUES ('s-old','旧会话','mock','idle',1,?,?,?)`,
    ).run(ts, ts, shape === "c7-8" ? "team_member" : "user_chat");
    if (shape !== "b8") {
      store.db.exec("DROP TABLE usage_receipts; DROP TABLE usage_receipt_pools; DROP TABLE budget_increase_requests;");
      store.db.exec("ALTER TABLE team_budgets DROP COLUMN period;");
    } else {
      store.db.exec("DROP INDEX usage_receipts_memory_scope_idx; ALTER TABLE usage_receipts DROP COLUMN memory_scope_id; ALTER TABLE usage_receipts DROP COLUMN diagnostics_json;");
    }
    if (shape !== "c7-8") {
      // 5568344 在 Store 构造器里幂等补建了复合索引 sessions_kind_updated_idx；SQLite 不允许删除仍被索引引用的列，
      // 构造模拟旧库时须先删掉引用 kind 的索引（真实旧库升级前并无此索引，迁移完成后会幂等创建）。
      store.db.exec("DROP INDEX sessions_kind_idx; DROP INDEX IF EXISTS sessions_kind_updated_idx; ALTER TABLE sessions DROP COLUMN kind;");
    }
    // A7：旧库也没有审批收件箱（v12；A9 收据诊断占 v11），不拆掉重跑迁移会撞表已存在。
    store.db.exec("DROP TABLE approval_items; DROP TABLE approval_session_grants;");
    // 只回退拆掉过的记录；v13 的列还在库里，记录也留着（迁移器按缺号补跑）。
    // v13 本身的旧库路径在下面单独一条真回退重跑。
    if (shape === "v7") store.db.exec("DELETE FROM schema_migrations WHERE version IN (8,9,10,11,12);");
    else store.db.exec("DELETE FROM schema_migrations WHERE version IN (9,10,11,12);");
    store.close();
    return dir;
  }
  for (const shape of ["v7", "b8", "c7-8"] as const) {
    it(`${shape} 升到 17：账本、kind、作用域、诊断、审批、团队齐全，旧数据还在`, () => {
      const store = new Store(oldDb(shape));
      const versions = (store.db.prepare("SELECT version FROM schema_migrations ORDER BY version").all() as { version: number }[]).map((r) => Number(r.version));
      assert.deepEqual(versions, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]);
      const tables = new Set((store.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name));
      assert.ok(tables.has("usage_receipts") && tables.has("budget_increase_requests"));
      assert.ok(tables.has("approval_items") && tables.has("approval_session_grants"));
      const receiptCols = (store.db.prepare("PRAGMA table_info(usage_receipts)").all() as { name: string }[]).map((r) => r.name);
      assert.ok(receiptCols.includes("memory_scope_id") && receiptCols.includes("diagnostics_json"));
      const session = store.getSession("s-old")!;
      // C7 分支上写过的 kind 不能在改号时被抹掉；没 kind 的旧行默认 user_chat。
      assert.equal(session.kind, shape === "c7-8" ? "team_member" : "user_chat");
      // 升级完成后 9 个性能复合索引应齐全，且再次重开已带索引的 v22 库保持幂等。
      const expectedIndexes = [
        "sessions_updated_idx",
        "sessions_kind_updated_idx",
        "sessions_mission_updated_idx",
        "sessions_project_updated_idx",
        "usage_receipts_created_desc_idx",
        "usage_receipts_status_created_idx",
        "usage_receipts_session_created_idx",
        "usage_receipts_mission_created_idx",
        "usage_receipts_team_created_idx",
      ];
      const indexes = new Set((store.db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as { name: string }[]).map((r) => r.name));
      for (const idx of expectedIndexes) assert.ok(indexes.has(idx), `升级后缺少性能索引 ${idx}`);
      const dbDir = store.dataDir;
      store.close();
      const reopened = new Store(dbDir);
      const reopenedVersions = (reopened.db.prepare("SELECT version FROM schema_migrations ORDER BY version").all() as { version: number }[]).map((r) => Number(r.version));
      assert.deepEqual(reopenedVersions, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]);
      assert.equal(reopened.getSession("s-old")?.kind, shape === "c7-8" ? "team_member" : "user_chat");
      reopened.close();
    });
  }

  it("v12 脏库升 v13：同父会话两支活动团队留最新、其余归档，列和表齐全", () => {
    const dir = mkdtempSync(join(tmpdir(), "nexuscore-v13-"));
    roots.push(dir);
    const store = new Store(dir);
    // 真回退 v13：删索引/表/列和记录，再种下旧代码能写出来的脏数据。
    store.db.exec(`
      DROP INDEX teams_one_active_parent_idx;
      DROP TABLE team_approvals; DROP TABLE session_native_replacements;
      ALTER TABLE teams DROP COLUMN max_members;
      ALTER TABLE teams DROP COLUMN discussion_turn_budget;
      ALTER TABLE teams DROP COLUMN discussion_turns_used;
      ALTER TABLE teams DROP COLUMN broadcast_cooldown_seconds;
      ALTER TABLE teams DROP COLUMN closeout_json;
      ALTER TABLE team_members DROP COLUMN instance_id;
      ALTER TABLE team_members DROP COLUMN removed_at;
      ALTER TABLE team_members DROP COLUMN last_seen_at;
      ALTER TABLE team_tasks DROP COLUMN status_reason;
      ALTER TABLE team_tasks DROP COLUMN result_json;
      ALTER TABLE team_messages DROP COLUMN sender_kind;
      ALTER TABLE team_deliveries DROP COLUMN claimed_at;
      ALTER TABLE team_deliveries DROP COLUMN acknowledged_at;
      ALTER TABLE sessions DROP COLUMN pending_handoff;
      DELETE FROM schema_migrations WHERE version = 13;
      INSERT INTO teams (id,name,parent_session_id,status,lead_member_id,max_messages,created_at,updated_at) VALUES
        ('t-old','旧队','s-p','active',NULL,200,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z'),
        ('t-new','新队','s-p','paused',NULL,200,'2026-01-02T00:00:00.000Z','2026-01-02T00:00:00.000Z'),
        ('t-other','别家','s-q','active',NULL,200,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z');
    `);
    store.close();
    const upgraded = new Store(dir);
    assert.equal(upgraded.getTeam("t-old")?.status, "archived");
    assert.equal(upgraded.getTeam("t-new")?.status, "paused");
    assert.equal(upgraded.getTeam("t-other")?.status, "active");
    assert.equal(upgraded.getTeam("t-new")?.discussion_turn_budget, 40);
    const tables = new Set((upgraded.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name));
    assert.ok(tables.has("team_approvals") && tables.has("session_native_replacements"));
    // 约束真生效：同父会话再插活动团队被数据库拒。
    assert.throws(() => upgraded.db.exec(
      "INSERT INTO teams (id,name,parent_session_id,status,lead_member_id,max_messages,created_at,updated_at) VALUES ('t-dup','撞','s-p','active',NULL,200,'2026-01-03T00:00:00.000Z','2026-01-03T00:00:00.000Z')",
    ));
    upgraded.close();
  });
});

describe("接缝 1/2：真清单注入 + 契约工具定义", () => {
  it("桥上注册的记忆工具逐字来自 MEMORY_TOOL_DEFINITIONS，更新和分页经桥真能调", async () => {
    const { app, dir } = await boot();
    for (const definition of MEMORY_TOOL_DEFINITIONS) {
      const registered = app.toolBridge.registry.get(definition.name)!;
      assert.equal(registered.description, definition.description);
      // C6：副作用工具的 schema 在注册口统一多一个 call_id，其余逐字一致。
      const expected = structuredClone(definition.input_schema) as { properties: Record<string, unknown> };
      const actual = structuredClone(registered.input_schema) as { properties: Record<string, unknown> };
      if (registered.side_effect) {
        assert.ok(actual.properties["call_id"], `${definition.name} 该带 call_id`);
        delete actual.properties["call_id"];
      } else {
        assert.equal(actual.properties["call_id"], undefined, "只读工具不进幂等账");
      }
      assert.deepEqual(actual, expected);
    }
    const ws = join(dir, "ws"); mkdirSync(ws);
    const session = await app.runtime.createSession({ harness: "capture", title: "接缝", workspace_path: ws });
    const issued = app.toolBridge.issueCredential(app.store.getSession(session.id)!, "t1");
    // capability 里没有 scope：授权每次现查。
    assert.ok(!JSON.stringify(issued.credential).includes("scope_"));
    const cred = issued.credential;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const call = (n: string, a: Record<string, unknown>) => app.toolBridge.callTool(cred, n, a, "in_process") as Promise<any>;
    const first = await call("nexus_memory.upsert", { scope_id: "scope_user_default", type: "user", title: "甲", body_md: "v1" });
    const updated = await call("nexus_memory.upsert", {
      scope_id: "scope_user_default", entry_id: first.entry.id,
      expected_revision: first.entry.revision, body_md: "v2",
    });
    assert.equal(updated.entry.body_md, "v2", "桥上的 upsert 还是只能新建");
    await assert.rejects(
      () => call("nexus_memory.upsert", { scope_id: "scope_user_default", entry_id: first.entry.id, expected_revision: first.entry.revision, body_md: "偷覆盖" }),
      /冲突|revision/i,
    );
    for (let i = 0; i < 3; i += 1) {
      await call("nexus_memory.upsert", { scope_id: "scope_user_default", type: "user", title: `分页${i}`, body_md: "x" });
    }
    const page = await call("nexus_memory.search", { scope_id: "scope_user_default", query: "分页", limit: 2, offset: 2 });
    assert.equal(page.total, 3);
    assert.equal(page.items.length, 1, "search offset 经桥没生效");
  });

  it("真轮次的模板只列桥上真注册的工具，只读模式连写入名都不露", async () => {
    const { app, capture } = await boot();
    const session = await app.runtime.createSession({ harness: "capture", title: "注入" });
    app.memory.patchSessionMemorySettings(session.id, { mode: "read_only" });
    const turn = await app.runtime.postMessage(session.id, "你好");
    await waitTurn(app, turn.turn_id);
    const input = capture.inputs.at(-1)!;
    assert.ok(input.tool_channel!.tools.includes("nexus_memory.search"));
    assert.ok(!input.tool_channel!.tools.includes("nexus_memory.upsert"));
    assert.ok(input.memory_injection!.instruction_template.includes("nexus_memory_search"));
    assert.ok(!input.memory_injection!.instruction_template.includes("nexus_memory_upsert"));
  });
});

describe("接缝 3：required 工具过真闸，提取收据带作用域", () => {
  it("全局池见底时 required 工具被闸拦下，池子放宽就放行", async () => {
    const { app, dir } = await boot();
    const session = await app.runtime.createSession({ harness: "capture", title: "预算" });
    const registry = builtinRegistry({ memory: () => app.memory });
    registry.register({
      name: "nexus_test.paid", mcp_name: "nexus_test_paid", description: "会花钱的工具",
      input_schema: { type: "object", properties: {} }, budget: "required",
      budget_estimate_tokens: 500_000, handler: () => ({ spent: true }),
    });
    const bridge = new ToolBridgeService(app.store, { dataDir: dir, memory: () => app.memory, registry, budgetGate: ledgerBudgetGate(app.budgetGate) });
    const cred = bridge.issueCredential(app.store.getSession(session.id)!, "t-paid").credential;
    // 没护栏时真判定放行（不是默认拒绝）。
    assert.deepEqual(await bridge.callTool(cred, "nexus_test.paid", {}, "in_process"), { spent: true });
    const ts = new Date().toISOString();
    app.store.db.prepare(
      `INSERT INTO resource_pools (id,scope,mission_id,metric,period,hard_limit,name,created_at,updated_at)
       VALUES ('pool-global-test','global',NULL,'tokens','monthly',100000,'全局池',?,?)`,
    ).run(ts, ts);
    await assert.rejects(() => bridge.callTool(cred, "nexus_test.paid", {}, "in_process"), /预算闸拦下/);
    const audit = bridge.store.listAudit({ sessionId: session.id });
    assert.ok(audit.some((a) => a.tool === "nexus_test.paid" && a.result === "denied"));
  });

  it("普通提取的收据带 C7 算出的 scope，不挂使命也入账", async () => {
    const { app, dir } = await boot();
    const ws = join(dir, "proj"); mkdirSync(ws);
    const session = await app.runtime.createSession({ harness: "capture", title: "提取", workspace_path: ws });
    const job = app.memoryAutomation.enqueueExtractForTurn({
      sessionId: session.id, turnId: "turn-x",
      userText: "请记住这个重要结论，".repeat(10),
      assistantText: "结论是接缝已经接通，提取应该写到项目作用域并进全局账本。".repeat(5),
      turnStatus: "succeeded",
    });
    assert.ok(job, "提取没入队");
    await app.memoryAutomation.tick();
    const receipt = app.store.db.prepare("SELECT * FROM usage_receipts WHERE memory_job_id = ?").get(job!.id) as
      { memory_scope_id: string | null; mission_id: string | null; status: string; settled_tokens: number | null } | undefined;
    assert.ok(receipt, "提取没进账本");
    assert.equal(receipt!.memory_scope_id, job!.scope_id);
    assert.ok(receipt!.memory_scope_id!.startsWith("scope_project_"), `项目会话的提取还写用户作用域：${receipt!.memory_scope_id}`);
    assert.equal(receipt!.mission_id, null);
    assert.equal(receipt!.status, "settled");
    assert.equal(receipt!.settled_tokens, 321);
  });
});

describe("接缝 4：A4 真额度池进闸", () => {
  it("token 窗口设硬上限拦第二笔；百分比窗口只记账不编上限", async () => {
    const { app } = await boot();
    const providers = app.providers;
    const pool = providers.createQuotaPool("主池", null);
    const account = providers.createSubscriptionAccount({
      name: "主账号", harness: "codex", quota_pool_id: pool.id,
      windows: [
        { kind: "day", custom_minutes: null, unit: "tokens", limit: 1_000_000, observed_used: 600_000, observed_at: new Date().toISOString(), resets_at: null, source: "user_entered", note: null },
        { kind: "week", custom_minutes: null, unit: "percent", limit: 100, observed_used: 40, observed_at: new Date().toISOString(), resets_at: null, source: "user_entered", note: null },
      ],
    });
    const instance = providers.createInstance({
      name: "codex 主", harness: "codex", provider_id: "official:codex", subscription_account_id: account.id,
    });
    // 观测 60 万、账本 0 → 账本外 60 万；再要 50 万超 100 万硬上限。
    const denied = app.budgetGate.admit(null, { entry: "interactive", estimatedTokens: 500_000, instanceId: instance.id, harness: "codex" });
    assert.equal(denied.ok, false, "A4 池的硬上限没进闸");
    if (!denied.ok) assert.equal(denied.denial.pool_id, pool.id);
    const allowed = app.budgetGate.admit(null, { entry: "interactive", estimatedTokens: 300_000, instanceId: instance.id, harness: "codex" });
    assert.equal(allowed.ok, true);
    if (allowed.ok) {
      const tags = app.store.db.prepare("SELECT pool_id, window_kind FROM usage_receipt_pools WHERE receipt_id = ?").all(allowed.receipt.id) as { pool_id: string; window_kind: string }[];
      assert.ok(tags.some((t) => t.pool_id === pool.id && t.window_kind === "day"));
      assert.ok(tags.some((t) => t.pool_id === pool.id && t.window_kind === "week"), "百分比窗口也该记账");
      assert.equal(allowed.receipt.instance_id, instance.id);
    }
    // 没实例的调用不碰这个池。
    assert.equal(app.budgetGate.admit(null, { entry: "interactive", estimatedTokens: 5_000_000 }).ok, true);
  });
});
