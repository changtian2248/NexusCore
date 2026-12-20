/**
 * B11/B12：按「实例优先、执行器其次」的规格建会话，使命侧共用一份。
 *
 * 团队成员那份在 teams/service.ts（B5），这里是使命 lead、审查员、
 * 派生成员、intake 会话共用的同款逻辑：带 instance_id 时执行器/
 * 槽位/Profile 以实例为准（规格里写了别的 harness 直接拒，不猜），
 * 会话建好立刻绑实例，凭据才有地方取。mock 不是兜底：调用方必须
 * 先确认这是显式演练（assertRehearsal），这里不替谁圆场。
 */
import { ERROR_CODES, loc, type SessionView } from "@nexuscore/contracts";
import { HttpError } from "../errors.js";
import type { InternalSessionOrigin, SessionRuntime } from "../runtime.js";
import type { TeamInstancePort } from "../teams/service.js";

export interface SessionSpec {
  instance_id?: string | undefined;
  harness_id?: string | undefined;
  model?: string | null | undefined;
  effort?: string | null | undefined;
  permission_mode?: string | null | undefined;
  workspace_path?: string | null | undefined;
  rehearsal?: boolean | undefined;
}

/** mock 必须显式演练（B11-1）。实例是 mock 的也一样。 */
export function assertNotSilentMock(
  instances: TeamInstancePort | null,
  spec: SessionSpec,
  whatZh: string,
  whatEn: string,
): void {
  const harness =
    spec.instance_id !== undefined && instances !== null
      ? instances.getInstance(spec.instance_id).harness
      : spec.harness_id;
  if (harness === "mock" && spec.rehearsal !== true) {
    throw new HttpError(
      ERROR_CODES.VALIDATION_INVALID_REQUEST,
      loc(`${whatZh}不能静默用 mock`, `${whatEn} can't silently use the mock executor`),
      loc(
        "选一家真实执行器或实例；真想演练流程就明写 rehearsal=true，输出会全程标模拟",
        "Pick a real executor or instance; if you really want to rehearse the flow, set rehearsal=true explicitly and the output stays labeled simulated throughout",
      ),
    );
  }
}

export async function createSessionFromSpec(
  runtime: SessionRuntime,
  instances: TeamInstancePort | null,
  spec: SessionSpec,
  title: string,
  origin: InternalSessionOrigin,
): Promise<{ session: SessionView; instanceId: string | null }> {
  if (spec.instance_id !== undefined) {
    if (instances === null) {
      throw new Error("实例服务没接线，不能按实例建会话（服务端装配问题）");
    }
    const instance = instances.getInstance(spec.instance_id);
    if (spec.harness_id !== undefined && spec.harness_id !== instance.harness) {
      throw new HttpError(
        ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc(`实例是 ${instance.harness} 的，规格却写了 ${spec.harness_id}`, `The instance belongs to ${instance.harness}, but the spec says ${spec.harness_id}`),
        loc("两者对齐，或者只给 instance_id", "Align the two, or give only instance_id"),
      );
    }
    const session = await runtime.createSession(
      {
        harness: instance.harness,
        title,
        harness_slot: instance.slot,
        harness_profile: instance.profile,
        model: spec.model ?? null,
        effort: spec.effort ?? instance.defaults.effort,
        permission_mode: spec.permission_mode ?? instance.defaults.permission_preset,
        workspace_path: spec.workspace_path ?? null,
      },
      { ...origin, allowNotConfigured: true },
    );
    instances.bindSession(session.id, instance.id);
    return { session: runtime.getSession(session.id), instanceId: instance.id };
  }
  if (spec.harness_id === undefined || spec.harness_id === "") {
    throw new HttpError(
      ERROR_CODES.VALIDATION_INVALID_REQUEST,
      loc("没选执行器：给 instance_id 或 harness_id", "No executor chosen: give instance_id or harness_id"),
      loc("NexusCore 不会替你猜一家，更不会退回 mock", "NexusCore won't guess an executor for you, and it won't fall back to mock"),
    );
  }
  const session = await runtime.createSession(
    {
      harness: spec.harness_id,
      title,
      ...(spec.model !== undefined ? { model: spec.model } : {}),
      ...(spec.effort !== undefined ? { effort: spec.effort } : {}),
      ...(spec.permission_mode !== undefined ? { permission_mode: spec.permission_mode } : {}),
      workspace_path: spec.workspace_path ?? null,
    },
    origin,
  );
  return { session, instanceId: null };
}

/** 轮询一轮到终态并收集 assistant 文本（intake/盲审共用；执行器有自己的那份）。 */
export async function awaitTurnText(
  runtime: SessionRuntime,
  store: { getTurn(id: string): { status: string; error_json: string | null; usage_json: string | null } | undefined },
  sessionId: string,
  turnId: string,
  timeoutMs = 600_000,
): Promise<{ status: string; text: string; errorJson: string | null; usageJson: string | null }> {
  const deadline = Date.now() + timeoutMs;
  let turn = store.getTurn(turnId);
  while (turn !== undefined && turn.status === "running") {
    if (Date.now() >= deadline) {
      try {
        await runtime.cancel(sessionId);
      } catch {
        // 轮次可能刚好结束；取消失败不掩盖超时。
      }
      return { status: "timeout", text: "", errorJson: null, usageJson: store.getTurn(turnId)?.usage_json ?? null };
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    turn = store.getTurn(turnId);
  }
  let text = "";
  let afterSeq = 0;
  for (let pageNo = 0; pageNo < 20; pageNo += 1) {
    const page = runtime.eventsPage(afterSeq, 1000, sessionId);
    for (const event of page.events) {
      afterSeq = Math.max(afterSeq, event.seq);
      if (event.type !== "item.text.delta" || event.turn_id !== turnId) continue;
      text += String(event.data["delta"] ?? "");
    }
    if (!page.has_more || page.events.length === 0) break;
  }
  return {
    status: turn?.status ?? "failed",
    text,
    errorJson: turn?.error_json ?? null,
    usageJson: turn?.usage_json ?? null,
  };
}
