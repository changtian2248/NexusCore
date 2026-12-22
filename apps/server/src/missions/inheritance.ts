// CT6-BE-03：Agent 派生与显式继承（docs/CT_DESIGN.md §11.3、D-046 ②）。
// 派生保留成员身份：显式选择可继承经验条目，只复制条目内容到新成员自身作用域；
// 不复制权限/私有历史/凭据，新成员默认 suspended，须显式 activate 才启用。
import { randomUUID } from "node:crypto";
import {
  ERROR_CODES,
  agentInheritanceSchema,
  agentSchema,
  deriveAgentBodySchema,
  nxmCreateMemoryEntryBodySchema,
  nxmExperienceSchema,
  type Agent,
  type AgentInheritance,
  type DeriveAgentBody,
  type NxmCreateMemoryEntryBody,
  type NxmExperience,
} from "@nexuscore/contracts";
import type { AgentInheritanceRow, AgentRow, Store } from "../db.js";
import { HttpError } from "../errors.js";
import type { MemoryEntryRow } from "../memory/store.js";
import type { MemoryProvisioner } from "../memory/provisioning.js";
import type { MemoryService } from "../memory/service.js";
import { loc } from "@nexuscore/contracts";

/** AgentDerivationService 构造选项。 */
export interface AgentDerivationServiceOptions {
  store: Store;
  memory: MemoryService;
  provisioner: MemoryProvisioner;
  now?: () => string;
  newId?: () => string;
}

function parseStringArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.map((item) => String(item));
    return [];
  } catch {
    return [];
  }
}

/** 解析 experience_json：缺失/空串/坏数据按未携带经验处理。 */
function parseExperience(raw: string | null): NxmExperience | undefined {
  if (raw === null || raw === "") return undefined;
  try {
    return nxmExperienceSchema.parse(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

export class AgentDerivationService {
  private readonly store: Store;
  private readonly memory: MemoryService;
  private readonly provisioner: MemoryProvisioner;
  private readonly now: () => string;
  private readonly newId: () => string;

  constructor(options: AgentDerivationServiceOptions) {
    this.store = options.store;
    this.memory = options.memory;
    this.provisioner = options.provisioner;
    this.now = options.now ?? (() => new Date().toISOString());
    this.newId = options.newId ?? (() => randomUUID());
  }

  /** Agent 行 → 契约视图（全部字段映射）。 */
  private agentView(row: AgentRow): Agent {
    return agentSchema.parse({
      id: row.id,
      mission_id: row.mission_id ?? null,
      role: row.role,
      name: row.name,
      status: row.status,
      behavior_tendency: row.behavior_tendency ?? null,
      memory_scope: row.memory_scope,
      current_binding_id: row.current_binding_id ?? null,
      created_at: row.created_at,
      updated_at: row.updated_at,
    });
  }

  /** 继承记录行 → 契约视图（inherited_entry_ids_json 解析为字符串数组）。 */
  private inheritanceView(row: AgentInheritanceRow): AgentInheritance {
    return agentInheritanceSchema.parse({
      id: row.id,
      source_agent_id: row.source_agent_id,
      target_agent_id: row.target_agent_id,
      mission_id: row.mission_id ?? null,
      inherited_entry_ids: parseStringArray(row.inherited_entry_ids_json),
      note: row.note ?? null,
      created_at: row.created_at,
    });
  }

  /** 继承记录列表（created_at DESC, id DESC）。 */
  listInheritances(filter?: {
    sourceAgentId?: string;
    targetAgentId?: string;
  }): AgentInheritance[] {
    return this.store
      .listAgentInheritances(filter)
      .map((row) => this.inheritanceView(row));
  }

  /**
   * 派生新成员：预检全部通过后才创建数据。
   * 1) 源 Agent 必须存在且有可继承记忆；2) 目标使命存在且未归档/完成；
   * 3) 显式选择的条目必须 active 且属于源 Agent 自身作用域或其所在使命作用域；
   * 4) 新成员 role=member、status=suspended，复制到自身 agent scope（不复制权限）。
   */
  derive(
    sourceAgentId: string,
    rawBody: DeriveAgentBody,
  ): { agent: Agent; inheritance: AgentInheritance } {
    const body = deriveAgentBodySchema.parse(rawBody);
    const source = this.store.getAgent(sourceAgentId);
    if (source === undefined) {
      throw new HttpError(ERROR_CODES.AGENT_NOT_FOUND, loc(`Agent 不存在: ${sourceAgentId}`, `Agent doesn't exist: ${sourceAgentId}`), null);
    }
    if (source.role === "temp_reviewer" || source.memory_scope === "none") {
      throw new HttpError(ERROR_CODES.MISSION_INVALID_STATE, loc("该 Agent 无可继承记忆", "That agent has no inheritable memory"), null);
    }

    const mission = this.store.getMission(body.mission_id);
    if (mission === undefined) {
      throw new HttpError(ERROR_CODES.MISSION_NOT_FOUND, loc(`使命不存在: ${body.mission_id}`, `Mission doesn't exist: ${body.mission_id}`), null);
    }
    if (mission.status === "archived" || mission.status === "completed") {
      throw new HttpError(
        ERROR_CODES.MISSION_INVALID_STATE,
        loc(`使命当前状态 ${mission.status} 不允许派生成员`, `The mission's current status ${mission.status} doesn't allow deriving members`),
        loc("已归档或已完成的使命只读", "Archived or completed missions are read-only"),
      );
    }

    // 继承条目去重保序；选择条目但 memory_scope 为 none 直接拒绝。
    const requestedIds: string[] = [];
    const seen = new Set<string>();
    for (const id of body.inherit_entry_ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      requestedIds.push(id);
    }
    const memoryScope = body.memory_scope ?? "agent";
    if (requestedIds.length > 0 && memoryScope === "none") {
      throw new HttpError(
        ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc("选择了继承条目但 memory_scope 为 none", "Inherited entries were selected, but memory_scope is none"),
        loc("memory_scope 取 agent / mission，或清空 inherit_entry_ids", "Set memory_scope to agent or mission, or clear inherit_entry_ids"),
      );
    }

    // 允许的作用域：源 Agent 自身作用域；源 Agent 与目标处于同一使命时还包括该使命作用域（防跨使命泄露）。
    const allowedScopes = new Set<string>([`scope_agent_${sourceAgentId}`]);
    if (source.mission_id !== null && source.mission_id !== "" && source.mission_id === body.mission_id) {
      allowedScopes.add(`scope_mission_${source.mission_id}`);
    }
    const sourceRows: MemoryEntryRow[] = [];
    for (const id of requestedIds) {
      const row = this.memory.store.getMemoryEntry(id);
      if (row === undefined) {
        throw new HttpError(ERROR_CODES.MEMORY_ENTRY_NOT_FOUND, loc(`记忆条目不存在: ${id}`, `Memory entry doesn't exist: ${id}`), null);
      }
      if (row.status !== "active") {
        throw new HttpError(
          ERROR_CODES.VALIDATION_INVALID_REQUEST,
          loc("仅可继承 active 状态的经验", "Only experience in active status can be inherited"),
          loc(`条目 ${id} 当前状态 ${row.status}`, `Entry ${id} is currently ${row.status}`),
        );
      }
      if (!allowedScopes.has(row.scope_id)) {
        throw new HttpError(
          ERROR_CODES.MEMORY_ACCESS_DENIED,
          loc("不可继承该作用域的记忆条目", "Memory entries from that scope can't be inherited"),
          loc("不复制权限与私有历史：只允许从源 Agent 自身作用域或其所在使命作用域选择", "Permissions and private history aren't copied: pick only from the source agent's own scope or its mission's scope"),
        );
      }
      sourceRows.push(row);
    }

    // 预检全部通过：创建新成员（suspended，不自动启用）。
    const newAgentId = this.newId();
    const inheritanceId = this.newId();
    const ts = this.now();
    const agentRow: AgentRow = {
      id: newAgentId,
      mission_id: body.mission_id,
      role: "member",
      name: body.name,
      status: "suspended",
      behavior_tendency: body.behavior_tendency ?? source.behavior_tendency ?? null,
      memory_scope: memoryScope,
      current_binding_id: null,
      created_at: ts,
      updated_at: ts,
    };
    this.store.insertAgent(agentRow);

    // 复制显式选择的经验条目到新成员自身作用域（owner 身份写入）。
    const copiedIds: string[] = [];
    if (memoryScope !== "none") {
      const scopeId = this.provisioner.ensureAgentScope({ id: newAgentId, name: body.name });
      sourceRows.forEach((_prechecked, index) => {
        const id = requestedIds[index]!;
        const row = this.memory.store.getMemoryEntry(id);
        if (row === undefined) return;
        const tags = parseStringArray(row.tags_json);
        const origRefs = parseStringArray(row.source_refs_json);
        const experience = parseExperience(row.experience_json);
        const rawCopy: Record<string, unknown> = {
          scope_id: scopeId,
          type: row.type,
          title: row.title,
          summary: row.summary,
          body_md: row.body_md,
          tags,
          source_refs: [...origRefs, `inherit:${sourceAgentId}:${id}`],
          confidence: row.confidence ?? undefined,
          expires_at: row.expires_at ?? undefined,
          idempotency_key: `inherit:${inheritanceId}:${id}`.slice(0, 120),
          change_reason: "inherited experience",
        };
        if (experience !== undefined) rawCopy["experience"] = experience;
        const copyBody: NxmCreateMemoryEntryBody = nxmCreateMemoryEntryBodySchema.parse(rawCopy);
        // 如抛错直接上抛（例如敏感内容 400）；不静默回滚已插入的成员行。
        this.memory.upsertEntry({ kind: "owner" }, copyBody);
        copiedIds.push(id);
      });
    }

    const inheritanceRow: AgentInheritanceRow = {
      id: inheritanceId,
      source_agent_id: sourceAgentId,
      target_agent_id: newAgentId,
      mission_id: body.mission_id,
      inherited_entry_ids_json: JSON.stringify(copiedIds),
      note: body.note ?? null,
      binding_json: JSON.stringify({
        ...(body.instance_id !== undefined ? { instance_id: body.instance_id } : {}),
        ...(body.harness_id !== undefined ? { harness_id: body.harness_id } : {}),
        ...(body.model !== undefined ? { model: body.model } : {}),
        ...(body.effort !== undefined ? { effort: body.effort } : {}),
        ...(body.permission_mode !== undefined ? { permission_mode: body.permission_mode } : {}),
      }),
      created_at: ts,
    };
    this.store.insertAgentInheritance(inheritanceRow);

    const latestAgent = this.store.getAgent(newAgentId) ?? agentRow;
    return {
      agent: this.agentView(latestAgent),
      inheritance: this.inheritanceView(inheritanceRow),
    };
  }

  /** 显式启用派生成员：仅 suspended 可激活为 active。 */
  activate(agentId: string): Agent {
    const agent = this.store.getAgent(agentId);
    if (agent === undefined) {
      throw new HttpError(ERROR_CODES.AGENT_NOT_FOUND, loc(`Agent 不存在: ${agentId}`, `Agent doesn't exist: ${agentId}`), null);
    }
    if (agent.status !== "suspended") {
      throw new HttpError(
        ERROR_CODES.MISSION_INVALID_STATE,
        loc("仅 suspended 状态的派生成员可激活", "Only a derived member in suspended status can be activated"),
        loc(`当前状态 ${agent.status}`, `Current status: ${agent.status}`),
      );
    }
    this.store.updateAgent(agentId, { status: "active", updated_at: this.now() });
    const latest = this.store.getAgent(agentId) ?? agent;
    return this.agentView(latest);
  }
}
