// M4-BE-05：并发写入隔离（worktree / copy / write-lock / shared + 合并 / 冲突 / 检查点回滚 / worker 集成）测试。
// 真实 HTTP + 临时 dataDir + mock 适配器 + 本机 git（临时仓库）；worker 关闭（手动 tick）。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { ERROR_CODES } from "@nexuscore/contracts";
import { createApp, type AppHandle } from "../src/app.js";

const TOKEN = "test-token";
const roots: string[] = [];

after(() => {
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

function git(args: string[], cwd: string): { code: number; stdout: string; stderr: string } {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true, timeout: 60_000 });
  return { code: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

function gitOk(args: string[], cwd: string): string {
  const res = git(args, cwd);
  assert.equal(res.code, 0, `git ${args.join(" ")} 失败: ${res.stderr || res.stdout}`);
  return res.stdout;
}

/** 建一个带初始提交的 git 仓库（main 即仓库根）。 */
function makeGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  assert.equal(git(["init"], dir).code, 0, "git init 失败");
  writeFileSync(join(dir, "a.txt"), "one\n", "utf8");
  assert.equal(git(["add", "-A"], dir).code, 0);
  assert.equal(
    git(["-c", "user.name=NexusCore", "-c", "user.email=nexuscore@local", "commit", "-m", "init"], dir).code,
    0,
  );
}

function makeNonGitDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "x.txt"), "one\n", "utf8");
}

interface Booted {
  app: AppHandle;
  base: string;
  root: string;
}

async function boot(): Promise<Booted> {
  const root = mkdtempSync(join(tmpdir(), "nexuscore-m4-iso-"));
  roots.push(root);
  const dir = join(root, "data");
  mkdirSync(dir, { recursive: true });
  const app = await createApp(
    { ...process.env, NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: TOKEN },
    undefined,
    { teams: { startWorker: false, worker: { backoffBaseMs: 0 } } },
  );
  const address = app.server.app.server.address();
  if (address === null || typeof address === "string") throw new Error("没绑上端口");
  return { app, base: `http://127.0.0.1:${address.port}`, root };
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

function codeOf(json: Json): string {
  return json?.error?.code ?? "";
}

async function withApp(run: (b: Booted) => Promise<void>): Promise<void> {
  const b = await boot();
  try {
    await run(b);
  } finally {
    await b.app.close();
  }
}

interface Fixture {
  teamId: string;
  leadId: string;
  leadSession: string;
}

/** lead + 成员甲（mock 适配器）；main 为工作区目录。 */
async function makeTeam(b: Booted, main: string): Promise<Fixture> {
  const parent = await api(b, "POST", "/api/v1/sessions", { body: { harness: "mock", title: "parent" } });
  assert.equal(parent.status, 201);
  const created = await api(b, "POST", "/api/v1/teams", {
    body: {
      name: "隔离队",
      parent_session_id: parent.json.session.id as string,
      lead: { name: "lead", harness_id: "mock", model: "m-lead" },
      members: [{ name: "甲", harness_id: "mock", model: "m-jia" }],
    },
  });
  assert.equal(created.status, 201);
  const members = created.json.members as Json[];
  const leadId = members[0].id as string;
  const leadRow = b.app.store.getTeamMember(leadId);
  assert.ok(leadRow, "lead 成员应存在");
  b.app.store.updateSession(leadRow.session_id, { workspace_path: main });
  // B6/B7：默认不自动合并了（验收过的等批准）；这组老测试验引擎本身，明着开。
  b.app.dispatch.patchPolicy(created.json.team.id as string, { auto_merge: true });
  return { teamId: created.json.team.id as string, leadId, leadSession: leadRow.session_id };
}

/** M3 兼容：不设置 workspace_path 的老团队 / UI 团队（lead 与成员的会话工作区均为 null）。 */
async function makeTeamNoWorkspace(b: Booted): Promise<Fixture> {
  const parent = await api(b, "POST", "/api/v1/sessions", { body: { harness: "mock", title: "parent" } });
  assert.equal(parent.status, 201);
  const created = await api(b, "POST", "/api/v1/teams", {
    body: {
      name: "老团队",
      parent_session_id: parent.json.session.id as string,
      lead: { name: "lead", harness_id: "mock", model: "m-lead" },
      members: [{ name: "甲", harness_id: "mock", model: "m-jia" }],
    },
  });
  assert.equal(created.status, 201);
  const members = created.json.members as Json[];
  const leadId = members[0].id as string;
  const leadRow = b.app.store.getTeamMember(leadId);
  assert.ok(leadRow, "lead 成员应存在");
  for (const m of members) {
    const row = b.app.store.getTeamMember(m.id as string);
    assert.ok(row, "成员应存在");
    assert.equal(b.app.runtime.getSession(row.session_id).workspace_path ?? null, null);
  }
  return { teamId: created.json.team.id as string, leadId, leadSession: leadRow.session_id };
}

async function makeTask(
  b: Booted,
  teamId: string,
  body: Record<string, unknown>,
): Promise<string> {
  const res = await api(b, "POST", `/api/v1/teams/${teamId}/tasks`, { body });
  assert.equal(res.status, 201);
  return res.json.task.id as string;
}

async function teamEvents(b: Booted, teamId: string): Promise<Json[]> {
  const res = await api(b, "GET", `/api/v1/teams/${teamId}/events?limit=1000`);
  assert.equal(res.status, 200);
  return res.json.events as Json[];
}

async function waitTurnDone(b: Booted, sessionId: string): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    const turn = b.app.store.latestTurn(sessionId);
    if (turn !== undefined && turn.status !== "running") return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("轮次迟迟未结束");
}

function sessionWorkspace(b: Booted, sessionId: string): string | null {
  return b.app.runtime.getSession(sessionId).workspace_path ?? null;
}

describe("M4-BE-05 并发写入隔离", () => {
  it("1. worktree 准备与合并（真实 git）", { timeout: 120_000 }, async () => {
    await withApp(async (b) => {
      const main = join(b.root, "main");
      makeGitRepo(main);
      const f = await makeTeam(b, main);
      const taskId = await makeTask(b, f.teamId, {
        title: "改名任务",
        description: "普通可写任务",
        assignee_member_id: f.leadId,
      });

      const prepared = await b.app.isolation.prepare({
        teamId: f.teamId,
        taskId,
        memberId: f.leadId,
        attemptNo: 1,
      });
      assert.equal(prepared.ok, true);
      if (!prepared.ok) return;
      assert.equal(prepared.isolation.mode, "worktree");
      const isolated = prepared.isolation.isolated_workspace as string;
      assert.ok(isolated && existsSync(isolated), "隔离目录应存在");
      assert.equal(sessionWorkspace(b, f.leadSession), isolated, "会话应切到隔离目录");
      assert.ok((prepared.isolation.branch ?? "").startsWith("nexuscore/"));
      assert.ok(gitOk(["branch", "--list", "nexuscore/*"], main).includes(prepared.isolation.branch as string));

      // 隔离目录内改动不影响 main。
      writeFileSync(join(isolated, "new.txt"), "new\n", "utf8");
      assert.equal(existsSync(join(main, "new.txt")), false);
      writeFileSync(join(isolated, "a.txt"), "two\n", "utf8");

      const done = await b.app.isolation.finalize({
        isolationId: prepared.isolation.id,
        outcome: "succeeded",
        taskTitle: "改名任务",
      });
      assert.equal(done.isolation.status, "merged");
      assert.equal(readFileSync(join(main, "a.txt"), "utf8").trim(), "two");
      assert.equal(existsSync(join(main, "new.txt")), true);
      assert.equal(sessionWorkspace(b, f.leadSession), main, "会话应恢复为主工作区");

      const list = await api(b, "GET", `/api/v1/teams/${f.teamId}/tasks/${taskId}/isolations`);
      assert.equal(list.status, 200);
      assert.ok((list.json.isolations as Json[]).some((i) => i.id === prepared.isolation.id));
      const types = (await teamEvents(b, f.teamId)).map((e) => e.type as string);
      assert.ok(types.includes("isolation.created"));
      assert.ok(types.includes("isolation.merged"));
    });
  });

  it("2. worktree 冲突：主工作区分叉 → conflict 且不半合并", { timeout: 120_000 }, async () => {
    await withApp(async (b) => {
      const main = join(b.root, "main");
      makeGitRepo(main);
      const f = await makeTeam(b, main);
      const taskId = await makeTask(b, f.teamId, {
        title: "冲突任务",
        description: "会与主工作区冲突",
        assignee_member_id: f.leadId,
      });
      const prepared = await b.app.isolation.prepare({
        teamId: f.teamId,
        taskId,
        memberId: f.leadId,
        attemptNo: 1,
      });
      assert.equal(prepared.ok, true);
      if (!prepared.ok) return;
      const isolated = prepared.isolation.isolated_workspace as string;
      writeFileSync(join(isolated, "a.txt"), "X\n", "utf8");
      // 主工作区另一次提交制造分叉。
      writeFileSync(join(main, "a.txt"), "Y\n", "utf8");
      gitOk(["add", "-A"], main);
      gitOk(["-c", "user.name=NexusCore", "-c", "user.email=nexuscore@local", "commit", "-m", "main change"], main);

      const done = await b.app.isolation.finalize({
        isolationId: prepared.isolation.id,
        outcome: "succeeded",
        taskTitle: "冲突任务",
      });
      assert.equal(done.isolation.status, "conflict");
      assert.ok(done.isolation.conflict_files.includes("a.txt"));
      assert.ok((done.isolation.merge_error ?? "").length > 0);
      assert.equal(readFileSync(join(main, "a.txt"), "utf8").trim(), "Y");
      assert.equal(gitOk(["status", "--porcelain"], main).trim(), "", "合并应已 abort，主工作区干净");
      const types = (await teamEvents(b, f.teamId)).map((e) => e.type as string);
      assert.ok(types.includes("isolation.conflict"));
    });
  });

  it("3. 非 Git 工作区自动 copy 并合并", { timeout: 120_000 }, async () => {
    await withApp(async (b) => {
      const main = join(b.root, "main");
      makeNonGitDir(main);
      const f = await makeTeam(b, main);
      const taskId = await makeTask(b, f.teamId, {
        title: "副本任务",
        description: "非 git 工作区",
        assignee_member_id: f.leadId,
      });
      const prepared = await b.app.isolation.prepare({
        teamId: f.teamId,
        taskId,
        memberId: f.leadId,
        attemptNo: 1,
      });
      assert.equal(prepared.ok, true);
      if (!prepared.ok) return;
      assert.equal(prepared.isolation.mode, "copy");
      const isolated = prepared.isolation.isolated_workspace as string;
      assert.ok(existsSync(isolated));
      assert.equal(existsSync(join(isolated, ".git")), false);

      writeFileSync(join(isolated, "x.txt"), "two\n", "utf8");
      writeFileSync(join(isolated, "y.txt"), "new\n", "utf8");
      const done = await b.app.isolation.finalize({
        isolationId: prepared.isolation.id,
        outcome: "succeeded",
        taskTitle: "副本任务",
      });
      assert.equal(done.isolation.status, "merged");
      assert.equal(readFileSync(join(main, "x.txt"), "utf8").trim(), "two");
      assert.equal(existsSync(join(main, "y.txt")), true);
      assert.equal(sessionWorkspace(b, f.leadSession), main);
    });
  });

  it("4. copy 冲突：主工作区被他人改动 → conflict 且不覆盖", { timeout: 120_000 }, async () => {
    await withApp(async (b) => {
      const main = join(b.root, "main");
      makeNonGitDir(main);
      const f = await makeTeam(b, main);
      const taskId = await makeTask(b, f.teamId, {
        title: "副本冲突",
        description: "非 git 工作区",
        assignee_member_id: f.leadId,
      });
      const prepared = await b.app.isolation.prepare({
        teamId: f.teamId,
        taskId,
        memberId: f.leadId,
        attemptNo: 1,
      });
      assert.equal(prepared.ok, true);
      if (!prepared.ok) return;
      const isolated = prepared.isolation.isolated_workspace as string;
      writeFileSync(join(isolated, "x.txt"), "two\n", "utf8");
      writeFileSync(join(main, "x.txt"), "external\n", "utf8");

      const done = await b.app.isolation.finalize({
        isolationId: prepared.isolation.id,
        outcome: "succeeded",
        taskTitle: "副本冲突",
      });
      assert.equal(done.isolation.status, "conflict");
      assert.ok(done.isolation.conflict_files.includes("x.txt"));
      assert.equal(readFileSync(join(main, "x.txt"), "utf8").trim(), "external");
    });
  });

  it("5. write-lock 互斥与只读快照", { timeout: 120_000 }, async () => {
    await withApp(async (b) => {
      const main = join(b.root, "main");
      makeNonGitDir(main);
      const f = await makeTeam(b, main);
      const policy = await api(b, "PATCH", `/api/v1/teams/${f.teamId}/policy`, {
        body: { isolation_mode: "write-lock" },
      });
      assert.equal(policy.status, 200);

      const taskA = await makeTask(b, f.teamId, {
        title: "写任务 A",
        description: "持锁",
        assignee_member_id: f.leadId,
      });
      const taskB = await makeTask(b, f.teamId, {
        title: "写任务 B",
        description: "等锁",
        assignee_member_id: f.leadId,
      });
      const a = await b.app.isolation.prepare({ teamId: f.teamId, taskId: taskA, memberId: f.leadId, attemptNo: 1 });
      assert.equal(a.ok, true);
      if (!a.ok) return;
      assert.equal(a.isolation.mode, "write-lock");

      const blocked = await b.app.isolation.prepare({
        teamId: f.teamId,
        taskId: taskB,
        memberId: f.leadId,
        attemptNo: 1,
      });
      assert.equal(blocked.ok, false);
      if (blocked.ok) return;
      assert.equal(blocked.code, "write_locked");

      await b.app.isolation.finalize({ isolationId: a.isolation.id, outcome: "cancelled" });
      const b2 = await b.app.isolation.prepare({
        teamId: f.teamId,
        taskId: taskB,
        memberId: f.leadId,
        attemptNo: 1,
      });
      assert.equal(b2.ok, true);

      // B6：只读任务拿固定快照，不再是正在变化的主工作区。
      const readOnlyTask = await makeTask(b, f.teamId, {
        title: "只读任务",
        description: "只读",
        assignee_member_id: f.leadId,
        writable_scope: [],
      });
      const ro = await b.app.isolation.prepare({
        teamId: f.teamId,
        taskId: readOnlyTask,
        memberId: f.leadId,
        attemptNo: 1,
      });
      assert.equal(ro.ok, true);
      if (!ro.ok) return;
      assert.equal(ro.isolation.mode, "snapshot");
      assert.notEqual(ro.workspacePath, main);
      assert.equal(sessionWorkspace(b, f.leadSession), ro.workspacePath);
    });
  });

  it("6. 显式 worktree 在非 Git 工作区失败且不留记录", { timeout: 120_000 }, async () => {
    await withApp(async (b) => {
      const main = join(b.root, "main");
      makeNonGitDir(main);
      const f = await makeTeam(b, main);
      const policy = await api(b, "PATCH", `/api/v1/teams/${f.teamId}/policy`, {
        body: { isolation_mode: "worktree" },
      });
      assert.equal(policy.status, 200);
      const taskId = await makeTask(b, f.teamId, {
        title: "worktree 任务",
        description: "非 git",
        assignee_member_id: f.leadId,
      });
      const res = await b.app.isolation.prepare({
        teamId: f.teamId,
        taskId,
        memberId: f.leadId,
        attemptNo: 1,
      });
      assert.equal(res.ok, false);
      if (res.ok) return;
      assert.equal(res.code, "isolation_unavailable");
      assert.equal(b.app.store.listTaskIsolations(taskId).length, 0);
    });
  });

  it("7. 检查点回滚 + 合并后被改动时拒绝", { timeout: 120_000 }, async () => {
    await withApp(async (b) => {
      const main = join(b.root, "main");
      makeGitRepo(main);
      const f = await makeTeam(b, main);
      const taskId = await makeTask(b, f.teamId, {
        title: "回滚任务",
        description: "合并后回滚",
        assignee_member_id: f.leadId,
      });
      const prepared = await b.app.isolation.prepare({
        teamId: f.teamId,
        taskId,
        memberId: f.leadId,
        attemptNo: 1,
      });
      assert.equal(prepared.ok, true);
      if (!prepared.ok) return;
      const isolated = prepared.isolation.isolated_workspace as string;
      writeFileSync(join(isolated, "a.txt"), "two\n", "utf8");
      writeFileSync(join(isolated, "new.txt"), "new\n", "utf8");
      const done = await b.app.isolation.finalize({
        isolationId: prepared.isolation.id,
        outcome: "succeeded",
        taskTitle: "回滚任务",
      });
      assert.equal(done.isolation.status, "merged");

      const rolled = await api(b, "POST", `/api/v1/teams/${f.teamId}/tasks/${taskId}/rollback`, {
        body: { isolation_id: prepared.isolation.id },
      });
      assert.equal(rolled.status, 200);
      const files = rolled.json.rolled_back_files as string[];
      assert.ok(files.includes("a.txt"));
      assert.ok(files.includes("new.txt"));
      assert.equal(readFileSync(join(main, "a.txt"), "utf8").trim(), "one");
      assert.equal(existsSync(join(main, "new.txt")), false);
      const types = (await teamEvents(b, f.teamId)).map((e) => e.type as string);
      assert.ok(types.includes("isolation.rolled_back"));

      // 合并后主工作区又被改动 → 409 冲突，不改文件。
      writeFileSync(join(main, "a.txt"), "user edit\n", "utf8");
      writeFileSync(join(main, "new.txt"), "user new\n", "utf8");
      const again = await api(b, "POST", `/api/v1/teams/${f.teamId}/tasks/${taskId}/rollback`, {
        body: { isolation_id: prepared.isolation.id },
      });
      assert.equal(again.status, 409);
      // B6：回滚过的就是 rolled_back，不再装成 merged 让它被回滚第二次。
      assert.equal(codeOf(again.json), ERROR_CODES.ISOLATION_INVALID_STATE);
      assert.equal(readFileSync(join(main, "a.txt"), "utf8").trim(), "user edit");
      assert.equal(readFileSync(join(main, "new.txt"), "utf8").trim(), "user new");
    });
  });

  it("8. worker 集成：worktree 隔离 → 任务成功 → 合并并还原会话", { timeout: 120_000 }, async () => {
    await withApp(async (b) => {
      const main = join(b.root, "main");
      makeGitRepo(main);
      const f = await makeTeam(b, main);
      const taskId = await makeTask(b, f.teamId, {
        title: "worker 任务",
        description: "普通任务描述",
        assignee_member_id: f.leadId,
      });

      await b.app.worker.tick();
      const member = b.app.store.getTeamMember(f.leadId);
      assert.equal(member?.status, "running");
      const attempts = b.app.store.listTeamAttempts(taskId);
      assert.equal(attempts.length, 1);
      const attempt = attempts[0];
      assert.ok(attempt, "attempt 应存在");
      const isolationId = attempt.isolation_id as string;
      assert.ok(isolationId, "attempt 应带 isolation_id");
      const isolation = b.app.store.getTaskIsolation(isolationId);
      assert.equal(isolation?.mode, "worktree");
      assert.equal(isolation?.status, "active");

      await waitTurnDone(b, f.leadSession);
      await b.app.worker.tick();
      const task = b.app.store.getTeamTask(taskId);
      assert.equal(task?.status, "succeeded");
      const latest = b.app.store.getTaskIsolation(isolationId);
      assert.equal(latest?.status, "merged");
      assert.equal(sessionWorkspace(b, f.leadSession), main);
      const types = (await teamEvents(b, f.teamId)).map((e) => e.type as string);
      assert.ok(types.includes("isolation.created"));
      assert.ok(types.includes("isolation.merged"));
    });
  });

  it("9. 错误与鉴权：ghost 404 / 无可合并 409 / 无 Bearer 401", { timeout: 120_000 }, async () => {
    await withApp(async (b) => {
      const main = join(b.root, "main");
      makeNonGitDir(main);
      const f = await makeTeam(b, main);
      const taskId = await makeTask(b, f.teamId, {
        title: "空任务",
        description: "无隔离",
        assignee_member_id: f.leadId,
      });

      const ghostTeam = await api(b, "GET", `/api/v1/teams/ghost/tasks/${taskId}/isolations`);
      assert.equal(ghostTeam.status, 404);
      assert.equal(codeOf(ghostTeam.json), ERROR_CODES.TEAM_NOT_FOUND);

      const ghostTask = await api(b, "GET", `/api/v1/teams/${f.teamId}/tasks/ghost/isolations`);
      assert.equal(ghostTask.status, 404);
      assert.equal(codeOf(ghostTask.json), ERROR_CODES.TEAM_TASK_NOT_FOUND);

      const merge = await api(b, "POST", `/api/v1/teams/${f.teamId}/tasks/${taskId}/merge`, { body: {} });
      assert.equal(merge.status, 409);
      assert.equal(codeOf(merge.json), ERROR_CODES.ISOLATION_INVALID_STATE);

      const rollback = await api(b, "POST", `/api/v1/teams/${f.teamId}/tasks/${taskId}/rollback`, { body: {} });
      assert.equal(rollback.status, 409);
      assert.equal(codeOf(rollback.json), ERROR_CODES.ISOLATION_INVALID_STATE);

      const noAuth = await api(b, "GET", `/api/v1/teams/${f.teamId}/tasks/${taskId}/isolations`, { token: null });
      assert.equal(noAuth.status, 401);
    });
  });

  it("10. 无工作区团队：讨论记 none，文件任务拦下", { timeout: 120_000 }, async () => {
    await withApp(async (b) => {
      const f = await makeTeamNoWorkspace(b);
      const policy = await api(b, "GET", `/api/v1/teams/${f.teamId}/policy`);
      assert.equal(policy.status, 200);
      assert.equal((policy.json.policy as Json).isolation_mode, "auto");

      const taskId = await makeTask(b, f.teamId, {
        title: "老团队任务",
        description: "M3 兼容：没有工作区也能跑",
        assignee_member_id: f.leadId,
      });

      const prepared = await b.app.isolation.prepare({
        teamId: f.teamId,
        taskId,
        memberId: f.leadId,
        attemptNo: 1,
      });
      assert.equal(prepared.ok, true);
      assert.ok(prepared.ok);
      const isolation = prepared.isolation;
      assert.equal(isolation.mode, "none", "B6：明着没有隔离，不拿 shared 冒充");
      assert.equal(isolation.main_workspace, "");
      assert.equal(isolation.isolated_workspace, null);
      assert.equal(isolation.branch, null);
      assert.equal(isolation.status, "active");
      assert.equal(prepared.workspacePath, "");
      assert.equal(sessionWorkspace(b, f.leadSession), null);

      const listed = await api(b, "GET", `/api/v1/teams/${f.teamId}/tasks/${taskId}/isolations`);
      assert.equal(listed.status, 200);
      const rows = listed.json.isolations as Json[];
      assert.equal(rows.length, 1);
      assert.equal(rows[0].id, isolation.id);
      assert.ok((await teamEvents(b, f.teamId)).some((e) => e.type === "isolation.created"));

      const finalized = await b.app.isolation.finalize({
        isolationId: isolation.id,
        outcome: "succeeded",
        taskTitle: "老团队任务",
      });
      assert.equal(finalized.isolation.status, "merged");
      assert.equal(finalized.restored, true);
      assert.ok((await teamEvents(b, f.teamId)).some((e) => e.type === "isolation.merged"));
      assert.equal(sessionWorkspace(b, f.leadSession), null);

      const remerge = await api(b, "POST", `/api/v1/teams/${f.teamId}/tasks/${taskId}/merge`, { body: {} });
      assert.equal(remerge.status, 409);
      assert.equal(codeOf(remerge.json), ERROR_CODES.ISOLATION_INVALID_STATE);

      // B6：声明了文件工作的任务直接拦下。
      const fileTask = await makeTask(b, f.teamId, {
        title: "改文件", description: "改 src", assignee_member_id: f.leadId, writable_scope: ["src"],
      });
      const blocked = await b.app.isolation.prepare({ teamId: f.teamId, taskId: fileTask, memberId: f.leadId, attemptNo: 1 });
      assert.equal(blocked.ok, false);

      // 失败路径：另一任务 prepare → finalize(failed) → discarded。
      const taskId2 = await makeTask(b, f.teamId, {
        title: "老团队失败任务",
        description: "失败收尾",
        assignee_member_id: f.leadId,
      });
      const prepared2 = await b.app.isolation.prepare({
        teamId: f.teamId,
        taskId: taskId2,
        memberId: f.leadId,
        attemptNo: 1,
      });
      assert.ok(prepared2.ok);
      const finalized2 = await b.app.isolation.finalize({
        isolationId: prepared2.isolation.id,
        outcome: "failed",
      });
      assert.equal(finalized2.isolation.status, "discarded");
    });
  });

  it("11. 无工作区团队 worker 端到端（mock）", { timeout: 120_000 }, async () => {
    await withApp(async (b) => {
      const f = await makeTeamNoWorkspace(b);
      const taskId = await makeTask(b, f.teamId, {
        title: "worker 老团队任务",
        description: "M3 兼容：无工作区直接跑",
        assignee_member_id: f.leadId,
      });

      await b.app.worker.tick();
      const member = b.app.store.getTeamMember(f.leadId);
      assert.equal(member?.status, "running");
      const attempts = b.app.store.listTeamAttempts(taskId);
      assert.equal(attempts.length, 1);
      const attempt = attempts[0];
      assert.ok(attempt, "attempt 应存在");
      const isolationId = attempt.isolation_id as string;
      assert.ok(isolationId, "attempt 应带 isolation_id");
      const isolation = b.app.store.getTaskIsolation(isolationId);
      assert.equal(isolation?.mode, "none");
      assert.equal(isolation?.status, "active");
      assert.equal(b.app.store.getTeamTask(taskId)?.status, "running");
      assert.ok(!(await teamEvents(b, f.teamId)).some((e) => e.type === "dispatch.blocked"));

      await waitTurnDone(b, f.leadSession);
      await b.app.worker.tick();
      const task = b.app.store.getTeamTask(taskId);
      assert.equal(task?.status, "succeeded");
      assert.ok(task?.gate_json, "B7：过了验收门才算成功");
      assert.equal(b.app.store.getTaskIsolation(isolationId)?.status, "merged");
      assert.equal(sessionWorkspace(b, f.leadSession), null);
      const types = (await teamEvents(b, f.teamId)).map((e) => e.type as string);
      assert.ok(types.includes("isolation.created"));
      assert.ok(types.includes("isolation.merged"));
    });
  });
});
