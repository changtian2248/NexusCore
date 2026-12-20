import { sessionCopy } from "../sessionCopy.js";

export const teamCopy = {
  overview: "团队概览",
  members: "成员与执行器",
  tasks: "任务队列",
  messages: "团队消息",
  events: "事件记录",
  dispatch: "派单策略",
  profiles: "能力画像",
  budget: "预算与用量",
  loading: "正在读取工作空间…",
  noMembers: "还没有团队成员。",
  noTasks: "暂无任务，创建任务后可在这里跟踪状态。",
  noMessages: "暂无团队消息。",
  noEvents: "暂无事件记录。",
  retry: "重新加载",
  archive: "归档团队",
  active: "运行中",
  paused: "已暂停",
  archived: "已归档",
  empty: "暂无数据",
  keyboard: `工作空间标签：${sessionCopy.enter} 选择，方向键切换`,
} as const;
