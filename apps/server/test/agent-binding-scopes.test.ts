// CT4-BE-03：Agent 身份/绑定服务 + NM4 角色记忆作用域供给 + 路由 + app 接线集成测试。
// 真实 HTTP + 临时 dataDir + mock 适配器；team worker / mission worker 关闭。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  ERROR_CODES,
  agentBindingChangeResponseSchema,
  agentDetailResponseSchema,
} from "@nexuscore/contracts";
import { createApp, type AppHandle } from "../src/app.js";

const TOKEN = "test-token";
const roots: string[] = [];
const booted: AppHandle[] = [];

after(async () => {
  // 兜底：任何断言失败都不能遗留 HTTP 监听句柄，否则 node --test 不退出。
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
  const dir = mkdtempSync(join(tmpdir(), "nexuscore-ct4-agents-"));
  roots.push(dir);
  const now = (): string => "2026-01-08T12:00:00.000Z";
  const app = await createApp(
    { ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: TOKEN },
    undefined,
    {
      teams: { startWorker: false },
      missions: { startWorker: false },
      nxm: { memory: { now } },
      ct4: { lead: { harness: "mock", model: "mock-fast", effort: "low", permission_mode: "plan" } },
    },
  );
  const address = app.server.app.server.address();
  if (address === null || typeof address === "string") throw new Error("没绑上端口");

  // 幂等关闭保护 + 登记，保证断言失败时也不会遗留监听句柄。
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

function contract(title: string): Record<string, unknown> {
  return {
    title,
    purpose: "验证 CT4 Agent 身份/绑定与作用域供给",
    objective: "ensureLeadBinding → 换绑 → 作用域授权 → 团队",
    deadline: null,
    review_interval: null,
    completion_policy: { on_target: "maintain", on_behind: "replan", on_deadline: "report" },
    decision_authority: "strict_supervision",
    behavior_tendency: "faithful_executor",
    resource_strategy: "lean",
  };
}

async function createMission(b: Booted, title: string): Promise<{ missionId: string; leadId: string }> {
  const res = await api(b, "POST", "/api/v1/missions", { body: contract(title) });
  assert.equal(res.status, 201);
  return {
    missionId: res.json.mission.id as string,
    leadId: res.json.mission.lead_agent_id as string,
  };
}

describe("CT4-BE-03 Agent 身份/绑定 + NM4 记忆作用域供给", () => {
  it("1. 鉴权与 404：无 token 401；不存在 agent 404 NXC-AGENT-NOT-FOUND", async () => {
    const b = await boot();
    try {
      const noToken = await api(b, "GET", "/api/v1/agents/x", { token: null });
      assert.equal(noToken.status, 401);
      assert.equal(noToken.json.error.code, ERROR_CODES.AUTH_UNAUTHORIZED);

      const missing = await api(b, "GET", "/api/v1/agents/no-such-agent");
      assert.equal(missing.status, 404);
      assert.equal(missing.json.error.code, ERROR_CODES.AGENT_NOT_FOUND);
      assert.equal(ERROR_CODES.AGENT_NOT_FOUND, "NXC-AGENT-NOT-FOUND");

      const missingPatch = await api(b, "PATCH", "/api/v1/agents/no-such-agent/binding", {
        body: { harness_id: "mock" },
      });
      assert.equal(missingPatch.status, 404);
      assert.equal(missingPatch.json.error.code, ERROR_CODES.AGENT_NOT_FOUND);
    } finally {
      await b.app.close();
    }
  });

  it("2. ensureLeadBinding 首次调用：建使命内部会话 + active binding + current_binding_id + GET agent", async () => {
    const b = await boot();
    try {
      const { missionId, leadId } = await createMission(b, "使命 A");
      const mission = b.app.store.getMission(missionId);
      assert.ok(mission !== undefined);
      const lead = await b.app.agents.ensureLeadBinding(mission);

      assert.equal(lead.agent.id, leadId);
      assert.equal(lead.binding.agent_id, leadId);
      assert.equal(lead.binding.mission_id, missionId);
      assert.equal(lead.binding.status, "active");
      assert.equal(lead.binding.harness_id, "mock");
      assert.equal(lead.binding.model, "mock-fast");
      assert.equal(lead.binding.effort, "low");
      assert.equal(lead.binding.permission_mode, "plan");
      assert.equal(lead.binding.session_id, lead.session.id);
      assert.equal(lead.agent.current_binding_id, lead.binding.id);
      assert.equal(lead.session.mission_id, missionId);
      assert.equal(lead.session.harness_session_id, null);
      assert.ok(lead.session.title.includes("使命主控"));

      const missionSessions = b.app.store.listMissionSessions(missionId);
      assert.equal(missionSessions.length, 1);
      assert.equal(missionSessions[0]?.id, lead.session.id);

      // 默认会话列表不含使命内部会话；include_mission=1 才包含。
      const defaultList = await api(b, "GET", "/api/v1/sessions");
      assert.equal(defaultList.status, 200);
      assert.ok((defaultList.json.sessions as Json[]).every((s) => s.id !== lead.session.id));
      const includeMission = await api(b, "GET", "/api/v1/sessions?include_mission=1");
      assert.equal(includeMission.status, 200);
      assert.ok((includeMission.json.sessions as Json[]).some((s) => s.id === lead.session.id));

      const detailRes = await api(b, "GET", `/api/v1/agents/${leadId}`);
      assert.equal(detailRes.status, 200);
      const detail = agentDetailResponseSchema.parse(detailRes.json);
      assert.equal(detail.agent.id, leadId);
      assert.equal(detail.agent.current_binding_id, lead.binding.id);
      assert.equal(detail.binding?.id, lead.binding.id);
      assert.equal(detail.binding?.model, "mock-fast");
    } finally {
      await b.app.close();
    }
  });

  it("3. 复用：再次 ensureLeadBinding 返回同一 binding/session，会话数与绑定数不增", async () => {
    const b = await boot();
    try {
      const { missionId, leadId } = await createMission(b, "使命复用");
      const mission = b.app.store.getMission(missionId);
      assert.ok(mission !== undefined);
      const first = await b.app.agents.ensureLeadBinding(mission);
      const second = await b.app.agents.ensureLeadBinding(
        b.app.store.getMission(missionId) as NonNullable<typeof mission>,
      );

      assert.equal(second.binding.id, first.binding.id);
      assert.equal(second.session.id, first.session.id);
      assert.equal(second.agent.current_binding_id, first.binding.id);
      assert.equal(b.app.store.listMissionSessions(missionId).length, 1);
      assert.equal(b.app.store.listAgentBindings(leadId).length, 1);
    } finally {
      await b.app.close();
    }
  });

  it("4. 作用域与授权：mission/agent scope 自动供给，session 可索引、lead agent 可写、重复幂等", async () => {
    const b = await boot();
    try {
      const { missionId, leadId } = await createMission(b, "使命甲");
      const mission = b.app.store.getMission(missionId);
      assert.ok(mission !== undefined);
      const lead = await b.app.agents.ensureLeadBinding(mission);
      const missionScopeId = `scope_mission_${missionId}`;
      const agentScopeId = `scope_agent_${leadId}`;

      const scopes = b.app.memory.listScopes({ kind: "owner" });
      const missionScope = scopes.find((s) => s.id === missionScopeId);
      assert.ok(missionScope !== undefined);
      assert.equal(missionScope.kind, "mission");
      assert.ok(missionScope.name.includes("使命甲"));
      assert.equal(missionScope.access_policy, "granted");
      const agentScope = scopes.find((s) => s.id === agentScopeId);
      assert.ok(agentScope !== undefined);
      assert.equal(agentScope.kind, "agent");
      assert.ok(agentScope.name.includes("主 Agent"));

      // lead session 可读 mission scope（index 触发授权检查）。
      const idx = b.app.memory.index({ kind: "session", id: lead.session.id }, missionScopeId);
      assert.equal(idx.scope_id, missionScopeId);
      // lead session 也被授予 lead agent scope 读权限。
      const agentIdx = b.app.memory.index({ kind: "session", id: lead.session.id }, agentScopeId);
      assert.equal(agentIdx.scope_id, agentScopeId);

      // lead agent 对 mission scope 有写权限。
      const written = b.app.memory.upsertEntry(
        { kind: "agent", id: leadId },
        {
          scope_id: missionScopeId,
          type: "project",
          title: "使命约定",
          summary: "",
          body_md: "测试正文",
          tags: [],
          source_refs: [],
        },
      );
      assert.equal(written.entry.scope_id, missionScopeId);
      assert.equal(written.entry.title, "使命约定");

      const before = b.app.memory.listScopes({ kind: "owner" }).length;
      const result = b.app.memoryProvisioner.ensureMissionScopes(mission, {
        leadAgentId: leadId,
        leadAgentName: lead.agent.name,
        leadSessionId: lead.session.id,
      });
      assert.equal(result.missionScopeId, missionScopeId);
      assert.equal(result.leadAgentScopeId, agentScopeId);
      assert.equal(result.teamScopeId, null);
      const after = b.app.memory.listScopes({ kind: "owner" });
      assert.equal(after.length, before);
      assert.equal(after.filter((s) => s.id === missionScopeId).length, 1);
      assert.equal(after.filter((s) => s.id === agentScopeId).length, 1);
    } finally {
      await b.app.close();
    }
  });

  it("5. PATCH /agents/:leadId/binding：换模型/effort 新建会话、旧 binding retired、agent 身份不变", async () => {
    const b = await boot();
    try {
      const { missionId, leadId } = await createMission(b, "使命乙");
      const mission = b.app.store.getMission(missionId);
      assert.ok(mission !== undefined);
      const first = await b.app.agents.ensureLeadBinding(mission);
      const oldSessionId = first.session.id;
      const oldBindingId = first.binding.id;

      const res = await api(b, "PATCH", `/api/v1/agents/${leadId}/binding`, {
        body: {
          harness_id: "mock",
          model: "mock-think",
          effort: "high",
          permission_mode: "plan",
          reason: "换模型",
        },
      });
      assert.equal(res.status, 200);
      const parsed = agentBindingChangeResponseSchema.parse(res.json);

      assert.equal(parsed.agent.id, leadId);
      assert.equal(parsed.agent.current_binding_id, parsed.binding.id);
      assert.equal(parsed.binding.agent_id, leadId);
      assert.equal(parsed.binding.mission_id, missionId);
      assert.equal(parsed.binding.status, "active");
      assert.equal(parsed.binding.harness_id, "mock");
      assert.equal(parsed.binding.model, "mock-think");
      assert.equal(parsed.binding.effort, "high");
      assert.equal(parsed.binding.permission_mode, "plan");
      assert.equal(parsed.binding.session_id, parsed.session.id);
      assert.notEqual(parsed.binding.id, oldBindingId);

      assert.notEqual(parsed.session.id, oldSessionId);
      assert.equal(parsed.session.harness_session_id, null);
      assert.equal(parsed.session.mission_id, missionId);
      assert.ok(parsed.session.title.includes("使命主控"));
      assert.equal(parsed.session.model, "mock-think");
      assert.equal(parsed.session.effort, "high");

      const oldBinding = b.app.store.getAgentBinding(oldBindingId);
      assert.equal(oldBinding?.status, "retired");
      assert.ok(oldBinding?.retired_at !== null && oldBinding?.retired_at !== undefined);
      const bindings = b.app.store.listAgentBindings(leadId);
      assert.equal(bindings.length, 2);
      assert.equal(bindings.filter((row) => row.status === "active").length, 1);
      assert.equal(bindings.find((row) => row.status === "active")?.id, parsed.binding.id);
      // 旧会话仍存在（不删不改）。
      assert.ok(b.app.store.getSession(oldSessionId) !== undefined);
      assert.equal(b.app.store.listMissionSessions(missionId).length, 2);
    } finally {
      await b.app.close();
    }
  });

  it("6. 新会话授权：换绑后新会话可访问 mission scope，旧记忆仍在，GET agent 返回新 binding", async () => {
    const b = await boot();
    try {
      const { missionId, leadId } = await createMission(b, "使命丙");
      const mission = b.app.store.getMission(missionId);
      assert.ok(mission !== undefined);
      const first = await b.app.agents.ensureLeadBinding(mission);
      const missionScopeId = `scope_mission_${missionId}`;

      const written = b.app.memory.upsertEntry(
        { kind: "agent", id: leadId },
        {
          scope_id: missionScopeId,
          type: "project",
          title: "使命约定",
          summary: "换绑前写入",
          body_md: "测试正文",
          tags: [],
          source_refs: [],
        },
      );

      const changed = await b.app.agents.changeBinding(leadId, {
        harness_id: "mock",
        model: "mock-think",
        effort: "high",
        permission_mode: null,
      });
      const changedView = agentBindingChangeResponseSchema.parse(changed);
      assert.equal(changedView.binding.model, "mock-think");
      assert.notEqual(changed.session.id, first.session.id);

      // 新会话被授予 mission scope 读/写权限（index 需读授权）。
      const idx = b.app.memory.index({ kind: "session", id: changed.session.id }, missionScopeId);
      assert.equal(idx.scope_id, missionScopeId);
      // 旧会话授权保留（不 revoke）。
      assert.equal(
        b.app.memory.index({ kind: "session", id: first.session.id }, missionScopeId).scope_id,
        missionScopeId,
      );

      // 换绑前写入的 mission scope 记忆仍在。
      const found = b.app.memory.search({ kind: "owner" }, missionScopeId, {
        query: "使命约定",
        limit: 10,
      });
      assert.ok(found.items.some((entry) => entry.id === written.entry.id));
      const rawEntry = b.app.memory.store.getMemoryEntry(written.entry.id);
      assert.equal(rawEntry?.status, "active");
      assert.equal(rawEntry?.title, "使命约定");

      const detailRes = await api(b, "GET", `/api/v1/agents/${leadId}`);
      assert.equal(detailRes.status, 200);
      const detail = agentDetailResponseSchema.parse(detailRes.json);
      assert.equal(detail.binding?.id, changedView.binding.id);
      assert.equal(detail.binding?.model, "mock-think");
      assert.equal(detail.agent.current_binding_id, changedView.binding.id);
    } finally {
      await b.app.close();
    }
  });

  it("7. 换绑失败不改状态：未知 harness 4xx；current_binding_id/bindings/会话数不变，agent 仍可用", async () => {
    const b = await boot();
    try {
      const { missionId, leadId } = await createMission(b, "使命丁");
      const mission = b.app.store.getMission(missionId);
      assert.ok(mission !== undefined);
      await b.app.agents.ensureLeadBinding(mission);
      const changed = await b.app.agents.changeBinding(leadId, {
        harness_id: "mock",
        model: "mock-think",
        effort: "high",
      });
      const bindingsBefore = b.app.store
        .listAgentBindings(leadId)
        .map((row) => ({ id: row.id, status: row.status, retired_at: row.retired_at }));
      const sessionsBefore = b.app.store.listMissionSessions(missionId).length;

      const res = await api(b, "PATCH", `/api/v1/agents/${leadId}/binding`, {
        body: { harness_id: "does-not-exist" },
      });
      assert.ok(res.status >= 400 && res.status < 500);
      assert.equal(res.json.error.code, ERROR_CODES.HARNESS_NOT_FOUND);

      const agentAfter = b.app.store.getAgent(leadId);
      assert.equal(agentAfter?.current_binding_id, changed.binding.id);
      assert.deepEqual(
        b.app.store
          .listAgentBindings(leadId)
          .map((row) => ({ id: row.id, status: row.status, retired_at: row.retired_at })),
        bindingsBefore,
      );
      assert.equal(b.app.store.listMissionSessions(missionId).length, sessionsBefore);

      // agent 仍可用：GET 返回 active 的新绑定。
      const detailRes = await api(b, "GET", `/api/v1/agents/${leadId}`);
      assert.equal(detailRes.status, 200);
      const detail = agentDetailResponseSchema.parse(detailRes.json);
      assert.equal(detail.binding?.id, changed.binding.id);
      assert.equal(detail.binding?.status, "active");
    } finally {
      await b.app.close();
    }
  });

  it("8. 归档/完成使命拒绝换绑：archived 409 NXC-MISSION-INVALID_STATE；不存在 agent 404", async () => {
    const b = await boot();
    try {
      const { missionId, leadId } = await createMission(b, "使命戊");
      const mission = b.app.store.getMission(missionId);
      assert.ok(mission !== undefined);
      await b.app.agents.ensureLeadBinding(mission);
      await b.app.missions.stop(missionId);
      assert.equal(b.app.store.getMission(missionId)?.status, "archived");

      const archived = await api(b, "PATCH", `/api/v1/agents/${leadId}/binding`, {
        body: { harness_id: "mock" },
      });
      assert.equal(archived.status, 409);
      assert.equal(archived.json.error.code, ERROR_CODES.MISSION_INVALID_STATE);
      assert.equal(ERROR_CODES.MISSION_INVALID_STATE, "NXC-MISSION-INVALID_STATE");

      // completed 同样拒绝（直接置完成态验证）。
      const other = await createMission(b, "使命完成态");
      b.app.store.updateMission(other.missionId, { status: "completed" });
      const completed = await api(b, "PATCH", `/api/v1/agents/${other.leadId}/binding`, {
        body: { harness_id: "mock" },
      });
      assert.equal(completed.status, 409);
      assert.equal(completed.json.error.code, ERROR_CODES.MISSION_INVALID_STATE);

      const notFound = await api(b, "PATCH", "/api/v1/agents/no-such-agent/binding", {
        body: { harness_id: "mock" },
      });
      assert.equal(notFound.status, 404);
      assert.equal(notFound.json.error.code, ERROR_CODES.AGENT_NOT_FOUND);
    } finally {
      await b.app.close();
    }
  });

  it("9. ensureMissionTeam：首次创建使命团队并回写 team_id，再次调用复用不增团队（含 TEAM_ALREADY_ACTIVE 兜底）", async () => {
    const b = await boot();
    try {
      const { missionId } = await createMission(b, "使命己");
      const mission = b.app.store.getMission(missionId);
      assert.ok(mission !== undefined);
      const lead = await b.app.agents.ensureLeadBinding(mission);
      const first = await b.app.agents.ensureMissionTeam(mission, lead);

      assert.ok(first.team.name.includes("使命团队"));
      assert.equal(first.team.parent_session_id, lead.session.id);
      assert.ok(first.leadMemberId.length > 0);
      const detail = b.app.teams.getTeamDetail(first.team.id);
      const leadMember = detail.members.find((m) => m.id === first.leadMemberId);
      assert.ok(leadMember !== undefined);
      assert.equal(leadMember.role, "lead");
      assert.equal(leadMember.harness_id, "mock");
      assert.equal(leadMember.model, "mock-fast");
      assert.equal(leadMember.effort, "low");
      assert.equal(leadMember.permission_mode, "plan");
      assert.equal(detail.team.lead_member_id, first.leadMemberId);
      assert.equal(b.app.store.getMission(missionId)?.team_id, first.team.id);
      const teamCount = b.app.store.listTeams().length;
      assert.equal(teamCount, 1);

      // 再次调用：复用同一团队，不新建。
      const second = await b.app.agents.ensureMissionTeam(
        b.app.store.getMission(missionId) as NonNullable<typeof mission>,
        lead,
      );
      assert.equal(second.team.id, first.team.id);
      assert.equal(second.leadMemberId, first.leadMemberId);
      assert.equal(b.app.store.listTeams().length, teamCount);

      // 兜底：mission.team_id 丢失时 createTeam 撞 TEAM_ALREADY_ACTIVE → 采用同父会话活动团队。
      b.app.store.updateMission(missionId, { team_id: null });
      const reset = b.app.store.getMission(missionId);
      assert.ok(reset !== undefined);
      assert.equal(reset.team_id, null);
      const fallback = await b.app.agents.ensureMissionTeam(reset, lead);
      assert.equal(fallback.team.id, first.team.id);
      assert.equal(fallback.leadMemberId, first.leadMemberId);
      assert.equal(b.app.store.getMission(missionId)?.team_id, first.team.id);
      assert.equal(b.app.store.listTeams().length, teamCount);
    } finally {
      await b.app.close();
    }
  });

  it("10. 团队作用域：ensureTeamScope 建 scope_team_<id> 并授权成员 session，重复幂等", async () => {
    const b = await boot();
    try {
      const { missionId } = await createMission(b, "使命庚");
      const mission = b.app.store.getMission(missionId);
      assert.ok(mission !== undefined);
      const lead = await b.app.agents.ensureLeadBinding(mission);
      const { team, leadMemberId } = await b.app.agents.ensureMissionTeam(mission, lead);
      const teamDetail = b.app.teams.getTeamDetail(team.id);
      const leadMember = teamDetail.members.find((m) => m.id === leadMemberId);
      assert.ok(leadMember !== undefined);
      const teamScopeId = `scope_team_${team.id}`;

      const id = b.app.memoryProvisioner.ensureTeamScope(team.id, {
        name: team.name,
        memberSessionIds: [leadMember.session_id],
      });
      assert.equal(id, teamScopeId);

      const scope = b.app.memory.listScopes({ kind: "owner" }).find((s) => s.id === teamScopeId);
      assert.ok(scope !== undefined);
      assert.equal(scope.kind, "team");
      assert.ok(scope.name.includes(team.name));
      assert.equal(scope.access_policy, "granted");

      // 被授权成员 session 可 index 团队 scope。
      const idx = b.app.memory.index({ kind: "session", id: leadMember.session_id }, teamScopeId);
      assert.equal(idx.scope_id, teamScopeId);

      // 重复调用幂等：scope 数量不增。
      const scopeCount = b.app.memory.listScopes({ kind: "owner" }).length;
      const again = b.app.memoryProvisioner.ensureTeamScope(team.id, {
        name: team.name,
        memberSessionIds: [leadMember.session_id],
      });
      assert.equal(again, teamScopeId);
      assert.equal(b.app.memory.listScopes({ kind: "owner" }).length, scopeCount);

      // 未被授权的 session 不可读。
      assert.throws(
        () => b.app.memory.index({ kind: "session", id: "unknown-session" }, teamScopeId),
        (error: unknown) =>
          error instanceof Error &&
          (error as { code?: string }).code === ERROR_CODES.MEMORY_ACCESS_DENIED,
      );
    } finally {
      await b.app.close();
    }
  });

  it("11. 非 lead 成员换绑：标题为使命成员、授予 mission/agent scope 读写；temp_reviewer 拒绝", async () => {
    const b = await boot();
    try {
      const { missionId, leadId } = await createMission(b, "使命辛");
      const mission = b.app.store.getMission(missionId);
      assert.ok(mission !== undefined);
      await b.app.agents.ensureLeadBinding(mission);

      const ts = "2026-01-08T00:00:00.000Z";
      const memberId = "agent-member-1";
      b.app.store.insertAgent({
        id: memberId,
        mission_id: missionId,
        role: "member",
        name: "成员甲",
        status: "active",
        behavior_tendency: null,
        memory_scope: "agent",
        current_binding_id: null,
        created_at: ts,
        updated_at: ts,
      });
      const changed = await b.app.agents.changeBinding(memberId, {
        harness_id: "mock",
        model: "mock-think",
        effort: "medium",
        permission_mode: "default",
      });
      const changedView = agentBindingChangeResponseSchema.parse(changed);

      assert.equal(changedView.session.title, "使命成员 · 成员甲");
      assert.equal(changedView.session.mission_id, missionId);
      assert.equal(changedView.session.harness_session_id, null);
      assert.equal(changedView.binding.agent_id, memberId);
      assert.equal(changedView.binding.mission_id, missionId);
      assert.equal(changedView.binding.model, "mock-think");
      assert.equal(changedView.binding.effort, "medium");
      assert.equal(changedView.agent.current_binding_id, changedView.binding.id);

      const missionScopeId = `scope_mission_${missionId}`;
      const agentScopeId = `scope_agent_${memberId}`;
      // 新 session 被授予 mission scope 与自身 agent scope 读写权限。
      assert.equal(
        b.app.memory.index({ kind: "session", id: changedView.session.id }, missionScopeId).scope_id,
        missionScopeId,
      );
      assert.equal(
        b.app.memory.index({ kind: "session", id: changedView.session.id }, agentScopeId).scope_id,
        agentScopeId,
      );
      const bySession = b.app.memory.upsertEntry(
        { kind: "session", id: changedView.session.id },
        {
          scope_id: missionScopeId,
          type: "project",
          title: "成员记录",
          summary: "",
          body_md: "成员通过 session 写入",
          tags: [],
          source_refs: [],
        },
      );
      assert.equal(bySession.entry.scope_id, missionScopeId);
      // lead agent 授权不受影响。
      const byLead = b.app.memory.upsertEntry(
        { kind: "agent", id: leadId },
        {
          scope_id: missionScopeId,
          type: "project",
          title: "主控记录",
          summary: "",
          body_md: "lead 仍可写",
          tags: [],
          source_refs: [],
        },
      );
      assert.equal(byLead.entry.scope_id, missionScopeId);

      // temp_reviewer 不允许换绑。
      const reviewerId = "agent-reviewer-1";
      b.app.store.insertAgent({
        id: reviewerId,
        mission_id: missionId,
        role: "temp_reviewer",
        name: "临时审查员",
        status: "active",
        behavior_tendency: null,
        memory_scope: "none",
        current_binding_id: null,
        created_at: ts,
        updated_at: ts,
      });
      const rejected = await api(b, "PATCH", `/api/v1/agents/${reviewerId}/binding`, {
        body: { harness_id: "mock" },
      });
      assert.equal(rejected.status, 409);
      assert.equal(rejected.json.error.code, ERROR_CODES.MISSION_INVALID_STATE);
    } finally {
      await b.app.close();
    }
  });
});
