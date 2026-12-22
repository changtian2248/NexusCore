// C9 隐私开关说真话 + C1 身份地基第一刀。
// 核心证据是 canary：往记忆里埋一个独一无二的串，再看捕获适配器真正收到的
// 注入文本里有没有它。界面说关了不算数，模型上下文里查不到才算。
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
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
import { collectBackup } from "../src/backup/collect.js";
import { resolvePreset } from "../src/backup/presets.js";
import { resolveConfig } from "../src/config.js";
import { acquireInstanceLock } from "../src/instance-lock.js";
import { composeMemoryInjectionText } from "../src/memory/harness-control.js";

const TOKEN = "test-owner-token";
const CANARY = "CANARY-QINGNING-9f27d1-只该出现在记忆索引里";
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
  // A8：捕获适配器声明接了工具桥，注入模板才会列真工具（没接通的家明说调不了）。
  readonly tool_channel = "mcp_stdio" as const;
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
      yield { type: "harness.session", data: { harness_session_id: "cap-c9" } };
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
  const dir = dataDir ?? mkdtempSync(join(tmpdir(), "nexuscore-c9-"));
  if (dataDir === undefined) roots.push(dir);
  const capture = new CapturingAdapter();
  const app = await createApp(
    { NEXUSCORE_DATA_DIR: dir, NEXUSCORE_PORT: "0", NEXUSCORE_AUTH_TOKEN: TOKEN },
    [capture],
    {
      teams: { startWorker: false },
      missions: { startWorker: false },
      nxmAutomation: { startWorker: false },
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
  options: { body?: unknown; token?: string | null; headers?: Record<string, string> } = {},
): Promise<{ status: number; json: Json }> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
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

/** 建会话 + 授权用户作用域读写 + 埋 canary，返回会话 id。 */
async function sessionWithCanary(b: Booted, title: string): Promise<string> {
  b.app.memory.upsertEntry(
    { kind: "owner" },
    {
      scope_id: "scope_user_default",
      type: "user",
      title: `秘密偏好 ${CANARY}`,
      summary: CANARY,
      body_md: `这条记忆的正文里有 ${CANARY}，不读取的会话绝不能看见。`,
      tags: [],
      source_refs: [],
      idempotency_key: "c9-canary",
    },
  );
  const session = await b.app.runtime.createSession({ harness: "capture", title });
  b.app.memory.grantScope({ kind: "owner" }, "scope_user_default", {
    principal_kind: "session",
    principal_id: session.id,
    can_read: true,
    can_write: true,
    can_forget: true,
  });
  return session.id;
}

async function credentialFor(b: Booted, sessionId: string): Promise<string> {
  // A8：长效 nxs_ 不出服务端、签发明文的端点撤了。测试和模型一样，
  // 只能拿轮次 capability；同一轮重签即轮换。
  const session = b.app.store.getSession(sessionId)!;
  return b.app.toolBridge.issueCredential(session, `test-turn-${sessionId}`).capability;
}

const LONG_TEXT =
  "记住：以后都这样。请始终使用中文回答，并在每次修改完成后运行测试、类型检查与构建，确认没有回归后再交付。".repeat(
    2,
  ) + "这条长期偏好适用于本项目的所有后续协作、代码评审与文档输出，请不要忘记。";

describe("C9 隐私开关", () => {
  it("canary：默认会话上下文里有索引，不读取/完全无记忆里查不到一个字", async () => {
    const b = await boot();
    const id = await sessionWithCanary(b, "canary 会话");

    const send = async (text: string): Promise<string> => {
      const turn = await b.app.runtime.postMessage(id, text);
      await waitTurn(b.app, turn.turn_id);
      const input = b.capture.inputs.at(-1)!;
      // 这就是适配器会拼进提示词的全部记忆文本，不是界面状态。
      return input.memory_injection ? composeMemoryInjectionText(input.memory_injection) : "";
    };

    assert.ok((await send("默认模式")).includes(CANARY), "默认模式本该注入索引");

    await api(b, "PATCH", `/api/v1/sessions/${id}/memory-settings`, { body: { mode: "no_read" } });
    const noRead = await send("不读取模式");
    assert.ok(!noRead.includes(CANARY), "不读取的上下文里居然还有 canary");
    assert.ok(!noRead.includes("nexus_memory.search"), "不读取还给了检索工具");
    assert.ok(!noRead.includes("nexus_memory.index"));
    assert.ok(noRead.includes("nexus_memory.upsert"), "不读取不该顺带把写入也关了");
    assert.deepEqual(b.capture.inputs.at(-1)!.memory_injection!.scopes, []);

    await api(b, "PATCH", `/api/v1/sessions/${id}/memory-settings`, {
      body: { mode: "read_only" },
    });
    const readOnly = await send("不生成模式");
    assert.ok(readOnly.includes(CANARY), "不生成应该还能读");
    assert.ok(!readOnly.includes("nexus_memory.upsert"), "不生成还给了写入工具");
    assert.ok(!readOnly.includes("nexus_memory.forget"));

    await api(b, "PATCH", `/api/v1/sessions/${id}/memory-settings`, { body: { mode: "disabled" } });
    assert.equal(await send("完全无记忆"), "");
  });

  it("工具通道服务端强制：每种模式该拒的全拒，改设置立刻生效", async () => {
    const b = await boot();
    const id = await sessionWithCanary(b, "工具闸会话");
    const token = await credentialFor(b, id);
    const tool = (name: string, body: unknown) =>
      api(b, "POST", `/api/v1/memory/tools/${name}`, { body, token });
    const search = { scope_id: "scope_user_default", query: "秘密" };
    const upsert = {
      scope_id: "scope_user_default",
      type: "project",
      title: "工具写入",
      summary: "s",
      body_md: "正文",
      tags: [],
      source_refs: [],
    };
    const entryId = b.app.memory.store.listAllMemoryEntries()[0]!.id;
    const forget = { scope_id: "scope_user_default", entry_id: entryId, reason: "x", mode: "archive" };

    assert.equal((await tool("nexus_memory.search", search)).status, 200);

    await api(b, "PATCH", `/api/v1/sessions/${id}/memory-settings`, { body: { mode: "no_read" } });
    for (const [name, body] of [
      ["nexus_memory.index", { scope_id: "scope_user_default" }],
      ["nexus_memory.search", search],
      ["nexus_memory.read", { scope_id: "scope_user_default", entry_id: entryId }],
      ["nexus_memory.forget", forget],
    ] as const) {
      const res = await tool(name, body);
      assert.equal(res.status, 403, `${name} 在 no_read 下没被拒`);
      assert.equal(res.json.error.details.session_memory_mode, "no_read");
    }
    assert.equal((await tool("nexus_memory.upsert", upsert)).status, 200);

    await api(b, "PATCH", `/api/v1/sessions/${id}/memory-settings`, { body: { mode: "read_only" } });
    assert.equal((await tool("nexus_memory.search", search)).status, 200);
    assert.equal((await tool("nexus_memory.upsert", upsert)).status, 403);
    assert.equal((await tool("nexus_memory.forget", forget)).status, 403);
    assert.equal(
      (
        await tool("nexus_memory.propose_rule", {
          scope_id: "scope_user_default",
          title: "t",
          rationale: "r",
          proposed_rule: "p",
          source_entry_ids: [],
        })
      ).status,
      403,
    );

    await api(b, "PATCH", `/api/v1/sessions/${id}/memory-settings`, { body: { mode: "disabled" } });
    assert.equal((await tool("nexus_memory.search", search)).status, 403);
    assert.equal((await tool("nexus_memory.upsert", upsert)).status, 403);

    // ?mode= 预览也绕不过：关了读取时预览 default 拿不到索引。
    const preview = await api(b, "GET", `/api/v1/sessions/${id}/memory-injection?mode=default`);
    assert.equal(preview.status, 403);
  });

  it("提取：disabled/read_only/关自动提取都不入队；入队后关掉，执行时跳过并抹原文", async () => {
    const b = await boot();
    const id = await sessionWithCanary(b, "提取会话");
    const enqueue = (turnId: string) =>
      b.app.memoryAutomation.enqueueExtractForTurn({
        sessionId: id,
        turnId,
        userText: LONG_TEXT,
        assistantText: "好的，我记住了这条长期偏好，后续会严格遵守并在每次交付前跑完测试。",
        turnStatus: "succeeded",
      });

    // 完全无记忆但没单独关提取——正是任务书点名的那个 bug。
    b.app.memory.patchSessionMemorySettings(id, { mode: "disabled", extract_enabled: true });
    assert.equal(enqueue("t-disabled"), null);
    b.app.memory.patchSessionMemorySettings(id, { mode: "read_only" });
    assert.equal(enqueue("t-ro"), null);
    b.app.memory.patchSessionMemorySettings(id, { mode: "default", extract_enabled: false });
    assert.equal(enqueue("t-off"), null);
    assert.equal(b.app.memory.store.listAllMemoryJobs().length, 0);

    b.app.memory.patchSessionMemorySettings(id, { extract_enabled: true });
    const job = enqueue("t-real");
    assert.ok(job !== null);
    // 入队之后用户才关记忆：执行前复查，跳过且 payload 不留原文。
    b.app.memory.patchSessionMemorySettings(id, { mode: "disabled" });
    await b.app.memoryAutomation.tick();
    const row = b.app.memory.store.getMemoryJob(job.id)!;
    assert.equal(row.status, "skipped");
    assert.ok(!row.payload_json.includes("始终使用中文"), "payload 里还留着对话原文");
    assert.equal(
      b.app.memory.store.listAllMemoryEntries().filter((e) => e.title !== `秘密偏好 ${CANARY}`).length,
      0,
    );
  });

  it("删会话：预览说清连带，删完事件/回合/来源/payload/凭据全清，备份里也没有", async () => {
    const b = await boot();
    const id = await sessionWithCanary(b, "要删的会话");
    const token = await credentialFor(b, id);
    const turn = await b.app.runtime.postMessage(id, LONG_TEXT);
    await waitTurn(b.app, turn.turn_id);
    // 派生记忆（带来源）+ 带原文的提取 job。
    const remembered = await api(b, "POST", `/api/v1/sessions/${id}/memory/remember`, {
      body: { title: "从这个会话记住的", content: "派生内容" },
    });
    assert.equal(remembered.status, 201);
    assert.deepEqual(remembered.json.entry.source_refs, [`session:${id}`]);
    assert.ok(
      b.app.memoryAutomation.enqueueExtractForTurn({
        sessionId: id,
        turnId: turn.turn_id,
        userText: LONG_TEXT,
        assistantText: "好的，我记住了这条长期偏好，后续会严格遵守并在每次交付前跑完测试。",
        turnStatus: "succeeded",
      }) !== null,
    );

    const preview = await api(b, "GET", `/api/v1/sessions/${id}/deletion-preview`);
    assert.equal(preview.status, 200);
    assert.equal(preview.json.counts.turns, 1);
    assert.ok(preview.json.counts.events > 0);
    assert.equal(preview.json.counts.memory_source_refs, 1);
    assert.equal(preview.json.counts.memory_jobs, 1);
    assert.ok(preview.json.counts.credentials >= 1, "轮次凭据该进删除预览");
    assert.deepEqual(preview.json.blockers, []);
    assert.ok(preview.json.retained.length > 0, "预览得说清删完还留什么");

    const deleted = await api(b, "DELETE", `/api/v1/sessions/${id}`, { body: {} });
    assert.equal(deleted.status, 200, JSON.stringify(deleted.json));
    assert.equal(b.app.store.getSession(id), undefined);
    assert.equal(b.app.store.sessionDeletionCounts(id).events, 0);
    assert.equal(b.app.store.sessionDeletionCounts(id).turns, 0);
    assert.equal(b.app.memory.store.listAllMemoryJobs().length, 0, "带原文的 job 还在");
    const derived = b.app.memory.store.getMemoryEntry(remembered.json.entry.id)!;
    assert.deepEqual(JSON.parse(derived.source_refs_json), [], "来源引用没摘干净");
    assert.equal(b.app.memory.store.listGrantsForPrincipal("session", id).length, 0);
    // 凭据跟着会话一起没了。
    assert.equal(
      (await api(b, "POST", "/api/v1/memory/tools/nexus_memory.search", {
        body: { scope_id: "scope_user_default" },
        token,
      })).status,
      401,
    );
    // 视图文件里也不该再有会话 id。
    const view = readFileSync(
      join(b.dir, "memory", "views", "scope_user_default", "MEMORY.md"),
      "utf8",
    );
    assert.ok(!view.includes(id));

    const collected = await collectBackup({
      store: b.app.store,
      dataDir: b.dir,
      homeDir: b.dir,
      scope: { mode: "harnesses", harnesses: ["capture"] },
      preset: resolvePreset({ preset: "settings" }, []),
      include_sessions: true,
      excluded_session_ids: b.app.memory.backupExcludedSessionIds(),
    });
    assert.ok(!collected.files.some((f) => f.data.toString("utf8").includes(id)));
  });

  it("删会话连派生记忆一起删；被团队引用的会话拒绝并说清为什么", async () => {
    const b = await boot();
    const id = await sessionWithCanary(b, "连带删");
    const remembered = await api(b, "POST", `/api/v1/sessions/${id}/memory/remember`, {
      body: { title: "派生", content: "内容" },
    });
    const res = await api(b, "DELETE", `/api/v1/sessions/${id}`, {
      body: { delete_derived_memories: true },
    });
    assert.equal(res.json.derived_memories_deleted, 1);
    assert.equal(b.app.memory.store.getMemoryEntry(remembered.json.entry.id), undefined);

    const parent = await b.app.runtime.createSession({ harness: "capture", title: "团队父会话" });
    b.app.store.db
      .prepare(
        "INSERT INTO teams (id, name, parent_session_id, status, max_messages, created_at, updated_at) VALUES (?, ?, ?, 'active', 10, ?, ?)",
      )
      .run("team-c9", "t", parent.id, "2026-01-01", "2026-01-01");
    const preview = await api(b, "GET", `/api/v1/sessions/${parent.id}/deletion-preview`);
    assert.ok(preview.json.blockers.some((x: string) => x.includes("团队")));
    assert.equal((await api(b, "DELETE", `/api/v1/sessions/${parent.id}`, { body: {} })).status, 409);
    assert.ok(b.app.store.getSession(parent.id) !== undefined);
  });

  it("备份：私有和关记忆的会话默认不进，显式勾选才进，清单只报数量不报标题", async () => {
    const b = await boot();
    const normal = await b.app.runtime.createSession({ harness: "capture", title: "普通会话" });
    const priv = await b.app.runtime.createSession({ harness: "capture", title: "我的秘密日记" });
    const off = await b.app.runtime.createSession({ harness: "capture", title: "关了记忆的" });
    await api(b, "PATCH", `/api/v1/sessions/${priv.id}/memory-settings`, { body: { private: true } });
    await api(b, "PATCH", `/api/v1/sessions/${off.id}/memory-settings`, { body: { mode: "disabled" } });

    const collect = (excluded: ReadonlySet<string>) =>
      collectBackup({
        store: b.app.store,
        dataDir: b.dir,
        homeDir: b.dir,
        scope: { mode: "harnesses", harnesses: ["capture"] },
        preset: resolvePreset({ preset: "settings" }, []),
        include_sessions: true,
        excluded_session_ids: excluded,
      });
    const byDefault = await collect(b.app.memory.backupExcludedSessionIds());
    const text = byDefault.files.map((f) => f.data.toString("utf8")).join("\n");
    assert.ok(text.includes(normal.id));
    assert.ok(!text.includes(priv.id) && !text.includes(off.id));
    assert.ok(!JSON.stringify(byDefault.manifest).includes("我的秘密日记"), "清单泄了私有会话标题");
    assert.ok(
      (byDefault.manifest["skipped"] as { reason: string }[]).some((s) => s.reason.includes("2 个")),
    );

    const explicit = await collect(new Set());
    assert.ok(explicit.files.map((f) => f.data.toString("utf8")).join("\n").includes(priv.id));
  });

  it("记住可选作用域/类型且关写入时拒绝；忘记在任何模式下用户都能用", async () => {
    const b = await boot();
    const id = await sessionWithCanary(b, "记住忘记");
    const scope = b.app.memory.createScope(
      { kind: "owner" },
      { kind: "project", owner: "owner", name: "项目", access_policy: "granted" },
    );
    // C7：会话里只能记到绑定的作用域；这个项目作用域先显式共享给它。
    assert.equal(
      (await api(b, "POST", `/api/v1/sessions/${id}/memory/remember`, {
        body: { scope_id: scope.id, title: "没绑上", content: "x" },
      })).status,
      403,
    );
    b.app.memory.grantScope({ kind: "owner" }, scope.id, {
      principal_kind: "session", principal_id: id, can_read: true, can_write: true, can_forget: false,
    });
    const res = await api(b, "POST", `/api/v1/sessions/${id}/memory/remember`, {
      body: { scope_id: scope.id, type: "feedback", title: "反馈一条", content: "别再这样" },
    });
    assert.equal(res.status, 201);
    assert.equal(res.json.entry.scope_id, scope.id);
    assert.equal(res.json.entry.type, "feedback");

    await api(b, "PATCH", `/api/v1/sessions/${id}/memory-settings`, { body: { mode: "disabled" } });
    assert.equal(
      (await api(b, "POST", `/api/v1/sessions/${id}/memory/remember`, {
        body: { title: "不该进去", content: "x" },
      })).status,
      403,
    );
    const forgotten = await api(b, "POST", `/api/v1/sessions/${id}/memory/forget`, {
      body: { scope_id: scope.id, entry_id: res.json.entry.id, mode: "delete" },
    });
    assert.equal(forgotten.status, 200);
    assert.equal(b.app.memory.store.getMemoryEntry(res.json.entry.id), undefined);
  });
});

describe("C1 身份", () => {
  it("无凭据/伪造凭据/自报头全是 401，自报头也改不了会话身份", async () => {
    const b = await boot();
    const a = await sessionWithCanary(b, "会话 A");
    const other = await b.app.runtime.createSession({ harness: "capture", title: "会话 B" });
    const search = { scope_id: "scope_user_default", query: "秘密" };
    const path = "/api/v1/memory/tools/nexus_memory.search";

    assert.equal((await api(b, "POST", path, { body: search, token: null })).status, 401);
    assert.equal((await api(b, "POST", path, { body: search, token: "nxs_deadbeef" })).status, 401);
    // 以前这个头就能自称任意会话，不带头更是直接 owner。
    assert.equal(
      (await api(b, "POST", path, {
        body: search,
        token: null,
        headers: { "x-nexus-session-id": a },
      })).status,
      401,
    );
    assert.equal(
      (await api(b, "POST", path, {
        body: search,
        token: null,
        headers: { "x-nexus-reviewer-id": "r1" },
      })).status,
      401,
    );

    // C7 后两个普通会话都自动绑用户作用域，所以拿一个只共享给 A 的
    // 作用域验身份：B 的凭据配上 A 的自报头，还是 B，照样读不到。
    const onlyA = b.app.memory.createScope(
      { kind: "owner" },
      { kind: "project", owner: "owner", name: "只给 A", access_policy: "granted" },
    );
    b.app.memory.grantScope({ kind: "owner" }, onlyA.id, {
      principal_kind: "session", principal_id: a, can_read: true, can_write: false, can_forget: false,
    });
    const tokenB = await credentialFor(b, other.id);
    assert.equal(
      (await api(b, "POST", path, {
        body: { scope_id: onlyA.id, query: "" },
        token: tokenB,
        headers: { "x-nexus-session-id": a },
      })).status,
      403,
    );
    // 传任意 scope_id 也扩大不了权限。
    const tokenA = await credentialFor(b, a);
    const secretScope = b.app.memory.createScope(
      { kind: "owner" },
      { kind: "project", owner: "owner", name: "没授权的", access_policy: "granted" },
    );
    assert.equal(
      (await api(b, "POST", path, { body: { scope_id: secretScope.id }, token: tokenA })).status,
      403,
    );
  });

  it("轮次凭据只能碰工具端点：决策、备份、事件、会话管理全 403", async () => {
    const b = await boot();
    const id = await sessionWithCanary(b, "越权会话");
    const token = await credentialFor(b, id);
    for (const [method, path, body] of [
      ["POST", "/api/v1/missions/m1/decisions/d1/respond", { response: "approve" }],
      ["POST", "/api/v1/missions/m1/budget/increase", { amount_tokens: 1 }],
      ["GET", "/api/v1/events?after_seq=0", undefined],
      ["GET", "/api/v1/sessions", undefined],
      ["POST", "/api/v1/sessions", { harness: "capture", permission_mode: "bypassPermissions" }],
      ["POST", "/api/v1/backups", {}],
      ["PATCH", `/api/v1/sessions/${id}/memory-settings`, { mode: "default" }],
      ["POST", `/api/v1/sessions/${id}/credential`, undefined],
      ["DELETE", `/api/v1/sessions/${id}`, {}],
    ] as const) {
      const res = await api(b, method, path, { ...(body ? { body } : {}), token });
      assert.equal(res.status, 403, `${method} ${path} 没被拒（${res.status}）`);
    }
  });

  it("凭据轮换吊销旧的，库里只有哈希；responded_by 写真身份且 Agent 回应被拒", async () => {
    const b = await boot();
    const id = await sessionWithCanary(b, "轮换会话");
    const first = await credentialFor(b, id);
    const second = await credentialFor(b, id);
    const path = "/api/v1/memory/tools/nexus_memory.search";
    const body = { scope_id: "scope_user_default" };
    assert.equal((await api(b, "POST", path, { body, token: first })).status, 401);
    assert.equal((await api(b, "POST", path, { body, token: second })).status, 200);
    const rows = b.app.toolBridge.store.listCredentials(id);
    assert.ok(rows.length >= 2);
    assert.ok(rows.every((r) => !r.token_hash.includes("nxt_") && r.token_hash.length === 64));
    // A8：长效 nxs_ 就算服务端内部签过，拿着它敲 HTTP 也一律 403。
    const longLived = b.app.identity.issueSessionCredential(id).credential;
    assert.equal((await api(b, "POST", path, { body, token: longLived })).status, 403);
    assert.equal((await api(b, "GET", "/api/v1/sessions", { token: longLived })).status, 403);

    // 服务层也拒 Agent 回应，不只靠路由。
    assert.throws(
      () =>
        b.app.decisions.respondDecision("m", "d", { response: "approve" }, {
          kind: "session",
          id,
          credentialId: "c",
          scopes: ["memory:tools"],
        }),
      /只有用户本人/,
    );
  });

  it("单实例锁：同目录第二个 runtime 拒绝，关掉之后能再起，陈旧锁能回收", async () => {
    const b = await boot();
    await assert.rejects(() => boot(b.dir), /已经有一个 NexusCore runtime 在跑/);
    await b.app.close();
    booted.splice(booted.indexOf(b.app), 1);
    const again = await boot(b.dir);
    await again.app.close();
    booted.splice(booted.indexOf(again.app), 1);

    // 崩溃留下的锁（pid 不存在）不该把用户永久锁在门外。
    const dir = mkdtempSync(join(tmpdir(), "nexuscore-lock-"));
    roots.push(dir);
    mkdirSync(join(dir, "runtime"), { recursive: true });
    writeFileSync(
      join(dir, "runtime", "instance.lock"),
      JSON.stringify({ pid: 999_999, hostname: (await import("node:os")).hostname(), started_at: "x" }),
    );
    const lock = acquireInstanceLock(dir);
    assert.throws(() => acquireInstanceLock(dir), /已经有一个/);
    lock.release();
    acquireInstanceLock(dir).release();
  });

  it("远程：非回环绑定给了静态 token 也拒绝启动", () => {
    assert.throws(
      () =>
        resolveConfig({
          NEXUSCORE_HOST: "0.0.0.0",
          NEXUSCORE_AUTH_TOKEN: "static-token",
          NEXUSCORE_DATA_DIR: "/tmp/x",
        }),
      /远程模式已禁用/,
    );
    assert.equal(resolveConfig({ NEXUSCORE_DATA_DIR: "/tmp/x" }).host, "127.0.0.1");
  });
});
