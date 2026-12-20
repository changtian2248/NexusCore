/**
 * CT3 NexusMemory 会话注入清单（CT3_SPEC §7）。
 *
 * `buildInjection` 只产出**注入清单**（模板 + 索引文本），不写任何记忆；
 * 审查员（reviewer）与关闭记忆（memoryEnabled=false）路径**绝不包含任何 scope / 索引 / 条目文本**。
 */
import {
  memoryInjectionSchema,
  type MemoryInjection,
  type MemoryScope,
} from "@nexuscore/contracts";
import {
  NEXUS_MEMORY_INSTRUCTION_TEMPLATE,
  NEXUS_MEMORY_REVIEWER_TEMPLATE,
} from "./template.js";
import type { MemoryActor, MemoryService } from "./service.js";

/** 注入选项。 */
export interface InjectionOptions {
  maxTokens?: number;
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
  const readOnly = options?.readOnly ?? false;

  // 关闭统一记忆：空模板、空索引、无 scope。
  if (options?.memoryEnabled === false) {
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
    instruction += "\n[只读模式] 本次会话只允许读取与检索记忆，不得写入或遗忘。";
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
