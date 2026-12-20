import type { Team, TeamEvent, TeamMember, TeamTask } from "@nexuscore/contracts";

/**
 * 团队状态的纯函数归并层（M3）：不依赖 React / DOM / 网络，便于 Vitest（node 环境）直接测试。
 */

export interface TeamDetail {
  team: Team;
  members: TeamMember[];
  tasks: TeamTask[];
}

export const MAX_TEAM_EVENTS = 300;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const TEAM_EVENTS = new Set(["team.created", "team.updated", "team.paused", "team.resumed", "team.archived"]);
const MEMBER_EVENTS = new Set(["member.created", "member.updated", "member.status"]);
const TASK_EVENTS = new Set(["task.created", "task.updated", "task.status"]);

/** 按 id 替换或追加成员（不可变）。 */
export function upsertMember(members: readonly TeamMember[], member: TeamMember): TeamMember[] {
  const index = members.findIndex((item) => item.id === member.id);
  if (index < 0) return [...members, member];
  const next = members.slice();
  next[index] = member;
  return next;
}

/** 按 id 替换或追加任务（不可变）。 */
export function upsertTask(tasks: readonly TeamTask[], task: TeamTask): TeamTask[] {
  const index = tasks.findIndex((item) => item.id === task.id);
  if (index < 0) return [...tasks, task];
  const next = tasks.slice();
  next[index] = task;
  return next;
}

/**
 * 把一条 team.event 归并进当前团队详情（不可变更新）；
 * 不属于该团队或与详情无关的事件返回原引用（便于 React 记忆比较）。
 */
export function applyTeamEventToDetail(
  detail: TeamDetail | null,
  event: TeamEvent,
): TeamDetail | null {
  if (detail === null) return null;
  if (event.team_id !== detail.team.id) return detail;

  const data = event.data;

  if (TEAM_EVENTS.has(event.type)) {
    const team = data["team"];
    if (!isRecord(team) || team["id"] !== detail.team.id) return detail;
    return { team: team as unknown as Team, members: detail.members, tasks: detail.tasks };
  }

  if (MEMBER_EVENTS.has(event.type)) {
    const member = data["member"];
    if (!isRecord(member) || typeof member["id"] !== "string") return detail;
    return {
      team: detail.team,
      members: upsertMember(detail.members, member as unknown as TeamMember),
      tasks: detail.tasks,
    };
  }

  if (TASK_EVENTS.has(event.type)) {
    const task = data["task"];
    if (!isRecord(task) || typeof task["id"] !== "string") return detail;
    return {
      team: detail.team,
      members: detail.members,
      tasks: upsertTask(detail.tasks, task as unknown as TeamTask),
    };
  }

  // attempt.* / message.created / delivery.updated / mailbox.* / team.limit 等与详情无关
  return detail;
}

/** 追加事件：按 seq 去重、升序排序、保留最后 cap 条。 */
export function appendTeamEvent(
  events: readonly TeamEvent[],
  event: TeamEvent,
  cap: number = MAX_TEAM_EVENTS,
): TeamEvent[] {
  if (events.some((item) => item.seq === event.seq)) return events.slice();
  const next = [...events, event].sort((left, right) => left.seq - right.seq);
  if (cap <= 0) return [];
  if (next.length <= cap) return next;
  return next.slice(next.length - cap);
}

/** 事件分页响应（与 api.listTeamEvents 返回结构一致）。 */
export interface TeamEventPage {
  readonly events: TeamEvent[];
  readonly last_seq: number;
  readonly head_seq: number;
  readonly has_more: boolean;
}

/**
 * 合并两批事件：按 seq 去重（base 优先）、升序排序、保留最后 cap 条。
 * 回填（base）与请求期间到达的实时事件（extra）合并时，extra 中更大的 seq 不会被丢弃。
 */
export function mergeTeamEvents(
  base: readonly TeamEvent[],
  extra: readonly TeamEvent[],
  cap: number = MAX_TEAM_EVENTS,
): TeamEvent[] {
  const bySeq = new Map<number, TeamEvent>();
  for (const event of base) {
    if (!bySeq.has(event.seq)) bySeq.set(event.seq, event);
  }
  for (const event of extra) {
    if (!bySeq.has(event.seq)) bySeq.set(event.seq, event);
  }
  const next = [...bySeq.values()].sort((left, right) => left.seq - right.seq);
  if (cap <= 0) return [];
  if (next.length <= cap) return next;
  return next.slice(next.length - cap);
}

/**
 * 循环分页拉取事件：从 after 起逐页请求，直到 !has_more / 空页 / 无进展 / 达到 maxPages。
 * 返回去重升序的合并事件与已拉到的最大 seq（可作为下一次增量拉取的 after）。
 */
export async function fetchAllTeamEvents(
  fetchPage: (after: number, limit: number) => Promise<TeamEventPage>,
  after: number = 0,
  pageSize: number = MAX_TEAM_EVENTS,
  maxPages: number = 100,
): Promise<{ events: TeamEvent[]; lastSeq: number; pages: number; truncated: boolean }> {
  const collected: TeamEvent[] = [];
  let cursor = after;
  let pages = 0;
  let truncated = false;
  while (pages < maxPages) {
    const page = await fetchPage(cursor, pageSize);
    pages += 1;
    const pageEvents = Array.isArray(page.events) ? page.events : [];
    for (const event of pageEvents) collected.push(event);
    if (pageEvents.length === 0) break;
    const tailSeq = pageEvents.reduce((max, event) => Math.max(max, event.seq), cursor);
    const next = Math.max(page.last_seq, tailSeq);
    if (next <= cursor) break; // 游标无进展，避免异常无限循环
    cursor = next;
    if (!page.has_more) break;
    if (pages >= maxPages) truncated = true;
  }
  const events = mergeTeamEvents(collected, [], Number.MAX_SAFE_INTEGER);
  const maxSeq = events.reduce((max, event) => Math.max(max, event.seq), cursor);
  return { events, lastSeq: Math.max(cursor, maxSeq), pages, truncated };
}

function statusRank(status: string): number {
  if (status === "active") return 0;
  if (status === "paused") return 1;
  return 2; // archived / completed
}

/**
 * 列表响应 + 请求期间到达的实时事件覆盖（按 id）：事件值优先，响应中未被覆盖的保持原值。
 * 合并结果按列表顺序排序（与 sortTeamsForList 一致）。
 */
export function mergeTeamList(list: readonly Team[], overrides: ReadonlyMap<string, Team>): Team[] {
  const next = list.slice();
  for (const team of overrides.values()) {
    const index = next.findIndex((item) => item.id === team.id);
    if (index < 0) next.push(team);
    else next[index] = team;
  }
  return sortTeamsForList(next);
}

/** 列表排序：active 在前，其次 paused，再 archived/completed；同组按 created_at 降序、id 降序。 */
export function sortTeamsForList(teams: readonly Team[]): Team[] {
  return teams.slice().sort((left, right) => {
    const rank = statusRank(left.status) - statusRank(right.status);
    if (rank !== 0) return rank;
    if (left.created_at !== right.created_at) return left.created_at < right.created_at ? 1 : -1;
    if (left.id !== right.id) return left.id < right.id ? 1 : -1;
    return 0;
  });
}
