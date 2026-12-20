// CT6-BE-03：自我改进提案（D-035 四层，仅提案与人工审批，不自动应用）集成测试。
// 真实 HTTP + 临时 dataDir；后台 worker 关闭；提案服务时钟可控以验证倒序与过滤。
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  ERROR_CODES,
  improvementProposalListResponseSchema,
  improvementProposalResponseSchema,
  type ImprovementProposal,
} from "@nexuscore/contracts";
import { createApp, type AppHandle } from "../src/app.js";

const TOKEN = "test-token";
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
  advance: (ms: number) => void;
}

async function boot(): Promise<Booted> {
  const dir = mkdtempSync(join(tmpdir(), "nexuscore-ct6-improvements-"));
  roots.push(dir);
  let clockMs = Date.parse("2026-03-04T00:00:00.000Z");
  const now = (): string => new Date(clockMs).toISOString();
  const advance = (ms: number): void => {
    clockMs += ms;
  };
  const app = await createApp(
    { ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: TOKEN },
    undefined,
    {
      teams: { startWorker: false },
      missions: { startWorker: false },
      nxm: { memory: { now } },
      nxmAutomation: { startWorker: false },
      ct6: { improvements: { now } },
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
  return { app, base: `http://127.0.0.1:${address.port}`, dir, advance };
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
    purpose: "验证 CT6 自我改进提案",
    objective: "四层提案与人工审批，不自动应用",
    deadline: null,
    review_interval: null,
    completion_policy: { on_target: "maintain", on_behind: "replan", on_deadline: "report" },
    decision_authority: "strict_supervision",
    behavior_tendency: "faithful_executor",
    resource_strategy: "lean",
  };
}

async function createMission(b: Booted): Promise<{ missionId: string; leadId: string }> {
  const res = await api(b, "POST", "/api/v1/missions", { body: missionBody("提案测试使命") });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return {
    missionId: res.json.mission.id as string,
    leadId: res.json.mission.lead_agent_id as string,
  };
}

function proposalBody(
  layer: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    layer,
    title: `提案-${layer}`,
    rationale: `${layer} 层改进理由`,
    proposal: { layer, steps: ["a", "b"], nested: { enabled: true } },
    ...overrides,
  };
}

async function createProposal(b: Booted, body: Record<string, unknown>): Promise<ImprovementProposal> {
  b.advance(1000);
  const res = await api(b, "POST", "/api/v1/improvement-proposals", { body });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return improvementProposalResponseSchema.parse(res.json).proposal;
}

async function listProposals(b: Booted, query = ""): Promise<ImprovementProposal[]> {
  const res = await api(b, "GET", `/api/v1/improvement-proposals${query}`);
  assert.equal(res.status, 200, JSON.stringify(res.json));
  return improvementProposalListResponseSchema.parse(res.json).proposals;
}

function listFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) walk(join(dir, entry.name), rel);
      else out.push(rel);
    }
  };
  walk(root, "");
  return out.sort();
}

describe("CT6-BE-03 自我改进提案", () => {
  it("1. 四层各创建 1 条 → 201 pending_approval，proposal 保留；列表 4 条按创建时间倒序", async () => {
    const b = await boot();
    try {
      const layers = ["skill", "workflow", "plugin", "system"] as const;
      const created: ImprovementProposal[] = [];
      for (const layer of layers) {
        const proposal = await createProposal(b, proposalBody(layer));
        assert.equal(proposal.status, "pending_approval");
        assert.equal(proposal.layer, layer);
        assert.equal(proposal.title, `提案-${layer}`);
        assert.equal(proposal.rationale, `${layer} 层改进理由`);
        assert.deepEqual(proposal.proposal, {
          layer,
          steps: ["a", "b"],
          nested: { enabled: true },
        });
        assert.equal(proposal.mission_id, null);
        assert.equal(proposal.agent_id, null);
        assert.equal(proposal.reviewed_by, null);
        assert.equal(proposal.reviewed_at, null);
        assert.equal(proposal.review_note, null);
        assert.ok(proposal.created_at.length > 0);
        assert.equal(proposal.created_at, proposal.updated_at);
        created.push(proposal);
      }

      const listed = await listProposals(b);
      assert.equal(listed.length, 4);
      // 创建时间倒序：system → plugin → workflow → skill。
      assert.deepEqual(
        listed.map((proposal) => proposal.id),
        [...created].reverse().map((proposal) => proposal.id),
      );
      assert.deepEqual(
        listed.map((proposal) => proposal.layer),
        ["system", "plugin", "workflow", "skill"],
      );
    } finally {
      await b.app.close();
    }
  });

  it("2. 过滤 layer/status/mission_id/limit 生效；非法查询 400；无 token 401", async () => {
    const b = await boot();
    try {
      const { missionId, leadId } = await createMission(b);
      const pSkill = await createProposal(b, proposalBody("skill"));
      const pWorkflow = await createProposal(
        b,
        proposalBody("workflow", { mission_id: missionId }),
      );
      const pPlugin = await createProposal(b, proposalBody("plugin", { agent_id: leadId }));
      const pSystem = await createProposal(
        b,
        proposalBody("system", { mission_id: missionId, agent_id: leadId }),
      );

      assert.deepEqual(
        (await listProposals(b, "?layer=system")).map((p) => p.id),
        [pSystem.id],
      );
      assert.equal((await listProposals(b, "?status=pending_approval")).length, 4);
      assert.deepEqual(
        (await listProposals(b, `?mission_id=${missionId}`)).map((p) => p.id),
        [pSystem.id, pWorkflow.id],
      );
      assert.deepEqual(
        (await listProposals(b, "?layer=skill&status=pending_approval")).map((p) => p.id),
        [pSkill.id],
      );
      assert.deepEqual(
        (await listProposals(b, "?limit=2")).map((p) => p.id),
        [pSystem.id, pPlugin.id],
      );
      assert.deepEqual(
        (await listProposals(b, `?layer=system&mission_id=${missionId}&limit=1`)).map(
          (p) => p.id,
        ),
        [pSystem.id],
      );

      const badQueries = [
        "?layer=bogus",
        "?status=bogus",
        "?limit=0",
        "?limit=201",
        "?limit=abc",
        "?limit=1.5",
        "?mission_id=",
        "?unknown=1",
      ];
      for (const query of badQueries) {
        const res = await api(b, "GET", `/api/v1/improvement-proposals${query}`);
        assert.equal(res.status, 400, query);
        assert.equal(errorCode(res.json), ERROR_CODES.VALIDATION_INVALID_REQUEST, query);
      }

      // 无 token → 401。
      const noTokenCreate = await api(b, "POST", "/api/v1/improvement-proposals", {
        token: null,
        body: proposalBody("skill"),
      });
      assert.equal(noTokenCreate.status, 401);
      assert.equal(errorCode(noTokenCreate.json), ERROR_CODES.AUTH_UNAUTHORIZED);
      const noTokenList = await api(b, "GET", "/api/v1/improvement-proposals", { token: null });
      assert.equal(noTokenList.status, 401);
      assert.equal(errorCode(noTokenList.json), ERROR_CODES.AUTH_UNAUTHORIZED);
      const noTokenRespond = await api(
        b,
        "POST",
        `/api/v1/improvement-proposals/${pSkill.id}/respond`,
        { token: null, body: { decision: "approve" } },
      );
      assert.equal(noTokenRespond.status, 401);
      assert.equal(errorCode(noTokenRespond.json), ERROR_CODES.AUTH_UNAUTHORIZED);
    } finally {
      await b.app.close();
    }
  });

  it("3. 人工审批：approve → approved（owner/时间/备注）；重复审批 409 且状态不变；另一条 reject → rejected", async () => {
    const b = await boot();
    try {
      const pApprove = await createProposal(b, proposalBody("system"));
      const pReject = await createProposal(b, proposalBody("workflow"));

      b.advance(5000);
      const approvedRes = await api(
        b,
        "POST",
        `/api/v1/improvement-proposals/${pApprove.id}/respond`,
        { body: { decision: "approve", note: "同意，仅记录，不自动启用" } },
      );
      assert.equal(approvedRes.status, 200, JSON.stringify(approvedRes.json));
      const approved = improvementProposalResponseSchema.parse(approvedRes.json).proposal;
      assert.equal(approved.id, pApprove.id);
      assert.equal(approved.status, "approved");
      assert.equal(approved.reviewed_by, "owner");
      assert.ok(approved.reviewed_at !== null && approved.reviewed_at.length > 0);
      assert.equal(approved.reviewed_at, approved.updated_at);
      assert.equal(approved.review_note, "同意，仅记录，不自动启用");
      assert.equal(approved.created_at, pApprove.created_at);
      assert.equal(approved.layer, "system");
      assert.deepEqual(approved.proposal, pApprove.proposal);

      // 重复审批 → 409 且状态与审批信息不变。
      const again = await api(
        b,
        "POST",
        `/api/v1/improvement-proposals/${pApprove.id}/respond`,
        { body: { decision: "reject", note: "重复审批" } },
      );
      assert.equal(again.status, 409, JSON.stringify(again.json));
      assert.equal(errorCode(again.json), ERROR_CODES.MISSION_INVALID_STATE);
      assert.equal(errorCode(again.json), "NXC-MISSION-INVALID_STATE");
      const afterAgain = (await listProposals(b)).find((p) => p.id === pApprove.id);
      assert.ok(afterAgain !== undefined);
      assert.equal(afterAgain.status, "approved");
      assert.equal(afterAgain.review_note, "同意，仅记录，不自动启用");
      assert.equal(afterAgain.reviewed_at, approved.reviewed_at);

      // 另一条 reject：review_note 为 null。
      const rejectedRes = await api(
        b,
        "POST",
        `/api/v1/improvement-proposals/${pReject.id}/respond`,
        { body: { decision: "reject" } },
      );
      assert.equal(rejectedRes.status, 200, JSON.stringify(rejectedRes.json));
      const rejected = improvementProposalResponseSchema.parse(rejectedRes.json).proposal;
      assert.equal(rejected.status, "rejected");
      assert.equal(rejected.reviewed_by, "owner");
      assert.ok(rejected.reviewed_at !== null && rejected.reviewed_at.length > 0);
      assert.equal(rejected.review_note, null);

      // 状态过滤与剩余待审批。
      assert.deepEqual(
        (await listProposals(b, "?status=approved")).map((p) => p.id),
        [pApprove.id],
      );
      assert.deepEqual(
        (await listProposals(b, "?status=rejected")).map((p) => p.id),
        [pReject.id],
      );
      assert.equal((await listProposals(b, "?status=pending_approval")).length, 0);
    } finally {
      await b.app.close();
    }
  });

  it("4. 404/400：不存在 id 404；create 不存在 mission/agent 404；缺字段/未知字段/超大 proposal 400", async () => {
    const b = await boot();
    try {
      const { missionId, leadId } = await createMission(b);

      const missingRespond = await api(
        b,
        "POST",
        "/api/v1/improvement-proposals/proposal-nope/respond",
        { body: { decision: "approve" } },
      );
      assert.equal(missingRespond.status, 404, JSON.stringify(missingRespond.json));
      assert.equal(errorCode(missingRespond.json), ERROR_CODES.IMPROVEMENT_PROPOSAL_NOT_FOUND);
      assert.equal(errorCode(missingRespond.json), "NXC-IMPROVEMENT-NOT_FOUND");

      const missingMission = await api(b, "POST", "/api/v1/improvement-proposals", {
        body: proposalBody("skill", { mission_id: "mission-nope" }),
      });
      assert.equal(missingMission.status, 404, JSON.stringify(missingMission.json));
      assert.equal(errorCode(missingMission.json), ERROR_CODES.MISSION_NOT_FOUND);

      const missingAgent = await api(b, "POST", "/api/v1/improvement-proposals", {
        body: proposalBody("skill", { agent_id: "agent-nope" }),
      });
      assert.equal(missingAgent.status, 404, JSON.stringify(missingAgent.json));
      assert.equal(errorCode(missingAgent.json), ERROR_CODES.AGENT_NOT_FOUND);

      const invalidCreates: Record<string, unknown>[] = [
        {},
        { layer: "skill", title: "缺理由", proposal: {} },
        { layer: "skill", title: "缺提案", rationale: "理由" },
        { layer: "skill", title: "未知字段", rationale: "理由", proposal: {}, extra: 1 },
        { layer: "bogus", title: "非法层", rationale: "理由", proposal: {} },
        { layer: "skill", title: "", rationale: "理由", proposal: {} },
        { layer: "skill", title: "t".repeat(201), rationale: "理由", proposal: {} },
        { layer: "skill", title: "空理由", rationale: "", proposal: {} },
        { layer: "skill", title: "长理由", rationale: "r".repeat(4001), proposal: {} },
        { layer: "skill", title: "数组提案", rationale: "理由", proposal: [1, 2] },
        { layer: "skill", title: "字符串提案", rationale: "理由", proposal: "text" },
        { layer: "skill", title: "超大提案", rationale: "理由", proposal: { blob: "x".repeat(66000) } },
      ];
      for (const body of invalidCreates) {
        const res = await api(b, "POST", "/api/v1/improvement-proposals", { body });
        assert.equal(res.status, 400, JSON.stringify(body).slice(0, 120));
        assert.equal(errorCode(res.json), ERROR_CODES.VALIDATION_INVALID_REQUEST);
      }
      assert.equal((await listProposals(b)).length, 0);

      // 非法 respond body → 400，且提案保持 pending_approval。
      const pending = await createProposal(
        b,
        proposalBody("plugin", { mission_id: missionId, agent_id: leadId }),
      );
      const invalidResponds: Record<string, unknown>[] = [
        {},
        { decision: "maybe" },
        { decision: "approve", extra: true },
        { decision: "approve", note: "n".repeat(1001) },
      ];
      for (const body of invalidResponds) {
        const res = await api(
          b,
          "POST",
          `/api/v1/improvement-proposals/${pending.id}/respond`,
          { body },
        );
        assert.equal(res.status, 400, JSON.stringify(body).slice(0, 120));
        assert.equal(errorCode(res.json), ERROR_CODES.VALIDATION_INVALID_REQUEST);
      }
      const still = (await listProposals(b)).find((p) => p.id === pending.id);
      assert.ok(still !== undefined);
      assert.equal(still.status, "pending_approval");
      assert.equal(still.reviewed_by, null);
    } finally {
      await b.app.close();
    }
  });

  it("5. 不自动应用：审批 system 层提案前后 agents/missions/sessions/表/文件均无变化，仅提案状态变", async () => {
    const b = await boot();
    try {
      const { missionId, leadId } = await createMission(b);
      b.advance(1000);
      // 等一拍，确保建使命触发的落盘稳定后再做前后快照。
      await new Promise((resolve) => setTimeout(resolve, 30));

      const tables = (): string[] =>
        (
          b.app.store.db
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
            .all() as { name: string }[]
        ).map((row) => row.name);
      const snapshot = (): {
        agents: string;
        missions: string;
        sessions: number;
        tables: string[];
        files: string[];
      } => ({
        agents: JSON.stringify(b.app.store.listAgents()),
        missions: JSON.stringify(b.app.store.listMissions()),
        sessions: b.app.store.listAllSessions().length,
        tables: tables(),
        files: listFiles(b.dir),
      });

      const before = snapshot();
      assert.equal(before.sessions, 0);

      const created = await createProposal(b, {
        mission_id: missionId,
        agent_id: leadId,
        layer: "system",
        title: "改进核心调度",
        rationale: "减少周期调度延迟",
        proposal: {
          files: ["apps/server/src/missions/worker.ts"],
          diff: "+ // 受控改进示例",
          requires_restart: true,
        },
      });
      assert.equal(created.status, "pending_approval");
      assert.deepEqual(snapshot(), before);

      const approvedRes = await api(
        b,
        "POST",
        `/api/v1/improvement-proposals/${created.id}/respond`,
        { body: { decision: "approve", note: "同意，仅记录，不自动启用" } },
      );
      assert.equal(approvedRes.status, 200, JSON.stringify(approvedRes.json));
      assert.equal(
        improvementProposalResponseSchema.parse(approvedRes.json).proposal.status,
        "approved",
      );

      // 仅提案表状态变化：Agent / 使命 / 会话 / 表结构 / 数据目录文件集合均无副作用。
      assert.deepEqual(snapshot(), before);
      assert.equal(b.app.store.getAgent(leadId)?.status, "active");
      assert.equal(b.app.store.getImprovementProposal(created.id)?.status, "approved");
      assert.equal(b.app.store.listImprovementProposals().length, 1);
    } finally {
      await b.app.close();
    }
  });
});
