import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ERROR_CODES, type TeamTaskStatus } from "@nexuscore/contracts";
import {
  TASK_TRANSITIONS,
  assertAcyclic,
  assertTransition,
  canRetry,
  canTransition,
  computeUnblocked,
  deriveInitialStatus,
  findDependencyCycle,
  nextAttemptNo,
  normalizeArtifacts,
  normalizeDependsOn,
  normalizeScope,
  pickNextReadyTask,
} from "../src/teams/board.js";

function expectCode(fn: () => unknown, code: string): Error {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof Error);
    assert.equal((err as { code?: string }).code, code);
    return err;
  }
  throw new Error("期望抛错但没有抛");
}

describe("normalizeDependsOn", () => {
  it("undefined/空数组 → []", () => {
    assert.deepEqual(normalizeDependsOn(undefined, "t1", ["t1"]), []);
    assert.deepEqual(normalizeDependsOn([], "t1", ["t1"]), []);
  });

  it("去重并保留首次出现顺序", () => {
    assert.deepEqual(normalizeDependsOn(["b", "a", "b", "c", "a"], null, ["a", "b", "c"]), [
      "b",
      "a",
      "c",
    ]);
  });

  it("自依赖抛 TEAM_INVALID_TASK", () => {
    const err = expectCode(
      () => normalizeDependsOn(["t1"], "t1", ["t1", "t2"]),
      ERROR_CODES.TEAM_INVALID_TASK,
    );
    assert.match(err.message, /不能依赖自己/);
  });

  it("未知 id 抛 TEAM_INVALID_TASK 且 message 含该 id", () => {
    const err = expectCode(
      () => normalizeDependsOn(["t1", "ghost"], null, ["t1"]),
      ERROR_CODES.TEAM_INVALID_TASK,
    );
    assert.match(err.message, /ghost/);
    assert.equal((err as unknown as { hint: string | null }).hint, "只能依赖同团队已有任务");
  });
});

describe("findDependencyCycle", () => {
  it("无环链返回 null（edges 为 任务 → 它依赖的任务）", () => {
    // c 依赖 b，b 依赖 a
    assert.equal(findDependencyCycle({ c: ["b"], b: ["a"], a: [] }), null);
  });

  it("两节点环检出，首尾相接", () => {
    assert.deepEqual(findDependencyCycle({ a: ["b"], b: ["a"] }), ["a", "b", "a"]);
  });

  it("三节点环检出且包含全部节点", () => {
    const cycle = findDependencyCycle({ a: ["b"], b: ["c"], c: ["a"] });
    assert.ok(cycle !== null);
    assert.equal(cycle[0], cycle[cycle.length - 1]);
    for (const id of ["a", "b", "c"]) {
      assert.ok(cycle.includes(id), `环上应包含 ${id}`);
    }
  });

  it("自环检出", () => {
    assert.deepEqual(findDependencyCycle({ a: ["a"] }), ["a", "a"]);
  });

  it("引用不存在的节点不崩溃", () => {
    assert.equal(findDependencyCycle({ a: ["ghost"], b: [] }), null);
    assert.equal(findDependencyCycle({ a: ["ghost"], b: ["a"] }), null);
  });
});

describe("assertAcyclic", () => {
  it("无环不抛", () => {
    assert.doesNotThrow(() => assertAcyclic({ a: [], b: ["a"] }));
  });

  it("有环抛 TEAM_INVALID_TASK 且含「依赖成环」与环上 id", () => {
    const err = expectCode(
      () => assertAcyclic({ a: ["b"], b: ["a"] }),
      ERROR_CODES.TEAM_INVALID_TASK,
    );
    assert.match(err.message, /依赖成环/);
    assert.match(err.message, /a/);
    assert.match(err.message, /b/);
  });
});

describe("deriveInitialStatus", () => {
  it("无依赖 → ready", () => {
    assert.equal(deriveInitialStatus([], {}), "ready");
  });

  it("依赖全部 succeeded → ready", () => {
    assert.equal(deriveInitialStatus(["a", "b"], { a: "succeeded", b: "succeeded" }), "ready");
  });

  it("有依赖非 succeeded → blocked", () => {
    const nonSucceeded: TeamTaskStatus[] = [
      "blocked",
      "ready",
      "running",
      "failed",
      "cancelled",
      "pending",
      "paused",
      "review",
    ];
    for (const st of nonSucceeded) {
      assert.equal(deriveInitialStatus(["a"], { a: st }), "blocked", `依赖为 ${st} 时应 blocked`);
    }
  });

  it("依赖 id 缺失 → blocked", () => {
    assert.equal(deriveInitialStatus(["ghost"], {}), "blocked");
  });
});

describe("computeUnblocked", () => {
  it("只解锁依赖全部 succeeded 的 blocked 任务，保持输入顺序，其他状态不动", () => {
    const tasks = [
      { id: "x", status: "succeeded" as TeamTaskStatus, depends_on: [] },
      { id: "y", status: "succeeded" as TeamTaskStatus, depends_on: [] },
      { id: "z", status: "running" as TeamTaskStatus, depends_on: [] },
      { id: "t1", status: "blocked" as TeamTaskStatus, depends_on: ["x"] },
      { id: "t2", status: "blocked" as TeamTaskStatus, depends_on: ["x", "y"] },
      { id: "t3", status: "blocked" as TeamTaskStatus, depends_on: ["x", "z"] },
      { id: "t4", status: "ready" as TeamTaskStatus, depends_on: ["x"] },
      { id: "t5", status: "blocked" as TeamTaskStatus, depends_on: [] },
    ];
    assert.deepEqual(computeUnblocked(tasks), ["t1", "t2", "t5"]);
  });
});

describe("TASK_TRANSITIONS / canTransition / assertTransition", () => {
  const expected: Record<TeamTaskStatus, TeamTaskStatus[]> = {
    pending: ["blocked", "ready", "cancelled"],
    blocked: ["ready", "cancelled"],
    ready: ["running", "blocked", "waiting", "cancelled", "succeeded"],
    running: ["succeeded", "failed", "review", "ready", "waiting", "cancelled"],
    waiting: ["ready", "running", "succeeded", "review", "failed", "cancelled"],
    paused: ["running", "ready", "cancelled"],
    review: ["succeeded", "failed", "ready", "blocked", "cancelled"],
    succeeded: ["review"], // B6：回滚合并后任务回 review
    // B4：failed 不是死胡同，裁决能送回 ready/blocked 或放弃。
    failed: ["ready", "blocked", "cancelled"],
    cancelled: [],
  };

  it("迁移表与规格逐条一致", () => {
    for (const [from, tos] of Object.entries(expected)) {
      assert.deepEqual(
        [...TASK_TRANSITIONS[from as TeamTaskStatus]],
        tos,
        `${from} 的可迁移目标不符`,
      );
    }
  });

  it("逐条验证允许与禁止（含终态、running→ready、blocked→running）", () => {
    const all = Object.keys(expected) as TeamTaskStatus[];
    for (const from of all) {
      for (const to of all) {
        assert.equal(canTransition(from, to), expected[from].includes(to), `${from} → ${to}`);
      }
    }
    assert.equal(canTransition("running", "ready"), true);
    assert.equal(canTransition("blocked", "running"), false);
    for (const to of all) assert.equal(canTransition("cancelled", to), false);
    assert.equal(canTransition("succeeded", "review"), true, "只有回滚能把成功送回 review");
  });

  it("合法迁移不抛，非法迁移抛 TEAM_INVALID_STATE", () => {
    assert.doesNotThrow(() => assertTransition("ready", "running"));
    assert.doesNotThrow(() => assertTransition("running", "ready"));
    const err = expectCode(
      () => assertTransition("blocked", "running"),
      ERROR_CODES.TEAM_INVALID_STATE,
    );
    assert.match(err.message, /blocked/);
    expectCode(() => assertTransition("succeeded", "ready"), ERROR_CODES.TEAM_INVALID_STATE);
  });
});

describe("pickNextReadyTask", () => {
  const base = {
    status: "ready" as TeamTaskStatus,
    assignee_member_id: "m1" as string | null,
    priority: 50,
    created_at: "2026-01-01T00:00:00.000Z",
  };

  it("只挑该成员的 ready 任务，priority 大者优先", () => {
    const tasks = [
      { id: "a", ...base, priority: 10 },
      { id: "b", ...base, priority: 90 },
      { id: "c", ...base, priority: 50, assignee_member_id: "m2" },
    ];
    assert.equal(pickNextReadyTask(tasks, "m1")?.id, "b");
  });

  it("同 priority 取 created_at 更早者", () => {
    const tasks = [
      { id: "a", ...base, created_at: "2026-02-01T00:00:00.000Z" },
      { id: "b", ...base, created_at: "2026-01-01T00:00:00.000Z" },
    ];
    assert.equal(pickNextReadyTask(tasks, "m1")?.id, "b");
  });

  it("同 priority 同时间按 id 升序", () => {
    const tasks = [
      { id: "b", ...base },
      { id: "a", ...base },
    ];
    assert.equal(pickNextReadyTask(tasks, "m1")?.id, "a");
  });

  it("跳过非 ready 与其他成员的任务；无候选返回 null", () => {
    const tasks = [
      { id: "a", ...base, status: "running" as TeamTaskStatus, priority: 99 },
      { id: "b", ...base, status: "blocked" as TeamTaskStatus, priority: 98 },
      { id: "c", ...base, status: "succeeded" as TeamTaskStatus, priority: 97 },
      { id: "d", ...base, assignee_member_id: "m2", priority: 96 },
      { id: "e", ...base, assignee_member_id: null, priority: 95 },
    ];
    assert.equal(pickNextReadyTask(tasks, "m1"), null);
    assert.equal(pickNextReadyTask([], "m1"), null);
  });
});

describe("nextAttemptNo / canRetry", () => {
  it("attempt_no = attempt_count + 1", () => {
    assert.equal(nextAttemptNo({ attempt_count: 0 }), 1);
    assert.equal(nextAttemptNo({ attempt_count: 2 }), 3);
  });

  it("边界：attempt_count < max_attempts 才可重试", () => {
    assert.equal(canRetry({ attempt_count: 0, max_attempts: 3 }), true);
    assert.equal(canRetry({ attempt_count: 1, max_attempts: 3 }), true);
    assert.equal(canRetry({ attempt_count: 2, max_attempts: 3 }), true);
    assert.equal(canRetry({ attempt_count: 3, max_attempts: 3 }), false);
    assert.equal(canRetry({ attempt_count: 1, max_attempts: 1 }), false);
  });
});

describe("normalizeScope / normalizeArtifacts", () => {
  it("scope：null/undefined → null；trim、去空串、去重", () => {
    assert.equal(normalizeScope(null), null);
    assert.equal(normalizeScope(undefined), null);
    assert.deepEqual(normalizeScope([" a ", "", "b", "a", "  "]), ["a", "b"]);
  });

  it("artifacts：trim kind/ref/label；undefined → []", () => {
    assert.deepEqual(normalizeArtifacts(undefined), []);
    assert.deepEqual(normalizeArtifacts([{ kind: " file ", ref: " src/a.ts ", label: " A " }]), [
      { kind: "file", ref: "src/a.ts", label: "A" },
    ]);
  });

  it("空 kind/ref 抛 TEAM_INVALID_TASK", () => {
    expectCode(
      () => normalizeArtifacts([{ kind: "  ", ref: "x" }]),
      ERROR_CODES.TEAM_INVALID_TASK,
    );
    expectCode(
      () => normalizeArtifacts([{ kind: "file", ref: "" }]),
      ERROR_CODES.TEAM_INVALID_TASK,
    );
  });
});
