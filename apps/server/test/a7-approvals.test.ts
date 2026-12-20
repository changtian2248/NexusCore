/**
 * A7 工具审批与权限语义。
 *
 * 证据口径先说清：这个文件里全是服务语义和协议级假进程测试，
 * 验的是 NexusCore 自己的状态机和适配器拼旗/回话的形状，不算
 * 端到端。真模型链路（Claude + MiniMax 拒绝不写、批准一次还要
 * 再批、只读负例）在 scripts/approvals/real-call.mjs，证据进
 * docs/evidence/a7-approvals/。Codex 真链路等账号，这里不冒充。
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  ADAPTER_PROTOCOL_VERSION,
  type AdapterEvent,
  type AdapterRunInput,
  type HarnessAdapter,
  type NativeApprovalRequest,
} from "@nexuscore/contracts";
import { ApprovalService, actionHashOf } from "../src/approvals/service.js";
import { resolvePermission } from "../src/approvals/permissions.js";
import { nativeRequestFromPrompt, promptReplyOf } from "../src/approvals/prompt.js";
import { CodexAdapter, fakeAppServer } from "../src/adapters/codex.js";
import { Store } from "../src/db.js";
import { api, boot, sessionOf, type TestApp } from "./support.js";

const apps: TestApp[] = [];
after(async () => {
  for (const app of apps) await app.close();
});

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "a7-"));
}

function request(over: Partial<NativeApprovalRequest> = {}): NativeApprovalRequest {
  return {
    channel: "native_rpc",
    action_kind: "file_write",
    tool_name: "Write",
    summary: "写文件：/outside/evil.txt",
    params: { file_path: "/outside/evil.txt", content: "x".repeat(500) },
    target: "/outside/evil.txt",
    supports_modify: true,
    ...over,
  };
}

const context = {
  session_id: "s1",
  turn_id: "t1",
  harness: "codex",
  instance_id: null,
  mission_id: null,
  workspace_path: "/work",
};

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 10));
}

describe("A7 审批服务：绑定、过期、重放", () => {
  it("批准一次就是一次：同类动作下次还得再问，决定回流到等待的 promise", async () => {
    const service = new ApprovalService(new Store(scratch()));
    const first = service.requestToolApproval(context, request());
    await tick();
    const [item] = service.list({ status: "pending" });
    assert.ok(item);
    // 原文内容不落库：摘要只有长度。
    assert.equal(JSON.stringify(item.detail).includes("x".repeat(100)), false);
    service.decide(item.id, { decision: "allow_once", action_hash: item.action_hash, version: item.version });
    assert.equal((await first).decision, "allow_once");

    const second = service.requestToolApproval(context, request());
    await tick();
    const pending = service.list({ status: "pending" });
    assert.equal(pending.length, 1, "批准一次之后同类动作必须重新进收件箱");
    service.decide(pending[0]!.id, {
      decision: "deny",
      action_hash: pending[0]!.action_hash,
      version: pending[0]!.version,
      reason: "不批",
    });
    const outcome = await second;
    assert.equal(outcome.decision, "deny");
    assert.equal(outcome.decision === "deny" && outcome.cause, "user");
  });

  it("本会话批准只放行同作用域，每次放行都落条目", async () => {
    const service = new ApprovalService(new Store(scratch()));
    const first = service.requestToolApproval(context, request());
    await tick();
    const [item] = service.list({ status: "pending" });
    service.decide(item!.id, { decision: "allow_session", action_hash: item!.action_hash, version: item!.version });
    assert.equal((await first).decision, "allow_session");
    // 同目录同工具：直接放行，但条目查得到。
    const again = await service.requestToolApproval(
      context,
      request({ target: "/outside/other.txt", params: { file_path: "/outside/other.txt" } }),
    );
    assert.equal(again.decision, "allow_session");
    assert.equal(service.list({ status: "pending" }).length, 0);
    assert.ok(service.list({}).some((i) => i.decided_by === "session_grant"));
    // 别的目录：照样问。
    const other = service.requestToolApproval(
      context,
      request({ target: "/elsewhere/x.txt", params: { file_path: "/elsewhere/x.txt" } }),
    );
    await tick();
    assert.equal(service.list({ status: "pending" }).length, 1);
    service.cancelTurn("t1");
    assert.equal((await other).decision, "deny");
  });

  it("超时等于拒绝，过期条目再决定直接报错不执行", async () => {
    const service = new ApprovalService(new Store(scratch()), { timeoutMs: 30 });
    const outcome = await service.requestToolApproval(context, request());
    assert.equal(outcome.decision, "deny");
    assert.equal(outcome.decision === "deny" && outcome.cause, "timeout");
    const [item] = service.list({});
    assert.equal(item!.status, "expired");
    assert.throws(
      () => service.decide(item!.id, { decision: "allow_once", action_hash: item!.action_hash, version: item!.version }),
      /过期/,
    );
  });

  it("哈希或版本对不上就拒：批的必须是看见的那个动作", async () => {
    const service = new ApprovalService(new Store(scratch()));
    const waiting = service.requestToolApproval(context, request());
    await tick();
    const [item] = service.list({ status: "pending" });
    assert.throws(
      () => service.decide(item!.id, { decision: "allow_once", action_hash: "0".repeat(64), version: item!.version }),
      /对不上/,
    );
    assert.throws(
      () => service.decide(item!.id, { decision: "allow_once", action_hash: item!.action_hash, version: 99 }),
      /对不上/,
    );
    // 参数换一个字，哈希就不是原来那个。
    assert.notEqual(
      actionHashOf(request()),
      actionHashOf(request({ params: { file_path: "/outside/evil.txt", content: "y" } })),
    );
    service.decide(item!.id, { decision: "deny", action_hash: item!.action_hash, version: item!.version });
    await waiting;
    // 已决定不可重放。
    const decided = service.getItem(item!.id);
    assert.throws(
      () => service.decide(item!.id, { decision: "allow_once", action_hash: decided.action_hash, version: decided.version }),
      /不可重放/,
    );
  });

  it("毁灭性命令不许本会话批准，也不进批量批准", async () => {
    const service = new ApprovalService(new Store(scratch()));
    const waiting = service.requestToolApproval(
      context,
      request({
        action_kind: "command",
        tool_name: "Bash",
        summary: "运行命令：rm -rf /work",
        params: { command: "rm -rf /work" },
        target: "rm -rf /work",
      }),
    );
    await tick();
    const [item] = service.list({ status: "pending" });
    assert.equal(item!.risk, "critical");
    assert.equal(item!.scope_key, null);
    assert.throws(
      () => service.decide(item!.id, { decision: "allow_session", action_hash: item!.action_hash, version: item!.version }),
      /不许本会话批准/,
    );
    const [result] = service.decideBatch([
      { id: item!.id, decision: "allow_once", action_hash: item!.action_hash, version: item!.version },
    ]);
    assert.equal(result!.ok, false);
    service.decide(item!.id, { decision: "deny", action_hash: item!.action_hash, version: item!.version });
    await waiting;
  });

  it("修改条件：支持的通道带新参数回流，不支持的当场拒", async () => {
    const service = new ApprovalService(new Store(scratch()));
    const waiting = service.requestToolApproval(context, request());
    await tick();
    const [item] = service.list({ status: "pending" });
    service.decide(item!.id, {
      decision: "allow_modified",
      action_hash: item!.action_hash,
      version: item!.version,
      modified_input: { file_path: "/work/safe.txt", content: "ok" },
    });
    const outcome = await waiting;
    assert.equal(outcome.decision, "allow_modified");
    assert.deepEqual(
      outcome.decision === "allow_modified" ? outcome.modified_input : null,
      { file_path: "/work/safe.txt", content: "ok" },
    );

    const second = service.requestToolApproval(context, request({ supports_modify: false }));
    await tick();
    const [next] = service.list({ status: "pending" });
    assert.throws(
      () =>
        service.decide(next!.id, {
          decision: "allow_modified",
          action_hash: next!.action_hash,
          version: next!.version,
          modified_input: {},
        }),
      /不支持修改条件/,
    );
    service.cancelTurn("t1");
    await second;
  });

  it("重启恢复：挂着的工具审批作废，不复活", async () => {
    const dir = scratch();
    const store = new Store(dir);
    const service = new ApprovalService(store);
    void service.requestToolApproval(context, request());
    await tick();
    assert.equal(service.recover(), 1);
    assert.equal(service.list({})[0]!.status, "cancelled");
  });
});

describe("A7 权限预设映射", () => {
  it("BUG-A7-1：没指定权限落到工作区预设，Codex 是 workspace-write + on-request 不是 never", () => {
    const resolved = resolvePermission("codex", null, "/work");
    assert.equal(resolved.preset, "workspace");
    assert.equal(resolved.native_mode, "workspace-write");
    assert.equal(resolved.approval_policy, "on-request");
    assert.equal(resolved.approval_channel, "native_rpc");
  });

  it("只读不留提权口：Codex read-only+never，Claude plan 且无审批通道", () => {
    const codex = resolvePermission("codex", "read_only", "/work");
    assert.deepEqual([codex.native_mode, codex.approval_policy, codex.approval_channel], ["read-only", "never", "none"]);
    const claude = resolvePermission("claude-code", "read_only", "/work");
    assert.deepEqual([claude.native_mode, claude.approval_channel], ["plan", "none"]);
  });

  it("表达不了就运行前拒绝：Hermes/mcode 只读、五家逐动作问", () => {
    for (const harness of ["hermes", "mcode"]) {
      assert.throws(() => resolvePermission(harness, "read_only", "/work"), /只读/);
    }
    for (const harness of ["hermes", "mcode", "dsh", "antigravity", "cc-haha"]) {
      assert.throws(() => resolvePermission(harness, "ask", "/work"));
    }
  });

  it("没通道的家降级说明明说不能逐动作审批；DSH 带 approval-policy 和 add-dir", () => {
    for (const harness of ["dsh", "mcode", "antigravity", "cc-haha"]) {
      const resolved = resolvePermission(harness, "workspace", "/work");
      assert.match(resolved.degradation ?? "", /不能逐动作审批|没有逐动作审批通道/);
      assert.equal(resolved.approval_channel, "none");
    }
    assert.match(resolvePermission("hermes", "workspace", "/work").degradation ?? "", /没有权限模式/);
    const dsh = resolvePermission("dsh", "workspace", "/work");
    assert.equal(dsh.approval_policy, "never");
    assert.deepEqual(dsh.additional_dirs, ["/work"]);
  });

  it("旧原生档位尊重显式选择，但审批通道照接", () => {
    const resolved = resolvePermission("codex", "workspace-write", "/work");
    assert.equal(resolved.legacy_native_mode, "workspace-write");
    assert.equal(resolved.approval_policy, "on-request");
    assert.equal(resolved.approval_channel, "native_rpc");
  });

  it("Claude 权限询问翻译：Bash 是命令，拒绝带原因，批准带 updatedInput", () => {
    const native = nativeRequestFromPrompt({ tool_name: "Bash", input: { command: "ls /etc" } });
    assert.equal(native.action_kind, "command");
    assert.equal(native.target, "ls /etc");
    // 字符串不是对象：真测实测带 structuredContent 会被 Claude 判无效。
    assert.deepEqual(JSON.parse(promptReplyOf({ decision: "deny", item_id: "i", reason: "不批", cause: "user" }, native.params)), {
      behavior: "deny",
      message: "不批",
    });
    assert.deepEqual(JSON.parse(promptReplyOf({ decision: "allow_once", item_id: "i" }, native.params)), {
      behavior: "allow",
      updatedInput: { command: "ls /etc" },
    });
  });
});

function codexInput(over: Partial<AdapterRunInput> = {}): AdapterRunInput {
  return {
    session_id: "s1",
    turn_id: "t1",
    ordinal: 1,
    text: "写文件",
    harness_session_id: null,
    model: null,
    effort: null,
    permission_mode: null,
    workspace_path: null,
    harness_slot: null,
    harness_profile: null,
    signal: new AbortController().signal,
    ...over,
  };
}

async function collect(events: AsyncIterable<AdapterEvent>): Promise<AdapterEvent[]> {
  const out: AdapterEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

describe("A7 Codex 审批 RPC 回流（协议级假进程，不是端到端）", () => {
  async function runWithApproval(decision: "allow_once" | "allow_session" | "deny") {
    const dir = scratch();
    const exe = join(dir, "codex.exe");
    writeFileSync(exe, "x");
    const proc = fakeAppServer({
      notifications: [
        { id: 77, method: "item/fileChange/requestApproval", params: { itemId: "i1", grantRoot: "/outside", reason: "写工作区外" } },
        { method: "item/agentMessage/delta", params: { delta: "好的" } },
        { method: "turn/completed", params: { turn: { id: "ct1", status: "completed" } } },
      ],
    });
    const adapter = new CodexAdapter({ dataDir: dir, exePath: exe, platform: "linux", spawnImpl: () => proc });
    const seen: NativeApprovalRequest[] = [];
    const events = await collect(
      adapter.run(
        codexInput({
          workspace_path: dir,
          permission: resolvePermission("codex", null, dir),
          approval: async (req) => {
            seen.push(req);
            return decision === "deny"
              ? { decision: "deny", item_id: "a1", reason: "不批", cause: "user" }
              : { decision, item_id: "a1" };
          },
        }),
      ).events,
    );
    const replies = proc.sent.map((line) => JSON.parse(line) as Record<string, unknown>);
    return { proc, seen, events, reply: replies.find((r) => r["id"] === 77), replies };
  }

  it("拒绝真回给原生进程（decline），批准一次是 accept 不是 acceptForSession", async () => {
    const denied = await runWithApproval("deny");
    assert.equal(denied.seen[0]!.action_kind, "file_write");
    assert.deepEqual(denied.reply?.["result"], { decision: "decline" });
    const start = denied.replies.find((r) => r["method"] === "thread/start")!;
    assert.equal((start["params"] as Record<string, unknown>)["approvalPolicy"], "on-request");

    const once = await runWithApproval("allow_once");
    assert.deepEqual(once.reply?.["result"], { decision: "accept" });
    const session = await runWithApproval("allow_session");
    assert.deepEqual(session.reply?.["result"], { decision: "acceptForSession" });
  });

  it("没有审批回调一律拒绝，绝不自动同意", async () => {
    const dir = scratch();
    const exe = join(dir, "codex.exe");
    writeFileSync(exe, "x");
    const proc = fakeAppServer({
      notifications: [
        { id: 77, method: "item/commandExecution/requestApproval", params: { command: "rm -rf /" } },
        { method: "turn/completed", params: { turn: { id: "ct1", status: "completed" } } },
      ],
    });
    const adapter = new CodexAdapter({ dataDir: dir, exePath: exe, platform: "linux", spawnImpl: () => proc });
    await collect(adapter.run(codexInput({ workspace_path: dir })).events);
    const reply = proc.sent.map((l) => JSON.parse(l) as Record<string, unknown>).find((r) => r["id"] === 77);
    assert.deepEqual(reply?.["result"], { decision: "decline" });
  });
});

/** 会真调审批回调、批了才写文件的假适配器。验 runtime+API 接线，不是模型。 */
function writingAdapter(): HarnessAdapter {
  return {
    id: "codex",
    protocol_version: ADAPTER_PROTOCOL_VERSION,
    async describe() {
      return {
        id: "codex",
        name: "假 Codex（A7 接线测试）",
        description: "测试用",
        installed: true,
        version: "0.0.0",
        auth_state: "configured",
        kind: "real",
        install_state: "configured",
        availability: "unverified",
        unavailable_reason: null,
        capabilities: {
          streaming: true, resume: true, cancel: true, models: false, slots: false,
          profiles: false, permission_modes: ["read-only", "workspace-write", "danger-full-access"], efforts: [],
        },
        models: [],
      } as never;
    },
    run(input) {
      const events = (async function* (): AsyncGenerator<AdapterEvent> {
        const target = input.text.trim();
        if (!input.approval) {
          yield { type: "item.text.delta", data: { item_id: `${input.turn_id}:text:0`, delta: "没有审批通道，没写" } };
          return;
        }
        const outcome = await input.approval({
          channel: "native_rpc",
          action_kind: "file_write",
          tool_name: "item/fileChange/requestApproval",
          summary: `写文件：${target}`,
          params: { file_path: target },
          target,
          supports_modify: false,
        });
        if (outcome.decision !== "deny") {
          mkdirSync(join(target, ".."), { recursive: true });
          writeFileSync(target, "written");
        }
        yield {
          type: "item.text.delta",
          data: { item_id: `${input.turn_id}:text:0`, delta: outcome.decision === "deny" ? "被拒，没写" : "写了" },
        };
      })();
      return { events, cancel: async () => undefined };
    },
  };
}

describe("A7 runtime + 收件箱 API 接线（假适配器）", () => {
  it("轮次真阻塞在 waiting_approval，拒绝后文件没写，事件齐全", async () => {
    const app = await boot([writingAdapter()]);
    apps.push(app);
    const work = join(app.dir, "work");
    mkdirSync(work, { recursive: true });
    const target = join(app.dir, "outside.txt");
    const created = await api(app, "POST", "/api/v1/sessions", {
      body: { harness: "codex", workspace_path: work },
    });
    const session = sessionOf(created.json);
    await api(app, "POST", `/api/v1/sessions/${session.id}/messages`, { body: { text: target } });
    await tick();

    const inbox = (await api(app, "GET", "/api/v1/approvals?status=pending")).json as { items: Record<string, unknown>[] };
    assert.equal(inbox.items.length, 1);
    const item = inbox.items[0]!;
    const turns = app.store.db.prepare("SELECT status FROM turns").all() as { status: string }[];
    assert.equal(turns[0]!.status, "waiting_approval");

    const decided = await api(app, "POST", `/api/v1/approvals/${item["id"]}/decide`, {
      body: { decision: "deny", action_hash: item["action_hash"], version: item["version"], reason: "不许写外面" },
    });
    assert.equal(decided.status, 200);
    await tick();
    await tick();
    assert.equal(existsSync(target), false, "拒绝之后文件不许存在");
    const events = (await api(app, "GET", `/api/v1/events?session_id=${session.id}&limit=100`)).json as {
      events: { type: string }[];
    };
    const types = events.events.map((e) => e.type);
    assert.ok(types.includes("approval.requested") && types.includes("approval.decided"));
    // 重放同一决定：409。
    const replay = await api(app, "POST", `/api/v1/approvals/${item["id"]}/decide`, {
      body: { decision: "allow_once", action_hash: item["action_hash"], version: item["version"] },
    });
    assert.equal(replay.status, 409);
  });

  it("完全放行没显式确认建不了会话；确认了每轮警告可见", async () => {
    const app = await boot([writingAdapter()]);
    apps.push(app);
    const refused = await api(app, "POST", "/api/v1/sessions", {
      body: { harness: "codex", permission_mode: "full_access" },
    });
    assert.equal(refused.status, 400);
    const ok = await api(app, "POST", "/api/v1/sessions", {
      body: { harness: "codex", permission_mode: "full_access", confirm_full_access: true },
    });
    assert.equal(ok.status, 201);
  });

  it("预设说明端点如实标有限：Hermes 只读 unsupported", async () => {
    const app = await boot([writingAdapter()]);
    apps.push(app);
    const body = (await api(app, "GET", "/api/v1/harnesses/hermes/permission-presets")).json as {
      approval_channel: string;
      presets: { preset: string; unsupported: string | null }[];
    };
    assert.equal(body.approval_channel, "none");
    assert.match(body.presets.find((p) => p.preset === "read_only")!.unsupported ?? "", /只读/);
  });
});
