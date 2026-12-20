// CT3-BE-05：会话注入清单 + Fresh-Eyes 零记忆审查测试（docs/CT3_SPEC.md §7）。
// 真实 HTTP + 临时 dataDir；team worker / mission worker 关闭；记忆与 Fresh-Eyes 时钟可控。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  ERROR_CODES,
  freshEyesRunResponseSchema,
  memoryInjectionSchema,
  reviewReportResponseSchema,
  type NxmCreateMemoryEntryBody,
} from "@nexuscore/contracts";
import { createApp, type AppHandle } from "../src/app.js";
import { HttpError } from "../src/errors.js";
import { buildInjection } from "../src/memory/injection.js";

const TOKEN = "test-token";
const USER_SCOPE = "scope_user_default";
const roots: string[] = [];
const booted: AppHandle[] = [];

after(async () => {
  for (const app of booted) {
    try {
      await app.close();
    } catch {
      // 已由用例内显式关闭过，忽略二次关闭错误。
    }
  }
  booted.length = 0;
  for (const dir of roots) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 个别临时目录仍被占用时不让清理拖垮整组。
    }
  }
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

interface Booted {
  app: AppHandle;
  base: string;
  dir: string;
}

async function boot(): Promise<Booted> {
  const dir = mkdtempSync(join(tmpdir(), "nexuscore-ct3-injection-"));
  roots.push(dir);
  const now = (): string => "2026-01-07T12:00:00.000Z";
  const app = await createApp(
    { ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: TOKEN },
    undefined,
    {
      teams: { startWorker: false },
      missions: { startWorker: false },
      nxm: { memory: { now }, freshEyes: { now } },
    },
  );
  const address = app.server.app.server.address();
  if (address === null || typeof address === "string") throw new Error("没绑上端口");

  const originalClose = app.close.bind(app);
  let closed = false;
  app.close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await originalClose();
  };
  booted.push(app);

  return { app, base: `http://127.0.0.1:${address.port}`, dir };
}

async function api(
  b: Booted,
  method: string,
  path: string,
  body?: unknown,
  headersExtra: Record<string, string> = {},
): Promise<{ status: number; json: Json }> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${TOKEN}`,
    ...headersExtra,
  };
  if (body !== undefined) headers["content-type"] = "application/json";
  const init: RequestInit = { method, headers };
  if (body !== undefined) init.body = JSON.stringify(body);
  const response = await fetch(`${b.base}${path}`, init);
  const json = (await response.json()) as Json;
  return { status: response.status, json };
}

async function rawApi(
  b: Booted,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: Json }> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  const init: RequestInit = { method, headers };
  if (body !== undefined) init.body = JSON.stringify(body);
  const response = await fetch(`${b.base}${path}`, init);
  const json = (await response.json()) as Json;
  return { status: response.status, json };
}

function errorCode(json: Json): string {
  return json.error.code as string;
}

function missionBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: "Fresh-Eyes 验收使命",
    purpose: "验证零记忆审查",
    objective: "跑通 prepareReview 与报告落盘",
    deadline: null,
    review_interval: null,
    completion_policy: { on_target: "maintain", on_behind: "replan", on_deadline: "report" },
    decision_authority: "strict_supervision",
    behavior_tendency: "faithful_executor",
    resource_strategy: "lean",
    ...overrides,
  };
}

async function createMission(b: Booted): Promise<string> {
  const created = await api(b, "POST", "/api/v1/missions", missionBody());
  assert.equal(created.status, 201, JSON.stringify(created.json));
  return created.json.mission.id as string;
}

async function eventTypes(b: Booted, id: string): Promise<string[]> {
  const res = await api(b, "GET", `/api/v1/missions/${id}/events?after_seq=0&limit=500`);
  assert.equal(res.status, 200);
  return (res.json.events as Json[]).map((event) => event.type as string);
}

function entryBody(scopeId: string, overrides: Record<string, unknown> = {}): NxmCreateMemoryEntryBody {
  return {
    scope_id: scopeId,
    type: "project",
    title: "注入条目",
    summary: "用于注入清单测试",
    body_md: "这是一条用于注入清单测试的记忆正文。",
    tags: [],
    source_refs: [],
    ...overrides,
  } as unknown as NxmCreateMemoryEntryBody;
}

describe("CT3-BE-05 会话注入清单 + Fresh-Eyes 零记忆", () => {
  it("1. owner 注入：scopes / 模板 / 索引文本 / token 估计", async () => {
    const b = await boot();
    b.app.memory.upsertEntry({ kind: "owner" }, entryBody(USER_SCOPE, { title: "索引里的标题甲" }));

    const injection = memoryInjectionSchema.parse(
      buildInjection(b.app.memory, { kind: "owner" }, { sessionId: "s-owner" }),
    );
    assert.ok(injection.scopes.some((scope) => scope.id === USER_SCOPE));
    assert.equal(injection.memory_enabled, true);
    assert.equal(injection.read_only, false);
    assert.ok(injection.instruction_template.includes("NexusMemory"));
    assert.ok(injection.instruction_template.includes("用户"));
    assert.ok(injection.instruction_template.includes("nexus_memory.upsert"));
    assert.ok(!injection.instruction_template.includes("{{"));
    assert.ok(injection.index_text.includes("索引里的标题甲"));
    assert.ok(injection.token_estimate > 0);
    await b.app.close();
  });

  it("2. memoryEnabled=false：空模板 / 空索引 / memory_disabled", async () => {
    const b = await boot();
    const injection = memoryInjectionSchema.parse(
      buildInjection(b.app.memory, { kind: "owner" }, { memoryEnabled: false }),
    );
    assert.deepEqual(injection.scopes, []);
    assert.equal(injection.index_text, "");
    assert.equal(injection.instruction_template, "");
    assert.equal(injection.memory_enabled, false);
    assert.ok(injection.degradation_labels.includes("memory_disabled"));
    await b.app.close();
  });

  it("3. readOnly=true：只读模式与只读工具列表", async () => {
    const b = await boot();
    const injection = memoryInjectionSchema.parse(
      buildInjection(b.app.memory, { kind: "owner" }, { readOnly: true }),
    );
    assert.equal(injection.read_only, true);
    assert.ok(injection.instruction_template.includes("只读模式"));
    assert.ok(injection.instruction_template.includes("nexus_memory.index"));
    assert.ok(!injection.instruction_template.includes("nexus_memory.upsert"));
    assert.ok(!injection.instruction_template.includes("nexus_memory.forget"));
    assert.ok(injection.degradation_labels.includes("read_only"));
    await b.app.close();
  });

  it("4. 预算截断：truncated + index_truncated，DB 仍可检索", async () => {
    const b = await boot();
    const titles: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      const title = `长条目标题-${String(i).padStart(2, "0")}-${"很长的标题内容".repeat(3)}`;
      titles.push(title);
      b.app.memory.upsertEntry(
        { kind: "owner" },
        entryBody(USER_SCOPE, {
          title,
          summary: `这是第 ${i} 条的摘要，也写得比较长一些以便触发预算截断。`,
          body_md: `第 ${i} 条的正文内容，用于验证索引预算截断之后数据库依然完整可查。`,
        }),
      );
    }

    const injection = memoryInjectionSchema.parse(
      buildInjection(b.app.memory, { kind: "owner" }, { maxTokens: 100 }),
    );
    assert.equal(injection.truncated, true);
    assert.ok(injection.degradation_labels.includes("index_truncated"));
    assert.ok(injection.index_text.length <= 500);
    const missing = titles.filter((title) => !injection.index_text.includes(title));
    assert.ok(missing.length > 0, "预算截断后不应包含全部标题");

    const found = b.app.memory.search({ kind: "owner" }, USER_SCOPE, { query: missing[0]!, limit: 10 });
    assert.ok(found.total >= 1);
    await b.app.close();
  });

  it("5. session 授权隔离：C7 后普通会话零手工授权就有用户作用域，别的作用域仍要显式共享", async () => {
    const b = await boot();
    const project = b.app.memory.createScope(
      { kind: "owner" },
      { kind: "project", owner: "owner", name: "NexusCore 项目", access_policy: "granted" },
    );
    b.app.memory.upsertEntry({ kind: "owner" }, entryBody(project.id, { title: "项目条目 P" }));
    b.app.memory.upsertEntry({ kind: "owner" }, entryBody(USER_SCOPE, { title: "用户条目 U" }));

    const session = await b.app.runtime.createSession({ harness: "mock", title: "注入隔离会话" });
    const before = buildInjection(b.app.memory, { kind: "session", id: session.id }, { sessionId: session.id });
    // 这正是 C7 修的 P0：以前这里是 []，canary 靠手工授权才过。
    assert.deepEqual(before.scopes.map((scope) => scope.id), [USER_SCOPE]);
    assert.ok(before.index_text.includes("用户条目 U"));
    assert.ok(!before.index_text.includes("项目条目 P"), "没绑上的项目不许漏进来");

    b.app.memory.grantScope(
      { kind: "owner" },
      project.id,
      { principal_kind: "session", principal_id: session.id, can_read: true, can_write: false, can_forget: false },
    );
    const after = buildInjection(b.app.memory, { kind: "session", id: session.id }, { sessionId: session.id });
    assert.deepEqual(
      after.scopes.map((scope) => scope.id).sort(),
      [USER_SCOPE, project.id].sort(),
    );
    assert.ok(after.index_text.includes("项目条目 P"));
    assert.ok(after.index_text.includes("用户条目 U"));
    await b.app.close();
  });

  it("6. reviewer 零记忆 canary：不含任何 scope / 索引 / canary", async () => {
    const b = await boot();
    b.app.memory.upsertEntry(
      { kind: "owner" },
      entryBody(USER_SCOPE, {
        title: "含 canary 的条目",
        body_md: "这条记忆正文里藏着 CANARY_SECRET_123 这个标记字符串。",
      }),
    );

    const injection = memoryInjectionSchema.parse(
      buildInjection(b.app.memory, { kind: "reviewer", id: "r1" }),
    );
    assert.deepEqual(injection.scopes, []);
    assert.equal(injection.index_text, "");
    assert.equal(injection.memory_enabled, false);
    assert.ok(injection.degradation_labels.includes("reviewer_no_memory"));
    assert.ok(!JSON.stringify(injection).includes("CANARY_SECRET_123"));
    await b.app.close();
  });

  it("7. Fresh-Eyes prepareReview：临时审查员 + 全新会话 + isolation + 零记忆注入", async () => {
    const b = await boot();
    const missionId = await createMission(b);
    b.app.memory.upsertEntry(
      { kind: "owner" },
      entryBody(USER_SCOPE, { body_md: "这条记忆正文里藏着 CANARY_SECRET_123 这个标记字符串。" }),
    );

    const run = await api(b, "POST", `/api/v1/missions/${missionId}/fresh-eyes/run`, { harness_id: "mock", prepare_only: true, allow_downgrade: true });
    assert.equal(run.status, 201, JSON.stringify(run.json));
    const parsed = freshEyesRunResponseSchema.parse(run.json);
    assert.equal(parsed.review_run.status, "running");
    assert.equal(parsed.review_run.isolation.fresh_session, true);
    assert.equal(parsed.review_run.isolation.memory_injection, "none");
    assert.equal(parsed.review_run.isolation.history_passed, false);
    assert.equal(parsed.review_run.isolation.resume_disabled, true);
    assert.ok(parsed.review_run.isolation.degradation_labels.length > 0);
    assert.equal(parsed.injection.memory_enabled, false);
    assert.equal(parsed.injection.index_text, "");
    assert.ok(!JSON.stringify(parsed).includes("CANARY_SECRET_123"));

    const agent = b.app.store.getAgent(parsed.reviewer_agent_id);
    assert.equal(agent?.role, "temp_reviewer");
    assert.equal(agent?.memory_scope, "none");

    const sessionRow = b.app.store.getSession(parsed.reviewer_session_id);
    assert.equal(sessionRow?.mission_id, missionId);
    assert.equal(sessionRow?.harness_session_id, null);

    const plain = await api(b, "GET", "/api/v1/sessions");
    assert.ok(!(plain.json.sessions as Json[]).some((s) => s.id === parsed.reviewer_session_id));
    const all = await api(b, "GET", "/api/v1/sessions?include_mission=1");
    assert.ok((all.json.sessions as Json[]).some((s) => s.id === parsed.reviewer_session_id));

    assert.ok((await eventTypes(b, missionId)).includes("review.started"));
    await b.app.close();
  });

  it("8. 审查员记忆工具全拒（index / search / upsert）并留下 denied 审计", async () => {
    const b = await boot();
    const missionId = await createMission(b);
    const run = await api(b, "POST", `/api/v1/missions/${missionId}/fresh-eyes/run`, { harness_id: "mock", prepare_only: true, allow_downgrade: true });
    assert.equal(run.status, 201);
    const reviewerId = run.json.reviewer_agent_id as string;
    const actor = { kind: "reviewer" as const, id: reviewerId };

    const isDenied = (error: unknown): boolean =>
      error instanceof HttpError && error.code === ERROR_CODES.MEMORY_ACCESS_DENIED && error.status === 403;

    await assert.rejects(
      async () => b.app.memory.invokeTool(actor, "nexus_memory.index", { scope_id: USER_SCOPE }),
      isDenied,
    );
    await assert.rejects(
      async () => b.app.memory.invokeTool(actor, "nexus_memory.search", { scope_id: USER_SCOPE, query: "" }),
      isDenied,
    );
    await assert.rejects(
      async () => b.app.memory.invokeTool(actor, "nexus_memory.upsert", entryBody(USER_SCOPE)),
      isDenied,
    );

    const events = b.app.memory.store.listMemoryAccessEvents({ actorKind: "reviewer" });
    assert.ok(events.length >= 3);
    assert.ok(events.every((row) => row.result === "denied"));
    assert.ok(events.some((row) => row.detail === "reviewer_no_memory"));
    assert.equal(b.app.memory.store.listMemoryEntries(USER_SCOPE).length, 0);
    await b.app.close();
  });

  it("9. 报告落盘：findings + completed + review.completed；重复提交 409 / 不存在 404", async () => {
    const b = await boot();
    const missionId = await createMission(b);
    const run = await api(b, "POST", `/api/v1/missions/${missionId}/fresh-eyes/run`, { harness_id: "mock", prepare_only: true, allow_downgrade: true });
    assert.equal(run.status, 201);
    const reviewRunId = run.json.review_run.id as string;

    const report = await api(b, "POST", `/api/v1/missions/${missionId}/fresh-eyes/${reviewRunId}/report`, {
      summary: "审查结论",
      findings: [
        { title: "问题A", category: "architecture", severity: "medium", observation: "观察A" },
        { title: "问题B", category: "tests", severity: "low", observation: "观察B" },
      ],
    });
    assert.equal(report.status, 200, JSON.stringify(report.json));
    const parsed = reviewReportResponseSchema.parse(report.json);
    assert.equal(parsed.review_run.status, "completed");
    assert.equal(parsed.review_run.report_summary, "审查结论");
    assert.notEqual(parsed.review_run.ended_at, null);

    const findings = b.app.store.listReviewFindings(reviewRunId);
    assert.equal(findings.length, 2);
    assert.deepEqual(
      findings.map((row) => row.finding_no),
      [1, 2],
    );
    assert.ok(findings.every((row) => row.disposition === "unreviewed"));
    assert.ok((await eventTypes(b, missionId)).includes("review.completed"));

    const again = await api(b, "POST", `/api/v1/missions/${missionId}/fresh-eyes/${reviewRunId}/report`, {
      summary: "再提交一次",
      findings: [],
    });
    assert.equal(again.status, 409);
    assert.equal(errorCode(again.json), ERROR_CODES.REVIEW_INVALID_STATE);

    const missing = await api(b, "POST", `/api/v1/missions/${missionId}/fresh-eyes/review_nope/report`, {
      summary: "不存在的审查",
      findings: [],
    });
    assert.equal(missing.status, 404);
    assert.equal(errorCode(missing.json), ERROR_CODES.REVIEW_NOT_FOUND);
    await b.app.close();
  });

  it("10. 注入路由：default / disabled / read_only / 非法 mode 400 / 未知会话 404 / 无 token 401", async () => {
    const b = await boot();
    const session = await b.app.runtime.createSession({ harness: "mock", title: "注入路由会话" });

    const normal = await api(b, "GET", `/api/v1/sessions/${session.id}/memory-injection`);
    assert.equal(normal.status, 200);
    const parsed = memoryInjectionSchema.parse(normal.json);
    assert.equal(parsed.memory_enabled, true);
    assert.ok(parsed.instruction_template.length > 0);
    assert.equal(parsed.session_id, session.id);

    const disabled = await api(b, "GET", `/api/v1/sessions/${session.id}/memory-injection?mode=disabled`);
    assert.equal(disabled.status, 200);
    assert.equal(disabled.json.memory_enabled, false);
    assert.ok((disabled.json.degradation_labels as string[]).includes("memory_disabled"));

    const readOnly = await api(b, "GET", `/api/v1/sessions/${session.id}/memory-injection?mode=read_only`);
    assert.equal(readOnly.status, 200);
    assert.equal(readOnly.json.read_only, true);

    const bad = await api(b, "GET", `/api/v1/sessions/${session.id}/memory-injection?mode=bad`);
    assert.equal(bad.status, 400);

    const unknown = await api(b, "GET", "/api/v1/sessions/session_nope/memory-injection");
    assert.equal(unknown.status, 404);

    const noToken = await rawApi(b, "GET", `/api/v1/sessions/${session.id}/memory-injection`);
    assert.equal(noToken.status, 401);
    await b.app.close();
  });

  it("11. archived 使命 409；旧记忆 scan / import 路由鉴权 401", async () => {
    const b = await boot();
    const missionId = await createMission(b);
    const stopped = await api(b, "POST", `/api/v1/missions/${missionId}/stop`, {});
    assert.equal(stopped.status, 200);

    const run = await api(b, "POST", `/api/v1/missions/${missionId}/fresh-eyes/run`, { harness_id: "mock", prepare_only: true, allow_downgrade: true });
    assert.equal(run.status, 409);
    assert.equal(errorCode(run.json), ERROR_CODES.MISSION_INVALID_STATE);

    const scan = await rawApi(b, "POST", "/api/v1/memory/legacy/scan", { paths: ["C:/none"] });
    assert.equal(scan.status, 401);
    const imp = await rawApi(b, "POST", "/api/v1/memory/legacy/import", {
      scope_id: USER_SCOPE,
      items: [
        {
          source_path: "C:/none/a.md",
          type: "project",
          title: "任意项",
          summary: "",
          body_md: "任意正文内容，长度足够。",
          tags: [],
        },
      ],
    });
    assert.equal(imp.status, 401);
    await b.app.close();
  });
});
