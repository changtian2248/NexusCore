import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type {
  ArtifactRow,
  BudgetPeriodRow,
  FeedbackItemRow,
  MemoryEntryRow,
  MemorySourceRow,
  MissionCheckpointRow,
  MissionEventRow,
  MissionUsageLedgerRow,
  NotificationOutboxRow,
  ResourcePoolRow,
  ReviewFindingRow,
  ReviewRunRow,
} from "../src/db.js";
import { Store } from "../src/db.js";

const root = mkdtempSync(join(tmpdir(), "nexuscore-ct-store-aux-"));
after(() => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // Windows 上临时目录偶发被占用，不影响断言。
  }
});

const store = new Store(join(root, "main"));

function poolRow(id: string, over: Partial<ResourcePoolRow> = {}): ResourcePoolRow {
  return {
    id,
    scope: "mission",
    mission_id: "m-1",
    name: `池-${id}`,
    metric: "tokens",
    hard_limit: 1000,
    period: "day",
    reset_at: null,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

function periodRow(id: string, over: Partial<BudgetPeriodRow> = {}): BudgetPeriodRow {
  return {
    id,
    mission_id: "m-1",
    pool_id: "pool-1",
    period_start: "2026-01-01T00:00:00.000Z",
    period_end: "2026-01-02T00:00:00.000Z",
    hard_limit_tokens: 1000,
    soft_limit_tokens: 800,
    used_tokens: 0,
    reserved_tokens: 0,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

function ledgerRow(id: string, over: Partial<MissionUsageLedgerRow> = {}): MissionUsageLedgerRow {
  return {
    id,
    mission_id: "m-1",
    period_id: "bp-1",
    agent_id: null,
    cycle_id: null,
    task_id: null,
    metric: "tokens",
    kind: "reserve",
    reserved_amount: 10,
    settled_amount: null,
    source: "dispatch",
    status: "reserved",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

function memoryRow(id: string, over: Partial<MemoryEntryRow> = {}): MemoryEntryRow {
  return {
    id,
    mission_id: "m-1",
    agent_id: null,
    layer: "episodic",
    scope: "mission",
    title: `记忆-${id}`,
    content: "内容",
    structured_json: JSON.stringify({ k: 1 }),
    source_refs_json: JSON.stringify([{ kind: "event", ref: "e-1" }]),
    confidence: 0.8,
    privacy: "team",
    validation_status: "unverified",
    status: "active",
    expires_at: null,
    superseded_by: null,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

function memorySourceRow(id: string, over: Partial<MemorySourceRow> = {}): MemorySourceRow {
  return {
    id,
    memory_id: "mem-1",
    mission_id: "m-1",
    kind: "event",
    ref: "evt-1",
    excerpt: null,
    observed_at: "2026-01-01T00:00:00.000Z",
    created_at: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

function reviewRunRow(id: string, over: Partial<ReviewRunRow> = {}): ReviewRunRow {
  return {
    id,
    mission_id: "m-1",
    cycle_id: null,
    reviewer_agent_id: null,
    reviewer_session_id: null,
    harness_id: "codex",
    model: null,
    status: "running",
    isolation_json: JSON.stringify({ mode: "readonly", allow: ["read"] }),
    report_artifact_id: null,
    report_summary: null,
    started_at: "2026-01-01T00:00:00.000Z",
    ended_at: null,
    created_at: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

function findingRow(id: string, over: Partial<ReviewFindingRow> = {}): ReviewFindingRow {
  return {
    id,
    review_run_id: "rr-1",
    mission_id: "m-1",
    finding_no: 1,
    title: `发现-${id}`,
    category: "correctness",
    severity: "major",
    observation: "观察",
    evidence: null,
    impact: null,
    suggestion: null,
    estimated_cost: null,
    confidence: 0.7,
    disposition: "open",
    disposition_reason: null,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

function eventRow(id: string, over: Partial<MissionEventRow> = {}): MissionEventRow {
  return {
    id,
    mission_id: "m-1",
    seq: 1,
    cycle_id: null,
    task_id: null,
    agent_id: null,
    type: "cycle.started",
    data_json: JSON.stringify({ ok: true }),
    dedupe_key: null,
    schema_version: 1,
    visibility: "team",
    created_at: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

function checkpointRow(id: string, over: Partial<MissionCheckpointRow> = {}): MissionCheckpointRow {
  return {
    id,
    mission_id: "m-1",
    cycle_id: null,
    state_json: JSON.stringify({ step: 1 }),
    created_at: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

function outboxRow(id: string, over: Partial<NotificationOutboxRow> = {}): NotificationOutboxRow {
  return {
    id,
    mission_id: "m-1",
    kind: "mission.completed",
    target: "webhook:https://example.invalid/hook",
    payload_json: JSON.stringify({ missionId: "m-1" }),
    idempotency_key: `idem-${id}`,
    status: "pending",
    attempts: 0,
    next_attempt_at: null,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    sent_at: null,
    ...over,
  };
}

function artifactRow(id: string, over: Partial<ArtifactRow> = {}): ArtifactRow {
  return {
    id,
    mission_id: "m-1",
    cycle_id: "cy-1",
    task_id: "tk-1",
    kind: "report",
    title: `产物-${id}`,
    ref: `file://${id}.md`,
    sha256: null,
    size_bytes: 12,
    created_at: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

function feedbackRow(id: string, over: Partial<FeedbackItemRow> = {}): FeedbackItemRow {
  return {
    id,
    mission_id: "m-1",
    source: "github",
    external_id: null,
    dedupe_key: `fb-${id}`,
    content: "反馈内容",
    severity: "minor",
    status: "new",
    received_at: "2026-01-01T00:00:00.000Z",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

describe("CT0 其余表 Store CRUD（02b）", () => {
  it("resource_pools：插入、列表、过滤与更新白名单", () => {
    store.insertResourcePool(poolRow("pool-1"));
    store.insertResourcePool(
      poolRow("pool-2", { scope: "global", mission_id: null, created_at: "2026-01-02T00:00:00.000Z" }),
    );

    assert.deepEqual(
      store.listResourcePools().map((row) => row.id),
      ["pool-1", "pool-2"],
    );
    assert.deepEqual(
      store.listResourcePools({ scope: "global" }).map((row) => row.id),
      ["pool-2"],
    );
    assert.deepEqual(
      store.listResourcePools({ missionId: "m-1" }).map((row) => row.id),
      ["pool-1"],
    );
    assert.equal(store.getResourcePool("pool-1")?.name, "池-pool-1");

    store.updateResourcePool("pool-1", { hard_limit: 2000, updated_at: "2026-02-01T00:00:00.000Z" });
    assert.equal(store.getResourcePool("pool-1")?.hard_limit, 2000);

    assert.throws(() =>
      store.updateResourcePool("pool-1", { scope: "global" } as Partial<ResourcePoolRow>),
    );
  });

  it("budget_periods：按 period_start 倒序与 used/reserved 更新", () => {
    store.insertBudgetPeriod(periodRow("bp-1", { period_start: "2026-01-01T00:00:00.000Z" }));
    store.insertBudgetPeriod(periodRow("bp-2", { period_start: "2026-02-01T00:00:00.000Z" }));

    assert.deepEqual(
      store.listBudgetPeriods("m-1").map((row) => row.id),
      ["bp-2", "bp-1"],
    );
    assert.equal(store.listBudgetPeriods("m-none").length, 0);

    store.updateBudgetPeriod("bp-1", { used_tokens: 120, reserved_tokens: 30 });
    const row = store.getBudgetPeriod("bp-1");
    assert.equal(row?.used_tokens, 120);
    assert.equal(row?.reserved_tokens, 30);
  });

  it("mission_usage_ledger：过滤、汇总（NULL 不计）与非法字段抛错", () => {
    store.insertMissionUsageLedgerEntry(ledgerRow("led-1", { reserved_amount: 100 }));
    store.insertMissionUsageLedgerEntry(
      ledgerRow("led-2", {
        kind: "settle",
        reserved_amount: 0,
        settled_amount: 60,
        status: "settled",
      }),
    );
    store.insertMissionUsageLedgerEntry(
      ledgerRow("led-3", {
        kind: "settle",
        reserved_amount: 0,
        settled_amount: null,
        status: "settled",
        period_id: "bp-2",
      }),
    );
    store.insertMissionUsageLedgerEntry(
      ledgerRow("led-4", {
        kind: "release",
        reserved_amount: 0,
        settled_amount: 5,
        status: "released",
      }),
    );

    assert.deepEqual(
      store.listMissionUsageLedger("m-1").map((row) => row.id),
      ["led-1", "led-2", "led-3", "led-4"],
    );
    assert.deepEqual(
      store.listMissionUsageLedger("m-1", { status: "settled" }).map((row) => row.id),
      ["led-2", "led-3"],
    );
    assert.deepEqual(
      store.listMissionUsageLedger("m-1", { periodId: "bp-2" }).map((row) => row.id),
      ["led-3"],
    );

    assert.equal(store.sumMissionUsageLedger("m-1", "settled_amount"), 65);
    assert.equal(store.sumMissionUsageLedger("m-1", "settled_amount", { status: "settled" }), 60);
    assert.equal(store.sumMissionUsageLedger("m-1", "reserved_amount"), 100);
    assert.equal(store.sumMissionUsageLedger("m-none", "reserved_amount"), 0);
    assert.equal(store.sumMissionUsageLedger("m-1", "settled_amount", { periodId: "bp-2" }), 0);

    assert.throws(() =>
      store.sumMissionUsageLedger("m-1", "settled_tokens" as "settled_amount"),
    );

    store.updateMissionUsageLedgerEntry("led-1", { status: "settled", settled_amount: 90 });
    assert.equal(store.getMissionUsageLedgerEntry("led-1")?.settled_amount, 90);
    assert.throws(() =>
      store.updateMissionUsageLedgerEntry("led-1", { metric: "x" } as Partial<MissionUsageLedgerRow>),
    );
  });

  it("memory_entries + memory_sources：更新白名单、过滤与来源查询", () => {
    store.insertMemoryEntry(memoryRow("mem-1"));
    store.insertMemoryEntry(
      memoryRow("mem-2", {
        layer: "semantic",
        status: "archived",
        updated_at: "2026-02-01T00:00:00.000Z",
      }),
    );
    store.insertMemoryEntry(memoryRow("mem-3", { mission_id: "m-2" }));

    assert.deepEqual(
      store.listMemoryEntries({ missionId: "m-1" }).map((row) => row.id),
      ["mem-2", "mem-1"],
    );
    assert.deepEqual(
      store.listMemoryEntries({ missionId: "m-1", layer: "episodic" }).map((row) => row.id),
      ["mem-1"],
    );
    assert.deepEqual(
      store.listMemoryEntries({ status: "archived" }).map((row) => row.id),
      ["mem-2"],
    );
    assert.equal(store.getMemoryEntry("mem-1")?.structured_json, JSON.stringify({ k: 1 }));

    store.updateMemoryEntry("mem-1", { status: "superseded", confidence: 0.5 });
    const updated = store.getMemoryEntry("mem-1");
    assert.equal(updated?.status, "superseded");
    assert.equal(updated?.confidence, 0.5);
    assert.throws(() =>
      store.updateMemoryEntry("mem-1", { mission_id: "m-9" } as Partial<MemoryEntryRow>),
    );

    store.insertMemorySource(memorySourceRow("ms-1", { observed_at: "2026-01-03T00:00:00.000Z" }));
    store.insertMemorySource(
      memorySourceRow("ms-2", { memory_id: "mem-2", observed_at: "2026-01-02T00:00:00.000Z" }),
    );

    assert.deepEqual(
      store.listMemorySources({ memoryId: "mem-1" }).map((row) => row.id),
      ["ms-1"],
    );
    assert.deepEqual(
      store.listMemorySources({ missionId: "m-1" }).map((row) => row.id),
      ["ms-2", "ms-1"],
    );
    assert.equal(store.getMemorySource("ms-1")?.ref, "evt-1");
  });

  it("review_runs + review_findings：isolation_json 往返、状态更新、finding_no 升序与唯一约束", () => {
    store.insertReviewRun(reviewRunRow("rr-1"));
    assert.equal(
      store.getReviewRun("rr-1")?.isolation_json,
      JSON.stringify({ mode: "readonly", allow: ["read"] }),
    );

    store.updateReviewRun("rr-1", {
      status: "succeeded",
      report_artifact_id: "art-1",
      report_summary: "通过",
      ended_at: "2026-01-01T01:00:00.000Z",
    });
    const run = store.getReviewRun("rr-1");
    assert.equal(run?.status, "succeeded");
    assert.equal(run?.report_artifact_id, "art-1");
    assert.equal(run?.report_summary, "通过");
    assert.deepEqual(
      store.listReviewRuns("m-1", { status: "succeeded" }).map((row) => row.id),
      ["rr-1"],
    );
    assert.equal(store.listReviewRuns("m-1", { status: "running" }).length, 0);

    store.insertReviewFinding(findingRow("rf-2", { finding_no: 2 }));
    store.insertReviewFinding(findingRow("rf-1", { finding_no: 1 }));
    assert.deepEqual(
      store.listReviewFindings("rr-1").map((row) => row.id),
      ["rf-1", "rf-2"],
    );

    assert.throws(() => store.insertReviewFinding(findingRow("rf-3", { finding_no: 1 })));

    store.updateReviewFinding("rf-1", { disposition: "accepted", disposition_reason: "已确认" });
    assert.equal(store.getReviewFinding("rf-1")?.disposition, "accepted");
  });

  it("mission_events：seq 游标、head、去重与跨使命隔离", () => {
    store.insertMissionEvent(eventRow("ev-1", { seq: 1, dedupe_key: "k-1" }));
    store.insertMissionEvent(eventRow("ev-2", { seq: 2, dedupe_key: "k-2" }));
    store.insertMissionEvent(eventRow("ev-3", { seq: 3 }));
    store.insertMissionEvent(eventRow("ev-4", { seq: 4, dedupe_key: null }));
    store.insertMissionEvent(eventRow("ev-other", { mission_id: "m-2", seq: 1 }));

    assert.deepEqual(
      store.listMissionEvents("m-1", 1, 10).map((row) => row.seq),
      [2, 3, 4],
    );
    assert.deepEqual(
      store.listMissionEvents("m-1", 0, 2).map((row) => row.seq),
      [1, 2],
    );
    assert.equal(store.headMissionEventSeq("m-1"), 4);
    assert.equal(store.headMissionEventSeq("m-2"), 1);
    assert.equal(store.headMissionEventSeq("m-none"), 0);
    assert.equal(store.listMissionEvents("m-2", 0, 10).length, 1);

    assert.throws(() => store.insertMissionEvent(eventRow("ev-dup", { seq: 5, dedupe_key: "k-1" })));
    assert.throws(() => store.insertMissionEvent(eventRow("ev-dup-seq", { seq: 1 })));

    assert.equal(store.findMissionEventByDedupe("m-1", "k-1")?.id, "ev-1");
    assert.equal(store.findMissionEventByDedupe("m-1", "nope"), undefined);
  });

  it("mission_checkpoints：倒序列表与最新一条", () => {
    store.insertMissionCheckpoint(
      checkpointRow("cp-1", { created_at: "2026-01-01T00:00:00.000Z", state_json: JSON.stringify({ step: 1 }) }),
    );
    store.insertMissionCheckpoint(
      checkpointRow("cp-2", { created_at: "2026-02-01T00:00:00.000Z", state_json: JSON.stringify({ step: 2 }) }),
    );

    assert.deepEqual(
      store.listMissionCheckpoints("m-1").map((row) => row.id),
      ["cp-2", "cp-1"],
    );
    assert.equal(store.latestMissionCheckpoint("m-1")?.id, "cp-2");
    assert.equal(store.latestMissionCheckpoint("m-none"), undefined);
    assert.equal(store.getMissionCheckpoint("cp-1")?.state_json, JSON.stringify({ step: 1 }));
  });

  it("notification_outbox：幂等键唯一、按键查询、更新与过滤", () => {
    store.insertNotificationOutbox(outboxRow("no-1"));
    store.insertNotificationOutbox(
      outboxRow("no-2", {
        mission_id: "m-2",
        idempotency_key: "idem-no-2",
        created_at: "2026-01-02T00:00:00.000Z",
      }),
    );

    assert.equal(store.getNotificationOutboxByKey("idem-no-1")?.id, "no-1");
    assert.equal(store.getNotificationOutboxByKey("missing"), undefined);
    assert.throws(() => store.insertNotificationOutbox(outboxRow("no-3", { idempotency_key: "idem-no-1" })));

    store.updateNotificationOutbox("no-1", {
      status: "sent",
      attempts: 2,
      sent_at: "2026-01-03T00:00:00.000Z",
    });
    const row = store.getNotificationOutbox("no-1");
    assert.equal(row?.status, "sent");
    assert.equal(row?.attempts, 2);
    assert.equal(row?.sent_at, "2026-01-03T00:00:00.000Z");

    assert.deepEqual(
      store.listNotificationOutbox({ missionId: "m-1" }).map((item) => item.id),
      ["no-1"],
    );
    assert.deepEqual(
      store.listNotificationOutbox({ status: "pending" }).map((item) => item.id),
      ["no-2"],
    );
  });

  it("artifacts + feedback_items：产物过滤、反馈去重与更新白名单", () => {
    store.insertArtifact(artifactRow("art-1", { created_at: "2026-01-01T00:00:00.000Z" }));
    store.insertArtifact(
      artifactRow("art-2", {
        cycle_id: "cy-2",
        task_id: "tk-2",
        created_at: "2026-02-01T00:00:00.000Z",
      }),
    );

    assert.deepEqual(
      store.listArtifacts("m-1").map((row) => row.id),
      ["art-2", "art-1"],
    );
    assert.deepEqual(
      store.listArtifacts("m-1", { cycleId: "cy-1" }).map((row) => row.id),
      ["art-1"],
    );
    assert.deepEqual(
      store.listArtifacts("m-1", { taskId: "tk-2" }).map((row) => row.id),
      ["art-2"],
    );
    assert.equal(store.getArtifact("art-1")?.ref, "file://art-1.md");

    store.insertFeedbackItem(
      feedbackRow("fb-1", { dedupe_key: "fb-key-1", received_at: "2026-01-01T00:00:00.000Z" }),
    );
    store.insertFeedbackItem(
      feedbackRow("fb-2", {
        dedupe_key: "fb-2-key",
        status: "triaged",
        received_at: "2026-02-01T00:00:00.000Z",
      }),
    );

    assert.throws(() => store.insertFeedbackItem(feedbackRow("fb-3", { dedupe_key: "fb-key-1" })));
    assert.equal(store.findFeedbackItemByDedupe("m-1", "fb-key-1")?.id, "fb-1");
    assert.equal(store.findFeedbackItemByDedupe("m-1", "none"), undefined);
    assert.deepEqual(
      store.listFeedbackItems("m-1").map((row) => row.id),
      ["fb-2", "fb-1"],
    );
    assert.deepEqual(
      store.listFeedbackItems("m-1", { status: "triaged" }).map((row) => row.id),
      ["fb-2"],
    );

    store.updateFeedbackItem("fb-1", { status: "resolved", content: "已处理" });
    assert.equal(store.getFeedbackItem("fb-1")?.status, "resolved");
    assert.equal(store.getFeedbackItem("fb-1")?.content, "已处理");
    assert.throws(() =>
      store.updateFeedbackItem("fb-1", { dedupe_key: "x" } as Partial<FeedbackItemRow>),
    );
  });
});
