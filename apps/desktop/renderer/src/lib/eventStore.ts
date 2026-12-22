import {
  eventDataSchemas,
  type EventDataMap,
  type EventType,
  type NexusEvent,
  type SessionView,
  type TurnError,
  type TurnStatus,
  type Usage,
} from "@nexuscore/contracts";

/**
 * 纯函数事件仓库：把契约 v1 的 NexusEvent 流归约成 UI 可直接渲染的状态。
 *
 * 规则：
 *  - seq 全局单调；`seq <= lastSeq` 的重复 / 过期事件直接丢弃。
 *  - 会话视图有两个来源：`session.updated` 事件（水位 = 事件 seq）与 REST 快照
 *    （水位 = SessionView.last_seq）。只有水位不低于已应用水位时才覆盖，避免
 *    在途的旧快照把实时事件更新的会话状态回退。
 *  - 时间线按 turn 分组；`user.message` 先入待配对队列，`turn.started` 时按 FIFO 认领。
 *  - 文本 / 推理按 item_id 聚合追加；工具调用与结果按 call_id 配对（兼容任意到达顺序）。
 */

export interface TextItemState {
  readonly kind: "text";
  readonly id: string;
  readonly text: string;
}

export interface ReasoningItemState {
  readonly kind: "reasoning";
  readonly id: string;
  readonly text: string;
}

export interface ToolResultState {
  readonly status: "ok" | "error";
  readonly output: unknown;
  readonly error: string | null;
}

export interface ToolItemState {
  readonly kind: "tool";
  readonly id: string;
  readonly callId: string;
  readonly tool: string;
  readonly input: unknown;
  /** 是否收到过 item.tool_call（只为 false 时是只有结果的占位项）。 */
  readonly hasCall: boolean;
  readonly result: ToolResultState | null;
}

export type TurnItemState = TextItemState | ReasoningItemState | ToolItemState;

export interface UserMessageLink {
  readonly itemId: string;
  readonly text: string;
}

export interface TurnState {
  readonly id: string;
  readonly ordinal: number;
  readonly harness: string;
  readonly model: string | null;
  readonly effort: string | null;
  readonly permissionMode: string | null;
  readonly userMessage: UserMessageLink | null;
  readonly status: TurnStatus;
  readonly error: TurnError | null;
  readonly usage: Usage | null;
  readonly harnessSessionId: string | null;
  readonly items: readonly TurnItemState[];
  readonly startedAt: string | null;
  readonly completedAt: string | null;
}

export interface PendingUserMessage {
  readonly itemId: string;
  readonly text: string;
  readonly ts: string;
}

/** C16：会话里的记忆事件，低干扰展示，点开看真投递的索引或写下的条目。 */
export type SessionMemoryEvent =
  | { readonly seq: number; readonly turnId: string | null; readonly ts: string; readonly kind: "injected"; readonly data: EventDataMap["memory.injected"] }
  | { readonly seq: number; readonly turnId: string | null; readonly ts: string; readonly kind: "extracted"; readonly data: EventDataMap["memory.extracted"] }
  | { readonly seq: number; readonly turnId: string | null; readonly ts: string; readonly kind: "saved"; readonly data: EventDataMap["memory.saved"] };

export interface SessionWarning {
  readonly seq: number;
  readonly code: string;
  readonly message: string;
  readonly ts: string;
}

export interface SessionEventState {
  /** 会话视图；仅收到轮次事件、尚未收到 session.updated / 快照时为 null。 */
  readonly view: SessionView | null;
  /** 会话视图的新鲜度水位（见文件头说明）。 */
  readonly watermark: number;
  /** 每应用一条属于该会话的事件 +1，用于驱动时间线自动滚动。 */
  readonly revision: number;
  readonly turns: readonly TurnState[];
  readonly pendingUserMessages: readonly PendingUserMessage[];
  readonly warnings: readonly SessionWarning[];
  readonly memoryEvents: readonly SessionMemoryEvent[];
}

export interface EventStoreState {
  readonly lastSeq: number;
  readonly sessions: Readonly<Record<string, SessionEventState>>;
  /** 有视图的会话 id，按 updated_at 倒序（并列时 created_at 倒序，再按 id）。 */
  readonly order: readonly string[];
}

export type EventStoreAction =
  | { readonly type: "events"; readonly events: readonly NexusEvent[] }
  | { readonly type: "sessions.snapshot"; readonly sessions: readonly SessionView[] }
  | { readonly type: "session.upsert"; readonly session: SessionView }
  | { readonly type: "session.remove"; readonly sessionId: string }
  /** D13：冷启动只拿 head_seq，游标直接跳到头，不回放全部历史。 */
  | { readonly type: "cursor"; readonly lastSeq: number }
  /** D13：打开会话时才拉它的历史，整条时间线重建（见 applySessionHistory）。 */
  | { readonly type: "session.history"; readonly sessionId: string; readonly events: readonly NexusEvent[] };

type SessionDict = Readonly<Record<string, SessionEventState>>;

export function createEmptySessionState(): SessionEventState {
  return {
    view: null,
    watermark: 0,
    revision: 0,
    turns: [],
    pendingUserMessages: [],
    warnings: [],
    memoryEvents: [],
  };
}

export function createInitialEventState(): EventStoreState {
  return { lastSeq: 0, sessions: {}, order: [] };
}

function parseEventData<K extends EventType>(
  type: K,
  data: Record<string, unknown>,
): EventDataMap[K] | null {
  const result = eventDataSchemas[type].safeParse(data);
  if (!result.success) return null;
  return result.data as EventDataMap[K];
}

function timeValue(iso: string): number {
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** 会话排序：updated_at 倒序；并列时 created_at 倒序；再按 id 升序保证稳定。 */
export function compareSessionViews(a: SessionView, b: SessionView): number {
  const byUpdated = timeValue(b.updated_at) - timeValue(a.updated_at);
  if (byUpdated !== 0) return byUpdated;
  const byCreated = timeValue(b.created_at) - timeValue(a.created_at);
  if (byCreated !== 0) return byCreated;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function sortSessionViews(views: readonly SessionView[]): SessionView[] {
  return [...views].sort(compareSessionViews);
}

function computeOrder(sessions: SessionDict): string[] {
  const views: SessionView[] = [];
  for (const key of Object.keys(sessions)) {
    const view = sessions[key]?.view;
    if (view !== undefined && view !== null) views.push(view);
  }
  return sortSessionViews(views).map((view) => view.id);
}

function applySessionView(
  sessions: SessionDict,
  session: SessionView,
  watermark: number,
): SessionDict {
  const existing = sessions[session.id];
  if (existing !== undefined && existing.view !== null && watermark <= existing.watermark) {
    return sessions;
  }
  const next: SessionEventState =
    existing !== undefined
      ? { ...existing, view: session, watermark, revision: existing.revision + 1 }
      : { ...createEmptySessionState(), view: session, watermark, revision: 1 };
  return { ...sessions, [session.id]: next };
}

function mutateSession(
  sessions: SessionDict,
  sessionId: string,
  fn: (current: SessionEventState) => SessionEventState,
): SessionDict {
  const current = sessions[sessionId] ?? createEmptySessionState();
  const next = fn(current);
  if (next === current) return sessions;
  return { ...sessions, [sessionId]: next };
}

function sortTurns(turns: readonly TurnState[]): TurnState[] {
  return [...turns].sort((a, b) => {
    if (a.ordinal !== b.ordinal) return a.ordinal - b.ordinal;
    const sa = a.startedAt ?? "";
    const sb = b.startedAt ?? "";
    if (sa !== sb) return sa < sb ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

function nextOrdinal(turns: readonly TurnState[]): number {
  let max = 0;
  for (const turn of turns) {
    if (turn.ordinal > max) max = turn.ordinal;
  }
  return max + 1;
}

function createTurnFromStarted(
  data: EventDataMap["turn.started"],
  userMessage: UserMessageLink | null,
  ts: string,
): TurnState {
  return {
    id: data.turn_id,
    ordinal: data.ordinal,
    harness: data.harness,
    model: data.model,
    effort: data.effort,
    permissionMode: data.permission_mode,
    userMessage,
    status: "running",
    error: null,
    usage: null,
    harnessSessionId: null,
    items: [],
    startedAt: ts,
    completedAt: null,
  };
}

function updateOrCreateTurn(
  session: SessionEventState,
  turnId: string,
  ts: string,
  fn: (turn: TurnState) => TurnState,
): SessionEventState {
  const index = session.turns.findIndex((turn) => turn.id === turnId);
  if (index >= 0) {
    const existing = session.turns[index]!;
    const updated = fn(existing);
    if (updated === existing) {
      return { ...session, revision: session.revision + 1 };
    }
    const turns = session.turns.slice();
    turns[index] = updated;
    return { ...session, revision: session.revision + 1, turns };
  }
  // 没见到 turn.started（例如历史被截断）时也能渲染：补一个占位轮次。
  const placeholder: TurnState = {
    id: turnId,
    ordinal: nextOrdinal(session.turns),
    harness: session.view?.harness ?? "unknown",
    model: null,
    effort: null,
    permissionMode: null,
    userMessage: null,
    status: "running",
    error: null,
    usage: null,
    harnessSessionId: null,
    items: [],
    startedAt: ts,
    completedAt: null,
  };
  const updated = fn(placeholder);
  return {
    ...session,
    revision: session.revision + 1,
    turns: sortTurns([...session.turns, updated]),
  };
}

function appendTextDelta(
  items: readonly TurnItemState[],
  itemId: string,
  kind: "text" | "reasoning",
  delta: string,
): readonly TurnItemState[] {
  const index = items.findIndex((item) => item.id === itemId);
  if (index < 0) {
    const created: TurnItemState =
      kind === "text"
        ? { kind: "text", id: itemId, text: delta }
        : { kind: "reasoning", id: itemId, text: delta };
    return [...items, created];
  }
  const existing = items[index]!;
  if (existing.kind !== kind) return items;
  const updated: TurnItemState = { ...existing, text: existing.text + delta };
  const next = items.slice();
  next[index] = updated;
  return next;
}

/** 工具项配对：优先 call_id，其次 item_id。 */
function findToolIndex(items: readonly TurnItemState[], itemId: string, callId: string): number {
  if (callId !== "") {
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      if (item.kind === "tool" && item.callId === callId) return i;
    }
  }
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    if (item.kind === "tool" && item.id === itemId) return i;
  }
  return -1;
}

function applyToolCall(
  items: readonly TurnItemState[],
  data: EventDataMap["item.tool_call"],
): readonly TurnItemState[] {
  const index = findToolIndex(items, data.item_id, data.call_id);
  if (index < 0) {
    return [
      ...items,
      {
        kind: "tool",
        id: data.item_id,
        callId: data.call_id,
        tool: data.tool,
        input: data.input,
        hasCall: true,
        result: null,
      },
    ];
  }
  const existing = items[index]!;
  if (existing.kind !== "tool") return items;
  const updated: ToolItemState = {
    ...existing,
    id: data.item_id,
    callId: data.call_id,
    tool: data.tool,
    input: data.input,
    hasCall: true,
  };
  const next = items.slice();
  next[index] = updated;
  return next;
}

function applyToolResult(
  items: readonly TurnItemState[],
  data: EventDataMap["item.tool_result"],
): readonly TurnItemState[] {
  const result: ToolResultState = {
    status: data.status,
    output: data.output,
    error: data.error,
  };
  const index = findToolIndex(items, data.item_id, data.call_id);
  if (index < 0) {
    // 结果先于调用到达：先占位，等 item.tool_call 到达后补全工具名与入参。
    return [
      ...items,
      {
        kind: "tool",
        id: data.item_id,
        callId: data.call_id,
        tool: "",
        input: undefined,
        hasCall: false,
        result,
      },
    ];
  }
  const existing = items[index]!;
  if (existing.kind !== "tool") return items;
  const updated: ToolItemState = { ...existing, result };
  const next = items.slice();
  next[index] = updated;
  return next;
}

function applyEvent(state: EventStoreState, event: NexusEvent): EventStoreState {
  if (!Number.isFinite(event.seq) || event.seq <= state.lastSeq) return state;

  let sessions = state.sessions;
  let viewChanged = false;
  const sessionId = event.session_id;

  switch (event.type) {
    case "session.updated": {
      const data = parseEventData("session.updated", event.data);
      if (data !== null) {
        // session.updated 事件的新鲜度取事件自身的 seq。
        const next = applySessionView(sessions, data.session, event.seq);
        if (next !== sessions) {
          sessions = next;
          viewChanged = true;
        }
      }
      break;
    }

    case "user.message": {
      const data = parseEventData("user.message", event.data);
      if (data !== null) {
        sessions = mutateSession(sessions, sessionId, (session) => ({
          ...session,
          revision: session.revision + 1,
          pendingUserMessages: [
            ...session.pendingUserMessages,
            { itemId: data.item_id, text: data.text, ts: event.ts },
          ],
        }));
      }
      break;
    }

    case "turn.started": {
      const data = parseEventData("turn.started", event.data);
      if (data !== null) {
        const started = data;
        sessions = mutateSession(sessions, sessionId, (session) => {
          if (session.turns.some((turn) => turn.id === started.turn_id)) {
            return { ...session, revision: session.revision + 1 };
          }
          const pending = session.pendingUserMessages[0];
          const userMessage: UserMessageLink | null =
            pending !== undefined ? { itemId: pending.itemId, text: pending.text } : null;
          const turn = createTurnFromStarted(started, userMessage, event.ts);
          return {
            ...session,
            revision: session.revision + 1,
            pendingUserMessages: session.pendingUserMessages.slice(1),
            turns: sortTurns([...session.turns, turn]),
          };
        });
      }
      break;
    }

    case "harness.session": {
      const data = parseEventData("harness.session", event.data);
      const turnId = event.turn_id;
      if (data !== null && turnId !== null) {
        const value = data.harness_session_id;
        sessions = mutateSession(sessions, sessionId, (session) =>
          updateOrCreateTurn(session, turnId, event.ts, (turn) => ({
            ...turn,
            harnessSessionId: value,
          })),
        );
      }
      break;
    }

    case "item.text.delta":
    case "item.reasoning.delta": {
      const type = event.type;
      const data = parseEventData(type, event.data);
      const turnId = event.turn_id;
      if (data !== null && turnId !== null) {
        const kind = type === "item.text.delta" ? "text" : "reasoning";
        const itemId = data.item_id;
        const delta = data.delta;
        sessions = mutateSession(sessions, sessionId, (session) =>
          updateOrCreateTurn(session, turnId, event.ts, (turn) => {
            const items = appendTextDelta(turn.items, itemId, kind, delta);
            return items === turn.items ? turn : { ...turn, items };
          }),
        );
      }
      break;
    }

    case "item.tool_call": {
      const data = parseEventData("item.tool_call", event.data);
      const turnId = event.turn_id;
      if (data !== null && turnId !== null) {
        sessions = mutateSession(sessions, sessionId, (session) =>
          updateOrCreateTurn(session, turnId, event.ts, (turn) => {
            const items = applyToolCall(turn.items, data);
            return items === turn.items ? turn : { ...turn, items };
          }),
        );
      }
      break;
    }

    case "item.tool_result": {
      const data = parseEventData("item.tool_result", event.data);
      const turnId = event.turn_id;
      if (data !== null && turnId !== null) {
        sessions = mutateSession(sessions, sessionId, (session) =>
          updateOrCreateTurn(session, turnId, event.ts, (turn) => {
            const items = applyToolResult(turn.items, data);
            return items === turn.items ? turn : { ...turn, items };
          }),
        );
      }
      break;
    }

    case "usage": {
      const data = parseEventData("usage", event.data);
      const turnId = event.turn_id;
      if (data !== null && turnId !== null) {
        const usage = data.usage;
        sessions = mutateSession(sessions, sessionId, (session) =>
          updateOrCreateTurn(session, turnId, event.ts, (turn) => ({ ...turn, usage })),
        );
      }
      break;
    }

    case "turn.completed": {
      const data = parseEventData("turn.completed", event.data);
      if (data !== null) {
        const turnId = data.turn_id !== "" ? data.turn_id : event.turn_id;
        if (turnId !== null) {
          const status = data.status;
          const error = data.error;
          sessions = mutateSession(sessions, sessionId, (session) =>
            updateOrCreateTurn(session, turnId, event.ts, (turn) => ({
              ...turn,
              status,
              error,
              completedAt: event.ts,
            })),
          );
        }
      }
      break;
    }

    case "adapter.warning": {
      const data = parseEventData("adapter.warning", event.data);
      if (data !== null) {
        sessions = mutateSession(sessions, sessionId, (session) => ({
          ...session,
          revision: session.revision + 1,
          warnings: [
            ...session.warnings,
            { seq: event.seq, code: data.code, message: data.message, ts: event.ts },
          ],
        }));
      }
      break;
    }

    case "memory.injected":
    case "memory.extracted":
    case "memory.saved": {
      const data = parseEventData(event.type, event.data);
      if (data !== null) {
        const kind = event.type.slice("memory.".length) as SessionMemoryEvent["kind"];
        sessions = mutateSession(sessions, sessionId, (session) => ({
          ...session,
          revision: session.revision + 1,
          memoryEvents: [
            ...(session.memoryEvents ?? []),
            { seq: event.seq, turnId: event.turn_id, ts: event.ts, kind, data } as SessionMemoryEvent,
          ],
        }));
      }
      break;
    }

    default:
      // 未知事件类型：只推进 lastSeq，不破坏已有状态。
      break;
  }

  return {
    lastSeq: event.seq,
    sessions,
    order: viewChanged ? computeOrder(sessions) : state.order,
  };
}

/** 依次应用一批事件（批内按到达顺序；重复 / 过期 seq 会被丢弃）。 */
export function applyEvents(state: EventStoreState, events: readonly NexusEvent[]): EventStoreState {
  let next = state;
  for (const event of events) {
    next = applyEvent(next, event);
  }
  return next;
}

function applySnapshotViews(
  state: EventStoreState,
  views: readonly SessionView[],
): EventStoreState {
  let sessions = state.sessions;
  let changed = false;
  for (const view of views) {
    if (typeof view.last_seq !== "number" || !Number.isFinite(view.last_seq)) continue;
    const next = applySessionView(sessions, view, view.last_seq);
    if (next !== sessions) {
      sessions = next;
      changed = true;
    }
  }
  if (!changed) return state;
  return { lastSeq: state.lastSeq, sessions, order: computeOrder(sessions) };
}

export function eventStoreReducer(
  state: EventStoreState,
  action: EventStoreAction,
): EventStoreState {
  switch (action.type) {
    case "events":
      if (action.events.length === 0) return state;
      return applyEvents(state, action.events);
    case "sessions.snapshot":
      if (action.sessions.length === 0) return state;
      return applySnapshotViews(state, action.sessions);
    case "session.upsert":
      return applySnapshotViews(state, [action.session]);
    case "cursor":
      return action.lastSeq > state.lastSeq ? { ...state, lastSeq: action.lastSeq } : state;
    case "session.history":
      return applySessionHistory(state, action.sessionId, action.events);
    case "session.remove": {
      if (state.sessions[action.sessionId] === undefined) return state;
      const sessions = { ...state.sessions };
      delete sessions[action.sessionId];
      return { ...state, sessions, order: state.order.filter((id) => id !== action.sessionId) };
    }
    default:
      return state;
  }
}

/**
 * D13：用一个会话的完整事件重建它的时间线。
 *
 * 为什么是重建而不是增量合并：全局 lastSeq 在冷启动时已经跳到头，
 * 历史事件的 seq 全都 <= lastSeq，增量路径会把它们全当过期丢掉；
 * 而且文本增量不是幂等的，半条实时轮次和历史拼在一起必然重复。
 * 调用方把「拉历史期间到达的实时事件」一并递进来，这里按 seq 去重排序，
 * 从空状态跑一遍同一套 applyEvent——一条实现，不写第二套归约。
 * 会话视图保留现有的（它比历史里的 session.updated 新）。
 */
export function applySessionHistory(
  state: EventStoreState,
  sessionId: string,
  events: readonly NexusEvent[],
): EventStoreState {
  const bySeq = new Map<number, NexusEvent>();
  for (const event of events) {
    if (event.session_id === sessionId && Number.isFinite(event.seq)) bySeq.set(event.seq, event);
  }
  const sorted = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  let temp = createInitialEventState();
  for (const event of sorted) temp = applyEvent(temp, event);
  const rebuilt = temp.sessions[sessionId] ?? createEmptySessionState();
  const existing = state.sessions[sessionId];
  const keepExistingView = existing?.view !== undefined && existing.view !== null;
  const session: SessionEventState = {
    ...rebuilt,
    view: keepExistingView ? existing.view : rebuilt.view,
    watermark: keepExistingView ? existing.watermark : rebuilt.watermark,
    revision: (existing?.revision ?? 0) + 1,
  };
  const sessions = { ...state.sessions, [sessionId]: session };
  return {
    lastSeq: Math.max(state.lastSeq, temp.lastSeq),
    sessions,
    order: session.view !== null && !state.order.includes(sessionId) ? computeOrder(sessions) : state.order,
  };
}

/** 按 reducer 维护的顺序返回有视图的会话。 */
export function selectOrderedSessions(state: EventStoreState): SessionView[] {
  const out: SessionView[] = [];
  for (const id of state.order) {
    const view = state.sessions[id]?.view;
    if (view !== undefined && view !== null) out.push(view);
  }
  return out;
}

export function selectSession(
  state: EventStoreState,
  sessionId: string | null | undefined,
): SessionEventState | undefined {
  if (sessionId === null || sessionId === undefined) return undefined;
  return state.sessions[sessionId];
}

export function selectSessionView(
  state: EventStoreState,
  sessionId: string | null | undefined,
): SessionView | null {
  return selectSession(state, sessionId)?.view ?? null;
}

/** 该会话最近一个仍在运行中的轮次（没有则 undefined）。 */
export function selectActiveTurn(session: SessionEventState | undefined): TurnState | undefined {
  if (session === undefined) return undefined;
  for (let i = session.turns.length - 1; i >= 0; i -= 1) {
    const turn = session.turns[i]!;
    if (turn.status === "running") return turn;
  }
  return undefined;
}

/** 会话是否处于运行中（用于停止按钮、输入区状态）。 */
export function isSessionRunning(state: EventStoreState, sessionId: string): boolean {
  return state.sessions[sessionId]?.view?.status === "running";
}
