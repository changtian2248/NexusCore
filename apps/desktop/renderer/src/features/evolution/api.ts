import { apiErrors, apiLabel } from "../../i18n/apiLabels.js";
import { changeAgentBindingBodySchema, deriveAgentBodySchema } from "@nexuscore/contracts";
import type {
  Agent,
  AgentBinding,
  AgentDeriveResponse,
  AgentActivateResponse,
  ChangeAgentBindingBody,
  DeriveAgentBody,
  ImprovementLayer,
  ImprovementProposal,
  ImprovementProposalStatus,
  MemoryScope,
  Mission,
  NxmEntry,
} from "@nexuscore/contracts";
import { ApiError, parseErrorEnvelope, toApiError } from "../../lib/api.js";
import { createCt5Api } from "../ct5/api.js";
import { fetchWithLocale } from "../../i18n/locale.js";

export type EvolutionFetch = (input: string, init?: RequestInit) => Promise<Response>;
const defaultFetch: EvolutionFetch = (input, init) => fetchWithLocale(input, init);

export interface EvolutionError {
  readonly code: string;
  readonly message: string;
  readonly hint: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(label: string): ApiError {
  return new ApiError({
    code: "NXC-CLIENT-BAD_RESPONSE",
    message: apiErrors.badContractBare(label),
    hint: apiLabel("请确认前端与后端契约版本一致（packages/contracts）"),
    status: 200,
  });
}

async function request(fetchImpl: EvolutionFetch, path: string, init?: RequestInit): Promise<unknown> {
  const headers: Record<string, string> = { Accept: "application/json" };
  const next: RequestInit = { ...init, headers };
  if (init?.body !== undefined) headers["Content-Type"] = "application/json";
  let response: Response;
  try {
    response = await fetchImpl(path, next);
  } catch {
    throw new ApiError(parseErrorEnvelope(undefined, 0));
  }
  const text = await response.text();
  let body: unknown;
  try {
    body = text.length > 0 ? (JSON.parse(text) as unknown) : undefined;
  } catch {
    body = undefined;
  }
  if (!response.ok) throw new ApiError(parseErrorEnvelope(body, response.status));
  if (body === undefined) throw fail(apiLabel("服务"));
  return body;
}

function array<T>(raw: unknown, key: string, label: string): T[] {
  if (!isRecord(raw) || !Array.isArray(raw[key])) throw fail(label);
  return raw[key] as T[];
}

function field<T>(raw: unknown, key: string, label: string): T {
  if (!isRecord(raw) || !isRecord(raw[key])) throw fail(label);
  return raw[key] as T;
}

export interface EvolutionApi {
  listMissions(): Promise<Mission[]>;
  listAgents(missionId: string): Promise<Agent[]>;
  getAgent(agentId: string): Promise<{ agent: Agent; binding: AgentBinding | null }>;
  changeBinding(agentId: string, body: ChangeAgentBindingBody): Promise<unknown>;
  deriveAgent(agentId: string, body: DeriveAgentBody): Promise<AgentDeriveResponse>;
  activateAgent(agentId: string): Promise<AgentActivateResponse>;
  listSourceScopes(source: Pick<Agent, "id" | "mission_id">): Promise<MemoryScope[]>;
  listEntries(scopeId: string): Promise<NxmEntry[]>;
  listProposals(params: {
    status?: ImprovementProposalStatus;
    layer?: ImprovementLayer;
    mission_id?: string;
    limit?: number;
  }): Promise<ImprovementProposal[]>;
  createProposal(body: {
    mission_id?: string | null;
    agent_id?: string | null;
    layer: ImprovementLayer;
    title: string;
    rationale: string;
    proposal: Record<string, unknown>;
  }): Promise<ImprovementProposal>;
  respondProposal(id: string, decision: "approve" | "reject", note?: string): Promise<ImprovementProposal>;
}

function seg(value: string): string {
  return encodeURIComponent(value);
}

export function createEvolutionApi(fetchImpl: EvolutionFetch = defaultFetch): EvolutionApi {
  const ct5 = createCt5Api(fetchImpl);
  return {
    async listMissions() {
      return array<Mission>(await request(fetchImpl, "/api/v1/missions"), "missions", apiLabel("使命列表"));
    },
    async listAgents(missionId) {
      // 后端没有 /missions/:id/agents；使命详情 GET /missions/:id 的 agents 字段即成员列表。
      const raw = await request(fetchImpl, `/api/v1/missions/${seg(missionId)}`);
      if (!isRecord(raw) || !Array.isArray(raw["agents"])) throw fail(apiLabel("Agent 列表"));
      return raw["agents"] as Agent[];
    },
    async getAgent(agentId) {
      const raw = await request(fetchImpl, `/api/v1/agents/${seg(agentId)}`);
      const agent = field<Agent>(raw, "agent", apiLabel("Agent 详情"));
      const binding = isRecord(raw) && (isRecord(raw["binding"]) || raw["binding"] === null)
        ? (raw["binding"] as AgentBinding | null)
        : null;
      return { agent, binding };
    },
    async changeBinding(agentId, body) {
      const { reason, ...fields } = body;
      const payload = changeAgentBindingBodySchema.strip().parse({
        ...fields, ...(reason?.trim() ? { reason: reason.trim() } : {}),
      });
      return request(fetchImpl, `/api/v1/agents/${seg(agentId)}/binding`, {
        method: "PATCH",
        body: JSON.stringify(payload),
      });
    },
    async deriveAgent(agentId, body) {
      const payload = deriveAgentBodySchema.parse({
        ...body,
        inherit_entry_ids: body.memory_scope === "none" ? [] : [...new Set(body.inherit_entry_ids)],
      });
      const raw = await request(fetchImpl, `/api/v1/agents/${seg(agentId)}/derive`, {
        method: "POST",
        body: JSON.stringify(payload),
      });
      return {
        agent: field<Agent>(raw, "agent", apiLabel("派生 Agent")),
        inheritance: field<AgentDeriveResponse["inheritance"]>(raw, "inheritance", apiLabel("继承记录")),
      };
    },
    async activateAgent(agentId) {
      const raw = await request(fetchImpl, `/api/v1/agents/${seg(agentId)}/activate`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      return {
        agent: field<Agent>(raw, "agent", apiLabel("启用 Agent")),
        session_id:
          isRecord(raw) && (typeof raw["session_id"] === "string" || raw["session_id"] === null)
            ? raw["session_id"]
            : (() => { throw fail(apiLabel("启用 Agent")); })(),
        team_member_id:
          isRecord(raw) && (typeof raw["team_member_id"] === "string" || raw["team_member_id"] === null)
            ? raw["team_member_id"]
            : (() => { throw fail(apiLabel("启用 Agent")); })(),
      };
    },
    async listSourceScopes(source) {
      // 作用域 owner 字段恒为 "owner"；按确定性 scope id（scope_mission_<id> / scope_agent_<id>）匹配。
      const scopes = await ct5.listScopes();
      const missionScopeId = source.mission_id ? `scope_mission_${source.mission_id}` : null;
      const agentScopeId = `scope_agent_${source.id}`;
      return scopes.filter(({ id, kind }) => (
        (kind === "mission" && id === missionScopeId) ||
        (kind === "agent" && id === agentScopeId)
      ));
    },
    async listEntries(scopeId) {
      const result = await ct5.searchEntries(scopeId, "", 50);
      if (result.scope_id !== scopeId) throw fail(apiLabel("源记忆域"));
      return result.items.filter((entry) => entry.scope_id === scopeId && entry.status === "active");
    },
    async listProposals(params) {
      const query = new URLSearchParams();
      if (params.status !== undefined) query.set("status", params.status);
      if (params.layer !== undefined) query.set("layer", params.layer);
      if (params.mission_id !== undefined) query.set("mission_id", params.mission_id);
      query.set("limit", String(params.limit ?? 50));
      const raw = await request(fetchImpl, `/api/v1/improvement-proposals?${query.toString()}`);
      return array<ImprovementProposal>(raw, "proposals", apiLabel("提案列表"));
    },
    async createProposal(body) {
      const raw = await request(fetchImpl, "/api/v1/improvement-proposals", {
        method: "POST",
        body: JSON.stringify(body),
      });
      return field<ImprovementProposal>(raw, "proposal", apiLabel("创建提案"));
    },
    async respondProposal(id, decision, note) {
      const raw = await request(fetchImpl, `/api/v1/improvement-proposals/${seg(id)}/respond`, {
        method: "POST",
        body: JSON.stringify(note === undefined ? { decision } : { decision, note }),
      });
      return field<ImprovementProposal>(raw, "proposal", apiLabel("审批提案"));
    },
  };
}

export const evolutionApi = createEvolutionApi();

export function evolutionError(error: unknown): EvolutionError {
  const value = toApiError(error);
  return { code: value.code, message: value.message, hint: value.hint };
}

export const MAX_INHERITED_ENTRIES = 100;

export function parseProposalJson(input: string):
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly message: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(input) as unknown;
  } catch {
    return { ok: false, message: apiLabel("提案 JSON 必须是合法 JSON。") };
  }
  if (!isRecord(parsed)) return { ok: false, message: apiLabel("提案 JSON 顶层必须是对象。") };
  if (JSON.stringify(parsed).length > 65536) {
    return { ok: false, message: apiLabel("提案 JSON 序列化后不得超过 65536 字符。") };
  }
  return { ok: true, value: parsed };
}

export function splitEntryIds(input: string): string[] {
  return [...new Set(input.split(/[\s,，\n]+/).map((value) => value.trim()).filter(Boolean))];
}
