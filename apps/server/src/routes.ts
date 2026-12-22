import { createReadStream, readFileSync } from "node:fs";
import {
  API_VERSION,
  ERROR_CODES,
  createBackupBodySchema,
  createInstallJobBodySchema,
  createRestoreBodySchema,
  createSessionBodySchema,
  deleteSlotBodySchema,
  manualPathBodySchema,
  slotLockBodySchema,
  eventsQuerySchema,
  approvalBatchDecideBodySchema,
  approvalDecideBodySchema,
  approvalListQuerySchema,
  PERMISSION_PRESETS,
  PERMISSION_PRESET_LABELS,
  DEFAULT_PERMISSION_PRESET,
  importBackupBodySchema,
  patchSessionBodySchema,
  postMessageBodySchema,
  restorePreviewBodySchema,
  saveUserPresetBodySchema,
  addTeamMemberBodySchema,
  createTeamBodySchema,
  createTeamTaskBodySchema,
  patchTeamMemberBodySchema,
  patchTeamTaskBodySchema,
  sendTeamMessageBodySchema,
  rotateTeamIdentityBodySchema,
  patchTeamBodySchema,
  adjudicateTeamTaskBodySchema,
  completeTeamBodySchema,
  replaceTeamMemberBodySchema,
  createProfileBodySchema,
  patchProfileBodySchema,
  dispatchRecommendBodySchema,
  createDispatchRuleBodySchema,
  patchDispatchRuleBodySchema,
  matchDispatchRuleBodySchema,
  patchTeamPolicyBodySchema,
  reassignTeamTaskBodySchema,
  patchTeamBudgetBodySchema,
  budgetReservationsQuerySchema,
  patchGlobalBudgetBodySchema,
  mergeIsolationBodySchema,
  rollbackIsolationBodySchema,
  patchHandoffBodySchema,
  missionActionBodySchema,
  missionEventsQuerySchema,
  missionListQuerySchema,
  wakeMissionBodySchema,
  patchMissionContractBodySchema,
  createMissionBodySchema,
  policyEvaluationRequestSchema,
  createDecisionBodySchema,
  decisionListQuerySchema,
  decisionRespondBodySchema,
  patchMissionBudgetBodySchema,
  budgetIncreaseRequestBodySchema,
  teamEventsQuerySchema,
  TEAM_DELIVERY_STATUSES,
  type TeamDeliveryStatus,
  // CT3 NexusMemory 契约（docs/CT3_SPEC.md §2）
  createMemoryScopeBodySchema,
  grantMemoryScopeBodySchema,
  nxmCreateMemoryEntryBodySchema,
  updateMemoryEntryBodySchema,
  forgetEntryBodySchema,
  memoryToolNameSchema,
  legacyScanBodySchema,
  legacyImportBodySchema,
  freshEyesRunBodySchema,
  reviewReportBodySchema,
  // CT4-BE-05：审查发现处置与沉淀契约（docs/CT4_SPEC.md §2.4、§4.3）
  disposeReviewFindingBodySchema,
  // CT4 Agent 身份/绑定契约（docs/CT4_SPEC.md §2.2、§2.3）
  changeAgentBindingBodySchema,
  agentDetailResponseSchema,
  agentBindingChangeResponseSchema,
  // CT4 NM3 记忆自动化契约（docs/CT4_SPEC.md §2.6）
  createDreamBodySchema,
  memoryAutomationSettingsPatchSchema,
  memoryDreamRunListResponseSchema,
  memoryDreamRunResponseSchema,
  memoryJobsListResponseSchema,
  memoryJobsQuerySchema,
  memorySettingsResponseSchema,
  // C10 七家接管
  memoryTakeoverResponseSchema,
  memoryTakeoverSettingsPatchSchema,
  memoryVerifyBodySchema,
  memoryRulesResponseSchema,
  // D-045 可替换 UI 包契约（docs/UI_PACK_SPEC.md §9）
  uiPackActivateResponseSchema,
  uiPackDeleteResponseSchema,
  uiPackImportBodySchema,
  uiPackImportResponseSchema,
  uiPackListResponseSchema,
  uiPackConfirmCapabilitiesBodySchema,
  uiPackConfirmCapabilitiesResponseSchema,
  uiPackCredentialResponseSchema,
  UI_PACK_CAPABILITY_INFO,
  UI_PACK_CAPABILITIES,
  UI_PACK_CREDENTIAL_HEADER,
  uiPackCapabilityForRequest,
  uiPackReloadResponseSchema,
  // CT5 契约（D-046）：软件内通知 / 会话记忆设置 / 记忆导出导入与规则提案 / 审查列表
  freshEyesListResponseSchema,
  memoryImportBodySchema,
  memoryRuleProposalListResponseSchema,
  memoryRuleProposalResponseSchema,
  memoryScopeGrantsResponseSchema,
  notificationListQuerySchema,
  notificationReadAllResponseSchema,
  notificationReadResponseSchema,
  patchSessionMemorySettingsBodySchema,
  respondMemoryRuleProposalBodySchema,
  reviewFindingsResponseSchema,
  sessionMemorySettingsResponseSchema,
  // C9/C1：会话隐私操作与每会话凭据
  deleteSessionBodySchema,
  sessionDeletionPreviewSchema,
  sessionDeletionResultSchema,
  sessionForgetBodySchema,
  sessionRememberBodySchema,
  SESSION_MEMORY_MODES,
  linkWorkspaceProjectBodySchema,
  MEMORY_SCOPE_PRINCIPAL_KINDS,
  type SessionMemoryMode,
  // CT6 契约：Agent 派生与显式继承 / 自我改进提案 / 使命洞察
  agentActivateResponseSchema,
  agentDeriveResponseSchema,
  createImprovementProposalBodySchema,
  deriveAgentBodySchema,
  improvementProposalListQuerySchema,
  improvementProposalListResponseSchema,
  improvementProposalResponseSchema,
  missionInsightsResponseSchema,
  respondImprovementProposalBodySchema,
  activateAgentBodySchema,
  answerMissionIntakeBodySchema,
  confirmMissionIntakeBodySchema,
  createMissionFeedbackBodySchema,
  createMissionIntakeBodySchema,
} from "@nexuscore/contracts";
import type { FastifyInstance } from "fastify";
import type { BackupCenter } from "./backup/service.js";
import type { ServerConfig } from "./config.js";
import { SERVER_VERSION } from "./config.js";
import type { DispatchService } from "./dispatch/service.js";
import { setGlobalInteractiveReserve } from "./budget/gate.js";
import { listReceipts } from "./budget/ledger.js";
import type { BudgetService } from "./budget/service.js";
import { ledgerSummary, receiptViews } from "./budget/views.js";
import type { IsolationService } from "./isolation/service.js";
import { HttpError } from "./errors.js";
import type { InstallCenter } from "./install/engine.js";
import type { ProfileService } from "./profiles/service.js";
import type { MissionService } from "./missions/service.js";
import type { MissionEntranceService } from "./missions/entrance.js";
import type { DecisionService } from "./missions/decisions.js";
import type { MissionBudgetService } from "./missions/budget.js";
import type { MemoryService } from "./memory/service.js";
import type { MemoryTakeoverService } from "./memory/takeover.js";
import { managedHomeOf, type MemoryCanaryService } from "./memory/canary.js";
import { readInjectionManifest, rollbackInjection } from "./memory/harness-control.js";
import type { SessionScopeBinder } from "./memory/scope-binding.js";
import type { MemoryAutomationService } from "./memory/automation.js";
import { importLegacy, scanLegacy } from "./memory/legacy.js";
import { MemoryTransparencyService } from "./memory/transparency.js";
import {
  archiveMemoryEntriesBodySchema,
  archiveMemoryEntriesResultSchema,
  memoryViewEditsResponseSchema,
  resolveMemoryViewEditBodySchema,
  rollbackMemoryEntryBodySchema,
} from "@nexuscore/contracts";
import { buildInjection } from "./memory/injection.js";
import type { FreshEyesService } from "./missions/fresh-eyes.js";
import type { AgentService } from "./missions/agents.js";
import type { AgentDerivationService } from "./missions/inheritance.js";
import type { ImprovementProposalService } from "./improvements/service.js";
import type { InsightsService } from "./missions/insights.js";
import type { NotificationService } from "./notifications/service.js";
import type { SessionRuntime } from "./runtime.js";
import type { TeamService } from "./teams/service.js";
import type { UiPackService } from "./ui-packs/service.js";
import { isIfRangeSatisfied, parseSingleByteRange } from "./ui-packs/range.js";
import type { Store } from "./db.js";
import {
  remoteDeviceActorMayAccess,
  teamIdentityActorMayAccess,
  toolActorMayAccess,
  type Actor,
  type IdentityService,
} from "./identity.js";
import { loc } from "@nexuscore/contracts";
import type { ToolBridgeService } from "./tool-bridge/service.js";
import { SessionPrivacyService } from "./session-privacy.js";
import { permissionDeclaration } from "./approvals/permissions.js";
import { localized } from "./locale.js";
import type { SecurityAudit } from "./security/audit.js";
import { registerSecurityRoutes } from "./security/routes.js";

/** onRequest 鉴权后挂在请求上的真实身份。路由只许从这里取，别再读自报请求头。 */
function actorOf(request: { nxcActor?: Actor }): Actor {
  const actor = request.nxcActor;
  if (actor === undefined) throw new Error("请求没过鉴权钩子（nxcActor 缺失）");
  return actor;
}

export async function registerRoutes(
  app: FastifyInstance,
  runtime: SessionRuntime,
  config: ServerConfig,
  install?: InstallCenter,
  backup?: BackupCenter,
  teams?: TeamService,
  m4?: { profiles?: ProfileService; dispatch?: DispatchService; budget?: BudgetService; isolation?: IsolationService },
  missions?: MissionService,
  ct2?: { decisions?: DecisionService; budget?: MissionBudgetService; entrance?: MissionEntranceService },
  nxm?: { memory?: MemoryService; freshEyes?: FreshEyesService; automation?: MemoryAutomationService; scopeBinder?: SessionScopeBinder; takeover?: MemoryTakeoverService; canary?: MemoryCanaryService; dataDir?: string },
  ct4?: { agents?: AgentService },
  uiPacks?: UiPackService,
  ct5?: { notifications?: NotificationService },
  ct6?: {
    inheritance?: AgentDerivationService;
    improvements?: ImprovementProposalService;
    insights?: InsightsService;
  },
  c1?: {
    identity?: IdentityService | undefined;
    store?: Store | undefined;
    toolBridge?: ToolBridgeService | undefined;
    audit?: SecurityAudit | undefined;
    /** C6 紧急停止等安全面服务，由 app 装配后传进来。 */
    security?: import("./security/routes.js").SecurityServices | undefined;
  },
): Promise<void> {
  // D-045：100MB ZIP/octet-stream 解析器仅挂在 UI 包导入路由的子插件作用域内，不放大其它路由的请求体上限。

  app.addHook("onRequest", async (request) => {
    if (!request.url.startsWith("/api/")) return;
    // D-045：仅 GET/HEAD 的 SDK 脚本与已安装包静态资源免 Bearer（iframe/媒体探测）；其余 /api/ 一律鉴权。
    const pathname = request.url.split("?")[0] ?? "";
    if (
      (request.method === "GET" || request.method === "HEAD") &&
      (pathname === "/api/v1/ui-packs/_sdk/nexus-ui.js" ||
        /^\/api\/v1\/ui-packs\/[a-z0-9][a-z0-9._-]*\/files\/.+/.test(pathname))
    ) {
      return;
    }
    // 阶段 1：首次配对申请与状态轮询不带长期 Bearer 令牌，改由短时配对码 / 一次性 poll_token 在路由内严格校验。
    if (
      (request.method === "POST" && pathname === "/api/v1/node-rpc/pair/request") ||
      (request.method === "GET" && /^\/api\/v1\/node-rpc\/pair\/status\/[^/]+$/.test(pathname))
    ) {
      return;
    }
    // C1：身份只认服务端签发的凭据。认不出来就是 401，绝不默认成 owner；
    // x-nexus-session-id 这类自报头从此不参与任何授权判定。
    const actor =
      c1?.identity !== undefined
        ? c1.identity.authenticate(request.headers.authorization)
        : request.headers.authorization === `Bearer ${config.token}`
          ? ({ kind: "owner", id: "owner" } as const)
          : null;
    if (actor === null) {
      c1?.audit?.record({
        actor: "anonymous", action: "identity.authenticate", objectKind: "route", objectId: pathname,
        result: "denied", authorization: "no_valid_credential", detail: { method: request.method },
      });
      throw new HttpError(
        ERROR_CODES.AUTH_UNAUTHORIZED,
        loc("未授权", "Unauthorized"),
        loc("带上服务端签发的凭据（Authorization: Bearer <credential>）", "Bring a credential the service issued (Authorization: Bearer <credential>)"),
      );
    }
    if (actor.kind === "session") {
      // A8：nxs_ 长效凭据不出服务端进程，HTTP 面一律不认。模型手边只有
      // 轮次 capability，工具端点也只认那一份（和主人本人的令牌）。
      c1?.audit?.record({
        actor: `session:${actor.id}`, action: "identity.session_credential_http", objectKind: "route", objectId: pathname,
        result: "denied", authorization: "long_lived_credential_stays_in_service", detail: { method: request.method },
      });
      throw new HttpError(
        ERROR_CODES.AUTH_FORBIDDEN,
        loc("长效会话凭据不能直接调用 API", "A long-lived session credential can't call the API directly"),
        loc("工具调用走本轮的工具桥（轮次 capability），长效凭据只留在服务端内部", "Tool calls go through this turn's tool bridge (the per-turn capability); the long-lived credential stays inside the service"),
        { actor: `session:${actor.id}` },
      );
    }
    // C4 服务端再验一道：桥带了 ui-pack 凭据头，身份就从 owner 降成
    // 那个包，按契约能力表判。桥被改、桥被绕过都没用——凭据本身只
    // 带着已确认的那组只读能力。头在但认不出来（过期/包已更新/伪造）
    // 一律 403 并落审计，绝不退回 owner。
    const uiPackCredential = request.headers[UI_PACK_CREDENTIAL_HEADER];
    if (typeof uiPackCredential === "string" && uiPackCredential !== "") {
      // 仅允许主人凭据在宿主桥代发时降级为 ui-pack；工具/团队令牌携带该头不能绕过自身范围检查。
      if (actor.kind !== "owner") {
        c1?.audit?.record({
          actor: `${actor.kind}:${actor.id}`, action: "ui_pack.api_call", objectKind: "route", objectId: pathname,
          result: "denied", authorization: "non_owner_with_ui_pack_header",
          detail: { method: request.method },
        });
        throw new HttpError(
          ERROR_CODES.AUTH_FORBIDDEN,
          loc("非主人凭据不能附带 UI 包凭据头", "Non-owner credentials can't carry the UI pack credential header"),
          loc("工具和团队令牌只允许访问各自授权范围内的端点", "Tool and team tokens may only access endpoints within their own scope"),
        );
      }
      const record = uiPacks?.authenticateCredential(uiPackCredential) ?? null;
      if (record === null) {
        c1?.audit?.record({
          actor: "ui-pack:unknown", action: "ui_pack.api_call", objectKind: "route", objectId: pathname,
          result: "denied", authorization: "invalid_credential",
          detail: { method: request.method },
        });
        throw new HttpError(
          ERROR_CODES.AUTH_FORBIDDEN,
          loc("UI 包凭据无效（可能已过期，或包刚更新过）", "The UI pack credential isn't valid (it may have expired, or the pack just updated)"),
          loc("宿主会重新取一枚；反复出现就去 UI 包管理看这个包的状态", "The host will fetch a fresh one. If this keeps happening, check the pack in UI pack management"),
          { actor: "ui-pack:unknown" },
        );
      }
      const needed = uiPackCapabilityForRequest(request.method, pathname);
      if (needed === null || !record.capabilities.includes(needed)) {
        c1?.audit?.record({
          actor: `ui-pack:${record.packId}`, action: "ui_pack.api_call", objectKind: "route", objectId: pathname,
          result: "denied",
          authorization: needed === null ? "no_capability_unlocks_this" : `missing_capability:${needed}`,
          detail: { method: request.method, capabilities: record.capabilities, generation: record.generation },
        });
        throw new HttpError(
          ERROR_CODES.AUTH_FORBIDDEN,
          needed === null
            ? loc("UI 包调不了这个接口，任何能力都解锁不了它", "UI packs can't call this endpoint; no capability unlocks it")
            : loc(`这个 UI 包没有「${needed}」能力`, `This UI pack doesn't have the "${needed}" capability`),
          loc("建会话、备份、记忆正文、凭据、审批和安装对 UI 包一律关闭；读能力要在清单里声明并经你确认", "Creating sessions, backups, memory text, credentials, approvals, and installs are closed to UI packs. Read capabilities must be declared in the manifest and confirmed by you"),
          { actor: `ui-pack:${record.packId}`, needed_capability: needed },
        );
      }
      (request as { nxcActor?: Actor }).nxcActor = {
        kind: "ui-pack", id: record.packId, capabilities: record.capabilities, generation: record.generation,
      };
      return;
    }
    if (actor.kind === "tool" && !toolActorMayAccess(actor, pathname)) {
      c1?.audit?.record({
        actor: `tool:${actor.credential.session_id}:${actor.credential.turn_id}`, action: "identity.tool_credential_scope", objectKind: "route", objectId: pathname,
        result: "denied", authorization: "turn_capability_tool_endpoints_only", detail: { method: request.method },
      });
      throw new HttpError(
        ERROR_CODES.AUTH_FORBIDDEN,
        loc("轮次工具凭据只能调用工具端点", "A per-turn tool credential can only call tool endpoints"),
        loc("决策审批、备份、事件、会话管理和预算都是用户本人的事，智能体碰不了，也不能自批", "Decision approvals, backups, events, session management, and budgets are yours alone. Agents can't touch them, and they can't approve themselves"),
        { actor: `tool:${actor.id}` },
      );
    }
    if (actor.kind === "team-identity" && !teamIdentityActorMayAccess(actor, request.method, pathname)) {
      c1?.audit?.record({
        actor: `team-identity:${actor.teamId}:${actor.memberId}`, action: "identity.team_credential_scope", objectKind: "route", objectId: pathname,
        result: "denied", authorization: "team_identity_own_team_only", detail: { method: request.method },
      });
      throw new HttpError(
        ERROR_CODES.AUTH_FORBIDDEN,
        loc("团队身份令牌只能访问所属团队的消息与身份元数据", "A team identity token can only send messages and read identity metadata for its own team"),
        loc("跨团队操作、审批、预算、备份和系统设置均只限主人令牌", "Cross-team actions, approvals, budgets, backups, and settings require the owner token"),
        { actor: `team-identity:${actor.teamId}:${actor.memberId}` },
      );
    }
    if (actor.kind === "remote-device" && !remoteDeviceActorMayAccess(actor, request.method, pathname)) {
      c1?.audit?.record({
        actor: `remote-device:${actor.id}`, action: "identity.remote_device_scope", objectKind: "route", objectId: pathname,
        result: "denied", authorization: "remote_device_node_rpc_only", detail: { method: request.method },
      });
      throw new HttpError(
        ERROR_CODES.AUTH_FORBIDDEN,
        loc("远端设备凭据只能访问节点协议接口（/api/v1/node-rpc/*）", "A remote device credential can only access node protocol endpoints (/api/v1/node-rpc/*)"),
        loc("设备配对不授予主人面管理权限，也不授予手机操控任务授权", "Device pairing does not grant owner-plane management access or task-level phone control authorization"),
        { actor: `remote-device:${actor.id}` },
      );
    }
    // 主人面管理接口以外，/api/v1/node-rpc/* 的已鉴权端点只认 remote-device，防止错拿静态主人令牌当远端设备会话。
    if (actor.kind === "owner" && /^\/api\/v1\/node-rpc\/(hello|call|events)$/.test(pathname)) {
      c1?.audit?.record({
        actor: "owner", action: "identity.owner_on_device_rpc", objectKind: "route", objectId: pathname,
        result: "denied", authorization: "remote_device_credential_required", detail: { method: request.method },
      });
      throw new HttpError(
        ERROR_CODES.AUTH_FORBIDDEN,
        loc("节点协议端点仅接受已配对设备凭据（nxd_）", "Node protocol endpoints only accept paired device credentials (nxd_)"),
        loc("管理节点与发起控制请使用 /api/v1/nodes/* 与 /api/v1/phone-control/*", "Use /api/v1/nodes/* and /api/v1/phone-control/* for owner management"),
      );
    }
    (request as { nxcActor?: Actor }).nxcActor = actor;
  });

  app.get("/api/v1/health", async () => ({
    status: "ok" as const,
    api_version: API_VERSION,
    server_version: SERVER_VERSION,
    server_time: new Date().toISOString(),
  }));

  app.get("/api/v1/harnesses", async () => ({
    harnesses: await runtime.listHarnesses(),
  }));

  app.get<{ Params: { id: string } }>("/api/v1/harnesses/:id/models", async (request) =>
    runtime.harnessModels(request.params.id),
  );

  // A9 断路器与预批准转移链。修好了登录不用等冷却，手动闭合；
  // 转移链默认空，登记了才许转，没登记一律停下来等用户。
  app.get("/api/v1/breakers", async () => ({
    breakers: runtime.breakers.list(),
    failover_chains: runtime.breakers.chains(),
  }));
  app.post<{ Params: { key: string } }>("/api/v1/breakers/:key/reset", async (request) => ({
    // Fastify 已对路径参数解码一次，此处直接透传避免二次解码破坏含 % 的键或抛 URIError。
    reset: runtime.breakers.reset(request.params.key),
  }));
  app.put<{ Params: { instanceId: string } }>(
    "/api/v1/breakers/failover-chains/:instanceId",
    async (request) => {
      const body = (request.body ?? {}) as { approved?: unknown };
      const approved = Array.isArray(body.approved)
        ? body.approved.filter((x): x is string => typeof x === "string")
        : [];
      runtime.breakers.setChain(request.params.instanceId, approved);
      return { failover_chains: runtime.breakers.chains() };
    },
  );

  app.get("/api/v1/sessions", async (request) => {
    // 默认只含普通会话；include_mission=1/true 时带上使命内部会话。
    const query = request.query as Record<string, unknown>;
    const all = query["include_mission"] === "1" || query["include_mission"] === "true";
    // D2：默认列表不带归档；archived=1 只看归档，archived=all 全带。
    const projectId = typeof query["project_id"] === "string" ? query["project_id"] : undefined;
    if (all) {
      const archivedParam = query["archived"];
      const wantArchived = archivedParam === "1" || archivedParam === "true";
      const sessions = runtime.listAllSessions().filter((x) => {
        if (projectId !== undefined && x.project_id !== projectId) return false;
        if (archivedParam === "all") return true;
        return wantArchived ? x.archived_at !== null : x.archived_at === null;
      });
      return { sessions };
    }
    if (query["archived"] === "all") {
      return { sessions: runtime.listSessionsIncludingArchived().filter((x) => projectId === undefined || x.project_id === projectId) };
    }
    return { sessions: runtime.listSessions({ archived: query["archived"] === "1" || query["archived"] === "true", ...(projectId ? { projectId } : {}) }) };
  });

  app.post("/api/v1/sessions", async (request, reply) => {
    const body = parseBody(createSessionBodySchema, request.body);
    const session = await runtime.createSession(body);
    return reply.status(201).send({ session });
  });

  app.get<{ Params: { id: string } }>("/api/v1/sessions/:id", async (request) => ({
    session: runtime.getSession(request.params.id),
  }));

  app.patch<{ Params: { id: string } }>("/api/v1/sessions/:id", async (request) => ({
    session: await runtime.patchSession(request.params.id, {
      ...parseBody(patchSessionBodySchema, request.body),
    }),
  }));

  app.post<{ Params: { id: string } }>("/api/v1/sessions/:id/messages", async (request, reply) => {
    const body = parseBody(postMessageBodySchema, request.body);
    // D3：忙就进队列（queue:false 恢复硬拒），附件按探针能力投递。
    const result = await runtime.sendMessage(request.params.id, body.text, {
      ...(body.secret_scan ? { secretScanAllow: body.secret_scan.allow_fingerprints, secretScanRemember: body.secret_scan.remember } : {}),
      ...(body.attachment_ids ? { attachmentIds: body.attachment_ids } : {}),
      ...(body.queue !== undefined ? { queue: body.queue } : {}),
    });
    // B4：直接介入成员会话进收件箱留痕，不绕过团队悄悄发生。
    if (typeof result["turn_id"] === "string") teams?.recordIntervention(request.params.id, body.text, result["turn_id"]);
    return reply.status(202).send(result);
  });

  app.post<{ Params: { id: string } }>("/api/v1/sessions/:id/cancel", async (request, reply) => {
    const result = await runtime.cancel(request.params.id);
    return reply.status(202).send(result);
  });

  // A7 统一审批收件箱。全是主人面端点：轮次工具凭据在鉴权钩子那层
  // 就被拦在工具端点之外，智能体看不到收件箱、更不能自批。
  app.get("/api/v1/approvals", async (request) => {
    const query = approvalListQuerySchema.safeParse(request.query);
    if (!query.success) {
      throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST, loc("查询参数不合法", "Invalid query parameters"), loc("status/kind 取契约里的枚举，limit 取 1..500", "status/kind take the contract's enums, and limit takes 1..500"));
    }
    return { items: runtime.approvals.list(query.data) };
  });

  app.get<{ Params: { id: string } }>("/api/v1/approvals/:id", async (request) => ({
    item: runtime.approvals.getItem(request.params.id),
  }));

  // 第六阶段接缝：单条和批量共用这一条路。以前批量直接调
  // decideBatch 只改镜像状态——使命决策批量批准后决策本身还
  // pending、MCP 批了没启用，攒批处理就是假批准。现在批量逐条
  // 过这里，高风险不进批量批准的规矩保留在批量入口。
  const decideOne = async (
    id: string,
    body: { decision: string; action_hash: string; version: number; reason?: string | null | undefined; modified_input?: Record<string, unknown> | undefined },
    actor: Actor,
  ): Promise<Record<string, unknown>> => {
    // B10：使命决策/增额在收件箱里决定，真调决策状态机（回流、触发、
    // 增额放款都走同一条路），不只改镜像的状态。哈希/版本先在这里验，
    // 批的必须是看见的那一份。modified_input 可带 option_id 和
    // approved_amount_tokens（部分批准）。
    const peek = runtime.approvals.getItem(id);
    if (peek.kind === "mission_decision" || peek.kind === "budget_increase") {
      if (!ct2?.decisions || !peek.mission_id) {
        throw new HttpError(
          ERROR_CODES.INTERNAL_ERROR,
          loc("使命决策依赖未接线或条目缺 mission_id，拒绝只改镜像状态", "Mission decision service isn't wired up or mission_id is missing; refusing to update only the inbox mirror"),
          loc("请到使命页面处理或检查服务端装配", "Handle this on the mission page or check server assembly"),
        );
      }
      if (body.action_hash !== peek.action_hash || body.version !== peek.version) {
        throw new HttpError(ERROR_CODES.APPROVAL_MISMATCH,
          loc("动作哈希或版本对不上，拒绝执行", "The action hash or version doesn't match, so it won't run"),
          loc("刷新收件箱再决定", "Refresh the inbox, then decide"));
      }
      if (peek.status !== "pending") {
        throw new HttpError(ERROR_CODES.APPROVAL_ALREADY_DECIDED,
          loc("这条已经决定过了，不可重放", "This one is already decided and can't be replayed"), null);
      }
      const extra = (body.modified_input ?? {}) as Record<string, unknown>;
      const detail = peek.detail as Record<string, unknown>;
      const result = ct2.decisions.respondDecision(peek.mission_id, peek.id, {
        response: body.decision === "deny" ? "reject" : body.decision === "allow_modified" && extra["modify"] === true ? "modify" : "approve",
        option_id: typeof extra["option_id"] === "string" ? extra["option_id"] : (detail["recommended_option_id"] as string | null) ?? null,
        conditions: body.reason ?? null,
        ...(typeof extra["approved_amount_tokens"] === "number" ? { approved_amount_tokens: extra["approved_amount_tokens"] } : {}),
      }, actor);
      return { item: runtime.approvals.getItem(peek.id), decision: result.decision };
    }
    // 接缝：MCP 批准前核对命令还是申请时那一份。patch 改命令会停用，
    // 但挂着的旧审批还在——不核对的话，批的是旧命令、启用的却是
    // 没人看过的新命令。
    if (peek.kind === "mcp_enable" && body.decision !== "deny" && c1?.store) {
      const action = peek.detail as { extension_id?: string; command?: string; args?: string[]; harness?: string | null };
      const ext = typeof action.extension_id === "string"
        ? c1.store.db.prepare("SELECT config_json, harness FROM managed_extensions WHERE id=?").get(action.extension_id) as { config_json: string; harness: string | null } | undefined
        : undefined;
      let config: { command?: string; args?: string[] } = {};
      if (ext) {
        try {
          config = JSON.parse(ext.config_json) as { command?: string; args?: string[] };
        } catch {
          throw new HttpError(
            ERROR_CODES.APPROVAL_MISMATCH,
            loc("这个 MCP 的配置 JSON 已损坏，无法核对命令", "This MCP extension's config JSON is corrupted, so its command can't be verified"),
            loc("拒绝这条，修复或重建扩展后再申请启用", "Reject this item and fix or recreate the extension before requesting enablement"),
          );
        }
      }
      if (!ext || config.command !== action.command || JSON.stringify(config.args ?? []) !== JSON.stringify(action.args ?? []) || ext.harness !== (action.harness ?? null)) {
        throw new HttpError(ERROR_CODES.APPROVAL_MISMATCH,
          loc("这个 MCP 的命令在申请之后改过，旧审批批不了新命令", "This MCP command changed after the request, so the old approval can't enable the new one"),
          loc("拒绝这条，再从扩展页重新申请启用", "Reject this one and request enabling again from the extensions page"));
      }
    }
    const item = runtime.approvals.decide(id, body as never);
    if (item.kind === "mcp_enable" && item.status === "approved") {
      const extId = (item.detail as Record<string, unknown>)["extension_id"];
      if (typeof extId === "string" && c1?.store) {
        c1.store.db.prepare("UPDATE managed_extensions SET enabled=1, updated_at=? WHERE id=?")
          .run(new Date().toISOString(), extId);
      }
    }
    // 第三阶段接缝：团队条目在收件箱批准不是改个状态就完——真把成员
    // 建出来（含 brief 投递）。执行失败如实抛：收件箱那条已批准、团队
    // 执行记录还 pending，用户能在团队页重试，不会假装人加上了。
    if (item.kind === "team_approval" && item.status === "approved") {
      const teamId = (item.detail as Record<string, unknown>)["team_id"];
      if (typeof teamId !== "string" || teams === undefined) {
        throw new HttpError(ERROR_CODES.INTERNAL_ERROR, loc("团队审批条目缺 team_id 或团队服务没接线", "The team approval item is missing team_id, or the team service isn't wired up"), loc("去团队页处理这条", "Handle this one on the team page"));
      }
      const execution = await teams.resolveApproval(teamId, item.id, true);
      return { item, execution };
    }
    return { item };
  };

  app.post<{ Params: { id: string } }>("/api/v1/approvals/:id/decide", async (request) => {
    const body = parseBody(approvalDecideBodySchema, request.body);
    return decideOne(request.params.id, body, actorOf(request as { nxcActor?: Actor }));
  });

  app.post("/api/v1/approvals/batch-decide", async (request) => {
    const items = parseBody(approvalBatchDecideBodySchema, request.body).items;
    const actor = actorOf(request as { nxcActor?: Actor });
    const results: Array<Record<string, unknown>> = [];
    const executions: Record<string, unknown> = {};
    for (const entry of items) {
      try {
        const peek = runtime.approvals.getItem(entry.id);
        if (entry.decision !== "deny" && (peek.risk === "high" || peek.risk === "critical")) {
          results.push({ id: entry.id, ok: false, error: localized(loc("高风险条目不进批量批准，逐条看清再批", "High-risk items don't go through batch approval; look at each one first")) });
          continue;
        }
        const out = await decideOne(entry.id, entry, actor);
        results.push({ id: entry.id, ok: true, item: out["item"], ...(out["decision"] ? { decision: out["decision"] } : {}) });
        if (out["execution"] !== undefined) executions[entry.id] = out["execution"];
      } catch (error) {
        results.push({ id: entry.id, ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return { results, executions };
  });

  // A7：预设在这家实际意味着什么，界面照着显示，不自己编文案。
  app.get<{ Params: { id: string } }>("/api/v1/harnesses/:id/permission-presets", async (request) => {
    const declaration = permissionDeclaration(request.params.id);
    return {
      harness: request.params.id,
      default_preset: DEFAULT_PERMISSION_PRESET,
      approval_channel: declaration?.channel ?? "none",
      presets: PERMISSION_PRESETS.map((preset) => ({
        preset,
        label: localized(PERMISSION_PRESET_LABELS[preset]),
        degradation: declaration?.presets[preset]?.degradation ?? null,
        unsupported: declaration?.presets[preset]?.unsupported ?? null,
      })),
    };
  });

  app.get("/api/v1/events", async (request) => {
    const query = eventsQuerySchema.safeParse(request.query);
    if (!query.success) {
      throw new HttpError(
        ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc("查询参数不合法", "Invalid query parameters"),
        loc("after_seq >= 0，limit 取 1..1000", "after_seq >= 0, and limit takes 1..1000"),
        { issues: query.error.issues.map((issue) => issue.message) },
      );
    }
    return runtime.eventsPage(query.data.after_seq, query.data.limit, query.data.session_id, {
      ...(query.data.before_seq !== undefined ? { beforeSeq: query.data.before_seq } : {}),
      ...(query.data.tail !== undefined ? { tail: query.data.tail } : {}),
    });
  });

  if (install) registerInstallRoutes(app, install);
  if (backup) registerBackupRoutes(app, backup);
  if (teams) registerTeamRoutes(app, teams, c1?.audit);
  if (m4?.profiles) registerProfileRoutes(app, m4.profiles);
  if (m4?.dispatch) registerDispatchRoutes(app, m4.dispatch);
  if (m4?.budget) registerBudgetRoutes(app, m4.budget, c1?.store);
  if (m4?.isolation) registerIsolationRoutes(app, m4.isolation);
  if (missions) registerMissionRoutes(app, missions, ct2);
  if (nxm?.memory) {
    registerMemoryRoutes(app, nxm.memory, nxm.scopeBinder, c1?.toolBridge, c1?.store);
    registerInjectionRoutes(app, runtime, nxm.memory);
    if (c1?.store !== undefined) {
      registerSessionPrivacyRoutes(app, runtime, nxm.memory, c1.store, c1.identity, c1.toolBridge);
    }
  }
  if (nxm?.freshEyes) registerFreshEyesRoutes(app, nxm.freshEyes);
  if (nxm?.automation) registerMemoryAutomationRoutes(app, nxm.automation);
  if (nxm?.takeover && nxm.canary && nxm.dataDir) {
    registerMemoryTakeoverRoutes(app, runtime, nxm.takeover, nxm.canary, nxm.dataDir);
  }
  if (ct4?.agents) registerAgentRoutes(app, ct4.agents, ct6?.inheritance, ct2?.entrance);
  if (uiPacks) registerUiPackRoutes(app, uiPacks);
  if (c1?.store !== undefined && c1.security !== undefined) registerSecurityRoutes(app, c1.store, runtime, c1.security);
  if (ct5?.notifications) registerNotificationRoutes(app, ct5.notifications);
  // CT6：自我改进提案（四层，仅提案与人工审批）与使命洞察。
  if (ct6?.improvements) registerImprovementRoutes(app, ct6.improvements);
  if (ct6?.insights) registerInsightRoutes(app, ct6.insights);
}

/**
 * CT6：自我改进提案端点（D-035：skill/workflow/plugin/system 仅提案与人工审批，不自动应用）。
 * 全部在 /api/ 下，受 Bearer 钩子保护；错误由 HttpError 冒泡。
 */
function registerImprovementRoutes(
  app: FastifyInstance,
  improvements: ImprovementProposalService,
): void {
  app.post("/api/v1/improvement-proposals", async (request, reply) => {
    const body = parseBody(createImprovementProposalBodySchema, request.body);
    const proposal = improvements.create(body);
    return reply.status(201).send(improvementProposalResponseSchema.parse({ proposal }));
  });

  app.get("/api/v1/improvement-proposals", async (request) => {
    const parsed = improvementProposalListQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) {
      throw new HttpError(
        ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc("查询参数不合法", "Invalid query parameters"),
        loc("status 取提案状态枚举，layer 取提案层级枚举，mission_id 非空，limit 取 1..200", "status takes the proposal-status enum, layer takes the proposal-layer enum, mission_id is non-empty, and limit takes 1..200"),
        { issues: parsed.error.issues.map((issue) => issue.message) },
      );
    }
    return improvementProposalListResponseSchema.parse({
      proposals: improvements.list(parsed.data),
    });
  });

  app.post<{ Params: { proposalId: string } }>(
    "/api/v1/improvement-proposals/:proposalId/respond",
    async (request) => {
      const body = parseBody(respondImprovementProposalBodySchema, request.body);
      return improvementProposalResponseSchema.parse({
        proposal: improvements.respond(request.params.proposalId, body),
      });
    },
  );
}

/** CT6：使命洞察端点（周期/任务/预算/记忆/审查/决策摘要；使命不存在 404）。 */
function registerInsightRoutes(app: FastifyInstance, insights: InsightsService): void {
  app.get<{ Params: { id: string } }>("/api/v1/missions/:id/insights", async (request) =>
    missionInsightsResponseSchema.parse({ insights: insights.get(request.params.id) }),
  );
}

/**
 * CT5：软件内通知中心端点（D-046 ①）；全部在 /api/ 下，受 Bearer 钩子保护。
 * 列表/单条已读/全部已读；错误由 HttpError 冒泡（NOTIFICATION_NOT_FOUND → 404）。
 */
function registerNotificationRoutes(app: FastifyInstance, notifications: NotificationService): void {
  app.get("/api/v1/notifications", async (request) => {
    const parsed = notificationListQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw new HttpError(
        ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc("查询参数不合法", "Invalid query parameters"),
        loc("unread 取 1/0/true/false，mission_id 非空，kind 可按精确或前缀过滤，limit 取 1..200", "unread takes 1/0/true/false, mission_id is non-empty, kind filters by exact value or prefix, and limit takes 1..200"),
        { issues: parsed.error.issues.map((issue) => issue.message) },
      );
    }
    return notifications.list(parsed.data);
  });

  app.post<{ Params: { id: string } }>("/api/v1/notifications/:id/read", async (request) =>
    notificationReadResponseSchema.parse({ notification: notifications.markRead(request.params.id) }),
  );

  app.post("/api/v1/notifications/read-all", async () =>
    notificationReadAllResponseSchema.parse(notifications.markAllRead()),
  );
}

/** CT1 使命生命周期端点（docs/CT1_SPEC.md §5.1）；全部在 /api/ 下，受 Bearer 钩子保护。 */
function registerMissionRoutes(
  app: FastifyInstance,
  missions: MissionService,
  ct2?: { decisions?: DecisionService; budget?: MissionBudgetService; entrance?: MissionEntranceService },
): void {
  app.post("/api/v1/missions", async (request, reply) => {
    const body = parseBody(createMissionBodySchema, request.body);
    // B11：带 lead/预算就真接线（绑会话本人、建团队、预算进池）。
    const detail = ct2?.entrance ? await ct2.entrance.createMission(body) : missions.createMission(body);
    return reply.status(201).send(detail);
  });

  // B11 intake：对话追问建契约。表单是对话结果的可编辑视图。
  const entrance = (): MissionEntranceService => {
    if (ct2?.entrance === undefined) throw new Error("使命入口服务未接线");
    return ct2.entrance;
  };
  app.post("/api/v1/mission-intakes", async (request, reply) =>
    reply.status(201).send({ intake: await entrance().startIntake(parseBody(createMissionIntakeBodySchema, request.body)) }));
  app.get("/api/v1/mission-intakes", async () => ({ intakes: entrance().listIntakes() }));
  app.get<{ Params: { id: string } }>("/api/v1/mission-intakes/:id", async (request) => ({ intake: entrance().getIntake(request.params.id) }));
  app.post<{ Params: { id: string } }>("/api/v1/mission-intakes/:id/answer", async (request) => ({
    intake: await entrance().answerIntake(request.params.id, parseBody(answerMissionIntakeBodySchema, request.body).text),
  }));
  app.post<{ Params: { id: string } }>("/api/v1/mission-intakes/:id/confirm", async (request, reply) =>
    reply.status(201).send(await entrance().confirmIntake(request.params.id, parseBody(confirmMissionIntakeBodySchema, request.body ?? {}))));
  app.post<{ Params: { id: string } }>("/api/v1/mission-intakes/:id/abandon", async (request) => ({ intake: entrance().abandonIntake(request.params.id) }));

  // B12 反馈：周期在跑时只入队，下一周期真读到。
  app.post<{ Params: { id: string } }>("/api/v1/missions/:id/feedback", async (request, reply) =>
    reply.status(201).send(entrance().addFeedback(request.params.id, parseBody(createMissionFeedbackBodySchema, request.body))));
  app.get<{ Params: { id: string } }>("/api/v1/missions/:id/feedback", async (request) => ({
    feedback: entrance().listFeedback(request.params.id),
  }));

  app.get("/api/v1/missions", async (request) => {
    // schema 是 strict：只取已知字段，忽略其它 query 参数。
    const raw = (request.query ?? {}) as Record<string, unknown>;
    const query = missionListQuerySchema.safeParse({ status: raw["status"], limit: raw["limit"] });
    if (!query.success) {
      throw new HttpError(
        ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc("查询参数不合法", "Invalid query parameters"),
        loc("status 取使命状态枚举，limit 取 1..200", "status takes the mission-status enum, and limit takes 1..200"),
        { issues: query.error.issues.map((issue) => issue.message) },
      );
    }
    const opts: { status?: NonNullable<(typeof query.data)["status"]>; limit?: number } = {
      limit: query.data.limit,
    };
    if (query.data.status !== undefined) opts.status = query.data.status;
    return { missions: missions.listMissions(opts) };
  });

  app.get<{ Params: { id: string } }>("/api/v1/missions/:id", async (request) =>
    missions.getDetail(request.params.id),
  );

  app.patch<{ Params: { id: string } }>("/api/v1/missions/:id/contract", async (request) => {
    const body = parseBody(patchMissionContractBodySchema, request.body);
    return missions.patchContract(request.params.id, body);
  });

  app.post<{ Params: { id: string } }>("/api/v1/missions/:id/start", async (request) => {
    const body = parseBody(missionActionBodySchema, request.body ?? {});
    return missions.start(request.params.id, body);
  });

  app.post<{ Params: { id: string } }>("/api/v1/missions/:id/wake", async (request, reply) => {
    const body = parseBody(wakeMissionBodySchema, request.body ?? {});
    return reply.status(202).send(missions.wake(request.params.id, body));
  });

  app.post<{ Params: { id: string } }>("/api/v1/missions/:id/pause", async (request) => {
    const body = parseBody(missionActionBodySchema, request.body ?? {});
    return missions.pause(request.params.id, body);
  });

  app.post<{ Params: { id: string } }>("/api/v1/missions/:id/resume", async (request) => {
    const body = parseBody(missionActionBodySchema, request.body ?? {});
    return missions.resume(request.params.id, body);
  });

  app.post<{ Params: { id: string } }>("/api/v1/missions/:id/stop", async (request) => {
    const body = parseBody(missionActionBodySchema, request.body ?? {});
    return missions.stop(request.params.id, body);
  });

  app.get<{ Params: { id: string } }>("/api/v1/missions/:id/events", async (request) => {
    const raw = (request.query ?? {}) as Record<string, unknown>;
    const query = missionEventsQuerySchema.safeParse({
      after_seq: raw["after_seq"],
      before_seq: raw["before_seq"],
      tail: raw["tail"],
      limit: raw["limit"],
    });
    if (!query.success) {
      throw new HttpError(
        ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc("查询参数不合法", "Invalid query parameters"),
        loc("after_seq >= 0，limit 取 1..500", "after_seq >= 0, and limit takes 1..500"),
        { issues: query.error.issues.map((issue) => issue.message) },
      );
    }
    return missions.listEvents(request.params.id, query.data);
  });

  // ── CT2 策略引擎 / 决策中心（docs/CT2_SPEC.md §2、§3） ──────────────
  // createApp 一定会注入 decisions；缺失时按 500 处理（防御）。
  const requireDecisions = (): DecisionService => {
    const decisions = ct2?.decisions;
    if (decisions === undefined) throw new Error("决策服务未接线（ct2.decisions 缺失）");
    return decisions;
  };

  app.get<{ Params: { id: string } }>("/api/v1/missions/:id/policy", async (request) => missions!.getPolicy(request.params.id));

  app.put<{ Params: { id: string } }>("/api/v1/missions/:id/policy/overrides", async (request) => {
    const body = (request.body ?? {}) as { overrides?: Record<string, string | null> };
    return missions!.setPolicyOverrides(request.params.id, body.overrides ?? {});
  });

  app.post<{ Params: { id: string } }>(
    "/api/v1/missions/:id/policy/evaluate",
    async (request) => {
      const body = parseBody(policyEvaluationRequestSchema, request.body);
      if (body.mission_id !== request.params.id) {
        throw new HttpError(
          ERROR_CODES.VALIDATION_INVALID_REQUEST,
          loc("mission_id 与路径不一致", "mission_id doesn't match the path"),
          null,
        );
      }
      const verdict = requireDecisions().evaluateForMission(request.params.id, body);
      return { verdict };
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/v1/missions/:id/decisions",
    async (request, reply) => {
      const body = parseBody(createDecisionBodySchema, request.body);
      const decision = requireDecisions().createDecision(request.params.id, body);
      return reply.status(201).send({ decision });
    },
  );

  app.get<{ Params: { id: string } }>(
    "/api/v1/missions/:id/decisions",
    async (request) => {
      const raw = (request.query ?? {}) as Record<string, unknown>;
      const parsed = decisionListQuerySchema.safeParse({ status: raw["status"] });
      if (!parsed.success) {
        throw new HttpError(
          ERROR_CODES.VALIDATION_INVALID_REQUEST,
          loc("查询参数不合法", "Invalid query parameters"),
          loc("status 取决策状态枚举", "status takes the decision-status enum"),
          { issues: parsed.error.issues.map((issue) => issue.message) },
        );
      }
      return { decisions: requireDecisions().listDecisions(request.params.id, parsed.data) };
    },
  );

  app.post<{ Params: { id: string; decisionId: string } }>(
    "/api/v1/missions/:id/decisions/:decisionId/respond",
    async (request) => {
      const body = parseBody(decisionRespondBodySchema, request.body);
      return requireDecisions().respondDecision(
        request.params.id,
        request.params.decisionId,
        body,
        actorOf(request as { nxcActor?: Actor }),
      );
    },
  );

  // ── CT2 使命预算池（docs/CT2_SPEC.md §4.5） ──────────────────────────
  // createApp 一定会注入 budget；缺失时按 500 处理（防御）。
  const requireBudget = (): MissionBudgetService => {
    const budget = ct2?.budget;
    if (budget === undefined) throw new Error("预算服务未接线（ct2.budget 缺失）");
    return budget;
  };

  app.get<{ Params: { id: string } }>("/api/v1/missions/:id/budget", async (request) =>
    requireBudget().getView(request.params.id),
  );

  app.patch<{ Params: { id: string } }>("/api/v1/missions/:id/budget", async (request) => {
    const body = parseBody(patchMissionBudgetBodySchema, request.body);
    return requireBudget().patchConfig(request.params.id, body);
  });

  app.post<{ Params: { id: string } }>(
    "/api/v1/missions/:id/budget/increase",
    async (request, reply) => {
      const body = parseBody(budgetIncreaseRequestBodySchema, request.body);
      const decision = requireBudget().requestIncrease(request.params.id, body);
      return reply.status(201).send({ decision });
    },
  );
}

/** M4 隔离端点；错误一律由 HttpError 冒泡（TEAM_NOT_FOUND / TEAM_TASK_NOT_FOUND → 404）。 */
function registerIsolationRoutes(app: FastifyInstance, isolation: IsolationService): void {
  app.get<{ Params: { id: string; tid: string } }>(
    "/api/v1/teams/:id/tasks/:tid/isolations",
    async (request) => ({
      isolations: isolation.listIsolations(request.params.id, request.params.tid),
    }),
  );

  app.post<{ Params: { id: string; tid: string } }>(
    "/api/v1/teams/:id/tasks/:tid/merge",
    async (request) => {
      const body = parseBody(mergeIsolationBodySchema, request.body);
      return isolation.mergeIsolation(request.params.id, request.params.tid, body);
    },
  );

  app.post<{ Params: { id: string; tid: string } }>(
    "/api/v1/teams/:id/tasks/:tid/rollback",
    async (request) => {
      const body = parseBody(rollbackIsolationBodySchema, request.body);
      return isolation.rollbackIsolation(request.params.id, request.params.tid, body);
    },
  );
  // B6 diff 查看器：审查成员改动不用跳去外部 Git 工具。
  app.get<{ Params: { id: string; tid: string }; Querystring: { isolation_id?: string } }>(
    "/api/v1/teams/:id/tasks/:tid/diff",
    async (request) => isolation.diffOf(request.params.id, request.params.tid, request.query.isolation_id),
  );
  // B7 验收账本：每条检查的真退出码和输出。
  app.get<{ Params: { id: string; tid: string } }>(
    "/api/v1/teams/:id/tasks/:tid/acceptance",
    async (request) => ({ runs: isolation.acceptanceRuns(request.params.id, request.params.tid) }),
  );
  // B6 交接信封：可预览、判断部分可编辑、可存档。
  app.get<{ Params: { id: string; tid: string } }>(
    "/api/v1/teams/:id/tasks/:tid/handoffs",
    async (request) => ({ handoffs: isolation.handoffs(request.params.id, request.params.tid) }),
  );
  app.patch<{ Params: { id: string; tid: string; hid: string } }>(
    "/api/v1/teams/:id/tasks/:tid/handoffs/:hid",
    async (request) => ({
      handoff: isolation.patchHandoffById(
        request.params.id, request.params.tid, request.params.hid,
        parseBody(patchHandoffBodySchema, request.body) as Record<string, unknown>,
      ),
    }),
  );
}

/** M4 预算端点；错误一律由 HttpError 冒泡（TEAM_NOT_FOUND / TEAM_MEMBER_NOT_FOUND → 404）。 */
function registerBudgetRoutes(app: FastifyInstance, budget: BudgetService, store?: Store): void {
  app.get<{ Params: { id: string } }>("/api/v1/teams/:id/budget", async (request) => ({
    budget: budget.getStatus(request.params.id),
  }));

  app.patch<{ Params: { id: string } }>("/api/v1/teams/:id/budget", async (request) => {
    const body = parseBody(patchTeamBudgetBodySchema, request.body);
    return { budget: budget.patch(request.params.id, body) };
  });

  app.get<{ Params: { id: string } }>(
    "/api/v1/teams/:id/budget/reservations",
    async (request) => {
      const query = budgetReservationsQuerySchema.safeParse(request.query);
      if (!query.success) {
        throw new HttpError(
          ERROR_CODES.VALIDATION_INVALID_REQUEST,
          loc("查询参数不合法", "Invalid query parameters"),
          loc("status 取 reserved/settled/released，limit 取 1..500", "status takes reserved/settled/released, and limit takes 1..500"),
          { issues: query.error.issues.map((issue) => issue.message) },
        );
      }
      const opts: { status?: string; limit?: number } = { limit: query.data.limit };
      if (query.data.status !== undefined) opts.status = query.data.status;
      return { reservations: budget.listReservations(request.params.id, opts) };
    },
  );

  // B2/B3 全局账本与全局池。账本是只读视图；全局池配置是用户的事，
  // 会话凭据在鉴权钩子就被挡在这些路径之外了。
  if (store !== undefined) {
    app.get("/api/v1/budget/ledger", async (request) => {
      const query = request.query as { from?: string; to?: string };
      return ledgerSummary(store, {
        ...(query.from ? { from: query.from } : {}),
        ...(query.to ? { to: query.to } : {}),
      });
    });
    app.get("/api/v1/budget/receipts", async (request) => {
      const query = request.query as Record<string, string | undefined>;
      const limit = Math.min(500, Math.max(1, Number(query["limit"] ?? "100") || 100));
      const rows = listReceipts(store, {
        ...(query["status"] ? { status: query["status"] } : {}),
        ...(query["entry"] ? { entry: query["entry"] } : {}),
        ...(query["mission_id"] ? { missionId: query["mission_id"] } : {}),
        ...(query["team_id"] ? { teamId: query["team_id"] } : {}),
        ...(query["session_id"] ? { sessionId: query["session_id"] } : {}),
        limit,
      });
      return { receipts: receiptViews(store, rows) };
    });
    app.patch("/api/v1/budget/global-pool", async (request) => {
      const body = parseBody(patchGlobalBudgetBodySchema, request.body);
      const ts = new Date().toISOString();
      let pool = store.listResourcePools({ scope: "global" }).find((x) => x.metric === "tokens");
      if (pool === undefined) {
        const id = "global-tokens-pool";
        store.insertResourcePool({
          id,
          scope: "global",
          mission_id: null,
          name: "全局预算池",
          metric: "tokens",
          hard_limit: body.hard_limit_tokens ?? null,
          period: body.period ?? "none",
          reset_at: null,
          created_at: ts,
          updated_at: ts,
        });
        pool = store.getResourcePool(id);
      } else {
        store.updateResourcePool(pool.id, {
          hard_limit: body.hard_limit_tokens !== undefined ? body.hard_limit_tokens : pool.hard_limit,
          period: body.period ?? pool.period,
          updated_at: ts,
        });
        pool = store.getResourcePool(pool.id);
      }
      if (body.interactive_reserve_tokens !== undefined) {
        setGlobalInteractiveReserve(store, body.interactive_reserve_tokens, ts);
      }
      return {
        pool,
        interactive_reserve_tokens: Number(
          store.getKv("budget.global_interactive_reserve_tokens") ?? "0",
        ),
      };
    });
  }
}

/** M4 派单端点；错误一律由 HttpError 冒泡（TEAM_NOT_FOUND / TEAM_TASK_NOT_FOUND → 404）。 */
function registerDispatchRoutes(app: FastifyInstance, dispatch: DispatchService): void {
  app.post("/api/v1/dispatch/recommend", async (request) => {
    const body = parseBody(dispatchRecommendBodySchema, request.body);
    return { decision: await dispatch.recommend(body) };
  });

  // 9.2：可编辑模型/harness 分工规则 CRUD 与 dry-run 匹配。
  app.get("/api/v1/dispatch/rules", async () => ({ rules: dispatch.listRules() }));

  app.get<{ Params: { ruleId: string } }>("/api/v1/dispatch/rules/:ruleId", async (request) => ({
    rule: dispatch.getRule(request.params.ruleId),
  }));

  app.post("/api/v1/dispatch/rules", async (request, reply) => {
    const body = parseBody(createDispatchRuleBodySchema, request.body);
    return reply.status(201).send({ rule: dispatch.createRule(body) });
  });

  app.patch<{ Params: { ruleId: string } }>("/api/v1/dispatch/rules/:ruleId", async (request) => {
    const body = parseBody(patchDispatchRuleBodySchema, request.body);
    return { rule: dispatch.patchRule(request.params.ruleId, body) };
  });

  app.delete<{ Params: { ruleId: string } }>("/api/v1/dispatch/rules/:ruleId", async (request) => {
    dispatch.deleteRule(request.params.ruleId);
    return { deleted: true };
  });

  app.post("/api/v1/dispatch/rules/match", async (request) => {
    const body = parseBody(matchDispatchRuleBodySchema, request.body ?? {});
    return {
      matched_rule: dispatch.matchRule({
        taskKind: body.task_kind ?? null,
        paths: body.paths,
      }),
    };
  });

  app.get<{ Params: { id: string } }>("/api/v1/teams/:id/policy", async (request) => ({
    policy: dispatch.getPolicy(request.params.id),
  }));

  app.patch<{ Params: { id: string } }>("/api/v1/teams/:id/policy", async (request) => {
    const body = parseBody(patchTeamPolicyBodySchema, request.body);
    return { policy: dispatch.patchPolicy(request.params.id, body) };
  });

  app.post<{ Params: { id: string; tid: string } }>(
    "/api/v1/teams/:id/tasks/:tid/reassign",
    async (request) => {
      const body = parseBody(reassignTeamTaskBodySchema, request.body);
      return dispatch.reassignTask(request.params.id, request.params.tid, body);
    },
  );
}

/** M4 能力画像端点；错误一律由 HttpError 冒泡（PROFILE_NOT_FOUND → 404）。 */
function registerProfileRoutes(app: FastifyInstance, profiles: ProfileService): void {
  app.get("/api/v1/profiles", async (request) => {
    const query = (request.query ?? {}) as { harness_id?: unknown; include_observed?: unknown };
    const harnessId = typeof query.harness_id === "string" && query.harness_id !== "" ? query.harness_id : undefined;
    const rawInclude = query.include_observed;
    const includeObserved = !(rawInclude === "0" || rawInclude === "false");
    return { profiles: profiles.listProfiles({ harnessId, includeObserved }) };
  });

  app.post("/api/v1/profiles", async (request, reply) => {
    const body = parseBody(createProfileBodySchema, request.body);
    return reply.status(201).send({ profile: profiles.createProfile(body) });
  });

  app.patch<{ Params: { id: string } }>("/api/v1/profiles/:id", async (request) => {
    const body = parseBody(patchProfileBodySchema, request.body);
    return { profile: profiles.patchProfile(request.params.id, body) };
  });

  app.post<{ Params: { id: string } }>("/api/v1/profiles/:id/reset", async (request) => ({
    profile: profiles.resetProfile(request.params.id),
  }));
}

/** 团队运行时 20 个端点（规格 docs/TEAM_RUNTIME_SPEC.md §5）；错误一律由 HttpError 冒泡。 */
function registerTeamRoutes(app: FastifyInstance, teams: TeamService, audit?: SecurityAudit): void {
  app.post("/api/v1/teams", async (request, reply) => {
    const body = parseBody(createTeamBodySchema, request.body);
    const created = await teams.createTeam(body);
    return reply.status(201).send(created);
  });

  app.get("/api/v1/teams", async (request) => {
    const parent = (request.query as { parent_session_id?: unknown }).parent_session_id;
    if (typeof parent === "string" && parent !== "") return { teams: teams.listTeams(parent) };
    return { teams: teams.listTeams() };
  });

  app.get<{ Params: { id: string } }>("/api/v1/teams/:id", async (request) =>
    teams.getTeamDetail(request.params.id),
  );

  app.post<{ Params: { id: string } }>("/api/v1/teams/:id/pause", async (request) => ({
    team: await teams.pauseTeam(request.params.id),
  }));

  app.post<{ Params: { id: string } }>("/api/v1/teams/:id/resume", async (request) => ({
    team: teams.resumeTeam(request.params.id),
  }));

  app.post<{ Params: { id: string } }>("/api/v1/teams/:id/archive", async (request) => ({
    team: await teams.archiveTeam(request.params.id),
  }));

  app.post<{ Params: { id: string } }>("/api/v1/teams/:id/members", async (request, reply) => {
    const body = parseBody(addTeamMemberBodySchema, request.body);
    const member = await teams.addMember(request.params.id, body);
    return reply.status(201).send({ member });
  });

  app.patch<{ Params: { id: string; mid: string } }>(
    "/api/v1/teams/:id/members/:mid",
    async (request) => {
      const body = parseBody(patchTeamMemberBodySchema, request.body);
      return { member: await teams.patchMember(request.params.id, request.params.mid, body) };
    },
  );

  app.post<{ Params: { id: string; mid: string } }>(
    "/api/v1/teams/:id/members/:mid/pause",
    async (request) => ({
      member: await teams.pauseMember(request.params.id, request.params.mid),
    }),
  );

  app.post<{ Params: { id: string; mid: string } }>(
    "/api/v1/teams/:id/members/:mid/resume",
    async (request) => ({
      member: teams.resumeMember(request.params.id, request.params.mid),
    }),
  );

  app.post<{ Params: { id: string; mid: string } }>(
    "/api/v1/teams/:id/members/:mid/reset",
    async (request) => ({
      member: teams.resetMember(request.params.id, request.params.mid),
    }),
  );

  app.get<{ Params: { id: string; mid: string } }>(
    "/api/v1/teams/:id/members/:mid/inbox",
    async (request) => {
      const status = (request.query as { status?: unknown }).status;
      if (status === undefined) return teams.getInbox(request.params.id, request.params.mid);
      if (typeof status !== "string" || !(TEAM_DELIVERY_STATUSES as readonly string[]).includes(status)) {
        throw new HttpError(
          ERROR_CODES.VALIDATION_INVALID_REQUEST,
          loc("status 查询参数不合法", "Invalid status query parameter"),
          loc("可选值：pending/claimed/delivered/quarantined/failed", "Possible values: pending/claimed/delivered/quarantined/failed"),
        );
      }
      return teams.getInbox(request.params.id, request.params.mid, {
        status: status as TeamDeliveryStatus,
      });
    },
  );

  app.post<{ Params: { id: string; mid: string } }>(
    "/api/v1/teams/:id/members/:mid/inbox/repair",
    async (request) => teams.repairInbox(request.params.id, request.params.mid),
  );

  app.post<{ Params: { id: string } }>("/api/v1/teams/:id/tasks", async (request, reply) => {
    const body = parseBody(createTeamTaskBodySchema, request.body);
    const task = teams.createTask(request.params.id, body);
    return reply.status(201).send({ task });
  });

  app.get<{ Params: { id: string } }>("/api/v1/teams/:id/tasks", async (request) => ({
    tasks: teams.listTasks(request.params.id),
  }));

  app.patch<{ Params: { id: string; tid: string } }>(
    "/api/v1/teams/:id/tasks/:tid",
    async (request) => {
      const body = parseBody(patchTeamTaskBodySchema, request.body);
      return { task: teams.updateTask(request.params.id, request.params.tid, body) };
    },
  );

  app.post<{ Params: { id: string; tid: string } }>(
    "/api/v1/teams/:id/tasks/:tid/cancel",
    async (request) => ({
      task: await teams.cancelTask(request.params.id, request.params.tid),
    }),
  );

  app.get<{ Params: { id: string; tid: string } }>(
    "/api/v1/teams/:id/tasks/:tid/attempts",
    async (request) => ({
      attempts: teams.listAttempts(request.params.id, request.params.tid),
    }),
  );

  app.post<{ Params: { id: string } }>("/api/v1/teams/:id/messages", async (request, reply) => {
    const body = parseBody(sendTeamMessageBodySchema, request.body);
    const actor = (request as { nxcActor?: Actor }).nxcActor;
    if (actor?.kind === "team-identity") {
      if (actor.teamId !== request.params.id || body.from_member_id !== actor.memberId) {
        audit?.record({
          actor: `team-identity:${actor.teamId}:${actor.memberId}`, action: "team.message.spoof_denied", objectKind: "team", objectId: request.params.id,
          result: "denied", authorization: "sender_must_match_token", detail: { claimed_from: body.from_member_id },
        });
        throw new HttpError(
          ERROR_CODES.AUTH_FORBIDDEN,
          loc("团队身份令牌不能冒充其他成员发消息", "A team identity token can't send messages as another member"),
          loc("from_member_id 必须和令牌所属成员一致", "from_member_id must match the member this token was issued to"),
        );
      }
      if (body.kind === "broadcast" && !actor.scopes.includes("team:broadcast")) {
        audit?.record({
          actor: `team-identity:${actor.teamId}:${actor.memberId}`, action: "team.message.broadcast_denied", objectKind: "team", objectId: request.params.id,
          result: "denied", authorization: "missing_scope:team:broadcast", detail: { role: actor.role },
        });
        throw new HttpError(
          ERROR_CODES.AUTH_FORBIDDEN,
          loc("该团队身份没有广播权限（team:broadcast）", "This team identity lacks the broadcast scope (team:broadcast)"),
          loc("只有 lead 身份默认带广播权限", "Only lead identities include the broadcast scope by default"),
        );
      }
    }
    const result = teams.sendMessage(request.params.id, body);
    return reply.status(result.deduped ? 200 : 201).send(result);
  });

  // 8.6：NexusCore 自签发团队身份元数据、轮换（明文仅回一次）与消息核验。
  app.get<{ Params: { id: string } }>("/api/v1/teams/:id/identity", async (request) => ({
    identities: teams.listTeamIdentities(request.params.id),
  }));

  app.post<{ Params: { id: string } }>("/api/v1/teams/:id/identity/rotate", async (request) => {
    const body = parseBody(rotateTeamIdentityBodySchema, request.body ?? {}) as { member_id?: string };
    return teams.rotateTeamIdentity(request.params.id, body.member_id);
  });

  app.get<{ Params: { id: string; mid: string } }>("/api/v1/teams/:id/messages/:mid/verify", async (request) =>
    teams.verifyMessageIdentity(request.params.id, request.params.mid),
  );

  // B4/B5：设置、裁决、收尾、成员出口、审批（主人面；智能体碰不到批准）。
  app.patch<{ Params: { id: string } }>("/api/v1/teams/:id", async (request) => ({
    team: teams.patchTeam(request.params.id, parseBody(patchTeamBodySchema, request.body)),
  }));

  app.post<{ Params: { id: string } }>("/api/v1/teams/:id/complete", async (request) =>
    teams.completeTeam(
      request.params.id,
      parseBody(completeTeamBodySchema, request.body ?? {}),
    ),
  );

  app.post<{ Params: { id: string; tid: string } }>(
    "/api/v1/teams/:id/tasks/:tid/adjudicate",
    async (request) => ({
      task: teams.adjudicateTask(
        request.params.id,
        request.params.tid,
        parseBody(adjudicateTeamTaskBodySchema, request.body),
      ),
    }),
  );

  app.post<{ Params: { id: string; mid: string } }>(
    "/api/v1/teams/:id/members/:mid/remove",
    async (request) => ({ member: await teams.removeMember(request.params.id, request.params.mid) }),
  );

  app.post<{ Params: { id: string; mid: string } }>(
    "/api/v1/teams/:id/members/:mid/replace",
    async (request) => {
      const body = parseBody(replaceTeamMemberBodySchema, request.body);
      return teams.replaceMember(request.params.id, request.params.mid, body.member, body.transfer_tasks ?? true);
    },
  );

  app.get<{ Params: { id: string } }>("/api/v1/teams/:id/approvals", async (request) => ({
    approvals: teams.listApprovals(request.params.id),
  }));
  app.get<{ Params: { id: string } }>("/api/v1/teams/:id/acceptance-commands", async (request) => ({
    commands: teams.listAcceptanceCommands(request.params.id),
  }));

  app.post<{ Params: { id: string; aid: string } }>(
    "/api/v1/teams/:id/approvals/:aid/approve",
    async (request) => teams.resolveApproval(request.params.id, request.params.aid, true),
  );

  app.post<{ Params: { id: string; aid: string } }>(
    "/api/v1/teams/:id/approvals/:aid/reject",
    async (request) => teams.resolveApproval(request.params.id, request.params.aid, false),
  );

  app.get<{ Params: { id: string } }>("/api/v1/teams/:id/events", async (request) => {
    const query = teamEventsQuerySchema.safeParse(request.query);
    if (!query.success) {
      throw new HttpError(
        ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc("查询参数不合法", "Invalid query parameters"),
        loc("after_seq >= 0，limit 取 1..1000", "after_seq >= 0, and limit takes 1..1000"),
        { issues: query.error.issues.map((issue) => issue.message) },
      );
    }
    return teams.listEvents(request.params.id, query.data.after_seq, query.data.limit, {
      ...(query.data.before_seq !== undefined ? { beforeSeq: query.data.before_seq } : {}),
      ...(query.data.tail !== undefined ? { tail: query.data.tail } : {}),
    });
  });
}

function registerBackupRoutes(app: FastifyInstance, backup: BackupCenter): void {
  app.get("/api/v1/backup/presets", async () => backup.listPresets());
  app.get("/api/v1/ui-preferences", async () => ({ preferences: backup.uiPreferences() }));
  app.put<{ Params: { name: string }; Body: { value: unknown } }>("/api/v1/ui-preferences/:name", async (request) => {
    backup.setUiPreference(request.params.name, (request.body as { value: unknown } | null)?.value ?? null);
    return { preferences: backup.uiPreferences() };
  });

  app.post("/api/v1/backup/presets", async (request, reply) => {
    const body = parseBody(saveUserPresetBodySchema, request.body);
    const input = { name: body.name, categories: body.categories };
    return reply.status(201).send({
      preset: backup.saveUserPreset(body.id === undefined ? input : { ...input, id: body.id }),
    });
  });

  app.delete<{ Params: { id: string } }>("/api/v1/backup/presets/:id", async (request) => {
    const id = request.params.id;
    const removed = backup.deleteUserPreset(id);
    if (!removed) {
      throw new HttpError(
        ERROR_CODES.BACKUP_NOT_FOUND,
        loc(`找不到备份预设: ${id}`, `Backup preset not found: ${id}`),
        loc("内置预设不可删除，只能删除「我的预设」", "Built-in presets can't be deleted; only your own presets can"),
      );
    }
    return { removed: true };
  });

  app.get("/api/v1/backups", async () => ({ backups: backup.listBackups() }));

  // 静态路径先注册：/backups/import 与 /backups/:id 共存时静态优先。
  app.post("/api/v1/backups/import", async (request, reply) => {
    const body = parseBody(importBackupBodySchema, request.body);
    return reply.status(201).send({ backup: await backup.importBackup(body.path) });
  });

  app.post("/api/v1/backups", async (request, reply) => {
    const body = parseBody(createBackupBodySchema, request.body);
    const job = await backup.createBackupJob(body);
    return reply.status(202).send({ job });
  });

  app.get<{ Params: { id: string } }>("/api/v1/backups/:id", async (request) => ({
    backup: backup.getBackup(request.params.id),
  }));

  app.delete<{ Params: { id: string } }>("/api/v1/backups/:id", async (request) =>
    backup.deleteBackup(request.params.id),
  );

  // 只回文件字节：服务器绝对路径不发给客户端。
  app.get<{ Params: { id: string } }>("/api/v1/backups/:id/export", async (request, reply) => {
    const info = backup.exportInfo(request.params.id);
    const buf = readFileSync(info.filePath);
    return reply
      .header("content-type", "application/octet-stream")
      .header("content-disposition", `attachment; filename="${info.filename}"`)
      .header("content-length", String(buf.length))
      .send(buf);
  });

  // 密码只走请求体：不进 query、不进日志、不进响应。
  app.post<{ Params: { id: string } }>("/api/v1/backups/:id/restore/preview", async (request) => {
    const body = parseBody(restorePreviewBodySchema, request.body);
    return backup.previewRestore(request.params.id, body);
  });

  app.post<{ Params: { id: string } }>("/api/v1/backups/:id/restore", async (request, reply) => {
    const body = parseBody(createRestoreBodySchema, request.body);
    const job = await backup.createRestoreJob(request.params.id, body);
    return reply.status(202).send({ job });
  });

  app.get("/api/v1/backup/jobs", async () => ({ jobs: backup.listJobs() }));

  app.get<{ Params: { id: string } }>("/api/v1/backup/jobs/:id", async (request) => ({
    job: backup.getJob(request.params.id),
  }));
}

function registerInstallRoutes(app: FastifyInstance, install: InstallCenter): void {
  app.get("/api/v1/install/overview", async () => install.overview());

  app.get("/api/v1/onboarding", async () => install.onboarding());

  app.post("/api/v1/onboarding/dismiss", async () => install.dismissOnboarding());

  app.get<{ Params: { harness: string } }>(
    "/api/v1/install/catalog/:harness/versions",
    async (request) => install.versions(request.params.harness),
  );

  app.post("/api/v1/install/jobs", async (request, reply) => {
    const body = parseBody(createInstallJobBodySchema, request.body);
    const job = await install.createJob({
      harness: body.harness,
      version: body.version,
      ...(body.slot_id === undefined ? {} : { slot_id: body.slot_id }),
      ...(body.allow_incompatible === undefined ? {} : { allow_incompatible: body.allow_incompatible }),
      ...(body.allow_unusable === undefined ? {} : { allow_unusable: body.allow_unusable }),
      ...(body.confirm === undefined ? {} : { confirm: body.confirm }),
    });
    return reply.status(202).send({ job });
  });

  app.get("/api/v1/install/jobs", async () => ({ jobs: install.listJobs() }));

  app.get<{ Params: { id: string } }>("/api/v1/install/jobs/:id", async (request) => ({
    job: install.getJob(request.params.id),
  }));

  app.post<{ Params: { id: string } }>("/api/v1/install/jobs/:id/cancel", async (request, reply) => {
    const job = await install.cancel(request.params.id);
    return reply.status(202).send({ job });
  });

  app.get("/api/v1/slots", async (request) => {
    const harness = (request.query as { harness?: unknown }).harness;
    if (typeof harness !== "string" || harness === "") {
      throw new HttpError(
        ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc("缺少 harness 查询参数", "The harness query parameter is missing"),
        loc("带上 ?harness=dsh", "Bring ?harness=dsh"),
      );
    }
    return { slots: install.listSlots(harness) };
  });

  // A10/A11：环境诊断、复扫、手选路径、更新雷达、版本锁定。
  // 复扫就是重新探测一遍（探测本来就不缓存），装完官方版点它就能看到。
  app.get("/api/v1/install/diagnostics", async (request) =>
    install.diagnostics(request.socket?.localPort ?? null),
  );

  app.post("/api/v1/install/rescan", async () => install.overview());

  app.post("/api/v1/install/manual-path", async (request) => {
    const body = parseBody(manualPathBodySchema, request.body);
    return install.manualPath(body);
  });

  app.get("/api/v1/install/updates", async () => ({ updates: await install.updates() }));

  app.post<{ Params: { harness: string; id: string } }>(
    "/api/v1/slots/:harness/:id/lock",
    async (request) => {
      const body = parseBody(slotLockBodySchema, request.body);
      return install.lockSlot(request.params.harness, request.params.id, body.locked);
    },
  );

  app.delete<{ Params: { harness: string; id: string } }>(
    "/api/v1/slots/:harness/:id",
    async (request) => {
      const body = parseBody(deleteSlotBodySchema, request.body);
      return install.deleteSlot(request.params.harness, request.params.id, body.purge === true);
    },
  );
}

function parseBody<T>(
  schema: {
    safeParse: (
      value: unknown,
    ) =>
      | { success: true; data: T }
      | { success: false; error: { issues: { message: string }[] } };
  },
  body: unknown,
): T {
  const parsed = schema.safeParse(body ?? {});
  if (!parsed.success) {
    throw new HttpError(
      ERROR_CODES.VALIDATION_INVALID_REQUEST,
      loc("请求体不合法", "Invalid request body"),
      parsed.error.issues.map((issue) => issue.message).join("；"),
      { issues: parsed.error.issues.map((issue) => issue.message) },
    );
  }
  return parsed.data;
}

/**
 * CT3 NexusMemory HTTP 端点（docs/CT3_SPEC.md §3、§4）；全部在 /api/ 下，受 Bearer 钩子保护。
 * 管理类端点（作用域/授权/条目）一律按 owner 身份调用；统一工具桥按服务端签发的凭据解析 actor。
 */
function registerMemoryRoutes(
  app: FastifyInstance,
  memory: MemoryService,
  scopeBinder?: SessionScopeBinder,
  toolBridge?: ToolBridgeService,
  store?: Store,
): void {
  app.get("/api/v1/memory/scopes", async () => ({ scopes: memory.listScopes({ kind: "owner" }) }));

  app.post("/api/v1/memory/scopes", async (request, reply) => {
    const body = parseBody(createMemoryScopeBodySchema, request.body);
    const scope = memory.createScope({ kind: "owner" }, body);
    return reply.status(201).send({ scope });
  });

  app.post<{ Params: { scopeId: string } }>(
    "/api/v1/memory/scopes/:scopeId/grants",
    async (request, reply) => {
      const body = parseBody(grantMemoryScopeBodySchema, request.body);
      const grant = memory.grantScope({ kind: "owner" }, request.params.scopeId, body);
      return reply.status(201).send({ grant });
    },
  );

  // C7：撤销显式共享（auto 授权归绑定器对账，从这里删会明确报错）。
  app.delete<{ Params: { scopeId: string; principalKind: string; principalId: string } }>(
    "/api/v1/memory/scopes/:scopeId/grants/:principalKind/:principalId",
    async (request) => {
      if (!(MEMORY_SCOPE_PRINCIPAL_KINDS as readonly string[]).includes(request.params.principalKind)) {
        throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST, loc("principal_kind 不合法", "Invalid principal_kind"));
      }
      return memory.revokeScopeGrant(
        { kind: "owner" },
        request.params.scopeId,
        request.params.principalKind,
        request.params.principalId,
      );
    },
  );

  if (scopeBinder !== undefined) {
    // C7：会话当前绑定了哪些作用域、为什么（界面和排障用；owner 端点）。
    app.get<{ Params: { id: string } }>("/api/v1/sessions/:id/memory-binding", async (request) => {
      const binding = scopeBinder.bindSession(request.params.id);
      if (binding === null) {
        throw new HttpError(ERROR_CODES.SESSION_NOT_FOUND, loc("会话不存在", "Session doesn't exist"), loc("检查会话 id", "Check the session id"));
      }
      return { binding };
    });

    // C7/S3-10：把工作区显式关联到已有项目（认不出来的 worktree 走这里）。
    app.post("/api/v1/memory/projects/link", async (request) => {
      const body = parseBody(linkWorkspaceProjectBodySchema, request.body);
      return { project: scopeBinder.linkWorkspaceToProject(body) };
    });
  }

  app.get<{ Params: { scopeId: string } }>(
    "/api/v1/memory/scopes/:scopeId/index",
    async (request) => {
      const raw = (request.query ?? {}) as Record<string, unknown>;
      let maxTokens: number | undefined;
      if (raw["max_tokens"] !== undefined) {
        const parsed = Number(raw["max_tokens"]);
        if (!Number.isInteger(parsed) || parsed < 100 || parsed > 8000) {
          throw new HttpError(
            ERROR_CODES.VALIDATION_INVALID_REQUEST,
            loc("max_tokens 不合法", "Invalid max_tokens"),
            loc("max_tokens 取 100..8000 的整数", "max_tokens takes an integer from 100 to 8000"),
          );
        }
        maxTokens = parsed;
      }
      return memory.index(
        { kind: "owner" },
        request.params.scopeId,
        maxTokens !== undefined ? { maxTokens } : undefined,
      );
    },
  );

  app.post<{ Params: { scopeId: string } }>(
    "/api/v1/memory/scopes/:scopeId/entries",
    async (request, reply) => {
      const body = parseBody(nxmCreateMemoryEntryBodySchema, request.body);
      if (body.scope_id !== request.params.scopeId) {
        throw new HttpError(
          ERROR_CODES.VALIDATION_INVALID_REQUEST,
          loc("scope_id 与路径不一致", "scope_id doesn't match the path"),
          loc("请求体 scope_id 必须与路径作用域一致", "The body's scope_id must match the scope in the path"),
        );
      }
      return reply.status(201).send(memory.upsertEntry({ kind: "owner" }, body));
    },
  );

  app.patch<{ Params: { scopeId: string; entryId: string } }>(
    "/api/v1/memory/scopes/:scopeId/entries/:entryId",
    async (request) => {
      const body = parseBody(updateMemoryEntryBodySchema, request.body);
      return memory.updateEntry(
        { kind: "owner" },
        request.params.scopeId,
        request.params.entryId,
        body,
      );
    },
  );

  app.get<{ Params: { scopeId: string; entryId: string } }>(
    "/api/v1/memory/scopes/:scopeId/entries/:entryId",
    async (request) =>
      memory.readEntry({ kind: "owner" }, request.params.scopeId, request.params.entryId),
  );

  app.post<{ Params: { scopeId: string; entryId: string } }>(
    "/api/v1/memory/scopes/:scopeId/entries/:entryId/forget",
    async (request) => {
      const body = parseBody(forgetEntryBodySchema, request.body ?? {});
      return memory.forget(
        { kind: "owner" },
        request.params.scopeId,
        request.params.entryId,
        body,
      );
    },
  );

  // A8 工具端点只认轮次 capability 和主人本人。轮次凭据走桥的唯一调用
  // 入口（清单判定+预算接点+审计一件不少）；x-nexus-session-id 这类
  // 自报头写什么都不影响授权，C1 堵的洞桥没挖回来。
  app.post<{ Params: { tool: string } }>("/api/v1/memory/tools/:tool", async (request) => {
    const tool = request.params.tool;
    const actor = actorOf(request as { nxcActor?: Actor });
    if (actor.kind === "tool") {
      if (toolBridge === undefined) {
        throw new HttpError(ERROR_CODES.AUTH_FORBIDDEN, loc("工具桥没接进来", "The tool bridge isn't connected"));
      }
      const body =
        request.body !== null && typeof request.body === "object" && !Array.isArray(request.body)
          ? (request.body as Record<string, unknown>)
          : {};
      return toolBridge.callTool(actor.credential, tool, body, "http_api");
    }
    if (!memoryToolNameSchema.safeParse(tool).success) {
      throw new HttpError(ERROR_CODES.MEMORY_TOOL_NOT_FOUND, loc(`未知记忆工具: ${tool}`, `Unknown memory tool: ${tool}`));
    }
    return memory.invokeTool({ kind: "owner" }, tool, request.body ?? {});
  });

  // CT3-BE-05：旧记忆只读扫描（不改源文件、不写库）与逐项确认导入。
  app.post("/api/v1/memory/legacy/scan", async (request) => {
    const body = parseBody(legacyScanBodySchema, request.body);
    return scanLegacy(body.paths);
  });

  app.post("/api/v1/memory/legacy/import", async (request) => {
    const body = parseBody(legacyImportBodySchema, request.body);
    return importLegacy(memory, body.scope_id, body);
  });

  // CT5：记忆导出 / 导入（D-046；actor 一律 owner）。
  app.get<{ Params: { scopeId: string } }>(
    "/api/v1/memory/scopes/:scopeId/export",
    async (request) => memory.exportScope({ kind: "owner" }, request.params.scopeId),
  );

  app.post("/api/v1/memory/import", async (request) => {
    const body = parseBody(memoryImportBodySchema, request.body);
    return memory.importEntries({ kind: "owner" }, body);
  });

  // CT5：规则提案列表与人工审批处置（仅 owner）。
  app.get<{ Params: { scopeId: string } }>(
    "/api/v1/memory/scopes/:scopeId/rule-proposals",
    async (request) =>
      memoryRuleProposalListResponseSchema.parse({
        proposals: memory.listRuleProposals({ kind: "owner" }, request.params.scopeId),
      }),
  );

  app.post<{ Params: { proposalId: string } }>(
    "/api/v1/memory/rule-proposals/:proposalId/respond",
    async (request) => {
      const body = parseBody(respondMemoryRuleProposalBodySchema, request.body);
      return memoryRuleProposalResponseSchema.parse({
        proposal: memory.respondRuleProposal({ kind: "owner" }, request.params.proposalId, body),
      });
    },
  );

  // CT5：作用域授权列表（owner 读）。
  app.get<{ Params: { scopeId: string } }>(
    "/api/v1/memory/scopes/:scopeId/grants",
    async (request) =>
      memoryScopeGrantsResponseSchema.parse({
        grants: memory.listGrants({ kind: "owner" }, request.params.scopeId),
      }),
  );
  // C15：条目级回滚（修订快照 + CAS）。
  app.post<{ Params: { scopeId: string; entryId: string } }>(
    "/api/v1/memory/scopes/:scopeId/entries/:entryId/rollback",
    async (request) => {
      const body = parseBody(rollbackMemoryEntryBodySchema, request.body ?? {});
      return memory.rollbackEntry(
        { kind: "owner" }, request.params.scopeId, request.params.entryId,
        body.revision, body.expected_revision,
      );
    },
  );

  // C15：Markdown 视图手改的发现与处置。读索引不再抹掉它们。
  app.get<{ Params: { scopeId: string } }>(
    "/api/v1/memory/scopes/:scopeId/view-edits",
    async (request) =>
      memoryViewEditsResponseSchema.parse({
        edits: memory.listViewEdits({ kind: "owner" }, request.params.scopeId),
      }),
  );

  app.post<{ Params: { scopeId: string; entryId: string } }>(
    "/api/v1/memory/scopes/:scopeId/view-edits/:entryId/resolve",
    async (request) => {
      const body = parseBody(resolveMemoryViewEditBodySchema, request.body ?? {});
      return memory.resolveViewEdit(
        { kind: "owner" }, request.params.scopeId, request.params.entryId,
        body.action, body.expected_revision,
      );
    },
  );

  // C16：经济账与批量归档。经济账要主库（会话事件+预算账本），
  // 没接 store 的装配就不注册，界面拿 404 明说而不是空账。
  if (store !== undefined) {
    const transparency = new MemoryTransparencyService(store, memory);
    app.get("/api/v1/memory/economy", async (request) => {
      const raw = (request.query ?? {}) as Record<string, unknown>;
      const since = typeof raw["since"] === "string" && raw["since"] !== "" ? raw["since"] : null;
      const scopeId = typeof raw["scope_id"] === "string" && raw["scope_id"] !== "" ? raw["scope_id"] : null;
      return transparency.economy({ since, scopeId });
    });
  }

  app.post("/api/v1/memory/entries/archive", async (request) => {
    const body = parseBody(archiveMemoryEntriesBodySchema, request.body ?? {});
    return archiveMemoryEntriesResultSchema.parse(
      memory.archiveEntries({ kind: "owner" }, body.scope_id, body.entry_ids, body.reason),
    );
  });
}

/**
 * CT3-BE-05：会话注入清单端点（docs/CT3_SPEC.md §7）；actor 一律按 session 身份计算授权范围。
 */
function registerInjectionRoutes(
  app: FastifyInstance,
  runtime: SessionRuntime,
  memory: MemoryService,
): void {
  app.get<{ Params: { id: string } }>("/api/v1/sessions/:id/memory-injection", async (request) => {
    const id = request.params.id;
    // 会话不存在时按既有错误抛 404（SESSION_NOT_FOUND）。
    runtime.getSession(id);
    const raw = (request.query ?? {}) as Record<string, unknown>;
    // CT5：未显式指定 mode 时取会话记忆设置（无设置行即 default，既有行为不变）。
    const mode = raw["mode"] ?? memory.getSessionMemorySettings(id).mode;
    if (typeof mode !== "string" || !(SESSION_MEMORY_MODES as readonly string[]).includes(mode)) {
      throw new HttpError(
        ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc("mode 不合法", "Invalid mode"),
        loc(`mode 取 ${SESSION_MEMORY_MODES.join(" / ")}`, `mode takes ${SESSION_MEMORY_MODES.join(" / ")}`),
      );
    }
    // 注意：?mode= 只能预览模板形状，绕不过服务端强制——会话关了读取时，
    // 预览 default 会在取索引时被 authorize 拒掉，不会把索引漏出来。
    return buildInjection(
      memory,
      { kind: "session", id },
      { sessionId: id, mode: mode as SessionMemoryMode },
    );
  });

  // CT5：会话记忆设置（D-046）：GET 读设置（无记录返回 default），PATCH 合并补丁并持久化。
  app.get<{ Params: { id: string } }>("/api/v1/sessions/:id/memory-settings", async (request) => {
    const id = request.params.id;
    // 会话不存在时按既有错误抛 404（SESSION_NOT_FOUND）。
    runtime.getSession(id);
    return sessionMemorySettingsResponseSchema.parse({
      settings: memory.getSessionMemorySettings(id),
    });
  });

  app.patch<{ Params: { id: string } }>("/api/v1/sessions/:id/memory-settings", async (request) => {
    const id = request.params.id;
    runtime.getSession(id);
    const body = parseBody(patchSessionMemorySettingsBodySchema, request.body);
    return sessionMemorySettingsResponseSchema.parse({
      settings: memory.patchSessionMemorySettings(id, body),
    });
  });
}

/**
 * CT3-BE-05：Fresh-Eyes 零记忆审查端点（docs/CT3_SPEC.md §7）；全部受 Bearer 钩子保护。
 */
function registerFreshEyesRoutes(app: FastifyInstance, freshEyes: FreshEyesService): void {
  app.post<{ Params: { id: string } }>("/api/v1/missions/:id/fresh-eyes/run", async (request, reply) => {
    const body = parseBody(freshEyesRunBodySchema, request.body);
    const result = await freshEyes.runReview(request.params.id, body);
    return reply.status(201).send(result);
  });

  app.post<{ Params: { id: string; reviewRunId: string } }>(
    "/api/v1/missions/:id/fresh-eyes/:reviewRunId/report",
    async (request) => {
      const body = parseBody(reviewReportBodySchema, request.body);
      return freshEyes.recordReport(request.params.id, request.params.reviewRunId, body);
    },
  );

  // CT4-BE-05：审查发现处置；sediment_to_memory=true 时经主 Agent 审核沉淀到使命记忆。
  app.post<{ Params: { id: string; reviewRunId: string; findingId: string } }>(
    "/api/v1/missions/:id/fresh-eyes/:reviewRunId/findings/:findingId/disposition",
    async (request) => {
      const body = parseBody(disposeReviewFindingBodySchema, request.body);
      return freshEyes.disposeFinding(
        request.params.id,
        request.params.reviewRunId,
        request.params.findingId,
        body,
      );
    },
  );

  // CT5：审查运行列表与发现项列表（使命工作空间 UI 用；D-046）。
  app.get<{ Params: { id: string } }>("/api/v1/missions/:id/fresh-eyes", async (request) =>
    freshEyesListResponseSchema.parse({ review_runs: freshEyes.listRuns(request.params.id) }),
  );

  app.get<{ Params: { id: string; reviewRunId: string } }>(
    "/api/v1/missions/:id/fresh-eyes/:reviewRunId/findings",
    async (request) =>
      reviewFindingsResponseSchema.parse({
        findings: freshEyes.listFindings(request.params.id, request.params.reviewRunId),
      }),
  );
}

/**
 * CT4-BE-04：NM3 记忆自动化端点（docs/CT4_SPEC.md §5.4）；全部受 Bearer 钩子保护。
 * 设置/任务列表、手跑 AutoDream、运行查询/取消/回滚；错误由 HttpError 冒泡。
 */
function registerMemoryAutomationRoutes(
  app: FastifyInstance,
  automation: MemoryAutomationService,
): void {
  app.get("/api/v1/memory/automation/settings", async () =>
    memorySettingsResponseSchema.parse({ settings: automation.getSettings(), models: automation.modelStatus() }),
  );

  app.patch("/api/v1/memory/automation/settings", async (request) => {
    const body = parseBody(memoryAutomationSettingsPatchSchema, request.body);
    const settings = automation.patchSettings(body);
    return memorySettingsResponseSchema.parse({ settings, models: automation.modelStatus() });
  });

  app.get("/api/v1/memory/automation/jobs", async (request) => {
    const raw = (request.query ?? {}) as Record<string, unknown>;
    const query = memoryJobsQuerySchema.safeParse({
      kind: raw["kind"],
      status: raw["status"],
      scope_id: raw["scope_id"],
      limit: raw["limit"],
    });
    if (!query.success) {
      throw new HttpError(
        ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc("查询参数不合法", "Invalid query parameters"),
        loc("kind 取 extract/dream，status 取任务状态枚举，limit 取 1..200", "kind takes extract/dream, status takes the job-status enum, and limit takes 1..200"),
        { issues: query.error.issues.map((issue) => issue.message) },
      );
    }
    return memoryJobsListResponseSchema.parse({ jobs: automation.listJobs(query.data) });
  });

  app.post<{ Params: { scopeId: string } }>(
    "/api/v1/memory/scopes/:scopeId/dreams",
    async (request, reply) => {
      const body = parseBody(createDreamBodySchema, request.body ?? {});
      const run = automation.requestDream(request.params.scopeId, body);
      return reply.status(202).send(memoryDreamRunResponseSchema.parse({ dream_run: run }));
    },
  );

  app.get<{ Params: { scopeId: string } }>(
    "/api/v1/memory/scopes/:scopeId/dreams",
    async (request) => {
      const raw = (request.query ?? {}) as Record<string, unknown>;
      let limit = 20;
      if (raw["limit"] !== undefined) {
        const rawLimit = raw["limit"];
        const parsed = typeof rawLimit === "string" ? Number(rawLimit) : Number.NaN;
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
          throw new HttpError(
            ERROR_CODES.VALIDATION_INVALID_REQUEST,
            loc("limit 不合法", "Invalid limit"),
            loc("limit 取 1..100 的整数", "limit takes an integer from 1 to 100"),
          );
        }
        limit = parsed;
      }
      const dreamRuns = automation.listDreams(request.params.scopeId, limit);
      return memoryDreamRunListResponseSchema.parse({ dream_runs: dreamRuns });
    },
  );

  app.get<{ Params: { dreamId: string } }>("/api/v1/memory/dreams/:dreamId", async (request) =>
    memoryDreamRunResponseSchema.parse({ dream_run: automation.getDream(request.params.dreamId) }),
  );

  app.post<{ Params: { dreamId: string } }>(
    "/api/v1/memory/dreams/:dreamId/cancel",
    async (request) =>
      memoryDreamRunResponseSchema.parse({
        dream_run: automation.cancelDream(request.params.dreamId),
      }),
  );

  app.post<{ Params: { dreamId: string } }>(
    "/api/v1/memory/dreams/:dreamId/rollback",
    async (request) =>
      memoryDreamRunResponseSchema.parse({
        dream_run: automation.rollbackDream(request.params.dreamId),
      }),
  );
}

/**
 * CT4-BE-03：Agent 身份/绑定端点（docs/CT4_SPEC.md §4.1、§5.4）；全部受 Bearer 钩子保护。
 * 错误一律由 HttpError 冒泡（AGENT_NOT_FOUND → 404、MISSION_INVALID_STATE → 409）。
 */
function registerAgentRoutes(
  app: FastifyInstance,
  agents: AgentService,
  inheritance?: AgentDerivationService,
  entrance?: MissionEntranceService,
): void {
  app.get<{ Params: { agentId: string } }>("/api/v1/agents/:agentId", async (request) => {
    const detail = agents.getAgentDetail(request.params.agentId);
    return agentDetailResponseSchema.parse(detail);
  });

  app.patch<{ Params: { agentId: string } }>(
    "/api/v1/agents/:agentId/binding",
    async (request) => {
      const body = parseBody(changeAgentBindingBodySchema, request.body);
      const result = await agents.changeBinding(request.params.agentId, body);
      return agentBindingChangeResponseSchema.parse(result);
    },
  );

  // CT6：Agent 派生与显式继承 / 显式启用（D-046 ②：不复制权限、不自动启用）。
  if (inheritance !== undefined) {
    app.post<{ Params: { agentId: string } }>(
      "/api/v1/agents/:agentId/derive",
      async (request, reply) => {
        const body = parseBody(deriveAgentBodySchema, request.body);
        const result = inheritance.derive(request.params.agentId, body);
        return reply.status(201).send(agentDeriveResponseSchema.parse(result));
      },
    );

    app.post<{ Params: { agentId: string } }>(
      "/api/v1/agents/:agentId/activate",
      async (request) => {
        const body = parseBody(activateAgentBodySchema, request.body ?? {});
        // B11：激活真建会话入队；入口没接线才退回旧的状态激活。
        if (entrance !== undefined) {
          return agentActivateResponseSchema.parse(await entrance.activateDerived(request.params.agentId, body as Record<string, unknown>));
        }
        return agentActivateResponseSchema.parse({ agent: inheritance.activate(request.params.agentId) });
      },
    );
  }
}

/**
 * D-045：可替换 UI 包管理端点 + 免令牌静态资源/SDK（docs/UI_PACK_SPEC.md §9）。
 * 管理端点受 Bearer 钩子保护；_sdk 与 :id/files/* 由钩子显式豁免（仅 GET）。
 */
function registerUiPackRoutes(app: FastifyInstance, uiPacks: UiPackService): void {
  app.get("/api/v1/ui-packs", async () => uiPackListResponseSchema.parse(uiPacks.list()));

  app.get("/api/v1/ui-packs/active", async () => uiPacks.getActive());

  app.register(async (importScope) => {
    importScope.addContentTypeParser(
      ["application/zip", "application/octet-stream"],
      { parseAs: "buffer", bodyLimit: 100 * 1024 * 1024 },
      (_request, body, done) => {
        done(null, body);
      },
    );
    importScope.post(
      "/api/v1/ui-packs/import",
      {
        bodyLimit: 100 * 1024 * 1024,
        // 解析请求体前拦截不支持的 Content-Type，统一返回 400 NXC-UI_PACK-INVALID。
        onRequest: async (request) => {
          const contentType = String(request.headers["content-type"] ?? "").toLowerCase();
          if (
            !contentType.includes("application/json") &&
            !contentType.includes("application/zip") &&
            !contentType.includes("application/octet-stream")
          ) {
            throw new HttpError(
              ERROR_CODES.UI_PACK_INVALID,
              loc("不支持的 Content-Type", "Unsupported Content-Type"),
              loc("使用 application/zip / application/octet-stream（ZIP 上传）或 application/json（{ source_path }）", "Use application/zip or application/octet-stream (a ZIP upload), or application/json ({ source_path })"),
            );
          }
        },
      },
      async (request, reply) => {
        const contentType = String(request.headers["content-type"] ?? "").toLowerCase();
        let result;
        if (contentType.includes("application/json")) {
          const body = parseBody(uiPackImportBodySchema, request.body);
          result = uiPacks.importDirectory(body.source_path);
        } else if (
          contentType.includes("application/zip") ||
          contentType.includes("application/octet-stream")
        ) {
          if (!Buffer.isBuffer(request.body)) {
            throw new HttpError(
              ERROR_CODES.UI_PACK_INVALID,
              loc("请求体必须是 ZIP 二进制", "The request body must be ZIP binary"),
              loc("Content-Type 设为 application/zip 并上传 ZIP 文件", "Set Content-Type to application/zip and upload the ZIP file"),
            );
          }
          result = uiPacks.importZip(request.body);
        } else {
          throw new HttpError(
            ERROR_CODES.UI_PACK_INVALID,
            loc("不支持的 Content-Type", "Unsupported Content-Type"),
            loc("使用 application/zip / application/octet-stream（ZIP 上传）或 application/json（{ source_path }）", "Use application/zip or application/octet-stream (a ZIP upload), or application/json ({ source_path })"),
          );
        }
        return reply
          .status(result.replaced ? 200 : 201)
          .send(uiPackImportResponseSchema.parse(result));
      },
    );
  });

  // C4：能力目录（确认界面照着显示，文案和执行用同一张表）。
  app.get("/api/v1/ui-packs/capabilities", async () => ({
    capabilities: UI_PACK_CAPABILITIES.map((capability) => ({
      capability,
      risk: UI_PACK_CAPABILITY_INFO[capability].risk,
      title: localized(UI_PACK_CAPABILITY_INFO[capability].title),
      meaning: localized(UI_PACK_CAPABILITY_INFO[capability].meaning),
    })),
    never_available: localized(loc(
      "建会话/发消息、备份导出与恢复、记忆正文、凭据与供应商、审批、安装、设置写入：任何能力都解锁不了",
      "Creating sessions or sending messages, backup export and restore, memory text, credentials and providers, approvals, installs, and settings writes: no capability unlocks these",
    )),
  }));

  app.post<{ Params: { id: string } }>("/api/v1/ui-packs/:id/confirm-capabilities", async (request) => {
    const body = parseBody(uiPackConfirmCapabilitiesBodySchema, request.body);
    return uiPackConfirmCapabilitiesResponseSchema.parse({
      pack: uiPacks.confirmCapabilities(request.params.id, body.capabilities),
    });
  });

  // 主人面：宿主桥启动时来取短期凭据。带着 ui-pack 头的请求在鉴权
  // 钩子那层就被能力表拦下了（这条路由不在表里），包自己签不了。
  app.post<{ Params: { id: string } }>("/api/v1/ui-packs/:id/credential", async (request) =>
    uiPackCredentialResponseSchema.parse(uiPacks.issueCredential(request.params.id)),
  );

  app.post<{ Params: { id: string } }>("/api/v1/ui-packs/:id/activate", async (request) =>
    uiPackActivateResponseSchema.parse(uiPacks.activate(request.params.id)),
  );

  app.post<{ Params: { id: string } }>("/api/v1/ui-packs/:id/reload", async (request) =>
    uiPackReloadResponseSchema.parse(uiPacks.reload(request.params.id)),
  );

  app.delete<{ Params: { id: string } }>("/api/v1/ui-packs/:id", async (request) =>
    uiPackDeleteResponseSchema.parse(uiPacks.remove(request.params.id)),
  );

  // 先注册 _sdk 路由，避免 _sdk 被当作 :id；此路由免 Bearer。
  app.get("/api/v1/ui-packs/_sdk/nexus-ui.js", async (_request, reply) =>
    reply
      .header("Content-Type", "text/javascript; charset=utf-8")
      .header("Cache-Control", "no-store")
      .header("Access-Control-Allow-Origin", "*")
      .header("X-Content-Type-Options", "nosniff")
      .send(uiPacks.sdkSource()),
  );

  app.get<{ Params: { id: string; "*": string } }>(
    "/api/v1/ui-packs/:id/files/*",
    async (request, reply) => {
      const rel = request.params["*"];
      const file = uiPacks.resolveFile(request.params.id, rel);
      if (file === null) {
        throw new HttpError(ERROR_CODES.UI_PACK_NOT_FOUND, loc("UI 包资源不存在", "That UI pack resource doesn't exist"), null);
      }
      const baseHeaders: Record<string, string> = {
        "Content-Type": file.contentType,
        "Accept-Ranges": "bytes",
        ETag: file.etag,
        "Last-Modified": file.lastModified,
        "Cache-Control": "no-store",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Expose-Headers": "Content-Range, Accept-Ranges, Content-Length, ETag, Last-Modified",
        "Cross-Origin-Resource-Policy": "cross-origin",
        "X-Content-Type-Options": "nosniff",
      };
      // RFC 9110 §14.2：仅对 GET 处理 Range；HEAD 直接写头，避免 Fastify 自动把 Content-Length 改成 0。
      if (request.method === "HEAD") {
        reply.hijack();
        reply.raw.writeHead(200, {
          ...baseHeaders,
          "Content-Length": String(file.size),
        });
        reply.raw.end();
        return reply;
      }

      for (const [key, value] of Object.entries(baseHeaders)) {
        reply.header(key, value);
      }
      const rawRange = Array.isArray(request.headers.range) ? request.headers.range[0] : request.headers.range;
      const rawIfRange = Array.isArray(request.headers["if-range"]) ? request.headers["if-range"][0] : request.headers["if-range"];
      const shouldApplyRange =
        rawRange !== undefined &&
        isIfRangeSatisfied(rawIfRange, file.etag, file.lastModified);
      const parsedRange = shouldApplyRange ? parseSingleByteRange(rawRange, file.size) : { kind: "none" as const };

      if (parsedRange.kind === "unsatisfiable") {
        return reply
          .code(416)
          .header("Content-Range", `bytes */${file.size}`)
          .header("Content-Length", "0")
          .send();
      }
      if (parsedRange.kind === "range") {
        const length = parsedRange.end - parsedRange.start + 1;
        const stream = createReadStream(file.filePath, { start: parsedRange.start, end: parsedRange.end });
        request.raw.on("close", () => {
          stream.destroy();
        });
        return reply
          .code(206)
          .header("Content-Range", `bytes ${parsedRange.start}-${parsedRange.end}/${file.size}`)
          .header("Content-Length", String(length))
          .send(stream);
      }
      const stream = createReadStream(file.filePath);
      request.raw.on("close", () => {
        stream.destroy();
      });
      return reply
        .header("Content-Length", String(file.size))
        .send(stream);
    },
  );
}

/**
 * C9/C1：会话删除（预览+执行）、会话内记住/忘记、每会话凭据签发与吊销。
 * 全是 owner 端点——会话凭据在鉴权钩子那层就进不来。
 */
function registerSessionPrivacyRoutes(
  app: FastifyInstance,
  runtime: SessionRuntime,
  memory: MemoryService,
  store: Store,
  identity?: IdentityService,
  toolBridge?: ToolBridgeService,
): void {
  const privacy = new SessionPrivacyService(store, memory, runtime, toolBridge);

  app.get<{ Params: { id: string } }>(
    "/api/v1/sessions/:id/deletion-preview",
    async (request) => sessionDeletionPreviewSchema.parse(privacy.deletionPreview(request.params.id)),
  );

  app.delete<{ Params: { id: string } }>("/api/v1/sessions/:id", async (request) => {
    const body = parseBody(deleteSessionBodySchema, request.body ?? {});
    return sessionDeletionResultSchema.parse(privacy.deleteSession(request.params.id, body));
  });

  app.post<{ Params: { id: string } }>(
    "/api/v1/sessions/:id/memory/remember",
    async (request, reply) => {
      const body = parseBody(sessionRememberBodySchema, request.body);
      return reply.status(201).send(privacy.remember(request.params.id, body));
    },
  );

  app.post<{ Params: { id: string } }>("/api/v1/sessions/:id/memory/forget", async (request) => {
    const body = parseBody(sessionForgetBodySchema, request.body);
    return privacy.forget(request.params.id, body);
  });

  if (toolBridge !== undefined) {
    // A8 工具调用审计（主人面）：谁、什么工具、脱敏参数摘要、结果、耗时。
    app.get<{ Params: { id: string } }>("/api/v1/sessions/:id/tool-audit", async (request) => {
      runtime.getSession(request.params.id);
      return { session_id: request.params.id, entries: toolBridge.store.listAudit({ sessionId: request.params.id }) };
    });
  }

  if (identity === undefined) return;

  // A8：签发 nxs_ 明文的端点撤了。长效凭据不出服务端进程这句话要算数，
  // 就不能留一个把明文递到进程外的口子，哪怕收的人是主人自己的 GUI。
  // 吊销留着：旧版本签出去的凭据，用户得能一键作废。
  app.delete<{ Params: { id: string } }>("/api/v1/sessions/:id/credential", async (request) => {
    runtime.getSession(request.params.id);
    return {
      session_id: request.params.id,
      revoked:
        identity.revokeSessionCredentials(request.params.id) +
        (toolBridge?.store.revokeSession(request.params.id, new Date().toISOString()) ?? 0),
    };
  });
}

/**
 * C10：七家接管端点。状态永远现推导（声明 + 本机核验 + 安装事实），
 * 没有静态表可过期；模型 canary 必须显式选 kind，因为它真花钱。
 */
function registerMemoryTakeoverRoutes(
  app: FastifyInstance,
  runtime: SessionRuntime,
  takeover: MemoryTakeoverService,
  canary: MemoryCanaryService,
  dataDir: string,
): void {
  const statusAll = async () => {
    const descriptors = await runtime.listHarnesses();
    const harnesses = descriptors
      .map((d) => takeover.statusOf({ harness: d.id, descriptor: d }))
      .filter((s): s is NonNullable<typeof s> => s !== null);
    return memoryTakeoverResponseSchema.parse({ settings: takeover.settings(), harnesses });
  };
  app.get("/api/v1/memory/takeover", async () => statusAll());
  app.patch("/api/v1/memory/takeover/settings", async (request) => {
    takeover.patchSettings(parseBody(memoryTakeoverSettingsPatchSchema, request.body));
    return statusAll();
  });
  app.post<{ Params: { harness: string } }>(
    "/api/v1/memory/takeover/:harness/verify",
    async (request) => {
      const body = parseBody(memoryVerifyBodySchema, request.body);
      const record =
        body.kind === "zero_cost"
          ? await canary.verifyZeroCost(request.params.harness, body.slot ?? null)
          : await canary.verifyModelCanary({
              harness: request.params.harness,
              instanceId: body.instance_id ?? null,
              slot: body.slot ?? null,
              model: body.model ?? null,
            });
      return { record, ...(await statusAll()) };
    },
  );
  app.get<{ Params: { harness: string }; Querystring: { workspace?: string; slot?: string } }>(
    "/api/v1/memory/takeover/:harness/rules",
    async (request, reply) => {
      const home = managedHomeOf(dataDir, request.params.harness, request.query.slot ?? null);
      const rules = takeover.rulesOf(request.params.harness, request.query.workspace ?? null, home);
      if (rules === null) {
        return reply.status(404).send({ code: ERROR_CODES.HARNESS_NOT_FOUND, message: "未知执行器" });
      }
      return memoryRulesResponseSchema.parse(rules);
    },
  );
  // manifest 与回滚（S3-05）：改过真文件的家靠这里把原配置找回来。
  app.get("/api/v1/memory/injection-manifest", async () => {
    const { entries } = readInjectionManifest(dataDir);
    return { entries: [...entries].reverse().slice(0, 200), total: entries.length };
  });
  app.post<{ Params: { id: string }; Body: { force?: boolean } }>(
    "/api/v1/memory/injection-manifest/:id/rollback",
    async (request) => rollbackInjection(dataDir, request.params.id, { force: request.body?.force === true }),
  );
}
