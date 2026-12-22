// C7 作用域绑定 + C8 工具协议修补。
//
// 纪律（任务书 D 册规矩 6）：这里没有一条靠手工授权把产品该做的那步补上。
// 会话全从正常入口建（HTTP 建会话/建团队/使命链路），记忆工具全拿服务端
// 签发的轮次 capability 走 HTTP 工具端点（A8 后长效凭据不出服务端）。唯一的手工授权出现在「跨 scope 共享
// 须授权」那条里——那正是用户亲手该做的事。
//
// 边界说清：捕获适配器不是真模型，这里的 T01 是「服务端真实路径 + 构造
// 会话」，证明的是绑定/注入/工具语义，不是真 Harness 端到端。那条要等
// A8 工具桥和真测额度，报告里标了 UNVERIFIED。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
import { composeMemoryInjectionText } from "../src/memory/harness-control.js";
import { buildInjection } from "../src/memory/injection.js";
import { MemoryStore } from "../src/memory/store.js";

const TOKEN = "test-owner-token";
const roots: string[] = [];
const booted: AppHandle[] = [];

after(async () => {
  for (const app of booted) {
    try {
      await app.close();
    } catch {
      // 用例内关过了。
    }
  }
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

class CapturingAdapter implements HarnessAdapter {
  readonly id = "capture";
  readonly protocol_version = ADAPTER_PROTOCOL_VERSION;
  readonly inputs: AdapterRunInput[] = [];
  async describe(): Promise<HarnessDescriptor> {
    return {
      id: "capture",
      name: "capture",
      description: "捕获适配器",
      installed: true,
      version: "1.0.0",
      auth_state: "configured",
      availability: "ready",
      unavailable_reason: null,
      capabilities: {
        streaming: true,
        resume: true,
        cancel: true,
        models: false,
        slots: false,
        profiles: false,
        permission_modes: [],
        efforts: [],
      },
      models: [],
    };
  }
  run(input: AdapterRunInput): AdapterRun {
    this.inputs.push(input);
    const events = (async function* (): AsyncGenerator<AdapterEvent> {
      yield { type: "harness.session", data: { harness_session_id: "cap-c7" } };
      yield { type: "item.text.delta", data: { item_id: `${input.turn_id}:t`, delta: "好的" } };
    })();
    return { events, cancel: async () => undefined };
  }
}

interface Booted {
  app: AppHandle;
  base: string;
  dir: string;
  capture: CapturingAdapter;
}

async function boot(dataDir?: string): Promise<Booted> {
  const dir = dataDir ?? mkdtempSync(join(tmpdir(), "nexuscore-c7-"));
  if (dataDir === undefined) roots.push(dir);
  const capture = new CapturingAdapter();
  const app = await createApp(
    { NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: TOKEN },
    [capture],
    {
      teams: { startWorker: false },
      missions: { startWorker: false },
      nxmAutomation: { startWorker: false },
      ct4: { lead: { harness: "capture" } },
    },
  );
  const address = app.server.app.server.address();
  if (address === null || typeof address === "string") throw new Error("没绑上端口");
  booted.push(app);
  return { app, base: `http://127.0.0.1:${address.port}`, dir, capture };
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
  const text = await response.text();
  return { status: response.status, json: text === "" ? {} : (JSON.parse(text) as Json) };
}

async function waitTurn(app: AppHandle, turnId: string): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    if (app.store.getTurn(turnId)?.status !== "running") return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error("回合没结束");
}

function workspace(b: Booted, name: string): string {
  const dir = join(b.dir, "work", name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

async function newSession(
  b: Booted,
  body: Record<string, unknown> = {},
): Promise<{ id: string; token: string }> {
  const res = await api(b, "POST", "/api/v1/sessions", {
    body: { harness: "capture", ...body },
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  const id = res.json.session.id as string;
  return { id, token: await credentialFor(b, id) };
}

let credentialSeq = 0;
async function credentialFor(b: Booted, sessionId: string): Promise<string> {
  // A8 后模型手边只有轮次 capability（长效 nxs_ 端点已撤）。这里走和
  // runtime 相同的服务端签发，工具清单按签发时归属/隐私裁，调用时
  // 服务端再现查——C7 的语义断言一条没改，只换了钥匙形态。
  credentialSeq += 1;
  return b.app.toolBridge.issueCredential(b.app.store.getSession(sessionId)!, `c7-turn-${credentialSeq}`).capability;
}

const tool = (b: Booted, token: string, name: string, body: unknown) =>
  api(b, "POST", `/api/v1/memory/tools/nexus_memory.${name}`, { body, token });

async function bindingOf(b: Booted, sessionId: string): Promise<Json> {
  const res = await api(b, "GET", `/api/v1/sessions/${sessionId}/memory-binding`);
  assert.equal(res.status, 200, JSON.stringify(res.json));
  return res.json.binding;
}

const scopeIds = (binding: Json): string[] =>
  (binding.scopes as Json[]).map((s) => s.scope_id as string);
const projectScopeOf = (binding: Json): string =>
  (binding.scopes as Json[]).find((s) => s.kind === "project")!.scope_id as string;

describe("C7 作用域绑定", () => {
  it("零手工授权：普通会话一出生就有用户+项目作用域，注入里有真索引（T01 服务端路径）", async () => {
    const b = await boot();
    const ws = workspace(b, "alpha");
    const first = await newSession(b, { title: "第一家", workspace_path: ws });

    const binding = await bindingOf(b, first.id);
    assert.equal(binding.kind, "user_chat");
    assert.deepEqual(scopeIds(binding).length, 2);
    assert.ok(scopeIds(binding).includes("scope_user_default"));
    assert.ok(binding.project_id, "项目该有稳定 UUID，不是路径");
    assert.ok(!String(binding.project_id).includes(ws));
    // 种子 grant 是绑定器发的 auto 行，不是手工的。
    const seed = b.app.memory.store.getScopeGrant("scope_user_default", "session", first.id);
    assert.equal(seed?.origin, "auto");

    const project = projectScopeOf(binding);
    const written = await tool(b, first.token, "upsert", {
      scope_id: project,
      type: "project",
      title: "决策：用 SQLite 做唯一事实源",
      summary: "CANARY-C7-决策",
      body_md: "因为单机产品不需要分布式，WAL 足够。",
      idempotency_key: "c7-decision",
    });
    assert.equal(written.status, 200, JSON.stringify(written.json));
    assert.equal(written.json.revision, 1);
    assert.equal(written.json.entry.scope_id, project);

    // 同一工作区开个全新会话（换执行器也是这个路径）：注入直接带索引，
    // 工具查到同一条、同一版本，不是复制会话。
    const second = await newSession(b, { title: "第二家", workspace_path: ws });
    assert.equal(projectScopeOf(await bindingOf(b, second.id)), project);
    const turn = await b.app.runtime.postMessage(second.id, "我们之前定了什么？");
    await waitTurn(b.app, turn.turn_id);
    const injected = composeMemoryInjectionText(b.capture.inputs.at(-1)!.memory_injection!);
    assert.ok(injected.includes("CANARY-C7-决策"), "注入索引里没有真条目");
    assert.ok(!injected.includes("无授权记忆作用域"));
    const found = await tool(b, second.token, "search", { scope_id: project, query: "SQLite" });
    assert.equal(found.json.total, 1);
    assert.equal(found.json.items[0].id, written.json.entry.id);
    assert.equal(found.json.items[0].revision, 1);

    // 没工作区的普通会话只有用户作用域，不乱绑项目。
    const bare = await newSession(b, { title: "随聊" });
    assert.deepEqual(scopeIds(await bindingOf(b, bare.id)), ["scope_user_default"]);
  });

  it("T09 项目隔离负例：互搜不到，自报 scope_id、编 id、导出、冒充来源全拒", async () => {
    const b = await boot();
    const a = await newSession(b, { workspace_path: workspace(b, "a") });
    const c = await newSession(b, { workspace_path: workspace(b, "c") });
    const scopeA = projectScopeOf(await bindingOf(b, a.id));
    const scopeC = projectScopeOf(await bindingOf(b, c.id));
    assert.notEqual(scopeA, scopeC);

    const entryA = (
      await tool(b, a.token, "upsert", {
        scope_id: scopeA,
        type: "project",
        title: "A 的秘密决策",
        body_md: "只该 A 项目看得见",
      })
    ).json.entry;
    await tool(b, c.token, "upsert", {
      scope_id: scopeC,
      type: "project",
      title: "C 的决策",
      body_md: "C 的",
    });

    // 自己的作用域里搜不到对方的。
    assert.equal((await tool(b, c.token, "search", { scope_id: scopeC, query: "秘密" })).json.total, 0);
    // 自报对方的 scope_id：读/搜/写/忘/提案全 403，编一个不存在的也是同一句 403。
    for (const [name, body] of [
      ["index", { scope_id: scopeA }],
      ["search", { scope_id: scopeA, query: "" }],
      ["read", { scope_id: scopeA, entry_id: entryA.id }],
      ["upsert", { scope_id: scopeA, type: "project", title: "偷写", body_md: "x" }],
      ["upsert", { scope_id: scopeA, entry_id: entryA.id, expected_revision: 1, title: "偷改" }],
      ["forget", { scope_id: scopeA, entry_id: entryA.id, reason: "偷删" }],
      ["propose_rule", { scope_id: scopeA, title: "t", rationale: "r", proposed_rule: "x" }],
      ["search", { scope_id: "scope_project_编的", query: "" }],
    ] as const) {
      const res = await tool(b, c.token, name, body);
      assert.equal(res.status, 403, `${name} ${JSON.stringify(body)} 没被拒`);
    }
    // 条目没被动过。
    assert.equal(b.app.memory.store.getMemoryEntry(entryA.id)?.title, "A 的秘密决策");
    assert.equal(Number(b.app.memory.store.getMemoryEntry(entryA.id)?.revision), 1);
    // 导出是用户本人的事，会话身份连自己的作用域都导不了。
    assert.throws(
      () => b.app.memory.exportScope({ kind: "session", id: a.id }, scopeA),
      (e: unknown) => (e as { status?: number }).status === 403,
    );
    // 来源引用冒充不了别的会话。
    const forged = await tool(b, c.token, "upsert", {
      scope_id: scopeC,
      type: "project",
      title: "冒充来源",
      body_md: "x",
      source_refs: [`session:${a.id}`, "turn:假的", "docs/x.md"],
    });
    // 假的 session:/turn: 全剔掉，服务端补真的（A8 后轮次引用也是真的）。
    assert.deepEqual(forged.json.entry.source_refs.slice(0, 2), ["docs/x.md", `session:${c.id}`]);
    assert.match(forged.json.entry.source_refs[2], /^turn:c7-turn-\d+$/);
    // 拒绝都留了审计。
    const denied = b.app.memory.store
      .listMemoryAccessEvents({ scopeId: scopeA })
      .filter((row) => row.result === "denied");
    assert.ok(denied.length >= 6);
  });

  it("换工作区就换项目；Git Worktree 自动认亲；认不出来的可显式关联", async () => {
    const b = await boot();
    const s = await newSession(b, { workspace_path: workspace(b, "one") });
    const before = projectScopeOf(await bindingOf(b, s.id));
    await api(b, "PATCH", `/api/v1/sessions/${s.id}`, {
      body: { workspace_path: workspace(b, "two") },
    });
    const after = await bindingOf(b, s.id);
    assert.notEqual(projectScopeOf(after), before);
    assert.equal(
      b.app.memory.store.getScopeGrant(before, "session", s.id),
      undefined,
      "旧项目的 auto 钥匙该被对账收走",
    );
    assert.equal((await tool(b, s.token, "search", { scope_id: before, query: "" })).status, 403);

    // 真 git 仓库 + 真 worktree。
    const repo = workspace(b, "repo");
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    git("init", "-q");
    git("config", "user.email", "t@example.invalid");
    git("config", "user.name", "t");
    writeFileSync(join(repo, "a.txt"), "x");
    git("add", ".");
    git("commit", "-qm", "init");
    const wt = join(b.dir, "work", "repo-wt");
    git("worktree", "add", "-q", wt);
    const main = await newSession(b, { workspace_path: repo });
    const linked = await newSession(b, { workspace_path: wt });
    assert.equal(
      projectScopeOf(await bindingOf(b, linked.id)),
      projectScopeOf(await bindingOf(b, main.id)),
      "同一仓库的 worktree 该进同一项目",
    );

    // 普通目录显式关联到这个项目。
    const stray = workspace(b, "stray");
    const res = await api(b, "POST", "/api/v1/memory/projects/link", {
      body: { workspace_path: stray, scope_id: projectScopeOf(await bindingOf(b, main.id)) },
    });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.project.origin, "explicit");
    const straySession = await newSession(b, { workspace_path: stray });
    assert.equal(
      projectScopeOf(await bindingOf(b, straySession.id)),
      projectScopeOf(await bindingOf(b, main.id)),
    );
  });

  it("普通团队：成员有团队+私有钥匙，读不到别人私有，加入/移出钥匙跟着走", async () => {
    const b = await boot();
    const parent = await newSession(b, { title: "父", workspace_path: workspace(b, "team-ws") });
    const created = await api(b, "POST", "/api/v1/teams", {
      body: {
        name: "攻坚队",
        parent_session_id: parent.id,
        lead: { name: "队长", harness_id: "capture" },
        members: [{ name: "阿甲", harness_id: "capture" }, { name: "阿乙", harness_id: "capture" }],
      },
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const teamId = created.json.team.id as string;
    const members = created.json.members as Json[];
    const jia = members.find((m) => m.name === "阿甲")!;
    const yi = members.find((m) => m.name === "阿乙")!;
    assert.equal(b.app.store.getSession(jia.session_id)?.kind, "team_member");

    const jiaBinding = await bindingOf(b, jia.session_id);
    const teamScope = `scope_team_${teamId}`;
    assert.ok(scopeIds(jiaBinding).includes(teamScope), "团队作用域建了却没人有钥匙的老毛病");
    assert.ok(scopeIds(jiaBinding).includes(`scope_agent_${jia.id}`));
    assert.ok(scopeIds(jiaBinding).includes("scope_user_default"));
    assert.equal(projectScopeOf(jiaBinding), projectScopeOf(await bindingOf(b, parent.id)));
    assert.equal(jiaBinding.extraction_scope_id, teamScope);

    const jiaToken = await credentialFor(b, jia.session_id);
    const yiToken = await credentialFor(b, yi.session_id);
    const shared = await tool(b, jiaToken, "upsert", {
      scope_id: teamScope,
      type: "feedback",
      title: "团队约定",
      body_md: "改完跑测试",
    });
    assert.equal(shared.status, 200);
    assert.equal((await tool(b, yiToken, "search", { scope_id: teamScope, query: "约定" })).json.total, 1);
    // 私有就是私有；共享记忆成员删不了。
    await tool(b, jiaToken, "upsert", {
      scope_id: `scope_agent_${jia.id}`,
      type: "feedback",
      title: "阿甲的教训",
      body_md: "私有",
    });
    assert.equal(
      (await tool(b, yiToken, "search", { scope_id: `scope_agent_${jia.id}`, query: "" })).status,
      403,
    );
    assert.equal(
      (await tool(b, yiToken, "forget", { scope_id: teamScope, entry_id: shared.json.entry.id, reason: "x" })).status,
      403,
    );

    // 中途加入的成员立刻有钥匙。
    const added = await api(b, "POST", `/api/v1/teams/${teamId}/members`, {
      body: { name: "阿丙", harness_id: "capture" },
    });
    assert.equal(added.status, 201, JSON.stringify(added.json));
    const bing = added.json.member;
    assert.ok(scopeIds(await bindingOf(b, bing.session_id)).includes(teamScope));

    // 移出团队（产品还没有移出入口，这里直接删成员行模拟那个事实变化）：
    // 下一次访问前对账就把团队和私有钥匙收走。
    b.app.store.db.prepare("DELETE FROM team_members WHERE id = ?").run(bing.id);
    const bingToken = await credentialFor(b, bing.session_id);
    assert.equal((await tool(b, bingToken, "search", { scope_id: teamScope, query: "" })).status, 403);
    assert.ok(!scopeIds(await bindingOf(b, bing.session_id)).includes(teamScope));
  });

  it("使命：成员带 mission_id 不进普通列表，提取进使命作用域和使命预算口径", async () => {
    const b = await boot();
    const mission = await api(b, "POST", "/api/v1/missions", {
      body: {
        title: "长期研究",
        purpose: "验证 C7",
        objective: "使命成员归属",
        deadline: null,
        review_interval: null,
        completion_policy: { on_target: "maintain", on_behind: "replan", on_deadline: "report" },
        decision_authority: "strict_supervision",
        behavior_tendency: "faithful_executor",
        resource_strategy: "lean",
      },
    });
    assert.equal(mission.status, 201, JSON.stringify(mission.json));
    const missionId = mission.json.mission.id as string;
    const row = b.app.store.getMission(missionId)!;
    const lead = await b.app.agents.ensureLeadBinding(row);
    const { team } = await b.app.agents.ensureMissionTeam(b.app.store.getMission(missionId)!, lead);
    const added = await api(b, "POST", `/api/v1/teams/${team.id}/members`, {
      body: { name: "研究员", harness_id: "capture" },
    });
    assert.equal(added.status, 201, JSON.stringify(added.json));
    const member = added.json.member;

    const memberRow = b.app.store.getSession(member.session_id)!;
    assert.equal(memberRow.mission_id, missionId, "使命成员 mission_id 又空了");
    assert.equal(memberRow.kind, "mission_member");
    const plain = (await api(b, "GET", "/api/v1/sessions")).json.sessions as Json[];
    assert.ok(!plain.some((s) => s.id === member.session_id), "使命成员漏进普通列表");
    assert.ok(!plain.some((s) => s.id === lead.session.id));

    const binding = await bindingOf(b, member.session_id);
    assert.ok(scopeIds(binding).includes(`scope_mission_${missionId}`));
    assert.ok(scopeIds(binding).includes(`scope_team_${team.id}`));
    assert.ok(scopeIds(binding).includes(`scope_agent_${member.id}`));
    assert.ok(!scopeIds(binding).includes("scope_user_default"), "使命经验不许混进用户偏好");
    assert.equal(binding.extraction_scope_id, `scope_mission_${missionId}`);

    // lead 另外看得见使命团队共享。
    const leadBinding = await bindingOf(b, lead.session.id);
    assert.ok(scopeIds(leadBinding).includes(`scope_team_${team.id}`));
    assert.equal(
      (leadBinding.scopes as Json[]).find((s) => s.kind === "mission")!.can_forget,
      true,
    );

    // 自动提取：job 的 scope 和 mission_id 都对，预算预留因此进使命账。
    const job = b.app.memoryAutomation.enqueueExtractForTurn({
      sessionId: member.session_id,
      turnId: "turn-c7-mission",
      userText: "记住：以后都这样。" + "这条使命经验适用于后续所有周期，务必保留证据和适用条件。".repeat(4),
      assistantText: "好的，这条经验我会留给使命的后续周期使用。",
      turnStatus: "succeeded",
    });
    assert.ok(job !== null);
    assert.equal(job!.scope_id, `scope_mission_${missionId}`);
    assert.equal(job!.mission_id, missionId);
  });

  it("跨 scope 共享须显式授权；撤销生效；用户亲手全拒绑定器让位", async () => {
    const b = await boot();
    const a = await newSession(b, { workspace_path: workspace(b, "share-a") });
    const c = await newSession(b, { workspace_path: workspace(b, "share-c") });
    const scopeA = projectScopeOf(await bindingOf(b, a.id));
    await tool(b, a.token, "upsert", { scope_id: scopeA, type: "project", title: "可共享", body_md: "x" });
    assert.equal((await tool(b, c.token, "search", { scope_id: scopeA, query: "" })).status, 403);

    await api(b, "POST", `/api/v1/memory/scopes/${scopeA}/grants`, {
      body: { principal_kind: "session", principal_id: c.id, can_read: true, can_write: false },
    });
    assert.equal((await tool(b, c.token, "search", { scope_id: scopeA, query: "" })).json.total, 1);
    assert.equal(
      (await tool(b, c.token, "upsert", { scope_id: scopeA, type: "project", title: "只读还想写", body_md: "x" })).status,
      403,
    );
    // 对账跑多少次都不碰显式共享。
    await bindingOf(b, c.id);
    assert.equal((await tool(b, c.token, "search", { scope_id: scopeA, query: "" })).status, 200);

    const revoked = await api(b, "DELETE", `/api/v1/memory/scopes/${scopeA}/grants/session/${c.id}`);
    assert.equal(revoked.json.revoked, true);
    assert.equal((await tool(b, c.token, "search", { scope_id: scopeA, query: "" })).status, 403);

    // 用户亲手把自己会话的用户作用域改成全拒：绑定器不许下一轮发回来。
    await api(b, "POST", "/api/v1/memory/scopes/scope_user_default/grants", {
      body: { principal_kind: "session", principal_id: a.id, can_read: false, can_write: false, can_forget: false },
    });
    await bindingOf(b, a.id);
    assert.equal((await tool(b, a.token, "search", { scope_id: "scope_user_default", query: "" })).status, 403);
  });

  it("存量修复：mission_id 被抹掉的使命成员，重启后不再漏进普通列表", async () => {
    const b = await boot();
    const mission = await api(b, "POST", "/api/v1/missions", {
      body: {
        title: "存量使命",
        purpose: "p",
        objective: "o",
        deadline: null,
        review_interval: null,
        completion_policy: { on_target: "maintain", on_behind: "replan", on_deadline: "report" },
        decision_authority: "strict_supervision",
        behavior_tendency: "faithful_executor",
        resource_strategy: "lean",
      },
    });
    const missionId = mission.json.mission.id as string;
    const lead = await b.app.agents.ensureLeadBinding(b.app.store.getMission(missionId)!);
    const { team } = await b.app.agents.ensureMissionTeam(b.app.store.getMission(missionId)!, lead);
    const member = b.app.teams.getTeamDetail(team.id).members[0]!;
    // 模拟旧代码写出的数据：成员会话没 mission_id、kind 全是 user_chat。
    b.app.store.db
      .prepare("UPDATE sessions SET mission_id = NULL, kind = 'user_chat' WHERE id = ?")
      .run(member.session_id);
    await b.app.close();

    const reopened = await boot(b.dir);
    assert.equal(reopened.app.store.getSession(member.session_id)?.mission_id, missionId);
    assert.equal(reopened.app.store.getSession(member.session_id)?.kind, "mission_member");
    const plain = (await api(reopened, "GET", "/api/v1/sessions")).json.sessions as Json[];
    assert.ok(!plain.some((s) => s.id === member.session_id));
  });

  it("多作用域截断不饿死；通道没接通模板明说", async () => {
    const b = await boot();
    const s = await newSession(b, { workspace_path: workspace(b, "big") });
    const project = projectScopeOf(await bindingOf(b, s.id));
    for (let i = 0; i < 15; i += 1) {
      b.app.memory.upsertEntry({ kind: "owner" }, {
        scope_id: "scope_user_default", type: "user",
        title: `用户条目-${i}-${"很长的标题".repeat(4)}`, summary: "摘要也长".repeat(6),
        body_md: "正文", tags: [], source_refs: [],
      });
    }
    b.app.memory.upsertEntry({ kind: "owner" }, {
      scope_id: project, type: "project", title: "项目关键决策 CANARY-C7-BIG",
      summary: "", body_md: "正文", tags: [], source_refs: [],
    });
    const injection = buildInjection(b.app.memory, { kind: "session", id: s.id }, {
      sessionId: s.id, mode: "default", maxTokens: 200,
    });
    assert.ok(injection.index_text.includes("CANARY-C7-BIG"), "用户作用域超预算把项目饿死了");
    assert.ok(injection.index_text.includes("索引已截断"));
    assert.ok(injection.index_text.includes("nexus_memory.search"));

    const noChannel = buildInjection(b.app.memory, { kind: "session", id: s.id }, {
      sessionId: s.id, mode: "default", channelTools: null,
    });
    assert.ok(noChannel.instruction_template.includes("没有接入记忆工具"));
    assert.ok(!noChannel.instruction_template.includes("nexus_memory.upsert /"));
    const partial = buildInjection(b.app.memory, { kind: "session", id: s.id }, {
      sessionId: s.id, mode: "read_only",
      channelTools: ["nexus_memory.search", "nexus_memory.upsert"],
    });
    assert.ok(partial.instruction_template.includes("nexus_memory.search"));
    assert.ok(!partial.instruction_template.includes("nexus_memory.upsert"), "只读模式不许因为通道注册了就给写入");
  });
});

describe("C8 工具协议", () => {
  it("T04/T08：记住即时可查、重复幂等、更新不增条数、陈旧 revision 冲突可见", async () => {
    const b = await boot();
    const s = await newSession(b, { workspace_path: workspace(b, "tools") });
    const project = projectScopeOf(await bindingOf(b, s.id));
    const body = {
      scope_id: project, type: "project", title: "部署方式", body_md: "先跑测试",
      idempotency_key: "req-1",
    };
    const first = await tool(b, s.token, "upsert", body);
    assert.equal(first.json.created, true);
    const again = await tool(b, s.token, "upsert", body);
    assert.equal(again.json.created, false);
    assert.equal(again.json.entry.id, first.json.entry.id);
    assert.equal((await tool(b, s.token, "search", { scope_id: project, query: "部署" })).json.total, 1);

    // 「把刚才那条改成 X」：条目数不增，revision+1。
    const update = {
      scope_id: project, entry_id: first.json.entry.id, expected_revision: 1,
      body_md: "先跑测试，再跑构建", idempotency_key: "req-2", change_reason: "用户纠正",
    };
    const updated = await tool(b, s.token, "upsert", update);
    assert.equal(updated.status, 200, JSON.stringify(updated.json));
    assert.equal(updated.json.revision, 2);
    assert.equal(updated.json.created, false);
    assert.equal((await tool(b, s.token, "search", { scope_id: project, query: "部署" })).json.total, 1);
    // 同一次更新断线重发：不冲突、不再顶版本。
    const resent = await tool(b, s.token, "upsert", update);
    assert.equal(resent.status, 200);
    assert.equal(resent.json.revision, 2);

    // 拿着旧 revision 改：409 且告诉你当前版本，绝不静默覆盖。
    const stale = await tool(b, s.token, "upsert", {
      scope_id: project, entry_id: first.json.entry.id, expected_revision: 1, body_md: "覆盖你",
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.json.error.details.current_revision, 2);
    assert.equal(b.app.memory.store.getMemoryEntry(first.json.entry.id)?.body_md, "先跑测试，再跑构建");

    // 更新不带 revision / 新建缺字段：参数层就拒。
    assert.equal((await tool(b, s.token, "upsert", { scope_id: project, entry_id: first.json.entry.id, title: "x" })).status, 400);
    assert.equal((await tool(b, s.token, "upsert", { scope_id: project, title: "缺正文" })).status, 400);
  });

  it("search 真分页：offset 翻得动，结果带 total/has_more/next_offset 和 revision", async () => {
    const b = await boot();
    const s = await newSession(b, {});
    for (let i = 0; i < 7; i += 1) {
      await tool(b, s.token, "upsert", {
        scope_id: "scope_user_default", type: "user", title: `偏好 ${i}`, body_md: `第 ${i} 条`,
      });
    }
    const page1 = (await tool(b, s.token, "search", { scope_id: "scope_user_default", query: "偏好", limit: 3 })).json;
    assert.equal(page1.total, 7);
    assert.equal(page1.items.length, 3);
    assert.equal(page1.has_more, true);
    assert.equal(page1.next_offset, 3);
    assert.ok(page1.items.every((x: Json) => x.revision === 1 && Array.isArray(x.source_refs)));
    const page2 = (await tool(b, s.token, "search", { scope_id: "scope_user_default", query: "偏好", limit: 3, offset: page1.next_offset })).json;
    const page3 = (await tool(b, s.token, "search", { scope_id: "scope_user_default", query: "偏好", limit: 3, offset: page2.next_offset })).json;
    const ids = [...page1.items, ...page2.items, ...page3.items].map((x: Json) => x.id);
    assert.equal(new Set(ids).size, 7, "分页有重复或漏条");
    assert.equal(page3.has_more, false);
    assert.equal(page3.next_offset, null);
  });

  it("忘记真生效且回报版本；提案只能 pending、依据不许跨 scope；结构化结果给桥用", async () => {
    const b = await boot();
    const s = await newSession(b, { workspace_path: workspace(b, "forget") });
    const other = await newSession(b, { workspace_path: workspace(b, "forget-other") });
    const project = projectScopeOf(await bindingOf(b, s.id));
    const otherScope = projectScopeOf(await bindingOf(b, other.id));
    const secret = (await tool(b, other.token, "upsert", {
      scope_id: otherScope, type: "project", title: "别人条目", body_md: "x",
    })).json.entry;

    const entry = (await tool(b, s.token, "upsert", {
      scope_id: project, type: "feedback", title: "要忘的", body_md: "过时了",
    })).json.entry;
    const cross = await tool(b, s.token, "propose_rule", {
      scope_id: project, title: "t", rationale: "r", proposed_rule: "x", source_entry_ids: [secret.id],
    });
    assert.equal(cross.status, 404, "提案依据跨 scope 引用没被拒");
    const proposal = await tool(b, s.token, "propose_rule", {
      scope_id: project, title: "改完跑测试", rationale: "出过事", proposed_rule: "必须跑测试",
      source_entry_ids: [entry.id],
    });
    assert.equal(proposal.json.status, "pending_approval");

    const forgotten = await tool(b, s.token, "forget", {
      scope_id: project, entry_id: entry.id, reason: "用户要求忘记", mode: "delete",
    });
    assert.equal(forgotten.status, 200);
    assert.equal(forgotten.json.forgotten, true);
    assert.equal(forgotten.json.scope_id, project);
    assert.equal(forgotten.json.revision, 1);
    assert.ok(forgotten.json.tombstone);
    assert.equal((await tool(b, s.token, "search", { scope_id: project, query: "要忘的" })).json.total, 0);

    // A8 桥的正式入口：可信身份进，结构化结果出。
    const ok = b.app.memory.invokeToolForIdentity(
      { session_id: s.id, turn_id: "turn-9", harness: "capture" },
      "nexus_memory.upsert",
      { scope_id: project, type: "project", title: "桥写入", body_md: "x" },
    );
    assert.equal(ok.ok, true);
    if (ok.ok) assert.ok((ok.result as Json).entry.source_refs.includes("turn:turn-9"));
    const denied = b.app.memory.invokeToolForIdentity(
      { session_id: s.id, turn_id: "turn-9" },
      "nexus_memory.search",
      { scope_id: otherScope, query: "" },
    );
    assert.equal(denied.ok, false);
    if (!denied.ok) {
      assert.equal(denied.error.retryable, false);
      assert.ok(denied.error.code.includes("ACCESS_DENIED"));
    }
    const ghost = b.app.memory.invokeToolForIdentity(
      { session_id: "不存在的会话" },
      "nexus_memory.search",
      { scope_id: project, query: "" },
    );
    assert.equal(ghost.ok, false);
  });

  it("隐私模式在工具层继续强制；审查员和内部会话零记忆（C9 不回退）", async () => {
    const b = await boot();
    const s = await newSession(b, { workspace_path: workspace(b, "privacy") });
    const project = projectScopeOf(await bindingOf(b, s.id));
    await api(b, "PATCH", `/api/v1/sessions/${s.id}/memory-settings`, { body: { mode: "disabled" } });
    for (const [name, body] of [
      ["search", { scope_id: project, query: "" }],
      ["upsert", { scope_id: project, type: "project", title: "x", body_md: "x" }],
      ["index", { scope_id: project }],
    ] as const) {
      assert.equal((await tool(b, s.token, name, body)).status, 403, `${name} 在 disabled 下放行了`);
    }
    await api(b, "PATCH", `/api/v1/sessions/${s.id}/memory-settings`, { body: { mode: "no_read" } });
    assert.equal((await tool(b, s.token, "search", { scope_id: project, query: "" })).status, 403);
    assert.equal(
      (await tool(b, s.token, "upsert", { scope_id: project, type: "project", title: "盲写可以", body_md: "x" })).status,
      200,
    );

    const internal = await b.app.runtime.createSession(
      { harness: "capture", title: "内部", workspace_path: workspace(b, "privacy") },
      { kind: "internal" },
    );
    assert.deepEqual((await bindingOf(b, internal.id)).scopes, []);
    const internalToken = await credentialFor(b, internal.id);
    assert.equal((await tool(b, internalToken, "search", { scope_id: project, query: "" })).status, 403);
    assert.equal((await tool(b, internalToken, "search", { scope_id: "scope_user_default", query: "" })).status, 403);
  });

  it("T08 双连接 CAS：第二个连接拿旧 revision 写不进去", async () => {
    const b = await boot();
    const s = await newSession(b, {});
    const entry = (await tool(b, s.token, "upsert", {
      scope_id: "scope_user_default", type: "user", title: "并发", body_md: "v1",
    })).json.entry;
    const second = new MemoryStore(b.dir);
    try {
      assert.equal(
        b.app.memory.store.updateMemoryEntryCas(entry.id, 1, { body_md: "v2", revision: 2 }),
        true,
      );
      assert.equal(
        second.updateMemoryEntryCas(entry.id, 1, { body_md: "偷覆盖", revision: 2 }),
        false,
      );
      assert.equal(second.getMemoryEntry(entry.id)?.body_md, "v2");
    } finally {
      second.close();
    }
  });
});
