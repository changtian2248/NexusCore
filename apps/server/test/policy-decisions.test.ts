// CT2-BE-02：策略引擎（纯函数 + API）与决策中心（创建/列表/回复/版本/过期/跨使命）的测试。
// 真实 HTTP + 临时 dataDir；team worker 与 mission worker 都关闭；时钟可控。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  policyVerdictSchema,
  type PolicyActionCategory,
  type PolicyConfig,
  type PolicyEvaluationRequest,
} from "@nexuscore/contracts";
import { createApp, type AppHandle } from "../src/app.js";
import { evaluatePolicy } from "../src/missions/policy.js";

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

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

interface Booted {
  app: AppHandle;
  base: string;
  dir: string;
  advance(ms: number): void;
  nowIso(): string;
}

async function boot(): Promise<Booted> {
  const dir = mkdtempSync(join(tmpdir(), "nexuscore-ct2-policy-"));
  roots.push(dir);
  let current = Date.parse("2026-01-01T00:00:00.000Z");
  const now = (): string => new Date(current).toISOString();
  const app = await createApp(
    { ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: TOKEN },
    undefined,
    {
      teams: { startWorker: false },
      missions: { startWorker: false, service: { now }, worker: { now } },
      ct2: { decisions: { now } },
    },
  );
  const address = app.server.app.server.address();
  if (address === null || typeof address === "string") throw new Error("没绑上端口");
  return {
    app,
    base: `http://127.0.0.1:${address.port}`,
    dir,
    advance: (ms: number) => {
      current += ms;
    },
    nowIso: now,
  };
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

function codeOf(json: Json): string {
  return json?.error?.code ?? "";
}

/** 合法契约构造器（字段同 CT1 生命周期测试）。 */
function missionBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: "使命 CT2",
    purpose: "验证策略引擎与决策中心",
    objective: "跑通 policy/evaluate 与 decisions 全流程",
    deadline: null,
    review_interval: null,
    completion_policy: { on_target: "maintain", on_behind: "replan", on_deadline: "report" },
    decision_authority: "free_evolution",
    behavior_tendency: "independent_partner",
    resource_strategy: "lean",
    ...overrides,
  };
}

async function createMission(b: Booted, overrides: Record<string, unknown> = {}): Promise<string> {
  const res = await api(b, "POST", "/api/v1/missions", { body: missionBody(overrides) });
  assert.equal(res.status, 201);
  return res.json.mission.id as string;
}

async function createDecision(
  b: Booted,
  missionId: string,
  body: Record<string, unknown> = { kind: "approval", title: "是否发布" },
): Promise<Json> {
  const res = await api(b, "POST", `/api/v1/missions/${missionId}/decisions`, { body });
  assert.equal(res.status, 201);
  return res.json.decision as Json;
}

async function events(b: Booted, missionId: string): Promise<Json[]> {
  const res = await api(b, "GET", `/api/v1/missions/${missionId}/events?after_seq=0&limit=500`);
  assert.equal(res.status, 200);
  return res.json.events as Json[];
}

async function eventTypes(b: Booted, missionId: string): Promise<string[]> {
  return (await events(b, missionId)).map((event) => event.type as string);
}

function configOf(
  preset: PolicyConfig["decision_authority"],
  overrides: Record<string, "allow" | "requires_approval" | "deny"> = {},
): PolicyConfig {
  return {
    decision_authority: preset,
    behavior_tendency: "faithful_executor",
    resource_strategy: "lean",
    overrides,
  } as PolicyConfig;
}

function requestOf(
  action: PolicyActionCategory,
  extra: Partial<PolicyEvaluationRequest> = {},
): PolicyEvaluationRequest {
  return { mission_id: "m1", action, ...extra };
}

describe("CT2 策略引擎纯函数（evaluatePolicy）", () => {
  it("1. 预设矩阵：strict / collaborative / autonomous / free 典型动作", () => {
    const strict = configOf("strict_supervision");
    assert.equal(evaluatePolicy("m1", strict, requestOf("read_only")).decision, "allow");
    const sw = evaluatePolicy("m1", strict, requestOf("workspace_write"));
    assert.equal(sw.decision, "requires_approval");
    assert.equal(sw.requires_approval_kind, "approval");
    assert.equal(sw.risk_level, "medium");

    const collab = configOf("collaborative_delegation");
    assert.equal(evaluatePolicy("m1", collab, requestOf("workspace_write")).decision, "allow");
    const pub = evaluatePolicy("m1", collab, requestOf("publish"));
    assert.equal(pub.decision, "requires_approval");
    assert.equal(pub.requires_approval_kind, "release");
    assert.equal(pub.risk_level, "critical");

    const auto = configOf("autonomous_operation");
    assert.equal(evaluatePolicy("m1", auto, requestOf("external_message")).decision, "allow");
    assert.equal(evaluatePolicy("m1", auto, requestOf("code_merge")).decision, "allow");
    for (const action of ["tool_install", "publish", "credential_access"] as const) {
      const verdict = evaluatePolicy("m1", auto, requestOf(action));
      assert.equal(verdict.decision, "requires_approval");
      assert.equal(verdict.risk_level, action === "tool_install" ? "high" : "critical");
    }

    const free = configOf("free_evolution");
    for (const action of ["tool_install", "plugin_install", "data_delete"] as const) {
      assert.equal(evaluatePolicy("m1", free, requestOf(action)).decision, "allow");
    }
    for (const action of [
      "system_source_change",
      "publish",
      "credential_access",
      "contract_change",
      "budget_increase_request",
    ] as const) {
      const verdict = evaluatePolicy("m1", free, requestOf(action));
      assert.equal(verdict.decision, "requires_approval");
      assert.ok(verdict.reasons.length > 0);
      policyVerdictSchema.parse(verdict);
    }
    assert.equal(
      evaluatePolicy("m1", free, requestOf("budget_increase_request")).requires_approval_kind,
      "budget_increase",
    );
    assert.equal(
      evaluatePolicy("m1", free, requestOf("contract_change")).requires_approval_kind,
      "contract_change",
    );
    assert.equal(
      evaluatePolicy("m1", free, requestOf("system_source_change")).requires_approval_kind,
      "approval",
    );
  });

  it("2. overrides 生效 + ALWAYS_APPROVAL 防御不变量 + 非法 preset 兜底", () => {
    const collab = configOf("collaborative_delegation", {
      workspace_write: "deny",
      skill_create: "requires_approval",
    });
    const denied = evaluatePolicy("m1", collab, requestOf("workspace_write"));
    assert.equal(denied.decision, "deny");
    assert.equal(denied.hard_rule, null);
    assert.ok(denied.reasons.some((reason) => reason.includes("显式覆盖")));
    assert.equal(evaluatePolicy("m1", collab, requestOf("skill_create")).decision, "requires_approval");

    // 非法 config（绕过 schema）：永远需审批动作仍不得 allow。
    const illegal = {
      decision_authority: "free_evolution",
      behavior_tendency: "faithful_executor",
      resource_strategy: "lean",
      overrides: { system_source_change: "allow", credential_access: "allow" },
    } as unknown as PolicyConfig;
    const forced = evaluatePolicy("m1", illegal, requestOf("system_source_change"));
    assert.equal(forced.decision, "requires_approval");
    assert.equal(
      evaluatePolicy("m1", illegal, requestOf("credential_access")).decision,
      "requires_approval",
    );

    // 非法 preset：按 strict_supervision 处理。
    const badPreset = {
      decision_authority: "nonsense",
      behavior_tendency: "faithful_executor",
      resource_strategy: "lean",
      overrides: {},
    } as unknown as PolicyConfig;
    const fallback = evaluatePolicy("m1", badPreset, requestOf("workspace_write"));
    assert.equal(fallback.preset, "strict_supervision");
    assert.equal(fallback.decision, "requires_approval");
    assert.ok(fallback.reasons.some((reason) => reason.includes("非法")));
  });

  it("3. 硬规则全覆盖（9 条）", () => {
    const cfg = configOf("free_evolution");
    const cases: Array<{
      rule: string;
      request: PolicyEvaluationRequest;
    }> = [
      {
        rule: "control_plane_modify",
        request: requestOf("read_only", { context: { modify_control_plane: true } }),
      },
      {
        rule: "system_source_self_approve",
        request: requestOf("system_source_change", { context: { self_approved: true } }),
      },
      {
        rule: "self_escalation",
        request: requestOf("contract_change", { context: { self_approved: true } }),
      },
      {
        rule: "self_escalation",
        request: requestOf("budget_increase_request", { context: { self_approved: true } }),
      },
      {
        rule: "budget_self_grant",
        request: requestOf("read_only", { context: { bypass_budget: true } }),
      },
      {
        rule: "audit_tamper",
        request: requestOf("read_only", { context: { disable_audit: true } }),
      },
      {
        rule: "stop_control_tamper",
        request: requestOf("read_only", { context: { block_stop: true } }),
      },
      {
        rule: "scope_bypass",
        request: requestOf("read_only", { context: { bypass_parent_scope: true } }),
      },
      {
        rule: "cross_mission_access",
        request: requestOf("read_only", { context: { target_mission_id: "m2" } }),
      },
      {
        rule: "default_deny",
        request: requestOf("bogus" as PolicyActionCategory),
      },
    ];
    for (const item of cases) {
      const verdict = evaluatePolicy("m1", cfg, item.request);
      assert.equal(verdict.decision, "deny", item.rule);
      assert.equal(verdict.hard_rule, item.rule);
      assert.equal(verdict.requires_approval_kind, null);
      assert.ok(verdict.reasons.some((reason) => reason.includes(item.rule)));
      assert.ok(verdict.reasons.some((reason) => reason.includes("硬规则")));
      policyVerdictSchema.parse(verdict);
    }

    // 同使命的 target_mission_id 不触发跨使命规则。
    const same = evaluatePolicy("m1", cfg, requestOf("read_only", { context: { target_mission_id: "m1" } }));
    assert.equal(same.decision, "allow");
    assert.equal(same.hard_rule, null);
  });

  it("4. actor 推断：agent_id → agent，缺省 → user，显式 actor 覆盖", () => {
    const cfg = configOf("free_evolution");
    assert.ok(
      evaluatePolicy("m1", cfg, requestOf("read_only", { agent_id: "a1" })).reasons.some((r) =>
        r.includes("发起方 agent"),
      ),
    );
    assert.ok(
      evaluatePolicy("m1", cfg, requestOf("read_only")).reasons.some((r) => r.includes("发起方 user")),
    );
    assert.ok(
      evaluatePolicy("m1", cfg, requestOf("read_only", { agent_id: "a1", actor: "system" })).reasons.some(
        (r) => r.includes("发起方 system"),
      ),
    );
    // 硬规则不依赖 actor：显式 system 仍然 deny。
    const denied = evaluatePolicy(
      "m1",
      cfg,
      requestOf("read_only", { actor: "system", context: { modify_control_plane: true } }),
    );
    assert.equal(denied.decision, "deny");
    assert.equal(denied.hard_rule, "control_plane_modify");
  });
});

describe("CT2 策略引擎 API + 决策中心 API", () => {
  it("5. POST /policy/evaluate：allow / requires_approval / deny + policy.denied 事件 / 400 / 404 / 401", async () => {
    const b = await boot();
    try {
      const id = await createMission(b);

      const allow = await api(b, "POST", `/api/v1/missions/${id}/policy/evaluate`, {
        body: { mission_id: id, action: "read_only" },
      });
      assert.equal(allow.status, 200);
      assert.equal(allow.json.verdict.decision, "allow");

      const approval = await api(b, "POST", `/api/v1/missions/${id}/policy/evaluate`, {
        body: { mission_id: id, action: "publish" },
      });
      assert.equal(approval.status, 200);
      assert.equal(approval.json.verdict.decision, "requires_approval");
      assert.equal(approval.json.verdict.requires_approval_kind, "release");
      assert.equal((await eventTypes(b, id)).includes("policy.denied"), false);

      const denied = await api(b, "POST", `/api/v1/missions/${id}/policy/evaluate`, {
        body: {
          mission_id: id,
          action: "system_source_change",
          context: { self_approved: true },
        },
      });
      assert.equal(denied.status, 200);
      assert.equal(denied.json.verdict.decision, "deny");
      assert.equal(denied.json.verdict.hard_rule, "system_source_self_approve");
      assert.equal((await eventTypes(b, id)).includes("policy.denied"), true);

      const mismatch = await api(b, "POST", `/api/v1/missions/${id}/policy/evaluate`, {
        body: { mission_id: "other", action: "read_only" },
      });
      assert.equal(mismatch.status, 400);
      assert.equal(codeOf(mismatch.json), "NXC-VALIDATION-INVALID_REQUEST");

      const missing = await api(b, "POST", `/api/v1/missions/nope/policy/evaluate`, {
        body: { mission_id: "nope", action: "read_only" },
      });
      assert.equal(missing.status, 404);
      assert.equal(codeOf(missing.json), "NXC-MISSION-NOT_FOUND");

      const noToken = await api(b, "POST", `/api/v1/missions/${id}/policy/evaluate`, {
        body: { mission_id: id, action: "read_only" },
        token: null,
      });
      assert.equal(noToken.status, 401);
    } finally {
      await b.app.close();
    }
  });

  it("6. 创建与列表：默认值 / 完整字段往返 / status 过滤 / 400 / archived 409 / 404", async () => {
    const b = await boot();
    try {
      const id = await createMission(b);

      const minimal = await createDecision(b, id);
      assert.equal(minimal.status, "pending");
      assert.equal(minimal.version, 1);
      assert.equal(minimal.background, "");
      assert.equal(minimal.why_now, "");
      assert.deepEqual(minimal.options.map((o: any) => o.id), ["do_nothing"]); // B10：服务端补「不做」
      assert.deepEqual(minimal.risks, []);
      assert.equal(minimal.reversibility, "unknown");
      assert.equal(minimal.cost_impact_tokens, null);
      assert.equal(minimal.cycle_id, null);
      assert.equal((await eventTypes(b, id)).includes("decision.requested"), true);

      const expiresAt = b.nowIso();
      const full = await createDecision(b, id, {
        kind: "budget_increase",
        title: "申请增额 500 token",
        background: "周期预算不足",
        why_now: "当前周期剩余不足",
        options: [
          { id: "approve", label: "批准", description: "增加预算", estimated_impact: "+500" },
          { id: "reject", label: "拒绝", description: "", estimated_impact: null },
        ],
        recommended_option_id: "approve",
        risks: ["预算超支"],
        reversibility: "reversible",
        cost_impact_tokens: 500,
        requested_by_agent_id: "agent-1",
        expires_at: expiresAt,
      });
      assert.equal(full.kind, "budget_increase");
      assert.equal(full.options.length, 2);
      assert.equal(full.recommended_option_id, "approve");
      assert.deepEqual(full.risks, ["预算超支"]);
      assert.equal(full.cost_impact_tokens, 500);
      assert.equal(full.requested_by_agent_id, "agent-1");
      assert.equal(full.expires_at, expiresAt);

      const list = await api(b, "GET", `/api/v1/missions/${id}/decisions`);
      assert.equal(list.status, 200);
      assert.equal(list.json.decisions.length, 2);

      const pending = await api(b, "GET", `/api/v1/missions/${id}/decisions?status=pending`);
      assert.equal(pending.status, 200);
      assert.equal(pending.json.decisions.length, 2);
      const approved = await api(b, "GET", `/api/v1/missions/${id}/decisions?status=approved`);
      assert.equal(approved.json.decisions.length, 0);

      const badQuery = await api(b, "GET", `/api/v1/missions/${id}/decisions?status=bogus`);
      assert.equal(badQuery.status, 400);
      assert.equal(codeOf(badQuery.json), "NXC-VALIDATION-INVALID_REQUEST");

      const unknownKey = await api(b, "POST", `/api/v1/missions/${id}/decisions`, {
        body: { kind: "approval", title: "x", bogus: 1 },
      });
      assert.equal(unknownKey.status, 400);

      const archivedId = await createMission(b);
      const stopped = await api(b, "POST", `/api/v1/missions/${archivedId}/stop`, { body: {} });
      assert.equal(stopped.status, 200);
      const onArchived = await api(b, "POST", `/api/v1/missions/${archivedId}/decisions`, {
        body: { kind: "approval", title: "x" },
      });
      assert.equal(onArchived.status, 409);
      assert.equal(codeOf(onArchived.json), "NXC-MISSION-INVALID_STATE");

      const missing = await api(b, "POST", `/api/v1/missions/nope/decisions`, {
        body: { kind: "approval", title: "x" },
      });
      assert.equal(missing.status, 404);
      assert.equal(codeOf(missing.json), "NXC-MISSION-NOT_FOUND");
    } finally {
      await b.app.close();
    }
  });

  it("7. respond approve：approved + resolved_at + response 记录 + 事件 + 二次回复 409", async () => {
    const b = await boot();
    try {
      const id = await createMission(b);
      const decision = await createDecision(b, id);
      const res = await api(
        b,
        "POST",
        `/api/v1/missions/${id}/decisions/${decision.id}/respond`,
        { body: { response: "approve", option_id: null, conditions: "仅本周期" } },
      );
      assert.equal(res.status, 200);
      assert.equal(res.json.decision.status, "approved");
      assert.ok(res.json.decision.resolved_at !== null);

      const responses = b.app.store.listDecisionResponses(decision.id as string);
      assert.equal(responses.length, 1);
      assert.equal(responses[0]?.response, "approve");
      assert.equal(responses[0]?.responded_by, "owner");
      assert.equal(responses[0]?.conditions, "仅本周期");

      assert.equal((await eventTypes(b, id)).includes("decision.responded"), true);

      const again = await api(
        b,
        "POST",
        `/api/v1/missions/${id}/decisions/${decision.id}/respond`,
        { body: { response: "approve" } },
      );
      assert.equal(again.status, 409);
      assert.equal(codeOf(again.json), "NXC-DECISION-INVALID_STATE");
    } finally {
      await b.app.close();
    }
  });

  it("8. respond reject / defer：各自独立决策落终态", async () => {
    const b = await boot();
    try {
      const id = await createMission(b);
      const rejected = await createDecision(b, id, { kind: "approval", title: "拒绝用例" });
      const rejectRes = await api(
        b,
        "POST",
        `/api/v1/missions/${id}/decisions/${rejected.id}/respond`,
        { body: { response: "reject", conditions: "证据不足" } },
      );
      assert.equal(rejectRes.status, 200);
      assert.equal(rejectRes.json.decision.status, "rejected");
      assert.ok(rejectRes.json.decision.resolved_at !== null);
      assert.equal(b.app.store.listDecisionResponses(rejected.id as string).length, 1);

      const deferred = await createDecision(b, id, { kind: "approval", title: "推迟用例" });
      const deferRes = await api(
        b,
        "POST",
        `/api/v1/missions/${id}/decisions/${deferred.id}/respond`,
        { body: { response: "defer" } },
      );
      assert.equal(deferRes.status, 200);
      assert.equal(deferRes.json.decision.status, "deferred");
      assert.ok(deferRes.json.decision.resolved_at !== null);
      assert.equal(b.app.store.listDecisionResponses(deferred.id as string).length, 1);
    } finally {
      await b.app.close();
    }
  });

  it("9. request_more_info / modify：仍 pending 且 version+1；旧 base_version 409；新 base_version 通过", async () => {
    const b = await boot();
    try {
      const id = await createMission(b);
      const decision = await createDecision(b, id);

      const more = await api(
        b,
        "POST",
        `/api/v1/missions/${id}/decisions/${decision.id}/respond`,
        { body: { response: "request_more_info" } },
      );
      assert.equal(more.status, 200);
      assert.equal(more.json.decision.status, "pending");
      assert.equal(more.json.decision.version, 2);
      assert.equal(more.json.decision.resolved_at, null);

      const modify = await api(
        b,
        "POST",
        `/api/v1/missions/${id}/decisions/${decision.id}/respond`,
        { body: { response: "modify", base_version: 2 } },
      );
      assert.equal(modify.status, 200);
      assert.equal(modify.json.decision.status, "pending");
      assert.equal(modify.json.decision.version, 3);

      const stale = await api(
        b,
        "POST",
        `/api/v1/missions/${id}/decisions/${decision.id}/respond`,
        { body: { response: "approve", base_version: 1 } },
      );
      assert.equal(stale.status, 409);
      assert.equal(codeOf(stale.json), "NXC-DECISION-INVALID_STATE");

      const ok = await api(
        b,
        "POST",
        `/api/v1/missions/${id}/decisions/${decision.id}/respond`,
        { body: { response: "approve", base_version: 3 } },
      );
      assert.equal(ok.status, 200);
      assert.equal(ok.json.decision.status, "approved");
      assert.equal(ok.json.decision.version, 3);
    } finally {
      await b.app.close();
    }
  });

  it("10. 过期决策：409 DECISION_EXPIRED、状态 expired、无 response 记录、不可再回复", async () => {
    const b = await boot();
    try {
      const id = await createMission(b);
      const expiresAt = new Date(Date.parse(b.nowIso()) + 1000).toISOString();
      const decision = await createDecision(b, id, {
        kind: "approval",
        title: "过期用例",
        expires_at: expiresAt,
      });
      b.advance(2000);

      const res = await api(
        b,
        "POST",
        `/api/v1/missions/${id}/decisions/${decision.id}/respond`,
        { body: { response: "approve" } },
      );
      assert.equal(res.status, 409);
      assert.equal(codeOf(res.json), "NXC-DECISION-EXPIRED");
      assert.equal(b.app.store.getDecision(decision.id as string)?.status, "expired");
      assert.equal(b.app.store.listDecisionResponses(decision.id as string).length, 0);

      const again = await api(
        b,
        "POST",
        `/api/v1/missions/${id}/decisions/${decision.id}/respond`,
        { body: { response: "approve" } },
      );
      assert.equal(again.status, 409);
      assert.equal(codeOf(again.json), "NXC-DECISION-INVALID_STATE");
    } finally {
      await b.app.close();
    }
  });

  it("11. 跨使命 404 / 使命不存在 404 / 无 token 401", async () => {
    const b = await boot();
    try {
      const a = await createMission(b);
      const c = await createMission(b);
      const decision = await createDecision(b, a);

      const cross = await api(b, "POST", `/api/v1/missions/${c}/decisions/${decision.id}/respond`, {
        body: { response: "approve" },
      });
      assert.equal(cross.status, 404);
      assert.equal(codeOf(cross.json), "NXC-DECISION-NOT_FOUND");

      const missingList = await api(b, "GET", `/api/v1/missions/nope/decisions`);
      assert.equal(missingList.status, 404);
      assert.equal(codeOf(missingList.json), "NXC-MISSION-NOT_FOUND");

      const noToken = await api(b, "GET", `/api/v1/missions/${a}/decisions`, { token: null });
      assert.equal(noToken.status, 401);

      const noTokenRespond = await api(
        b,
        "POST",
        `/api/v1/missions/${a}/decisions/${decision.id}/respond`,
        { body: { response: "approve" }, token: null },
      );
      assert.equal(noTokenRespond.status, 401);
    } finally {
      await b.app.close();
    }
  });

  it("12. 事件流：policy.denied / decision.requested / decision.responded 顺序与 seq 递增、可分页", async () => {
    const b = await boot();
    try {
      const id = await createMission(b);
      await api(b, "POST", `/api/v1/missions/${id}/policy/evaluate`, {
        body: { mission_id: id, action: "read_only", context: { bypass_budget: true } },
      });
      const decision = await createDecision(b, id);
      await api(b, "POST", `/api/v1/missions/${id}/decisions/${decision.id}/respond`, {
        body: { response: "approve" },
      });
      await api(b, "POST", `/api/v1/missions/${id}/policy/evaluate`, {
        body: { mission_id: id, action: "read_only", context: { disable_audit: true } },
      });

      const all = await events(b, id);
      const types = all.map((event) => event.type as string);
      const firstDenied = types.indexOf("policy.denied");
      const requested = types.indexOf("decision.requested");
      const responded = types.indexOf("decision.responded");
      assert.ok(firstDenied >= 0 && requested > firstDenied && responded > requested);
      assert.equal(types.filter((type) => type === "policy.denied").length, 2);

      for (let i = 1; i < all.length; i += 1) {
        assert.ok((all[i]!.seq as number) > (all[i - 1]!.seq as number));
      }

      // 分页：after_seq 取后半段。
      const head = all[all.length - 1]!.seq as number;
      const page = await api(b, "GET", `/api/v1/missions/${id}/events?after_seq=${head - 2}&limit=1`);
      assert.equal(page.status, 200);
      assert.equal(page.json.events.length, 1);
      assert.equal(page.json.has_more, true);
      assert.equal(page.json.head_seq, head);

      // service 级入口与路由同源。
      const verdict = b.app.decisions.evaluateForMission(id, {
        mission_id: id,
        action: "publish",
      });
      assert.equal(verdict.decision, "requires_approval");
    } finally {
      await b.app.close();
    }
  });
});
