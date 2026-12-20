import { randomUUID } from "node:crypto";
import {
  ADAPTER_PROTOCOL_VERSION,
  ERROR_CODES,
  NxcError,
  eventDataSchemas,
  honestStateOf,
  type AdapterEvent,
  type EventDataMap,
  type EventType,
  type HarnessDescriptor,
  type MemoryInjection,
  type NexusEvent,
  type SessionView,
  type TurnError,
  type Usage,
} from "@nexuscore/contracts";
import type { SessionRow, Store, TurnRow } from "./db.js";
import { HttpError, unavailableError } from "./errors.js";
import type { AdapterRegistry, RegisteredAdapter } from "./registry.js";

export interface CreateSessionInput {
  harness: string;
  title?: string | undefined;
  model?: string | null | undefined;
  effort?: string | null | undefined;
  permission_mode?: string | null | undefined;
  workspace_path?: string | null | undefined;
  harness_slot?: string | null | undefined;
  harness_profile?: string | null | undefined;
}

export type PatchSessionInput = {
  [K in keyof CreateSessionInput]?: CreateSessionInput[K] | undefined;
};

type LiveTurn = {
  turnId: string;
  sessionId: string;
  cancel: () => Promise<void>;
  abort: AbortController;
};

const USAGE_KEYS = [
  "input_tokens",
  "output_tokens",
  "cache_read_tokens",
  "cache_write_tokens",
  "reasoning_tokens",
  "total_tokens",
] as const;

/** 缺字段补 null；source 只认已知四种，认不出来一律 unknown，绝不默认官方。 */
export function normalizeUsage(raw: unknown): Usage {
  const source = raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const out: Record<string, unknown> = {};
  for (const key of USAGE_KEYS) {
    const value = source[key];
    out[key] = typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : null;
  }
  out["source"] = ["provider", "estimate", "simulated"].includes(source["source"] as string)
    ? source["source"]
    : "unknown";
  out["final"] = source["final"] === true;
  return out as Usage;
}

function toView(row: SessionRow, lastSeq: number): SessionView {
  return {
    id: row.id,
    title: row.title,
    harness: row.harness,
    harness_locked: row.harness_locked === 1,
    harness_session_id: row.harness_session_id,
    harness_slot: row.harness_slot,
    harness_profile: row.harness_profile,
    model: row.model,
    effort: row.effort,
    permission_mode: row.permission_mode,
    workspace_path: row.workspace_path,
    status: row.status,
    adapter_protocol_version: row.adapter_protocol_version,
    created_at: row.created_at,
    updated_at: row.updated_at,
    last_seq: lastSeq,
    mission_id: row.mission_id ?? null,
  };
}

export class SessionRuntime {
  private readonly live = new Map<string, LiveTurn>();
  /** 正在做异步预检/启动预留的会话 id（postMessage 的 await 区间互斥）。 */
  private readonly posting = new Set<string>();
  private readonly listeners = new Set<(event: NexusEvent) => void>();

  constructor(
    private readonly store: Store,
    private readonly registry: AdapterRegistry,
    /** CT3-BE-06：运行时记忆注入 provider；不传 = 既有行为（memory_injection 为 null）。 */
    private readonly options?: { memoryInjection?: (session: SessionRow) => MemoryInjection | null },
  ) {}

  subscribe(listener: (event: NexusEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** 启动恢复：running 的轮次标 interrupted，会话回 idle，不重跑。 */
  recover(): NexusEvent[] {
    const emitted: NexusEvent[] = [];
    for (const turn of this.store.runningTurns()) {
      const error: TurnError = {
        code: ERROR_CODES.SESSION_INTERRUPTED,
        message: "服务重启，进行中的轮次已中断",
        hint: "可以重新发送消息",
      };
      const now = new Date().toISOString();
      this.store.transaction(() => {
        this.store.updateTurn(turn.id, {
          status: "interrupted",
          error_json: JSON.stringify(error),
          ended_at: now,
        });
        this.store.updateSession(turn.session_id, { status: "idle", updated_at: now });
      });
      emitted.push(
        this.emit(
          turn.session_id,
          turn.id,
          "turn.completed",
          {
            turn_id: turn.id,
            status: "interrupted",
            error,
          },
          now,
        ),
      );
      emitted.push(this.emitSession(turn.session_id));
    }
    return emitted;
  }

  async listHarnesses(): Promise<HarnessDescriptor[]> {
    return this.registry.describeAll();
  }

  async harnessModels(
    id: string,
  ): Promise<{ models: HarnessDescriptor["models"]; source: "adapter" }> {
    const entry = this.requireAdapter(id);
    const descriptor = await this.registry.describe(entry);
    return { models: descriptor.models, source: "adapter" };
  }

  listSessions(): SessionView[] {
    return this.store.listSessions().map((row) => toView(row, this.store.lastSeqForSession(row.id)));
  }

  /** 全部会话（含使命内部会话）。 */
  listAllSessions(): SessionView[] {
    return this.store
      .listAllSessions()
      .map((row) => toView(row, this.store.lastSeqForSession(row.id)));
  }

  /** C9 删除前检查：有活回合或正在启动回合就不能删。 */
  isSessionBusy(id: string): boolean {
    return this.live.has(id) || this.posting.has(id);
  }

  getSession(id: string): SessionView {
    return this.viewOf(this.requireSession(id));
  }

  /**
   * 创建会话。`internal.missionId` 仅供使命内部调用（CT1+），
   * 公开 HTTP 创建体不含 mission_id。
   */
  async createSession(
    input: CreateSessionInput,
    internal?: { missionId?: string },
  ): Promise<SessionView> {
    const entry = this.requireAdapter(input.harness);
    const descriptor = await this.requireRunnable(entry);
    const now = new Date().toISOString();
    const row: SessionRow = {
      id: randomUUID(),
      title: input.title ?? "新会话",
      harness: input.harness,
      harness_locked: 0,
      harness_session_id: null,
      harness_slot: input.harness_slot ?? null,
      harness_profile: input.harness_profile ?? null,
      model: input.model === undefined ? defaultModel(descriptor) : input.model,
      effort: input.effort ?? null,
      permission_mode: input.permission_mode ?? null,
      workspace_path: input.workspace_path ?? null,
      status: "draft",
      adapter_protocol_version: ADAPTER_PROTOCOL_VERSION,
      created_at: now,
      updated_at: now,
      mission_id: internal?.missionId ?? null,
    };
    this.store.insertSession(row);
    this.emitSession(row.id);
    return this.viewOf(row);
  }

  async patchSession(id: string, patch: PatchSessionInput): Promise<SessionView> {
    const row = this.requireSession(id);
    if (row.status === "running" || this.live.has(id)) {
      throw new HttpError(ERROR_CODES.SESSION_BUSY, "会话正在运行，不能修改", "等本轮结束或取消后再改");
    }

    const next: Partial<SessionRow> = { updated_at: new Date().toISOString() };
    if (patch.harness !== undefined && patch.harness !== row.harness) {
      if (row.harness_locked === 1) {
        throw new HttpError(
          ERROR_CODES.SESSION_HARNESS_LOCKED,
          "首条消息已发送，不能更换执行器",
          "新建会话以使用别的执行器",
        );
      }
      const entry = this.requireAdapter(patch.harness);
      const descriptor = await this.requireRunnable(entry);
      next.harness = patch.harness;
      next.harness_session_id = null;
      if (patch.model === undefined) next.model = defaultModel(descriptor);
    }

    if (patch.title !== undefined) next.title = patch.title;
    if (patch.model !== undefined) next.model = patch.model;
    if (patch.effort !== undefined) next.effort = patch.effort;
    if (patch.permission_mode !== undefined) next.permission_mode = patch.permission_mode;
    if (patch.workspace_path !== undefined) next.workspace_path = patch.workspace_path;
    if (patch.harness_slot !== undefined) next.harness_slot = patch.harness_slot;
    if (patch.harness_profile !== undefined) next.harness_profile = patch.harness_profile;

    this.store.updateSession(id, next);
    this.emitSession(id);
    return this.getSession(id);
  }

  async postMessage(
    id: string,
    text: string,
  ): Promise<{ turn_id: string; user_item_id: string; session: SessionView }> {
    const row = this.requireSession(id);
    if (row.status === "running" || this.live.has(id) || this.posting.has(id)) {
      throw new HttpError(ERROR_CODES.SESSION_BUSY, "会话正在运行", "等本轮结束或取消后再发");
    }
    const entry = this.requireAdapter(row.harness);
    // await 预检期间占位，避免两个并发请求同时通过上面的检查。
    this.posting.add(id);
    try {
      await this.requireRunnable(entry);

      // 预检后重新读一次会话：await 期间可能被并发修改/启动。
      const fresh = this.requireSession(id);
      if (fresh.status === "running" || this.live.has(id)) {
        throw new HttpError(ERROR_CODES.SESSION_BUSY, "会话正在运行", "等本轮结束或取消后再发");
      }

      const now = new Date().toISOString();
      const turnId = randomUUID();
      const userItemId = `${turnId}:user:0`;
      const ordinal = this.store.nextOrdinal(id);

      this.store.transaction(() => {
        this.store.updateSession(id, {
          harness_locked: 1,
          status: "running",
          updated_at: now,
        });
        this.store.insertTurn({
          id: turnId,
          session_id: id,
          ordinal,
          user_item_id: userItemId,
          user_text: text,
          status: "running",
          harness_session_id: fresh.harness_session_id,
          error_json: null,
          usage_json: null,
          started_at: now,
          ended_at: null,
          adapter_protocol_version: ADAPTER_PROTOCOL_VERSION,
        });
      });

      const session = this.viewOf(this.requireSession(id));
      this.emit(id, null, "user.message", { item_id: userItemId, text }, now);
      this.emit(
        id,
        turnId,
        "turn.started",
        {
          turn_id: turnId,
          ordinal,
          harness: fresh.harness,
          model: fresh.model,
          effort: fresh.effort,
          permission_mode: fresh.permission_mode,
        },
        now,
      );
      this.emitSession(id);

      const abort = new AbortController();
      const memoryInjection = this.memoryInjectionFor(id, fresh);
      const run = entry.adapter.run({
        session_id: id,
        turn_id: turnId,
        ordinal,
        text,
        harness_session_id: fresh.harness_session_id,
        model: fresh.model,
        effort: fresh.effort,
        permission_mode: fresh.permission_mode,
        workspace_path: fresh.workspace_path,
        harness_slot: fresh.harness_slot,
        harness_profile: fresh.harness_profile,
        signal: abort.signal,
        memory_injection: memoryInjection,
      });
      this.live.set(id, { turnId, sessionId: id, cancel: () => run.cancel(), abort });
      void this.drive(turnId, id, run.events);

      return { turn_id: turnId, user_item_id: userItemId, session };
    } finally {
      this.posting.delete(id);
    }
  }

  async cancel(id: string): Promise<{ turn_id: string }> {
    const live = this.live.get(id);
    if (!live) {
      throw new HttpError(ERROR_CODES.SESSION_NOT_RUNNING, "没有正在运行的轮次", "先发送消息");
    }
    await live.cancel();
    live.abort.abort();
    return { turn_id: live.turnId };
  }

  eventsPage(
    afterSeq: number,
    limit: number,
    sessionId?: string,
  ): { events: NexusEvent[]; last_seq: number; head_seq: number; has_more: boolean } {
    const rows = this.store.listEvents(afterSeq, limit, sessionId);
    const events = rows.map(decodeEvent);
    const head = this.store.headSeq();
    const last = events.length === 0 ? afterSeq : events[events.length - 1]!.seq;
    const hasMore = this.store.countEventsAfter(last, sessionId) > 0;
    return { events, last_seq: last, head_seq: head, has_more: hasMore };
  }

  private async drive(
    turnId: string,
    sessionId: string,
    events: AsyncIterable<AdapterEvent>,
  ): Promise<void> {
    let failed: TurnError | null = null;
    let sawTerminal = false;
    try {
      for await (const event of events) {
        if (this.live.get(sessionId)?.turnId !== turnId) return;
        this.applyAdapterEvent(sessionId, turnId, event);
      }
    } catch (error) {
      if (isClosed(error)) return;
      if (isAbort(error)) {
        sawTerminal = true;
        this.finishTurn(sessionId, turnId, "cancelled", null);
      } else {
        failed = toTurnError(error);
      }
    } finally {
      if (this.live.get(sessionId)?.turnId === turnId) {
        this.live.delete(sessionId);
      }
    }

    if (sawTerminal) return;
    try {
      this.finishTurn(sessionId, turnId, failed ? "failed" : "succeeded", failed);
    } catch (error) {
      if (isClosed(error)) return;
      throw error;
    }
  }

  private applyAdapterEvent(sessionId: string, turnId: string, event: AdapterEvent): void {
    if (event.type === "harness.session") {
      const harnessSessionId = (event.data as { harness_session_id: string }).harness_session_id;
      const now = new Date().toISOString();
      this.store.updateSession(sessionId, {
        harness_session_id: harnessSessionId,
        updated_at: now,
      });
      this.store.updateTurn(turnId, { harness_session_id: harnessSessionId });
      this.emit(sessionId, turnId, "harness.session", { harness_session_id: harnessSessionId });
      this.emitSession(sessionId);
      return;
    }
    if (event.type === "usage") {
      const usage = normalizeUsage((event.data as { usage: unknown }).usage);
      this.store.updateTurn(turnId, { usage_json: JSON.stringify(usage) });
      this.emit(sessionId, turnId, "usage", { usage });
      return;
    }
    const parsed = eventDataSchemas[event.type].safeParse(event.data);
    if (!parsed.success) {
      this.emit(sessionId, null, "adapter.warning", {
        code: ERROR_CODES.ADAPTER_INCOMPATIBLE,
        message: `适配器事件 ${event.type} 字段不合法，已丢弃`,
      });
      return;
    }
    this.emit(sessionId, turnId, event.type, parsed.data as EventDataMap[typeof event.type]);
  }

  private finishTurn(
    sessionId: string,
    turnId: string,
    status: "succeeded" | "failed" | "cancelled",
    error: TurnError | null,
  ): void {
    const now = new Date().toISOString();
    const sessionStatus = status === "failed" ? "error" : "idle";
    this.store.transaction(() => {
      this.store.updateTurn(turnId, {
        status,
        error_json: error ? JSON.stringify(error) : null,
        ended_at: now,
      });
      this.store.updateSession(sessionId, { status: sessionStatus, updated_at: now });
    });
    this.emit(sessionId, turnId, "turn.completed", { turn_id: turnId, status, error }, now);
    this.emitSession(sessionId);
  }

  private emit<T extends EventType>(
    sessionId: string,
    turnId: string | null,
    type: T,
    data: EventDataMap[T],
    ts: string = new Date().toISOString(),
  ): NexusEvent {
    const row = this.store.appendEvent({
      session_id: sessionId,
      turn_id: turnId,
      ts,
      type,
      data_json: JSON.stringify(data),
    });
    const event: NexusEvent = {
      seq: row.seq,
      session_id: sessionId,
      turn_id: turnId,
      ts,
      type,
      data: data as unknown as Record<string, unknown>,
    };
    for (const listener of this.listeners) listener(event);
    return event;
  }

  private emitSession(sessionId: string): NexusEvent {
    const view = this.getSession(sessionId);
    return this.emit(sessionId, null, "session.updated", { session: view });
  }

  private viewOf(row: SessionRow): SessionView {
    return toView(row, this.store.lastSeqForSession(row.id));
  }

  private requireSession(id: string): SessionRow {
    const row = this.store.getSession(id);
    if (!row) {
      throw new HttpError(ERROR_CODES.SESSION_NOT_FOUND, "会话不存在", "检查会话 id");
    }
    return row;
  }

  /**
   * CT3-BE-06：取本轮的记忆注入清单。
   * provider 抛异常时降级为「关闭原生记忆 + 不注入模板」，绝不吞掉会话主流程。
   */
  private memoryInjectionFor(id: string, session: SessionRow): MemoryInjection | null {
    const provider = this.options?.memoryInjection;
    if (provider === undefined) return null;
    try {
      const injection = provider(session);
      return injection ?? null;
    } catch {
      return {
        session_id: id,
        scopes: [],
        instruction_template: "",
        index_text: "",
        token_estimate: 0,
        truncated: false,
        memory_enabled: false,
        read_only: false,
        degradation_labels: ["memory_unavailable"],
        generated_at: new Date().toISOString(),
      };
    }
  }

  private requireAdapter(id: string): RegisteredAdapter {
    const entry = this.registry.get(id);
    if (!entry) {
      throw new HttpError(ERROR_CODES.HARNESS_NOT_FOUND, `执行器 ${id} 不存在`, "查看 /harnesses");
    }
    return entry;
  }

  private async requireRunnable(entry: RegisteredAdapter): Promise<HarnessDescriptor> {
    const descriptor = await this.registry.describe(entry);
    // A1：拦的是「没装/明确没登录/被封」，不是「未验证」。未验证的能跑，
    // 界面靠 run_warning 把话说在前头；用户显式选了它，就是显式放行。
    if (!honestStateOf(descriptor).runnable) {
      throw unavailableError(descriptor.availability, descriptor.unavailable_reason);
    }
    return descriptor;
  }
}

function defaultModel(descriptor: HarnessDescriptor): string | null {
  const models = descriptor.models;
  return models.find((model) => model.is_default)?.id ?? models[0]?.id ?? null;
}

function isClosed(error: unknown): boolean {
  return error instanceof Error && error.message.includes("database is not open");
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.message === "aborted");
}

function toTurnError(error: unknown): TurnError {
  if (error instanceof NxcError) {
    return { code: error.code, message: error.message, hint: error.hint };
  }
  return {
    code: ERROR_CODES.HARNESS_EXEC_FAILED,
    message: "执行器运行失败",
    hint: "可重试或更换执行器",
  };
}

function decodeEvent(row: {
  seq: number;
  session_id: string;
  turn_id: string | null;
  ts: string;
  type: string;
  data_json: string;
}): NexusEvent {
  return {
    seq: row.seq,
    session_id: row.session_id,
    turn_id: row.turn_id,
    ts: row.ts,
    type: row.type,
    data: JSON.parse(row.data_json) as Record<string, unknown>,
  };
}

export type { TurnRow };
