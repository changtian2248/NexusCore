// B4/B5 验收：脚本化执行器真走工具桥（bridge 配置 → HTTP /tools/call，
// 和 MCP shim 同一条 callTool），验 NexusCore 自己的团队语义。
// 脚本化结果不冒充真实成员通信；真模型的 A→B→A 证据在
// docs/evidence/b45-team/。
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  ADAPTER_PROTOCOL_VERSION,
  type AdapterEvent,
  type AdapterRun,
  type AdapterRunInput,
  type HarnessAdapter,
  type HarnessDescriptor,
} from "@nexuscore/contracts";
import { createApp, type AppHandle } from "../src/app.js";
import { mailboxDir } from "../src/teams/mailbox.js";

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
  nativeId: (input: AdapterRunInput) => string = (i) => `native-${i.session_id}`;
  constructor(readonly id = "scripted") {}
  async describe(): Promise<HarnessDescriptor> {
    return {
      id: this.id, name: this.id, description: "脚本化", installed: true, version: "1",
      auth_state: "configured", availability: "ready", unavailable_reason: null,
      // models: true——A5 校验后，改成员模型的前提是这家吃模型参数
      capabilities: { streaming: true, resume: true, cancel: true, models: true, slots: false, profiles: false, permission_modes: [], efforts: [] },
      models: [],
    };
  }
  run(input: AdapterRunInput): AdapterRun {
    const script = this.script;
    const nativeId = this.nativeId;
    const events = (async function* (): AsyncGenerator<AdapterEvent> {
      yield { type: "harness.session", data: { harness_session_id: nativeId(input) } };
      const call = async (name: string, args: Json): Promise<Json> => {
        if (!input.tool_channel) throw new Error("这轮没有工具桥");
        const cfg = JSON.parse(readFileSync(input.tool_channel.bridge_config_file, "utf8")) as {
          endpoint: string; capability: string;
        };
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
      yield { type: "item.text.delta", data: { item_id: `${input.turn_id}:t`, delta: text } };
      yield { type: "usage", data: { usage: { input_tokens: 100, output_tokens: 20, cache_read_tokens: null, cache_write_tokens: null, reasoning_tokens: null, total_tokens: 120, source: "provider", final: true } } };
    })();
    return { events, cancel: async () => undefined };
  }
}

async function boot() {
  const dir = mkdtempSync(join(tmpdir(), "nexuscore-b45-"));
  roots.push(dir);
  const adapter = new ScriptedAdapter();
  const app = await createApp(
    { NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: "b45" },
    [adapter],
    { teams: { startWorker: false, worker: { backoffBaseMs: 0 } }, missions: { startWorker: false }, nxmAutomation: { startWorker: false } },
  );
  booted.push(app);
  return { app, adapter, dir };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function pump(app: AppHandle, until: () => boolean, max = 60): Promise<void> {
  for (let i = 0; i < max; i += 1) {
    await app.worker.tick();
    if (until()) return;
    await sleep(30);
  }
  if (!until()) throw new Error("pump 到上限还没到目标状态");
}
async function waitTurn(app: AppHandle, turnId: string): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (app.store.getTurn(turnId)?.status !== "running") return;
    await sleep(20);
  }
  throw new Error("轮次没结束");
}

describe("B5 招牌剧本：lead 自己组队，B 问 A，A 问 lead，B 交付", () => {
  it("用户只给一句目标，全程没人碰任务表单", async () => {
    const { app, adapter } = await boot();
    const SECRET = "暗号-青柠-4721";
    let taskB = "";
    adapter.script = async (input, call) => {
      const t = input.text;
      if (t.includes("【目标】")) {
        await call("nexus_team.create_team", { name: "讨论队" });
        await call("nexus_team.spawn_member", { name: "阿甲", brief: `你负责保管暗号。暗号是 ${SECRET}，只告诉问你的人。先别主动发消息。` });
        await call("nexus_team.spawn_member", { name: "阿乙" });
        await call("nexus_team.spawn_member", { name: "阿丙" });
        const t1 = await call("nexus_team.create_task", { title: "准备", description: "阿丙先做准备", assignee: "阿丙" });
        const t2 = await call("nexus_team.create_task", {
          title: "报暗号", description: "暗号只在阿甲那儿，问它拿到后提交", assignee: "阿乙", depends_on: [t1.task.id],
        });
        taskB = t2.task.id;
        await call("nexus_team.create_task", { title: "收尾检查", description: "检查暗号任务", assignee: "阿丙", depends_on: [t2.task.id] });
        return "队组好了，三个任务带依赖";
      }
      if (t.includes("你负责保管暗号")) return "记下了，不主动说"; // 决定不回
      if (t.includes("任务 id：") && t.includes("阿丙先做准备")) {
        const id = /任务 id：([^\s]+)/.exec(t)![1];
        await call("nexus_team.submit_result", { task_id: id, summary: "准备好了" });
        return "准备完成";
      }
      if (t.includes("检查暗号任务")) {
        const id = /任务 id：([^\s]+)/.exec(t)![1];
        await call("nexus_team.submit_result", { task_id: id, summary: "检查通过" });
        return "检查完成";
      }
      if (t.includes("暗号只在阿甲那儿") && t.includes("任务 id：")) {
        await call("nexus_team.send_message", { to: "阿甲", body: "阿甲，暗号是什么？我的任务要用。" });
        await call("nexus_team.wait_for_reply", { task_id: taskB, waiting_for: "阿甲的暗号" });
        return "问出去了，等回复";
      }
      if (t.includes("暗号是什么")) {
        // A 先找第三个人确认格式：lead 也能被问。
        await call("nexus_team.send_message", { to: "lead", body: "lead，暗号直接原样给阿乙就行吗？" });
        return "先问 lead";
      }
      if (t.includes("原样给阿乙就行吗")) {
        await call("nexus_team.send_message", { to: "阿甲", body: "对，原样给。" });
        return "回了阿甲";
      }
      if (t.includes("对，原样给")) {
        await call("nexus_team.send_message", { to: "阿乙", body: `暗号是 ${SECRET}` });
        return "给了阿乙";
      }
      if (t.includes(`暗号是 ${SECRET}`) && t.includes("你是 阿乙")) {
        await call("nexus_team.submit_result", { task_id: taskB, summary: `拿到暗号 ${SECRET}`, evidence: ["阿甲私信确认"] });
        await call("nexus_team.send_message", { broadcast: true, body: "暗号任务交了，大家不用等我。" });
        return "交付了";
      }
      return "收到，没新事";
    };
    const parent = await app.runtime.createSession({ harness: "scripted", title: "主会话" });
    const turn = await app.runtime.postMessage(parent.id, "【目标】组队把暗号任务做完");
    await waitTurn(app, turn.turn_id);
    const team = app.store.listTeams(parent.id)[0]!;
    assert.ok(team, "lead 自己建出了团队");
    const members = app.store.listTeamMembers(team.id);
    assert.equal(members.find((m) => m.role === "lead")!.session_id, parent.id, "lead 就是父会话本人");
    assert.equal(app.store.getSession(parent.id)!.kind, "user_chat");
    assert.ok(app.runtime.listSessions().some((s) => s.id === parent.id), "父会话还在普通列表");
    assert.equal(app.runtime.listSessions().length, 1, "成员不刷屏普通列表");
    const tasks0 = app.store.listTeamTasks(team.id);
    assert.equal(tasks0.length, 3);
    assert.ok(tasks0.every((t) => t.created_by_member_id !== null), "created_by 不再永远 null");

    await pump(app, () => app.store.listTeamTasks(team.id).every((t) => t.status === "succeeded"), 120);
    const messages = app.store.listTeamMessages(team.id);
    const memberMsgs = messages.filter((m) => (m.sender_kind ?? "member") === "member");
    const nameOf = (id: string | null) => members.find((m) => m.id === id)?.name ?? id;
    const chain = memberMsgs.map((m) => `${nameOf(m.from_member_id)}→${m.kind === "broadcast" ? "广播" : nameOf(m.to_member_id)}`);
    assert.ok(chain.includes("阿乙→阿甲"), chain.join(" "));
    assert.ok(chain.includes("阿甲→lead"), "lead 能被问");
    assert.ok(chain.includes("lead→阿甲"), "lead 能回答");
    assert.ok(chain.includes("阿甲→阿乙"));
    assert.ok(chain.includes("阿乙→广播"));
    assert.ok(messages.every((m) => m.auto_reply === 0), "没有任何代发的自动回复");
    const done = app.store.getTeamTask(taskB)!;
    assert.match(done.result_summary ?? "", new RegExp(SECRET));
    // 每轮都有账本收据
    const receipts = app.store.db.prepare("SELECT * FROM usage_receipts WHERE team_id = ?").all(team.id) as Json[];
    assert.ok(receipts.length >= 5, `收据 ${receipts.length}`);
    assert.ok(receipts.every((r) => r.status === "settled" || r.status === "reserved"));
  });

  it("防环：两人无限互聊，轮次预算到点自动停并喊用户", async () => {
    const { app, adapter } = await boot();
    let n = 0;
    adapter.script = async (input, call) => {
      if (input.text.includes("【组队】")) {
        await call("nexus_team.create_team", { name: "话痨队", discussion_turn_budget: 4 });
        await call("nexus_team.spawn_member", { name: "甲" });
        await call("nexus_team.spawn_member", { name: "乙", brief: "开始聊" });
        return "好了";
      }
      if (input.text.includes("有新消息")) {
        n += 1;
        const other = input.text.includes("你是 甲") ? "乙" : "甲";
        await call("nexus_team.send_message", { to: other, body: `第 ${n} 句，继续` });
        return "回了";
      }
      return "嗯";
    };
    const parent = await app.runtime.createSession({ harness: "scripted", title: "主" });
    await waitTurn(app, (await app.runtime.postMessage(parent.id, "【组队】")).turn_id);
    const team = app.store.listTeams(parent.id)[0]!;
    for (let i = 0; i < 40; i += 1) { await app.worker.tick(); await sleep(25); }
    const fresh = app.store.getTeam(team.id)!;
    assert.equal(fresh.discussion_turns_used, 4, "预算到点就停");
    assert.ok(app.store.listTeamDeliveries(team.id, { status: "pending" }).length >= 1, "消息留着没丢");
    assert.ok(app.store.listTeamEvents(team.id, 0, 500).some((e) => e.type === "discussion.blocked"));
    const receipts = app.store.db.prepare("SELECT * FROM usage_receipts WHERE team_id = ? AND entry='team_message'").all(team.id) as Json[];
    assert.equal(receipts.length, 4, "每轮讨论一张收据");
  });

  it("角色校验在服务端：成员加不了人、改不了别人的任务", async () => {
    const { app, adapter } = await boot();
    const errors: string[] = [];
    adapter.script = async (input, call) => {
      if (input.text.includes("【组队】")) {
        await call("nexus_team.create_team", { name: "规矩队" });
        await call("nexus_team.spawn_member", { name: "甲", brief: "试试越权" });
        await call("nexus_team.spawn_member", { name: "乙" });
        await call("nexus_team.create_task", { title: "乙的活", description: "x", assignee: "乙" });
        return "好";
      }
      if (input.text.includes("试试越权")) {
        for (const [name, args] of [
          ["nexus_team.spawn_member", { name: "私生" }],
          ["nexus_team.complete_team", {}],
        ] as const) {
          try { await call(name, args); errors.push(`${name}:没拦`); }
          catch (e) { errors.push(`${name}:${(e as Error).message.slice(0, 60)}`); }
        }
        const tasks = await call("nexus_team.list_tasks", {});
        try { await call("nexus_team.update_task", { task_id: tasks.tasks[0].id, title: "改掉" }); errors.push("update:没拦"); }
        catch (e) { errors.push(`update:${(e as Error).message.slice(0, 60)}`); }
        return "试完了";
      }
      return "嗯";
    };
    const parent = await app.runtime.createSession({ harness: "scripted", title: "主" });
    await waitTurn(app, (await app.runtime.postMessage(parent.id, "【组队】")).turn_id);
    const team = app.store.listTeams(parent.id)[0]!;
    await pump(app, () => errors.length >= 3);
    assert.ok(errors.every((e) => !e.includes("没拦")), errors.join(" | "));
    assert.ok(errors.every((e) => e.includes("403")), errors.join(" | "));
    assert.equal(app.store.listTeamMembers(team.id).length, 3);
  });
});

describe("B4 数据语义", () => {
  async function teamOf(app: AppHandle, members = ["甲", "乙"]) {
    const parent = await app.runtime.createSession({ harness: "scripted", title: "主" });
    const created = await app.teams.createTeam({
      name: "队", parent_session_id: parent.id,
      lead: { name: "lead", harness_id: "scripted" },
      members: members.map((name) => ({ name, harness_id: "scripted" })),
    });
    return { parent, team: created.team, members: created.members };
  }

  it("取消撞上迟到收尾：任务保持 cancelled；running 字段冻结", async () => {
    const { app } = await boot();
    const { team, members } = await teamOf(app);
    const task = app.teams.createTask(team.id, { title: "t", description: "x", assignee_member_id: members[1]!.id });
    app.store.updateTeamTask(task.id, { status: "running" });
    assert.throws(() => app.teams.updateTask(team.id, task.id, { assignee_member_id: members[2]!.id }), /冻结|不能中途改/);
    await app.teams.cancelTask(team.id, task.id);
    const late = app.teams.transitionTask(team.id, task.id, "succeeded", {}, { from: ["running"] });
    assert.equal(late, null);
    assert.equal(app.store.getTeamTask(task.id)!.status, "cancelled");
  });

  it("暂停/恢复十次不吃 attempt；信箱文件删了 repair 据数据库重建", async () => {
    const { app, dir } = await boot();
    const { team, members } = await teamOf(app);
    const task = app.teams.createTask(team.id, { title: "t", description: "x", assignee_member_id: members[1]!.id, max_attempts: 1 });
    for (let i = 0; i < 10; i += 1) {
      app.store.updateTeamTask(task.id, { status: "running", attempt_count: 1 });
      app.store.insertTeamAttempt({
        id: `att-${i}`, task_id: task.id, member_id: members[1]!.id, team_id: team.id, attempt_no: i + 1,
        status: "running", session_id: members[1]!.session_id, turn_id: null, error_json: null,
        usage_json: null, result_text: null, created_at: new Date().toISOString(),
        started_at: new Date().toISOString(), ended_at: null,
      });
      await app.teams.pauseTeam(team.id);
      assert.equal(app.store.getTeamTask(task.id)!.status, "ready", `第 ${i + 1} 次暂停`);
      assert.equal(app.store.getTeamTask(task.id)!.attempt_count, 0);
      app.teams.resumeTeam(team.id);
    }
    const sent = app.teams.sendMessage(team.id, { from_member_id: members[0]!.id, kind: "dm", to_member_id: members[1]!.id, body: "别丢" });
    const file = join(mailboxDir(dir, team.id, members[1]!.id), sent.deliveries[0]!.file_rel);
    rmSync(file);
    assert.equal(existsSync(file), false);
    const repaired = app.teams.repairInbox(team.id, members[1]!.id);
    assert.ok(repaired.repaired >= 1);
    assert.ok(readFileSync(file, "utf8").includes("别丢"));
  });

  it("崩溃窗口：认领了但没建轮次回 pending，建了轮次不重复投", async () => {
    const { app } = await boot();
    const { team, members } = await teamOf(app);
    const a = app.teams.sendMessage(team.id, { from_member_id: members[0]!.id, kind: "dm", to_member_id: members[1]!.id, body: "没发出去" });
    const b = app.teams.sendMessage(team.id, { from_member_id: members[0]!.id, kind: "dm", to_member_id: members[1]!.id, body: "发出去崩了" });
    app.store.updateTeamDelivery(a.deliveries[0]!.id, { status: "claimed", claimed_at: new Date().toISOString(), delivered_turn_id: "turn-ghost" });
    app.store.insertTurn({
      id: "turn-real", session_id: members[1]!.session_id, ordinal: 1, user_item_id: "u", user_text: "x",
      status: "interrupted", harness_session_id: null, error_json: null, usage_json: null,
      started_at: new Date().toISOString(), ended_at: new Date().toISOString(), adapter_protocol_version: 1,
    });
    app.store.updateTeamDelivery(b.deliveries[0]!.id, { status: "claimed", claimed_at: new Date().toISOString(), delivered_turn_id: "turn-real" });
    app.worker.recover();
    assert.equal(app.store.getTeamDelivery(a.deliveries[0]!.id)!.status, "pending");
    // 建了轮次但被崩溃打断：不自动重投（工具动没动过不知道），
    // 也不再停在 delivered 没确认装没事——标 failed 喊 lead，
    // 修复收件箱才是人工出口。
    const interrupted = app.store.getTeamDelivery(b.deliveries[0]!.id)!;
    assert.equal(interrupted.status, "failed");
    assert.match(interrupted.last_error_json ?? "", /结果未知/);
  });

  it("前置失败传播带原因并通知 lead；裁决改派真能再跑", async () => {
    const { app, adapter } = await boot();
    adapter.script = async (input, call) => {
      if (input.text.includes("任务 id：")) {
        const id = /任务 id：([^\s]+)/.exec(input.text)![1];
        await call("nexus_team.submit_result", { task_id: id, summary: "重派后做完了" });
      }
      return "好";
    };
    const { team, members } = await teamOf(app);
    const up = app.teams.createTask(team.id, { title: "前置", description: "x", assignee_member_id: members[1]!.id, max_attempts: 1 });
    const down = app.teams.createTask(team.id, { title: "下游", description: "x", assignee_member_id: members[2]!.id, depends_on: [up.id] });
    app.store.updateTeamTask(up.id, { status: "running", attempt_count: 1 });
    app.teams.transitionTask(team.id, up.id, "failed", { status_reason: "炸了" }, { from: ["running"] });
    const downRow = app.store.getTeamTask(down.id)!;
    assert.equal(downRow.status, "blocked");
    assert.match(downRow.status_reason ?? "", /前置.*失败/);
    assert.ok(app.store.listTeamMessages(team.id).some((m) => m.sender_kind === "system" && m.to_member_id === members[0]!.id));
    // 裁决改派给乙：给新 attempt，worker 真启动
    const adjudicated = app.teams.adjudicateTask(team.id, up.id, { action: "reassign", member_id: members[2]!.id });
    assert.equal(adjudicated.status, "ready");
    assert.ok((adjudicated.max_attempts ?? 0) >= 1);
    await pump(app, () => app.store.getTeamTask(up.id)!.status === "succeeded");
    assert.equal(app.store.getTeamTask(down.id)!.status === "blocked", false);
  });

  it("成员会话有锁：暂停后不能单独开跑，改模型写回成员行；lead 照常聊", async () => {
    const { app } = await boot();
    const { parent, team, members } = await teamOf(app);
    await app.runtime.patchSession(members[1]!.session_id, { model: "m-new" });
    assert.equal(app.store.getTeamMember(members[1]!.id)!.model, "m-new");
    await app.teams.pauseTeam(team.id);
    await assert.rejects(() => app.runtime.postMessage(members[1]!.session_id, "偷跑"), /不能单独开跑/);
    const turn = await app.runtime.postMessage(parent.id, "团队暂停了咱俩聊聊");
    await waitTurn(app, turn.turn_id);
    // 闲聊不算团队的账
    const receipt = app.store.db.prepare("SELECT * FROM usage_receipts WHERE turn_id = ?").get(turn.turn_id) as Json;
    assert.equal(receipt.team_id, null);
  });

  it("原生续接失败：降级落表，下一轮带结构化交接", async () => {
    const { app, adapter } = await boot();
    const seen: string[] = [];
    let native = "native-1";
    adapter.nativeId = () => native;
    adapter.script = async (input) => { seen.push(input.text); return "好"; };
    const parent = await app.runtime.createSession({ harness: "scripted", title: "主会话" });
    await waitTurn(app, (await app.runtime.postMessage(parent.id, "第一轮")).turn_id);
    native = "native-2";
    await waitTurn(app, (await app.runtime.postMessage(parent.id, "第二轮")).turn_id);
    await waitTurn(app, (await app.runtime.postMessage(parent.id, "第三轮")).turn_id);
    const rows = app.store.db.prepare("SELECT * FROM session_native_replacements").all() as Json[];
    assert.equal(rows.length, 1);
    assert.ok(rows[0].delivered_at !== null);
    assert.match(seen[2]!, /原生续接失败/);
    assert.match(seen[2]!, /不是完整对话回放/);
  });

  it("移除/替换/完成清单/超授权审批真建人", async () => {
    const { app, adapter } = await boot();
    adapter.script = async (input, call) => {
      if (input.text.includes("【超员】")) {
        const r = await call("nexus_team.spawn_member", { name: "多出来的人" });
        return JSON.stringify(r).slice(0, 200);
      }
      return "嗯";
    };
    const { parent, team, members } = await teamOf(app);
    const task = app.teams.createTask(team.id, { title: "甲的活", description: "x", assignee_member_id: members[1]!.id });
    const replaced = await app.teams.replaceMember(team.id, members[1]!.id, { name: "甲二代", harness_id: "scripted" });
    assert.deepEqual(replaced.transferred_task_ids, [task.id]);
    assert.equal(app.store.getTeamTask(task.id)!.assignee_member_id, replaced.member.id);
    assert.ok(app.store.getTeamMember(members[1]!.id)!.removed_at);
    assert.throws(() => app.teams.completeTeam(team.id, {}), /没到终态/);
    // 超授权：上限调到当前人数，lead 再加人进审批，主人批准才真建
    const active = app.store.listTeamMembers(team.id).filter((m) => !m.removed_at).length;
    app.teams.patchTeam(team.id, { max_members: active });
    await waitTurn(app, (await app.runtime.postMessage(parent.id, "【超员】")).turn_id);
    const approvals = app.teams.listApprovals(team.id);
    assert.equal(approvals.length, 1);
    assert.equal(app.store.listTeamMembers(team.id).filter((m) => !m.removed_at).length, active);
    await app.teams.resolveApproval(team.id, approvals[0]!["id"] as string, true);
    assert.equal(app.store.listTeamMembers(team.id).filter((m) => !m.removed_at).length, active + 1);
    const done = app.teams.completeTeam(team.id, { force: true, summary: "测试收尾" });
    assert.equal(done.team.status, "completed");
    assert.ok(done.closeout["tasks_open"]);
    // 完成之后父会话还能建新队
    const again = await app.teams.createTeam({
      name: "新队", parent_session_id: parent.id, lead: { name: "lead", harness_id: "scripted" },
    });
    assert.equal(again.members[0]!.session_id, parent.id);
  });
});
