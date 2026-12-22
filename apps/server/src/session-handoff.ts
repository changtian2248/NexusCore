/**
 * B4：原生续接失败后的结构化交接。
 *
 * 执行器悄悄开了新原生会话时，模型其实什么都不记得了。以前只发一条
 * 警告事件，下一轮它还是蒙的。这里从数据库的事实（会话、团队、任务、
 * 最近消息和轮次）拼一份交接，下一轮投一次，并明说「这不是完整恢复
 * 原生上下文」——交接就是交接，不伪造续接。
 */
import type { Store } from "./db.js";
import { latestHandoff, renderHandoff } from "./teams/handoff.js";

export function buildNativeReplacementHandoff(
  store: Store,
  sessionId: string,
  previousNativeId: string | null,
  newNativeId: string | null,
): string {
  const session = store.getSession(sessionId);
  const lines: string[] = [
    "# NexusCore 交接：原生续接失败了",
    "",
    newNativeId === null
      ? `执行器连续几次都续不上之前的原生会话（旧 ${previousNativeId ?? "未知"}，它报这个会话不存在），NexusCore 已经放手那个 ID，这一轮是全新的原生会话。所以你现在没有之前的原生上下文。下面是 NexusCore 从自己的记录里拼的工作状态，它不是完整对话回放，细节拿不准就问用户或团队成员，别装记得。`
      : `执行器没能续上之前的原生会话（旧 ${previousNativeId ?? "未知"} → 新 ${newNativeId}），所以你现在这个会话里没有之前的原生上下文。下面是 NexusCore 从自己的记录里拼的工作状态，它不是完整对话回放，细节拿不准就问用户或团队成员，别装记得。`,
    "",
    `会话：「${session?.title ?? sessionId}」${session?.workspace_path ? `，工作区 ${session.workspace_path}` : ""}`,
  ];
  const member = store.currentTeamMemberForSession(sessionId);
  if (member !== undefined) {
    lines.push(
      "",
      `你在团队「${member.team_name}」里是 ${member.name}（${member.role}，member_id=${member.id}）。`,
      "团队任务现状：",
    );
    for (const task of store.listTeamTasks(member.team_id)) {
      const who = task.assignee_member_id
        ? (store.getTeamMember(task.assignee_member_id)?.name ?? task.assignee_member_id)
        : "未指派";
      lines.push(
        `- 「${task.title}」${task.status}，负责 ${who}，task_id=${task.id}` +
          (task.result_summary ? `，结果：${task.result_summary.slice(0, 400)}` : "") +
          (task.status_reason ? `，${task.status_reason}` : ""),
      );
    }
    // 只带它本来就该看见的：广播、它发的、发给它的。别人之间的私信
    // 进交接，等于续接一失败私信就串了——暗号剧本里那正是要防的事。
    // B6：自己的任务带标准交接信封，续不上也不用从摘要猜进度。
    for (const task of store.listTeamTasks(member.team_id)) {
      if (task.assignee_member_id !== member.id) continue;
      const envelope = latestHandoff(store, task.id);
      if (envelope !== null) lines.push("", ...renderHandoff(envelope));
    }
    const recent = store
      .listTeamMessages(member.team_id)
      .filter(
        (m) => m.kind === "broadcast" || m.from_member_id === member.id || m.to_member_id === member.id,
      )
      .slice(-8);
    if (recent.length > 0) {
      lines.push("", "最近和你有关的团队消息（广播、你发的、发给你的）：");
      for (const m of recent) {
        const who =
          (m.sender_kind ?? "member") === "system"
            ? "系统"
            : (store.getTeamMember(m.from_member_id)?.name ?? m.from_member_id);
        lines.push(`- ${who}：${m.body.slice(0, 400)}`);
      }
    }
  }
  const turns = store.db
    .prepare(
      "SELECT ordinal, user_text, status FROM turns WHERE session_id = ? ORDER BY ordinal DESC LIMIT 5",
    )
    .all(sessionId) as unknown as Array<{ ordinal: number; user_text: string; status: string }>;
  if (turns.length > 0) {
    lines.push("", "这个会话最近收到的输入（新到旧）：");
    for (const t of turns) {
      lines.push(`- 第 ${t.ordinal} 轮（${t.status}）：${t.user_text.slice(0, 400)}`);
    }
  }
  lines.push("", "带着这些继续。需要长期知识就用记忆工具查，别凭印象编。");
  return lines.join("\n");
}
