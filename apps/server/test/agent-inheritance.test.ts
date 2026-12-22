// CT6-BE-03：Agent 派生与显式继承（D-046 ②）集成测试。
// 真实 HTTP + 临时 dataDir + 默认 mock 适配器；后台 worker 全部关闭。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  ERROR_CODES,
  agentActivateResponseSchema,
  agentBindingChangeResponseSchema,
  agentDeriveResponseSchema,
  agentDetailResponseSchema,
} from "@nexuscore/contracts";
import { createApp, type AppHandle } from "../src/app.js";
import { HttpError } from "../src/errors.js";

const TOKEN = "test-token";
const NOW = "2026-03-04T00:00:00.000Z";
const roots: string[] = [];
const booted: AppHandle[] = [];

after(async () => {
  // 兜底：断言失败也不能遗留 HTTP 监听句柄，否则 node --test 不退出。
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
  const dir = mkdtempSync(join(tmpdir(), "nexuscore-ct6-inheritance-"));
  roots.push(dir);
  const now = (): string => NOW;
  const app = await createApp(
    { ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: TOKEN },
    undefined,
    {
      teams: { startWorker: false },
      missions: { startWorker: false },
      nxm: { memory: { now } },
      nxmAutomation: { startWorker: false },
      ct6: { inheritance: { now } },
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

function errorCode(json: Json): string {
  return json.error.code as string;
}

function missionBody(title: string): Record<string, unknown> {
  return {
    title,
    purpose: "验证 CT6 Agent 派生与显式继承",
    objective: "派生成员默认 suspended，显式选择经验，不复制权限",
    deadline: null,
    review_interval: null,
    completion_policy: { on_target: "maintain", on_behind: "replan", on_deadline: "report" },
    decision_authority: "strict_supervision",
    behavior_tendency: "faithful_executor",
    resource_strategy: "lean",
    // B11：激活要真入队，使命得先有 lead 和团队（mock 明写演练）。
    lead: { mode: "lead_chat", harness_id: "mock", rehearsal: true },
  };
}

async function createMission(
  b: Booted,
  title: string,
): Promise<{ missionId: string; leadId: string }> {
  const res = await api(b, "POST", "/api/v1/missions", { body: missionBody(title) });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return {
    missionId: res.json.mission.id as string,
    leadId: res.json.mission.lead_agent_id as string,
  };
}

/** 用 MemoryProvisioner 建好使命作用域与主 Agent 作用域，返回 mission scope id。 */
function ensureMissionScope(b: Booted, missionId: string, leadId: string): string {
  const mission = b.app.store.getMission(missionId);
  assert.ok(mission !== undefined);
  b.app.memoryProvisioner.ensureMissionScopes(mission, { leadAgentId: leadId });
  return `scope_mission_${missionId}`;
}

async function createEntry(
  b: Booted,
  scopeId: string,
  input: {
    type?: string;
    title: string;
    summary?: string;
    body_md: string;
    tags?: string[];
    source_refs?: string[];
    experience?: Record<string, unknown>;
  },
): Promise<string> {
  const res = await api(b, "POST", `/api/v1/memory/scopes/${scopeId}/entries`, {
    body: {
      scope_id: scopeId,
      type: input.type ?? "project",
      title: input.title,
      summary: input.summary ?? "",
      body_md: input.body_md,
      tags: input.tags ?? [],
      source_refs: input.source_refs ?? [],
      ...(input.experience !== undefined ? { experience: input.experience } : {}),
    },
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json.entry.id as string;
}

function parseJsonArray(raw: string): string[] {
  return JSON.parse(raw) as string[];
}

describe("CT6-BE-03 Agent 派生与显式继承", () => {
  it("1. 派生：使命 scope 2 条（1 条带 experience）→ 201 suspended member，继承记录正确", async () => {
    const b = await boot();
    try {
      const { missionId, leadId } = await createMission(b, "派生使命一");
      const missionScope = ensureMissionScope(b, missionId, leadId);
      const entry1 = await createEntry(b, missionScope, {
        title: "经验一：发布前检查",
        summary: "发布前检查清单",
        body_md: "发布前必须跑全量回归并核对变更。",
        tags: ["发布", "检查"],
        source_refs: ["src-1"],
        experience: {
          event: "上线失败",
          reason: "漏跑回归",
          outcome: "回滚",
          rule: "发布前必须跑全量回归",
          validation_status: "verified",
        },
      });
      const entry2 = await createEntry(b, missionScope, {
        type: "feedback",
        title: "经验二：评审意见",
        summary: "评审需给出证据",
        body_md: "审查发现要附上证据与建议。",
        tags: ["评审"],
      });

      const res = await api(b, "POST", `/api/v1/agents/${leadId}/derive`, {
        body: {
          mission_id: missionId,
          name: "继承成员",
          inherit_entry_ids: [entry1, entry2],
          note: "试派生",
        },
      });
      assert.equal(res.status, 201, JSON.stringify(res.json));
      const parsed = agentDeriveResponseSchema.parse(res.json);
      const { agent, inheritance } = parsed;

      assert.equal(agent.role, "member");
      assert.equal(agent.status, "suspended");
      assert.equal(agent.current_binding_id, null);
      assert.equal(agent.memory_scope, "agent");
      assert.equal(agent.mission_id, missionId);
      assert.equal(agent.name, "继承成员");
      // 未显式传 behavior_tendency → 沿用来历源 Agent（使命主 Agent）。
      assert.equal(agent.behavior_tendency, "faithful_executor");

      assert.equal(inheritance.source_agent_id, leadId);
      assert.equal(inheritance.target_agent_id, agent.id);
      assert.equal(inheritance.mission_id, missionId);
      assert.deepEqual(inheritance.inherited_entry_ids, [entry1, entry2]);
      assert.equal(inheritance.note, "试派生");
      assert.ok(inheritance.created_at.length > 0);

      // 记录已落库，可按 target 过滤查回。
      const listed = b.app.agentDerivation.listInheritances({ targetAgentId: agent.id });
      assert.equal(listed.length, 1);
      assert.deepEqual(listed[0], inheritance);
      assert.ok(b.app.store.getAgent(agent.id) !== undefined);
    } finally {
      await b.app.close();
    }
  });

  it("2. 经验复制到自身 agent scope：字段保留、source_refs 标记、原条目不变、不复制权限", async () => {
    const b = await boot();
    try {
      const { missionId, leadId } = await createMission(b, "派生使命二");
      const missionScope = ensureMissionScope(b, missionId, leadId);
      const experience = {
        event: "上线失败",
        reason: "漏跑回归",
        outcome: "回滚",
        rule: "发布前必须跑全量回归",
        validation_status: "verified",
      };
      const entry1 = await createEntry(b, missionScope, {
        title: "经验一：发布前检查",
        summary: "发布前检查清单",
        body_md: "发布前必须跑全量回归并核对变更。",
        tags: ["发布", "检查"],
        source_refs: ["ref-a", "ref-b"],
        experience,
      });
      const entry2 = await createEntry(b, missionScope, {
        type: "feedback",
        title: "经验二：评审意见",
        summary: "评审需给出证据",
        body_md: "审查发现要附上证据与建议。",
        tags: ["评审"],
      });

      const res = await api(b, "POST", `/api/v1/agents/${leadId}/derive`, {
        body: { mission_id: missionId, name: "复制检查成员", inherit_entry_ids: [entry1, entry2] },
      });
      assert.equal(res.status, 201, JSON.stringify(res.json));
      const { agent } = agentDeriveResponseSchema.parse(res.json);
      const newId = agent.id;
      const ownScope = `scope_agent_${newId}`;

      const copies = b.app.memory.store.listMemoryEntries(ownScope);
      assert.equal(copies.length, 2);
      const copy1 = copies.find((row) => row.title === "经验一：发布前检查");
      const copy2 = copies.find((row) => row.title === "经验二：评审意见");
      assert.ok(copy1 !== undefined && copy2 !== undefined);
      assert.notEqual(copy1.id, entry1);
      assert.notEqual(copy2.id, entry2);

      // 复制条目保留 type/title/body/tags/experience 与 inherit 标记。
      assert.equal(copy1.type, "project");
      assert.equal(copy1.summary, "发布前检查清单");
      assert.equal(copy1.body_md, "发布前必须跑全量回归并核对变更。");
      assert.deepEqual(parseJsonArray(copy1.tags_json), ["发布", "检查"]);
      assert.deepEqual(parseJsonArray(copy1.source_refs_json), [
        "ref-a",
        "ref-b",
        `inherit:${leadId}:${entry1}`,
      ]);
      assert.deepEqual(JSON.parse(copy1.experience_json ?? "null"), experience);
      assert.equal(copy1.status, "active");
      assert.equal(copy1.scope_id, ownScope);

      assert.equal(copy2.type, "feedback");
      assert.deepEqual(parseJsonArray(copy2.tags_json), ["评审"]);
      assert.deepEqual(parseJsonArray(copy2.source_refs_json), [`inherit:${leadId}:${entry2}`]);
      assert.equal(copy2.experience_json, null);

      // 原使命 scope 条目不变。
      const orig1 = b.app.memory.store.getMemoryEntry(entry1);
      const orig2 = b.app.memory.store.getMemoryEntry(entry2);
      assert.ok(orig1 !== undefined && orig2 !== undefined);
      assert.equal(orig1.scope_id, missionScope);
      assert.equal(orig2.scope_id, missionScope);
      assert.equal(orig1.title, "经验一：发布前检查");
      assert.equal(orig1.body_md, "发布前必须跑全量回归并核对变更。");
      assert.equal(Number(orig1.revision), 1);
      assert.equal(orig1.status, "active");
      assert.deepEqual(parseJsonArray(orig1.source_refs_json), ["ref-a", "ref-b"]);
      assert.deepEqual(JSON.parse(orig1.experience_json ?? "null"), experience);
      assert.deepEqual(parseJsonArray(orig2.source_refs_json), []);
      assert.equal(b.app.memory.store.listMemoryEntries(missionScope).length, 2);

      // 新 agent 仅被授予自身 agent scope：访问使命 scope 被拒（403 MEMORY_ACCESS_DENIED）。
      assert.throws(
        () => b.app.memory.index({ kind: "agent", id: newId }, missionScope),
        (error: unknown) =>
          error instanceof HttpError &&
          error.code === ERROR_CODES.MEMORY_ACCESS_DENIED &&
          error.status === 403,
      );
      const ownIndex = b.app.memory.index({ kind: "agent", id: newId }, ownScope);
      assert.equal(ownIndex.entry_count, 2);
      assert.equal(b.app.memory.store.getScopeGrant(missionScope, "agent", newId), undefined);
      const ownGrant = b.app.memory.store.getScopeGrant(ownScope, "agent", newId);
      assert.ok(ownGrant !== undefined);
      assert.equal(Number(ownGrant.can_read), 1);
      assert.equal(Number(ownGrant.can_write), 1);
      assert.equal(Number(ownGrant.can_forget), 1);
    } finally {
      await b.app.close();
    }
  });

  it("3. 显式启用：activate → active；重复 activate 409；不存在 404", async () => {
    const b = await boot();
    try {
      const { missionId, leadId } = await createMission(b, "派生使命三");
      const missionScope = ensureMissionScope(b, missionId, leadId);
      const entry = await createEntry(b, missionScope, {
        title: "启用测试经验",
        body_md: "用于验证显式启用。",
      });
      const derived = await api(b, "POST", `/api/v1/agents/${leadId}/derive`, {
        body: { mission_id: missionId, name: "待启用成员", inherit_entry_ids: [entry] },
      });
      assert.equal(derived.status, 201, JSON.stringify(derived.json));
      const newId = agentDeriveResponseSchema.parse(derived.json).agent.id;

      // B11：激活真建会话入队（没补绑定就继承 lead 的执行器）。
      const activated = await api(b, "POST", `/api/v1/agents/${newId}/activate`);
      assert.equal(activated.status, 200, JSON.stringify(activated.json));
      const parsed = agentActivateResponseSchema.parse(activated.json);
      assert.equal(parsed.agent.id, newId);
      assert.equal(parsed.agent.status, "active");
      assert.equal(parsed.agent.role, "member");

      const again = await api(b, "POST", `/api/v1/agents/${newId}/activate`);
      assert.equal(again.status, 409, JSON.stringify(again.json));
      assert.equal(errorCode(again.json), ERROR_CODES.MISSION_INVALID_STATE);
      assert.equal(errorCode(again.json), "NXC-MISSION-INVALID_STATE");

      const missing = await api(b, "POST", "/api/v1/agents/agent-nope/activate");
      assert.equal(missing.status, 404, JSON.stringify(missing.json));
      assert.equal(errorCode(missing.json), ERROR_CODES.AGENT_NOT_FOUND);
      assert.equal(errorCode(missing.json), "NXC-AGENT-NOT-FOUND");

      const detail = await api(b, "GET", `/api/v1/agents/${newId}`);
      assert.equal(detail.status, 200, JSON.stringify(detail.json));
      const parsedDetail = agentDetailResponseSchema.parse(detail.json);
      assert.equal(parsedDetail.agent.status, "active");
      assert.ok(parsedDetail.binding !== null, "激活后该有真 binding，不是只改状态");
      assert.ok(parsed.session_id, "激活该真建会话");
    } finally {
      await b.app.close();
    }
  });

  it("4. 预检拒绝且不产生数据：缺条目/无关 scope/scope none+条目/归档条目/归档或完成使命/源或使命不存在", async () => {
    const b = await boot();
    try {
      const { missionId, leadId } = await createMission(b, "派生使命四");
      const missionScope = ensureMissionScope(b, missionId, leadId);
      const entry = await createEntry(b, missionScope, {
        title: "可继承经验",
        body_md: "合法 active 条目。",
      });
      const archivedEntry = await createEntry(b, missionScope, {
        title: "已归档经验",
        body_md: "归档后不可继承。",
      });
      b.app.memory.forget({ kind: "owner" }, missionScope, archivedEntry, {
        reason: "测试归档",
        mode: "archive",
      });
      assert.equal(b.app.memory.store.getMemoryEntry(archivedEntry)?.status, "archived");

      // 另一个无关 project scope 的条目。
      const scopeRes = await api(b, "POST", "/api/v1/memory/scopes", {
        body: { kind: "project", owner: "owner", name: "无关项目", access_policy: "granted" },
      });
      assert.equal(scopeRes.status, 201, JSON.stringify(scopeRes.json));
      const unrelatedScope = scopeRes.json.scope.id as string;
      const unrelatedEntry = await createEntry(b, unrelatedScope, {
        title: "无关经验",
        summary: "无关",
        body_md: "不应被继承到派生成员。",
      });

      // 归档与已完成使命（用各自的主 Agent 作为源，使命状态检查应先拒绝）。
      const archived = await createMission(b, "已归档使命");
      b.app.store.updateMission(archived.missionId, { status: "archived", archived_at: NOW });
      const completed = await createMission(b, "已完成使命");
      b.app.store.updateMission(completed.missionId, { status: "completed" });

      const countAgents = (): number => b.app.store.listAgents().length;

      // 不存在条目 → 404 MEMORY_ENTRY_NOT_FOUND，不产生数据。
      let before = countAgents();
      const missingEntry = await api(b, "POST", `/api/v1/agents/${leadId}/derive`, {
        body: {
          mission_id: missionId,
          name: "拒绝成员一",
          inherit_entry_ids: [entry, "entry-missing"],
        },
      });
      assert.equal(missingEntry.status, 404, JSON.stringify(missingEntry.json));
      assert.equal(errorCode(missingEntry.json), ERROR_CODES.MEMORY_ENTRY_NOT_FOUND);
      assert.equal(countAgents(), before);

      // 无关作用域条目 → 403 MEMORY_ACCESS_DENIED（全部通过才创建）。
      before = countAgents();
      const unrelated = await api(b, "POST", `/api/v1/agents/${leadId}/derive`, {
        body: {
          mission_id: missionId,
          name: "拒绝成员二",
          inherit_entry_ids: [entry, unrelatedEntry],
        },
      });
      assert.equal(unrelated.status, 403, JSON.stringify(unrelated.json));
      assert.equal(errorCode(unrelated.json), ERROR_CODES.MEMORY_ACCESS_DENIED);
      assert.equal(countAgents(), before);

      // memory_scope none 且带继承条目 → 400 VALIDATION_INVALID_REQUEST。
      before = countAgents();
      const noneWithEntries = await api(b, "POST", `/api/v1/agents/${leadId}/derive`, {
        body: {
          mission_id: missionId,
          name: "拒绝成员三",
          memory_scope: "none",
          inherit_entry_ids: [entry],
        },
      });
      assert.equal(noneWithEntries.status, 400, JSON.stringify(noneWithEntries.json));
      assert.equal(errorCode(noneWithEntries.json), ERROR_CODES.VALIDATION_INVALID_REQUEST);
      assert.equal(countAgents(), before);

      // 已归档（非 active）条目 → 400 VALIDATION_INVALID_REQUEST。
      before = countAgents();
      const inactive = await api(b, "POST", `/api/v1/agents/${leadId}/derive`, {
        body: { mission_id: missionId, name: "拒绝成员四", inherit_entry_ids: [archivedEntry] },
      });
      assert.equal(inactive.status, 400, JSON.stringify(inactive.json));
      assert.equal(errorCode(inactive.json), ERROR_CODES.VALIDATION_INVALID_REQUEST);
      assert.equal(countAgents(), before);

      // archived 使命 → 409 MISSION_INVALID_STATE。
      before = countAgents();
      const archivedRes = await api(b, "POST", `/api/v1/agents/${archived.leadId}/derive`, {
        body: { mission_id: archived.missionId, name: "拒绝成员五", inherit_entry_ids: [] },
      });
      assert.equal(archivedRes.status, 409, JSON.stringify(archivedRes.json));
      assert.equal(errorCode(archivedRes.json), ERROR_CODES.MISSION_INVALID_STATE);
      assert.equal(countAgents(), before);

      // completed 使命 → 409 MISSION_INVALID_STATE。
      before = countAgents();
      const completedRes = await api(b, "POST", `/api/v1/agents/${completed.leadId}/derive`, {
        body: { mission_id: completed.missionId, name: "拒绝成员六", inherit_entry_ids: [] },
      });
      assert.equal(completedRes.status, 409, JSON.stringify(completedRes.json));
      assert.equal(errorCode(completedRes.json), ERROR_CODES.MISSION_INVALID_STATE);
      assert.equal(countAgents(), before);

      // source 不存在 → 404 AGENT_NOT_FOUND。
      before = countAgents();
      const missingSource = await api(b, "POST", "/api/v1/agents/agent-missing/derive", {
        body: { mission_id: missionId, name: "拒绝成员七", inherit_entry_ids: [] },
      });
      assert.equal(missingSource.status, 404, JSON.stringify(missingSource.json));
      assert.equal(errorCode(missingSource.json), ERROR_CODES.AGENT_NOT_FOUND);
      assert.equal(countAgents(), before);

      // 使命不存在 → 404 MISSION_NOT_FOUND。
      before = countAgents();
      const missingMission = await api(b, "POST", `/api/v1/agents/${leadId}/derive`, {
        body: { mission_id: "mission-missing", name: "拒绝成员八", inherit_entry_ids: [] },
      });
      assert.equal(missingMission.status, 404, JSON.stringify(missingMission.json));
      assert.equal(errorCode(missingMission.json), ERROR_CODES.MISSION_NOT_FOUND);
      assert.equal(countAgents(), before);

      // 所有拒绝均未落继承记录。
      assert.equal(b.app.store.listAgentInheritances().length, 0);
    } finally {
      await b.app.close();
    }
  });

  it("5. 源为 temp_reviewer 或 memory_scope none → 409；GET/PATCH 既有 agent 路由兼容", async () => {
    const b = await boot();
    try {
      const { missionId, leadId } = await createMission(b, "派生使命五");
      const missionScope = ensureMissionScope(b, missionId, leadId);
      await createEntry(b, missionScope, { title: "既有经验", body_md: "用于检查既有路由。" });

      // temp_reviewer 源：先经 Fresh-Eyes 建一个临时审查员（memory_scope none / role temp_reviewer）。
      const run = await api(b, "POST", `/api/v1/missions/${missionId}/fresh-eyes/run`, {
        body: { harness_id: "mock", prepare_only: true },
      });
      assert.equal(run.status, 201, JSON.stringify(run.json));
      const reviewerId = run.json.reviewer_agent_id as string;
      let before = b.app.store.listAgents().length;
      const fromReviewer = await api(b, "POST", `/api/v1/agents/${reviewerId}/derive`, {
        body: { mission_id: missionId, name: "审查员派生", inherit_entry_ids: [] },
      });
      assert.equal(fromReviewer.status, 409, JSON.stringify(fromReviewer.json));
      assert.equal(errorCode(fromReviewer.json), ERROR_CODES.MISSION_INVALID_STATE);
      assert.equal(b.app.store.listAgents().length, before);

      // 派生出 memory_scope none 的成员（不建自身 scope、不复制条目），再以它为源 → 409。
      const noneDerived = await api(b, "POST", `/api/v1/agents/${leadId}/derive`, {
        body: {
          mission_id: missionId,
          name: "无记忆成员",
          memory_scope: "none",
          inherit_entry_ids: [],
        },
      });
      assert.equal(noneDerived.status, 201, JSON.stringify(noneDerived.json));
      const noneParsed = agentDeriveResponseSchema.parse(noneDerived.json);
      assert.equal(noneParsed.agent.memory_scope, "none");
      assert.deepEqual(noneParsed.inheritance.inherited_entry_ids, []);
      const noneId = noneParsed.agent.id;
      assert.equal(b.app.memory.store.getMemoryScope(`scope_agent_${noneId}`), undefined);

      before = b.app.store.listAgents().length;
      const fromNone = await api(b, "POST", `/api/v1/agents/${noneId}/derive`, {
        body: { mission_id: missionId, name: "孙成员", inherit_entry_ids: [] },
      });
      assert.equal(fromNone.status, 409, JSON.stringify(fromNone.json));
      assert.equal(errorCode(fromNone.json), ERROR_CODES.MISSION_INVALID_STATE);
      assert.equal(b.app.store.listAgents().length, before);

      // 既有 GET agent 详情仍工作。
      const noneDetail = await api(b, "GET", `/api/v1/agents/${noneId}`);
      assert.equal(noneDetail.status, 200, JSON.stringify(noneDetail.json));
      const parsedNone = agentDetailResponseSchema.parse(noneDetail.json);
      assert.equal(parsedNone.agent.id, noneId);
      assert.equal(parsedNone.agent.memory_scope, "none");
      assert.equal(parsedNone.binding, null);

      // 既有 PATCH binding 仍工作（lead 为 active，使命未归档/完成）。
      const patch = await api(b, "PATCH", `/api/v1/agents/${leadId}/binding`, {
        body: { harness_id: "mock" },
      });
      assert.equal(patch.status, 200, JSON.stringify(patch.json));
      const parsedPatch = agentBindingChangeResponseSchema.parse(patch.json);
      assert.equal(parsedPatch.agent.id, leadId);
      assert.equal(parsedPatch.binding.harness_id, "mock");
      assert.equal(parsedPatch.binding.status, "active");

      const leadDetail = await api(b, "GET", `/api/v1/agents/${leadId}`);
      assert.equal(leadDetail.status, 200, JSON.stringify(leadDetail.json));
      const parsedLead = agentDetailResponseSchema.parse(leadDetail.json);
      assert.equal(parsedLead.agent.id, leadId);
      assert.equal(parsedLead.binding?.id, parsedPatch.binding.id);
    } finally {
      await b.app.close();
    }
  });

  it("6. 未知字段/invalid body → 400；无 token 401", async () => {
    const b = await boot();
    try {
      const { missionId, leadId } = await createMission(b, "派生使命六");
      const before = b.app.store.listAgents().length;

      const tooManyIds = Array.from({ length: 101 }, (_, i) => `entry-${i}`);
      const badBodies: Record<string, unknown>[] = [
        { mission_id: missionId }, // 缺 name
        { mission_id: missionId, name: "" },
        { mission_id: "", name: "缺使命" },
        { mission_id: missionId, name: "a".repeat(81) },
        { mission_id: missionId, name: "未知字段", extra: true },
        { mission_id: missionId, name: "非法范围", memory_scope: "all" },
        { mission_id: missionId, name: "非法倾向", behavior_tendency: "wild" },
        { mission_id: missionId, name: "错误类型", inherit_entry_ids: "entry-1" },
        { mission_id: missionId, name: "超限", inherit_entry_ids: tooManyIds },
        { mission_id: missionId, name: "备注过长", note: "n".repeat(501) },
      ];
      for (const body of badBodies) {
        const res = await api(b, "POST", `/api/v1/agents/${leadId}/derive`, { body });
        assert.equal(res.status, 400, JSON.stringify(body));
        assert.equal(errorCode(res.json), ERROR_CODES.VALIDATION_INVALID_REQUEST);
      }
      assert.equal(b.app.store.listAgents().length, before);

      // 无 token → 401。
      const noTokenDerive = await api(b, "POST", `/api/v1/agents/${leadId}/derive`, {
        token: null,
        body: { mission_id: missionId, name: "无令牌", inherit_entry_ids: [] },
      });
      assert.equal(noTokenDerive.status, 401);
      assert.equal(errorCode(noTokenDerive.json), ERROR_CODES.AUTH_UNAUTHORIZED);

      const noTokenActivate = await api(b, "POST", `/api/v1/agents/${leadId}/activate`, {
        token: null,
      });
      assert.equal(noTokenActivate.status, 401);
      assert.equal(errorCode(noTokenActivate.json), ERROR_CODES.AUTH_UNAUTHORIZED);

      const noTokenGet = await api(b, "GET", `/api/v1/agents/${leadId}`, { token: null });
      assert.equal(noTokenGet.status, 401);
      assert.equal(errorCode(noTokenGet.json), ERROR_CODES.AUTH_UNAUTHORIZED);
    } finally {
      await b.app.close();
    }
  });
});
