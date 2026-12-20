// CT4-BE-05：审查发现处置 + 经主 Agent 审核沉淀到使命记忆（docs/CT4_SPEC.md §4.3、NM4）。
// 真实 HTTP + 临时 dataDir；team / mission / automation worker 关闭；记忆与 Fresh-Eyes 时钟可控。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  ERROR_CODES,
  disposeReviewFindingResponseSchema,
  reviewFindingSchema,
} from "@nexuscore/contracts";
import { createApp, type AppHandle } from "../src/app.js";

const TOKEN = "test-token";
const NOW = "2026-01-08T12:00:00.000Z";
const DEFAULT_TITLE = "Fresh-Eyes 验收使命";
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
  const dir = mkdtempSync(join(tmpdir(), "nexuscore-ct4-disposition-"));
  roots.push(dir);
  const now = (): string => NOW;
  const app = await createApp(
    { ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: TOKEN },
    undefined,
    {
      teams: { startWorker: false },
      missions: { startWorker: false },
      nxm: { memory: { now }, freshEyes: { now } },
      nxmAutomation: { startWorker: false },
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
    title: DEFAULT_TITLE,
    purpose: "验证审查发现处置",
    objective: "跑通 disposition 与记忆沉淀",
    deadline: null,
    review_interval: null,
    completion_policy: { on_target: "maintain", on_behind: "replan", on_deadline: "report" },
    decision_authority: "strict_supervision",
    behavior_tendency: "faithful_executor",
    resource_strategy: "lean",
    ...overrides,
  };
}

async function createMission(
  b: Booted,
  overrides: Record<string, unknown> = {},
): Promise<string> {
  const created = await api(b, "POST", "/api/v1/missions", missionBody(overrides));
  assert.equal(created.status, 201, JSON.stringify(created.json));
  return created.json.mission.id as string;
}

function dispositionPath(missionId: string, reviewRunId: string, findingId: string): string {
  return `/api/v1/missions/${missionId}/fresh-eyes/${reviewRunId}/findings/${findingId}/disposition`;
}

/** 发起一次审查并提交 3 条发现（第 3 条含敏感串 sk-abcdefgh1234）。 */
async function seedReview(
  b: Booted,
  missionId: string,
): Promise<{
  runId: string;
  findings: ReturnType<AppHandle["store"]["listReviewFindings"]>;
}> {
  const run = await api(b, "POST", `/api/v1/missions/${missionId}/fresh-eyes/run`, {
    harness_id: "mock",
    prepare_only: true, allow_downgrade: true,
  });
  assert.equal(run.status, 201, JSON.stringify(run.json));
  const runId = run.json.review_run.id as string;
  const report = await api(b, "POST", `/api/v1/missions/${missionId}/fresh-eyes/${runId}/report`, {
    summary: "审查结论",
    findings: [
      {
        title: "发现一",
        category: "architecture",
        severity: "medium",
        observation: "观察一：需要改进",
        evidence: "证据一",
        suggestion: "建议一",
      },
      {
        title: "发现二",
        category: "tests",
        severity: "low",
        observation: "观察二：测试不足",
      },
      {
        title: "发现三",
        category: "security",
        severity: "high",
        observation: "观察三：疑似泄露 sk-abcdefgh1234",
      },
    ],
  });
  assert.equal(report.status, 200, JSON.stringify(report.json));
  const findings = b.app.store.listReviewFindings(runId);
  assert.equal(findings.length, 3);
  assert.deepEqual(
    findings.map((row) => row.finding_no),
    [1, 2, 3],
  );
  assert.ok(findings.every((row) => row.disposition === "unreviewed"));
  return { runId, findings };
}

describe("CT4-BE-05 审查发现处置与沉淀", () => {
  it("1. 沉淀成功：adopt + sediment 到使命 scope + memory.updated 事件 + scopes 列表", async () => {
    const b = await boot();
    const missionId = await createMission(b);
    const { runId, findings } = await seedReview(b, missionId);
    const f1 = findings[0]!;
    const runRow = b.app.store.getReviewRun(runId);
    assert.ok(runRow !== undefined);
    const scopeId = `scope_mission_${missionId}`;

    const res = await api(b, "POST", dispositionPath(missionId, runId, f1.id), {
      disposition: "adopt",
      disposition_reason: "值得采纳",
      sediment_to_memory: true,
    });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const parsed = disposeReviewFindingResponseSchema.parse(res.json);
    assert.equal(parsed.finding.id, f1.id);
    assert.equal(parsed.finding.disposition, "adopt");
    assert.equal(parsed.finding.disposition_reason, "值得采纳");
    assert.equal(parsed.finding.finding_no, 1);
    assert.notEqual(parsed.finding.updated_at, "");

    const entry = parsed.memory_entry;
    assert.ok(entry !== null);
    assert.equal(entry.type, "feedback");
    assert.equal(entry.scope_id, scopeId);
    assert.deepEqual(entry.tags, ["fresh-eyes", "review"]);
    assert.ok(entry.source_refs.includes(runId));
    assert.ok(entry.source_refs.includes(f1.id));
    assert.equal(entry.title, "发现一");
    assert.equal(entry.summary, "观察一：需要改进");
    assert.equal(entry.body_md, "观察一：需要改进\n\n证据：证据一\n\n建议：建议一");
    assert.equal(entry.status, "active");
    assert.equal(entry.revision, 1);

    // store：finding 已更新；mission scope 下恰好 1 条且可检索。
    const stored = b.app.store.getReviewFinding(f1.id);
    assert.equal(stored?.disposition, "adopt");
    assert.equal(stored?.disposition_reason, "值得采纳");
    assert.equal(b.app.memory.store.listMemoryEntries(scopeId).length, 1);
    const found = b.app.memory.search({ kind: "owner" }, scopeId, {
      query: "发现一",
      limit: 10,
    });
    assert.ok(found.total >= 1);
    assert.ok(found.items.some((item) => item.id === entry.id));

    // 使命事件：恰好一条 memory.updated，source=review_finding，entry.id 相同。
    const eventsRes = await api(
      b,
      "GET",
      `/api/v1/missions/${missionId}/events?after_seq=0&limit=500`,
    );
    assert.equal(eventsRes.status, 200);
    const memoryEvents = (eventsRes.json.events as Json[]).filter(
      (event) => event.type === "memory.updated",
    );
    assert.equal(memoryEvents.length, 1);
    const event = memoryEvents[0]!;
    assert.equal(event.data.source, "review_finding");
    assert.equal(event.data.review_run_id, runId);
    assert.equal(event.data.finding_id, f1.id);
    assert.equal(event.data.scope_id, scopeId);
    assert.equal(event.data.entry.id, entry.id);
    assert.equal(event.cycle_id, runRow.cycle_id);
    assert.equal(event.agent_id, runRow.reviewer_agent_id);

    // scopes 列表含 mission scope（kind=mission）。
    const scopesRes = await api(b, "GET", "/api/v1/memory/scopes");
    assert.equal(scopesRes.status, 200);
    const scope = (scopesRes.json.scopes as Json[]).find((item) => item.id === scopeId);
    assert.ok(scope !== undefined);
    assert.equal(scope.kind, "mission");
    assert.equal(scope.name, `使命：${DEFAULT_TITLE}`);
    await b.app.close();
  });

  it("2. 不沉淀：reject 缺省 sediment=false，memory_entry=null 且不追加第二条事件", async () => {
    const b = await boot();
    const missionId = await createMission(b);
    const { runId, findings } = await seedReview(b, missionId);
    const f1 = findings[0]!;
    const f2 = findings[1]!;
    const scopeId = `scope_mission_${missionId}`;

    const first = await api(b, "POST", dispositionPath(missionId, runId, f1.id), {
      disposition: "adopt",
      disposition_reason: "值得采纳",
      sediment_to_memory: true,
    });
    assert.equal(first.status, 200, JSON.stringify(first.json));
    assert.equal(b.app.memory.store.listMemoryEntries(scopeId).length, 1);

    const res = await api(b, "POST", dispositionPath(missionId, runId, f2.id), {
      disposition: "reject",
      disposition_reason: "暂不需要",
    });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const parsed = disposeReviewFindingResponseSchema.parse(res.json);
    assert.equal(parsed.memory_entry, null);
    assert.equal(parsed.finding.id, f2.id);
    assert.equal(parsed.finding.disposition, "reject");
    assert.equal(parsed.finding.disposition_reason, "暂不需要");
    assert.equal(b.app.store.getReviewFinding(f2.id)?.disposition, "reject");
    assert.equal(b.app.store.getReviewFinding(f2.id)?.disposition_reason, "暂不需要");
    assert.equal(b.app.memory.store.listMemoryEntries(scopeId).length, 1);

    const eventsRes = await api(
      b,
      "GET",
      `/api/v1/missions/${missionId}/events?after_seq=0&limit=500`,
    );
    assert.equal(eventsRes.status, 200);
    const memoryEvents = (eventsRes.json.events as Json[]).filter(
      (event) => event.type === "memory.updated",
    );
    assert.equal(memoryEvents.length, 1);
    assert.equal(memoryEvents[0]!.data.finding_id, f1.id);
    await b.app.close();
  });

  it("3. 幂等与再处置：重复 POST 复用同一条目；defer 不删除先前条目", async () => {
    const b = await boot();
    const missionId = await createMission(b);
    const { runId, findings } = await seedReview(b, missionId);
    const f1 = findings[0]!;
    const scopeId = `scope_mission_${missionId}`;

    const adopt = {
      disposition: "adopt",
      disposition_reason: "值得采纳",
      sediment_to_memory: true,
    };
    const first = await api(b, "POST", dispositionPath(missionId, runId, f1.id), adopt);
    assert.equal(first.status, 200, JSON.stringify(first.json));
    const firstParsed = disposeReviewFindingResponseSchema.parse(first.json);
    assert.ok(firstParsed.memory_entry !== null);
    const entryId = firstParsed.memory_entry.id;

    const repeat = await api(b, "POST", dispositionPath(missionId, runId, f1.id), adopt);
    assert.equal(repeat.status, 200, JSON.stringify(repeat.json));
    const repeatParsed = disposeReviewFindingResponseSchema.parse(repeat.json);
    assert.ok(repeatParsed.memory_entry !== null);
    assert.equal(repeatParsed.memory_entry.id, entryId);
    assert.equal(b.app.memory.store.listMemoryEntries(scopeId).length, 1);

    const defer = await api(b, "POST", dispositionPath(missionId, runId, f1.id), {
      disposition: "defer",
      disposition_reason: "以后再看",
      sediment_to_memory: false,
    });
    assert.equal(defer.status, 200, JSON.stringify(defer.json));
    const deferParsed = disposeReviewFindingResponseSchema.parse(defer.json);
    assert.equal(deferParsed.finding.disposition, "defer");
    assert.equal(deferParsed.finding.disposition_reason, "以后再看");
    assert.equal(deferParsed.memory_entry, null);
    assert.equal(b.app.store.getReviewFinding(f1.id)?.disposition, "defer");

    const rows = b.app.memory.store.listMemoryEntries(scopeId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.id, entryId);
    assert.equal(rows[0]!.status, "active");
    await b.app.close();
  });

  it("4. 错误与鉴权：401 / 404 REVIEW_NOT_FOUND（含跨使命）/ 非法 disposition 400", async () => {
    const b = await boot();
    const missionA = await createMission(b);
    const { runId, findings } = await seedReview(b, missionA);
    const f1 = findings[0]!;
    const f2 = findings[1]!;

    // 无 token → 401。
    const noToken = await rawApi(b, "POST", dispositionPath(missionA, runId, f1.id), {
      disposition: "adopt",
      sediment_to_memory: false,
    });
    assert.equal(noToken.status, 401);

    // 不存在 reviewRunId → 404 REVIEW_NOT_FOUND。
    const missingRun = await api(b, "POST", dispositionPath(missionA, "review_nope", f1.id), {
      disposition: "adopt",
    });
    assert.equal(missingRun.status, 404);
    assert.equal(errorCode(missingRun.json), ERROR_CODES.REVIEW_NOT_FOUND);

    // 不存在 findingId → 404 REVIEW_NOT_FOUND。
    const missingFinding = await api(b, "POST", dispositionPath(missionA, runId, "finding_nope"), {
      disposition: "adopt",
    });
    assert.equal(missingFinding.status, 404);
    assert.equal(errorCode(missingFinding.json), ERROR_CODES.REVIEW_NOT_FOUND);

    // finding 不属于该 reviewRun → 404 REVIEW_NOT_FOUND。
    const second = await seedReview(b, missionA);
    const crossRun = await api(b, "POST", dispositionPath(missionA, second.runId, f1.id), {
      disposition: "adopt",
    });
    assert.equal(crossRun.status, 404);
    assert.equal(errorCode(crossRun.json), ERROR_CODES.REVIEW_NOT_FOUND);

    // reviewRun 属于另一使命，却用第一使命 missionId 调用 → 404 REVIEW_NOT_FOUND。
    const missionB = await createMission(b, { title: "第二使命" });
    const runB = await api(b, "POST", `/api/v1/missions/${missionB}/fresh-eyes/run`, {
      harness_id: "mock",
    prepare_only: true, allow_downgrade: true,
    });
    assert.equal(runB.status, 201, JSON.stringify(runB.json));
    const runBId = runB.json.review_run.id as string;
    const crossMission = await api(b, "POST", dispositionPath(missionA, runBId, f2.id), {
      disposition: "adopt",
    });
    assert.equal(crossMission.status, 404);
    assert.equal(errorCode(crossMission.json), ERROR_CODES.REVIEW_NOT_FOUND);

    // 非法 disposition → 400 NXC-VALIDATION-*。
    const bogus = await api(b, "POST", dispositionPath(missionA, runId, f1.id), {
      disposition: "bogus",
      sediment_to_memory: false,
    });
    assert.equal(bogus.status, 400);
    assert.equal(errorCode(bogus.json), ERROR_CODES.VALIDATION_INVALID_REQUEST);
    assert.ok(errorCode(bogus.json).startsWith("NXC-VALIDATION-"));

    // 失败请求未改动 finding，也未创建 mission scope 条目。
    assert.equal(b.app.store.getReviewFinding(f1.id)?.disposition, "unreviewed");
    assert.equal(b.app.store.getReviewFinding(f2.id)?.disposition, "unreviewed");
    assert.equal(b.app.memory.store.listMemoryEntries(`scope_mission_${missionA}`).length, 0);
    await b.app.close();
  });

  it("5. 敏感内容拒绝：400 NXC-MEMORY-SENSITIVE-CONTENT，finding 保持 unreviewed 且条目不增", async () => {
    const b = await boot();
    const missionId = await createMission(b);
    const { runId, findings } = await seedReview(b, missionId);
    const f1 = findings[0]!;
    const f3 = findings[2]!;
    assert.ok(f3.observation.includes("sk-abcdefgh1234"));
    const scopeId = `scope_mission_${missionId}`;

    // 先正常沉淀第 1 条，确保 mission scope 已存在且条目数为 1。
    const seed = await api(b, "POST", dispositionPath(missionId, runId, f1.id), {
      disposition: "adopt",
      disposition_reason: "值得采纳",
      sediment_to_memory: true,
    });
    assert.equal(seed.status, 200, JSON.stringify(seed.json));
    assert.equal(b.app.memory.store.listMemoryEntries(scopeId).length, 1);

    const res = await api(b, "POST", dispositionPath(missionId, runId, f3.id), {
      disposition: "adopt",
      sediment_to_memory: true,
    });
    assert.equal(res.status, 400, JSON.stringify(res.json));
    assert.equal(errorCode(res.json), ERROR_CODES.MEMORY_SENSITIVE_CONTENT);

    // 先写记忆后更新 finding：记忆被拒后 finding 仍为 unreviewed，条目数不变。
    const stored = b.app.store.getReviewFinding(f3.id);
    assert.equal(stored?.disposition, "unreviewed");
    assert.equal(stored?.disposition_reason, null);
    assert.equal(b.app.memory.store.listMemoryEntries(scopeId).length, 1);
    const found = b.app.memory.search({ kind: "owner" }, scopeId, {
      query: "发现三",
      limit: 10,
    });
    assert.equal(found.total, 0);
    await b.app.close();
  });

  it("6. 返回 finding 视图字段完整（枚举 / updated_at / 可空字段）且 store 同步", async () => {
    const b = await boot();
    const missionId = await createMission(b);
    const { runId, findings } = await seedReview(b, missionId);
    const f1 = findings[0]!;
    const f2 = findings[1]!;

    const adoptRes = await api(b, "POST", dispositionPath(missionId, runId, f1.id), {
      disposition: "adopt",
      disposition_reason: "值得采纳",
      sediment_to_memory: true,
    });
    assert.equal(adoptRes.status, 200, JSON.stringify(adoptRes.json));
    const parsed = disposeReviewFindingResponseSchema.parse(adoptRes.json);
    const view = reviewFindingSchema.parse(parsed.finding);
    assert.deepEqual(Object.keys(view).sort(), [
      "category",
      "confidence",
      "created_at",
      "disposition",
      "disposition_reason",
      "estimated_cost",
      "evidence",
      "finding_no",
      "id",
      "impact",
      "mission_id",
      "observation",
      "review_run_id",
      "severity",
      "suggestion",
      "title",
      "updated_at",
    ]);
    assert.equal(view.review_run_id, runId);
    assert.equal(view.mission_id, missionId);
    assert.equal(view.title, "发现一");
    assert.equal(view.category, "architecture");
    assert.equal(view.severity, "medium");
    assert.equal(view.observation, "观察一：需要改进");
    assert.equal(view.evidence, "证据一");
    assert.equal(view.impact, null);
    assert.equal(view.suggestion, "建议一");
    assert.equal(view.estimated_cost, null);
    assert.equal(view.confidence, null);
    assert.equal(view.disposition, "adopt");
    assert.equal(view.disposition_reason, "值得采纳");
    assert.equal(view.created_at, NOW);
    assert.equal(view.updated_at, NOW);

    const rejectRes = await api(b, "POST", dispositionPath(missionId, runId, f2.id), {
      disposition: "reject",
    });
    assert.equal(rejectRes.status, 200, JSON.stringify(rejectRes.json));
    const rejectParsed = disposeReviewFindingResponseSchema.parse(rejectRes.json);
    assert.equal(rejectParsed.finding.disposition, "reject");
    assert.equal(rejectParsed.finding.disposition_reason, null);
    assert.equal(rejectParsed.finding.evidence, null);
    assert.equal(rejectParsed.memory_entry, null);

    const rows = b.app.store.listReviewFindings(runId);
    assert.deepEqual(
      rows.map((row) => row.disposition),
      ["adopt", "reject", "unreviewed"],
    );
    assert.equal(rows[0]!.updated_at, NOW);
    await b.app.close();
  });
});
