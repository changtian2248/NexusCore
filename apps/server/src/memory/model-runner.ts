/**
 * CT4 NexusMemory NM3 模型运行端口（docs/CT4_SPEC.md §5.1）。
 *
 * 默认实现 `RuntimeMemoryModelRunner`：临时新建 `NexusMemory ...` 内部会话 → 发送提示词 →
 * 等待轮次终态 → 分页收集 `item.text.delta` → 从 `turn.usage_json` 解析用量。
 * 会话 kind=internal（C7），注入和提取都看字段不看标题——标题只是给人看的。
 */
import { usageFromJson } from "../budget/usage.js";
import type { Store, TurnRow } from "../db.js";
import { executorNotConfiguredError } from "../errors.js";
import type { SessionRuntime } from "../runtime.js";
import { loc } from "@nexuscore/contracts";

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
  /** 可选执行器实例 ID：绑定后子进程自动拿到供应商 Base URL / 凭据 / 代理。 */
  instanceId?: string | null;
  jobId: string;
  scopeId: string;
  /** B3：自动化先向闸预留的收据；runtime 认领它，不再预留第二遍。 */
  budgetReceiptId?: string | null;
  reserveTokens?: number;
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
  bindInstance?: (sessionId: string, instanceId: string) => void;
  turnTimeoutMs?: number;
  pollIntervalMs?: number;
}

const DEFAULT_TURN_TIMEOUT_MS = 600_000;
const DEFAULT_POLL_INTERVAL_MS = 20;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, Math.max(0, ms));
  });
}

/** 统一口径（B2-4）。旧版分量求和把推理重复加、还把推导数字标 provider。 */
export function parseTurnUsage(raw: string | null): {
  usageTokens: number | null;
  usageSource: "provider" | "estimate" | "unknown";
} {
  const parsed = usageFromJson(raw);
  if (parsed === null || parsed.total_tokens === null) {
    return { usageTokens: null, usageSource: "unknown" };
  }
  return {
    usageTokens: parsed.total_tokens,
    // simulated 在记忆任务的窄类型里没位置，降 unknown 也不许冒充 provider；
    // 账本收据里保留的是真来源。
    usageSource:
      parsed.usage_source === "provider" || parsed.usage_source === "estimate"
        ? parsed.usage_source
        : "unknown",
  };
}

/** 基于 SessionRuntime 的默认记忆模型运行器（没有默认执行器：没配置就老实报错，不静默跑 mock）。 */
export class RuntimeMemoryModelRunner implements MemoryModelRunner {
  private readonly runtime: SessionRuntime;
  private readonly store: Store;
  private readonly defaultHarness: string | undefined;
  private readonly bindInstance: ((sessionId: string, instanceId: string) => void) | undefined;
  private readonly turnTimeoutMs: number;
  private readonly pollIntervalMs: number;

  constructor(options: RuntimeMemoryModelRunnerOptions) {
    this.runtime = options.runtime;
    this.store = options.store;
    this.defaultHarness = options.defaultHarness;
    this.bindInstance = options.bindInstance;
    this.turnTimeoutMs = options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  }

  async run(req: MemoryModelRequest): Promise<MemoryModelResult> {
    const harness = req.harnessId || this.defaultHarness || null;
    if (harness === null) throw executorNotConfiguredError(loc("记忆自动化", "Memory automation"));
    const label = req.kind === "extract" ? "自动提取" : "AutoDream 整理";
    const session = await this.runtime.createSession(
      {
        harness,
        title: `NexusMemory ${label} ${req.jobId}`,
        model: req.model,
        // C14 整理/提取 Agent 收权：只读预设、不给工作区。内部会话在
        // 工具桥上本来就拿不到任何 NexusCore 工具（清单里根本没有），
        // 它唯一能做的就是读服务端给的提示词、吐 JSON；写记忆是
        // 服务端拿着计划做 CAS 校验之后的事。表达不了只读的家会在
        // 运行前被权限层拒绝，不降级成能写文件的会话。
        permission_mode: "read_only",
        workspace_path: null,
      },
      {
        kind: "internal",
        ...(req.missionId !== null ? { missionId: req.missionId } : {}),
        ...(req.instanceId ? { allowNotConfigured: true } : {}),
      },
    );
    if (req.instanceId && this.bindInstance) {
      this.bindInstance(session.id, req.instanceId);
    }
    const posted = await this.runtime.postMessage(
      session.id,
      `${req.systemPrompt}\n\n${req.userPrompt}`,
      {
        entry: "background_memory",
        missionId: req.missionId,
        agentId: req.agentId,
        cycleId: req.cycleId,
        memoryJobId: req.jobId,
        memoryScopeId: req.scopeId,
        ...(req.budgetReceiptId ? { receiptId: req.budgetReceiptId } : {}),
        ...(req.reserveTokens !== undefined ? { estimatedTokens: req.reserveTokens } : {}),
      },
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
