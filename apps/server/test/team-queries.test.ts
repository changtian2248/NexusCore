// TeamService 查询补充（04d）测试：执行尝试列表 / 团队事件分页。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { ERROR_CODES, teamAttemptSchema } from "@nexuscore/contracts";
import { defaultAdapters } from "../src/adapters/index.js";
import { Store, type TeamAttemptRow } from "../src/db.js";
import { HttpError } from "../src/errors.js";
import { AdapterRegistry } from "../src/registry.js";
import { SessionRuntime } from "../src/runtime.js";
import { TeamService, teamEventView } from "../src/teams/service.js";

const roots: string[] = [];

after(() => {
  for (const dir of roots) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 临时目录被占用时不让清理拖垮整组。
    }
  }
});

interface Boot {
  dir: string;
  store: Store;
  runtime: SessionRuntime;
  service: TeamService;
}

function boot(): Boot {
  const dir = mkdtempSync(join(tmpdir(), "team-q-"));
  roots.push(dir);
  const store = new Store(dir);
  const registry = new AdapterRegistry();
  for (const adapter of defaultAdapters(dir)) {
    registry.register(adapter);
  }
  const runtime = new SessionRuntime(store, registry);
  const service = new TeamService({ store, dataDir: dir, runtime });
  return { dir, store, runtime, service };
}

function expectCode(fn: () => unknown, code: string): void {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof HttpError, `期望 HttpError，实际 ${String(err)}`);
    assert.equal(err.code, code);
    return true;
  });
}

async function makeTeam(booted: Boot, name = "攻坚队") {
  const parent = await booted.runtime.createSession({ harness: "mock", title: `${name}-parent` });
  const created = await booted.service.createTeam({
    name,
    parent_session_id: parent.id,
    lead: { name: "lead", harness_id: "mock" },
    members: [{ name: "甲", harness_id: "mock" }],
  });
  return created;
}

function attemptRow(over: Partial<TeamAttemptRow> & Pick<TeamAttemptRow, "id" | "task_id" | "member_id" | "team_id" | "attempt_no">): TeamAttemptRow {
  return {
    status: "queued",
    session_id: "sess-1",
    turn_id: null,
    error_json: null,
    usage_json: null,
    result_text: null,
    created_at: "2026-01-01T00:00:00.000Z",
    started_at: null,
    ended_at: null,
    ...over,
  };
}

describe("TeamService.listAttempts", () => {
  it("按 attempt_no 升序返回，error/usage 由 *_json 解析", async () => {
    const booted = boot();
    const { team, members } = await makeTeam(booted);
    const member = members[1] as { id: string };
    const task = booted.service.createTask(team.id, { title: "任务", description: "描述" });

    booted.store.insertTeamAttempt(
      attemptRow({
        id: "a2",
        task_id: task.id,
        member_id: member.id,
        team_id: team.id,
        attempt_no: 2,
        status: "succeeded",
        usage_json: JSON.stringify({
          input_tokens: 1,
          output_tokens: 2,
          cache_read_tokens: null,
          cache_write_tokens: null,
          reasoning_tokens: null,
          total_tokens: 3,
          source: "provider",
          final: true,
        }),
        result_text: "done",
      }),
    );
    booted.store.insertTeamAttempt(
      attemptRow({
        id: "a1",
        task_id: task.id,
        member_id: member.id,
        team_id: team.id,
        attempt_no: 1,
        status: "failed",
        error_json: JSON.stringify({ code: "TURN_FAILED", message: "boom", hint: null }),
      }),
    );

    const attempts = booted.service.listAttempts(team.id, task.id);
    assert.equal(attempts.length, 2);
    assert.deepEqual(
      attempts.map((a) => a.attempt_no),
      [1, 2],
    );

    const first = attempts[0] as (typeof attempts)[number];
    assert.deepEqual(first.error, { code: "TURN_FAILED", message: "boom", hint: null });
    assert.equal(first.usage, null);
    assert.equal(first.result_text, null);
    assert.ok(teamAttemptSchema.safeParse(first).success);

    const second = attempts[1] as (typeof attempts)[number];
    assert.equal(second.error, null);
    assert.equal(typeof second.usage, "object");
    assert.equal(second.result_text, "done");
    assert.ok(teamAttemptSchema.safeParse(second).success);
  });

  it("边界：无尝试返回空数组；幽灵团队/任务/跨团队任务抛错", async () => {
    const booted = boot();
    const { team } = await makeTeam(booted);
    const task = booted.service.createTask(team.id, { title: "任务", description: "描述" });
    assert.deepEqual(booted.service.listAttempts(team.id, task.id), []);

    expectCode(() => booted.service.listAttempts("ghost-team", task.id), ERROR_CODES.TEAM_NOT_FOUND);
    expectCode(() => booted.service.listAttempts(team.id, "ghost-task"), ERROR_CODES.TEAM_TASK_NOT_FOUND);

    const other = await makeTeam(booted, "另一队");
    const otherTask = booted.service.createTask(other.team.id, { title: "任务2", description: "描述2" });
    expectCode(
      () => booted.service.listAttempts(team.id, otherTask.id),
      ERROR_CODES.TEAM_TASK_NOT_FOUND,
    );
  });
});

describe("TeamService.listEvents", () => {
  it("基础：全量事件按 seq 升序，last_seq === head_seq，has_more 为 false", async () => {
    const booted = boot();
    const { team } = await makeTeam(booted);
    booted.service.createTask(team.id, { title: "任务", description: "描述" });

    const page = booted.service.listEvents(team.id, 0, 100);
    assert.ok(page.events.length >= 4, `事件数不足：${page.events.length}`);
    for (let i = 1; i < page.events.length; i += 1) {
      assert.ok((page.events[i] as { seq: number }).seq > (page.events[i - 1] as { seq: number }).seq);
    }
    const head = page.events[0] as (typeof page.events)[number];
    assert.equal(head.type, "team.created");
    assert.equal((head.data.team as { id: string }).id, team.id);
    const tail = page.events[page.events.length - 1] as (typeof page.events)[number];
    assert.equal(page.last_seq, tail.seq);
    assert.equal(page.head_seq, tail.seq);
    assert.equal(page.has_more, false);
  });

  it("分页：limit 截断、续取不重复、取空后 last_seq 回落到 afterSeq", async () => {
    const booted = boot();
    const { team } = await makeTeam(booted);
    booted.service.createTask(team.id, { title: "任务", description: "描述" });

    const first = booted.service.listEvents(team.id, 0, 2);
    assert.equal(first.events.length, 2);
    assert.equal(first.has_more, true);
    assert.equal(first.last_seq, (first.events[1] as { seq: number }).seq);

    const rest = booted.service.listEvents(team.id, first.last_seq, 100);
    assert.ok(rest.events.length >= 2);
    const firstSeq = (rest.events[0] as { seq: number }).seq;
    assert.ok(firstSeq > first.last_seq);
    assert.equal(rest.has_more, false);

    const empty = booted.service.listEvents(team.id, rest.last_seq, 100);
    assert.deepEqual(empty.events, []);
    assert.equal(empty.has_more, false);
    assert.equal(empty.last_seq, rest.last_seq);
  });

  it("越界：afterSeq 大于 head_seq 时返回空页但 head_seq 仍为真实最大 seq", async () => {
    const booted = boot();
    const { team } = await makeTeam(booted);
    const all = booted.service.listEvents(team.id, 0, 100);
    const after = all.head_seq + 100;

    const page = booted.service.listEvents(team.id, after, 100);
    assert.deepEqual(page.events, []);
    assert.equal(page.last_seq, after);
    assert.equal(page.head_seq, all.head_seq);
    assert.equal(page.has_more, false);
  });

  it("幽灵团队抛 TEAM_NOT_FOUND；坏 data_json 降级为 {}", async () => {
    const booted = boot();
    const { team } = await makeTeam(booted);
    expectCode(() => booted.service.listEvents("ghost-team", 0, 100), ERROR_CODES.TEAM_NOT_FOUND);

    const bad = booted.store.appendTeamEvent({
      team_id: team.id,
      ts: "2026-01-01T00:00:00.000Z",
      type: "team.created",
      data_json: "not-json",
    });
    const view = teamEventView(bad);
    assert.deepEqual(view.data, {});
    assert.equal(view.seq, bad.seq);
  });
});
