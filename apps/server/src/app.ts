import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  memoryInjectionSchema,
  type HarnessAdapter,
  type MemoryAutomationSettings,
  type QuotaSupply,
} from "@nexuscore/contracts";
import { defaultAdapters } from "./adapters/index.js";
import { BackupCenter, type BackupDeps } from "./backup/service.js";
import { BudgetGate } from "./budget/gate.js";
import { ProviderQuotaSupply } from "./budget/quota-supply.js";
import { QuotaCenterService } from "./budget/quota-center.js";
import { ledgerBudgetGate } from "./tool-bridge/budget.js";
import { BudgetService, type BudgetWiringOptions } from "./budget/service.js";
import { resolveConfig, type ServerConfig } from "./config.js";
import { Store } from "./db.js";
import { DispatchService, type DispatchWiringOptions } from "./dispatch/service.js";
import { startServer, type RunningServer } from "./http.js";
import { InstallCenter, type InstallDeps } from "./install/engine.js";
import { IdentityService } from "./identity.js";
import { acquireInstanceLock, type InstanceLock } from "./instance-lock.js";
import { IsolationService, type IsolationWiringOptions } from "./isolation/service.js";
import { MissionService, type MissionWiringOptions } from "./missions/service.js";
import { DecisionService, type DecisionWiringOptions } from "./missions/decisions.js";
import {
  MissionBudgetService,
  type MissionBudgetWiringOptions,
} from "./missions/budget.js";
import { MissionCycleExecutor } from "./missions/executor.js";
import { MissionEntranceService } from "./missions/entrance.js";
import { MissionWorker, type MissionWorkerOptions } from "./missions/worker.js";
import { AgentService, type LeadBindingConfig } from "./missions/agents.js";
import { AgentDerivationService } from "./missions/inheritance.js";
import { ImprovementProposalService } from "./improvements/service.js";
import { InsightsService } from "./missions/insights.js";
import { MemoryService } from "./memory/service.js";
import { MemoryProvisioner } from "./memory/provisioning.js";
import { MemoryAutomationService, MemoryAutomationWorker } from "./memory/automation.js";
import { getResourceBudget } from "./scheduling/resource-budget.js";
import { migrateLegacyMainMemory } from "./memory/legacy.js";
import {
  RuntimeMemoryModelRunner,
  type MemoryModelRunner,
} from "./memory/model-runner.js";
import { buildInjection } from "./memory/injection.js";
import { SessionScopeBinder } from "./memory/scope-binding.js";
import { FreshEyesService, type FreshEyesWiringOptions } from "./missions/fresh-eyes.js";
import { NotificationService } from "./notifications/service.js";
import { ProfileService, type ProfileWiringOptions } from "./profiles/service.js";
import { AdapterRegistry } from "./registry.js";
import { SessionRuntime } from "./runtime.js";
import { TeamService } from "./teams/service.js";
import { teamToolDefinitions } from "./teams/tools.js";
import type { BudgetService as BudgetServiceType } from "./budget/service.js";
import { TeamWorker, type TeamWorkerOptions } from "./teams/worker.js";
import { UiPackService } from "./ui-packs/service.js";
import { CredentialService, type CredentialServiceOptions } from "./credentials/service.js";
import { ProviderService, type ProviderServiceOptions } from "./providers/service.js";
import { AuthService, type AuthServiceOptions } from "./auth/service.js";
import { SettingsService } from "./settings/service.js";
import { retryQueuedCleanups } from "./adapters/temp-files.js";
import { ToolBridgeService } from "./tool-bridge/service.js";
import { MemoryTakeoverService } from "./memory/takeover.js";
import { MemoryCanaryService } from "./memory/canary.js";
import { SecurityAudit } from "./security/audit.js";
import { EmergencyStop } from "./security/emergency-stop.js";
import { WakeService } from "./scheduling/wakes.js";
import { ExtensionService } from "./scheduling/extensions.js";
import { OpsService } from "./scheduling/ops.js";
import { BudgetFaceService } from "./scheduling/budget-face.js";
import type { SchedulingServices } from "./scheduling/routes.js";
import { WorkService } from "./work/service.js";
import { DiagnosticsService, recordWorkerError } from "./diagnostics.js";
import { DesktopLifecycleService } from "./desktop/service.js";
import { NodeService } from "./nodes/service.js";
import { NodeWsHub } from "./nodes/ws-hub.js";
import { PhoneControlService } from "./phone-control/service.js";

/** 读取事件 data 的嵌套对象字段（仅用于通知摘要提取；不触碰任何正文/密钥）。 */
function nestedField(data: Record<string, unknown>, key: string, field: string): unknown {
  const nested = data[key];
  if (nested === null || typeof nested !== "object" || Array.isArray(nested)) return null;
  return (nested as Record<string, unknown>)[field] ?? null;
}

export interface TeamWiringOptions {
  service?: { now?: () => string; newId?: () => string };
  worker?: Partial<Omit<TeamWorkerOptions, "store" | "dataDir" | "runtime" | "service">>;
  /** 默认 true；测试可传 false 手动调用 worker.tick()。 */
  startWorker?: boolean;
}

export interface AppHandle {
  server: RunningServer;
  store: Store;
  runtime: SessionRuntime;
  install: InstallCenter;
  backup: BackupCenter;
  teams: TeamService;
  profiles: ProfileService;
  dispatch: DispatchService;
  budget: BudgetService;
  /** B3：全产品唯一预算闸。供给默认是 A4 真额度池，options.quotaSupply 只供测试。 */
  budgetGate: BudgetGate;
  /** 9.1：额度中心（窗口用量来源 + 冷却到期自动解除暂停续跑）。 */
  quotaCenter: QuotaCenterService;
  isolation: IsolationService;
  missions: MissionService;
  missionWorker: MissionWorker;
  missionExecutor: MissionCycleExecutor;
  entrance: MissionEntranceService;
  decisions: DecisionService;
  missionBudget: MissionBudgetService;
  memory: MemoryService;
  /** C7 作用域绑定器：种子/项目/团队/使命的 auto 授权都由它对账。 */
  memoryScopeBinder: SessionScopeBinder;
  freshEyes: FreshEyesService;
  agents: AgentService;
  memoryProvisioner: MemoryProvisioner;
  memoryAutomation: MemoryAutomationService;
  memoryAutomationWorker: MemoryAutomationWorker;
  worker: TeamWorker;
  uiPacks: UiPackService;
  notifications: NotificationService;
  /** CT6：Agent 派生与显式继承。 */
  agentDerivation: AgentDerivationService;
  /** CT6：自我改进提案（仅提案与人工审批）。 */
  improvementProposals: ImprovementProposalService;
  /** CT6：使命洞察。 */
  insights: InsightsService;
  config: ServerConfig;
  identity: IdentityService;
  /** A4：供应商/实例/受管配置与凭据库。 */
  providers: ProviderService;
  credentials: CredentialService;
  /** A8 工具桥：轮次凭据、MCP/CLI 通道、工具审计。 */
  toolBridge: ToolBridgeService;
  /** C10：七家接管状态/严格兼容闸 + canary。 */
  memoryTakeover: MemoryTakeoverService;
  memoryCanary: MemoryCanaryService;
  /** C6/C5：统一安全审计与紧急停止闸。 */
  securityAudit: SecurityAudit;
  emergencyStop: EmergencyStop;
  scheduling: SchedulingServices;
  /** 第七阶段线一：项目/输入/交接/生命周期/产物。 */
  work: WorkService;
  /** 托盘与开机自启后端地基（UI 本体归 Astra）。 */
  desktop: DesktopLifecycleService;
  /** 阶段 1：多端节点通信协议与配对信任服务。 */
  nodes: NodeService;
  /** 阶段 1：/node/ws 双向版本化传输 Hub。 */
  nodeWsHub: NodeWsHub;
  /** 阶段 4：手机操控授权骨架服务。 */
  phoneControl: PhoneControlService;
  close(): Promise<void>;
}

async function createAppInner(
  env: NodeJS.ProcessEnv = process.env,
  adapters?: HarnessAdapter[],
  options?: {
    install?: Partial<InstallDeps>;
    /** 测试注入的额度供给；没给就用 A4 真额度池+全局兜底（接缝4）。 */
    quotaSupply?: QuotaSupply;
    backup?: Partial<BackupDeps>;
    teams?: TeamWiringOptions;
    m4?: {
      profiles?: ProfileWiringOptions;
      dispatch?: DispatchWiringOptions;
      budget?: BudgetWiringOptions;
      isolation?: IsolationWiringOptions;
    };
    /** CT1-BE-02a：接 MissionService；CT1-BE-02b：接 MissionWorker。 */
    missions?: {
      service?: MissionWiringOptions;
      worker?: Partial<Omit<MissionWorkerOptions, "store" | "service">>;
      /** 默认 true；测试可传 false 手动调用 missionWorker.tick()。 */
      startWorker?: boolean;
    };
    /** CT2-BE-02：决策中心（store / service 由 createApp 注入）；CT2-BE-03：使命预算池。 */
    ct2?: {
      decisions?: Partial<Pick<DecisionWiringOptions, "now" | "newId">> & {
        onDecisionResolved?: DecisionWiringOptions["onDecisionResolved"];
      };
      budget?: Partial<Pick<MissionBudgetWiringOptions, "now" | "newId">>;
    };
    /** CT3-BE-04：NexusMemory（store 由 createApp 注入）。 */
    nxm?: {
      memory?: { now?: () => string; newId?: () => string; defaultIndexMaxTokens?: number };
      freshEyes?: FreshEyesWiringOptions;
    };
    /** CT4-BE-04：NM3 记忆自动化。A1 后没有默认执行器，没配置就明确报错，不退回 mock。 */
    nxmAutomation?: {
      startWorker?: boolean;
      intervalMs?: number;
      runner?: MemoryModelRunner;
      settings?: Partial<MemoryAutomationSettings>;
      now?: () => string;
      leaseOwner?: string;
      leaseMs?: number;
      extractReserveTokens?: number;
      dreamReserveTokens?: number;
      defaultHarness?: string;
    };
    /** CT4-BE-03：Agent 身份/绑定（lead 没有默认值，显式指定才跑）；CT4-BE-06：周期执行器。 */
    ct4?: {
      lead?: Partial<LeadBindingConfig>;
      leadPlanReserveTokens?: number;
      cycleExecutor?: "real" | "stub";
      turnTimeoutMs?: number;
      pollIntervalMs?: number;
    };
    /** D-045：可替换 UI 包服务（dataDir 下 ui-packs；测试可注入 now/limits）。 */
    uiPacks?: {
      now?: () => string;
      limits?: { maxEntries?: number; maxFileBytes?: number; maxTotalBytes?: number };
    };
    /** CT6：Agent 派生继承 / 自我改进提案 / 使命洞察（可注入时钟与 id 生成器）。 */
    /** A4：凭据后端与写入故障接缝（测试用）。 */
    a4?: { credentials?: CredentialServiceOptions; providers?: ProviderServiceOptions; auth?: AuthServiceOptions };
    ct6?: {
      inheritance?: { now?: () => string; newId?: () => string };
      improvements?: { now?: () => string; newId?: () => string };
      insights?: { now?: () => string };
    };
  },
  instanceLock?: InstanceLock,
): Promise<AppHandle> {
  const config = resolveConfig(env);
  const store = new Store(config.dataDir);
  const securityAudit = new SecurityAudit(store);
  const emergencyStop = new EmergencyStop(store, securityAudit);
  const identity = new IdentityService(store, config.token);
  // A4：凭据和供应商要在 runtime 之前建好，轮次准备靠它们。
  const credentials = new CredentialService(store, config.dataDir, {
    env,
    ...(options?.a4?.credentials ?? {}),
  });
  const providers = new ProviderService(store, config.dataDir, credentials, options?.a4?.providers);
  let registryRef: AdapterRegistry | null = null;
  const auth = new AuthService(store, providers, {
    env,
    // 官方登录拉起用适配器探测到的真入口：槽位里的 claude 不在 PATH
    // 上，以前一键装好点登录反而说没安装。
    detectedExecutable: (harness) => registryRef?.get(harness)?.adapter.detected_executable?.() ?? null,
    ...(options?.a4?.auth ?? {}),
  });
  // BUG-A4-2：上次删不掉的临时文件，启动时再删一遍。
  retryQueuedCleanups(config.dataDir);
  const registry = new AdapterRegistry();
  registryRef = registry;
  for (const adapter of adapters ?? defaultAdapters(config.dataDir)) {
    registry.register(adapter);
  }
  // CT3-BE-06：运行时记忆注入 provider 用延迟引用，避免 runtime 构造时 TDZ。
  // B3：闸先于 runtime 建，所有服务共用同一道。时钟跟注入的预算时钟走，
  // 免得虚拟时钟测试里周期和收据各看一个表。
  const gateNow = options?.ct2?.budget?.now ?? options?.m4?.budget?.now;
  const budgetGate = new BudgetGate(store, {
    // 接缝4：默认供给是 A4 的真额度池+全局兜底；options.quotaSupply 只剩测试注入。
    supply: options?.quotaSupply ?? new ProviderQuotaSupply(store, providers),
    ...(gateNow !== undefined ? { now: gateNow } : {}),
  });
  let memoryRef: MemoryService | null = null;
  let binderRef: SessionScopeBinder | null = null;
  let freshEyesRef: FreshEyesService | null = null;
  let teamsRef: TeamService | null = null;
  let teamBudgetRef: BudgetServiceType | null = null;
  let isolationRef: IsolationService | null = null;
  // A8：工具桥用记忆服务的延迟引用（runtime 先于 MemoryService 构造）。
  // 接缝3：required 工具过 B 线唯一闸的真判定（preview 同一池链同一本账）。
  const toolBridge = new ToolBridgeService(store, {
    dataDir: config.dataDir,
    memory: () => memoryRef,
    // B5：团队工具注册进桥，required 的照样先过唯一闸 preview。
    teamTools: () =>
      teamToolDefinitions({ store, teams: () => teamsRef, instances: () => providers }),
    budgetGate: ledgerBudgetGate(budgetGate),
  });
  identity.attachToolBridge(toolBridge);
  // C10：接管闸在 runtime 之前建好。记忆服务晚绑定（memoryRef），
  // 宕机探测就是真查一次库，查不动算宕机。
  const memoryTakeover = new MemoryTakeoverService(store, config.dataDir, {
    hasInstance: (harness) => providers.listInstances().some((i) => i.harness === harness),
    memoryAlive: () => {
      if (memoryRef === null) return false;
      try {
        memoryRef.listScopes({ kind: "owner" });
        return true;
      } catch {
        return false;
      }
    },
  });
  const runtime = new SessionRuntime(store, registry, {
    takeover: memoryTakeover,
    instanceRuns: {
      isBound: (sessionId) => providers.instanceForSession(sessionId) !== null,
      prepare: (sessionId) => providers.prepareSessionRun(sessionId),
    },
    budgetGate,
    // D5：项目注册表认记忆绑定器发的 id；绑定器晚建，闭包晚绑定。
    memoryProject: (path) => binderRef?.projectForWorkspace(path) ?? null,
    privateSessionIds: () => memoryRef?.backupExcludedSessionIds() ?? new Set<string>(),
    // C7：会话一出生就绑作用域（绑定器建好之后；之前建的访问时对账补）。
    onSessionCreated: (session) => {
      binderRef?.bindSession(session.id);
    },
    toolBridge,
    memoryInjection: (session, tools) => {
      if (memoryRef === null) return null;
      const review = store.findReviewRunByReviewerSession(session.id);
      if (review !== undefined && freshEyesRef !== null) {
        // 审查员零记忆：模板非空、索引恒为空。
        return buildInjection(memoryRef, { kind: "reviewer", id: review.reviewer_agent_id ?? "" }, { sessionId: session.id });
      }
      if ((session.kind ?? "user_chat") === "internal") {
        // C7/S3-11：内部会话不注入记忆模板/索引。看字段不看标题——
        // 用户起名「NexusMemory 笔记」的普通会话照常有记忆。
        return memoryInjectionSchema.parse({
          session_id: session.id,
          scopes: [],
          instruction_template: "",
          index_text: "",
          token_estimate: 0,
          truncated: false,
          memory_enabled: false,
          read_only: false,
          degradation_labels: ["automation_internal"],
          generated_at: new Date().toISOString(),
        });
      }
      // C9：模式直接进注入构建——no_read 根本不生成索引，read_only 不给写工具，disabled 全空。
      const sm = memoryRef.getSessionMemorySettings(session.id);
      return buildInjection(
        memoryRef,
        { kind: "session", id: session.id },
        {
          sessionId: session.id,
          mode: sm.mode,
          // 接缝1：本轮桥上真注册的工具进 channelTools（C8 与隐私模式取交集）；
          // 没接通的家 channelTools=null，模板明说调不了，不按模式编清单。
          ...(tools === undefined
            ? {}
            : { channelTools: tools.tools, ...(tools.note ? { toolChannelNote: tools.note } : {}) }),
        },
      );
    },
  });
  const install = new InstallCenter(store, registry, {
    dataDir: config.dataDir,
    ...(options?.install ?? {}),
  });
  // A5：设置界面要看懂的东西（目录/有效值/连接测试/原生资产）。槽位清单
  // 从安装中心拿，dsh 的包内特征槽位在服务里优先于安装登记。
  const settings = new SettingsService({
    store, providers, auth, registry, runtime,
    listInstallSlots: (harness) => install.listSlots(harness).map((s) => ({ id: s.id, version: s.version, status: s.status })),
    takeover: memoryTakeover,
  });
  // CT3：NexusMemory 独立 SQLite（<dataDir>/memory/memory.sqlite3），启动即 seed 默认用户作用域。
  const memory = new MemoryService({
    dataDir: config.dataDir,
    ...(options?.nxm?.memory ?? {}),
  });
  // C7：绑定器接上之后，每次会话记忆访问都先对账。启动先把存量会话的
  // 归属修复一遍，使命成员别等有人碰记忆才从普通列表里消失。
  // C15：主库旧记忆表迁进记忆库再删表；C16：保存事件进会话流。
  migrateLegacyMainMemory(store, memory, config.dataDir);
  memory.setSavedEventSink((sessionId, turnId, data) =>
    runtime.recordMemoryEvent(sessionId, turnId, "memory.saved", data),
  );
  const memoryScopeBinder = new SessionScopeBinder(store, memory);
  memory.setSessionScopeBinder((sessionId) => memoryScopeBinder.bindSession(sessionId));
  binderRef = memoryScopeBinder;
  memoryScopeBinder.repairAllSessions();
  const backup = new BackupCenter(store, {
    dataDir: config.dataDir,
    // C9：备份每次现查私有/关记忆会话；测试注入的同名 dep 可以覆盖。
    privateSessionIds: () => memory.backupExcludedSessionIds(),
    // C17/C19：签名私钥和 API Key 都走同一套凭据库；缺家判定用安装中心的真状态。
    credentials,
    installedHarnesses: async () => (await install.overview()).harnesses.filter((h) => h.installed).map((h) => h.harness_id),
    ...(options?.backup ?? {}),
  });
  const teams = new TeamService({
    store,
    dataDir: config.dataDir,
    runtime,
    instances: providers,
    identity,
    budget: () => teamBudgetRef,
    isolation: () => isolationRef,
    ...(options?.teams?.service ?? {}),
  });
  teamsRef = teams;
  const profiles = new ProfileService({ store, ...(options?.m4?.profiles ?? {}) });
  const dispatch = new DispatchService({
    store,
    runtime,
    profiles,
    service: teams,
    dataDir: config.dataDir,
    ...(options?.m4?.dispatch ?? {}),
  });
  const budget = new BudgetService({
    store,
    profiles,
    service: teams,
    gate: budgetGate,
    ...(options?.m4?.budget ?? {}),
  });
  teamBudgetRef = budget;
  const isolation = new IsolationService({
    store,
    dataDir: config.dataDir,
    runtime,
    service: teams,
    ...(options?.m4?.isolation ?? {}),
  });
  isolationRef = isolation;
  const missions = new MissionService({
    store,
    dataDir: config.dataDir,
    // C6：暂停/停止真取消 lead 和成员的在跑轮次。
    cancelTurns: (sessionIds) => runtime.cancelAll(sessionIds),
    ...(options?.missions?.service ?? {}),
  });
  // CT2：决策中心与使命预算池互相依赖（预算的 createDecision ↔ 决策的 onDecisionResolved），
  // 用延迟引用打破循环构造：先建 budget（createDecision 闭包读 decisionsRef），再建 decisions。
  let decisionsRef: DecisionService | null = null;
  const missionBudget = new MissionBudgetService({
    store,
    service: missions,
    gate: budgetGate,
    ...(options?.ct2?.budget ?? {}),
    createDecision: (missionId, body) => {
      if (decisionsRef === null) throw new Error("DecisionService 尚未初始化");
      return decisionsRef.createDecision(missionId, body);
    },
  });
  const decisions = new DecisionService({
    store,
    service: missions,
    ...(options?.ct2?.decisions ?? {}),
    onDecisionResolved: (decision, response, row, body) =>
      missionBudget.onDecisionResolved(decision, response, row, body),
  });
  decisionsRef = decisions;
  // D-045：可替换 UI 包服务（索引 <dataDir>/ui-packs/index.json，包文件在 packs/ 下）。
  const uiPacks = new UiPackService({
    builtinRoot: fileURLToPath(new URL("./ui-packs/themes/", import.meta.url)),
    dataDir: config.dataDir,
    audit: securityAudit,
    ...(options?.uiPacks ?? {}),
  });
  // D-046 ①：软件内通知中心服务（notification_outbox；仅软件内，无定时器）。
  const notifications = new NotificationService({ store });
  // CT4-BE-03：记忆作用域供给 + Agent 身份/绑定服务（teams 已在前文构造）。
  const memoryProvisioner = new MemoryProvisioner({ memory });
  // A1：使命主控没有默认执行器。没显式指定（options 或环境变量）就是 null，
  // 周期会报「未配置执行器」，界面也照这个显示。指定 "mock" 是显式演练，可以。
  const lead: LeadBindingConfig = {
    // B11：环境变量改默认的做法退役了。lead 是每个使命创建时选的
    // （会话本人/实例/显式派生），这里只剩测试注入。
    harness: options?.ct4?.lead?.harness || null,
    model: options?.ct4?.lead?.model ?? null,
    effort: options?.ct4?.lead?.effort ?? null,
    permission_mode: options?.ct4?.lead?.permission_mode ?? null,
    workspace_path: options?.ct4?.lead?.workspace_path ?? null,
  };
  const agents = new AgentService({
    store,
    runtime,
    memory,
    provisioner: memoryProvisioner,
    teams,
    defaultLead: lead,
    instances: providers,
  });
  // CT6：Agent 派生与显式继承（D-046 ②：保留成员身份、显式选择继承、不复制权限、不自动启用）。
  const agentDerivation = new AgentDerivationService({
    store,
    memory,
    provisioner: memoryProvisioner,
    ...(options?.ct6?.inheritance ?? {}),
  });
  // CT6：自我改进提案服务（D-035：仅记录提案与人工审批，不自动应用/替换运行时）。
  const improvementProposals = new ImprovementProposalService({
    store,
    ...(options?.ct6?.improvements ?? {}),
  });
  // CT6：使命洞察服务（周期/任务/预算/记忆/审查/决策摘要）。
  const insights = new InsightsService({
    store,
    missions,
    budget: missionBudget,
    memory,
    ...(options?.ct6?.insights ?? {}),
  });
  // CT3-BE-05：Fresh-Eyes 零记忆审查服务（依赖 memory / missions / runtime）。
  memoryRef = memory;
  const freshEyes = new FreshEyesService({
    store,
    runtime,
    missions,
    memory,
    dataDir: config.dataDir,
    instances: providers,
    grantedToolNames: (sessionId) => {
      const row = store.getSession(sessionId);
      return row === undefined ? [] : toolBridge.grantedTools(row).map((t) => t.name);
    },
    ...(options?.nxm?.freshEyes ?? {}),
  });
  const entrance = new MissionEntranceService({
    store, runtime, missions, budget: missionBudget, agents, teams, instances: providers, memory,
  });
  teams.setApprovalExecutor(async (teamId, kind, payload) => {
    if (kind === "rebind_member") return entrance.executeRebind(teamId, payload);
    if (kind === "mission_memory") {
      // C2：严格监督下被拦的记忆写入，批准后按原参数真写（幂等键
      // 还是周期那枚，批两次也不会写两条）。
      const update = payload["update"] as Record<string, unknown>;
      const result = memory.upsertEntry(
        { kind: "agent", id: String(payload["agent_id"]) },
        {
          scope_id: String(payload["scope_id"]),
          type: update["type"] as never,
          title: String(update["title"]),
          summary: String(update["summary"]),
          body_md: String(update["body_md"]),
          tags: (update["tags"] as string[] | undefined) ?? [],
          source_refs: [],
          ...(update["experience"] !== undefined && update["experience"] !== null ? { experience: update["experience"] as never } : {}),
          idempotency_key: String(payload["idempotency_key"]),
          change_reason: "lead cycle plan (approved)",
        },
      );
      return { memory_entry_id: result.entry.id, created: result.created };
    }
    return null;
  });
  freshEyesRef = freshEyes;
  // CT4-BE-04：NM3 记忆自动化服务 + 后台 worker。没有默认执行器：配置里没给、
  // 任务也借不到来源会话或使命主控的执行器时，runner 直接报「未配置执行器」。
  // （A1 当时用空字符串哨兵占服务内部的旧 mock 兜底，C9 合并后兜底本身删了，哨兵一并退场。）
  const {
    startWorker: automationStartWorker,
    intervalMs: automationIntervalMs,
    runner: automationRunnerOption,
    ...automationServiceOptions
  } = options?.nxmAutomation ?? {};
  const memoryHarness =
    options?.nxmAutomation?.defaultHarness || env["NEXUSCORE_MEMORY_HARNESS"] || null;
  const innerAutomationRunner = new RuntimeMemoryModelRunner({
    runtime,
    store,
    bindInstance: (sessionId, instanceId) => providers.bindSession(sessionId, instanceId),
    ...(memoryHarness !== null ? { defaultHarness: memoryHarness } : {}),
  });
  const automationRunner: MemoryModelRunner = automationRunnerOption ?? innerAutomationRunner;
  const memoryAutomation = new MemoryAutomationService({
    store,
    memory,
    budget: missionBudget,
    missions,
    runner: automationRunner,
    emitMemoryEvent: (sessionId, turnId, type, data) =>
      runtime.recordMemoryEvent(sessionId, turnId, type, data),
    ...automationServiceOptions,
    // 放在展开之后：env 兜底也算数；null 就是没配置，别让展开里的旧值盖回来。
    defaultHarness: memoryHarness,
  });
  // 启动恢复：租约过期的记忆任务回 pending/failed，同步 dream run。
  memoryAutomation.recover();
  // 9.5：按硬件档位解析后台任务（团队运行时/CT 调度/AutoDream）默认轮询周期。
  const resourceBudget = getResourceBudget(store);
  const memoryAutomationWorker = new MemoryAutomationWorker({
    service: memoryAutomation,
    intervalMs: automationIntervalMs ?? resourceBudget.limits.autodream_poll_interval_ms,
  });
  const stopAutomationWorker =
    automationStartWorker === false ? undefined : memoryAutomationWorker.start();
  // 回合完成（succeeded）→ 自动提取入队；异常在服务内吞掉，不影响主流程。
  runtime.subscribe((event) => {
    if (event.type !== "turn.completed") return;
    const data = event.data as { turn_id?: string; status?: string };
    if (
      data.status !== "succeeded" ||
      typeof data.turn_id !== "string" ||
      typeof event.session_id !== "string"
    ) {
      return;
    }
    void memoryAutomation
      .handleTurnCompleted(event.session_id, data.turn_id, data.status)
      .catch(() => {});
  });
  // D-046 ①：使命事件 → 软件内通知（payload 仅摘要字段，不含记忆正文/密钥；event.id 幂等去重）。
  missions.subscribe((event) => {
    try {
      const data = event.data as Record<string, unknown>;
      switch (event.type) {
        case "decision.requested": {
          const title = nestedField(data, "decision", "title");
          notifications.notify({
            missionId: event.mission_id,
            kind: "decision.requested",
            payload: {
              decision_id: nestedField(data, "decision", "id"),
              title: typeof title === "string" ? title : "",
              kind: nestedField(data, "decision", "kind"),
            },
            idempotencyKey: `mission-event:${event.id}`,
          });
          break;
        }
        case "budget.exhausted":
          notifications.notify({
            missionId: event.mission_id,
            kind: "budget.exhausted",
            payload: {
              reason: data["reason"] ?? null,
              message: data["message"] ?? null,
            },
            idempotencyKey: `mission-event:${event.id}`,
          });
          break;
        case "budget.increase_requested":
          notifications.notify({
            missionId: event.mission_id,
            kind: "budget.increase_requested",
            payload: {
              decision_id: nestedField(data, "decision", "id"),
              amount_tokens: data["amount_tokens"] ?? null,
              reason: data["reason"] ?? null,
            },
            idempotencyKey: `mission-event:${event.id}`,
          });
          break;
        case "mission.completed":
          notifications.notify({
            missionId: event.mission_id,
            kind: "mission.completed",
            payload: {
              title: nestedField(data, "mission", "title"),
              reason: data["reason"] ?? null,
            },
            idempotencyKey: `mission-event:${event.id}`,
          });
          break;
        case "review.completed":
          notifications.notify({
            missionId: event.mission_id,
            kind: "review.completed",
            payload: {
              review_run_id: nestedField(data, "review_run", "id"),
              findings_count: data["findings_count"] ?? null,
            },
            idempotencyKey: `mission-event:${event.id}`,
          });
          break;
        case "mission.started":
        case "mission.paused":
        case "mission.resumed":
        case "mission.stopped":
        case "mission.archived":
          notifications.notify({
            missionId: event.mission_id,
            kind: event.type,
            payload: {
              title: nestedField(data, "mission", "title"),
              status: nestedField(data, "mission", "status"),
              reason: data["reason"] ?? null,
            },
            idempotencyKey: `mission-event:${event.id}`,
          });
          break;
        case "cycle.completed":
        case "cycle.failed":
        case "cycle.cancelled":
          notifications.notify({
            missionId: event.mission_id,
            kind: event.type,
            payload: {
              cycle_id: nestedField(data, "cycle", "id"),
              ordinal: nestedField(data, "cycle", "ordinal"),
              reason: data["reason"] ?? data["error"] ?? null,
            },
            idempotencyKey: `mission-event:${event.id}`,
          });
          break;
        default:
          break;
      }
    } catch {
      // 通知失败不影响主流程。
    }
  });
  // 第七阶段遗留：通知不再局限于 5 种使命事件；团队、审批、失败轮次与额度冷却全部幂等入 notification_outbox（仅摘要，不含正文/密钥）。
  teams.subscribe((event) => {
    try {
      const data = event.data as Record<string, unknown>;
      if (
        event.type === "team.completed" ||
        event.type === "team.paused" ||
        event.type === "team.resumed" ||
        event.type === "team.archived" ||
        event.type === "task.waiting" ||
        event.type === "task.adjudicated" ||
        event.type === "discussion.released"
      ) {
        notifications.notify({
          missionId: null,
          kind: event.type,
          payload: {
            team_id: event.team_id,
            team_name: nestedField(data, "team", "name"),
            task_id: nestedField(data, "task", "id") ?? null,
            reason: data["reason"] ?? data["action"] ?? null,
          },
          idempotencyKey: `team-event:${event.team_id}:${event.seq}`,
        });
      }
    } catch {
      // 通知失败不影响主流程。
    }
  });
  runtime.subscribe((event) => {
    try {
      const data = event.data as Record<string, unknown>;
      if (event.type === "approval.requested" || event.type === "approval.resolved") {
        notifications.notify({
          missionId: null,
          kind: event.type,
          payload: {
            session_id: event.session_id,
            approval_id: data["request_id"] ?? data["id"] ?? null,
            decision: data["decision"] ?? null,
          },
          idempotencyKey: `runtime-event:${event.seq}`,
        });
      } else if (event.type === "turn.completed" && data["status"] === "failed") {
        notifications.notify({
          missionId: null,
          kind: "turn.failed",
          payload: {
            session_id: event.session_id,
            turn_id: data["turn_id"] ?? null,
            error_code: nestedField(data, "error", "code"),
          },
          idempotencyKey: `runtime-event:${event.seq}`,
        });
      }
    } catch {
      // 通知失败不影响主流程。
    }
  });
  // CT4-BE-06：真实使命周期执行器（依赖 memory/provisioner/agents/teams/decisions/budget 均已就绪）；
  // MissionWorker 默认注入真实执行器，`ct4.cycleExecutor === "stub"` 时保留 CT1 占位周期回退。
  const clockNow = options?.missions?.worker?.now ?? options?.missions?.service?.now;
  const missionExecutor = new MissionCycleExecutor({
    store,
    runtime,
    service: missions,
    budget: missionBudget,
    decisions,
    memory,
    provisioner: memoryProvisioner,
    agents,
    teams,
    leadSpec: (missionId) => entrance.leadSpec(missionId),
    executeRebind: (teamId, payload) => entrance.executeRebind(teamId, payload),
    runReview: (missionId, body) => freshEyes.runReview(missionId, body as never),
    ...(clockNow !== undefined ? { now: clockNow } : {}),
    ...(options?.ct4?.leadPlanReserveTokens !== undefined
      ? { leadPlanReserveTokens: options.ct4.leadPlanReserveTokens }
      : {}),
    ...(options?.ct4?.turnTimeoutMs !== undefined ? { turnTimeoutMs: options.ct4.turnTimeoutMs } : {}),
    ...(options?.ct4?.pollIntervalMs !== undefined
      ? { pollIntervalMs: options.ct4.pollIntervalMs }
      : {}),
  });
  const missionWorker = new MissionWorker({
    store,
    service: missions,
    intervalMs: resourceBudget.limits.mission_poll_interval_ms,
    ...(options?.missions?.worker ?? {}),
    ...(options?.ct4?.cycleExecutor === "stub" ? {} : { cycleExecutor: missionExecutor }),
  });
  const worker = new TeamWorker({
    store,
    dataDir: config.dataDir,
    runtime,
    service: teams,
    dispatch,
    budget,
    isolation,
    intervalMs: resourceBudget.limits.team_poll_interval_ms,
    // 实例/供应商的重试次数封顶唤醒重试（测试可以覆盖）。
    runRetries: (sessionId) => providers.retriesForSession(sessionId),
    // 每额度池并发上限：把成员会话解析到绑定实例所属的额度池。
    poolForSession: (sessionId) => {
      const instId = providers.instanceForSession(sessionId);
      return instId === null ? null : providers.quotaPoolForInstance(instId);
    },
    ...(options?.teams?.worker ?? {}),
  });
  runtime.recover();
  install.recover();
  // worker.recover 必须在 runtime.recover 之后：它要读轮次终态。
  worker.recover();
  // 隔离恢复在 worker.recover 之后：attempt 已落终态，可按终态合并或丢弃。
  await isolation.recoverAll();
  // 预算恢复在 worker.recover 之后：此时 attempt 已落终态，可按终态结算/释放残留预留。
  budget.recoverAll();
  // 使命恢复在 team/isolation/budget 恢复之后：周期残留此时已可安全判定。
  missionWorker.recover();
  const stopWorker = options?.teams?.startWorker === false ? undefined : worker.start();
  const stopMissionWorker =
    options?.missions?.startWorker === false ? undefined : missionWorker.start();
  const memoryCanary = new MemoryCanaryService({
    runtime,
    store,
    takeover: memoryTakeover,
    dataDir: config.dataDir,
    describe: async (harness) =>
      (await runtime.listHarnesses()).find((d) => d.id === harness) ?? null,
    instanceHome: (instanceId) => providers.getInstance(instanceId).home_path,
    bindInstance: (sessionId, instanceId) => {
      providers.bindSession(sessionId, instanceId);
    },
  });
  const work = new WorkService(store, runtime, {
    memoryProject: (path) => memoryScopeBinder.projectForWorkspace(path),
    privateSessionIds: () => memory.backupExcludedSessionIds(),
    bindInstance: (sessionId, instanceId) => providers.bindSession(sessionId, instanceId),
  });
  // D5：旧会话/团队/使命按真实目录归组。目录没了的留 null。
  work.backfill();
  const desktop = new DesktopLifecycleService({
    store,
    audit: securityAudit,
    instanceLockFile: instanceLock?.file ?? null,
    ...(clockNow !== undefined ? { now: clockNow } : {}),
    getActiveCounts: () => {
      const activeMissions = store.listMissions({}).filter((m) => !["archived", "completed", "draft"].includes(m.status));
      const activeWakes = scheduling.wakes.list({ status: "active" });
      const nextWakeAt = activeWakes.find((w) => w.next_wake_at)?.next_wake_at ?? null;
      return {
        active_missions: activeMissions.length,
        active_wakes: activeWakes.length,
        active_turns: runtime.liveSessionIds().length,
        next_wake_at: nextWakeAt,
      };
    },
  });
  const scheduling: SchedulingServices = {
    wakes: new WakeService(store, runtime, clockNow, undefined, () => desktop.presenceOverlay()),
    extensions: new ExtensionService(store),
    ops: new OpsService(store, runtime),
    budgetFace: new BudgetFaceService(store),
    store,
    providers,
  };
  // B13：唤醒 tick 和使命/团队 worker 同节奏但独立——一个使命长回合
  // 不该拖住会话唤醒。紧急停止时不触发。
  const { emergencyStopActive } = await import("./scheduling/ops.js");
  // D10：崩在触发中途的唤醒标 unknown，不自动补发（见 wakes.recover）。
  scheduling.wakes.recover();
  const wakeTimer = options?.missions?.startWorker === false ? null : setInterval(() => {
    if (!emergencyStopActive(store)) {
      void scheduling.wakes.tick().catch((error: unknown) => {
        // D11：唤醒 tick 的失败以前整层吞掉，用户只看到唤醒不动。
        recordWorkerError(store, "wakes", error);
      });
    }
  }, 5000);
  if (wakeTimer && typeof wakeTimer.unref === "function") wakeTimer.unref();
  const quotaCenter = new QuotaCenterService({
    store,
    providers,
    breakers: runtime.breakers,
    emergencyStop,
    resumeSessionQueue: (sessionId) => runtime.drainQueue(sessionId),
    onCooldownEvent: ({ kind, cooldown }) => {
      try {
        securityAudit.record({
          actor: "quota-center",
          action: `quota.cooldown.${kind}`,
          objectKind: "quota_cooldown",
          objectId: cooldown.id,
          result: "allowed",
          authorization: kind === "resumed" ? "cooldown_expired_auto_resume" : "quota_center",
          detail: {
            harness: cooldown.harness,
            instance_id: cooldown.instance_id,
            provider_id: cooldown.provider_id,
            until_at: cooldown.until_at,
            resumed_summary: cooldown.resumed_summary,
          },
        });
        notifications.notify({
          missionId: null,
          kind: `quota.cooldown.${kind}`,
          payload: {
            cooldown_id: cooldown.id,
            harness: cooldown.harness,
            instance_id: cooldown.instance_id,
            provider_id: cooldown.provider_id,
            until_at: cooldown.until_at,
          },
          idempotencyKey: `quota-cooldown:${kind}:${cooldown.id}`,
        });
      } catch {
        // 审计与通知写入失败不挡续跑。
      }
    },
  });
  runtime.setBreakerOpenedHook((state) => {
    quotaCenter.onBreakerOpened(state);
  });
  if (options?.missions?.startWorker !== false) quotaCenter.start(15_000);
  let boundPort = config.port;
  const nodes = new NodeService({
    store,
    identity,
    audit: securityAudit,
    defaultHost: () => config.host,
    defaultPort: () => boundPort,
    workspaceRoot: join(config.dataDir, "node-workspace"),
    ...(clockNow !== undefined ? { now: clockNow } : {}),
  });
  const nodeWsHub = new NodeWsHub(nodes, identity, clockNow);
  const phoneControl = new PhoneControlService({
    store,
    nodes,
    audit: securityAudit,
    emergencyStop,
    wsHub: nodeWsHub,
    ...(clockNow !== undefined ? { now: clockNow } : {}),
  });
  let server: Awaited<ReturnType<typeof startServer>>;
  const safeStop = (fn?: () => unknown): void => {
    try { fn?.(); } catch { /* 单项关闭失败不挡其余资源与锁释放 */ }
  };
  try {
    server = await startServer(config, runtime, {
    log: env["NEXUSCORE_LOG"] === "1",
    install,
    backup,
    teams,
    m4: { profiles, dispatch, budget, isolation },
    missions,
    ct2: { decisions, budget: missionBudget, entrance },
    nxm: { memory, freshEyes, automation: memoryAutomation, scopeBinder: memoryScopeBinder, takeover: memoryTakeover, canary: memoryCanary, dataDir: config.dataDir },
    ct4: { agents },
    uiPacks,
    ct5: { notifications },
    ct6: { inheritance: agentDerivation, improvements: improvementProposals, insights },
    executorAssignments: {
      mission_lead: lead.harness ?? null,
      memory_automation: memoryHarness,
    },
    identity,
    store,
    a4: { providers, credentials, auth },
    settings,
    toolBridge,
    security: { audit: securityAudit, emergencyStop, diagnostics: new DiagnosticsService(store, config.dataDir) },
    scheduling,
    quotaCenter,
    work,
    desktop,
    nodes,
    nodeWsHub,
    phoneControl,
  });
    const addr = server.app.server.address();
    if (typeof addr === "object" && addr !== null) boundPort = addr.port;
  } catch (error) {
    safeStop(() => nodeWsHub.close());
    safeStop(() => quotaCenter.stop());
    safeStop(() => { if (wakeTimer) clearInterval(wakeTimer); });
    safeStop(stopMissionWorker);
    safeStop(stopWorker);
    safeStop(stopAutomationWorker);
    safeStop(() => memoryAutomationWorker.stop());
    safeStop(() => store.close());
    safeStop(() => memory.close());
    throw error;
  }
  let closePromise: Promise<void> | null = null;
  const closeApp = (): Promise<void> => {
    if (closePromise !== null) return closePromise;
    closePromise = (async () => {
      safeStop(() => nodeWsHub.close());
      safeStop(() => quotaCenter.stop());
      safeStop(() => { if (wakeTimer) clearInterval(wakeTimer); });
      safeStop(stopMissionWorker);
      safeStop(stopWorker);
      safeStop(stopAutomationWorker);
      safeStop(() => memoryAutomationWorker.stop());
      // B13-4 / B14：退出前取消全部活跃轮次并短等进程树清理，防止子进程变孤儿继续烧额度。
      try {
        await runtime.cancelAll();
        const drainDeadline = Date.now() + 3000;
        while (runtime.liveSessionIds().length > 0 && Date.now() < drainDeadline) {
          await new Promise((r) => setTimeout(r, 50));
        }
      } catch {
        // 清理失败不阻断后续关库与释放单实例锁。
      }
      // 即使 server.close / store.close 抛异常也要尽力关完所有资源并释放单实例锁。
      try {
        await server.close();
      } finally {
        safeStop(() => store.close());
        safeStop(() => memory.close());
        safeStop(() => instanceLock?.release());
      }
    })();
    return closePromise;
  };
  desktop.setQuitHandler(() => {
    void closeApp();
  });
  return {
    server,
    store,
    runtime,
    install,
    backup,
    teams,
    profiles,
    dispatch,
    budget,
    budgetGate,
    quotaCenter,
    isolation,
    missions,
    missionWorker,
    missionExecutor,
    entrance,
    decisions,
    missionBudget,
    memory,
    memoryScopeBinder,
    freshEyes,
    agents,
    memoryProvisioner,
    memoryAutomation,
    memoryAutomationWorker,
    worker,
    uiPacks,
    notifications,
    agentDerivation,
    improvementProposals,
    insights,
    config,
    identity,
    providers,
    credentials,
    toolBridge,
    memoryTakeover,
    memoryCanary,
    securityAudit,
    emergencyStop,
    scheduling,
    work,
    desktop,
    nodes,
    nodeWsHub,
    phoneControl,
    close: closeApp,
  };
}

/**
 * C1 单实例：先拿数据目录的锁再开库。同目录第二个 runtime 直接拒绝，
 * 启动中途失败要把锁还回去，不然修好配置也起不来。
 */
export async function createApp(
  ...args: Parameters<typeof createAppInner>
): Promise<AppHandle> {
  const [env = process.env, adapters, options] = args;
  const lock = acquireInstanceLock(resolveConfig(env).dataDir);
  try {
    return await createAppInner(env, adapters, options, lock);
  } catch (error) {
    lock.release();
    throw error;
  }
}
