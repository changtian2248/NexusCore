import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type {
  BudgetReservationRow,
  CapabilityProfileRow,
  TaskIsolationRow,
  TeamAttemptRow,
  TeamBudgetRow,
  TeamMemberBudgetRow,
  TeamPolicyRow,
  TeamRow,
  TeamTaskRow,
} from "../src/db.js";
import { Store } from "../src/db.js";

const root = mkdtempSync(join(tmpdir(), "nexuscore-m4-store-"));
after(() => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // Windows 上临时目录偶发被占用，不影响断言。
  }
});

const store = new Store(join(root, "main"));

function teamRow(id: string, createdAt: string): TeamRow {
  return {
    id,
    name: `团队-${id}`,
    parent_session_id: `sess-${id}`,
    status: "active",
    lead_member_id: null,
    max_messages: 200,
    created_at: createdAt,
    updated_at: createdAt,
  };
}

function taskRow(id: string, teamId: string, createdAt: string): TeamTaskRow {
  return {
    id,
    team_id: teamId,
    title: `任务-${id}`,
    description: "描述",
    acceptance: null,
    assignee_member_id: null,
    status: "pending",
    priority: 5,
    depends_on_json: "[]",
    writable_scope_json: null,
    artifacts_json: "[]",
    max_attempts: 3,
    attempt_count: 0,
    result_summary: null,
    created_by_member_id: null,
    created_at: createdAt,
    updated_at: createdAt,
    started_at: null,
    ended_at: null,
  };
}

function attemptRow(id: string, taskId: string, teamId: string, createdAt: string): TeamAttemptRow {
  return {
    id,
    task_id: taskId,
    member_id: "m-1",
    team_id: teamId,
    attempt_no: 1,
    status: "running",
    session_id: `sess-${id}`,
    turn_id: null,
    error_json: null,
    usage_json: null,
    result_text: null,
    created_at: createdAt,
    started_at: null,
    ended_at: null,
  };
}

function profileRow(id: string, comboKey: string, harnessId: string, ts: string): CapabilityProfileRow {
  return {
    id,
    combo_key: comboKey,
    harness_id: harnessId,
    harness_slot: "slot-a",
    harness_profile: "default",
    provider: "anthropic",
    model: "m4",
    effort: "high",
    label: `画像-${id}`,
    subjective_json: '{"score":1}',
    observed_json: '{"runs":0}',
    source: "bootstrap",
    user_overridden: 0,
    created_at: ts,
    updated_at: ts,
  };
}

describe("M4 store：迁移 v4", () => {
  it("建表与新列齐全", () => {
    const versions = (store.db.prepare("SELECT version FROM schema_migrations").all() as {
      version: number;
    }[]).map((r) => r.version);
    for (const v of [1, 2, 3, 4, 5, 6]) assert.ok(versions.includes(v), `缺少迁移 ${v}`);

    const tables = (store.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as { name: string }[]).map((r) => r.name);
    for (const t of [
      "capability_profiles",
      "team_policies",
      "team_budgets",
      "team_member_budgets",
      "budget_reservations",
      "task_isolations",
    ]) {
      assert.ok(tables.includes(t), `缺少表 ${t}`);
    }

    const taskCols = (store.db.prepare("PRAGMA table_info(team_tasks)").all() as {
      name: string;
    }[]).map((r) => r.name);
    assert.ok(taskCols.includes("auto_dispatch"));
    assert.ok(taskCols.includes("dispatch_json"));
    const attemptCols = (store.db.prepare("PRAGMA table_info(team_attempts)").all() as {
      name: string;
    }[]).map((r) => r.name);
    assert.ok(attemptCols.includes("isolation_id"));
    assert.ok(attemptCols.includes("reservation_id"));
  });

  it("重开同一 dataDir 幂等", () => {
    const reopened = new Store(join(root, "main"));
    const count = (reopened.db.prepare("SELECT COUNT(*) AS c FROM schema_migrations").get() as {
      c: number;
    }).c;
    assert.equal(count, 12); // 账本 v8 + sessions.kind v9 + 收据作用域 v10 + A9 收据诊断 v11 + A7 审批收件箱 v12
    assert.ok(reopened.getCapabilityProfile("cap-rollback") === undefined);
  });
});

describe("M4 store：能力画像", () => {
  it("CRUD、按 key 取、唯一约束、过滤、patch 白名单", () => {
    const ts = new Date().toISOString();
    store.insertCapabilityProfile(profileRow("cap-1", "claude-code|m4", "claude-code", ts));
    store.insertCapabilityProfile(profileRow("cap-2", "codex|m4", "codex", ts));

    assert.equal(store.getCapabilityProfile("cap-1")?.label, "画像-cap-1");
    assert.equal(store.getCapabilityProfileByKey("codex|m4")?.id, "cap-2");
    assert.equal(store.getCapabilityProfileByKey("missing")?.id, undefined);
    assert.throws(() => store.insertCapabilityProfile(profileRow("cap-3", "claude-code|m4", "claude-code", ts)));

    const only = store.listCapabilityProfiles({ harnessId: "codex" });
    assert.equal(only.length, 1);
    assert.equal(store.listCapabilityProfiles().length, 2);

    store.updateCapabilityProfile("cap-1", {
      label: "新标签",
      subjective_json: '{"score":9}',
      user_overridden: 1,
    });
    const updated = store.getCapabilityProfile("cap-1")!;
    assert.equal(updated.label, "新标签");
    assert.equal(updated.subjective_json, '{"score":9}');
    assert.equal(updated.user_overridden, 1);

    assert.throws(() =>
      store.updateCapabilityProfile("cap-1", { created_at: ts } as never),
    );
    assert.throws(() =>
      store.updateCapabilityProfile("cap-1", { bogus: 1 } as never),
    );
  });
});

describe("M4 store：团队策略", () => {
  it("upsert 与局部更新", () => {
    const ts = new Date().toISOString();
    store.insertTeam(teamRow("team-p", ts));
    assert.equal(store.getTeamPolicy("team-p"), undefined);

    const policy: TeamPolicyRow = {
      team_id: "team-p",
      strategy: "balanced",
      weights_json: '{"w":1}',
      default_auto_dispatch: 0,
      isolation_mode: "auto",
      auto_merge: 1,
      updated_at: ts,
    };
    store.upsertTeamPolicy(policy);
    assert.equal(store.getTeamPolicy("team-p")?.strategy, "balanced");

    store.upsertTeamPolicy({ ...policy, strategy: "cost", updated_at: "2026-01-01T00:00:00.000Z" });
    assert.equal(store.getTeamPolicy("team-p")?.strategy, "cost");
    assert.equal(store.getTeamPolicy("team-p")?.weights_json, '{"w":1}');

    store.updateTeamPolicy("team-p", { strategy: "speed", isolation_mode: "always" });
    const after = store.getTeamPolicy("team-p")!;
    assert.equal(after.strategy, "speed");
    assert.equal(after.isolation_mode, "always");
    assert.equal(after.auto_merge, 1);

    assert.throws(() => store.updateTeamPolicy("team-p", { team_id: "x" } as never));
    assert.throws(() => store.updateTeamPolicy("team-p", { nope: 1 } as never));
  });
});

describe("M4 store：预算", () => {
  it("预算、成员预算与预留汇总", () => {
    const ts = new Date().toISOString();
    store.insertTeam(teamRow("team-b", ts));
    // team_member_budgets.member_id 有外键，需先建成员。
    for (const memberId of ["m-1", "m-2"]) {
      store.insertTeamMember({
        id: memberId,
        team_id: "team-b",
        name: `成员-${memberId}`,
        role: "member",
        harness_id: "claude-code",
        harness_slot: null,
        harness_profile: null,
        model: "m4",
        effort: null,
        permission_mode: null,
        writable_scope_json: null,
        status: "idle",
        session_id: `sess-${memberId}`,
        last_error_json: null,
        created_at: ts,
        updated_at: ts,
      });
    }
    const budget: TeamBudgetRow = {
      team_id: "team-b",
      hard_cap_tokens: 1_000_000,
      soft_cap_tokens: 800_000,
      unknown_reserve_tokens: 10_000_000,
      created_at: ts,
      updated_at: ts,
    };
    store.upsertTeamBudget(budget);
    assert.equal(store.getTeamBudget("team-b")?.hard_cap_tokens, 1_000_000);
    store.updateTeamBudget("team-b", { soft_cap_tokens: 500_000 });
    assert.equal(store.getTeamBudget("team-b")?.soft_cap_tokens, 500_000);
    assert.equal(store.getTeamBudget("team-b")?.created_at, ts);
    assert.throws(() => store.updateTeamBudget("team-b", { created_at: ts } as never));

    const mb1: TeamMemberBudgetRow = {
      member_id: "m-1",
      team_id: "team-b",
      hard_cap_tokens: 100_000,
      updated_at: ts,
    };
    const mb2: TeamMemberBudgetRow = { ...mb1, member_id: "m-2", hard_cap_tokens: null };
    store.upsertTeamMemberBudget(mb1);
    store.upsertTeamMemberBudget(mb2);
    assert.equal(store.getTeamMemberBudget("m-1")?.hard_cap_tokens, 100_000);
    assert.equal(store.listTeamMemberBudgets("team-b").length, 2);

    const reservations: BudgetReservationRow[] = [
      {
        id: "r-1",
        team_id: "team-b",
        member_id: "m-1",
        task_id: "t-1",
        attempt_id: null,
        turn_id: null,
        reserved_tokens: 100,
        settled_tokens: null,
        status: "active",
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "r-2",
        team_id: "team-b",
        member_id: "m-2",
        task_id: "t-1",
        attempt_id: "a-1",
        turn_id: "turn-1",
        reserved_tokens: 200,
        settled_tokens: null,
        status: "active",
        created_at: "2026-01-02T00:00:00.000Z",
        updated_at: "2026-01-02T00:00:00.000Z",
      },
      {
        id: "r-3",
        team_id: "team-b",
        member_id: "m-1",
        task_id: "t-2",
        attempt_id: null,
        turn_id: null,
        reserved_tokens: 300,
        settled_tokens: null,
        status: "pending",
        created_at: "2026-01-03T00:00:00.000Z",
        updated_at: "2026-01-03T00:00:00.000Z",
      },
    ];
    for (const r of reservations) store.insertBudgetReservation(r);

    assert.equal(store.listBudgetReservations("team-b").length, 3);
    assert.deepEqual(
      store.listBudgetReservations("team-b").map((r) => r.id),
      ["r-3", "r-2", "r-1"],
    );
    assert.equal(store.listBudgetReservations("team-b", { status: "active" }).length, 2);
    assert.equal(store.listBudgetReservations("team-b", { limit: 1 }).length, 1);
    assert.equal(store.getBudgetReservation("r-2")?.turn_id, "turn-1");

    store.updateBudgetReservation("r-1", { settled_tokens: 90, status: "settled" });
    assert.equal(store.getBudgetReservation("r-1")?.settled_tokens, 90);
    assert.equal(store.getBudgetReservation("r-1")?.status, "settled");
    assert.throws(() => store.updateBudgetReservation("r-1", { team_id: "x" } as never));

    assert.equal(store.sumBudgetReservations("team-b", "reserved_tokens"), 600);
    assert.equal(store.sumBudgetReservations("team-b", "reserved_tokens", { status: "active" }), 200);
    assert.equal(store.sumBudgetReservations("team-b", "reserved_tokens", { memberId: "m-1" }), 400);
    assert.equal(store.sumBudgetReservations("team-b", "settled_tokens"), 90);
    assert.equal(
      store.sumBudgetReservations("team-b", "reserved_tokens", { status: "unknown" }),
      0,
    );
  });
});

describe("M4 store：任务与 attempt 兼容", () => {
  it("旧式构造可插入，新列可 patch", () => {
    const ts = new Date().toISOString();
    store.insertTeam(teamRow("team-t", ts));
    store.insertTeamTask(taskRow("task-1", "team-t", ts));
    const task = store.getTeamTask("task-1")!;
    assert.equal(task.auto_dispatch, 0);
    assert.equal(task.dispatch_json, null);

    store.updateTeamTask("task-1", { auto_dispatch: 1, dispatch_json: '{"strategy":"balanced"}' });
    const patched = store.getTeamTask("task-1")!;
    assert.equal(patched.auto_dispatch, 1);
    assert.equal(patched.dispatch_json, '{"strategy":"balanced"}');

    store.insertTeamAttempt(attemptRow("att-1", "task-1", "team-t", ts));
    const attempt = store.getTeamAttempt("att-1")!;
    assert.equal(attempt.isolation_id, null);
    assert.equal(attempt.reservation_id, null);

    store.updateTeamAttempt("att-1", { isolation_id: "iso-1", reservation_id: "r-1" });
    const patchedAttempt = store.getTeamAttempt("att-1")!;
    assert.equal(patchedAttempt.isolation_id, "iso-1");
    assert.equal(patchedAttempt.reservation_id, "r-1");
  });
});

describe("M4 store：隔离", () => {
  it("排序、状态过滤与冲突更新", () => {
    const ts = new Date().toISOString();
    store.insertTeam(teamRow("team-i", ts));
    const base: TaskIsolationRow = {
      id: "iso-1",
      team_id: "team-i",
      task_id: "task-i",
      attempt_id: null,
      member_id: "m-1",
      mode: "worktree",
      main_workspace: "C:/repo",
      isolated_workspace: "C:/repo/.wt/iso-1",
      branch: "iso/1",
      base_ref: "main",
      commit_sha: null,
      base_manifest_json: "[]",
      status: "active",
      conflict_files_json: "[]",
      merge_error: null,
      created_at: "2026-01-02T00:00:00.000Z",
      updated_at: "2026-01-02T00:00:00.000Z",
    };
    store.insertTaskIsolation(base);
    store.insertTaskIsolation({
      ...base,
      id: "iso-2",
      branch: "iso/2",
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
    });

    assert.deepEqual(
      store.listTaskIsolations("task-i").map((r) => r.id),
      ["iso-2", "iso-1"],
    );
    assert.equal(store.listTeamIsolations("team-i").length, 2);
    assert.equal(store.listTeamIsolations("team-i", { status: "conflict" }).length, 0);
    assert.equal(store.getTaskIsolation("iso-1")?.branch, "iso/1");

    store.updateTaskIsolation("iso-1", {
      status: "conflict",
      conflict_files_json: '["a.ts"]',
      merge_error: "冲突",
    });
    const updated = store.getTaskIsolation("iso-1")!;
    assert.equal(updated.status, "conflict");
    assert.equal(updated.conflict_files_json, '["a.ts"]');
    assert.equal(updated.merge_error, "冲突");
    assert.equal(store.listTeamIsolations("team-i", { status: "conflict" }).length, 1);
    assert.throws(() => store.updateTaskIsolation("iso-1", { task_id: "x" } as never));
  });
});

describe("M4 store：事务回滚", () => {
  it("抛错后画像行不存在", () => {
    const ts = new Date().toISOString();
    assert.throws(() =>
      store.transaction(() => {
        store.insertCapabilityProfile(profileRow("cap-rollback", "rollback|m4", "claude-code", ts));
        throw new Error("boom");
      }),
    );
    assert.equal(store.getCapabilityProfile("cap-rollback"), undefined);
  });
});
