/**
 * A5 设置界面的纯逻辑：标签、权限人话、模型选择、设置搜索、脏检查。
 * 不依赖 React，方便单测——界面上说的话对不对，不该只靠眼睛看截图。
 */
import type {
  ChangeImpact,
  ExecutorInstanceView,
  HarnessDescriptor,
  ModelCatalogEntry,
  ProviderView,
} from "@nexuscore/contracts";

export const PROTOCOL_LABELS: Record<string, string> = {
  openai_compat: "OpenAI 兼容",
  anthropic_compat: "Anthropic 兼容",
  official_subscription: "官方订阅",
  local: "本地服务",
};

export const MODEL_SOURCE_LABELS: Record<ModelCatalogEntry["source"], string> = {
  provider_models: "供应商目录",
  official_api: "官方接口",
  bundled: "包内清单",
  user_entered: "手填 · 未验证",
};

export const APPLIES_LABELS: Record<string, string> = {
  next_run: "下一轮生效",
  new_session: "新会话生效",
  restart: "要重启",
};

/**
 * 原生权限档位的人话。统一预设的说明认服务端声明（permissionPresets），
 * 这里只管原生档：至少要说清
 * 「这个档位在这家实际意味着什么」，不许只摆一个英文名字让用户猜。
 * 没登记的档位原样显示并标未登记，不编解释。
 */
const PERMISSION_NOTES: Record<string, Record<string, string>> = {
  "claude-code": {
    default: "工具自己的默认询问策略；无头运行时没人能回答询问，可能直接拒掉动作",
    acceptEdits: "自动接受文件编辑，命令类动作仍按工具策略",
    plan: "只读规划，不改文件",
    dontAsk: "不询问：允许清单外的动作直接拒",
    bypassPermissions: "完全放行，所有权限检查都跳过——只在你信任这个工作区时用",
  },
  codex: {
    "read-only": "沙箱只读",
    "workspace-write": "能写工作区；审批通道照接（on-request），工作区外动作会进 NexusCore 收件箱问你",
    "danger-full-access": "无沙箱、全放行",
  },
  dsh: {
    "read-only": "只读预设（0.2.2 以上的槽位才有）",
    "workspace-write": "工作区内可写",
    "danger-full-access": "全放行",
  },
  mcode: {
    smart: "智能判断；exec 无头模式里 ask 会直接抛错，审批对这家大概率不支持",
    full: "全放行",
    off: "关闭权限系统",
  },
  antigravity: {
    "accept-edits": "自动接受编辑",
    plan: "只读规划",
    auto: "工具自己决定",
  },
};
PERMISSION_NOTES["cc-haha"] = PERMISSION_NOTES["claude-code"]!;

export function permissionNote(harness: string, mode: string): string {
  return PERMISSION_NOTES[harness]?.[mode] ?? "这个档位的真实语义还没登记，先按工具自己的文档理解；统一预设的语义是登记过的，拿不准就选预设";
}

export function isDangerousPermission(mode: string | null): boolean {
  return mode === "bypassPermissions" || mode === "danger-full-access" || mode === "full" || mode === "off";
}

export function formatTokens(value: number | null): string {
  if (value === null) return "未知";
  if (value >= 1000) return `${Math.round(value / 1000)}k`;
  return String(value);
}

export function modelEntryLabel(entry: ModelCatalogEntry): string {
  const parts = [MODEL_SOURCE_LABELS[entry.source]];
  if (entry.context_tokens !== null) parts.push(`上下文 ${formatTokens(entry.context_tokens)}`);
  if (entry.max_output_tokens !== null) parts.push(`输出 ${formatTokens(entry.max_output_tokens)}`);
  if (entry.multimodal === true) parts.push("多模态");
  return parts.join(" · ");
}

/** 模型在不在目录里。不在 = 手填口径，界面要持续标未验证。 */
export function modelVerification(model: string | null, entries: readonly ModelCatalogEntry[]): "none" | "catalog" | "handfilled" {
  if (model === null || model === "") return "none";
  const entry = entries.find((item) => item.id === model);
  if (entry === undefined) return "handfilled";
  return entry.source === "user_entered" ? "handfilled" : "catalog";
}

export function credentialLabel(credential: { set: boolean; last4: string | null } | null, authType?: string): string {
  if (authType === "none") return "不需要 Key";
  if (credential?.set === true) return `已设置 ····${credential.last4 ?? ""}`;
  return "未设置";
}

export function instanceSubtitle(
  instance: ExecutorInstanceView,
  provider: ProviderView | undefined,
  descriptor: HarnessDescriptor | undefined,
): string {
  const parts = [
    descriptor?.name ?? instance.harness,
    instance.slot === null ? null : `槽位 ${instance.slot}`,
    descriptor?.version ?? null,
    provider === undefined ? "供应商不见了" : provider.official ? "官方订阅" : provider.name,
  ].filter((part): part is string => part !== null && part !== "");
  return parts.join(" · ");
}

/** 保存前的影响一句话。数字来自服务端，界面不自己数。 */
export function impactSummary(impact: ChangeImpact | null): string | null {
  if (impact === null) return null;
  const parts: string[] = [];
  if (impact.instances.length > 0) parts.push(`${impact.instances.length} 个实例`);
  if (impact.sessions.length > 0) parts.push(`${impact.sessions.length} 个会话`);
  if (impact.teams.length > 0) parts.push(`团队 ${impact.teams.map((t) => t.name).join("、")}`);
  if (impact.missions.length > 0) parts.push(`${impact.missions.length} 个使命`);
  if (impact.queued_tasks.length > 0) parts.push(`${impact.queued_tasks.length} 个排队任务`);
  if (impact.running_turns > 0) parts.push(`${impact.running_turns} 轮正在跑（用开始时锁定的配置）`);
  return parts.length === 0 ? "现在没有东西引用它，改了只影响以后新建的。" : `会碰到：${parts.join("；")}。`;
}

export function dirtyFields<T extends Record<string, unknown>>(initial: T, current: T): string[] {
  return Object.keys(current).filter((key) => JSON.stringify(initial[key] ?? null) !== JSON.stringify(current[key] ?? null));
}

/* ------------------------------------------------------------ 设置搜索 */

export interface SettingsSearchEntry {
  readonly tab: string;
  readonly title: string;
  readonly keywords: string;
  readonly anchor?: string;
}

export const SETTINGS_SEARCH_INDEX: readonly SettingsSearchEntry[] = [
  { tab: "instances", title: "执行器实例", keywords: "实例 claude codex dsh hermes mcode cc-haha antigravity 槽位 供应商 登录 默认模型" },
  { tab: "instances", title: "连接测试三档", keywords: "测试 连接 本地检查 认证 真实调用 花钱 额度 通不通" },
  { tab: "instances", title: "有效配置", keywords: "有效值 来源 路径 受管 home 配置文件 重启" },
  { tab: "instances", title: "Skills / MCP / 插件 / 规则", keywords: "skills mcp 插件 规则 agents.md claude.md 导入 原生 积累" },
  { tab: "instances", title: "官方登录", keywords: "登录 oauth chatgpt google 订阅 导入原生配置 设备码" },
  { tab: "providers", title: "供应商", keywords: "供应商 base url 中转 api openai anthropic 本地 代理 超时 重试" },
  { tab: "providers", title: "API Key 与凭据库", keywords: "key 密钥 凭据 口令 解锁 末四位 轮换 清除 导入" },
  { tab: "providers", title: "模型目录", keywords: "模型 目录 拉取 models 手填 上下文 多模态 minimax" },
  { tab: "accounts", title: "订阅账号与额度池", keywords: "账号 订阅 额度池 窗口 五小时 重置 共享" },
  { tab: "defaults", title: "全局默认", keywords: "默认实例 配置历史 保留 备份" },
  { tab: "executors", title: "安装中心", keywords: "安装 下载 版本 扫描 探测" },
  { tab: "slots", title: "槽位", keywords: "槽位 版本 dsh 删除" },
  { tab: "profiles", title: "模型画像", keywords: "画像 能力 评分" },
  { tab: "budget", title: "额度与预算", keywords: "预算 账本 消耗 token 上限 预留" },
  { tab: "backup", title: "备份与恢复", keywords: "备份 恢复 导出 导入 密码" },
  { tab: "ui-pack", title: "界面与 UI 包", keywords: "主题 外观 颜色 密度 ui 包" },
  { tab: "about", title: "关于与帮助", keywords: "关于 帮助 快捷键 版本" },
];

export function searchSettings(query: string, dynamic: readonly SettingsSearchEntry[] = []): SettingsSearchEntry[] {
  const needle = query.trim().toLowerCase();
  if (needle === "") return [];
  const terms = needle.split(/\s+/);
  return [...SETTINGS_SEARCH_INDEX, ...dynamic].filter((entry) => {
    const haystack = `${entry.title} ${entry.keywords}`.toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}

/** 实例/供应商名字也进搜索，搜「MiniMax」能直接跳过去。 */
export function dynamicSearchEntries(
  instances: readonly ExecutorInstanceView[],
  providers: readonly ProviderView[],
): SettingsSearchEntry[] {
  return [
    ...instances.map((instance) => ({
      tab: "instances",
      title: `实例：${instance.name}`,
      keywords: `${instance.harness} ${instance.slot ?? ""} ${instance.defaults.model ?? ""}`,
      anchor: instance.id,
    })),
    ...providers.filter((p) => !p.official).map((provider) => ({
      tab: "providers",
      title: `供应商：${provider.name}`,
      keywords: `${provider.protocol} ${provider.base_url ?? ""} ${provider.default_model ?? ""}`,
      anchor: provider.id,
    })),
  ];
}

export function timeAgo(iso: string | null, now = Date.now()): string | null {
  if (iso === null) return null;
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return iso;
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 60) return "刚刚";
  if (seconds < 3600) return `${Math.round(seconds / 60)} 分钟前`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)} 小时前`;
  return `${Math.round(seconds / 86400)} 天前`;
}
