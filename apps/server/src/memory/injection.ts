/**
 * CT3 NexusMemory 会话注入清单（CT3_SPEC §7）。
 *
 * `buildInjection` 只产出**注入清单**（模板 + 索引文本），不写任何记忆；
 * 审查员（reviewer）与关闭记忆（memoryEnabled=false）路径**绝不包含任何 scope / 索引 / 条目文本**。
 */
import {
  memoryInjectionSchema,
  memoryToolsForAccess,
  sessionMemoryAccess,
  type MemoryInjection,
  type MemoryScope,
  type NexusMemoryTool,
  type SessionMemoryMode,
} from "@nexuscore/contracts";
import {
  NEXUS_MEMORY_INSTRUCTION_TEMPLATE,
  NEXUS_MEMORY_NO_READ_TEMPLATE,
  NEXUS_MEMORY_REVIEWER_TEMPLATE,
} from "./template.js";
import type { MemoryActor, MemoryService } from "./service.js";
import { estimateTokens } from "./content.js";

/** 注入选项。 */
export interface InjectionOptions {
  maxTokens?: number;
  /** C9 首选口径：直接给会话模式，读写许可从 sessionMemoryAccess 取。 */
  mode?: SessionMemoryMode;
  /** 旧调用方（审查/内部会话/测试）仍可用；mode 给了就以 mode 为准。 */
  readOnly?: boolean;
  memoryEnabled?: boolean;
  sessionId?: string | null;
  /**
   * C8：本轮通道里真注册了的工具（A8 工具桥传）。给了就和隐私模式取交集，
   * 模板只列真能调的；传 null/空数组表示这家还没接通，模板会明说记忆
   * 工具暂不可用。不传 = 调用方还不知道通道情况，按模式列全，但模板里
   * 有一句兜底：工具列表里没有就如实说暂不可用，不许口头答应。
   */
  channelTools?: readonly string[] | null;
  /** A8：工具怎么调的一句话（MCP 前缀/受控 CLI 命令），桥那边拼。 */
  toolChannelNote?: string;
  /** 可注入的固定时钟（测试用）；默认当前时间。 */
  now?: () => string;
}

/** 默认预算与夹取区间（token 粗估）。 */
const DEFAULT_MAX_TOKENS = 1500;
const MIN_MAX_TOKENS = 100;
const MAX_MAX_TOKENS = 8000;

/** scope 排序：user 优先，其次 project / team / mission / agent，同 kind 按 id。 */
const SCOPE_ORDER: Record<string, number> = {
  user: 0,
  project: 1,
  team: 2,
  mission: 3,
  agent: 4,
};

/**
 * C8：工具清单从契约的单一事实源推出来（隐私模式 ∩ 通道真注册的工具），
 * 模板不再手写工具名。返回空数组 = 本轮没有任何记忆工具。
 */
export function injectionTools(
  access: { read: boolean; write: boolean; forget: boolean },
  channelTools?: readonly string[] | null,
): NexusMemoryTool[] {
  const byMode = memoryToolsForAccess(access);
  if (channelTools === undefined) return byMode;
  const registered = new Set(channelTools ?? []);
  return byMode.filter((tool) => registered.has(tool));
}

const NO_CHANNEL_NOTE =
  "（本执行器这一轮没有接入记忆工具，还没有接通 NexusCore 工具桥：你读不到索引之外的条目，也写不进长期记忆。用户让你记住或忘记时，如实说记忆工具暂不可用、这次没写成，不要口头答应，也不要存到 Harness 自己的记忆文件里。）";

/**
 * 工具清单文案（C8 清单 + A8 渲染）。MCP 里注册的是下划线名
 * （Anthropic 工具名不许有点），两个名字都写，模型才对得上号。
 * 清单为空有两种来历：通道没接通（channelTools null/空）或模式把
 * 工具全裁了——对模型是同一句话：这一轮调不了，别口头答应。
 * channelTools 没传（旧调用方/单测）时按模式列，模板正文里那句
 * 「工具列表里没有就如实说」是兜底；真轮次由 runtime 传真清单。
 */
function toolsLabel(tools: NexusMemoryTool[], options: InjectionOptions | undefined): string {
  if (tools.length === 0) return NO_CHANNEL_NOTE;
  const names =
    options?.channelTools === undefined
      ? tools.join(" / ")
      : tools.map((name) => `\`${name.replaceAll(".", "_")}\`（${name}）`).join(" / ");
  return options?.toolChannelNote && options.channelTools !== undefined
    ? `${names}\n${options.toolChannelNote}`
    : names;
}

/**
 * B5：团队工具的日常路径说明。只在通道真注册了团队工具时出现；
 * 没接通的执行器明说降级，不让模型口头答应组队。
 */
function teamToolsNote(options: InjectionOptions | undefined): string {
  if (options?.channelTools === undefined) return "";
  const has = (options.channelTools ?? []).some((t) => t.startsWith("nexus_team."));
  if (!has) {
    return "\n\n[团队工具不可用] 你的执行器还没接通 NexusCore 工具桥，这轮你组不了队也发不了团队消息。用户要组队时如实说，别口头答应。";
  }
  return [
    "",
    "",
    "[NexusCore 团队] 你有 nexus_team_* 工具。用户给的目标值得分工时：先提方案（成员、任务依赖、大概成本），用户没反对就自己建队——你就是 lead（这个会话本人），成员是能互发消息讨论的持久会话，不是一次性子代理。简单活别组队。",
    "成员干活时你保持可沟通：系统会把任务终态和成员消息投给你，你不用轮询。消息只有用 nexus_team_send_message 写才算数，普通回复文本不会转发给任何人。全部做完先汇总给用户，再收尾。",
  ].join("\n");
}

function clampTokens(maxTokens: number | undefined): number {
  const raw = maxTokens ?? DEFAULT_MAX_TOKENS;
  if (!Number.isFinite(raw)) return DEFAULT_MAX_TOKENS;
  return Math.min(MAX_MAX_TOKENS, Math.max(MIN_MAX_TOKENS, Math.trunc(raw)));
}

function scopeRank(scope: MemoryScope): number {
  const rank = SCOPE_ORDER[scope.kind];
  return rank === undefined ? 99 : rank;
}

/** 生成该 actor 的会话注入清单。 */
export function buildInjection(
  memory: MemoryService,
  actor: MemoryActor,
  options?: InjectionOptions,
): MemoryInjection {
  const ts = (options?.now ?? (() => new Date().toISOString()))();
  const sessionId = options?.sessionId ?? null;
  const mode = options?.mode;
  const readOnly = mode !== undefined ? mode === "read_only" : (options?.readOnly ?? false);
  const memoryEnabled =
    mode !== undefined ? mode !== "disabled" : options?.memoryEnabled !== false;

  // 完全无记忆：空模板、空索引、无 scope。
  if (!memoryEnabled) {
    return memoryInjectionSchema.parse({
      session_id: sessionId,
      scopes: [],
      instruction_template: "",
      index_text: "",
      token_estimate: 0,
      truncated: false,
      memory_enabled: false,
      read_only: readOnly,
      degradation_labels: ["memory_disabled", ...(readOnly ? ["read_only"] : [])],
      generated_at: ts,
    });
  }

  // 审查员零记忆隔离：只有固定说明模板，绝不含任何 scope / 索引 / 条目。
  if (actor.kind === "reviewer") {
    return memoryInjectionSchema.parse({
      session_id: sessionId,
      scopes: [],
      instruction_template: NEXUS_MEMORY_REVIEWER_TEMPLATE,
      index_text: "",
      token_estimate: estimateTokens(NEXUS_MEMORY_REVIEWER_TEMPLATE),
      truncated: false,
      memory_enabled: false,
      read_only: true,
      degradation_labels: ["reviewer_no_memory"],
      generated_at: ts,
    });
  }

  // C9 本次不读取：不碰索引、不列作用域名字，只给固定模板+可写作用域 id。
  // 关键是这条路径根本不调用 memory.index()，不是生成了再藏起来。
  if (mode !== undefined && !sessionMemoryAccess(mode).read) {
    const scopeIds = memory
      .listScopes(actor)
      .map((scope) => scope.id)
      .sort()
      .join(", ");
    const tools = injectionTools(sessionMemoryAccess(mode), options?.channelTools);
    const toolsText = toolsLabel(tools, options);
    const scopesText = scopeIds === "" ? "（无授权记忆作用域）" : scopeIds;
    const instruction = NEXUS_MEMORY_NO_READ_TEMPLATE.replace(/\{\{(SCOPES|TOOLS)\}\}/g, (_m, key: string) =>
      key === "SCOPES" ? scopesText : toolsText,
    ) + teamToolsNote(options);
    return memoryInjectionSchema.parse({
      session_id: sessionId,
      scopes: [],
      instruction_template: instruction,
      index_text: "",
      token_estimate: estimateTokens(instruction),
      truncated: false,
      memory_enabled: true,
      read_only: false,
      degradation_labels: ["no_read"],
      generated_at: ts,
    });
  }

  const maxTokens = clampTokens(options?.maxTokens);
  const allowedScopes = [...memory.listScopes(actor)].sort((a, b) => {
    const byRank = scopeRank(a) - scopeRank(b);
    return byRank !== 0 ? byRank : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  const sections: string[] = [];
  const injected: MemoryInjection["injected"] = [];
  let truncated = false;

  if (allowedScopes.length > 0) {
    // C7 接通之后一个会话常有三四个作用域，旧写法第一个超预算就 break，
    // 后面的作用域连名字都不露（S3-09 截断饿死）。C12 把预算算实：
    // 每个作用域的标题和「还有 N 条可检索」先留位，剩下的才分给条目，
    // 没用完的滚给后面。预算守的是校准过的 Token 估计，不是字符除以 4。
    const headers = allowedScopes.map(
      (scope) => `## ${scope.name}（${scope.kind}，scope_id=${scope.id}）`,
    );
    const hintReserve = 40; // 一行截断说明的量级
    let remaining =
      maxTokens -
      headers.reduce((sum, header) => sum + estimateTokens(header) + 2, 0) -
      hintReserve * allowedScopes.length;
    for (const [i, scope] of allowedScopes.entries()) {
      const scopesLeft = allowedScopes.length - i;
      const share = Math.max(10, Math.floor(remaining / scopesLeft));
      const index = memory.index(actor, scope.id, { maxTokens: share });
      remaining -= index.token_estimate;
      let section = index.content.length > 0 ? `${headers[i]}\n${index.content}` : headers[i]!;
      if (index.truncated) {
        truncated = true;
        section += `\n- （索引已截断：这个作用域共 ${index.entry_count} 条、这里露了 ${index.entry_ids.length} 条，其余用 nexus_memory.search 分页找，正文一条没丢）`;
      }
      sections.push(section);
      injected.push({
        scope_id: scope.id,
        entry_ids: index.entry_ids,
        entry_count: index.entry_count,
        truncated: index.truncated,
        quarantined_count: index.quarantined_count,
      });
    }
  }

  const indexText = sections.join("\n\n");
  // scope_id= 写全：真会话里模型把「project:scope_…」整串当 id 传，
  // 连吃三次 ACCESS_DENIED 才猜出裸 id（stage2-seam 证据）。
  const scopesLabel =
    allowedScopes.map((scope) => `${scope.name}（${scope.kind}，scope_id=${scope.id}）`).join("，") || "（无授权记忆作用域）";
  const access =
    mode !== undefined
      ? sessionMemoryAccess(mode)
      : readOnly
        ? { read: true, write: false, forget: false }
        : { read: true, write: true, forget: true };
  const tools = injectionTools(access, options?.channelTools);
  const toolsText = toolsLabel(tools, options);
  let instruction = NEXUS_MEMORY_INSTRUCTION_TEMPLATE.replace(/\{\{(SCOPES|TOOLS)\}\}/g, (_m, key: string) =>
    key === "SCOPES" ? scopesLabel : toolsText,
  );
  instruction += teamToolsNote(options);
  if (readOnly) {
    instruction +=
      "\n[本次不生成 · 只读模式] 本次会话只允许读取与检索记忆：不给写入工具，回合后也不自动提取，服务端会拒绝写入和遗忘。";
  }

  const degradationLabels: string[] = [];
  if (readOnly) degradationLabels.push("read_only");
  if (truncated) degradationLabels.push("index_truncated");

  return memoryInjectionSchema.parse({
    session_id: sessionId,
    scopes: allowedScopes,
    instruction_template: instruction,
    index_text: indexText,
    token_estimate: estimateTokens(instruction) + estimateTokens(indexText),
    truncated,
    memory_enabled: true,
    read_only: readOnly,
    degradation_labels: degradationLabels,
    injected,
    generated_at: ts,
  });
}
