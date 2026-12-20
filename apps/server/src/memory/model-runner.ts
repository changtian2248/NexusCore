/**
 * CT4 NexusMemory NM3 模型运行端口（docs/CT4_SPEC.md §5.1）。
 *
 * 默认实现 `RuntimeMemoryModelRunner`：临时新建 `NexusMemory ...` 内部会话 → 发送提示词 →
 * 等待轮次终态 → 分页收集 `item.text.delta` → 从 `turn.usage_json` 解析用量。
 * 会话标题前缀 `NexusMemory ` 供 runtime 注入 provider 识别为自动化内部会话（不注入记忆模板，避免递归）。
 */
import type { Store, TurnRow } from "../db.js";
import { executorNotConfiguredError } from "../errors.js";
import type { SessionRuntime } from "../runtime.js";

/** 记忆模型请求（自动提取 / AutoDream 整理共用）。 */
export interface MemoryModelRequest {
  kind: "extract" | "dream";
  systemPrompt: string;
  userPrompt: string;
  missionId: string | null;
  agentId: string | null;
  cycleId: string | null;
  harnessId: string | null;
  model: string | null;
  jobId: string;
  scopeId: string;
}

/** 记忆模型结果。 */
export interface MemoryModelResult {
  text: string;
  usageTokens: number | null;
  usageSource: "provider" | "estimate" | "unknown";
  harnessSessionId: string | null;
}

/** 模型运行端口（测试可注入自定义实现，不触发真实 harness）。 */
export interface MemoryModelRunner {
  run(req: MemoryModelRequest): Promise<MemoryModelResult>;
}

/** 默认运行时 runner 选项。 */
export interface RuntimeMemoryModelRunnerOptions {
  runtime: SessionRuntime;
  store: Store;
  defaultHarness?: string;
  turnTimeoutMs?: number;
  pollIntervalMs?: number;
}

const DEFAULT_TURN_TIMEOUT_MS = 600_000;
const DEFAULT_POLL_INTERVAL_MS = 20;
const USAGE_COMPONENT_KEYS = [
  "input_tokens",
  "output_tokens",
  "cache_read_tokens",
  "cache_write_tokens",
  "reasoning_tokens",
] as const;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, Math.max(0, ms));
  });
}

function finiteInt(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : null;
}

/** 解析 turn.usage_json：total_tokens 优先，否则已知分量求和；全未知 → null/unknown。 */
export function parseTurnUsage(raw: string | null): {
  usageTokens: number | null;
  usageSource: "provider" | "estimate" | "unknown";
} {
  if (raw === null || raw === "") return { usageTokens: null, usageSource: "unknown" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { usageTokens: null, usageSource: "unknown" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { usageTokens: null, usageSource: "unknown" };
  }
  const usage = parsed as Record<string, unknown>;
  const total = finiteInt(usage["total_tokens"]);
  if (total !== null) return { usageTokens: total, usageSource: "provider" };
  let sum = 0;
  let known = false;
  for (const key of USAGE_COMPONENT_KEYS) {
    const value = finiteInt(usage[key]);
    if (value !== null) {
      sum += value;
      known = true;
    }
  }
  if (known) return { usageTokens: sum, usageSource: "provider" };
  return { usageTokens: null, usageSource: "unknown" };
}

/** 基于 SessionRuntime 的默认记忆模型运行器（没有默认执行器：没配置就老实报错，不静默跑 mock）。 */
export class RuntimeMemoryModelRunner implements MemoryModelRunner {
  private readonly runtime: SessionRuntime;
  private readonly store: Store;
  private readonly defaultHarness: string | undefined;
  private readonly turnTimeoutMs: number;
  private readonly pollIntervalMs: number;

  constructor(options: RuntimeMemoryModelRunnerOptions) {
    this.runtime = options.runtime;
    this.store = options.store;
    this.defaultHarness = options.defaultHarness;
    this.turnTimeoutMs = options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  }

  async run(req: MemoryModelRequest): Promise<MemoryModelResult> {
    const harness = req.harnessId || this.defaultHarness || null;
    if (harness === null) throw executorNotConfiguredError("记忆自动化");
    const label = req.kind === "extract" ? "自动提取" : "AutoDream 整理";
    const session = await this.runtime.createSession(
      { harness, title: `NexusMemory ${label} ${req.jobId}`, model: req.model },
      req.missionId !== null ? { missionId: req.missionId } : undefined,
    );
    const posted = await this.runtime.postMessage(
      session.id,
      `${req.systemPrompt}\n\n${req.userPrompt}`,
    );
    const turnId = posted.turn_id;

    // 轮询轮次终态；超时则取消该会话当前轮次并抛出。
    const deadline = Date.now() + this.turnTimeoutMs;
    let turn: TurnRow | undefined = this.store.getTurn(turnId);
    while (turn === undefined || turn.status === "running") {
      if (Date.now() >= deadline) {
        try {
          await this.runtime.cancel(session.id);
        } catch {
          // 轮次可能刚好已结束，取消失败不掩盖超时错误。
        }
        throw new Error(`memory model turn timeout after ${this.turnTimeoutMs}ms`);
      }
      await sleep(this.pollIntervalMs);
      turn = this.store.getTurn(turnId);
    }
    if (turn === undefined) {
      throw new Error("memory model turn failed: missing");
    }
    if (turn.status !== "succeeded") {
      throw new Error(`memory model turn failed: ${turn.status}`);
    }

    // 分页收集本轮助手文本（item.text.delta）。
    let text = "";
    let afterSeq = 0;
    for (let guard = 0; guard < 10_000; guard += 1) {
      const page = this.runtime.eventsPage(afterSeq, 1000, session.id);
      for (const event of page.events) {
        afterSeq = Math.max(afterSeq, event.seq);
        if (event.turn_id !== turnId || event.type !== "item.text.delta") continue;
        const delta = (event.data as { delta?: unknown }).delta;
        if (typeof delta === "string") text += delta;
      }
      if (!page.has_more || page.events.length === 0) break;
    }

    const usage = parseTurnUsage(turn.usage_json);
    return {
      text,
      usageTokens: usage.usageTokens,
      usageSource: usage.usageSource,
      harnessSessionId: session.id,
    };
  }
}
