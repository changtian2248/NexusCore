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
import { a5LogicText } from "./a5Logic.strings.js";
import { commonText } from "../../i18n/common.js";
import { lazy } from "../../i18n/locale.js";

export const PROTOCOL_LABELS: Record<string, string> = lazy(() => ({
  openai_compat: a5LogicText.openAICompatible,
  anthropic_compat: a5LogicText.anthropicCompatible,
  official_subscription: a5LogicText.officialSubscription,
  local: a5LogicText.localService,
}));

export const MODEL_SOURCE_LABELS: Record<ModelCatalogEntry["source"], string> = lazy(() => ({
  provider_models: a5LogicText.providerCatalog,
  official_api: a5LogicText.officialApi,
  bundled: a5LogicText.bundledList,
  user_entered: a5LogicText.handEnteredUnverified,
}));

export const APPLIES_LABELS: Record<string, string> = lazy(() => ({
  next_run: a5LogicText.appliesNextTurn,
  new_session: a5LogicText.appliesToNewSessions,
  restart: a5LogicText.needsARestart,
}));

/**
 * 原生权限档位的人话。统一预设的说明认服务端声明（permissionPresets），
 * 这里只管原生档：至少要说清
 * 「这个档位在这家实际意味着什么」，不许只摆一个英文名字让用户猜。
 * 没登记的档位原样显示并标未登记，不编解释。
 */
const PERMISSION_NOTES: Record<string, Record<string, string>> = lazy(() => {
  const notes: Record<string, Record<string, string>> = {
  "claude-code": {
    default: a5LogicText.theToolSOwnDefault,
    acceptEdits: a5LogicText.fileEditsAreAcceptedAutomatically,
    plan: a5LogicText.readOnlyPlanningNoFiles,
    dontAsk: a5LogicText.noPromptingAnythingOutsideThe,
    bypassPermissions: a5LogicText.fullAccessEveryPermissionCheck,
  },
  codex: {
    "read-only": a5LogicText.sandboxedReadOnly,
    "workspace-write": a5LogicText.canWriteTheWorkspaceThe,
    "danger-full-access": a5LogicText.noSandboxFullAccess,
  },
  dsh: {
    "read-only": a5LogicText.readOnlyPresetOnlyOn,
    "workspace-write": a5LogicText.writableInsideTheWorkspace,
    "danger-full-access": a5LogicText.fullAccess,
  },
  mcode: {
    smart: a5LogicText.itsOwnJudgmentInHeadless,
    full: a5LogicText.fullAccess,
    off: a5LogicText.permissionSystemOff,
  },
  antigravity: {
    "accept-edits": a5LogicText.acceptEditsAutomatically,
    plan: a5LogicText.readOnlyPlanning,
    auto: a5LogicText.theToolDecides,
  },
  };
  // cc-haha 和 claude-code 同一套原生档。别名得在 lazy 里头做：
  // 活代理没有 set 陷阱，在外头赋值会被空壳目标吞掉。
  notes["cc-haha"] = notes["claude-code"]!;
  return notes;
});

export function permissionNote(harness: string, mode: string): string {
  if (!Object.hasOwn(PERMISSION_NOTES, harness)) return a5LogicText.thisModeSRealSemantics;
  const table = PERMISSION_NOTES[harness];
  if (!table || !Object.hasOwn(table, mode)) return a5LogicText.thisModeSRealSemantics;
  return table[mode] ?? a5LogicText.thisModeSRealSemantics;
}

export function isDangerousPermission(mode: string | null): boolean {
  return mode === "bypassPermissions" || mode === "danger-full-access" || mode === "full" || mode === "off";
}

export function formatTokens(value: number | null): string {
  if (value === null) return a5LogicText.unknown;
  if (value >= 1000) return `${Math.round(value / 1000)}k`;
  return String(value);
}

export function modelEntryLabel(entry: ModelCatalogEntry): string {
  const parts = [MODEL_SOURCE_LABELS[entry.source]];
  if (entry.context_tokens !== null) parts.push(a5LogicText.context(formatTokens(entry.context_tokens)));
  if (entry.max_output_tokens !== null) parts.push(a5LogicText.output(formatTokens(entry.max_output_tokens)));
  if (entry.multimodal === true) parts.push(a5LogicText.multimodal);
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
  if (authType === "none") return a5LogicText.noKeyNeeded;
  if (credential?.set === true) return a5LogicText.set(credential.last4 ?? "");
  return a5LogicText.notSet;
}

export function instanceSubtitle(
  instance: ExecutorInstanceView,
  provider: ProviderView | undefined,
  descriptor: HarnessDescriptor | undefined,
): string {
  const parts = [
    descriptor?.name ?? instance.harness,
    instance.slot === null ? null : a5LogicText.slot(instance.slot),
    descriptor?.version ?? null,
    provider === undefined ? a5LogicText.providerIsGone : provider.official ? a5LogicText.officialSubscription : provider.name,
  ].filter((part): part is string => part !== null && part !== "");
  return parts.join(" · ");
}

/** 保存前的影响一句话。数字来自服务端，界面不自己数。 */
export function impactSummary(impact: ChangeImpact | null): string | null {
  if (impact === null) return null;
  const parts: string[] = [];
  if (impact.instances.length > 0) parts.push(a5LogicText.instances(impact.instances.length));
  if (impact.sessions.length > 0) parts.push(a5LogicText.sessions(impact.sessions.length));
  if (impact.teams.length > 0) parts.push(a5LogicText.teams(impact.teams.map((t) => t.name).join(commonText.listSep)));
  if (impact.missions.length > 0) parts.push(a5LogicText.missions(impact.missions.length));
  if (impact.queued_tasks.length > 0) parts.push(a5LogicText.queuedTasks(impact.queued_tasks.length));
  if (impact.running_turns > 0) parts.push(a5LogicText.turnsRunningNowOnThe(impact.running_turns));
  return parts.length === 0 ? a5LogicText.nothingReferencesItRightNow : a5LogicText.thisTouches(parts.join(commonText.semi));
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`).join(",")}}`;
}

export function dirtyFields<T extends Record<string, unknown>>(initial: T, current: T): string[] {
  const keys = new Set([...Object.keys(initial), ...Object.keys(current)]);
  return [...keys].filter((key) => canonicalJson(initial[key] ?? null) !== canonicalJson(current[key] ?? null));
}

/* ------------------------------------------------------------ 设置搜索 */

export interface SettingsSearchEntry {
  readonly tab: string;
  readonly title: string;
  readonly keywords: string;
  readonly anchor?: string;
}

// 标题跟界面语言走，keywords 故意不进字典：中英文词都留着，
// 这样英文界面搜「凭据」和中文界面搜 "vault" 都能中。翻译它反而把搜索弄窄了。
export const SETTINGS_SEARCH_INDEX: readonly SettingsSearchEntry[] = lazy(() => ([
  { tab: "instances", title: a5LogicText.executorInstances, keywords: "实例 claude codex dsh hermes mcode cc-haha antigravity 槽位 供应商 登录 默认模型 instance slot provider login default model" },
  { tab: "instances", title: a5LogicText.connectionTestsThreeTiers, keywords: "测试 连接 本地检查 认证 真实调用 花钱 额度 通不通 test connection local check auth real call cost quota" },
  { tab: "instances", title: a5LogicText.effectiveConfiguration, keywords: "有效值 来源 路径 受管 home 配置文件 重启 effective value source path managed config file restart" },
  { tab: "instances", title: a5LogicText.skillsMcpPluginsRules, keywords: "skills mcp 插件 规则 agents.md claude.md 导入 原生 积累 plugins rules import native accumulation" },
  { tab: "instances", title: a5LogicText.officialLogin, keywords: "登录 oauth chatgpt google 订阅 导入原生配置 设备码 login subscription device code import native" },
  { tab: "providers", title: a5LogicText.provider, keywords: "供应商 base url 中转 api openai anthropic 本地 代理 超时 重试 provider relay local proxy timeout retry" },
  { tab: "providers", title: a5LogicText.apiKeysTheCredentialVault, keywords: "key 密钥 凭据 口令 解锁 末四位 轮换 清除 导入 secret credential vault passphrase unlock rotate clear import" },
  { tab: "providers", title: a5LogicText.modelCatalog, keywords: "模型 目录 拉取 models 手填 上下文 多模态 minimax model catalog fetch hand-entered context multimodal" },
  { tab: "accounts", title: a5LogicText.subscriptionAccountsQuotaPools, keywords: "账号 订阅 额度池 窗口 五小时 重置 共享 account subscription quota pool window five hours reset shared" },
  { tab: "defaults", title: a5LogicText.globalDefaults, keywords: "默认实例 配置历史 保留 备份 default instance configuration history retention backup" },
  { tab: "executors", title: a5LogicText.installCenter, keywords: "安装 下载 版本 扫描 探测 install download version scan probe" },
  { tab: "slots", title: a5LogicText.slot2, keywords: "槽位 版本 dsh 删除 slot version delete" },
  { tab: "profiles", title: a5LogicText.modelProfiles, keywords: "画像 能力 评分 profile capability rating" },
  { tab: "budget", title: a5LogicText.quotaBudget, keywords: "预算 账本 消耗 token 上限 预留 budget ledger usage cap reservation" },
  { tab: "backup", title: a5LogicText.backupRestore, keywords: "备份 恢复 导出 导入 密码 backup restore export import password" },
  { tab: "ui-pack", title: a5LogicText.appearanceUiPacks, keywords: "主题 外观 颜色 密度 ui 包 theme appearance color density pack language 语言" },
  { tab: "about", title: a5LogicText.aboutHelp, keywords: "关于 帮助 快捷键 版本 about help shortcuts version" },
]));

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
      title: a5LogicText.instance(instance.name),
      keywords: `${instance.harness} ${instance.slot ?? ""} ${instance.defaults.model ?? ""}`,
      anchor: instance.id,
    })),
    ...providers.filter((p) => !p.official).map((provider) => ({
      tab: "providers",
      title: a5LogicText.provider2(provider.name),
      keywords: `${provider.protocol} ${provider.base_url ?? ""} ${provider.default_model ?? ""}`,
      anchor: provider.id,
    })),
  ];
}

export function timeAgo(iso: string | null, now = Date.now()): string | null {
  if (iso === null) return null;
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return iso;
  const seconds = Math.max(0, Math.floor((now - at) / 1000));
  if (seconds < 60) return a5LogicText.justNow;
  if (seconds < 3600) return a5LogicText.minutesAgo(Math.floor(seconds / 60));
  if (seconds < 86400) return a5LogicText.hoursAgo(Math.floor(seconds / 3600));
  return a5LogicText.daysAgo(Math.floor(seconds / 86400));
}
