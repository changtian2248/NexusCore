/**
 * CT3 NexusMemory 会话注入清单（CT3_SPEC §7）。
 *
 * `buildInjection` 只产出**注入清单**（模板 + 索引文本），不写任何记忆；
 * 审查员（reviewer）与关闭记忆（memoryEnabled=false）路径**绝不包含任何 scope / 索引 / 条目文本**。
 */
import {
  memoryInjectionSchema,
  sessionMemoryAccess,
  type MemoryInjection,
  type MemoryScope,
  type SessionMemoryMode,
} from "@nexuscore/contracts";
import {
  NEXUS_MEMORY_INSTRUCTION_TEMPLATE,
  NEXUS_MEMORY_NO_READ_TEMPLATE,
  NEXUS_MEMORY_REVIEWER_TEMPLATE,
} from "./template.js";
import type { MemoryActor, MemoryService } from "./service.js";

/** 注入选项。 */
export interface InjectionOptions {
  maxTokens?: number;
  /** C9 首选口径：直接给会话模式，读写许可从 sessionMemoryAccess 取。 */
  mode?: SessionMemoryMode;
  /** 旧调用方（审查/内部会话/测试）仍可用；mode 给了就以 mode 为准。 */
  readOnly?: boolean;
  memoryEnabled?: boolean;
  sessionId?: string | null;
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

const READ_ONLY_TOOLS = "nexus_memory.index / nexus_memory.search / nexus_memory.read（仅读取）";
const WRITE_ONLY_TOOLS = "nexus_memory.upsert / nexus_memory.propose_rule（仅写入）";
const FULL_TOOLS =
  "nexus_memory.index / nexus_memory.search / nexus_memory.read / nexus_memory.upsert / nexus_memory.forget / nexus_memory.propose_rule";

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
      token_estimate: Math.ceil(NEXUS_MEMORY_REVIEWER_TEMPLATE.length / 4),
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
    const instruction = NEXUS_MEMORY_NO_READ_TEMPLATE.replaceAll(
      "{{SCOPES}}",
      scopeIds === "" ? "（无授权记忆作用域）" : scopeIds,
    ).replaceAll("{{TOOLS}}", WRITE_ONLY_TOOLS);
    return memoryInjectionSchema.parse({
      session_id: sessionId,
      scopes: [],
      instruction_template: instruction,
      index_text: "",
      token_estimate: Math.ceil(instruction.length / 4),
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
  let used = 0;
  let truncated = false;

  if (allowedScopes.length > 0) {
    for (const scope of allowedScopes) {
      const remaining = maxTokens - used;
      if (remaining <= 0) {
        truncated = true;
        break;
      }
      const index = memory.index(actor, scope.id, { maxTokens: remaining });
      const header = `## ${scope.name} (${scope.kind}:${scope.id})`;
      sections.push(index.content.length > 0 ? `${header}\n${index.content}` : header);
      used += index.token_estimate + Math.ceil(header.length / 4);
      if (index.truncated) {
        truncated = true;
        break;
      }
    }
  }

  const indexText = sections.join("\n\n");
  const scopesLabel =
    allowedScopes.map((scope) => `${scope.name}(${scope.kind}:${scope.id})`).join(", ") || "（无授权记忆作用域）";
  let instruction = NEXUS_MEMORY_INSTRUCTION_TEMPLATE.replaceAll("{{SCOPES}}", scopesLabel).replaceAll(
    "{{TOOLS}}",
    readOnly ? READ_ONLY_TOOLS : FULL_TOOLS,
  );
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
    token_estimate: Math.ceil((instruction.length + indexText.length) / 4),
    truncated,
    memory_enabled: true,
    read_only: readOnly,
    degradation_labels: degradationLabels,
    generated_at: ts,
  });
}
