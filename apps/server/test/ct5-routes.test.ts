// CT5-BE-02：Fresh-Eyes 列表路由 + 新路由鉴权/错误码 + CT3 路由回归。
// 真实 HTTP + 临时 dataDir；各 worker 关闭；记忆与 Fresh-Eyes 时钟可控。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  ERROR_CODES,
  freshEyesListResponseSchema,
  memoryIndexSchema,
  memorySearchResultSchema,
  notificationListResponseSchema,
  reviewFindingsResponseSchema,
} from "@nexuscore/contracts";
import { createApp, type AppHandle } from "../src/app.js";

const TOKEN = "test-token";
const USER_SCOPE = "scope_user_default";
const NOW = "2026-03-04T00:00:00.000Z";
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
  const dir = mkdtempSync(join(tmpdir(), "nexuscore-ct5-routes-"));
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
    purpose: "验证 CT5 路由",
    objective: "Fresh-Eyes 列表与错误码",
    deadline: null,
    review_interval: null,
    completion_policy: { on_target: "maintain", on_behind: "replan", on_deadline: "report" },
    decision_authority: "strict_supervision",
    behavior_tendency: "faithful_executor",
    resource_strategy: "lean",
  };
}

async function createMission(b: Booted, title = "CT5 路由使命"): Promise<string> {
  const res = await api(b, "POST", "/api/v1/missions", { body: missionBody(title) });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json.mission.id as string;
}

describe("CT5-BE-02 Fresh-Eyes 列表 / 鉴权 / 错误码 / CT3 回归", () => {
  it("1. FreshEyes 列表：run 与 2 条 findings（finding_no 1/2）；跨使命与不存在 run 404；无 token 401", async () => {
    const b = await boot();
    try {
      const missionId = await createMission(b);
      const run = await api(b, "POST", `/api/v1/missions/${missionId}/fresh-eyes/run`, {
        body: { harness_id: "mock", prepare_only: true },
      });
      assert.equal(run.status, 201, JSON.stringify(run.json));
      const runId = run.json.review_run.id as string;

      const report = await api(
        b,
        "POST",
        `/api/v1/missions/${missionId}/fresh-eyes/${runId}/report`,
        {
          body: {
            summary: "CT5 审查结论",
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
                severity: "high",
                observation: "观察二：测试不足",
              },
            ],
          },
        },
      );
      assert.equal(report.status, 200, JSON.stringify(report.json));
      assert.equal(report.json.review_run.status, "completed");

      // 审查运行列表。
      const list = await api(b, "GET", `/api/v1/missions/${missionId}/fresh-eyes`);
      assert.equal(list.status, 200, JSON.stringify(list.json));
      const listed = freshEyesListResponseSchema.parse(list.json);
      assert.equal(listed.review_runs.length, 1);
      const listedRun = listed.review_runs[0]!;
      assert.equal(listedRun.id, runId);
      assert.equal(listedRun.mission_id, missionId);
      assert.equal(listedRun.harness_id, "mock");
      assert.equal(listedRun.status, "completed");
      assert.equal(listedRun.report_summary, "CT5 审查结论");
      assert.equal(listedRun.isolation.fresh_session, true);
      assert.equal(listedRun.isolation.memory_injection, "none");

      // 发现项列表：finding_no 升序 1/2。
      const findingsRes = await api(
        b,
        "GET",
        `/api/v1/missions/${missionId}/fresh-eyes/${runId}/findings`,
      );
      assert.equal(findingsRes.status, 200, JSON.stringify(findingsRes.json));
      const findings = reviewFindingsResponseSchema.parse(findingsRes.json).findings;
      assert.equal(findings.length, 2);
      assert.deepEqual(
        findings.map((finding) => finding.finding_no),
        [1, 2],
      );
      assert.equal(findings[0]?.title, "发现一");
      assert.equal(findings[0]?.severity, "medium");
      assert.equal(findings[0]?.category, "architecture");
      assert.equal(findings[0]?.disposition, "unreviewed");
      assert.equal(findings[1]?.title, "发现二");
      assert.equal(findings[1]?.severity, "high");
      assert.ok(findings.every((finding) => finding.review_run_id === runId));
      assert.ok(findings.every((finding) => finding.mission_id === missionId));

      // 不存在 run → 404 REVIEW_NOT_FOUND；跨使命访问 → 404 REVIEW_NOT_FOUND。
      const missingRun = await api(
        b,
        "GET",
        `/api/v1/missions/${missionId}/fresh-eyes/run_nope/findings`,
      );
      assert.equal(missingRun.status, 404);
      assert.equal(errorCode(missingRun.json), ERROR_CODES.REVIEW_NOT_FOUND);
      const otherMissionId = await createMission(b, "另一个使命");
      const crossMission = await api(
        b,
        "GET",
        `/api/v1/missions/${otherMissionId}/fresh-eyes/${runId}/findings`,
      );
      assert.equal(crossMission.status, 404);
      assert.equal(errorCode(crossMission.json), ERROR_CODES.REVIEW_NOT_FOUND);
      // 另一个使命的审查运行列表为空；不存在使命 404 MISSION_NOT_FOUND。
      const otherList = await api(b, "GET", `/api/v1/missions/${otherMissionId}/fresh-eyes`);
      assert.equal(otherList.status, 200);
      assert.equal(freshEyesListResponseSchema.parse(otherList.json).review_runs.length, 0);
      const missingMission = await api(b, "GET", "/api/v1/missions/mission_nope/fresh-eyes");
      assert.equal(missingMission.status, 404);
      assert.equal(errorCode(missingMission.json), ERROR_CODES.MISSION_NOT_FOUND);

      // 无 token → 401。
      const noTokenList = await api(b, "GET", `/api/v1/missions/${missionId}/fresh-eyes`, {
        token: null,
      });
      assert.equal(noTokenList.status, 401);
      const noTokenFindings = await api(
        b,
        "GET",
        `/api/v1/missions/${missionId}/fresh-eyes/${runId}/findings`,
        { token: null },
      );
      assert.equal(noTokenFindings.status, 401);

      // review.completed 使命事件 → 软件内通知（event.id 幂等）。
      const notifications = await api(b, "GET", "/api/v1/notifications?unread=1");
      assert.equal(notifications.status, 200, JSON.stringify(notifications.json));
      const parsedNotifications = notificationListResponseSchema.parse(notifications.json);
      assert.equal(parsedNotifications.notifications.length, 1);
      const reviewNotice = parsedNotifications.notifications[0]!;
      assert.equal(reviewNotice.kind, "review.completed");
      assert.equal(reviewNotice.mission_id, missionId);
      assert.equal(reviewNotice.payload["review_run_id"], runId);
      assert.equal(reviewNotice.payload["findings_count"], 2);
    } finally {
      await b.app.close();
    }
  });

  it("2. 鉴权：全部 CT5 新路由无 token 均为 401", async () => {
    const b = await boot();
    try {
      const requests: { method: string; path: string; body?: unknown }[] = [
        { method: "GET", path: "/api/v1/notifications" },
        { method: "POST", path: "/api/v1/notifications/any-id/read" },
        { method: "POST", path: "/api/v1/notifications/read-all" },
        { method: "GET", path: `/api/v1/memory/scopes/${USER_SCOPE}/export` },
        {
          method: "POST",
          path: "/api/v1/memory/import",
          body: { target_scope_id: USER_SCOPE, entries: [] },
        },
        { method: "GET", path: `/api/v1/memory/scopes/${USER_SCOPE}/rule-proposals` },
        {
          method: "POST",
          path: "/api/v1/memory/rule-proposals/any-proposal/respond",
          body: { decision: "approve" },
        },
        { method: "GET", path: `/api/v1/memory/scopes/${USER_SCOPE}/grants` },
        { method: "GET", path: "/api/v1/sessions/any-session/memory-settings" },
        {
          method: "PATCH",
          path: "/api/v1/sessions/any-session/memory-settings",
          body: { mode: "disabled" },
        },
        { method: "GET", path: "/api/v1/missions/any-mission/fresh-eyes" },
        { method: "GET", path: "/api/v1/missions/any-mission/fresh-eyes/any-run/findings" },
      ];
      for (const req of requests) {
        const res = await api(b, req.method, req.path, {
          token: null,
          ...(req.body !== undefined ? { body: req.body } : {}),
        });
        assert.equal(res.status, 401, `${req.method} ${req.path}`);
        assert.equal(errorCode(res.json), ERROR_CODES.AUTH_UNAUTHORIZED, `${req.method} ${req.path}`);
      }
    } finally {
      await b.app.close();
    }
  });

  it("3. 未知路由 id / 非法 body 错误码：notification read 404；import 非法 body 400", async () => {
    const b = await boot();
    try {
      const missingRead = await api(b, "POST", "/api/v1/notifications/no-such-notification/read");
      assert.equal(missingRead.status, 404);
      assert.equal(errorCode(missingRead.json), ERROR_CODES.NOTIFICATION_NOT_FOUND);

      // memory import 非法 body → 400 VALIDATION_INVALID_REQUEST。
      const invalidBodies: unknown[] = [
        {},
        { target_scope_id: "", entries: [] },
        { target_scope_id: USER_SCOPE, entries: "not-an-array" },
        { target_scope_id: USER_SCOPE, entries: [], extra: 1 },
        {
          target_scope_id: USER_SCOPE,
          entries: [{ scope_id: USER_SCOPE, type: "project", title: "", body_md: "x" }],
        },
        {
          target_scope_id: USER_SCOPE,
          entries: [{ scope_id: USER_SCOPE, type: "bogus", title: "x", body_md: "x" }],
        },
      ];
      for (const body of invalidBodies) {
        const res = await api(b, "POST", "/api/v1/memory/import", { body });
        assert.equal(res.status, 400, JSON.stringify(body));
        assert.equal(errorCode(res.json), ERROR_CODES.VALIDATION_INVALID_REQUEST);
      }

      // 规则提案 respond 不存在 → 404 MEMORY_NOT_FOUND；非法 body → 400。
      const missingProposal = await api(
        b,
        "POST",
        "/api/v1/memory/rule-proposals/no-such-proposal/respond",
        { body: { decision: "approve" } },
      );
      assert.equal(missingProposal.status, 404);
      assert.equal(errorCode(missingProposal.json), ERROR_CODES.MEMORY_NOT_FOUND);
      const badProposalBody = await api(
        b,
        "POST",
        "/api/v1/memory/rule-proposals/no-such-proposal/respond",
        { body: {} },
      );
      assert.equal(badProposalBody.status, 400);
      assert.equal(errorCode(badProposalBody.json), ERROR_CODES.VALIDATION_INVALID_REQUEST);
    } finally {
      await b.app.close();
    }
  });

  it("4. 既有 CT3 路由回归：工具桥 search 与 scope index 仍 200", async () => {
    const b = await boot();
    try {
      const write = await api(b, "POST", `/api/v1/memory/scopes/${USER_SCOPE}/entries`, {
        body: {
          scope_id: USER_SCOPE,
          type: "project",
          title: "CT3 回归条目",
          summary: "回归摘要",
          body_md: "保留既有 CT3 路由行为。",
          tags: ["回归"],
        },
      });
      assert.equal(write.status, 201, JSON.stringify(write.json));

      const search = await api(b, "POST", "/api/v1/memory/tools/nexus_memory.search", {
        body: { scope_id: USER_SCOPE, query: "CT3 回归" },
      });
      assert.equal(search.status, 200, JSON.stringify(search.json));
      const searchParsed = memorySearchResultSchema.parse(search.json);
      assert.equal(searchParsed.scope_id, USER_SCOPE);
      assert.ok(searchParsed.total >= 1);
      assert.ok(searchParsed.items.some((item) => item.title === "CT3 回归条目"));

      const index = await api(b, "GET", `/api/v1/memory/scopes/${USER_SCOPE}/index`);
      assert.equal(index.status, 200, JSON.stringify(index.json));
      const indexParsed = memoryIndexSchema.parse(index.json);
      assert.equal(indexParsed.scope_id, USER_SCOPE);
      assert.equal(indexParsed.kind, "user");
      assert.ok(indexParsed.entry_count >= 1);
      assert.ok(indexParsed.content.includes("CT3 回归条目"));

      // 工具桥 index 同样 200。
      const toolIndex = await api(b, "POST", "/api/v1/memory/tools/nexus_memory.index", {
        body: { scope_id: USER_SCOPE },
      });
      assert.equal(toolIndex.status, 200, JSON.stringify(toolIndex.json));
      memoryIndexSchema.parse(toolIndex.json);
    } finally {
      await b.app.close();
    }
  });
});
