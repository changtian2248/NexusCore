import { randomUUID } from "node:crypto";
import {
  ADAPTER_PROTOCOL_VERSION,
  ERROR_CODES,
  NxcError,
  type AdapterEvent,
  type AdapterRun,
  type AdapterRunInput,
  type HarnessAdapter,
  type HarnessDescriptor,
  type Usage,
} from "@nexuscore/contracts";
import { loc } from "@nexuscore/contracts";
import { localized } from "../locale.js";

const SLOW_LIMIT_MS = 15_000;
const STEP_MS = 40;
/** CT4-BE-06：使命主控规划标记的最小合法计划（leadCyclePlanSchema）。 */
const LEAD_PLAN_JSON =
  '{"schema_version":1,"summary":"模拟规划完成","assessment":{"status":"on_track","progress_note":"mock","metric_updates":[]},"tasks":[],"decisions":[],"budget_increase_request":null,"memory_updates":[],"next_wake_seconds":null,"complete":false}';

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function abortError(): Error {
  const error = new Error("aborted");
  error.name = "AbortError";
  return error;
}

function usageFor(text: string): Usage {
  const input = Math.max(1, text.length);
  const output = input + 12;
  const reasoning = 4;
  return {
    input_tokens: input,
    output_tokens: output,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    reasoning_tokens: reasoning,
    total_tokens: input + output,
    // A1：编出来的数字不许挂官方用量（BUG-A1-3 的源头半边）。
    source: "simulated",
    final: true,
  };
}

export class MockAdapter implements HarnessAdapter {
  readonly id = "mock";
  readonly protocol_version = ADAPTER_PROTOCOL_VERSION;

  async describe(): Promise<HarnessDescriptor> {
    return {
      id: "mock",
      name: localized(loc("模拟执行器 (Mock)", "Simulated executor (Mock)")),
      description: localized(loc("离线演练执行器，不调用任何真实模型。默认不在正式列表里，也不会被选成默认值。", "An offline practice executor that calls no real model. It isn't in the regular list by default, and it never gets picked as a default.")),
      installed: true,
      version: "1.0.0",
      auth_state: "configured",
      kind: "simulated",
      install_state: "configured",
      availability: "simulated",
      unavailable_reason: null,
      capabilities: {
        streaming: true,
        resume: true,
        cancel: true,
        models: true,
        slots: false,
        profiles: false,
        permission_modes: ["default", "plan"],
        efforts: ["low", "medium", "high"],
      },
      models: [
        { id: "mock-fast", label: "Mock Fast", is_default: true },
        { id: "mock-think", label: "Mock Think" },
      ],
    };
  }

  run(input: AdapterRunInput): AdapterRun {
    const controller = new AbortController();
    const onParentAbort = (): void => controller.abort();
    if (input.signal.aborted) controller.abort();
    else input.signal.addEventListener("abort", onParentAbort, { once: true });

    const events = this.produce(input, controller.signal);
    return {
      events,
      cancel: async () => {
        controller.abort();
      },
    };
  }

  private async *produce(
    input: AdapterRunInput,
    signal: AbortSignal,
  ): AsyncGenerator<AdapterEvent> {
    const text = input.text;
    const fail = text.includes("[fail]");
    const slow = text.includes("[slow]");
    const forceNew = text.includes("[new-session]");
    const noTool = text.includes("[notool]");
    // CT4-BE-04：NexusMemory 自动化内部标记（自动提取 / AutoDream）；无标记输出保持不变。
    const memoryExtract = text.includes("NEXUSCORE_MEMORY_EXTRACT_V1");
    const memoryDream = text.includes("NEXUSCORE_MEMORY_DREAM_V1");
    // CT4-BE-06：使命主控周期规划标记（输出最小合法计划 + usage）。
    const leadPlan = text.includes("NEXUSCORE_LEAD_PLAN_V1");

    const harnessSessionId =
      forceNew || input.harness_session_id === null
        ? `mock-${randomUUID()}`
        : input.harness_session_id;

    if (harnessSessionId !== input.harness_session_id) {
      yield { type: "harness.session", data: { harness_session_id: harnessSessionId } };
    }

    if (memoryExtract || memoryDream) {
      const textId = `${input.turn_id}:text:0`;
      yield {
        type: "item.text.delta",
        data: {
          item_id: textId,
          delta: memoryExtract
            ? '{"candidates":[]}'
            : '{"summary":"模拟整理完成","merged":[],"archived":[],"conflicts":[]}',
        },
      };
      return;
    }

    // B11/B12：intake 和盲审的演练输出。标模拟，不装真模型。
    if (text.includes("NEXUSCORE_MISSION_INTAKE_V1")) {
      yield { type: "item.text.delta", data: { item_id: `${input.turn_id}:text:0`, delta: JSON.stringify({
        questions: ["（模拟）成功长什么样？用什么指标量？", "（模拟）预算和截止怎么定？"],
        draft: null, suggested_budget: null,
      }) } };
      yield { type: "usage", data: { usage: usageFor(text) } };
      return;
    }
    if (text.includes("NEXUSCORE_FRESH_EYES_V1")) {
      yield { type: "item.text.delta", data: { item_id: `${input.turn_id}:text:0`, delta: JSON.stringify({
        summary: "模拟审查完成（mock，没看过真材料之外的任何东西）",
        findings: [{ title: "模拟发现", category: "rehearsal", severity: "info", observation: "这是 mock 演练的占位发现，不是真审查结论。", evidence: null, impact: null, suggestion: "换一家真实执行器跑真审查。", confidence: 0.1 }],
      }) } };
      yield { type: "usage", data: { usage: usageFor(text) } };
      return;
    }
    if (leadPlan) {
      yield {
        type: "item.text.delta",
        data: { item_id: `${input.turn_id}:text:0`, delta: LEAD_PLAN_JSON },
      };
      yield { type: "usage", data: { usage: usageFor(text) } };
      return;
    }

    const reasoningId = `${input.turn_id}:reasoning:0`;
    const textId = `${input.turn_id}:text:0`;
    const reasoning = ["先看用户要什么。", "整理成回答。"];
    const summary = text.replace(/\[[^\]]*\]/g, "").trim().slice(0, 80);
    const answer = [`收到：${summary || "（空）"}。`,
      ...(input.attachments?.length ? [`附件（模拟，没真看过）：${input.attachments.map((a) => `${a.name} ${a.media_type} sha256=${a.sha256.slice(0, 12)}`).join("；")}。`] : []),
      "模拟执行完成。"];

    for (const delta of reasoning) {
      await sleep(STEP_MS, signal);
      yield { type: "item.reasoning.delta", data: { item_id: reasoningId, delta } };
    }

    if (fail) {
      await sleep(STEP_MS, signal);
      yield { type: "item.text.delta", data: { item_id: textId, delta: "准备失败。" } };
      throw new NxcError(
        ERROR_CODES.HARNESS_EXEC_FAILED,
        localized(loc("模拟执行失败（按指令触发）", "Simulated execution failed (triggered as instructed)")),
        localized(loc("可重试或更换执行器", "Retry, or switch executors")),
      );
    }

    if (slow) {
      const deadline = Date.now() + SLOW_LIMIT_MS;
      let n = 0;
      while (Date.now() < deadline) {
        await sleep(200, signal);
        n += 1;
        yield {
          type: "item.text.delta",
          data: { item_id: textId, delta: `慢速片段 ${n}。` },
        };
      }
      return;
    }

    for (const delta of answer) {
      await sleep(STEP_MS, signal);
      yield { type: "item.text.delta", data: { item_id: textId, delta } };
    }

    if (!noTool) {
      const callId = `call-${input.turn_id}`;
      await sleep(STEP_MS, signal);
      yield {
        type: "item.tool_call",
        data: {
          item_id: `${input.turn_id}:tool:0`,
          call_id: callId,
          tool: "mock_echo",
          input: { text: summary },
        },
      };
      await sleep(STEP_MS, signal);
      yield {
        type: "item.tool_result",
        data: {
          item_id: `${input.turn_id}:tool:0`,
          call_id: callId,
          status: "ok",
          output: { echoed: summary },
          error: null,
        },
      };
    }

    await sleep(STEP_MS, signal);
    yield { type: "usage", data: { usage: usageFor(text) } };
  }
}
