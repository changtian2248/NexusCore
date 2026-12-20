// 团队任务板纯域逻辑（不碰 DB / HTTP / 文件系统 / 进程；时间与 id 由调用方传入）。
// 规格：docs/TEAM_RUNTIME_SPEC.md §3.1（任务状态）、§3.3（执行尝试与重试）。
import { type LocalizedText, loc, ERROR_CODES, type TeamArtifact, type TeamTask, type TeamTaskStatus } from "@nexuscore/contracts";
import { HttpError } from "../errors.js";

function invalidTask(message: string | LocalizedText, hint?: string | LocalizedText): HttpError {
  return new HttpError(ERROR_CODES.TEAM_INVALID_TASK, message, hint);
}

function invalidState(message: string | LocalizedText, hint?: string | LocalizedText): HttpError {
  return new HttpError(ERROR_CODES.TEAM_INVALID_STATE, message, hint);
}

/** 1. 依赖规整与校验：去重保序、禁止自依赖、禁止引用不存在的任务。 */
export function normalizeDependsOn(
  input: readonly string[] | undefined,
  selfId: string | null,
  existingTaskIds: readonly string[],
): string[] {
  if (input === undefined || input.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of input) {
    if (seen.has(raw)) {
      continue;
    }
    seen.add(raw);
    out.push(raw);
  }
  if (selfId !== null && seen.has(selfId)) {
    throw invalidTask(loc("任务不能依赖自己", "A task can't depend on itself"), loc("请去掉对自身的依赖", "Remove the dependency on itself"));
  }
  const known = new Set(existingTaskIds);
  const unknown = out.filter((id) => !known.has(id));
  if (unknown.length > 0) {
    throw invalidTask(loc(`依赖的任务不存在：${unknown.join("、")}`, `Dependencies that don't exist: ${unknown.join("、")}`), loc("只能依赖同团队已有任务", "Tasks can only depend on existing tasks in the same team"));
  }
  return out;
}

/**
 * 2. 环检测。edges 语义固定为「任务 id → 它依赖的任务 id 列表」。
 * 有环时返回环上节点按依赖方向排列、首尾相接的数组（如 a→[b]、b→[a] 返回 ["a","b","a"]；
 * 自依赖 a→[a] 返回 ["a","a"]）；无环返回 null。引用不存在的目标节点直接忽略。
 */
export function findDependencyCycle(edges: Readonly<Record<string, readonly string[]>>): string[] | null {
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map<string, number>();
  const stack: string[] = [];

  const visit = (node: string): string[] | null => {
    color.set(node, GRAY);
    stack.push(node);
    const nexts = edges[node];
    if (nexts !== undefined) {
      for (const next of nexts) {
        if (edges[next] === undefined) {
          // 目标节点不在图里：忽略，不因此崩溃。
          continue;
        }
        const c = color.get(next) ?? WHITE;
        if (c === GRAY) {
          const start = stack.indexOf(next);
          return [...stack.slice(start), next];
        }
        if (c === WHITE) {
          const found = visit(next);
          if (found !== null) {
            return found;
          }
        }
      }
    }
    stack.pop();
    color.set(node, BLACK);
    return null;
  };

  for (const node of Object.keys(edges)) {
    if ((color.get(node) ?? WHITE) === WHITE) {
      const found = visit(node);
      if (found !== null) {
        return found;
      }
    }
  }
  return null;
}

/** 断言依赖图无环；有环抛 TEAM_INVALID_TASK。 */
export function assertAcyclic(edges: Readonly<Record<string, readonly string[]>>): void {
  const cycle = findDependencyCycle(edges);
  if (cycle !== null) {
    throw invalidTask(loc(`任务依赖成环：${cycle.join(" → ")}`, `Task dependencies form a cycle: ${cycle.join(" → ")}`), loc("任务依赖必须构成有向无环图", "Task dependencies must form a directed acyclic graph"));
  }
}

/** 3. 初始状态：依赖为空或全部 succeeded → ready；否则 blocked（缺失依赖按未满足处理）。 */
export function deriveInitialStatus(
  dependsOn: readonly string[],
  statusById: Readonly<Record<string, TeamTaskStatus>>,
): TeamTaskStatus {
  if (dependsOn.length === 0) {
    return "ready";
  }
  for (const id of dependsOn) {
    if (statusById[id] !== "succeeded") {
      return "blocked";
    }
  }
  return "ready";
}

/** 4. 解锁：返回全部依赖均已 succeeded 的 blocked 任务 id（按输入顺序）。 */
export function computeUnblocked(
  tasks: readonly Pick<TeamTask, "id" | "status" | "depends_on">[],
): string[] {
  const statusById = new Map<string, TeamTaskStatus>();
  for (const t of tasks) {
    statusById.set(t.id, t.status);
  }
  const out: string[] = [];
  for (const t of tasks) {
    if (t.status !== "blocked") {
      continue;
    }
    if (t.depends_on.every((id) => statusById.get(id) === "succeeded")) {
      out.push(t.id);
    }
  }
  return out;
}

/**
 * 5. 状态迁移表。B4 起所有写路径都过它（条件 UPDATE 的前置状态就是从
 * 这里来的），它不再是摆设。
 *
 * - waiting：成员把问题发出去、等别人回。任务没完成，也没失败；收到
 *   回复的消息轮次里成员可以 submit，也可以被 lead 重新排回 ready。
 * - failed/review 不是死胡同：人工裁决能把它们送回 ready/blocked，
 *   或者放弃（cancelled）、接受（review → succeeded）。谁有权裁决在
 *   service 层判，表只说形状上合不合法。
 * - succeeded/cancelled 才是终态。
 */
export const TASK_TRANSITIONS: Readonly<Record<TeamTaskStatus, readonly TeamTaskStatus[]>> = {
  pending: ["blocked", "ready", "cancelled"],
  blocked: ["ready", "cancelled"],
  ready: ["running", "blocked", "waiting", "cancelled", "succeeded"],
  running: ["succeeded", "failed", "review", "ready", "waiting", "cancelled"],
  waiting: ["ready", "running", "succeeded", "review", "failed", "cancelled"],
  paused: ["running", "ready", "cancelled"],
  review: ["succeeded", "failed", "ready", "blocked", "cancelled"],
  succeeded: [],
  failed: ["ready", "blocked", "cancelled"],
  cancelled: [],
};

/** 哪些状态能合法迁到 to（条件 UPDATE 的前置集合）。 */
export function sourcesFor(to: TeamTaskStatus): TeamTaskStatus[] {
  return (Object.keys(TASK_TRANSITIONS) as TeamTaskStatus[]).filter((from) =>
    TASK_TRANSITIONS[from].includes(to),
  );
}

/**
 * 前置失败传播：依赖里有 failed/cancelled 的 blocked/ready 任务，
 * 原因写清是哪个前置出的事。返回 taskId → 原因。
 */
export function computeFailureBlocked(
  tasks: readonly Pick<TeamTask, "id" | "title" | "status" | "depends_on">[],
): Map<string, string> {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const out = new Map<string, string>();
  for (const t of tasks) {
    if (t.status !== "blocked" && t.status !== "ready" && t.status !== "pending") continue;
    for (const depId of t.depends_on) {
      const dep = byId.get(depId);
      if (dep !== undefined && (dep.status === "failed" || dep.status === "cancelled")) {
        out.set(t.id, `阻塞：前置任务「${dep.title}」已${dep.status === "failed" ? "失败" : "取消"}`);
        break;
      }
    }
  }
  return out;
}

/** 真正吃掉 attempt 的尝试数：用户暂停/取消的中断不算成员的失败。 */
export function consumedAttempts(attempts: readonly { status: string }[]): number {
  return attempts.filter((a) => a.status !== "interrupted" && a.status !== "cancelled").length;
}

export function canTransition(from: TeamTaskStatus, to: TeamTaskStatus): boolean {
  const allowed = TASK_TRANSITIONS[from];
  return allowed !== undefined && allowed.includes(to);
}

export function assertTransition(from: TeamTaskStatus, to: TeamTaskStatus): void {
  if (!canTransition(from, to)) {
    throw invalidState(
      loc(`任务状态不允许从 ${from} 迁移到 ${to}`, `A task can't move from ${from} to ${to}`),
      loc("终态任务不可再迁移；请检查当前状态与目标状态", "Tasks in a final state can't move again; check the current and target states"),
    );
  }
}

/** 6. 为成员挑选下一个可执行任务：priority 降序、created_at 升序、id 升序。 */
export function pickNextReadyTask<
  T extends Pick<TeamTask, "id" | "status" | "assignee_member_id" | "priority" | "created_at">,
>(tasks: readonly T[], memberId: string): T | null {
  let best: T | null = null;
  for (const t of tasks) {
    if (t.status !== "ready" || t.assignee_member_id !== memberId) {
      continue;
    }
    if (best === null) {
      best = t;
      continue;
    }
    if (t.priority !== best.priority) {
      if (t.priority > best.priority) {
        best = t;
      }
      continue;
    }
    if (t.created_at !== best.created_at) {
      if (t.created_at < best.created_at) {
        best = t;
      }
      continue;
    }
    if (t.id < best.id) {
      best = t;
    }
  }
  return best;
}

/** 7. 重试辅助。 */
export function nextAttemptNo(task: Pick<TeamTask, "attempt_count">): number {
  return task.attempt_count + 1;
}

export function canRetry(task: Pick<TeamTask, "attempt_count" | "max_attempts">): boolean {
  return task.attempt_count < task.max_attempts;
}

/** 8. 规整：可写范围与产物。 */
export function normalizeScope(input: readonly string[] | null | undefined): string[] | null {
  if (input === null || input === undefined) {
    return null;
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of input) {
    const v = raw.trim();
    if (v === "" || seen.has(v)) {
      continue;
    }
    seen.add(v);
    out.push(v);
  }
  return out;
}

export function normalizeArtifacts(input: readonly TeamArtifact[] | undefined): TeamArtifact[] {
  if (input === undefined) {
    return [];
  }
  return input.map((a) => {
    const kind = a.kind.trim();
    const ref = a.ref.trim();
    if (kind === "" || ref === "") {
      throw invalidTask(loc("产物的 kind 与 ref 不能为空", "An artifact's kind and ref can't be empty"), loc("请补全产物引用的类型与路径", "Fill in the artifact reference's type and path"));
    }
    const out: TeamArtifact = { kind, ref };
    if (a.label !== undefined) {
      const label = a.label.trim();
      if (label !== "") {
        out.label = label;
      }
    }
    return out;
  });
}
