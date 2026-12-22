// B6/B7 验收：脚本化执行器真走工具桥，隔离是真 git worktree/副本，
// 验收命令是真进程。脚本化只验 NexusCore 自己的语义；真模型证据在
// docs/evidence/b67/，不拿假执行器冒充真实链路。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  ADAPTER_PROTOCOL_VERSION,
  type AdapterEvent, type AdapterRun, type AdapterRunInput,
  type HarnessAdapter, type HarnessDescriptor,
} from "@nexuscore/contracts";
import { createApp, type AppHandle } from "../src/app.js";
import { intersectScopes, scopeCovers } from "../src/isolation/scope.js";
import { capEventData } from "../src/runtime.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
const roots: string[] = [];
const booted: AppHandle[] = [];
after(async () => {
  for (const app of booted) await app.close().catch(() => undefined);
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

type Script = (input: AdapterRunInput, call: (name: string, args: Json) => Promise<Json>) => Promise<string>;

class ScriptedAdapter implements HarnessAdapter {
  readonly protocol_version = ADAPTER_PROTOCOL_VERSION;
  readonly tool_channel = "mcp_stdio" as const;
  script: Script = async () => "收到";
  prompts: string[] = [];
  constructor(readonly id = "scripted") {}
  async describe(): Promise<HarnessDescriptor> {
    return {
      id: this.id, name: this.id, description: "脚本化", installed: true, version: "1",
      auth_state: "configured", availability: "ready", unavailable_reason: null,
      capabilities: { streaming: true, resume: true, cancel: true, models: true, slots: false, profiles: false, permission_modes: [], efforts: [] },
      models: [],
    };
  }
  run(input: AdapterRunInput): AdapterRun {
    const script = this.script;
    this.prompts.push(input.text);
    const events = (async function* (): AsyncGenerator<AdapterEvent> {
      yield { type: "harness.session", data: { harness_session_id: `native-${input.session_id}` } };
      const call = async (name: string, args: Json): Promise<Json> => {
        if (!input.tool_channel) throw new Error("这轮没有工具桥");
        const cfg = JSON.parse(readFileSync(input.tool_channel.bridge_config_file, "utf8")) as { endpoint: string; capability: string };
        const res = await fetch(`${cfg.endpoint}/tools/call`, {
          method: "POST",
          headers: { authorization: `Bearer ${cfg.capability}`, "content-type": "application/json" },
          body: JSON.stringify({ name, arguments: args }),
        });
        const body = (await res.json()) as Json;
        if (res.status !== 200) throw new Error(`${name} ${res.status}: ${JSON.stringify(body)}`);
        return body.result;
      };
      const text = await script(input, call);
      if (text !== "") yield { type: "item.text.delta", data: { item_id: `${input.turn_id}:t`, delta: text } };
      yield { type: "usage", data: { usage: { input_tokens: 100, output_tokens: 20, cache_read_tokens: null, cache_write_tokens: null, reasoning_tokens: null, total_tokens: 120, source: "provider", final: true } } };
    })();
    return { events, cancel: async () => undefined };
  }
}

function git(args: string[], cwd: string) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 60_000 });
  return { code: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}
function makeRepo(dir: string): void {
  mkdirSync(join(dir, "src"), { recursive: true });
  assert.equal(git(["init", "-q"], dir).code, 0);
  writeFileSync(join(dir, "src", "calc.js"), "export const add = (a, b) => a - b;\n");
  writeFileSync(join(dir, "test.mjs"),
    'import { add } from "./src/calc.js";\nif (add(2, 3) !== 5) { console.error("add(2,3) =", add(2, 3), "期望 5"); process.exit(1); }\nconsole.log("calc ok");\n');
  writeFileSync(join(dir, "README.md"), "# demo\n");
  git(["add", "-A"], dir);
  assert.equal(git(["-c", "user.name=T", "-c", "user.email=t@local", "commit", "-qm", "init"], dir).code, 0);
}

async function boot() {
  const dir = mkdtempSync(join(tmpdir(), "nexuscore-b67-"));
  roots.push(dir);
  const adapter = new ScriptedAdapter();
  const app = await createApp(
    { NEXUSCORE_DATA_DIR: join(dir, "data"), NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: "b67" },
    [adapter],
    { teams: { startWorker: false, worker: { backoffBaseMs: 0 } }, missions: { startWorker: false }, nxmAutomation: { startWorker: false } },
  );
  booted.push(app);
  return { app, adapter, dir };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function pump(app: AppHandle, until: () => boolean, max = 80): Promise<void> {
  for (let i = 0; i < max; i += 1) {
    await app.worker.tick();
    if (until()) return;
    await sleep(25);
  }
  throw new Error("pump 到上限还没到目标状态");
}

async function makeTeam(app: AppHandle, repo: string | null, members: Array<string | Json> = ["甲", "乙"]) {
  const parent = await app.runtime.createSession({
    harness: "scripted", title: "主", ...(repo ? { workspace_path: repo } : {}),
  });
  const created = await app.teams.createTeam({
    name: "验收队", parent_session_id: parent.id,
    lead: { name: "lead", harness_id: "scripted" },
    members: members.map((m) => (typeof m === "string" ? { name: m, harness_id: "scripted" } : m)),
  });
  const byName = (n: string) => created.members.find((m) => m.name === n)!;
  return { parent, teamId: created.team.id, lead: byName("lead"), byName, team: created.team };
}
const taskIdOf = (text: string): string => /任务 id：([^\s]+)/.exec(text)![1]!;

describe("B7 招牌：谎报测试全过被打回，修好重交才解锁下游", () => {
  it("真 worktree、真命令、返工带真输出、下游带交接包", async () => {
    const { app, adapter, dir } = await boot();
    const repo = join(dir, "repo");
    makeRepo(repo);
    const { teamId, byName, team } = await makeTeam(app, repo);
    assert.equal(team.workspace_path, repo, "项目目录继承父会话");
    app.dispatch.patchPolicy(teamId, { auto_merge: true });

    let attempts = 0;
    adapter.script = async (input, call) => {
      const t = input.text;
      if (t.includes("标题：修 add") && t.includes("任务 id：")) {
        attempts += 1;
        const ws = input.workspace_path!;
        assert.notEqual(ws, repo, "成员不该直接写主工作区");
        if (attempts === 1) {
          await call("nexus_team.submit_result", {
            task_id: taskIdOf(t), summary: "修好了，测试全过", evidence: ["我跑过 test.mjs 了"],
          });
          return "测试全过，放心";
        }
        assert.match(t, /验收没过/, "返工提示词要说清为什么回来");
        assert.match(t, /add\(2,3\) = -1/, "返工提示词要带真输出");
        writeFileSync(join(ws, "src", "calc.js"), "export const add = (a, b) => a + b;\n");
        await call("nexus_team.submit_result", {
          task_id: taskIdOf(t), summary: "add 改成 a + b",
          next_steps: ["下游可以直接 import add"],
          constraints: ["别改 test.mjs"],
        });
        return "真修了";
      }
      if (t.includes("标题：用 add") && t.includes("任务 id：")) {
        const ws = input.workspace_path!;
        assert.match(t, /交接包/);
        assert.match(t, /add 改成 a \+ b/);
        assert.match(t, /src\/calc\.js/);
        assert.match(t, /别改 test\.mjs/);
        assert.match(readFileSync(join(ws, "src", "calc.js"), "utf8"), /a \+ b/, "下游 worktree 从合并后切");
        writeFileSync(join(ws, "src", "use.js"), 'import { add } from "./calc.js";\nexport const five = add(2, 3);\n');
        await call("nexus_team.submit_result", { task_id: taskIdOf(t), summary: "use.js 写好了" });
        return "好了";
      }
      return "收到";
    };

    const a = app.teams.createTask(teamId, {
      title: "修 add", description: "src/calc.js 的 add 写反了",
      assignee_member_id: byName("甲").id, writable_scope: ["src"],
      acceptance_checks: [{ kind: "command", command: "node test.mjs", label: "calc 测试" }],
    });
    const b = app.teams.createTask(teamId, {
      title: "用 add", description: "写 src/use.js 用 add",
      assignee_member_id: byName("乙").id, writable_scope: ["src"], depends_on: [a.id],
      acceptance_checks: [
        { kind: "command", command: "node test.mjs" },
        { kind: "artifact", path: "src/use.js" },
      ],
    });

    await pump(app, () => app.store.getTeamTask(b.id)?.status === "succeeded", 120);
    const doneA = app.store.getTeamTask(a.id)!;
    assert.equal(doneA.status, "succeeded");
    assert.equal(doneA.rework_count, 1, "谎报那次记了返工");
    assert.equal(attempts, 2);
    assert.match(readFileSync(join(repo, "src", "calc.js"), "utf8"), /a \+ b/, "合并真进了主仓库");
    assert.ok(existsSync(join(repo, "src", "use.js")));
    assert.equal(git(["status", "--porcelain"], repo).stdout.trim(), "", "主工作区干净");

    const runs = app.store.db.prepare("SELECT * FROM task_acceptance_runs WHERE task_id = ? ORDER BY rowid").all(a.id) as Json[];
    const commands = runs.filter((r) => r.check_kind === "command");
    assert.deepEqual(commands.map((r) => [r.status, r.exit_code]), [["failed", 1], ["passed", 0]]);
    assert.match(commands[0].output_tail, /add\(2,3\) = -1/);

    const artifacts = JSON.parse(doneA.artifacts_json) as Json[];
    assert.ok(artifacts.some((x) => x.kind === "file" && x.ref === "src/calc.js"), "产物程序真回填");
    assert.ok(artifacts.some((x) => x.kind === "branch"));
    assert.ok(artifacts.some((x) => x.kind === "merge_commit"));
    assert.ok(artifacts.some((x) => x.kind === "acceptance_run"));

    const attemptRows = app.store.listTeamAttempts(a.id);
    assert.equal(attemptRows[0]!.status, "failed");
    assert.ok(attemptRows[0]!.usage_json, "B7-2：失败 attempt 也有 usage");
    assert.ok(attemptRows[0]!.isolation_id);
    assert.equal(attemptRows[0]!.isolation_id, attemptRows[1]!.isolation_id, "返工复用同一个隔离区");
    const iso = app.store.getTaskIsolation(attemptRows[0]!.isolation_id!)!;
    assert.equal(iso.attempt_id, attemptRows[1]!.id, "隔离行回填 attempt");
    assert.ok(iso.baseline_json && JSON.parse(iso.baseline_json).git.head, "基线记了 HEAD");

    const messages = app.store.listTeamMessages(teamId);
    assert.ok(messages.some((m) => m.body.includes("程序验收")), "lead 知道验收结论");
    const diff = app.isolation.diffOf(teamId, a.id) as Json;
    assert.deepEqual(diff.changed_files, ["src/calc.js"]);
    assert.match(diff.diff, /a \+ b/, "diff 查看器有真 diff");
  });
});

describe("B6 隔离语义", () => {
  it("两人并行改同一文件：可见冲突带双方版本，不静默覆盖", async () => {
    const { app, adapter, dir } = await boot();
    const repo = join(dir, "repo");
    makeRepo(repo);
    const { teamId, byName } = await makeTeam(app, repo);
    app.dispatch.patchPolicy(teamId, { auto_merge: true });
    adapter.script = async (input, call) => {
      const t = input.text;
      if (t.includes("任务 id：")) {
        const who = t.includes("你是 甲") ? "甲的版本" : "乙的版本";
        writeFileSync(join(input.workspace_path!, "src", "calc.js"), `// ${who}\nexport const add = (a, b) => a + b;\n`);
        await call("nexus_team.submit_result", { task_id: taskIdOf(t), summary: who });
        return who;
      }
      return "收到";
    };
    const a = app.teams.createTask(teamId, { title: "甲改 calc", description: "改", assignee_member_id: byName("甲").id, writable_scope: ["src"] });
    const b = app.teams.createTask(teamId, { title: "乙改 calc", description: "改", assignee_member_id: byName("乙").id, writable_scope: ["src"] });
    await pump(app, () => [a.id, b.id].every((id) => ["succeeded", "review"].includes(app.store.getTeamTask(id)?.status ?? "")), 120);
    const statuses = [a.id, b.id].map((id) => app.store.getTeamTask(id)!.status).sort();
    assert.deepEqual(statuses, ["review", "succeeded"], "一单合并，一单冲突进 review");
    const conflicted = [a.id, b.id].find((id) => app.store.getTeamTask(id)!.status === "review")!;
    const iso = app.store.listTaskIsolations(conflicted).at(-1)!;
    assert.equal(iso.status, "conflict");
    assert.deepEqual(JSON.parse(iso.conflict_files_json), ["src/calc.js"]);
    const detail = JSON.parse(iso.conflict_detail_json!) as Json[];
    assert.match(detail[0].main.excerpt + detail[0].isolated.excerpt, /甲的版本/);
    assert.match(detail[0].main.excerpt + detail[0].isolated.excerpt, /乙的版本/, "双方版本都能审查");
    assert.equal(git(["status", "--porcelain"], repo).stdout.trim(), "", "冲突没留半合并");
    assert.ok(app.store.listTeamMessages(teamId).some((m) => m.body.includes("卡在")), "冲突通知 lead，不只报喜");
  });

  it("越界整单拦在合并前；成员级和任务级取交集", async () => {
    const { app, adapter, dir } = await boot();
    const repo = join(dir, "repo");
    makeRepo(repo);
    const { teamId, byName } = await makeTeam(app, repo, [
      { name: "甲", harness_id: "scripted", writable_scope: ["src", "docs"] }, "乙",
    ]);
    app.dispatch.patchPolicy(teamId, { auto_merge: true });
    adapter.script = async (input, call) => {
      const t = input.text;
      if (t.includes("任务 id：")) {
        assert.match(t, /可写范围：src（/, "生效范围是交集，不是任务级原样");
        writeFileSync(join(input.workspace_path!, "src", "ok.js"), "export const ok = 1;\n");
        writeFileSync(join(input.workspace_path!, "test.mjs"), "process.exit(0);\n"); // 改测试作弊
        await call("nexus_team.submit_result", { task_id: taskIdOf(t), summary: "都改了" });
        return "好了";
      }
      return "收到";
    };
    const a = app.teams.createTask(teamId, {
      title: "只准改 src", description: "写 src/ok.js", assignee_member_id: byName("甲").id,
      writable_scope: ["src", "test.mjs"], // 任务级放了 test，成员级没放
      acceptance_checks: [{ kind: "command", command: "node test.mjs" }],
    });
    await pump(app, () => app.store.getTeamTask(a.id)?.status === "review");
    assert.match(app.store.getTeamTask(a.id)!.status_reason ?? "", /越界/);
    assert.match(app.store.getTeamTask(a.id)!.status_reason ?? "", /test\.mjs/, "C3：越界合并点名文件，不是笼统拒绝");
    assert.match(readFileSync(join(repo, "test.mjs"), "utf8"), /add\(2, 3\)/, "主工作区的测试没被动");
    assert.equal(existsSync(join(repo, "src", "ok.js")), false, "整单拦下，不挑合规的先合");
    // 接受不能绕过没合并的隔离区，手动合并也不能绕过验收门
    assert.throws(() => app.teams.adjudicateTask(teamId, a.id, { action: "accept" }), /没合并/);
    await assert.rejects(() => app.isolation.mergeIsolation(teamId, a.id, {}), /还没通过程序验收/);
  });

  it("脏工作区：用户未提交文件没被动过，撞车给看得懂的冲突", async () => {
    const { app, adapter, dir } = await boot();
    const repo = join(dir, "repo");
    makeRepo(repo);
    writeFileSync(join(repo, "README.md"), "# 我还没提交的草稿\n");
    writeFileSync(join(repo, "notes.txt"), "私人的\n");
    const { createHash } = await import("node:crypto");
    const hashOf = (f: string) => createHash("sha256").update(readFileSync(join(repo, f))).digest("hex");
    const dirtyHashes = { "README.md": hashOf("README.md"), "notes.txt": hashOf("notes.txt") };
    const { teamId, byName } = await makeTeam(app, repo);
    app.dispatch.patchPolicy(teamId, { auto_merge: true });
    adapter.script = async (input, call) => {
      const t = input.text;
      if (t.includes("标题：改 calc") && t.includes("任务 id：")) {
        assert.match(t, /未提交文件/, "提示词明说脏文件不在视野里");
        assert.equal(existsSync(join(input.workspace_path!, "notes.txt")), false);
        writeFileSync(join(input.workspace_path!, "src", "calc.js"), "export const add = (a, b) => a + b;\n");
        await call("nexus_team.submit_result", { task_id: taskIdOf(t), summary: "修了" });
        return "好了";
      }
      if (t.includes("标题：改 README") && t.includes("任务 id：")) {
        writeFileSync(join(input.workspace_path!, "README.md"), "# 成员的 README\n");
        await call("nexus_team.submit_result", { task_id: taskIdOf(t), summary: "写了" });
        return "好了";
      }
      return "收到";
    };
    const a = app.teams.createTask(teamId, { title: "改 calc", description: "修", assignee_member_id: byName("甲").id, writable_scope: ["src"] });
    await pump(app, () => app.store.getTeamTask(a.id)?.status === "succeeded");
    assert.equal(readFileSync(join(repo, "README.md"), "utf8"), "# 我还没提交的草稿\n", "脏文件原样");
    assert.equal(readFileSync(join(repo, "notes.txt"), "utf8"), "私人的\n");

    const b = app.teams.createTask(teamId, { title: "改 README", description: "写", assignee_member_id: byName("乙").id, writable_scope: ["README.md"] });
    await pump(app, () => app.store.getTeamTask(b.id)?.status === "review");
    const iso = app.store.listTaskIsolations(b.id).at(-1)!;
    assert.deepEqual(JSON.parse(iso.conflict_files_json), ["README.md"], "B6-3：冲突清单不为空");
    assert.match(iso.merge_error ?? "", /未提交/);
    assert.equal(readFileSync(join(repo, "README.md"), "utf8"), "# 我还没提交的草稿\n", "撞车也不碰用户的");
    assert.deepEqual({ "README.md": hashOf("README.md"), "notes.txt": hashOf("notes.txt") }, dirtyHashes, "C3：整轮后用户脏文件哈希不变");
    // 用户收拾好之后再合并一次就真合
    git(["add", "README.md"], repo);
    git(["-c", "user.name=T", "-c", "user.email=t@local", "commit", "-qm", "草稿"], repo);
    await assert.rejects(() => app.isolation.mergeIsolation(teamId, b.id, {}), /冲突/); // 内容真冲突，如实报
  });

  it("带脏状态：脏文件进 worktree，没动过的不算成员变更", async () => {
    const { app, adapter, dir } = await boot();
    const repo = join(dir, "repo");
    makeRepo(repo);
    writeFileSync(join(repo, "README.md"), "# 草稿\n");
    const { teamId, byName } = await makeTeam(app, repo);
    app.dispatch.patchPolicy(teamId, { auto_merge: true });
    adapter.script = async (input, call) => {
      if (input.text.includes("任务 id：")) {
        assert.equal(readFileSync(join(input.workspace_path!, "README.md"), "utf8"), "# 草稿\n");
        writeFileSync(join(input.workspace_path!, "src", "calc.js"), "export const add = (a, b) => a + b;\n");
        await call("nexus_team.submit_result", { task_id: taskIdOf(input.text), summary: "修了" });
        return "好了";
      }
      return "收到";
    };
    const a = app.teams.createTask(teamId, {
      title: "带脏修", description: "修", assignee_member_id: byName("甲").id,
      writable_scope: ["src"], include_dirty_workspace: true,
    });
    await pump(app, () => app.store.getTeamTask(a.id)?.status === "succeeded");
    assert.equal(readFileSync(join(repo, "README.md"), "utf8"), "# 草稿\n");
    assert.match(git(["status", "--porcelain"], repo).stdout, /README/, "草稿还是未提交，没被顺手提交");
  });

  it("只读快照：主工作区变了快照不动，写了快照进 review", async () => {
    const { app, adapter, dir } = await boot();
    const repo = join(dir, "repo");
    makeRepo(repo);
    const { teamId, byName } = await makeTeam(app, repo);
    let seen = "";
    adapter.script = async (input, call) => {
      const t = input.text;
      if (t.includes("标题：审查 calc") && t.includes("任务 id：")) {
        seen = readFileSync(join(input.workspace_path!, "src", "calc.js"), "utf8");
        writeFileSync(join(input.workspace_path!, "src", "calc.js"), "偷偷改\n");
        await call("nexus_team.submit_result", { task_id: taskIdOf(t), summary: "审查完了，add 是反的" });
        return "看完了";
      }
      return "收到";
    };
    const a = app.teams.createTask(teamId, {
      title: "审查 calc", description: "只看不改", assignee_member_id: byName("甲").id, writable_scope: [],
    });
    await app.worker.tick(); // 启动，隔离区建好
    const iso0 = app.store.listTaskIsolations(a.id).at(-1)!;
    assert.equal(iso0.mode, "snapshot");
    assert.notEqual(iso0.isolated_workspace, repo);
    // 主工作区在审查期间提交了新版本，快照不该跟着变
    writeFileSync(join(repo, "src", "calc.js"), "export const add = (a, b) => a + b; // 新版\n");
    git(["add", "-A"], repo);
    git(["-c", "user.name=T", "-c", "user.email=t@local", "commit", "-qm", "新版"], repo);
    await pump(app, () => app.store.getTeamTask(a.id)?.status === "review");
    assert.match(seen, /a - b/, "审查看到的是固定基线");
    assert.match(app.store.getTeamTask(a.id)!.status_reason ?? "", /只读/);
    assert.match(readFileSync(join(repo, "src", "calc.js"), "utf8"), /新版/, "主工作区没受影响");
    assert.ok(!(readFileSync(join(repo, "src", "calc.js"), "utf8").includes("偷偷改")), "C3：只读任务的写进不了主工作区");
  });

  it("回滚：revert 合并提交，工作区干净，任务同步回 review", async () => {
    const { app, adapter, dir } = await boot();
    const repo = join(dir, "repo");
    makeRepo(repo);
    const { teamId, byName } = await makeTeam(app, repo);
    app.dispatch.patchPolicy(teamId, { auto_merge: true });
    adapter.script = async (input, call) => {
      if (input.text.includes("任务 id：")) {
        writeFileSync(join(input.workspace_path!, "src", "calc.js"), "export const add = (a, b) => a + b;\n");
        await call("nexus_team.submit_result", { task_id: taskIdOf(input.text), summary: "修了" });
        return "好了";
      }
      return "收到";
    };
    const a = app.teams.createTask(teamId, { title: "修", description: "修", assignee_member_id: byName("甲").id, writable_scope: ["src"] });
    await pump(app, () => app.store.getTeamTask(a.id)?.status === "succeeded");
    const rolled = await app.isolation.rollbackIsolation(teamId, a.id, {});
    assert.deepEqual(rolled.rolled_back_files, ["src/calc.js"]);
    assert.equal(rolled.isolation.status, "rolled_back");
    assert.equal(rolled.task.status, "review");
    assert.match(readFileSync(join(repo, "src", "calc.js"), "utf8"), /a - b/);
    assert.equal(git(["status", "--porcelain"], repo).stdout.trim(), "", "回滚后干净，不是反向脏");
  });

  it("B7-3：auto_merge 关着不解锁下游，审批批了才合并开工", async () => {
    const { app, adapter, dir } = await boot();
    const repo = join(dir, "repo");
    makeRepo(repo);
    const { teamId, byName } = await makeTeam(app, repo);
    // 不设策略：默认不自动合并（以前隔离服务默认开、派单默认关）
    adapter.script = async (input, call) => {
      const t = input.text;
      if (t.includes("任务 id：")) {
        writeFileSync(join(input.workspace_path!, "src", t.includes("标题：第一单") ? "a.js" : "b.js"), "export const x = 1;\n");
        await call("nexus_team.submit_result", { task_id: taskIdOf(t), summary: "好了" });
        return "好了";
      }
      return "收到";
    };
    const a = app.teams.createTask(teamId, { title: "第一单", description: "写 a", assignee_member_id: byName("甲").id, writable_scope: ["src"] });
    const b = app.teams.createTask(teamId, { title: "第二单", description: "写 b", assignee_member_id: byName("乙").id, writable_scope: ["src"], depends_on: [a.id] });
    await pump(app, () => app.store.getTeamTask(a.id)?.status === "review");
    for (let i = 0; i < 5; i += 1) { await app.worker.tick(); await sleep(20); }
    assert.equal(app.store.getTeamTask(b.id)!.status, "blocked", "没合并下游不解锁");
    assert.equal(existsSync(join(repo, "src", "a.js")), false);
    const approval = app.teams.listApprovals(teamId).find((x: Json) => x.kind === "merge_isolation" && x.status === "pending") as Json;
    assert.ok(approval, "合并进了审批收件箱");
    assert.match(approval.reason, /src\/a\.js/);
    await app.teams.resolveApproval(teamId, approval.id, true);
    assert.equal(app.store.getTeamTask(a.id)!.status, "succeeded");
    assert.ok(existsSync(join(repo, "src", "a.js")), "批准真合并");
    await pump(app, () => ["review", "succeeded"].includes(app.store.getTeamTask(b.id)?.status ?? ""));
    assert.notEqual(app.store.getTeamTask(b.id)!.status, "blocked", "下游开工了");
  });
});

describe("B7 门的其余档位和批准", () => {
it("空输出 exit 0 不算成功；探索性轻门要非空结论", async () => {
const { app, adapter, dir} = await boot();
const repo = join(dir, "repo");
makeRepo(repo);
const { teamId, byName} = await makeTeam(app, repo);
adapter.script = async (input, call) => {
const t = input.text;
if (t.includes("标题：空单") && t.includes("任务 id：")) return "";
if (t.includes("标题：探索单") && t.includes("任务 id：")) {
await call("nexus_team.submit_result", {
task_id: taskIdOf(t), summary: "calc 只有 add，测试在 test.mjs",
open_questions: ["要不要补减法"],
});
return "探完了";
}
return "收到";
};
const a = app.teams.createTask(teamId, { title: "空单", description: "干点啥", assignee_member_id: byName("甲").id});
const b = app.teams.createTask(teamId, {
title: "探索单", description: "看看结构", assignee_member_id: byName("乙").id,
task_kind: "exploration", writable_scope: [],
});
await pump(app, () => app.store.getTeamTask(a.id)?.status === "review" && app.store.getTeamTask(b.id)?.status === "succeeded");
assert.match(app.store.getTeamTask(a.id)!.status_reason?? "", /空输出/);
assert.match(JSON.parse(app.store.getTeamTask(b.id)!.gate_json!).reason, /轻门/);
});

it("没选项目：文件任务拦下说清，纯讨论明着记 none", async () => {
const { app, adapter} = await boot();
const { teamId, byName, team} = await makeTeam(app, null);
assert.equal(team.workspace_path, null);
adapter.script = async (input, call) => {
if (input.text.includes("任务 id：")) {
await call("nexus_team.submit_result", { task_id: taskIdOf(input.text), summary: "聊完了"});
return "好了";
}
return "收到";
};
const file = app.teams.createTask(teamId, {
title: "改文件", description: "改 src", assignee_member_id: byName("甲").id, writable_scope: ["src"],
});
const chat = app.teams.createTask(teamId, {
title: "讨论", description: "聊聊方案", assignee_member_id: byName("乙").id,
});
await pump(app, () => app.store.getTeamTask(chat.id)?.status === "succeeded");
for (let i = 0; i < 4; i += 1) await app.worker.tick();
assert.equal(app.store.getTeamTask(file.id)!.status, "ready", "文件任务没启动");
assert.equal(app.store.listTeamAttempts(file.id).length, 0);
assert.match(app.store.getTeamTask(file.id)!.dispatch_json?? "", /没选项目目录/);
assert.equal(app.store.listTaskIsolations(chat.id).at(-1)!.mode, "none");
// shared 必须明着确认
assert.throws(() => app.dispatch.patchPolicy(teamId, { isolation_mode: "shared"}), /没有隔离/);
app.dispatch.patchPolicy(teamId, { isolation_mode: "shared", no_isolation_ack: true});
});

it("模型提的验收命令先审批，批了记住，同项目不再重复问", async () => {
const { app, adapter, dir} = await boot();
const repo = join(dir, "repo");
makeRepo(repo);
const { teamId, byName} = await makeTeam(app, repo);
app.dispatch.patchPolicy(teamId, { auto_merge: true});
let created: Json = null;
adapter.script = async (input, call) => {
const t = input.text;
if (t.includes("DISPATCH_NOW")) {
created = await call("nexus_team.create_task", {
title: "修 calc", description: "修 add", assignee: "甲",
writable_scope: ["src"],
acceptance_checks: [{ kind: "command", command: "node test.mjs"}],
});
return "派了";
}
if (t.includes("任务 id：")) {
writeFileSync(join(input.workspace_path!, "src", "calc.js"), "export const add = (a, b) => a + b;\n");
await call("nexus_team.submit_result", { task_id: taskIdOf(t), summary: "修了"});
return "好了";
}
return "收到";
};
const lead = app.store.listTeamMembers(teamId).find((m) => m.role === "lead")!;
const turn = await app.runtime.postMessage(lead.session_id, "DISPATCH_NOW");
for (let i = 0; i < 2000 && app.store.getTurn(turn.turn_id)?.status === "running"; i += 1) await sleep(20);
const taskId = created.task.id as string;
assert.match(created.note, /审批/);
for (let i = 0; i < 4; i += 1) await app.worker.tick();
assert.equal(app.store.listTeamAttempts(taskId).length, 0, "没批不启动");
const approval = app.teams.listApprovals(teamId).find((x: Json) => x.kind === "acceptance_checks") as Json;
assert.match(approval.reason, /node test\.mjs/);
await app.teams.resolveApproval(teamId, approval.id, true);
await pump(app, () => app.store.getTeamTask(taskId)?.status === "succeeded", 120);
assert.equal(app.teams.listAcceptanceCommands(teamId).length, 1, "常用命令记住了");
const second = app.teams.createTask(teamId, {
title: "再来一单", description: "还是这个测试", assignee_member_id: byName("乙").id,
acceptance_checks: [{ kind: "command", command: "node test.mjs"}],
}, { checksSource: "model", createdByMemberId: lead.id});
assert.equal(second.acceptance_commands_approved, true, "记住的不重复问");
});

it("换成员带交接包；信封判断可编辑、事实改不动", async () => {
const { app, adapter, dir} = await boot();
const repo = join(dir, "repo");
makeRepo(repo);
const { teamId, byName} = await makeTeam(app, repo);
adapter.script = async () => "收到";
const a = app.teams.createTask(teamId, {
title: "半截活", description: "改 calc", assignee_member_id: byName("甲").id, writable_scope: ["src"],
});
const replaced = await app.teams.replaceMember(teamId, byName("甲").id, { name: "新甲", harness_id: "scripted"});
assert.deepEqual(replaced.transferred_task_ids, [a.id]);
const handoffs = app.isolation.handoffs(teamId, a.id) as Json[];
assert.equal(handoffs.length, 1);
assert.equal(handoffs[0].reason, "member_replaced");
assert.equal(handoffs[0].facts.source, "program");
const patched = app.isolation.patchHandoffById(teamId, a.id, handoffs[0].id, {
summary: "用户补的结论", facts: { changed_files: ["伪造.js"]},
}) as Json;
assert.equal(patched.judgment.summary, "用户补的结论");
assert.equal(patched.judgment.source, "user_edited");
assert.deepEqual(patched.facts.changed_files, [], "事实部分改不动");
});
});

describe("B6 副本语义（B6-1/B6-2）", () => {
it("用户删了文件、成员改了副本：报冲突不复活；符号链接不静默跳过", async () => {
const { app, dir} = await boot();
const main = join(dir, "plain");
mkdirSync(join(main, "src"), { recursive: true});
writeFileSync(join(main, "src", "a.txt"), "one\n");
writeFileSync(join(main, "src", "gone.txt"), "keep?\n");
writeFileSync(join(dir, "outside.txt"), "外部\n");
try {
symlinkSync(join("src", "a.txt"), join(main, "inside-link"));
symlinkSync(join(dir, "outside.txt"), join(main, "outside-link"));
} catch { /* 平台不给建链接就只验删除 */}
const { teamId, byName} = await makeTeam(app, main);
app.dispatch.patchPolicy(teamId, { auto_merge: true});
const task = app.teams.createTask(teamId, {
title: "改副本", description: "改", assignee_member_id: byName("甲").id, writable_scope: ["src"],
});
const prepared = await app.isolation.prepare({
teamId, taskId: task.id, memberId: byName("甲").id, attemptNo: 1,
});
assert.ok(prepared.ok);
if (!prepared.ok) return;
assert.equal(prepared.isolation.mode, "copy");
const iso = prepared.isolation.isolated_workspace!;
if (existsSync(join(main, "inside-link"))) {
assert.ok(existsSync(join(iso, "inside-link")), "项目内链接在副本里");
assert.equal(existsSync(join(iso, "outside-link")), false);
assert.match(JSON.stringify(prepared.baseline), /outside-link/, "缺了什么明说");
assert.ok(prepared.notes.some((n) => n.includes("符号链接")));
}
writeFileSync(join(iso, "src", "gone.txt"), "成员改的\n");
rmSync(join(main, "src", "gone.txt")); // 用户任务期间删了
const done = await app.isolation.finalize({ isolationId: prepared.isolation.id, outcome: "succeeded"});
assert.equal(done.isolation.status, "conflict");
assert.deepEqual(done.isolation.conflict_files, ["src/gone.txt"]);
assert.equal(existsSync(join(main, "src", "gone.txt")), false, "没静默复活");
});
});

describe("判据小件", () => {
it("范围交集和 glob", () => {
assert.equal(scopeCovers(["src"], "src/a/b.ts"), true);
assert.equal(scopeCovers(["src/*.ts"], "src/a/b.ts"), false);
assert.equal(scopeCovers(["docs/**"], "docs/a.md"), true);
assert.equal(scopeCovers([], "src/a.ts"), false);
assert.equal(scopeCovers(null, "随便"), true);
assert.deepEqual(intersectScopes(["src", "docs"], ["src", "test.mjs"]).scope, ["src"]);
assert.deepEqual(intersectScopes(["src"], ["src/*.ts"]).scope, ["src/*.ts"]);
assert.deepEqual(intersectScopes([], ["src"]).scope, []);
assert.deepEqual(intersectScopes(["src"], ["docs"]).scope, []);
});
it("B6-4：事件输出有界，截断标明原长", () => {
const big = "x".repeat(200_000);
const capped = capEventData({ output: big, nested: [{ text: big}]}) as Json;
assert.ok(capped.output.length < 70_000);
assert.match(capped.output, /200000/);
assert.ok(capped.nested[0].text.length < 70_000);
});
});

describe("B67 真测撞出来的等待语义", () => {
  it("等工具审批不是轮次结束；lead 不能挂成员正在跑的任务", async () => {
    const { app, adapter, dir } = await boot();
    const repo = join(dir, "repo");
    makeRepo(repo);
    const { teamId, byName, lead } = await makeTeam(app, repo);
    const task = app.teams.createTask(teamId, {
      title: "成员的活", description: "别挂", assignee_member_id: byName("甲").id,
    });
    const member = byName("甲");
    app.store.updateTeamMember(member.id, { status: "running" });
    app.store.insertTurn({
      id: "b67-waiting-approval", session_id: member.session_id, ordinal: 99,
      user_item_id: "b67-user-item", user_text: "任务", status: "waiting_approval",
      harness_session_id: null, error_json: null, usage_json: null,
      started_at: new Date().toISOString(), ended_at: null, adapter_protocol_version: 1,
    } as Json);
    await app.worker.tick();
    assert.equal(app.store.getTeamMember(member.id)!.status, "running", "审批没决定前不许收尾");

    let error = "";
    adapter.script = async (input, call) => {
      if (input.text.includes("TRY_WAIT")) {
        try {
          await call("nexus_team.wait_for_reply", { task_id: task.id, waiting_for: "成员结果" });
        } catch (e) { error = String(e); }
        return "试了";
      }
      return "收到";
    };
    const turn = await app.runtime.postMessage(lead.session_id, "TRY_WAIT");
    for (let i = 0; i < 2000 && app.store.getTurn(turn.turn_id)?.status === "running"; i += 1) await sleep(20);
    assert.match(error, /只能挂起指派给自己的任务/);
    assert.notEqual(app.store.getTeamTask(task.id)!.status, "waiting");
  });
});
