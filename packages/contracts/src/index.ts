export {
  SUPPORTED_LOCALES,
  DEFAULT_LOCALE,
  loc,
  isLocalizedText,
  resolveLocalized,
  parseAcceptLanguage,
} from "./i18n.js";
export type { SupportedLocale, LocalizedText } from "./i18n.js";

export {
  API_VERSION,
  ADAPTER_PROTOCOL_VERSION,
} from "./version.js";

export {
  ERROR_AREAS,
  ERROR_CODES,
  ERROR_HTTP_STATUS,
  errorBodySchema,
  errorEnvelopeSchema,
  NxcError,
} from "./errors.js";
export type { ErrorArea, ErrorCode, ErrorBody, ErrorEnvelope } from "./errors.js";

export {
  SESSION_KINDS,
  SESSION_STATUSES,
  sessionViewSchema,
  attachmentViewSchema,
  createSessionBodySchema,
  patchSessionBodySchema,
  postMessageBodySchema,
} from "./session.js";
export type {
  SessionKind,
  SessionStatus,
  SessionView,
  CreateSessionBody,
  PatchSessionBody,
  PostMessageBody,
  AttachmentView,
} from "./session.js";

export {
  PERMISSION_PRESETS,
  DEFAULT_PERMISSION_PRESET,
  FULL_ACCESS_NATIVE_MODES,
  PERMISSION_PRESET_LABELS,
  APPROVAL_CHANNELS,
  APPROVAL_ITEM_KINDS,
  APPROVAL_ITEM_STATUSES,
  APPROVAL_DECISIONS,
  APPROVAL_RISK_LEVELS,
  APPROVAL_ACTION_KINDS,
  approvalItemSchema,
  approvalListQuerySchema,
  approvalDecideBodySchema,
  approvalBatchDecideBodySchema,
  isPermissionPreset,
} from "./approvals.js";
export type {
  PermissionPreset,
  ApprovalChannel,
  ResolvedPermission,
  ApprovalItemKind,
  ApprovalItemStatus,
  ApprovalDecisionKind,
  ApprovalRiskLevel,
  ApprovalActionKind,
  ApprovalItem,
  ApprovalDecideBody,
  ApprovalBatchDecideBody,
  NativeApprovalRequest,
  ApprovalOutcome,
  ApprovalCallback,
} from "./approvals.js";

export {
  AUTH_STATES,
  AVAILABILITIES,
  CAPABILITY_KEYS,
  DETECTION_SOURCES,
  harnessDetectionSchema,
  CAPABILITY_LEVELS,
  HARNESS_KINDS,
  INSTALL_STATES,
  UNVERIFIED,
  VERIFICATION_LEVELS,
  capabilityClaimSchema,
  capabilityClaimsSchema,
  capabilitySatisfied,
  deriveAvailability,
  harnessCapabilitiesSchema,
  harnessModelSchema,
  harnessDescriptorSchema,
  harnessVerificationSchema,
  honestStateOf,
  isHonestlyRecommended,
} from "./harness.js";
export type {
  AuthState,
  Availability,
  CapabilityClaim,
  CapabilityClaims,
  CapabilityKey,
  CapabilityLevel,
  HarnessCapabilities,
  HarnessKind,
  HarnessModel,
  HarnessDescriptor,
  HarnessVerification,
  HonestState,
  DetectionSource,
  HarnessDetection,
  InstallState,
  VerificationLevel,
} from "./harness.js";
// A1：能力矩阵单一事实源（验证轴 + 能力等级只许写在 capability-matrix.ts）。
export {
  CAPABILITY_MATRIX,
  UNKNOWN_HARNESS_ENTRY,
  capabilityMatrixEntry,
} from "./capability-matrix.js";
export type { CapabilityMatrixEntry } from "./capability-matrix.js";

export {
  TURN_STATUSES,
  usageSchema,
  turnErrorSchema,
  eventDataSchemas,
  eventSchema,
  eventsQuerySchema,
  eventsPageSchema,
  wsClientMessageSchema,
} from "./events.js";
export type {
  TurnStatus,
  Usage,
  TurnError,
  EventType,
  EventDataMap,
  NexusEvent,
  EventsPage,
  WsServerMessage,
} from "./events.js";

export {
  INSTALLABLE_KINDS,
  DETECTED_VIAS,
  SLOT_STATUSES,
  INSTALL_JOB_STATUSES,
  INSTALL_JOB_PHASES,
  slotSourceSchema,
  slotInfoSchema,
  installSourceSchema,
  installOverviewItemSchema,
  onboardingStateSchema,
  installOverviewSchema,
  installJobErrorSchema,
  installJobSchema,
  installVersionsSchema,
  createInstallJobBodySchema,
  deleteSlotBodySchema,
  DIAGNOSTIC_STATUSES,
  diagnosticCheckSchema,
  slotCompatibilitySchema,
  environmentDiagnosticsSchema,
  manualGuideSchema,
  manualPathBodySchema,
  slotLockBodySchema,
  installUpdateSchema,
  installVersionInfoSchema,
} from "./install.js";
export type {
  InstallableKind,
  DetectedVia,
  SlotStatus,
  InstallJobStatus,
  InstallJobPhase,
  SlotSource,
  SlotInfo,
  InstallSource,
  InstallOverviewItem,
  OnboardingState,
  InstallOverview,
  InstallJobError,
  InstallJob,
  InstallVersions,
  CreateInstallJobBody,
  DeleteSlotBody,
  DiagnosticStatus,
  DiagnosticCheck,
  SlotCompatibility,
  EnvironmentDiagnostics,
  ManualGuide,
  ManualPathBody,
  InstallUpdate,
  InstallVersionInfo,
} from "./install.js";

export {
  BACKUP_CATEGORIES,
  BACKUP_PRESET_IDS,
  BACKUP_JOB_STATUSES,
  userBackupPresetSchema,
  backupJobSchema,
  backupSummarySchema,
  restorePreviewSchema,
  createBackupBodySchema,
  saveUserPresetBodySchema,
  importBackupBodySchema,
  restorePreviewBodySchema,
  createRestoreBodySchema,
} from "./backup.js";
export type {
  BackupCategory,
  BackupPresetId,
  UserBackupPreset,
  BackupJobStatus,
  BackupJob,
  BackupSummary,
  RestorePreview,
  CreateBackupBody,
  SaveUserPresetBody,
  ImportBackupBody,
  RestorePreviewBody,
  CreateRestoreBody,
} from "./backup.js";

export {
  TEAM_STATUSES,
  TEAM_MEMBER_ROLES,
  TEAM_MEMBER_STATUSES,
  TEAM_TASK_STATUSES,
  TEAM_ATTEMPT_STATUSES,
  TEAM_MESSAGE_KINDS,
  TEAM_DELIVERY_STATUSES,
  TEAM_EVENT_TYPES,
  teamSchema,
  teamMemberSchema,
  teamArtifactSchema,
  teamTaskSchema,
  teamAttemptSchema,
  teamMessageSchema,
  teamDeliverySchema,
  teamEventSchema,
  teamMemberSpecSchema,
  createTeamBodySchema,
  addTeamMemberBodySchema,
  patchTeamMemberBodySchema,
  createTeamTaskBodySchema,
  patchTeamTaskBodySchema,
  sendTeamMessageBodySchema,
  teamEventsQuerySchema,
  patchTeamBodySchema,
  adjudicateTeamTaskBodySchema,
  completeTeamBodySchema,
  replaceTeamMemberBodySchema,
  acceptanceCheckSchema,
  TEAM_TASK_KINDS,
  patchHandoffBodySchema,
  TEAM_IDENTITY_TOKEN_PREFIX,
  TEAM_IDENTITY_SCOPES_LEAD,
  TEAM_IDENTITY_SCOPES_MEMBER,
  TEAM_IDENTITY_SOURCES,
  teamIdentitySchema,
  rotateTeamIdentityBodySchema,
  verifyTeamMessageIdentityResponseSchema,
} from "./team.js";
export type {
  TeamStatus,
  TeamMemberRole,
  TeamMemberStatus,
  TeamTaskStatus,
  TeamAttemptStatus,
  TeamMessageKind,
  TeamDeliveryStatus,
  TeamEventType,
  Team,
  TeamMemberSpec,
  TeamMember,
  TeamArtifact,
  TeamTask,
  TeamAttempt,
  TeamMessage,
  TeamDelivery,
  TeamEvent,
  CreateTeamBody,
  AddTeamMemberBody,
  PatchTeamMemberBody,
  CreateTeamTaskBody,
  PatchTeamTaskBody,
  SendTeamMessageBody,
  TeamEventsQuery,
  PatchTeamBody,
  AdjudicateTeamTaskBody,
  CompleteTeamBody,
  ReplaceTeamMemberBody,
  AcceptanceCheck,
  TeamTaskKind,
  PatchHandoffBody,
  TeamIdentitySource,
  TeamIdentity,
  RotateTeamIdentityBody,
  VerifyTeamMessageIdentityResponse,
} from "./team.js";

export { SERVER_OWNED_EVENT_TYPES } from "./adapter.js";
export type {
  ServerOwnedEventType,
  AdapterEventType,
  AdapterEvent,
  AdapterRunInput,
  InstanceRunContext,
  ProviderRunContext,
  AdapterRun,
  HarnessAdapter,
  ToolChannelHandle,
  InjectionDelivery,
} from "./adapter.js";

export {
  PROFILE_SOURCES,
  profileRatingsSchema,
  profileSubjectiveSchema,
  profileObservedSchema,
  capabilityProfileSchema,
  profileComboKey,
  createProfileBodySchema,
  patchProfileBodySchema,
} from "./profile.js";
export type {
  ProfileSource,
  ProfileRatings,
  ProfileSubjective,
  ProfileObserved,
  CapabilityProfile,
  ProfileKeyParts,
  CreateProfileBody,
  PatchProfileBody,
} from "./profile.js";

export {
  ISOLATION_MODES,
  ISOLATION_EFFECTIVE_MODES,
  ISOLATION_STATUSES,
  taskIsolationSchema,
  mergeIsolationBodySchema,
  rollbackIsolationBodySchema,
} from "./isolation.js";
export type {
  IsolationMode,
  IsolationEffectiveMode,
  IsolationStatus,
  TaskIsolation,
  MergeIsolationBody,
  RollbackIsolationBody,
} from "./isolation.js";

export {
  BUDGET_RESERVATION_STATUSES,
  DEFAULT_TEAM_HARD_CAP_TOKENS,
  DEFAULT_UNKNOWN_RESERVE_TOKENS,
  DEFAULT_SOFT_RATIO,
  budgetReservationSchema,
  teamMemberBudgetSchema,
  teamBudgetStatusSchema,
  patchTeamBudgetBodySchema,
  budgetReservationsQuerySchema,
  TEAM_BUDGET_PERIODS,
  USAGE_SEMANTICS,
  DEFAULT_USAGE_SEMANTICS,
  usageSemanticsOf,
  totalFromUsage,
  effectiveInputTokens,
  normalizedUsageTotals,
  cacheHitRate,
  MODEL_CALL_ENTRIES,
  laneOfEntry,
  DEFAULT_ENTRY_RESERVE_TOKENS,
  quotaWindowSchema,
  quotaPoolSchema,
  USAGE_RECEIPT_STATUSES,
  usageReceiptSchema,
  ledgerGroupSchema,
  ledgerSummarySchema,
  budgetDenialSchema,
  patchGlobalBudgetBodySchema,
  QUOTA_CENTER_SOURCES,
  QUOTA_CENTER_WINDOW_KINDS,
  QUOTA_CENTER_UNITS,
  QUOTA_COOLDOWN_STATES,
  quotaWindowStatusSchema,
  quotaCooldownSchema,
  quotaCenterSnapshotSchema,
  upsertQuotaWindowBodySchema,
  enterCooldownBodySchema,
} from "./budget.js";
export type {
  BudgetReservationStatus,
  BudgetReservation,
  TeamMemberBudget,
  TeamBudgetStatus,
  PatchTeamBudgetBody,
  BudgetReservationsQuery,
  TeamBudgetPeriod,
  UsageComponents,
  UsageSemantics,
  NormalizedUsageTotals,
  UsageTotalSource,
  ModelCallEntry,
  ModelCallLane,
  QuotaWindow,
  QuotaPool,
  ModelPricing,
  QuotaCallIdentity,
  QuotaSupply,
  UsageReceiptStatus,
  UsageReceipt,
  LedgerGroup,
  LedgerSummary,
  BudgetDenial,
  PatchGlobalBudgetBody,
  QuotaCenterSource,
  QuotaCenterWindowKind,
  QuotaCenterUnit,
  QuotaCooldownState,
  QuotaWindowStatus,
  QuotaCooldown,
  QuotaCenterSnapshot,
  UpsertQuotaWindowBody,
  EnterCooldownBody,
} from "./budget.js";

export {
  DISPATCH_STRATEGIES,
  dispatchWeightsSchema,
  DEFAULT_DISPATCH_WEIGHTS,
  dispatchBlockerSchema,
  dispatchEstimateSchema,
  dispatchCandidateSchema,
  dispatchBudgetSummarySchema,
  dispatchDecisionSchema,
  dispatchRecommendBodySchema,
  dispatchRuleSchema,
  createDispatchRuleBodySchema,
  patchDispatchRuleBodySchema,
  dispatchRuleMatchSchema,
  matchDispatchRuleBodySchema,
  dispatchRecordSchema,
  reassignTeamTaskBodySchema,
  teamPolicySchema,
  patchTeamPolicyBodySchema,
} from "./dispatch.js";
export type {
  DispatchStrategy,
  DispatchWeights,
  DispatchBlocker,
  DispatchEstimate,
  DispatchCandidate,
  DispatchBudgetSummary,
  DispatchDecision,
  DispatchRecommendBody,
  DispatchRecord,
  ReassignTeamTaskBody,
  TeamPolicy,
  PatchTeamPolicyBody,
  DispatchRule,
  CreateDispatchRuleBody,
  PatchDispatchRuleBody,
  DispatchRuleMatch,
  MatchDispatchRuleBody,
} from "./dispatch.js";

// CT0 追加：使命（CT）契约模块（值 + 类型全量导出）。
export * from "./ct/presets.js";
export * from "./ct/cycle.js";
export * from "./ct/mission.js";
export * from "./ct/agent.js";
export * from "./ct/policy.js";
export * from "./ct/decision.js";
export * from "./ct/mission-events.js";
export * from "./ct/runtime.js";
export * from "./ct/mission-budget.js";
export * from "./ct/memory.js";
export * from "./ct/review.js";
// CT4 追加：Lead 周期规划契约。
export * from "./ct/lead-plan.js";
// CT1 追加：使命 API 请求/响应契约（仅被 index 导出，其它模块不 import）。
export * from "./ct/mission-api.js";
// B11/B12：对话建契约（intake）+ 反馈入周期。
export * from "./ct/mission-intake.js";
// CT3 追加：NexusMemory 契约模块（nxm/*）。
export * from "./nxm/scopes.js";
export * from "./nxm/entries.js";
export * from "./nxm/tools.js";
export * from "./nxm/legacy.js";
export * from "./nxm/fresh-eyes.js";
// CT4 追加：NexusMemory 自动化契约（自动提取 / AutoDream）。
export * from "./nxm/automation.js";
// C10 追加：七家记忆接管（五态/严格兼容/核验记录/规则可见）。
export * from "./nxm/takeover.js";
export * from "./nxm/transparency.js";
// D-045 追加：可替换 UI 包契约（清单 / 视图 / 管理 API / 桥上下文）。
export * from "./ui-pack.js";
// CT5 追加：软件内通知 / 会话记忆设置 / 记忆导出导入与规则提案 / 审查列表契约。
export * from "./ct5.js";
// CT6 追加：Agent 派生与显式继承 / 自我改进提案 / 使命洞察契约。
export * from "./ct6.js";


// A4 追加：供应商/实例/凭据/订阅账号/额度池/受管配置。contract-v2 仍是草案，
// 这里是真在跑的形状。A4 的窗口叫 SubscriptionQuotaWindow（账号观测值），
// B 的 QuotaWindow 是账本池窗口，两者同名过一次，合并时改开，翻译在 budget/quota-supply。
export * from "./providers.js";
// A6 追加：认证方式声明、登录状态机、已有原生配置导入。
export * from "./harness-auth.js";
// A9：错误分类枚举从草案转正（公共运行时和断路器真在用它）。
export { HARNESS_ERROR_CLASSES, type HarnessErrorClass } from "./contract-v2.js";
// A5 追加：逐家模型/原生资产声明、模型目录、有效配置、连接测试三档、全局默认。
export * from "./settings.js";

// A10/A11 追加：Node engines 判断（打包门槛、安装预检、环境诊断共用一份）。
export * from "./engines.js";

// 多端节点通信协议（阶段 1）与手机操控授权骨架（阶段 4）。
export * from "./nodes.js";
export * from "./phone-control.js";
