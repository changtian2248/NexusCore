import { describe, expect, it } from "vitest";
import type { NexusEvent, SessionView, Usage } from "@nexuscore/contracts";
import {
  applyEvents,
  createInitialEventState,
  eventStoreReducer,
  isSessionRunning,
  selectActiveTurn,
  selectOrderedSessions,
  selectSession,
  sortSessionViews,
  type EventStoreState,
  type TurnState,
} from "./eventStore.js";

const T0 = "2026-12-17T00:00:00.000Z";
const T1 = "2026-12-17T00:01:00.000Z";
const T2 = "2026-12-17T00:02:00.000Z";
const T3 = "2026-12-17T00:03:00.000Z";
const T4 = "2026-12-17T00:04:00.000Z";
const T5 = "2026-12-17T00:05:00.000Z";

const BASE_SESSION: SessionView = {
  id: "",
  title: "新会话",
  harness: "mock",
  harness_locked: false,
  harness_session_id: null,
  harness_slot: null,
  harness_profile: null,
  model: "mock-fast",
  effort: null,
  permission_mode: null,
  workspace_path: null,
  status: "draft",
  adapter_protocol_version: 1,
  created_at: T0,
  updated_at: T0,
  last_seq: 0,
};

function sessionView(id: string, overrides: Partial<SessionView> = {}): SessionView {
  return { ...BASE_SESSION, id, ...overrides };
}

function ev(
  seq: number,
  type: string,
  sessionId: string,
  turnId: string | null,
  data: Record<string, unknown>,
  ts: string = T0,
): NexusEvent {
  return { seq, session_id: sessionId, turn_id: turnId, ts, type, data };
}

const FULL_USAGE: Usage = {
  input_tokens: 5,
  output_tokens: 17,
  cache_read_tokens: 0,
  cache_write_tokens: 0,
  reasoning_tokens: 4,
  total_tokens: 22,
  source: "provider",
  final: true,
};

function fullTurnEvents(sessionId: string, startSeq = 2): NexusEvent[] {
  const turnId = "turn-1";
  return [
    ev(startSeq, "user.message", sessionId, null, { item_id: "u-1", text: "你好，世界" }),
    ev(startSeq + 1, "turn.started", sessionId, turnId, {
      turn_id: turnId,
      ordinal: 1,
      harness: "mock",
      model: "mock-fast",
      effort: "medium",
      permission_mode: "plan",
    }),
    ev(startSeq + 2, "harness.session", sessionId, turnId, { harness_session_id: "mock-abc" }),
    ev(startSeq + 3, "item.reasoning.delta", sessionId, turnId, {
      item_id: "turn-1:reasoning:0",
      delta: "先看用户要什么。",
    }),
    ev(startSeq + 4, "item.reasoning.delta", sessionId, turnId, {
      item_id: "turn-1:reasoning:0",
      delta: "整理成回答。",
    }),
    ev(startSeq + 5, "item.text.delta", sessionId, turnId, {
      item_id: "turn-1:text:0",
      delta: "收到：",
    }),
    ev(startSeq + 6, "item.text.delta", sessionId, turnId, {
      item_id: "turn-1:text:0",
      delta: "你好，世界。",
    }),
    ev(startSeq + 7, "item.tool_call", sessionId, turnId, {
      item_id: "turn-1:tool:0",
      call_id: "call-1",
      tool: "mock_echo",
      input: { text: "你好，世界" },
    }),
    ev(startSeq + 8, "item.tool_result", sessionId, turnId, {
      item_id: "turn-1:tool:0",
      call_id: "call-1",
      status: "ok",
      output: { echoed: "你好，世界" },
      error: null,
    }),
    ev(startSeq + 9, "usage", sessionId, turnId, { usage: FULL_USAGE }),
    ev(startSeq + 10, "turn.completed", sessionId, turnId, {
      turn_id: turnId,
      status: "succeeded",
      error: null,
    }),
    ev(
      startSeq + 11,
      "session.updated",
      sessionId,
      null,
      {
        session: sessionView(sessionId, {
          title: "你好，世界",
          harness_locked: true,
          harness_session_id: "mock-abc",
          status: "idle",
          updated_at: T2,
          last_seq: startSeq + 10,
        }),
      },
      T2,
    ),
  ];
}

function withBaseSession(sessionId = "s1"): NexusEvent[] {
  return [ev(1, "session.updated", sessionId, null, { session: sessionView(sessionId) })];
}

function turnAt(state: EventStoreState, sessionId: string, index: number): TurnState {
  const turn = state.sessions[sessionId]?.turns[index];
  if (turn === undefined) throw new Error(`缺少轮次 ${sessionId}[${index}]`);
  return turn;
}

describe("eventStore：事件回放与 reducer", () => {
  it("完整历史回放：重建会话视图、轮次、推理/文本聚合、工具配对、用量与结束状态", () => {
    const events = [...withBaseSession("s1"), ...fullTurnEvents("s1", 2)];
    let state = createInitialEventState();
    for (const event of events) {
      state = eventStoreReducer(state, { type: "events", events: [event] });
    }

    expect(state.lastSeq).toBe(13);
    expect(selectOrderedSessions(state).map((s) => s.id)).toEqual(["s1"]);

    const session = selectSession(state, "s1");
    expect(session?.view?.status).toBe("idle");
    expect(session?.view?.harness_locked).toBe(true);
    expect(session?.view?.harness_session_id).toBe("mock-abc");
    expect(session?.turns).toHaveLength(1);

    const turn = turnAt(state, "s1", 0);
    expect(turn.id).toBe("turn-1");
    expect(turn.ordinal).toBe(1);
    expect(turn.status).toBe("succeeded");
    expect(turn.error).toBeNull();
    expect(turn.harnessSessionId).toBe("mock-abc");
    expect(turn.model).toBe("mock-fast");
    expect(turn.effort).toBe("medium");
    expect(turn.permissionMode).toBe("plan");
    expect(turn.userMessage).toEqual({ itemId: "u-1", text: "你好，世界" });
    expect(turn.usage).toEqual(FULL_USAGE);
    expect(turn.items.map((item) => item.kind)).toEqual(["reasoning", "text", "tool"]);

    const reasoning = turn.items[0]!;
    if (reasoning.kind !== "reasoning") throw new Error("应为推理项");
    expect(reasoning.text).toBe("先看用户要什么。整理成回答。");

    const text = turn.items[1]!;
    if (text.kind !== "text") throw new Error("应为文本项");
    expect(text.text).toBe("收到：你好，世界。");

    const tool = turn.items[2]!;
    if (tool.kind !== "tool") throw new Error("应为工具项");
    expect(tool.tool).toBe("mock_echo");
    expect(tool.callId).toBe("call-1");
    expect(tool.hasCall).toBe(true);
    expect(tool.input).toEqual({ text: "你好，世界" });
    expect(tool.result).toEqual({ status: "ok", output: { echoed: "你好，世界" }, error: null });
  });

  it("seq 去重：重复 seq 与乱序到达的旧 seq（≤ lastSeq）一律丢弃", () => {
    let state = createInitialEventState();
    state = applyEvents(state, withBaseSession("s1"));
    expect(state.lastSeq).toBe(1);

    // 重复 seq 1：即使携带不同数据也不生效
    const dup = ev(1, "session.updated", "s1", null, {
      session: sessionView("s1", { title: "不应生效", updated_at: T5, last_seq: 1 }),
    });
    const afterDup = eventStoreReducer(state, { type: "events", events: [dup] });
    expect(afterDup).toBe(state);
    expect(afterDup.sessions["s1"]?.view?.title).toBe("新会话");

    // 先到 seq 3，后到 seq 2（乱序旧事件）→ 旧事件被丢弃
    const newer = ev(3, "session.updated", "s1", null, {
      session: sessionView("s1", { title: "新标题", updated_at: T1, last_seq: 3 }),
    });
    const stale = ev(2, "user.message", "s1", null, { item_id: "u-stale", text: "旧消息" });
    const next = applyEvents(state, [newer, stale]);
    expect(next.lastSeq).toBe(3);
    expect(next.sessions["s1"]?.view?.title).toBe("新标题");
    expect(next.sessions["s1"]?.pendingUserMessages).toHaveLength(0);

    // 新 seq 正常应用
    const latest = applyEvents(next, [ev(4, "user.message", "s1", null, { item_id: "u-4", text: "新消息" })]);
    expect(latest.lastSeq).toBe(4);
    expect(latest.sessions["s1"]?.pendingUserMessages.map((m) => m.itemId)).toEqual(["u-4"]);
  });

  it("user.message 与 turn.started 按 FIFO 配对，轮次始终按 ordinal 升序", () => {
    const events: NexusEvent[] = [
      ...withBaseSession("s1"),
      ev(2, "user.message", "s1", null, { item_id: "u-1", text: "第一轮问题" }),
      // 第二轮先到达（ordinal 2），再到达第一轮（ordinal 1）
      ev(3, "turn.started", "s1", "turn-B", {
        turn_id: "turn-B",
        ordinal: 2,
        harness: "mock",
        model: "mock-fast",
        effort: null,
        permission_mode: null,
      }),
      ev(4, "user.message", "s1", null, { item_id: "u-2", text: "第二轮问题" }),
      ev(5, "turn.started", "s1", "turn-A", {
        turn_id: "turn-A",
        ordinal: 1,
        harness: "mock",
        model: "mock-fast",
        effort: null,
        permission_mode: null,
      }),
    ];
    const state = applyEvents(createInitialEventState(), events);
    const turns = state.sessions["s1"]?.turns ?? [];
    expect(turns.map((turn) => turn.id)).toEqual(["turn-A", "turn-B"]);
    expect(turns[0]?.userMessage?.text).toBe("第二轮问题");
    expect(turns[1]?.userMessage?.text).toBe("第一轮问题");
    expect(state.sessions["s1"]?.pendingUserMessages).toHaveLength(0);
  });

  it("会话排序：快照按 updated_at 倒序；实时 session.updated 更新后重排到最前", () => {
    const state0 = eventStoreReducer(createInitialEventState(), {
      type: "sessions.snapshot",
      sessions: [
        sessionView("s-old", { updated_at: T1, last_seq: 1 }),
        sessionView("s-new", { updated_at: T3, last_seq: 3 }),
        sessionView("s-mid", { updated_at: T2, last_seq: 2 }),
      ],
    });
    expect(selectOrderedSessions(state0).map((s) => s.id)).toEqual(["s-new", "s-mid", "s-old"]);

    // 旧会话收到新事件 → 重排到最前
    const state1 = applyEvents(state0, [
      ev(10, "session.updated", "s-old", null, {
        session: sessionView("s-old", { updated_at: T4, last_seq: 10, status: "idle" }),
      }),
    ]);
    expect(selectOrderedSessions(state1).map((s) => s.id)).toEqual(["s-old", "s-new", "s-mid"]);

    // updated_at 并列时按 created_at 倒序，再按 id 稳定排序
    const tied = sortSessionViews([
      sessionView("a", { updated_at: T5, created_at: T1 }),
      sessionView("b", { updated_at: T5, created_at: T2 }),
      sessionView("c", { updated_at: T5, created_at: T2 }),
    ]);
    expect(tied.map((s) => s.id)).toEqual(["b", "c", "a"]);
  });

  it("快照与实时事件竞态：旧快照不会把较新的实时会话视图回退", () => {
    // 1) 先到快照（last_seq=9, running），再到 session.updated 事件 seq=10（idle）
    let state = eventStoreReducer(createInitialEventState(), {
      type: "sessions.snapshot",
      sessions: [sessionView("s1", { status: "running", harness_locked: true, updated_at: T1, last_seq: 9 })],
    });
    state = applyEvents(state, [
      ev(10, "session.updated", "s1", null, {
        session: sessionView("s1", {
          status: "idle",
          harness_locked: true,
          updated_at: T2,
          last_seq: 9,
        }),
      }),
    ]);
    expect(state.sessions["s1"]?.view?.status).toBe("idle");

    // 2) 在途旧快照（last_seq=9）晚到 → 被水位拦截，不回退为 running
    const afterStale = eventStoreReducer(state, {
      type: "sessions.snapshot",
      sessions: [sessionView("s1", { status: "running", harness_locked: true, updated_at: T1, last_seq: 9 })],
    });
    expect(afterStale.sessions["s1"]?.view?.status).toBe("idle");
    expect(afterStale.sessions["s1"]?.view?.updated_at).toBe(T2);

    // 3) 更新鲜的快照（last_seq=11）可以覆盖
    const afterFresh = eventStoreReducer(afterStale, {
      type: "session.upsert",
      session: sessionView("s1", { title: "改名后", status: "idle", updated_at: T3, last_seq: 11 }),
    });
    expect(afterFresh.sessions["s1"]?.view?.title).toBe("改名后");

    // 4) 反向：快照（last_seq=10）先到，随后 session.updated 事件 seq=11（视图 last_seq=10）到达 → 事件更新
    let state2 = eventStoreReducer(createInitialEventState(), {
      type: "sessions.snapshot",
      sessions: [sessionView("s1", { status: "running", updated_at: T1, last_seq: 10 })],
    });
    state2 = applyEvents(state2, [
      ev(11, "session.updated", "s1", null, {
        session: sessionView("s1", { status: "idle", updated_at: T2, last_seq: 10 }),
      }),
    ]);
    expect(state2.sessions["s1"]?.view?.status).toBe("idle");

    // 5) 迟到的旧 session.updated 事件（seq 11）在快照 last_seq=12 之后到达 → 不覆盖快照
    let state3 = eventStoreReducer(createInitialEventState(), {
      type: "sessions.snapshot",
      sessions: [sessionView("s1", { status: "idle", updated_at: T3, last_seq: 12 })],
    });
    state3 = applyEvents(state3, [
      ev(11, "session.updated", "s1", null, {
        session: sessionView("s1", { status: "running", updated_at: T1, last_seq: 10 }),
      }),
    ]);
    expect(state3.sessions["s1"]?.view?.status).toBe("idle");
    expect(state3.sessions["s1"]?.view?.updated_at).toBe(T3);
  });

  it("断线重连补事件：分段应用 + 重放重叠事件与一次性回放结果一致", () => {
    const all = [...withBaseSession("s1"), ...fullTurnEvents("s1", 2)];
    const stateAll = applyEvents(createInitialEventState(), all);

    const firstChunk = all.slice(0, 4); // seq 1..4
    const statePartial = applyEvents(createInitialEventState(), firstChunk);
    expect(statePartial.lastSeq).toBe(4);
    expect(turnAt(statePartial, "s1", 0).status).toBe("running");

    // 重连时 after_seq=4：服务端重放 seq > 4；模拟边界重叠，把 seq 4 也再发一次
    const overlap = all.filter((event) => event.seq === 4 || event.seq > 4);
    const stateReconnected = applyEvents(statePartial, overlap);
    expect(stateReconnected).toEqual(stateAll);
  });

  it("工具调用配对：按 call_id 配对（支持结果先到、item_id 不同、多次调用交错）", () => {
    const events: NexusEvent[] = [
      ...withBaseSession("s1"),
      ev(2, "turn.started", "s1", "t1", {
        turn_id: "t1",
        ordinal: 1,
        harness: "mock",
        model: null,
        effort: null,
        permission_mode: null,
      }),
      // 结果先到（item_id 与后面的 tool_call 不同），然后才到 tool_call
      ev(3, "item.tool_result", "s1", "t1", {
        item_id: "t1:tool:early-result",
        call_id: "call-early",
        status: "error",
        output: null,
        error: "boom",
      }),
      ev(4, "item.tool_call", "s1", "t1", {
        item_id: "t1:tool:0",
        call_id: "call-early",
        tool: "shell",
        input: { cmd: "ls" },
      }),
      // 两次调用交错：call-1、call-2，结果乱序回来
      ev(5, "item.tool_call", "s1", "t1", {
        item_id: "t1:tool:1",
        call_id: "call-1",
        tool: "read_file",
        input: { path: "a.ts" },
      }),
      ev(6, "item.tool_call", "s1", "t1", {
        item_id: "t1:tool:2",
        call_id: "call-2",
        tool: "read_file",
        input: { path: "b.ts" },
      }),
      ev(7, "item.tool_result", "s1", "t1", {
        item_id: "t1:tool:2",
        call_id: "call-2",
        status: "ok",
        output: "b",
        error: null,
      }),
      ev(8, "item.tool_result", "s1", "t1", {
        item_id: "t1:tool:1",
        call_id: "call-1",
        status: "ok",
        output: "a",
        error: null,
      }),
    ];
    const state = applyEvents(createInitialEventState(), events);
    const items = turnAt(state, "s1", 0).items;
    expect(items).toHaveLength(3);

    const early = items[0]!;
    if (early.kind !== "tool") throw new Error("应为工具项");
    expect(early.callId).toBe("call-early");
    expect(early.hasCall).toBe(true);
    expect(early.tool).toBe("shell");
    expect(early.input).toEqual({ cmd: "ls" });
    expect(early.result).toEqual({ status: "error", output: null, error: "boom" });

    const first = items[1]!;
    const second = items[2]!;
    if (first.kind !== "tool" || second.kind !== "tool") throw new Error("应为工具项");
    expect(first.callId).toBe("call-1");
    expect(first.result?.output).toBe("a");
    expect(second.callId).toBe("call-2");
    expect(second.result?.output).toBe("b");
  });

  it("只有 tool_result（调用缺失）时创建占位工具项，待 tool_call 到达后补全", () => {
    const events: NexusEvent[] = [
      ...withBaseSession("s1"),
      ev(2, "turn.started", "s1", "t1", {
        turn_id: "t1",
        ordinal: 1,
        harness: "mock",
        model: null,
        effort: null,
        permission_mode: null,
      }),
      ev(3, "item.tool_result", "s1", "t1", {
        item_id: "t1:tool:0",
        call_id: "call-x",
        status: "ok",
        output: 42,
        error: null,
      }),
    ];
    let state = applyEvents(createInitialEventState(), events);
    let item = turnAt(state, "s1", 0).items[0]!;
    if (item.kind !== "tool") throw new Error("应为工具项");
    expect(item.hasCall).toBe(false);
    expect(item.tool).toBe("");
    expect(item.result?.output).toBe(42);

    state = applyEvents(state, [
      ev(4, "item.tool_call", "s1", "t1", {
        item_id: "t1:tool:0",
        call_id: "call-x",
        tool: "calc",
        input: { n: 42 },
      }),
    ]);
    const items = turnAt(state, "s1", 0).items;
    expect(items).toHaveLength(1);
    item = items[0]!;
    if (item.kind !== "tool") throw new Error("应为工具项");
    expect(item.tool).toBe("calc");
    expect(item.hasCall).toBe(true);
    expect(item.result?.output).toBe(42);
  });

  it("turn.completed：failed / cancelled / interrupted 状态与 error 保留", () => {
    const started = (seq: number, turnId: string, ordinal: number): NexusEvent =>
      ev(seq, "turn.started", "s1", turnId, {
        turn_id: turnId,
        ordinal,
        harness: "mock",
        model: null,
        effort: null,
        permission_mode: null,
      });
    const events: NexusEvent[] = [
      ...withBaseSession("s1"),
      started(2, "t-fail", 1),
      ev(3, "turn.completed", "s1", "t-fail", {
        turn_id: "t-fail",
        status: "failed",
        error: { code: "NXC-HARNESS-EXEC_FAILED", message: "模拟执行失败", hint: "可重试" },
      }),
      ev(4, "session.updated", "s1", null, {
        session: sessionView("s1", { status: "error", harness_locked: true, updated_at: T1, last_seq: 3 }),
      }),
      ev(5, "user.message", "s1", null, { item_id: "u-2", text: "[slow]" }),
      started(6, "t-cancel", 2),
      ev(7, "turn.completed", "s1", "t-cancel", {
        turn_id: "t-cancel",
        status: "cancelled",
        error: null,
      }),
      ev(8, "session.updated", "s1", null, {
        session: sessionView("s1", { status: "idle", harness_locked: true, updated_at: T2, last_seq: 7 }),
      }),
      started(9, "t-int", 3),
      ev(10, "turn.completed", "s1", "t-int", {
        turn_id: "t-int",
        status: "interrupted",
        error: { code: "NXC-SESSION-INTERRUPTED", message: "服务重启，进行中的轮次已中断", hint: "可以重新发送消息" },
      }),
      ev(11, "session.updated", "s1", null, {
        session: sessionView("s1", { status: "idle", harness_locked: true, updated_at: T3, last_seq: 10 }),
      }),
    ];
    const state = applyEvents(createInitialEventState(), events);
    const fail = turnAt(state, "s1", 0);
    expect(fail.status).toBe("failed");
    expect(fail.error).toEqual({ code: "NXC-HARNESS-EXEC_FAILED", message: "模拟执行失败", hint: "可重试" });
    expect(fail.completedAt).toBe(T0);

    const cancel = turnAt(state, "s1", 1);
    expect(cancel.status).toBe("cancelled");
    expect(cancel.error).toBeNull();
    expect(cancel.userMessage?.text).toBe("[slow]");

    const interrupted = turnAt(state, "s1", 2);
    expect(interrupted.status).toBe("interrupted");
    expect(interrupted.error?.code).toBe("NXC-SESSION-INTERRUPTED");
    expect(interrupted.error?.message).toBe("服务重启，进行中的轮次已中断");
    expect(state.sessions["s1"]?.view?.status).toBe("idle");
  });

  it("缺失 turn.started 的 turn.completed 仍会生成占位轮次并带出错误", () => {
    const state = applyEvents(createInitialEventState(), [
      ...withBaseSession("s1"),
      ev(2, "turn.completed", "s1", "t-ghost", {
        turn_id: "t-ghost",
        status: "interrupted",
        error: { code: "NXC-SESSION-INTERRUPTED", message: "中断", hint: null },
      }),
    ]);
    const turn = turnAt(state, "s1", 0);
    expect(turn.id).toBe("t-ghost");
    expect(turn.status).toBe("interrupted");
    expect(turn.error?.code).toBe("NXC-SESSION-INTERRUPTED");
  });

  it("usage：null 字段保留为 null（不补 0），后续 usage 事件覆盖前值", () => {
    const partialUsage: Usage = {
      input_tokens: 10,
      output_tokens: null,
      cache_read_tokens: null,
      cache_write_tokens: null,
      reasoning_tokens: null,
      total_tokens: null,
      source: "unknown",
      final: false,
    };
    const state = applyEvents(createInitialEventState(), [
      ...withBaseSession("s1"),
      ev(2, "turn.started", "s1", "t1", {
        turn_id: "t1",
        ordinal: 1,
        harness: "mock",
        model: null,
        effort: null,
        permission_mode: null,
      }),
      ev(3, "usage", "s1", "t1", { usage: partialUsage }),
    ]);
    const firstUsage = turnAt(state, "s1", 0).usage;
    expect(firstUsage).toEqual(partialUsage);
    expect(firstUsage?.output_tokens).toBeNull();
    expect(firstUsage?.cache_read_tokens).toBeNull();
    expect(firstUsage?.source).toBe("unknown");

    const finalUsage: Usage = { ...partialUsage, output_tokens: 20, total_tokens: 30, source: "provider", final: true };
    const next = applyEvents(state, [ev(4, "usage", "s1", "t1", { usage: finalUsage })]);
    expect(turnAt(next, "s1", 0).usage).toEqual(finalUsage);
  });

  it("adapter.warning 记录到会话；未知事件类型与非法 data 只推进 lastSeq 不破坏状态", () => {
    let state = applyEvents(createInitialEventState(), [
      ...withBaseSession("s1"),
      ev(2, "adapter.warning", "s1", null, { code: "NXC-ADAPTER-INCOMPATIBLE", message: "字段不合法，已丢弃" }),
      ev(3, "future.event.type", "s1", "t1", { anything: true }),
      // session.updated 缺少 session 字段 → 非法 data，忽略内容但推进 lastSeq
      ev(4, "session.updated", "s1", null, { session: "broken" }),
      // 未知会话的警告：容器存在但无视图，不进入排序
      ev(5, "adapter.warning", "s-ghost", null, { code: "W", message: "孤立警告" }),
    ]);

    expect(state.lastSeq).toBe(5);
    expect(state.sessions["s1"]?.warnings).toHaveLength(1);
    expect(state.sessions["s1"]?.warnings[0]).toMatchObject({
      seq: 2,
      code: "NXC-ADAPTER-INCOMPATIBLE",
      message: "字段不合法，已丢弃",
    });
    expect(state.sessions["s1"]?.view?.id).toBe("s1");
    expect(state.sessions["s-ghost"]?.view).toBeNull();
    expect(selectOrderedSessions(state).map((s) => s.id)).toEqual(["s1"]);

    // 后续正常事件不受影响
    state = applyEvents(state, [
      ev(6, "user.message", "s1", null, { item_id: "u-6", text: "继续" }),
    ]);
    expect(state.sessions["s1"]?.pendingUserMessages).toHaveLength(1);
  });

  it("轮次事件先于 session.updated 到达：先暂存，视图到达后保留轮次并进入排序", () => {
    let state = applyEvents(createInitialEventState(), [
      ev(1, "user.message", "s-late", null, { item_id: "u-1", text: "先到的消息" }),
      ev(2, "turn.started", "s-late", "t1", {
        turn_id: "t1",
        ordinal: 1,
        harness: "cc-haha",
        model: "sonnet",
        effort: null,
        permission_mode: null,
      }),
      ev(3, "item.text.delta", "s-late", "t1", { item_id: "t1:text:0", delta: "片段" }),
    ]);
    expect(state.sessions["s-late"]?.view).toBeNull();
    expect(selectOrderedSessions(state)).toEqual([]);

    state = applyEvents(state, [
      ev(4, "session.updated", "s-late", null, {
        session: sessionView("s-late", { harness: "cc-haha", status: "running", harness_locked: true, updated_at: T1, last_seq: 3 }),
      }),
    ]);
    expect(selectOrderedSessions(state).map((s) => s.id)).toEqual(["s-late"]);
    const turn = turnAt(state, "s-late", 0);
    expect(turn.harness).toBe("cc-haha");
    const text = turn.items[0]!;
    if (text.kind !== "text") throw new Error("应为文本项");
    expect(text.text).toBe("片段");
  });

  it("运行状态选择器：selectActiveTurn / isSessionRunning", () => {
    let state = applyEvents(createInitialEventState(), [
      ...withBaseSession("s1"),
      ev(2, "user.message", "s1", null, { item_id: "u-1", text: "hi" }),
      ev(3, "turn.started", "s1", "t1", {
        turn_id: "t1",
        ordinal: 1,
        harness: "mock",
        model: null,
        effort: null,
        permission_mode: null,
      }),
      ev(4, "session.updated", "s1", null, {
        session: sessionView("s1", { status: "running", harness_locked: true, updated_at: T1, last_seq: 3 }),
      }),
    ]);
    expect(selectActiveTurn(selectSession(state, "s1"))?.id).toBe("t1");
    expect(isSessionRunning(state, "s1")).toBe(true);

    state = applyEvents(state, [
      ev(5, "turn.completed", "s1", "t1", { turn_id: "t1", status: "succeeded", error: null }),
      ev(6, "session.updated", "s1", null, {
        session: sessionView("s1", { status: "idle", harness_locked: true, updated_at: T2, last_seq: 5 }),
      }),
    ]);
    expect(selectActiveTurn(selectSession(state, "s1"))).toBeUndefined();
    expect(isSessionRunning(state, "s1")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// D13：历史按会话懒加载。冷启动游标跳到头，打开会话才重建它的时间线。
// ---------------------------------------------------------------------------

describe("D13 历史重建", () => {
  const seed = (): EventStoreState => {
    let state = createInitialEventState();
    state = eventStoreReducer(state, { type: "sessions.snapshot", sessions: [
      sessionView("s1", { title: "新标题", status: "idle", updated_at: T5 }),
      sessionView("s2"),
    ] });
    return eventStoreReducer(state, { type: "cursor", lastSeq: 100_000 });
  };

  it("游标跳到头之后，历史照样进得来（增量路径会把它们全丢掉）", () => {
    const state = eventStoreReducer(seed(), {
      type: "session.history", sessionId: "s1", events: fullTurnEvents("s1", 2),
    });
    expect(state.sessions["s1"]?.turns).toHaveLength(1);
    expect(state.lastSeq).toBe(100_000);
    // 对照：同样的事件走增量路径一条都进不来，这就是要重建的原因。
    const incremental = eventStoreReducer(seed(), { type: "events", events: fullTurnEvents("s1", 2) });
    expect(incremental.sessions["s1"]?.turns ?? []).toHaveLength(0);
  });

  it("拉历史期间缓冲的实时事件不丢，重复 seq 不重复拼文本", () => {
    const history = fullTurnEvents("s1", 2);
    const live = [
      // 和历史重叠的一条（服务端分页和 WS 会撞上）
      history[6]!,
      ev(100_001, "user.message", "s1", null, { item_id: "u-2", text: "第二问" }),
      ev(100_002, "turn.started", "s1", "turn-2", {
        turn_id: "turn-2", ordinal: 2, harness: "mock", model: "mock-fast",
        effort: null, permission_mode: null }),
      ev(100_003, "item.text.delta", "s1", "turn-2", { item_id: "turn-2:text:0", delta: "实时增量" }),
    ];
    const state = eventStoreReducer(seed(), {
      type: "session.history", sessionId: "s1", events: [...history, ...live, ...live],
    });
    const turns = state.sessions["s1"]?.turns ?? [];
    expect(turns).toHaveLength(2);
    expect(JSON.stringify(turns[1])).toContain("实时增量");
    // 重叠的那条只拼一次
    expect(JSON.stringify(turns[0]).match(/你好，世界。/g)).toHaveLength(1);
    expect(state.lastSeq).toBe(100_003);
  });

  it("旧的 session.updated 不回退新视图，别的会话不受影响", () => {
    const state = eventStoreReducer(seed(), {
      type: "session.history", sessionId: "s1",
      events: [...fullTurnEvents("s1", 2), ...fullTurnEvents("s2", 50)],
    });
    expect(state.sessions["s1"]?.view?.title).toBe("新标题");
    expect(state.sessions["s1"]?.view?.updated_at).toBe(T5);
    expect(state.sessions["s2"]?.turns ?? []).toHaveLength(0);
    expect(state.order).toContain("s1");
  });

  it("空历史也是已加载的空，不是报错；游标只前进", () => {
    let state = eventStoreReducer(seed(), { type: "session.history", sessionId: "s1", events: [] });
    expect(state.sessions["s1"]?.turns).toEqual([]);
    expect(state.sessions["s1"]?.view?.title).toBe("新标题");
    state = eventStoreReducer(state, { type: "cursor", lastSeq: 10 });
    expect(state.lastSeq).toBe(100_000);
  });
});
