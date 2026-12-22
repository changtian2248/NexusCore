// TeamService（04a）测试：团队创建/查询、成员增改、事件订阅。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { ERROR_CODES, type TeamEvent } from "@nexuscore/contracts";
import { defaultAdapters } from "../src/adapters/index.js";
import { Store } from "../src/db.js";
import { HttpError } from "../src/errors.js";
import { AdapterRegistry } from "../src/registry.js";
import { SessionRuntime } from "../src/runtime.js";
import { TeamService } from "../src/teams/service.js";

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
  const dir = mkdtempSync(join(tmpdir(), "team-svc-"));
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

async function expectCode(fn: () => Promise<unknown>, code: string, status?: number): Promise<void> {
  await assert.rejects(fn, (err: unknown) => {
    assert.ok(err instanceof HttpError, `期望 HttpError，实际 ${String(err)}`);
    assert.equal(err.code, code);
    if (status !== undefined) {
      assert.equal(err.status, status);
    }
    return true;
  });
}

async function makeParent(runtime: SessionRuntime, title = "parent"): Promise<string> {
  const session = await runtime.createSession({ harness: "mock", title });
  return session.id;
}

function threeMemberBody(parentSessionId: string) {
  return {
    name: "攻坚队",
    parent_session_id: parentSessionId,
    lead: { name: "lead", harness_id: "mock" },
    members: [
      { name: "甲", harness_id: "mock" },
      { name: "乙", harness_id: "mock" },
    ],
  };
}

describe("TeamService 04a", () => {
  it("1 createTeam 成功", async () => {
    const { store, runtime, service } = boot();
    const parent = await makeParent(runtime);
    const { team, members } = await service.createTeam(threeMemberBody(parent));

    assert.equal(team.status, "active");
    assert.equal(team.max_messages, 500);
    assert.equal(team.parent_session_id, parent);
    assert.equal(members.length, 3);
    assert.equal(team.lead_member_id, members[0]?.id);
    assert.equal(members[0]?.role, "lead");
    assert.equal(members[1]?.role, "member");
    assert.equal(members[2]?.role, "member");
    for (const m of members) {
      assert.equal(m.status, "idle");
      assert.equal(m.harness_id, "mock");
      const session = runtime.getSession(m.session_id);
      assert.equal(session.harness, "mock");
      if (m.role === "lead") {
        // B5：lead 就是父会话本人，不另开会话。
        assert.equal(m.session_id, parent);
      } else {
        assert.ok(session.title.includes("攻坚队"), `标题应含团队名: ${session.title}`);
        assert.ok(session.title.includes(m.name), `标题应含成员名: ${session.title}`);
      }
    }
    assert.equal(store.listTeamMembers(team.id).length, 3);
    store.close();
  });

  it("2 createTeam 事件与取消订阅", async () => {
    const { store, runtime, service } = boot();
    const parent = await makeParent(runtime);
    const events: TeamEvent[] = [];
    const unsubscribe = service.subscribe((e) => events.push(e));

    const { team } = await service.createTeam(threeMemberBody(parent));
    assert.deepEqual(
      events.map((e) => e.type),
      [
        "team.created",
        "team.identity_issued",
        "team.identity_issued",
        "team.identity_issued",
        "member.created",
        "member.created",
        "member.created",
      ],
    );

    const rows = store.listTeamEvents(team.id, 0, 100);
    assert.equal(rows.length, 7);
    for (let i = 1; i < rows.length; i += 1) {
      assert.ok((rows[i]?.seq ?? 0) > (rows[i - 1]?.seq ?? 0), "seq 应递增");
    }
    assert.deepEqual(
      rows.map((r) => r.type),
      events.map((e) => e.type),
    );

    unsubscribe();
    const parent2 = await makeParent(runtime, "parent2");
    await service.createTeam({ name: "二队", parent_session_id: parent2, lead: { name: "lead", harness_id: "mock" } });
    assert.equal(events.length, 7, "取消订阅后不再收到事件");
    store.close();
  });

  it("3 createTeam 参数：max_messages 与 writable_scope", async () => {
    const { store, runtime, service } = boot();
    const parent = await makeParent(runtime);
    const { team, members } = await service.createTeam({
      ...threeMemberBody(parent),
      max_messages: 42,
      members: [
        { name: "甲", harness_id: "mock", writable_scope: ["src/a", "src/b"] },
        { name: "乙", harness_id: "mock" },
      ],
    });
    assert.equal(team.max_messages, 42);
    assert.deepEqual(members[1]?.writable_scope, ["src/a", "src/b"]);
    assert.equal(members[2]?.writable_scope, null);
    store.close();
  });

  it("4 createTeam 父会话不存在", async () => {
    const { store, service } = boot();
    await expectCode(
      () => service.createTeam(threeMemberBody("ghost-session")),
      ERROR_CODES.SESSION_NOT_FOUND,
      404,
    );
    store.close();
  });

  it("5 createTeam 同父会话重复", async () => {
    const { store, runtime, service } = boot();
    const parent = await makeParent(runtime);
    await service.createTeam(threeMemberBody(parent));
    const before = runtime.listSessions().length;
    await expectCode(() => service.createTeam(threeMemberBody(parent)), ERROR_CODES.TEAM_ALREADY_ACTIVE, 409);
    assert.equal(runtime.listSessions().length, before, "不应新建成员会话");
    store.close();
  });

  it("6 createTeam 成员重名", async () => {
    const { store, runtime, service } = boot();
    const parent = await makeParent(runtime);
    const before = runtime.listSessions().length;
    await expectCode(
      () =>
        service.createTeam({
          name: "重名队",
          parent_session_id: parent,
          lead: { name: "同", harness_id: "mock" },
          members: [{ name: "同", harness_id: "mock" }],
        }),
      ERROR_CODES.VALIDATION_INVALID_REQUEST,
      400,
    );
    await expectCode(
      () =>
        service.createTeam({
          name: "重名队2",
          parent_session_id: parent,
          lead: { name: "lead", harness_id: "mock" },
          members: [
            { name: "甲", harness_id: "mock" },
            { name: "甲", harness_id: "mock" },
          ],
        }),
      ERROR_CODES.VALIDATION_INVALID_REQUEST,
      400,
    );
    assert.equal(runtime.listSessions().length, before, "不应新建任何会话");
    store.close();
  });

  it("7 createTeam harness 不可用", async () => {
    const { store, runtime, service } = boot();
    const parent = await makeParent(runtime);
    const before = runtime.listSessions().length;

    await expectCode(
      () =>
        service.createTeam({
          name: "dsh队",
          parent_session_id: parent,
          lead: { name: "lead", harness_id: "mock" },
          members: [{ name: "甲", harness_id: "dsh" }],
        }),
      ERROR_CODES.HARNESS_NOT_INSTALLED,
    );
    await expectCode(
      () =>
        service.createTeam({
          name: "ghost队",
          parent_session_id: parent,
          lead: { name: "lead", harness_id: "mock" },
          members: [{ name: "甲", harness_id: "ghost" }],
        }),
      ERROR_CODES.HARNESS_NOT_FOUND,
    );

    assert.equal(runtime.listSessions().length, before, "不应新建任何会话");
    assert.equal(store.listTeams().length, 0, "不应写入团队行");
    store.close();
  });

  it("8 listTeams / getTeamDetail", async () => {
    const { store, runtime, service } = boot();
    const parent = await makeParent(runtime);
    const other = await makeParent(runtime, "other");
    const { team } = await service.createTeam(threeMemberBody(parent));
    await service.createTeam({ name: "二队", parent_session_id: other, lead: { name: "lead", harness_id: "mock" } });

    assert.equal(service.listTeams().length, 2);
    const filtered = service.listTeams(parent);
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0]?.id, team.id);

    const detail = service.getTeamDetail(team.id);
    assert.equal(detail.team.id, team.id);
    assert.equal(detail.members.length, 3);

    assert.throws(
      () => service.getTeamDetail("ghost"),
      (err: unknown) => err instanceof HttpError && err.code === ERROR_CODES.TEAM_NOT_FOUND,
    );
    store.close();
  });

  it("9 addMember", async () => {
    const { store, runtime, service } = boot();
    const parent = await makeParent(runtime);
    const { team } = await service.createTeam(threeMemberBody(parent));

    const events: TeamEvent[] = [];
    service.subscribe((e) => events.push(e));

    const added = await service.addMember(team.id, { name: "丙", harness_id: "mock" });
    assert.equal(added.status, "idle");
    assert.equal(added.role, "member");
    assert.equal(runtime.getSession(added.session_id).harness, "mock");
    assert.deepEqual(
      events.map((e) => e.type),
      ["team.identity_issued", "member.created"],
    );

    await expectCode(
      () => service.addMember(team.id, { name: "丙", harness_id: "mock" }),
      ERROR_CODES.VALIDATION_INVALID_REQUEST,
      400,
    );
    await expectCode(
      () => service.addMember("ghost", { name: "丁", harness_id: "mock" }),
      ERROR_CODES.TEAM_NOT_FOUND,
      404,
    );
    assert.equal(store.listTeamMembers(team.id).length, 4);
    store.close();
  });

  it("10 patchMember", async () => {
    const { store, runtime, service } = boot();
    const parent = await makeParent(runtime);
    const { team, members } = await service.createTeam(threeMemberBody(parent));
    const target = members[1];
    const other = members[2];
    assert.ok(target && other);

    const events: TeamEvent[] = [];
    service.subscribe((e) => events.push(e));

    const renamed = await service.patchMember(team.id, target.id, { name: "甲改" });
    assert.equal(renamed.name, "甲改");
    assert.equal(events[0]?.type, "member.updated");

    const tuned = await service.patchMember(team.id, target.id, {
      model: "mock-pro",
      effort: "high",
      permission_mode: "plan",
    });
    const session = runtime.getSession(target.session_id);
    assert.equal(session.model, "mock-pro");
    assert.equal(session.effort, "high");
    assert.equal(session.permission_mode, "plan");
    assert.equal(tuned.model, "mock-pro");
    assert.equal(tuned.effort, "high");
    assert.equal(tuned.permission_mode, "plan");

    const scoped = await service.patchMember(team.id, target.id, { writable_scope: ["docs"] });
    assert.deepEqual(scoped.writable_scope, ["docs"]);
    const cleared = await service.patchMember(team.id, target.id, { writable_scope: null });
    assert.equal(cleared.writable_scope, null);

    await expectCode(
      () => service.patchMember(team.id, other.id, { name: "甲改" }),
      ERROR_CODES.VALIDATION_INVALID_REQUEST,
      400,
    );
    await expectCode(
      () => service.patchMember("ghost-team", target.id, { name: "x" }),
      ERROR_CODES.TEAM_NOT_FOUND,
      404,
    );
    await expectCode(
      () => service.patchMember(team.id, "ghost-member", { name: "x" }),
      ERROR_CODES.TEAM_MEMBER_NOT_FOUND,
      404,
    );
    store.close();
  });

  it("11 patchMember 更换 harness", async () => {
    const { store, runtime, service } = boot();
    const parent = await makeParent(runtime);
    const { team, members } = await service.createTeam(threeMemberBody(parent));
    const locked = members[1];
    const free = members[2];
    assert.ok(locked && free);

    await runtime.postMessage(locked.session_id, "hi");
    await expectCode(
      () => service.patchMember(team.id, locked.id, { harness_id: "dsh" }),
      ERROR_CODES.TEAM_INVALID_STATE,
      409,
    );

    await expectCode(
      () => service.patchMember(team.id, free.id, { harness_id: "dsh" }),
      ERROR_CODES.HARNESS_NOT_INSTALLED,
    );
    assert.equal(store.getTeamMember(free.id)?.harness_id, "mock");
    store.close();
  });

  it("12 assertParent", async () => {
    const { store, runtime, service } = boot();
    const parent = await makeParent(runtime);
    const { team } = await service.createTeam(threeMemberBody(parent));

    assert.equal(service.assertParent(team.id, parent).id, team.id);
    assert.throws(
      () => service.assertParent(team.id, "other-parent"),
      (err: unknown) => err instanceof HttpError && err.code === ERROR_CODES.TEAM_PARENT_MISMATCH && err.status === 403,
    );
    assert.throws(
      () => service.assertParent("ghost", parent),
      (err: unknown) => err instanceof HttpError && err.code === ERROR_CODES.TEAM_NOT_FOUND,
    );
    store.close();
  });
});

describe("TeamService 并发与失败清理", () => {
  it("13 并发 createTeam 只成功一个", async () => {
    const { store, runtime, service } = boot();
    const parent = await makeParent(runtime);
    const bodyA = { ...threeMemberBody(parent), name: "甲队" };
    const bodyB = { ...threeMemberBody(parent), name: "乙队" };

    const results = await Promise.allSettled([service.createTeam(bodyA), service.createTeam(bodyB)]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    const reason = (rejected[0] as PromiseRejectedResult).reason as HttpError;
    assert.ok(reason instanceof HttpError);
    assert.equal(reason.code, ERROR_CODES.TEAM_ALREADY_ACTIVE);

    assert.equal(service.listTeams(parent).length, 1);
    const teamId = (fulfilled[0] as PromiseFulfilledResult<{ team: { id: string } }>).value.team.id;
    const members = store.listTeamMembers(teamId);
    assert.equal(members.length, 3);
    // 普通列表只有父会话（成员不刷屏）；全量是父会话 + 两个成员会话，
    // 失败请求不留孤儿。
    assert.equal(runtime.listSessions().length, 1);
    assert.equal(runtime.listAllSessions().length, members.length);
    store.close();
  });

  it("14 会话创建中途失败时清理已建会话", async () => {
    const { store, runtime, service } = boot();
    const parent = await makeParent(runtime);
    const before = runtime.listSessions().length;

    const original = runtime.createSession.bind(runtime);
    let calls = 0;
    (runtime as unknown as { createSession: (input: unknown) => Promise<unknown> }).createSession = async (
      input: unknown,
    ) => {
      calls += 1;
      if (calls === 2) throw new Error("boom");
      return original(input as Parameters<typeof original>[0]);
    };

    await assert.rejects(() => service.createTeam(threeMemberBody(parent)), /boom/);

    assert.equal(runtime.listSessions().length, before);
    assert.equal(service.listTeams(parent).length, 0);
    assert.equal(store.activeTeamsForParent(parent).length, 0);
    store.close();
  });
});
