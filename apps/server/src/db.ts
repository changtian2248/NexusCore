import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import type { SessionView, TurnStatus } from "@nexuscore/contracts";
import { nestedTransaction, openGuardedDatabase, type DatabaseSnapshot } from "./db-guard.js";

export interface SessionRow {
  id: string;
  title: string;
  harness: string;
  harness_locked: number;
  harness_session_id: string | null;
  harness_slot: string | null;
  harness_profile: string | null;
  model: string | null;
  effort: string | null;
  permission_mode: string | null;
  workspace_path: string | null;
  status: SessionView["status"];
  adapter_protocol_version: number;
  created_at: string;
  updated_at: string;
  /** CT0：所属使命；普通会话为 null / 缺省。 */
  mission_id?: string | null;
  /**
   * C7/S3-11：会话种类（user_chat/team_member/mission_member/internal），
   * 服务端写入。内部会话靠这个字段识别，不再靠标题前缀——用户把普通会话
   * 起名「NexusMemory 笔记」不该被静默关记忆。
   */
  kind?: string;
  /** B4：原生续接失败后待投的结构化交接（投一次即清）。 */
  pending_handoff?: string | null;
  /** D5：项目一等引用（v19）。workspace_path 是兼容字段。 */
  project_id?: string | null;
  /** D2：归档时刻（v19）。null = 活跃。 */
  archived_at?: string | null;
}

export interface TurnRow {
  id: string;
  session_id: string;
  ordinal: number;
  user_item_id: string;
  user_text: string;
  status: TurnStatus;
  harness_session_id: string | null;
  error_json: string | null;
  usage_json: string | null;
  started_at: string;
  ended_at: string | null;
  adapter_protocol_version: number;
}

/** C1 服务端签发的凭据行。只存哈希，明文只在签发那一次响应里出现。 */
export interface IdentityCredentialRow {
  id: string;
  principal_kind: string;
  principal_id: string;
  token_hash: string;
  scopes_json: string;
  created_at: string;
  expires_at: string | null;
  revoked_at: string | null;
  last_used_at: string | null;
}

export interface InstallJobRow {
  id: string;
  harness_id: string;
  version: string;
  slot_id: string;
  status: string;
  phase: string | null;
  progress_message: string | null;
  created_at: string;
  started_at: string | null;
  ended_at: string | null;
  error_json: string | null;
  log_tail_json: string;
}

export interface EventRow {
  seq: number;
  session_id: string;
  turn_id: string | null;
  ts: string;
  type: string;
  data_json: string;
}

export interface TeamRow {
  id: string;
  name: string;
  parent_session_id: string;
  status: string;
  lead_member_id: string | null;
  max_messages: number;
  max_members?: number;
  discussion_turn_budget?: number;
  discussion_turns_used?: number;
  broadcast_cooldown_seconds?: number;
  closeout_json?: string | null;
  workspace_path?: string | null;
  project_id?: string | null;
  created_at: string;
  updated_at: string;
}

export interface TeamMemberRow {
  id: string;
  team_id: string;
  name: string;
  role: string;
  harness_id: string;
  harness_slot: string | null;
  harness_profile: string | null;
  model: string | null;
  effort: string | null;
  permission_mode: string | null;
  writable_scope_json: string | null;
  status: string;
  session_id: string;
  last_error_json: string | null;
  instance_id?: string | null;
  removed_at?: string | null;
  last_seen_at?: string | null;
  workspace_path?: string | null;
  created_at: string;
  updated_at: string;
}

export interface TeamTaskRow {
  id: string;
  team_id: string;
  title: string;
  description: string;
  acceptance: string | null;
  assignee_member_id: string | null;
  status: string;
  priority: number;
  depends_on_json: string;
  writable_scope_json: string | null;
  artifacts_json: string;
  max_attempts: number;
  attempt_count: number;
  result_summary: string | null;
  created_by_member_id: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  ended_at: string | null;
  /** M4：是否自动派单（0/1），旧调用点可省略。 */
  auto_dispatch?: number;
  /** M4：最近一次派单决策/阻塞摘要。 */
  dispatch_json?: string | null;
  status_reason?: string | null;
  result_json?: string | null;
  task_kind?: string;
  acceptance_checks_json?: string | null;
  acceptance_commands_approved?: number;
  include_dirty_workspace?: number;
  rework_count?: number;
  gate_json?: string | null;
  gate_pending?: number;
  handoff_id?: string | null;
  /** B12：lead 分配的任务硬配额；null = 只受使命/团队池约束。 */
  budget_tokens?: number | null;
  /** B8：1 = 用户锁定（故障停等人），0 = 自动/lead 指派（故障可改派）。 */
  assignment_locked?: number;
  /** B8：结构化派单契约（类别/复杂度/工具/权限/上下文估计）JSON。 */
  dispatch_contract_json?: string | null;
}

export interface TeamAttemptRow {
  id: string;
  task_id: string;
  member_id: string;
  team_id: string;
  attempt_no: number;
  status: string;
  session_id: string;
  turn_id: string | null;
  error_json: string | null;
  usage_json: string | null;
  result_text: string | null;
  created_at: string;
  started_at: string | null;
  ended_at: string | null;
  /** M4：关联的隔离记录。 */
  isolation_id?: string | null;
  /** M4：关联的预算预留记录。 */
  reservation_id?: string | null;
  acceptance_json?: string | null;
}

export interface TeamMessageRow {
  id: string;
  client_message_id: string | null;
  team_id: string;
  from_member_id: string;
  kind: string;
  to_member_id: string | null;
  body: string;
  /** 0 / 1。B5 起 worker 不再代发；只留历史行。 */
  auto_reply: number;
  sender_kind?: string;
  in_reply_to_message_id: string | null;
  identity_source?: string | null;
  identity_credential_id?: string | null;
  identity_fingerprint?: string | null;
  identity_digest?: string | null;
  created_at: string;
}

export interface TeamDeliveryRow {
  id: string;
  team_id: string;
  message_id: string;
  recipient_member_id: string;
  seq: number;
  status: string;
  delivered_at: string | null;
  delivered_turn_id: string | null;
  claimed_at?: string | null;
  acknowledged_at?: string | null;
  /** 唤醒真失败过几次（限流等窗口的不计）；上限是实例的重试次数。 */
  wake_attempts?: number;
  /** 退避/冷却到点之前不许再投。null = 现在就能投。 */
  next_attempt_at?: string | null;
  last_error_json?: string | null;
  validation_error: string | null;
  file_rel: string;
  created_at: string;
}

export interface TeamEventRow {
  seq: number;
  team_id: string;
  ts: string;
  type: string;
  data_json: string;
}

// ── M4（迁移 4）：能力画像 / 团队策略 / 预算 / 隔离 ──

export interface CapabilityProfileRow {
  id: string;
  combo_key: string;
  harness_id: string;
  harness_slot: string | null;
  harness_profile: string | null;
  provider: string | null;
  model: string | null;
  effort: string | null;
  label: string;
  subjective_json: string;
  observed_json: string;
  source: string;
  user_overridden: number;
  created_at: string;
  updated_at: string;
}

export interface TeamPolicyRow {
  team_id: string;
  strategy: string;
  weights_json: string | null;
  default_auto_dispatch: number;
  isolation_mode: string;
  auto_merge: number;
  updated_at: string;
}

export interface TeamBudgetRow {
  team_id: string;
  hard_cap_tokens: number | null;
  soft_cap_tokens: number | null;
  unknown_reserve_tokens: number;
  created_at: string;
  updated_at: string;
  /** B3：none/daily/weekly/monthly。旧行迁移后是 none（终身累计，照实标）。 */
  period?: string;
}

export interface TeamMemberBudgetRow {
  member_id: string;
  team_id: string;
  hard_cap_tokens: number | null;
  updated_at: string;
}

export interface BudgetReservationRow {
  id: string;
  team_id: string;
  member_id: string;
  task_id: string | null;
  attempt_id: string | null;
  turn_id: string | null;
  reserved_tokens: number;
  settled_tokens: number | null;
  status: string;
  created_at: string;
  updated_at: string;
}

export interface TaskIsolationRow {
  id: string;
  team_id: string;
  task_id: string;
  attempt_id: string | null;
  member_id: string;
  mode: string;
  main_workspace: string;
  isolated_workspace: string | null;
  branch: string | null;
  base_ref: string | null;
  commit_sha: string | null;
  base_manifest_json: string | null;
  status: string;
  conflict_files_json: string;
  merge_error: string | null;
  baseline_json?: string | null;
  effective_scope_json?: string | null;
  changed_files_json?: string | null;
  conflict_detail_json?: string | null;
  merge_commit_sha?: string | null;
  include_dirty?: number;
  created_at: string;
  updated_at: string;
}

// ── CT0（迁移 5）：使命 / 智能体 / 周期 / 调度 / 决策 / 预算 / 记忆 / 审查 等 22 张表 ──
// 列与 docs/CT0_SPEC.md §8 一一对应；本单（02a）只实现核心表 CRUD，其余表 CRUD 留给 02b。

export interface MissionRow {
  id: string;
  owner_id: string;
  title: string;
  status: string;
  current_version: number;
  contract_json: string;
  lead_agent_id: string | null;
  team_id: string | null;
  next_wake_at: string | null;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  /** B11 接缝5：parent_session / lead_chat / derived；存量 null。 */
  lead_mode?: string | null;
  /** 创建时选的 lead 配置（实例/执行器/模型/工作区/演练），绑定时消费。 */
  lead_config_json?: string | null;
  workspace_path?: string | null;
  project_id?: string | null;
}

export interface MissionRevisionRow {
  id: string;
  mission_id: string;
  version: number;
  contract_json: string;
  change_summary: string | null;
  approved_by: string | null;
  effective_at: string | null;
  created_at: string;
}

export interface AgentRow {
  id: string;
  mission_id: string | null;
  role: string;
  name: string;
  status: string;
  behavior_tendency: string | null;
  memory_scope: string;
  current_binding_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface AgentBindingRow {
  id: string;
  agent_id: string;
  mission_id: string | null;
  harness_id: string;
  model: string | null;
  effort: string | null;
  permission_mode: string | null;
  harness_slot: string | null;
  harness_profile: string | null;
  session_id: string | null;
  status: string;
  created_at: string;
  retired_at: string | null;
}

export interface MissionCycleRow {
  id: string;
  mission_id: string;
  cycle_no: number;
  trigger_kind: string;
  trigger_event_id: string | null;
  status: string;
  summary: string | null;
  checkpoint_json: string | null;
  lease_owner: string | null;
  lease_expires_at: string | null;
  started_at: string | null;
  ended_at: string | null;
  created_at: string;
}

export interface ScheduleRow {
  id: string;
  mission_id: string;
  kind: string;
  status: string;
  next_wake_at: string | null;
  timezone: string;
  interval_seconds: number | null;
  reason: string | null;
  created_by_agent_id: string | null;
  dedupe_key: string | null;
  created_at: string;
  updated_at: string;
}

export interface TriggerEventRow {
  id: string;
  mission_id: string;
  kind: string;
  source: string;
  dedupe_key: string;
  payload_json: string;
  status: string;
  cycle_id: string | null;
  received_at: string;
  processed_at: string | null;
}

export interface PolicyRevisionRow {
  id: string;
  mission_id: string;
  version: number;
  config_json: string;
  created_by: string;
  effective_at: string | null;
  created_at: string;
}

export interface DecisionRow {
  id: string;
  mission_id: string;
  cycle_id: string | null;
  kind: string;
  version: number;
  title: string;
  status: string;
  background: string;
  why_now: string;
  options_json: string;
  recommended_option_id: string | null;
  risks_json: string;
  reversibility: string;
  cost_impact_tokens: number | null;
  requested_by_agent_id: string | null;
  expires_at: string | null;
  created_at: string;
  updated_at: string;
  resolved_at: string | null;
}

export interface DecisionResponseRow {
  id: string;
  decision_id: string;
  response: string;
  option_id: string | null;
  conditions: string | null;
  responded_by: string;
  created_at: string;
}

export interface ResourcePoolRow {
  id: string;
  scope: string;
  mission_id: string | null;
  name: string;
  metric: string;
  hard_limit: number | null;
  period: string;
  reset_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface BudgetPeriodRow {
  id: string;
  mission_id: string;
  pool_id: string | null;
  period_start: string;
  period_end: string;
  hard_limit_tokens: number | null;
  soft_limit_tokens: number | null;
  used_tokens: number;
  reserved_tokens: number;
  created_at: string;
  updated_at: string;
}

export interface MissionUsageLedgerRow {
  id: string;
  mission_id: string;
  period_id: string | null;
  agent_id: string | null;
  cycle_id: string | null;
  task_id: string | null;
  metric: string;
  kind: string;
  reserved_amount: number;
  settled_amount: number | null;
  source: string;
  status: string;
  created_at: string;
  updated_at: string;
}

// C15：主库 CT0 的 memory_entries/memory_sources 已退役。行类型、CRUD
// 和列白名单一起删，结构上只剩记忆库一个事实源；启动时
// migrateLegacyMainMemory 把存量行迁过去再删表。

export interface ReviewRunRow {
  id: string;
  mission_id: string;
  cycle_id: string | null;
  reviewer_agent_id: string | null;
  reviewer_session_id: string | null;
  harness_id: string;
  model: string | null;
  status: string;
  isolation_json: string;
  report_artifact_id: string | null;
  report_summary: string | null;
  started_at: string | null;
  ended_at: string | null;
  created_at: string;
}

export interface ReviewFindingRow {
  id: string;
  review_run_id: string;
  mission_id: string;
  finding_no: number;
  title: string;
  category: string;
  severity: string;
  observation: string;
  evidence: string | null;
  impact: string | null;
  suggestion: string | null;
  estimated_cost: string | null;
  confidence: number | null;
  disposition: string;
  disposition_reason: string | null;
  created_at: string;
  updated_at: string;
}

export interface MissionEventRow {
  id: string;
  mission_id: string;
  seq: number;
  cycle_id: string | null;
  task_id: string | null;
  agent_id: string | null;
  type: string;
  data_json: string;
  dedupe_key: string | null;
  schema_version: number;
  visibility: string;
  created_at: string;
}

export interface MissionCheckpointRow {
  id: string;
  mission_id: string;
  cycle_id: string | null;
  state_json: string;
  created_at: string;
}

export interface NotificationOutboxRow {
  id: string;
  mission_id: string | null;
  kind: string;
  target: string;
  payload_json: string;
  idempotency_key: string;
  status: string;
  attempts: number;
  next_attempt_at: string | null;
  created_at: string;
  updated_at: string;
  sent_at: string | null;
}

export interface ArtifactRow {
  id: string;
  mission_id: string;
  cycle_id: string | null;
  task_id: string | null;
  kind: string;
  title: string;
  ref: string;
  sha256: string | null;
  size_bytes: number | null;
  created_at: string;
}

export interface FeedbackItemRow {
  id: string;
  mission_id: string;
  source: string;
  external_id: string | null;
  dedupe_key: string;
  content: string | null;
  severity: string | null;
  status: string;
  received_at: string;
  created_at: string;
  updated_at: string;
  /** B12：哪一周期真读到了它。没消费就不丢，周期失败下轮还递。 */
  consumed_cycle_id?: string | null;
  consumed_at?: string | null;
}

/** B11：对话建契约的进行中记录。对话本身在会话里，这里只存草稿和进度。 */
export interface MissionIntakeRow {
  id: string;
  session_id: string;
  status: string;
  vision: string;
  questions_json: string;
  draft_json: string | null;
  suggested_budget_json: string | null;
  mission_id: string | null;
  lead_config_json: string | null;
  created_at: string;
  updated_at: string;
}

// ── CT6（迁移 6）：Agent 派生继承记录 / 自我改进提案（D-035、D-046 ②） ──

export interface AgentInheritanceRow {
  id: string;
  source_agent_id: string;
  target_agent_id: string;
  mission_id: string | null;
  inherited_entry_ids_json: string;
  note: string | null;
  /** B11：派生时定的绑定（实例/执行器），激活时消费。 */
  binding_json?: string | null;
  created_at: string;
}

export interface ImprovementProposalRow {
  id: string;
  mission_id: string | null;
  agent_id: string | null;
  layer: string;
  title: string;
  rationale: string;
  proposal_json: string;
  status: string;
  reviewed_by: string | null;
  reviewed_at: string | null;
  review_note: string | null;
  created_at: string;
  updated_at: string;
}

const MIGRATIONS: { version: number; sql: string }[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        harness TEXT NOT NULL,
        harness_locked INTEGER NOT NULL DEFAULT 0,
        harness_session_id TEXT,
        harness_slot TEXT,
        harness_profile TEXT,
        model TEXT,
        effort TEXT,
        permission_mode TEXT,
        workspace_path TEXT,
        status TEXT NOT NULL,
        adapter_protocol_version INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE turns (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id),
        ordinal INTEGER NOT NULL,
        user_item_id TEXT NOT NULL,
        user_text TEXT NOT NULL,
        status TEXT NOT NULL,
        harness_session_id TEXT,
        error_json TEXT,
        usage_json TEXT,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        adapter_protocol_version INTEGER NOT NULL
      );

      CREATE INDEX turns_session_idx ON turns(session_id, ordinal);

      CREATE TABLE events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        turn_id TEXT,
        ts TEXT NOT NULL,
        type TEXT NOT NULL,
        data_json TEXT NOT NULL
      );

      CREATE INDEX events_session_idx ON events(session_id, seq);
    `,
  },
  {
    version: 2,
    sql: `
      CREATE TABLE app_kv (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE install_jobs (
        id TEXT PRIMARY KEY,
        harness_id TEXT NOT NULL,
        version TEXT NOT NULL,
        slot_id TEXT NOT NULL,
        status TEXT NOT NULL,
        phase TEXT,
        progress_message TEXT,
        created_at TEXT NOT NULL,
        started_at TEXT,
        ended_at TEXT,
        error_json TEXT,
        log_tail_json TEXT NOT NULL
      );

      CREATE INDEX install_jobs_created_idx ON install_jobs(created_at DESC, id DESC);
    `,
  },
  {
    version: 3,
    sql: `
      CREATE TABLE teams (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        parent_session_id TEXT NOT NULL,
        status TEXT NOT NULL,
        lead_member_id TEXT,
        max_messages INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX teams_parent_idx ON teams(parent_session_id, status);

      CREATE TABLE team_members (
        id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL REFERENCES teams(id),
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        harness_id TEXT NOT NULL,
        harness_slot TEXT,
        harness_profile TEXT,
        model TEXT,
        effort TEXT,
        permission_mode TEXT,
        writable_scope_json TEXT,
        status TEXT NOT NULL,
        session_id TEXT NOT NULL,
        last_error_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (team_id, name)
      );

      CREATE INDEX team_members_team_idx ON team_members(team_id);

      CREATE TABLE team_tasks (
        id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL REFERENCES teams(id),
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        acceptance TEXT,
        assignee_member_id TEXT,
        status TEXT NOT NULL,
        priority INTEGER NOT NULL,
        depends_on_json TEXT NOT NULL,
        writable_scope_json TEXT,
        artifacts_json TEXT NOT NULL,
        max_attempts INTEGER NOT NULL,
        attempt_count INTEGER NOT NULL,
        result_summary TEXT,
        created_by_member_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        started_at TEXT,
        ended_at TEXT
      );

      CREATE INDEX team_tasks_team_idx ON team_tasks(team_id, status);

      CREATE TABLE team_attempts (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES team_tasks(id),
        member_id TEXT NOT NULL,
        team_id TEXT NOT NULL,
        attempt_no INTEGER NOT NULL,
        status TEXT NOT NULL,
        session_id TEXT NOT NULL,
        turn_id TEXT,
        error_json TEXT,
        usage_json TEXT,
        result_text TEXT,
        created_at TEXT NOT NULL,
        started_at TEXT,
        ended_at TEXT,
        UNIQUE (task_id, attempt_no)
      );

      CREATE INDEX team_attempts_task_idx ON team_attempts(task_id, attempt_no);
      CREATE INDEX team_attempts_team_idx ON team_attempts(team_id, status);

      CREATE TABLE team_messages (
        id TEXT PRIMARY KEY,
        client_message_id TEXT,
        team_id TEXT NOT NULL REFERENCES teams(id),
        from_member_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        to_member_id TEXT,
        body TEXT NOT NULL,
        auto_reply INTEGER NOT NULL DEFAULT 0,
        in_reply_to_message_id TEXT,
        created_at TEXT NOT NULL,
        UNIQUE (team_id, client_message_id)
      );

      CREATE INDEX team_messages_team_idx ON team_messages(team_id, created_at);

      CREATE TABLE team_deliveries (
        id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL,
        message_id TEXT NOT NULL REFERENCES team_messages(id),
        recipient_member_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        status TEXT NOT NULL,
        delivered_at TEXT,
        delivered_turn_id TEXT,
        validation_error TEXT,
        file_rel TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (recipient_member_id, seq),
        UNIQUE (message_id, recipient_member_id)
      );

      CREATE INDEX team_deliveries_recipient_idx ON team_deliveries(recipient_member_id, status, seq);

      CREATE TABLE team_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        team_id TEXT NOT NULL,
        ts TEXT NOT NULL,
        type TEXT NOT NULL,
        data_json TEXT NOT NULL
      );

      CREATE INDEX team_events_team_idx ON team_events(team_id, seq);
    `,
  },
  {
    version: 4,
    sql: `
      CREATE TABLE capability_profiles (
        id TEXT PRIMARY KEY,
        combo_key TEXT NOT NULL UNIQUE,
        harness_id TEXT NOT NULL,
        harness_slot TEXT,
        harness_profile TEXT,
        provider TEXT,
        model TEXT,
        effort TEXT,
        label TEXT NOT NULL,
        subjective_json TEXT NOT NULL,
        observed_json TEXT NOT NULL,
        source TEXT NOT NULL,
        user_overridden INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX capability_profiles_harness_idx ON capability_profiles(harness_id, harness_slot, model);

      CREATE TABLE team_policies (
        team_id TEXT PRIMARY KEY REFERENCES teams(id),
        strategy TEXT NOT NULL,
        weights_json TEXT,
        default_auto_dispatch INTEGER NOT NULL DEFAULT 0,
        isolation_mode TEXT NOT NULL DEFAULT 'auto',
        auto_merge INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE team_budgets (
        team_id TEXT PRIMARY KEY REFERENCES teams(id),
        hard_cap_tokens INTEGER,
        soft_cap_tokens INTEGER,
        unknown_reserve_tokens INTEGER NOT NULL DEFAULT 10000000,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE team_member_budgets (
        member_id TEXT PRIMARY KEY REFERENCES team_members(id),
        team_id TEXT NOT NULL,
        hard_cap_tokens INTEGER,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE budget_reservations (
        id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        task_id TEXT,
        attempt_id TEXT,
        turn_id TEXT,
        reserved_tokens INTEGER NOT NULL,
        settled_tokens INTEGER,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX budget_reservations_team_idx ON budget_reservations(team_id, status);
      CREATE INDEX budget_reservations_team_member_idx ON budget_reservations(team_id, member_id, status);

      CREATE TABLE task_isolations (
        id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        attempt_id TEXT,
        member_id TEXT NOT NULL,
        mode TEXT NOT NULL,
        main_workspace TEXT NOT NULL,
        isolated_workspace TEXT,
        branch TEXT,
        base_ref TEXT,
        commit_sha TEXT,
        base_manifest_json TEXT,
        status TEXT NOT NULL,
        conflict_files_json TEXT NOT NULL DEFAULT '[]',
        merge_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX task_isolations_task_idx ON task_isolations(task_id, created_at);
      CREATE INDEX task_isolations_team_idx ON task_isolations(team_id, status);

      ALTER TABLE team_tasks ADD COLUMN auto_dispatch INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE team_tasks ADD COLUMN dispatch_json TEXT;
      ALTER TABLE team_attempts ADD COLUMN isolation_id TEXT;
      ALTER TABLE team_attempts ADD COLUMN reservation_id TEXT;
    `,
  },
  {
    version: 5,
    sql: `
      CREATE TABLE missions (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        current_version INTEGER NOT NULL,
        contract_json TEXT NOT NULL,
        lead_agent_id TEXT,
        team_id TEXT,
        next_wake_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        archived_at TEXT
      );

      CREATE INDEX missions_status_idx ON missions(status);

      CREATE TABLE mission_revisions (
        id TEXT PRIMARY KEY,
        mission_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        contract_json TEXT NOT NULL,
        change_summary TEXT,
        approved_by TEXT,
        effective_at TEXT,
        created_at TEXT NOT NULL,
        UNIQUE (mission_id, version)
      );

      CREATE INDEX mission_revisions_mission_idx ON mission_revisions(mission_id);

      CREATE TABLE agents (
        id TEXT PRIMARY KEY,
        mission_id TEXT,
        role TEXT NOT NULL,
        name TEXT NOT NULL,
        status TEXT NOT NULL,
        behavior_tendency TEXT,
        memory_scope TEXT NOT NULL,
        current_binding_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX agents_mission_idx ON agents(mission_id);

      CREATE TABLE agent_bindings (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        mission_id TEXT,
        harness_id TEXT NOT NULL,
        model TEXT,
        effort TEXT,
        permission_mode TEXT,
        harness_slot TEXT,
        harness_profile TEXT,
        session_id TEXT,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        retired_at TEXT
      );

      CREATE INDEX agent_bindings_agent_idx ON agent_bindings(agent_id);

      CREATE TABLE mission_cycles (
        id TEXT PRIMARY KEY,
        mission_id TEXT NOT NULL,
        cycle_no INTEGER NOT NULL,
        trigger_kind TEXT NOT NULL,
        trigger_event_id TEXT,
        status TEXT NOT NULL,
        summary TEXT,
        checkpoint_json TEXT,
        lease_owner TEXT,
        lease_expires_at TEXT,
        started_at TEXT,
        ended_at TEXT,
        created_at TEXT NOT NULL,
        UNIQUE (mission_id, cycle_no)
      );

      CREATE INDEX mission_cycles_mission_idx ON mission_cycles(mission_id);

      CREATE TABLE schedules (
        id TEXT PRIMARY KEY,
        mission_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        next_wake_at TEXT,
        timezone TEXT NOT NULL,
        interval_seconds INTEGER,
        reason TEXT,
        created_by_agent_id TEXT,
        dedupe_key TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX schedules_mission_status_idx ON schedules(mission_id, status);

      CREATE TABLE trigger_events (
        id TEXT PRIMARY KEY,
        mission_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        source TEXT NOT NULL,
        dedupe_key TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL,
        cycle_id TEXT,
        received_at TEXT NOT NULL,
        processed_at TEXT,
        UNIQUE (mission_id, dedupe_key)
      );

      CREATE INDEX trigger_events_mission_status_idx ON trigger_events(mission_id, status);

      CREATE TABLE policy_revisions (
        id TEXT PRIMARY KEY,
        mission_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        config_json TEXT NOT NULL,
        created_by TEXT NOT NULL,
        effective_at TEXT,
        created_at TEXT NOT NULL,
        UNIQUE (mission_id, version)
      );

      CREATE INDEX policy_revisions_mission_idx ON policy_revisions(mission_id);

      CREATE TABLE decisions (
        id TEXT PRIMARY KEY,
        mission_id TEXT NOT NULL,
        cycle_id TEXT,
        kind TEXT NOT NULL,
        version INTEGER NOT NULL,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        background TEXT NOT NULL,
        why_now TEXT NOT NULL,
        options_json TEXT NOT NULL,
        recommended_option_id TEXT,
        risks_json TEXT NOT NULL,
        reversibility TEXT NOT NULL,
        cost_impact_tokens INTEGER,
        requested_by_agent_id TEXT,
        expires_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        resolved_at TEXT
      );

      CREATE INDEX decisions_mission_status_idx ON decisions(mission_id, status);

      CREATE TABLE decision_responses (
        id TEXT PRIMARY KEY,
        decision_id TEXT NOT NULL,
        response TEXT NOT NULL,
        option_id TEXT,
        conditions TEXT,
        responded_by TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX decision_responses_decision_idx ON decision_responses(decision_id);

      CREATE TABLE resource_pools (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        mission_id TEXT,
        name TEXT NOT NULL,
        metric TEXT NOT NULL,
        hard_limit INTEGER,
        period TEXT NOT NULL,
        reset_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX resource_pools_mission_idx ON resource_pools(mission_id);

      CREATE TABLE budget_periods (
        id TEXT PRIMARY KEY,
        mission_id TEXT NOT NULL,
        pool_id TEXT,
        period_start TEXT NOT NULL,
        period_end TEXT NOT NULL,
        hard_limit_tokens INTEGER,
        soft_limit_tokens INTEGER,
        used_tokens INTEGER NOT NULL DEFAULT 0,
        reserved_tokens INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX budget_periods_mission_idx ON budget_periods(mission_id);

      CREATE TABLE mission_usage_ledger (
        id TEXT PRIMARY KEY,
        mission_id TEXT NOT NULL,
        period_id TEXT,
        agent_id TEXT,
        cycle_id TEXT,
        task_id TEXT,
        metric TEXT NOT NULL,
        kind TEXT NOT NULL,
        reserved_amount INTEGER NOT NULL,
        settled_amount INTEGER,
        source TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX mission_usage_ledger_mission_status_idx ON mission_usage_ledger(mission_id, status);

      CREATE TABLE memory_entries (
        id TEXT PRIMARY KEY,
        mission_id TEXT,
        agent_id TEXT,
        layer TEXT NOT NULL,
        scope TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        structured_json TEXT,
        source_refs_json TEXT NOT NULL,
        confidence REAL NOT NULL,
        privacy TEXT NOT NULL,
        validation_status TEXT NOT NULL,
        status TEXT NOT NULL,
        expires_at TEXT,
        superseded_by TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX memory_entries_mission_layer_idx ON memory_entries(mission_id, layer);

      CREATE TABLE memory_sources (
        id TEXT PRIMARY KEY,
        memory_id TEXT,
        mission_id TEXT,
        kind TEXT NOT NULL,
        ref TEXT NOT NULL,
        excerpt TEXT,
        observed_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX memory_sources_memory_idx ON memory_sources(memory_id);

      CREATE TABLE review_runs (
        id TEXT PRIMARY KEY,
        mission_id TEXT NOT NULL,
        cycle_id TEXT,
        reviewer_agent_id TEXT,
        reviewer_session_id TEXT,
        harness_id TEXT NOT NULL,
        model TEXT,
        status TEXT NOT NULL,
        isolation_json TEXT NOT NULL,
        report_artifact_id TEXT,
        report_summary TEXT,
        started_at TEXT,
        ended_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX review_runs_mission_idx ON review_runs(mission_id);

      CREATE TABLE review_findings (
        id TEXT PRIMARY KEY,
        review_run_id TEXT NOT NULL,
        mission_id TEXT NOT NULL,
        finding_no INTEGER NOT NULL,
        title TEXT NOT NULL,
        category TEXT NOT NULL,
        severity TEXT NOT NULL,
        observation TEXT NOT NULL,
        evidence TEXT,
        impact TEXT,
        suggestion TEXT,
        estimated_cost TEXT,
        confidence REAL,
        disposition TEXT NOT NULL,
        disposition_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (review_run_id, finding_no)
      );

      CREATE INDEX review_findings_run_idx ON review_findings(review_run_id);

      CREATE TABLE mission_events (
        id TEXT PRIMARY KEY,
        mission_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        cycle_id TEXT,
        task_id TEXT,
        agent_id TEXT,
        type TEXT NOT NULL,
        data_json TEXT NOT NULL,
        dedupe_key TEXT,
        schema_version INTEGER NOT NULL,
        visibility TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (mission_id, seq),
        UNIQUE (mission_id, dedupe_key)
      );

      CREATE TABLE mission_checkpoints (
        id TEXT PRIMARY KEY,
        mission_id TEXT NOT NULL,
        cycle_id TEXT,
        state_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX mission_checkpoints_mission_idx ON mission_checkpoints(mission_id);

      CREATE TABLE notification_outbox (
        id TEXT PRIMARY KEY,
        mission_id TEXT,
        kind TEXT NOT NULL,
        target TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        idempotency_key TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        sent_at TEXT
      );

      CREATE TABLE artifacts (
        id TEXT PRIMARY KEY,
        mission_id TEXT NOT NULL,
        cycle_id TEXT,
        task_id TEXT,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        ref TEXT NOT NULL,
        sha256 TEXT,
        size_bytes INTEGER,
        created_at TEXT NOT NULL
      );

      CREATE INDEX artifacts_mission_idx ON artifacts(mission_id);

      CREATE TABLE feedback_items (
        id TEXT PRIMARY KEY,
        mission_id TEXT NOT NULL,
        source TEXT NOT NULL,
        external_id TEXT,
        dedupe_key TEXT NOT NULL,
        content TEXT,
        severity TEXT,
        status TEXT NOT NULL,
        received_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (mission_id, dedupe_key)
      );

      -- 会话可见性（T01）：使命内部会话默认不出现在普通会话列表里。
      ALTER TABLE sessions ADD COLUMN mission_id TEXT;
      CREATE INDEX sessions_mission_idx ON sessions(mission_id);
    `,
  },
  {
    // CT6：Agent 派生与显式继承记录 + 自我改进提案（仅提案与人工审批，不自动应用）。
    version: 6,
    sql: `
      CREATE TABLE agent_inheritances (
        id TEXT PRIMARY KEY,
        source_agent_id TEXT NOT NULL,
        target_agent_id TEXT NOT NULL,
        mission_id TEXT,
        inherited_entry_ids_json TEXT NOT NULL,
        note TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX agent_inheritances_source_idx ON agent_inheritances(source_agent_id);
      CREATE INDEX agent_inheritances_target_idx ON agent_inheritances(target_agent_id);

      CREATE TABLE improvement_proposals (
        id TEXT PRIMARY KEY,
        mission_id TEXT,
        agent_id TEXT,
        layer TEXT NOT NULL,
        title TEXT NOT NULL,
        rationale TEXT NOT NULL,
        proposal_json TEXT NOT NULL,
        status TEXT NOT NULL,
        reviewed_by TEXT,
        reviewed_at TEXT,
        review_note TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX improvement_proposals_status_idx ON improvement_proposals(status, created_at);
      CREATE INDEX improvement_proposals_mission_idx ON improvement_proposals(mission_id);
    `,
  },
  {
    // C1：身份凭据。principal_kind 现在只签 session，表形已经给 reviewer/ui-pack/remote-device 留好位。
    version: 7,
    sql: `
      CREATE TABLE identity_credentials (
        id TEXT PRIMARY KEY,
        principal_kind TEXT NOT NULL,
        principal_id TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        scopes_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT,
        revoked_at TEXT,
        last_used_at TEXT
      );
      CREATE INDEX identity_credentials_principal_idx
        ON identity_credentials(principal_kind, principal_id);
    `,
  },
  {
    // B2/B3：全局账本。一次模型调用一张收据，turn/attempt 唯一约束让重复
    // 事件和重试核销在数据库层进不来第二遍。旧的 budget_reservations 和
    // mission_usage_ledger 不删：新收据在旧表里留同 id 的兼容投影（只读
    // 兼容，不参与计数），B2 之前的残留行标 legacy 单列，不假装能修好。
    version: 8,
    sql: `
      CREATE TABLE usage_receipts (
        id TEXT PRIMARY KEY,
        entry TEXT NOT NULL,
        lane TEXT NOT NULL,
        status TEXT NOT NULL,
        session_id TEXT,
        turn_id TEXT,
        team_id TEXT,
        member_id TEXT,
        task_id TEXT,
        attempt_id TEXT,
        mission_id TEXT,
        mission_period_id TEXT,
        agent_id TEXT,
        cycle_id TEXT,
        memory_job_id TEXT,
        actor_kind TEXT NOT NULL,
        harness TEXT,
        harness_slot TEXT,
        harness_profile TEXT,
        model_requested TEXT,
        model_actual TEXT,
        instance_id TEXT,
        provider_id TEXT,
        config_snapshot_json TEXT,
        reserved_tokens INTEGER NOT NULL,
        settled_tokens INTEGER,
        input_tokens INTEGER,
        cache_read_tokens INTEGER,
        cache_write_tokens INTEGER,
        output_tokens INTEGER,
        reasoning_tokens INTEGER,
        total_tokens INTEGER,
        total_source TEXT NOT NULL DEFAULT 'unknown',
        usage_source TEXT NOT NULL DEFAULT 'unknown',
        partial INTEGER NOT NULL DEFAULT 0,
        cost_micros INTEGER,
        cost_currency TEXT,
        pricing_version TEXT,
        tool_calls INTEGER,
        outcome TEXT,
        denial_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        settled_at TEXT
      );
      CREATE UNIQUE INDEX usage_receipts_turn_idx ON usage_receipts(turn_id) WHERE turn_id IS NOT NULL;
      CREATE UNIQUE INDEX usage_receipts_attempt_idx ON usage_receipts(attempt_id) WHERE attempt_id IS NOT NULL;
      CREATE INDEX usage_receipts_created_idx ON usage_receipts(created_at);
      CREATE INDEX usage_receipts_mission_idx ON usage_receipts(mission_id, status);
      CREATE INDEX usage_receipts_team_idx ON usage_receipts(team_id, status);
      CREATE INDEX usage_receipts_status_idx ON usage_receipts(status);

      CREATE TABLE usage_receipt_pools (
        receipt_id TEXT NOT NULL,
        pool_id TEXT NOT NULL,
        window_kind TEXT NOT NULL,
        window_start TEXT NOT NULL,
        window_end TEXT NOT NULL,
        PRIMARY KEY (receipt_id, pool_id, window_kind)
      );
      CREATE INDEX usage_receipt_pools_pool_idx ON usage_receipt_pools(pool_id, window_start);

      CREATE TABLE budget_increase_requests (
        id TEXT PRIMARY KEY,
        decision_id TEXT NOT NULL UNIQUE,
        mission_id TEXT NOT NULL,
        period_id TEXT NOT NULL,
        requested_by_agent_id TEXT,
        amount_tokens INTEGER NOT NULL,
        remaining_tokens_at_request INTEGER,
        purpose TEXT,
        expected_benefit TEXT,
        evidence TEXT,
        alternative_if_rejected TEXT,
        expires_at TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        approved_amount_tokens INTEGER,
        created_at TEXT NOT NULL,
        resolved_at TEXT
      );
      CREATE INDEX budget_increase_requests_mission_idx ON budget_increase_requests(mission_id, status);

      ALTER TABLE team_budgets ADD COLUMN period TEXT NOT NULL DEFAULT 'none';
    `,
  },
  {
    // C7/S3-11：会话种类落字段。存量行先一律 user_chat，启动时由作用域
    // 绑定器按归属事实（团队成员/使命团队/agent binding/审查记录）修复；
    // 故意不按标题回填——标题正是这次要废掉的判据，旧的自动化会话
    // 宁可留作普通会话，也不能把用户起名「NexusMemory 笔记」的会话关掉。
    // 合并重排：C7 分支上这条是 v8，B2/B3 账本也占 v8，合并后账本留 8、
    // 这条改 9。在 C7 分支单独跑过的库由 migrate() 开头的对账改号，不会
    // 跳过账本也不会重复加列。
    version: 9,
    sql: `
      ALTER TABLE sessions ADD COLUMN kind TEXT NOT NULL DEFAULT 'user_chat';
      CREATE INDEX sessions_kind_idx ON sessions(kind);
    `,
  },
  {
    // 接缝3：后台记忆收据记作用域。C7 的提取 job 带全 scope/mission，
    // B 的收据只有 memory_job_id——查「这个项目作用域的提取花了多少」
    // 得跨库拼 job。落一列，旧收据 null，不回填造数。
    version: 10,
    sql: `
      ALTER TABLE usage_receipts ADD COLUMN memory_scope_id TEXT;
      CREATE INDEX usage_receipts_memory_scope_idx ON usage_receipts(memory_scope_id, status);
    `,
  },
  {
    // A9：收据带诊断。未知事件、截断、降级、注入构成、耗时和错误类
    // 都进这一列，查「这轮为什么怪」不用再去翻事件流猜。旧收据 null。
    version: 11,
    sql: `
      ALTER TABLE usage_receipts ADD COLUMN diagnostics_json TEXT;
    `,
  },
  {
    // A7/NEW-008：统一审批收件箱。kind 里工具审批这一包接通，超额申请、
    // 使命决策、记忆规则、外部配置写入是给各分册留的位置——共用字段
    // （动作哈希、版本、有效期、消费时刻）在这里定死，各分册往这张表
    // 接，不许再各建队列。使命现有的 decisions 表这一包不动，接缝在
    // approvals/service.ts 注释里，迁移归使命分册。
    // 原文参数不落库：detail_json 只有脱敏摘要，action_hash 绑完整参数。
    version: 12,
    sql: `
      CREATE TABLE approval_items (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        session_id TEXT,
        turn_id TEXT,
        harness TEXT,
        instance_id TEXT,
        mission_id TEXT,
        action_kind TEXT,
        tool_name TEXT,
        summary TEXT NOT NULL,
        detail_json TEXT NOT NULL,
        action_hash TEXT NOT NULL,
        scope_key TEXT,
        risk TEXT NOT NULL,
        supports_modify INTEGER NOT NULL DEFAULT 0,
        version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        decided_at TEXT,
        decision TEXT,
        decided_by TEXT,
        decision_reason TEXT,
        consumed_at TEXT
      );
      CREATE INDEX approval_items_status_idx ON approval_items(status, created_at);
      CREATE INDEX approval_items_session_idx ON approval_items(session_id, created_at);
      CREATE INDEX approval_items_turn_idx ON approval_items(turn_id);

      -- 「同类本会话批准」的授权。绑会话+作用域键，会话删了或过期就没了；
      -- 它不是永久白名单，重启后轮次都没了，授权也该跟着会话走完这一程
      -- 就算——所以带有效期，审批服务用的时候现查。
      CREATE TABLE approval_session_grants (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        scope_key TEXT NOT NULL,
        granted_from_item_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        UNIQUE (session_id, scope_key)
      );
    `,
  },
  {
    // B4/B5：团队语义。投递认领/确认、讨论轮次预算、成员移除、任务状态
    // 原因与结构化结果、系统/用户消息、审批请求、原生会话替换史。
    // 一个父会话一个活动团队从内存互斥升级成数据库条件唯一约束；存量
    // 若已有重复活动团队，留最新的、其余归档（数据都在，只是不能再跑），
    // 不能让迁移因为旧脏数据整个起不来。
    version: 13,
    sql: `
      UPDATE teams SET status = 'archived'
       WHERE status IN ('active','paused')
         AND id NOT IN (
           SELECT (SELECT id FROM teams t2 WHERE t2.parent_session_id = teams.parent_session_id
                    AND t2.status IN ('active','paused')
                    ORDER BY t2.created_at DESC, t2.id DESC LIMIT 1)
             FROM teams WHERE status IN ('active','paused') GROUP BY parent_session_id
         );
      CREATE UNIQUE INDEX teams_one_active_parent_idx
        ON teams(parent_session_id) WHERE status IN ('active','paused');
      ALTER TABLE teams ADD COLUMN max_members INTEGER NOT NULL DEFAULT 8;
      ALTER TABLE teams ADD COLUMN discussion_turn_budget INTEGER NOT NULL DEFAULT 40;
      ALTER TABLE teams ADD COLUMN discussion_turns_used INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE teams ADD COLUMN broadcast_cooldown_seconds INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE teams ADD COLUMN closeout_json TEXT;
      ALTER TABLE team_members ADD COLUMN instance_id TEXT;
      ALTER TABLE team_members ADD COLUMN removed_at TEXT;
      ALTER TABLE team_members ADD COLUMN last_seen_at TEXT;
      ALTER TABLE team_tasks ADD COLUMN status_reason TEXT;
      ALTER TABLE team_tasks ADD COLUMN result_json TEXT;
      ALTER TABLE team_messages ADD COLUMN sender_kind TEXT NOT NULL DEFAULT 'member';
      ALTER TABLE team_deliveries ADD COLUMN claimed_at TEXT;
      ALTER TABLE team_deliveries ADD COLUMN acknowledged_at TEXT;
      ALTER TABLE sessions ADD COLUMN pending_handoff TEXT;
      CREATE TABLE team_approvals (
        id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        requested_by_member_id TEXT,
        payload_json TEXT NOT NULL,
        reason TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL,
        resolved_at TEXT,
        result_json TEXT
      );
      CREATE INDEX team_approvals_team_idx ON team_approvals(team_id, status);
      CREATE TABLE session_native_replacements (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        turn_id TEXT,
        previous_native_id TEXT,
        new_native_id TEXT NOT NULL,
        handoff_text TEXT NOT NULL,
        created_at TEXT NOT NULL,
        delivered_at TEXT
      );
      CREATE INDEX session_native_replacements_session_idx
        ON session_native_replacements(session_id, created_at);
    `,
  },
  {
    // cc-haha 真测挖出来的两个 bug 的账本（2026-12-20 证据
    // docs/evidence/b45-team/cc-haha-b45-real.json）：唤醒失败以前
    // 不记次数也不排时间，45 秒里重投了 16 轮，把讨论预算烧完消息
    // 还卡着。投递行从此自己带重试账，重启不失忆。
    // 交接表的 new_native_id 改可空：续接连败到上限时先清掉旧 ID、
    // 排好交接，新原生会话要等下一轮真跑起来才存在——那一刻编一个
    // ID 填进去，正是这个 bug 的病根。
    version: 14,
    sql: `
      ALTER TABLE team_deliveries ADD COLUMN wake_attempts INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE team_deliveries ADD COLUMN next_attempt_at TEXT;
      ALTER TABLE team_deliveries ADD COLUMN last_error_json TEXT;
      CREATE TABLE session_native_replacements_v14 (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        turn_id TEXT,
        previous_native_id TEXT,
        new_native_id TEXT,
        handoff_text TEXT NOT NULL,
        created_at TEXT NOT NULL,
        delivered_at TEXT
      );
      INSERT INTO session_native_replacements_v14
        SELECT id, session_id, turn_id, previous_native_id, new_native_id,
               handoff_text, created_at, delivered_at
          FROM session_native_replacements;
      DROP TABLE session_native_replacements;
      ALTER TABLE session_native_replacements_v14 RENAME TO session_native_replacements;
      CREATE INDEX session_native_replacements_session_idx
        ON session_native_replacements(session_id, created_at);
    `,
  },
  {
    // B6/B7：项目目录与基线、生效范围、变更/冲突双方版本、合并提交；
    // 任务分型与程序验收（检查、命令批准、返工账、待验收标记）；
    // 验收运行账本（本地命令不花 token，成本记时长不伪造用量）；
    // 交接信封一等表；项目常用验收命令（批准过才记住）。
    version: 15,
    sql: `
      ALTER TABLE teams ADD COLUMN workspace_path TEXT;
      ALTER TABLE team_members ADD COLUMN workspace_path TEXT;
      ALTER TABLE team_tasks ADD COLUMN task_kind TEXT NOT NULL DEFAULT 'work';
      ALTER TABLE team_tasks ADD COLUMN acceptance_checks_json TEXT;
      ALTER TABLE team_tasks ADD COLUMN acceptance_commands_approved INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE team_tasks ADD COLUMN include_dirty_workspace INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE team_tasks ADD COLUMN rework_count INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE team_tasks ADD COLUMN gate_json TEXT;
      ALTER TABLE team_tasks ADD COLUMN gate_pending INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE team_tasks ADD COLUMN handoff_id TEXT;
      ALTER TABLE team_attempts ADD COLUMN acceptance_json TEXT;
      ALTER TABLE task_isolations ADD COLUMN baseline_json TEXT;
      ALTER TABLE task_isolations ADD COLUMN effective_scope_json TEXT;
      ALTER TABLE task_isolations ADD COLUMN changed_files_json TEXT;
      ALTER TABLE task_isolations ADD COLUMN conflict_detail_json TEXT;
      ALTER TABLE task_isolations ADD COLUMN merge_commit_sha TEXT;
      ALTER TABLE task_isolations ADD COLUMN include_dirty INTEGER NOT NULL DEFAULT 0;
      CREATE TABLE task_acceptance_runs (
        id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        attempt_id TEXT,
        isolation_id TEXT,
        check_kind TEXT NOT NULL,
        label TEXT NOT NULL,
        command TEXT,
        path TEXT,
        status TEXT NOT NULL,
        exit_code INTEGER,
        output_tail TEXT NOT NULL DEFAULT '',
        duration_ms INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX task_acceptance_runs_task_idx ON task_acceptance_runs(task_id, created_at);
      CREATE TABLE team_handoffs (
        id TEXT PRIMARY KEY,
        team_id TEXT NOT NULL,
        task_id TEXT,
        attempt_id TEXT,
        reason TEXT NOT NULL,
        from_member_id TEXT,
        to_member_id TEXT,
        envelope_json TEXT NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX team_handoffs_task_idx ON team_handoffs(task_id, created_at);
      CREATE TABLE workspace_acceptance_commands (
        workspace_path TEXT NOT NULL,
        command TEXT NOT NULL,
        label TEXT,
        approved_by TEXT NOT NULL,
        last_used_at TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (workspace_path, command)
      );
    `,
  },
  {
    // B11/B12 使命入口与闭环（合并时注意：第五阶段其它线若也用了 16，
    // 要改号并复跑迁移测试）。intake 草稿、计划应用幂等账（崩在建
    // 任务中途下一周期不重复建，B11-3）、反馈消费标记、任务配额、
    // lead 身份与配置。存量使命 lead_mode 留 null，不偷偷改身份。
    version: 16,
    sql: `
      ALTER TABLE missions ADD COLUMN lead_mode TEXT;
      ALTER TABLE missions ADD COLUMN lead_config_json TEXT;
      ALTER TABLE missions ADD COLUMN workspace_path TEXT;
      ALTER TABLE team_tasks ADD COLUMN budget_tokens INTEGER;
      ALTER TABLE feedback_items ADD COLUMN consumed_cycle_id TEXT;
      ALTER TABLE feedback_items ADD COLUMN consumed_at TEXT;
      ALTER TABLE agent_inheritances ADD COLUMN binding_json TEXT;
      CREATE TABLE mission_intakes (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        status TEXT NOT NULL,
        vision TEXT NOT NULL,
        questions_json TEXT NOT NULL DEFAULT '[]',
        draft_json TEXT,
        suggested_budget_json TEXT,
        mission_id TEXT,
        lead_config_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX mission_intakes_session_idx ON mission_intakes(session_id, status);
      CREATE TABLE mission_plan_applications (
        cycle_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        key TEXT NOT NULL,
        entity_id TEXT,
        detail_json TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (cycle_id, kind, key)
      );
    `,
  },
  {
    // 第六阶段线三（安全与执行边界 C2-C6）：统一安全审计、工具桥
    // 副作用调用的幂等账、发送前秘密扫描的误报放行名单。
    // 调度线原也用 17，合并改 v18。
    // 紧急停止闸不住这里，它在 app_kv（重启还在，直到手动解除）。
    // 审计表不留明文敏感正文：detail_json 只放脱敏摘要和路径/类型。
    version: 17,
    sql: `
      CREATE TABLE security_audit (
        id TEXT PRIMARY KEY,
        at TEXT NOT NULL,
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        object_kind TEXT,
        object_id TEXT,
        result TEXT NOT NULL,
        authorization TEXT,
        detail_json TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX security_audit_at_idx ON security_audit(at DESC);
      CREATE INDEX security_audit_actor_idx ON security_audit(actor, at DESC);
      CREATE INDEX security_audit_object_idx ON security_audit(object_kind, object_id, at DESC);
      -- 工具桥幂等账：带副作用的工具调用带 call_id，响应丢了重调
      -- 直接回第一次的结果，不执行两遍。绑会话+工具，别的会话
      -- 拿同一个 call_id 也碰不到这条。args_hash 防「同号不同参」。
      CREATE TABLE tool_call_log (
        session_id TEXT NOT NULL,
        tool TEXT NOT NULL,
        call_id TEXT NOT NULL,
        args_hash TEXT NOT NULL,
        status TEXT NOT NULL,
        result_json TEXT,
        error_code TEXT,
        error_message TEXT,
        created_at TEXT NOT NULL,
        finished_at TEXT,
        PRIMARY KEY (session_id, tool, call_id)
      );
      -- 发送前扫描的误报放行：只存命中值的 sha256 指纹和类型，
      -- 值本身永远不落库。用户明确放行过一次，之后同值不再拦。
      CREATE TABLE secret_scan_allowlist (
        fingerprint TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        note TEXT,
        created_at TEXT NOT NULL
      );
    `,
  },
  {
    // 第六阶段调度线 B8/B9/B10/B13/B15/B16。原分支用了 v17，合并时安全线
    // 保留 v17、这份改 v18（stage6-seams 有 v16/v17 老库真升级用例）。用户锁定和自动指派分家、
    // 任务结构化派单契约、不可变画像样本、多态唤醒（使命/会话/系统，
    // 不再 mission_id NOT NULL 一条使命一条）、显式用户请求记录、
    // 受管扩展覆盖层、预飞估算账。存量任务 assignment_locked=0：
    // 以前分不清谁指派的，不追认成用户锁定。
    version: 18,
    sql: `
      ALTER TABLE team_tasks ADD COLUMN assignment_locked INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE team_tasks ADD COLUMN dispatch_contract_json TEXT;
      CREATE TABLE profile_samples (
        attempt_id TEXT PRIMARY KEY,
        combo_key TEXT NOT NULL,
        harness_id TEXT NOT NULL,
        harness_slot TEXT, harness_profile TEXT, provider TEXT,
        model TEXT, effort TEXT, instance_id TEXT, harness_version TEXT,
        status TEXT NOT NULL,
        attempt_no INTEGER NOT NULL,
        tokens INTEGER, duration_ms INTEGER, tool_calls INTEGER,
        acceptance_verdict TEXT,
        ended_at TEXT, recorded_at TEXT NOT NULL
      );
      CREATE INDEX profile_samples_combo_idx ON profile_samples(combo_key);
      CREATE TABLE user_request_records (
        id TEXT PRIMARY KEY,
        session_id TEXT,
        text TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE wake_schedules (
        id TEXT PRIMARY KEY,
        owner_kind TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        timezone TEXT NOT NULL DEFAULT 'UTC',
        next_wake_at TEXT,
        interval_seconds INTEGER,
        time_of_day TEXT,
        weekday INTEGER,
        monitor_json TEXT,
        prompt TEXT,
        reason TEXT,
        user_request_id TEXT,
        catchup TEXT NOT NULL DEFAULT 'once',
        missed_count INTEGER NOT NULL DEFAULT 0,
        last_fired_at TEXT,
        last_result TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX wake_schedules_due_idx ON wake_schedules(status, next_wake_at);
      CREATE TABLE managed_extensions (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        harness TEXT,
        workspace_path TEXT,
        enabled INTEGER NOT NULL DEFAULT 0,
        config_json TEXT NOT NULL DEFAULT '{}',
        tools_json TEXT,
        last_diagnostic TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (kind, name, harness, workspace_path)
      );
      CREATE TABLE preflight_estimates (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        estimated_input_tokens INTEGER NOT NULL,
        detail_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `,
  },
  {
    // 第七阶段线一（D5/D3/D1/D2/D7）：项目注册表、草稿、队列、附件、
    // 交接关系、产物、运行前基线和全文索引。旧会话/团队/使命的路径
    // 不在迁移 SQL 里编项目——目录在不在、是不是 Git 要真查，归组在
    // 服务启动时按事实做（work/projects.ts 的 backfill），这里只建表。
    // search_fts 是可重建的派生索引，不进备份（backup/database.ts 排除了它和影子表）。
    version: 19,
    sql: `
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        path TEXT NOT NULL UNIQUE,
        git_remote TEXT,
        is_git INTEGER NOT NULL DEFAULT 0,
        default_instance_id TEXT,
        default_harness TEXT,
        memory_scope_id TEXT,
        acceptance_commands_json TEXT NOT NULL DEFAULT '[]',
        last_opened_at TEXT,
        archived_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      ALTER TABLE sessions ADD COLUMN project_id TEXT;
      ALTER TABLE sessions ADD COLUMN archived_at TEXT;
      ALTER TABLE teams ADD COLUMN project_id TEXT;
      ALTER TABLE missions ADD COLUMN project_id TEXT;
      CREATE INDEX sessions_project_idx ON sessions(project_id, archived_at);
      CREATE TABLE session_drafts (
        session_id TEXT PRIMARY KEY,
        text TEXT NOT NULL DEFAULT '',
        attachment_ids_json TEXT NOT NULL DEFAULT '[]',
        version INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE attachments (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        name TEXT NOT NULL,
        media_type TEXT NOT NULL,
        kind TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        stored_rel TEXT NOT NULL,
        turn_id TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX attachments_session_idx ON attachments(session_id, created_at);
      CREATE TABLE turn_attachments (
        turn_id TEXT NOT NULL,
        attachment_id TEXT NOT NULL,
        delivery TEXT NOT NULL,
        PRIMARY KEY (turn_id, attachment_id)
      );
      CREATE TABLE session_queue (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        text TEXT NOT NULL,
        attachment_ids_json TEXT NOT NULL DEFAULT '[]',
        position INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX session_queue_idx ON session_queue(session_id, status, position);
      CREATE TABLE session_handoffs (
        id TEXT PRIMARY KEY,
        from_session_id TEXT NOT NULL,
        to_session_id TEXT NOT NULL,
        note TEXT,
        envelope_text TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX session_handoffs_from_idx ON session_handoffs(from_session_id);
      CREATE INDEX session_handoffs_to_idx ON session_handoffs(to_session_id);
      CREATE TABLE work_artifacts (
        id TEXT PRIMARY KEY,
        project_id TEXT,
        session_id TEXT,
        turn_id TEXT,
        task_id TEXT,
        mission_id TEXT,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        path TEXT NOT NULL,
        stored_rel TEXT,
        sha256 TEXT,
        size_bytes INTEGER,
        source TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX work_artifacts_session_idx ON work_artifacts(session_id, created_at);
      CREATE INDEX work_artifacts_project_idx ON work_artifacts(project_id, created_at);
      CREATE INDEX work_artifacts_task_idx ON work_artifacts(task_id);
      CREATE TABLE turn_baselines (
        turn_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        project_id TEXT,
        workspace_path TEXT NOT NULL,
        branch TEXT,
        head TEXT,
        dirty_json TEXT NOT NULL DEFAULT '[]',
        captured_at TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE search_fts USING fts5(
        session_id UNINDEXED, turn_id UNINDEXED, kind UNINDEXED, title, body,
        tokenize = 'trigram'
      );
      UPDATE team_budgets SET unknown_reserve_tokens = 1000000 WHERE unknown_reserve_tokens = 10000000;
    `,
  },
  {
    // 8.6：团队对外消息身份审计字段（NexusCore 自签发 team_identity 令牌，不绑定第三方凭据）。
    version: 20,
    sql: `
      ALTER TABLE team_messages ADD COLUMN identity_source TEXT;
      ALTER TABLE team_messages ADD COLUMN identity_credential_id TEXT;
      ALTER TABLE team_messages ADD COLUMN identity_fingerprint TEXT;
      ALTER TABLE team_messages ADD COLUMN identity_digest TEXT;
      CREATE INDEX IF NOT EXISTS team_messages_identity_cred_idx
        ON team_messages(identity_credential_id);
    `,
  },
  {
    // 9.1：额度中心（窗口用量来源标注 + 冷却到期自动解除暂停并续跑排队任务）。
    version: 21,
    sql: `
      CREATE TABLE IF NOT EXISTS quota_center_windows (
        id TEXT PRIMARY KEY,
        provider_id TEXT NOT NULL,
        account_id TEXT,
        instance_id TEXT,
        harness TEXT,
        label TEXT NOT NULL,
        window_kind TEXT NOT NULL,
        custom_minutes INTEGER,
        unit TEXT NOT NULL,
        limit_value REAL,
        used_value REAL,
        source TEXT NOT NULL,
        source_detail TEXT,
        resets_at TEXT,
        observed_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS quota_center_windows_provider_idx
        ON quota_center_windows(provider_id, instance_id);

      CREATE TABLE IF NOT EXISTS quota_cooldowns (
        id TEXT PRIMARY KEY,
        breaker_key TEXT NOT NULL,
        harness TEXT NOT NULL,
        instance_id TEXT,
        provider_id TEXT,
        state TEXT NOT NULL DEFAULT 'active',
        source TEXT NOT NULL,
        reason TEXT NOT NULL,
        started_at TEXT NOT NULL,
        until_at TEXT NOT NULL,
        auto_resume INTEGER NOT NULL DEFAULT 1,
        resumed_at TEXT,
        resumed_summary_json TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS quota_cooldowns_state_until_idx
        ON quota_cooldowns(state, until_at);

      CREATE TABLE IF NOT EXISTS quota_cooldown_holds (
        id TEXT PRIMARY KEY,
        cooldown_id TEXT NOT NULL REFERENCES quota_cooldowns(id) ON DELETE CASCADE,
        target_kind TEXT NOT NULL,
        target_id TEXT NOT NULL,
        session_id TEXT,
        created_at TEXT NOT NULL,
        released_at TEXT
      );
      CREATE INDEX IF NOT EXISTS quota_cooldown_holds_cd_idx
        ON quota_cooldown_holds(cooldown_id, released_at);
    `,
  },
  {
    // 9.2：模型/harness 分工规则引擎（可编辑数据，按任务类型或文件路径路由）。
    version: 22,
    sql: `
      CREATE TABLE IF NOT EXISTS dispatch_routing_rules (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        priority INTEGER NOT NULL DEFAULT 100,
        task_kind TEXT,
        path_globs_json TEXT NOT NULL DEFAULT '[]',
        target_harness_id TEXT,
        target_model TEXT,
        target_member_name TEXT,
        reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS dispatch_routing_rules_prio_idx
        ON dispatch_routing_rules(enabled, priority DESC, created_at ASC);
    `,
  },
  {
    // 阶段 1 / 阶段 4：多端节点通信协议与手机操控授权骨架。
    // 长期设备配对信任（node_peers + identity_credentials.remote_device）
    // 与单次任务手机操控授权（phone_control_sessions）严格分表存储。
    version: 23,
    sql: `
      CREATE TABLE IF NOT EXISTS node_peers (
        id TEXT PRIMARY KEY,
        node_id TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        role TEXT NOT NULL,
        direction TEXT NOT NULL,
        address TEXT,
        port INTEGER,
        tls INTEGER NOT NULL DEFAULT 0,
        trust_status TEXT NOT NULL,
        credential_id TEXT,
        credential_fingerprint TEXT,
        scopes_json TEXT NOT NULL DEFAULT '[]',
        capabilities_json TEXT NOT NULL DEFAULT '{}',
        connection_state TEXT NOT NULL DEFAULT 'disconnected',
        reconnect_attempt INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        protocol_version INTEGER NOT NULL DEFAULT 1,
        device_model TEXT,
        os_version TEXT,
        app_version TEXT,
        paired_at TEXT,
        connected_at TEXT,
        last_seen_at TEXT,
        revoked_at TEXT,
        revoked_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS node_peers_trust_idx
        ON node_peers(trust_status, updated_at DESC);

      CREATE TABLE IF NOT EXISTS node_pair_invites (
        id TEXT PRIMARY KEY,
        node_id TEXT NOT NULL,
        code_hash TEXT NOT NULL UNIQUE,
        code_hint TEXT NOT NULL,
        display_name_hint TEXT,
        address TEXT NOT NULL,
        port INTEGER NOT NULL,
        tls INTEGER NOT NULL DEFAULT 0,
        max_uses INTEGER NOT NULL DEFAULT 1,
        uses_count INTEGER NOT NULL DEFAULT 0,
        expires_at TEXT NOT NULL,
        revoked_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS node_pair_invites_exp_idx
        ON node_pair_invites(expires_at, revoked_at);

      CREATE TABLE IF NOT EXISTS node_pair_requests (
        id TEXT PRIMARY KEY,
        invite_id TEXT NOT NULL REFERENCES node_pair_invites(id),
        poll_token_hash TEXT NOT NULL,
        peer_node_id TEXT NOT NULL,
        display_name TEXT NOT NULL,
        role TEXT NOT NULL,
        address TEXT,
        port INTEGER,
        tls INTEGER NOT NULL DEFAULT 0,
        device_model TEXT,
        os_version TEXT,
        app_version TEXT,
        capabilities_json TEXT NOT NULL DEFAULT '{}',
        protocol_version INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL,
        issued_peer_id TEXT,
        decision_reason TEXT,
        decided_by TEXT,
        decided_at TEXT,
        credential_delivered_at TEXT,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS node_pair_requests_status_idx
        ON node_pair_requests(status, created_at DESC);

      CREATE TABLE IF NOT EXISTS node_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        type TEXT NOT NULL,
        source_node_id TEXT NOT NULL,
        target_node_id TEXT,
        ts TEXT NOT NULL,
        data_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS node_events_target_seq_idx
        ON node_events(target_node_id, seq ASC);

      CREATE TABLE IF NOT EXISTS phone_control_sessions (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        initiating_node_id TEXT NOT NULL,
        peer_id TEXT NOT NULL REFERENCES node_peers(id),
        target_node_id TEXT NOT NULL,
        purpose TEXT NOT NULL,
        status TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        auth_request_hash TEXT NOT NULL,
        overlay_required INTEGER NOT NULL DEFAULT 1,
        overlay_permission TEXT NOT NULL DEFAULT 'unknown',
        overlay_visible INTEGER NOT NULL DEFAULT 0,
        harness_permission_preset TEXT,
        stop_source TEXT,
        stop_reason TEXT,
        failure_reason TEXT,
        cancelled_action_count INTEGER NOT NULL DEFAULT 0,
        requested_at TEXT NOT NULL,
        authorized_at TEXT,
        started_at TEXT,
        ended_at TEXT,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS phone_control_sessions_peer_status_idx
        ON phone_control_sessions(peer_id, status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS phone_control_sessions_task_idx
        ON phone_control_sessions(task_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS phone_control_actions (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES phone_control_sessions(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        kind TEXT NOT NULL,
        target_package TEXT,
        target_app_label TEXT,
        target_component TEXT,
        target_category TEXT,
        params_json TEXT NOT NULL DEFAULT '{}',
        requires_external_confirm INTEGER NOT NULL DEFAULT 0,
        external_confirm_status TEXT NOT NULL DEFAULT 'not_required',
        external_confirm_decided_by TEXT,
        external_confirm_decided_at TEXT,
        status TEXT NOT NULL,
        reject_reason TEXT,
        error_message TEXT,
        result_json TEXT,
        idempotency_key TEXT,
        created_at TEXT NOT NULL,
        dispatched_at TEXT,
        ended_at TEXT,
        UNIQUE (session_id, seq)
      );
      CREATE INDEX IF NOT EXISTS phone_control_actions_session_status_idx
        ON phone_control_actions(session_id, status, seq ASC);
      CREATE UNIQUE INDEX IF NOT EXISTS phone_control_actions_idem_idx
        ON phone_control_actions(session_id, idempotency_key)
        WHERE idempotency_key IS NOT NULL;

      CREATE TABLE IF NOT EXISTS phone_control_blocklist (
        package_pattern TEXT PRIMARY KEY,
        app_label TEXT,
        reason TEXT,
        added_by TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS phone_control_device_states (
        peer_id TEXT PRIMARY KEY REFERENCES node_peers(id) ON DELETE CASCADE,
        overlay_json TEXT,
        bridge_json TEXT,
        updated_at TEXT NOT NULL
      );
    `,
  },
];

export class Store {
  readonly db: DatabaseSync;
  /** 第七阶段线一：附件/产物文件要落数据目录，别再让每个服务各传一份。 */
  readonly dataDir: string;
  /** D10：这次开门真跑了哪几版迁移、快照在哪。诊断和启动日志读它。 */
  readonly migrated: number[];
  readonly preMigrationSnapshot: DatabaseSnapshot | null;
  readonly databaseFile: string;

  constructor(dataDir: string, options?: { onMigrationStep?: (version: number, phase: "before_commit") => void }) {
    this.dataDir = dataDir;
    this.databaseFile = join(dataDir, "nexuscore.db");
    // 开门顺序（文件头 → quick_check → 版本对账 → 快照 → 迁移）
    // 全在 db-guard，主库和记忆库同一份，别在这里再写一遍。
    const opened = openGuardedDatabase({
      file: this.databaseFile,
      migrationsTable: "schema_migrations",
      migrations: MIGRATIONS.map((m) => ({ version: m.version, apply: (db) => db.exec(m.sql) })),
      reconcile: (db, applied) => {
        // 第二阶段合并对账：C7 分支上 sessions.kind 曾是 v8，账本也是 v8。
        // 认事实不认号——v8 已记账但没有 usage_receipts、却有 kind 列，
        // 说明这个库跑的是 C7 版 v8：把那行改记 v9，账本 v8 照常补跑。
        if (applied.has(8) && !applied.has(9)) {
          const hasReceipts =
            db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='usage_receipts'").get() !== undefined;
          const hasKind = (
            db.prepare("PRAGMA table_info(sessions)").all() as unknown as { name: string }[]
          ).some((column) => column.name === "kind");
          if (!hasReceipts && hasKind) {
            db.prepare("UPDATE schema_migrations SET version = 9 WHERE version = 8").run();
            applied.delete(8);
            applied.add(9);
          }
        }
      },
      ...(options?.onMigrationStep ? { onMigrationStep: options.onMigrationStep } : {}),
    });
    this.db = opened.db;
    this.migrated = opened.migrated;
    this.preMigrationSnapshot = opened.snapshot;
    // 幂等性能索引（不改 schema_migrations 版本号，兼容 v22 库与既有迁移断言）。
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS sessions_updated_idx ON sessions(updated_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS sessions_kind_updated_idx ON sessions(kind, updated_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS sessions_mission_updated_idx ON sessions(mission_id, updated_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS sessions_project_updated_idx ON sessions(project_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS usage_receipts_created_desc_idx ON usage_receipts(created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS usage_receipts_status_created_idx ON usage_receipts(status, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS usage_receipts_session_created_idx ON usage_receipts(session_id, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS usage_receipts_mission_created_idx ON usage_receipts(mission_id, created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS usage_receipts_team_created_idx ON usage_receipts(team_id, created_at DESC, id DESC);
    `);
  }

  private closed = false;

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  private tx: ReturnType<typeof nestedTransaction> | null = null;

  /** 可嵌套事务，见 db-guard 的 nestedTransaction。 */
  transaction<T>(fn: () => T): T {
    this.tx ??= nestedTransaction(this.db);
    return this.tx(fn);
  }

  insertSession(row: SessionRow): void {
    this.db
      .prepare(
        `INSERT INTO sessions (
          id, title, harness, harness_locked, harness_session_id, harness_slot,
          harness_profile, model, effort, permission_mode, workspace_path, status,
          adapter_protocol_version, created_at, updated_at, mission_id, kind, project_id, archived_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.title,
        row.harness,
        row.harness_locked,
        row.harness_session_id,
        row.harness_slot,
        row.harness_profile,
        row.model,
        row.effort,
        row.permission_mode,
        row.workspace_path,
        row.status,
        row.adapter_protocol_version,
        row.created_at,
        row.updated_at,
        row.mission_id ?? null,
        row.kind ?? "user_chat",
        row.project_id ?? null,
        row.archived_at ?? null,
      );
  }

  updateSession(id: string, patch: Partial<SessionRow>): void {
    const entries = Object.entries(patch).filter(([, value]) => value !== undefined);
    for (const [key] of entries) assertSessionColumn(key);
    if (entries.length === 0) return;
    const sql = `UPDATE sessions SET ${entries
      .map(([key]) => `${key} = ?`)
      .join(", ")} WHERE id = ?`;
    this.db.prepare(sql).run(...entries.map(([, value]) => value), id);
  }

  getSession(id: string): SessionRow | undefined {
    return this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as
      | SessionRow
      | undefined;
  }

  /**
   * 普通会话列表：只认 kind=user_chat。使命成员/内部会话进不来；
   * B11 之后使命 lead 本人（parent_session/lead_chat，kind 保持
   * user_chat、带 mission_id）必须在列表里——用户要能随时跟它说话，
   * 建个使命就把正聊着的会话藏起来是最糟的体验。
   */
  listSessions(): SessionRow[] {
    return this.db
      .prepare(
        "SELECT * FROM sessions WHERE kind = 'user_chat' ORDER BY updated_at DESC, id DESC",
      )
      .all() as unknown as SessionRow[];
  }

  /** 全部会话（含使命内部会话）。 */
  listAllSessions(): SessionRow[] {
    return this.db
      .prepare("SELECT * FROM sessions ORDER BY updated_at DESC, id DESC")
      .all() as unknown as SessionRow[];
  }

  /** 某个使命名下的内部会话。 */
  listMissionSessions(missionId: string): SessionRow[] {
    return this.db
      .prepare(
        "SELECT * FROM sessions WHERE mission_id = ? ORDER BY updated_at DESC, id DESC",
      )
      .all(missionId) as unknown as SessionRow[];
  }

  lastSeqForSession(sessionId: string): number {
    const row = this.db
      .prepare("SELECT MAX(seq) AS seq FROM events WHERE session_id = ?")
      .get(sessionId) as { seq: number | null };
    return row.seq ?? 0;
  }

  /** 批量读取全部会话的最新事件序号，消除列表接口 N+1 查询。 */
  lastSeqBySession(): Map<string, number> {
    const rows = this.db
      .prepare("SELECT session_id, MAX(seq) AS seq FROM events GROUP BY session_id")
      .all() as { session_id: string; seq: number | null }[];
    const map = new Map<string, number>();
    for (const row of rows) map.set(row.session_id, row.seq ?? 0);
    return map;
  }

  headSeq(): number {
    const row = this.db.prepare("SELECT MAX(seq) AS seq FROM events").get() as {
      seq: number | null;
    };
    return row.seq ?? 0;
  }

  insertTurn(row: TurnRow): void {
    this.db
      .prepare(
        `INSERT INTO turns (
          id, session_id, ordinal, user_item_id, user_text, status, harness_session_id,
          error_json, usage_json, started_at, ended_at, adapter_protocol_version
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.session_id,
        row.ordinal,
        row.user_item_id,
        row.user_text,
        row.status,
        row.harness_session_id,
        row.error_json,
        row.usage_json,
        row.started_at,
        row.ended_at,
        row.adapter_protocol_version,
      );
  }

  updateTurn(id: string, patch: Partial<TurnRow>): void {
    const entries = Object.entries(patch).filter(([, value]) => value !== undefined);
    for (const [key] of entries) assertTurnColumn(key);
    if (entries.length === 0) return;
    const sql = `UPDATE turns SET ${entries.map(([key]) => `${key} = ?`).join(", ")} WHERE id = ?`;
    this.db.prepare(sql).run(...entries.map(([, value]) => value), id);
  }

  getTurn(id: string): TurnRow | undefined {
    return this.db.prepare("SELECT * FROM turns WHERE id = ?").get(id) as TurnRow | undefined;
  }

  /** 会话里序号最大的轮次（worker 用来判断成员当前轮次的终态）。 */
  latestTurn(sessionId: string): TurnRow | undefined {
    return this.db
      .prepare("SELECT * FROM turns WHERE session_id = ? ORDER BY ordinal DESC LIMIT 1")
      .get(sessionId) as TurnRow | undefined;
  }

  nextOrdinal(sessionId: string): number {
    const row = this.db
      .prepare("SELECT MAX(ordinal) AS ordinal FROM turns WHERE session_id = ?")
      .get(sessionId) as { ordinal: number | null };
    return (row.ordinal ?? 0) + 1;
  }

  runningTurns(): TurnRow[] {
    return this.db
      .prepare("SELECT * FROM turns WHERE status IN ('running', 'waiting_approval')")
      .all() as unknown as TurnRow[];
  }

  appendEvent(input: Omit<EventRow, "seq">): EventRow {
    const result = this.db
      .prepare(
        "INSERT INTO events (session_id, turn_id, ts, type, data_json) VALUES (?, ?, ?, ?, ?)",
      )
      .run(input.session_id, input.turn_id, input.ts, input.type, input.data_json);
    return { ...input, seq: Number(result.lastInsertRowid) };
  }

  listEvents(afterSeq: number, limit: number, sessionId?: string): EventRow[] {
    if (sessionId === undefined) {
      return this.db
        .prepare("SELECT * FROM events WHERE seq > ? ORDER BY seq ASC LIMIT ?")
        .all(afterSeq, limit) as unknown as EventRow[];
    }
    return this.db
      .prepare(
        "SELECT * FROM events WHERE seq > ? AND session_id = ? ORDER BY seq ASC LIMIT ?",
      )
      .all(afterSeq, sessionId, limit) as unknown as EventRow[];
  }

  /** 尾页或倒序翻页：返回 seq < beforeSeq（或末尾）的 limit 条，结果按 seq 升序。 */
  listEventsBefore(beforeSeq: number | null, limit: number, sessionId?: string): EventRow[] {
    if (beforeSeq === null) {
      const rows = sessionId === undefined
        ? this.db.prepare("SELECT * FROM events ORDER BY seq DESC LIMIT ?").all(limit)
        : this.db.prepare("SELECT * FROM events WHERE session_id = ? ORDER BY seq DESC LIMIT ?").all(sessionId, limit);
      return (rows as unknown as EventRow[]).reverse();
    }
    const rows = sessionId === undefined
      ? this.db.prepare("SELECT * FROM events WHERE seq < ? ORDER BY seq DESC LIMIT ?").all(beforeSeq, limit)
      : this.db.prepare("SELECT * FROM events WHERE seq < ? AND session_id = ? ORDER BY seq DESC LIMIT ?").all(beforeSeq, sessionId, limit);
    return (rows as unknown as EventRow[]).reverse();
  }

  countEventsBefore(seq: number, sessionId?: string): number {
    const row = sessionId === undefined
      ? (this.db.prepare("SELECT COUNT(*) AS n FROM events WHERE seq < ?").get(seq) as { n: number })
      : (this.db.prepare("SELECT COUNT(*) AS n FROM events WHERE seq < ? AND session_id = ?").get(seq, sessionId) as { n: number });
    return row.n;
  }

  getKv(key: string): string | undefined {
    const row = this.db.prepare("SELECT value FROM app_kv WHERE key = ?").get(key) as
      | { value: string }
      | undefined;
    return row?.value;
  }

  setKv(key: string, value: string, updatedAt: string): void {
    this.db
      .prepare(
        "INSERT INTO app_kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
      )
      .run(key, value, updatedAt);
  }

  insertInstallJob(row: InstallJobRow): void {
    this.db
      .prepare(
        `INSERT INTO install_jobs (
          id, harness_id, version, slot_id, status, phase, progress_message,
          created_at, started_at, ended_at, error_json, log_tail_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.harness_id,
        row.version,
        row.slot_id,
        row.status,
        row.phase,
        row.progress_message,
        row.created_at,
        row.started_at,
        row.ended_at,
        row.error_json,
        row.log_tail_json,
      );
  }

  updateInstallJob(id: string, patch: Partial<InstallJobRow>): void {
    const entries = Object.entries(patch).filter(([, value]) => value !== undefined);
    for (const [key] of entries) assertInstallJobColumn(key);
    if (entries.length === 0) return;
    const sql = `UPDATE install_jobs SET ${entries
      .map(([key]) => `${key} = ?`)
      .join(", ")} WHERE id = ?`;
    this.db.prepare(sql).run(...entries.map(([, value]) => value), id);
  }

  getInstallJob(id: string): InstallJobRow | undefined {
    return this.db.prepare("SELECT * FROM install_jobs WHERE id = ?").get(id) as
      | InstallJobRow
      | undefined;
  }

  listInstallJobs(limit: number): InstallJobRow[] {
    return this.db
      .prepare("SELECT * FROM install_jobs ORDER BY created_at DESC, id DESC LIMIT ?")
      .all(limit) as unknown as InstallJobRow[];
  }

  /** 启动恢复：服务重启前没跑完的安装任务。 */
  activeInstallJobs(): InstallJobRow[] {
    return this.db
      .prepare("SELECT * FROM install_jobs WHERE status IN ('queued', 'running')")
      .all() as unknown as InstallJobRow[];
  }

  /** 某槽位是否被任何会话引用。 */
  slotInUse(harness: string, slotId: string): boolean {
    const row = this.db
      .prepare("SELECT 1 AS hit FROM sessions WHERE harness = ? AND harness_slot = ? LIMIT 1")
      .get(harness, slotId) as { hit: number } | undefined;
    return row !== undefined;
  }

  listKv(): { key: string; value: string; updated_at: string }[] {
    return this.db
      .prepare("SELECT key, value, updated_at FROM app_kv ORDER BY key ASC")
      .all() as unknown as { key: string; value: string; updated_at: string }[];
  }

  backupSessions(harnessId: string): SessionRow[] {
    return this.db
      .prepare("SELECT * FROM sessions WHERE harness = ? ORDER BY created_at ASC, id ASC")
      .all(harnessId) as unknown as SessionRow[];
  }

  backupTurns(sessionIds: string[]): TurnRow[] {
    return queryInBatches<TurnRow>(
      this.db,
      "SELECT * FROM turns WHERE session_id IN (",
      ") ORDER BY session_id ASC, ordinal ASC",
      sessionIds,
    );
  }

  backupEvents(
    sessionIds: string[],
  ): { seq: number; session_id: string; turn_id: string | null; ts: string; type: string; data_json: string }[] {
    return queryInBatches(
      this.db,
      "SELECT seq, session_id, turn_id, ts, type, data_json FROM events WHERE session_id IN (",
      ") ORDER BY seq ASC",
      sessionIds,
    );
  }

  /** 恢复备份：按 key 覆盖写入 app_kv。 */
  restoreUpsertKv(key: string, value: string, updatedAt: string): void {
    this.db
      .prepare(
        "INSERT INTO app_kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
      )
      .run(key, value, updatedAt);
  }

  /** 恢复备份：整行覆盖会话。 */
  restoreUpsertSession(row: SessionRow): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO sessions (
          id, title, harness, harness_locked, harness_session_id, harness_slot,
          harness_profile, model, effort, permission_mode, workspace_path, status,
          adapter_protocol_version, created_at, updated_at, mission_id, kind, project_id, archived_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.title,
        row.harness,
        row.harness_locked,
        row.harness_session_id,
        row.harness_slot,
        row.harness_profile,
        row.model,
        row.effort,
        row.permission_mode,
        row.workspace_path,
        row.status,
        row.adapter_protocol_version,
        row.created_at,
        row.updated_at,
        // C7：以前恢复会把 mission_id 抹掉，使命会话恢复完就漏进普通列表。
        row.mission_id ?? null,
        row.kind ?? "user_chat",
        row.project_id ?? null,
        row.archived_at ?? null,
      );
  }

  /** 仅用于删除刚创建、尚无 turn/event 的会话行（团队创建失败时的清理）。 */
  deleteSession(id: string): void {
    this.db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
  }

  // ── C1 身份凭据 ──

  insertIdentityCredential(row: IdentityCredentialRow): void {
    this.db
      .prepare(
        `INSERT INTO identity_credentials
           (id, principal_kind, principal_id, token_hash, scopes_json, created_at, expires_at, revoked_at, last_used_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.principal_kind,
        row.principal_id,
        row.token_hash,
        row.scopes_json,
        row.created_at,
        row.expires_at,
        row.revoked_at,
        row.last_used_at,
      );
  }

  findIdentityCredentialByHash(tokenHash: string): IdentityCredentialRow | undefined {
    return this.db
      .prepare("SELECT * FROM identity_credentials WHERE token_hash = ?")
      .get(tokenHash) as IdentityCredentialRow | undefined;
  }

  findIdentityCredentialById(id: string): IdentityCredentialRow | undefined {
    return this.db
      .prepare("SELECT * FROM identity_credentials WHERE id = ?")
      .get(id) as IdentityCredentialRow | undefined;
  }

  listIdentityCredentialsByPrefix(principalKind: string, prefix: string): IdentityCredentialRow[] {
    return this.db
      .prepare(
        "SELECT * FROM identity_credentials WHERE principal_kind = ? AND principal_id LIKE ? ORDER BY created_at ASC",
      )
      .all(principalKind, `${prefix}%`) as unknown as IdentityCredentialRow[];
  }

  listIdentityCredentials(principalKind: string, principalId: string): IdentityCredentialRow[] {
    return this.db
      .prepare(
        "SELECT * FROM identity_credentials WHERE principal_kind = ? AND principal_id = ? ORDER BY created_at ASC",
      )
      .all(principalKind, principalId) as unknown as IdentityCredentialRow[];
  }

  touchIdentityCredential(id: string, usedAt: string): void {
    this.db.prepare("UPDATE identity_credentials SET last_used_at = ? WHERE id = ?").run(usedAt, id);
  }

  revokeIdentityCredentials(principalKind: string, principalId: string, revokedAt: string): number {
    const result = this.db
      .prepare(
        "UPDATE identity_credentials SET revoked_at = ? WHERE principal_kind = ? AND principal_id = ? AND revoked_at IS NULL",
      )
      .run(revokedAt, principalKind, principalId);
    return Number(result.changes);
  }

  deleteIdentityCredentials(principalKind: string, principalId: string): void {
    this.db
      .prepare("DELETE FROM identity_credentials WHERE principal_kind = ? AND principal_id = ?")
      .run(principalKind, principalId);
  }

  // ── C9 会话删除（主库半边） ──

  sessionTurnIds(sessionId: string): string[] {
    return (
      this.db
        .prepare("SELECT id FROM turns WHERE session_id = ? ORDER BY ordinal ASC")
        .all(sessionId) as unknown as { id: string }[]
    ).map((row) => row.id);
  }

  sessionDeletionCounts(sessionId: string): { turns: number; events: number; credentials: number } {
    const count = (sql: string, ...params: string[]): number =>
      Number((this.db.prepare(sql).get(...params) as { n: number }).n);
    return {
      turns: count("SELECT COUNT(*) AS n FROM turns WHERE session_id = ?", sessionId),
      events: count("SELECT COUNT(*) AS n FROM events WHERE session_id = ?", sessionId),
      credentials: count(
        "SELECT COUNT(*) AS n FROM identity_credentials WHERE principal_kind = 'session' AND principal_id = ?",
        sessionId,
      ),
    };
  }

  /**
   * 现在不能删的理由。团队/使命的历史行把 session_id 写死 NOT NULL，
   * 硬删只会留一堆指向空气的记录——宁可说清为什么不让删。
   */
  sessionDeletionBlockers(sessionId: string): string[] {
    const session = this.getSession(sessionId);
    const blockers: string[] = [];
    const count = (sql: string): number =>
      Number((this.db.prepare(sql).get(sessionId) as { n: number }).n);
    if (session?.mission_id) {
      // B11 之后 lead 本人也是带 mission_id 的普通会话，别再一律
      // 说成内部会话——用户正聊着的会话被叫成内部的，只会觉得见鬼。
      blockers.push(
        (session.kind ?? "user_chat") === "user_chat"
          ? "这个会话是某个使命的 lead 本人，删掉会弄断使命历史；先在使命里归档或换 lead"
          : "这是使命内部会话，删掉会弄断使命历史；请在使命里归档",
      );
    }
    if (count("SELECT COUNT(*) AS n FROM teams WHERE parent_session_id = ?") > 0) {
      blockers.push("这个会话是某个团队的父会话");
    }
    if (count("SELECT COUNT(*) AS n FROM team_members WHERE session_id = ?") > 0) {
      blockers.push("这个会话绑着团队成员");
    }
    if (count("SELECT COUNT(*) AS n FROM team_attempts WHERE session_id = ?") > 0) {
      blockers.push("团队任务的执行记录引用了这个会话");
    }
    if (
      count(
        "SELECT COUNT(*) AS n FROM agent_bindings WHERE session_id = ? AND status = 'active'",
      ) > 0
    ) {
      blockers.push("有 Agent 正活跃绑定在这个会话上");
    }
    if (count("SELECT COUNT(*) AS n FROM review_runs WHERE reviewer_session_id = ?") > 0) {
      blockers.push("这是独立审查的审查员会话，报告还指着它");
    }
    if (count("SELECT COUNT(*) AS n FROM turns WHERE session_id = ? AND status = 'running'") > 0) {
      blockers.push("会话还有回合在跑，先停掉再删");
    }
    return blockers;
  }

  /** 删主库里的会话本体：事件、回合、凭据、退役绑定解绑，最后删会话行。 */
  deleteSessionData(sessionId: string): void {
    this.transaction(() => {
      this.db.prepare("DELETE FROM events WHERE session_id = ?").run(sessionId);
      // B11：没确认的契约讨论跟着会话走。已确认的 intake 指着使命，
      // 那种会话上面就被 mission_id 拦住了，进不到这里。
      this.db.prepare("DELETE FROM mission_intakes WHERE session_id = ? AND mission_id IS NULL").run(sessionId);
      this.db.prepare("DELETE FROM turns WHERE session_id = ?").run(sessionId);
      // 第六阶段新表连带清：会话唤醒不留孤儿（触发时只会撞不存在的
      // 会话），请求记录/预飞/工具幂等账都是这个会话的痕迹。
      this.db.prepare("DELETE FROM wake_schedules WHERE owner_kind = 'session' AND owner_id = ?").run(sessionId);
      this.db.prepare("DELETE FROM user_request_records WHERE session_id = ?").run(sessionId);
      this.db.prepare("DELETE FROM preflight_estimates WHERE session_id = ?").run(sessionId);
      this.db.prepare("DELETE FROM tool_call_log WHERE session_id = ?").run(sessionId);
      // 第七阶段线一：草稿/队列/附件行/产物/基线/全文索引跟着会话走。
      // 附件和 diff 的磁盘文件由 work 服务在删行前清（这里只有库）。
      this.db.prepare("DELETE FROM session_drafts WHERE session_id = ?").run(sessionId);
      this.db.prepare("DELETE FROM session_queue WHERE session_id = ?").run(sessionId);
      this.db.prepare("DELETE FROM turn_attachments WHERE attachment_id IN (SELECT id FROM attachments WHERE session_id = ?)").run(sessionId);
      this.db.prepare("DELETE FROM attachments WHERE session_id = ?").run(sessionId);
      this.db.prepare("DELETE FROM work_artifacts WHERE session_id = ?").run(sessionId);
      this.db.prepare("DELETE FROM turn_baselines WHERE session_id = ?").run(sessionId);
      this.db.prepare("DELETE FROM session_handoffs WHERE from_session_id = ? OR to_session_id = ?").run(sessionId, sessionId);
      this.db.prepare("DELETE FROM search_fts WHERE session_id = ?").run(sessionId);
      this.deleteIdentityCredentials("session", sessionId);
      this.db
        .prepare("UPDATE agent_bindings SET session_id = NULL WHERE session_id = ?")
        .run(sessionId);
      this.db.prepare("DELETE FROM sessions WHERE id = ?").run(sessionId);
    });
  }

  /** 恢复备份：整行覆盖回合。 */
  restoreUpsertTurn(row: TurnRow): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO turns (
          id, session_id, ordinal, user_item_id, user_text, status, harness_session_id,
          error_json, usage_json, started_at, ended_at, adapter_protocol_version
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.session_id,
        row.ordinal,
        row.user_item_id,
        row.user_text,
        row.status,
        row.harness_session_id,
        row.error_json,
        row.usage_json,
        row.started_at,
        row.ended_at,
        row.adapter_protocol_version,
      );
  }

  /** 恢复备份：追加事件，忽略原 seq，由数据库自增。 */
  restoreAppendEvent(row: {
    session_id: string;
    turn_id: string | null;
    ts: string;
    type: string;
    data_json: string;
  }): void {
    // C19 幂等：同一包恢复两次时间线不翻倍。事件没有业务主键，
    // 按 (session, turn, ts, type, data) 判重——真事件同刻同内容重复
    // 发生的概率低到可以接受，翻倍的时间线不能接受。
    this.db
      .prepare(
        `INSERT INTO events (session_id, turn_id, ts, type, data_json)
         SELECT ?, ?, ?, ?, ?
         WHERE NOT EXISTS (SELECT 1 FROM events WHERE session_id=? AND turn_id IS ? AND ts=? AND type=? AND data_json=?)`,
      )
      .run(row.session_id, row.turn_id, row.ts, row.type, row.data_json,
           row.session_id, row.turn_id, row.ts, row.type, row.data_json);
  }

  countEventsAfter(afterSeq: number, sessionId?: string): number {
    if (sessionId === undefined) {
      const row = this.db
        .prepare("SELECT COUNT(*) AS n FROM events WHERE seq > ?")
        .get(afterSeq) as { n: number };
      return row.n;
    }
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM events WHERE seq > ? AND session_id = ?")
      .get(afterSeq, sessionId) as { n: number };
    return row.n;
  }

  // ── 团队运行时（迁移 3） ──

  insertTeam(row: TeamRow): void {
    insertRow(this.db, "teams", TEAM_COLUMNS, {
      ...row,
      max_members: row.max_members ?? 8,
      discussion_turn_budget: row.discussion_turn_budget ?? 40,
      discussion_turns_used: row.discussion_turns_used ?? 0,
      broadcast_cooldown_seconds: row.broadcast_cooldown_seconds ?? 0,
      closeout_json: row.closeout_json ?? null,
    });
  }

  getTeam(id: string): TeamRow | undefined {
    return this.db.prepare("SELECT * FROM teams WHERE id = ?").get(id) as TeamRow | undefined;
  }

  listTeams(parentSessionId?: string): TeamRow[] {
    if (parentSessionId === undefined) {
      return this.db
        .prepare("SELECT * FROM teams ORDER BY created_at DESC, id DESC")
        .all() as unknown as TeamRow[];
    }
    return this.db
      .prepare("SELECT * FROM teams WHERE parent_session_id = ? ORDER BY created_at DESC, id DESC")
      .all(parentSessionId) as unknown as TeamRow[];
  }

  /** 父会话下仍在运行的团队（active / paused）。 */
  activeTeamsForParent(parentSessionId: string): TeamRow[] {
    return this.db
      .prepare(
        "SELECT * FROM teams WHERE parent_session_id = ? AND status IN ('active', 'paused') ORDER BY created_at DESC, id DESC",
      )
      .all(parentSessionId) as unknown as TeamRow[];
  }

  updateTeam(
    id: string,
    patch: {
      name?: string;
      status?: string;
      lead_member_id?: string | null;
      max_messages?: number;
      max_members?: number;
      discussion_turn_budget?: number;
      discussion_turns_used?: number;
      broadcast_cooldown_seconds?: number;
      closeout_json?: string | null;
      parent_session_id?: string | null;
      updated_at?: string;
    },
  ): void {
    updateRow(this.db, "teams", id, patch, TEAM_PATCH_COLUMNS);
  }

  insertTeamMember(row: TeamMemberRow): void {
    insertRow(this.db, "team_members", TEAM_MEMBER_COLUMNS, row);
  }

  getTeamMember(id: string): TeamMemberRow | undefined {
    return this.db.prepare("SELECT * FROM team_members WHERE id = ?").get(id) as
      | TeamMemberRow
      | undefined;
  }

  listTeamMembers(teamId: string): TeamMemberRow[] {
    return this.db
      .prepare("SELECT * FROM team_members WHERE team_id = ? ORDER BY created_at ASC, id ASC")
      .all(teamId) as unknown as TeamMemberRow[];
  }

  findTeamMemberByName(teamId: string, name: string): TeamMemberRow | undefined {
    return this.db
      .prepare("SELECT * FROM team_members WHERE team_id = ? AND name = ?")
      .get(teamId, name) as TeamMemberRow | undefined;
  }

  updateTeamMember(
    id: string,
    patch: Partial<Omit<TeamMemberRow, "id" | "team_id" | "created_at">>,
  ): void {
    updateRow(this.db, "team_members", id, patch, TEAM_MEMBER_PATCH_COLUMNS);
  }

  insertTeamTask(row: TeamTaskRow): void {
    // M4 新增列：旧调用点不传时补默认值，保证仍可插入。
    insertRow(this.db, "team_tasks", TEAM_TASK_COLUMNS, {
      ...row,
      auto_dispatch: row.auto_dispatch ?? 0,
      dispatch_json: row.dispatch_json ?? null,
      task_kind: row.task_kind ?? "work",
      acceptance_commands_approved: row.acceptance_commands_approved ?? 1,
      include_dirty_workspace: row.include_dirty_workspace ?? 0,
      rework_count: row.rework_count ?? 0,
      gate_pending: row.gate_pending ?? 0,
      assignment_locked: row.assignment_locked ?? 0,
      dispatch_contract_json: row.dispatch_contract_json ?? null,
    });
  }

  getTeamTask(id: string): TeamTaskRow | undefined {
    return this.db.prepare("SELECT * FROM team_tasks WHERE id = ?").get(id) as
      | TeamTaskRow
      | undefined;
  }

  listTeamTasks(teamId: string): TeamTaskRow[] {
    return this.db
      .prepare("SELECT * FROM team_tasks WHERE team_id = ? ORDER BY created_at ASC, id ASC")
      .all(teamId) as unknown as TeamTaskRow[];
  }

  updateTeamTask(
    id: string,
    patch: Partial<Omit<TeamTaskRow, "id" | "team_id" | "created_at">>,
  ): void {
    updateRow(this.db, "team_tasks", id, patch, TEAM_TASK_PATCH_COLUMNS);
  }

  /**
   * B4：带前置状态的条件 UPDATE。返回 false = 状态已经不是预期的那个
   * （取消和迟到收尾撞车时，迟到的那方什么都不许改）。
   */
  transitionTeamTask(
    id: string,
    from: readonly string[],
    patch: Partial<Omit<TeamTaskRow, "id" | "team_id" | "created_at">>,
  ): boolean {
    const entries = Object.entries(patch).filter(([, v]) => v !== undefined);
    for (const [key] of entries) {
      if (!TEAM_TASK_PATCH_COLUMNS.has(key)) throw new Error(`非法的列：${key}`);
    }
    if (entries.length === 0 || from.length === 0) return false;
    const sql = `UPDATE team_tasks SET ${entries.map(([k]) => `${k} = ?`).join(", ")}
      WHERE id = ? AND status IN (${from.map(() => "?").join(", ")})`;
    const result = this.db
      .prepare(sql)
      .run(...entries.map(([, v]) => v as SqlValue), id, ...from);
    return Number(result.changes) > 0;
  }

  /** B4：投递同样走条件 UPDATE（认领/投递/确认都不能盖掉并发改动）。 */
  transitionTeamDelivery(
    id: string,
    from: readonly string[],
    patch: Partial<
      Omit<TeamDeliveryRow, "id" | "team_id" | "message_id" | "recipient_member_id" | "seq" | "created_at">
    >,
  ): boolean {
    const entries = Object.entries(patch).filter(([, v]) => v !== undefined);
    for (const [key] of entries) {
      if (!TEAM_DELIVERY_PATCH_COLUMNS.has(key)) throw new Error(`非法的列：${key}`);
    }
    if (entries.length === 0 || from.length === 0) return false;
    const sql = `UPDATE team_deliveries SET ${entries.map(([k]) => `${k} = ?`).join(", ")}
      WHERE id = ? AND status IN (${from.map(() => "?").join(", ")})`;
    const result = this.db
      .prepare(sql)
      .run(...entries.map(([, v]) => v as SqlValue), id, ...from);
    return Number(result.changes) > 0;
  }

  /**
   * 会话现在属于哪个团队成员行：只认活动/暂停团队、没被移除的。
   * 父会话当过好几个已归档团队的 lead 时，旧行不能再给它发钥匙或算账。
   */
  currentTeamMemberForSession(sessionId: string):
    | (TeamMemberRow & { team_status: string; parent_session_id: string; team_name: string })
    | undefined {
    return this.db
      .prepare(
        `SELECT m.*, t.status AS team_status, t.parent_session_id, t.name AS team_name
           FROM team_members m JOIN teams t ON t.id = m.team_id
          WHERE m.session_id = ? AND m.removed_at IS NULL AND t.status IN ('active','paused')
          ORDER BY m.created_at DESC LIMIT 1`,
      )
      .get(sessionId) as
      | (TeamMemberRow & { team_status: string; parent_session_id: string; team_name: string })
      | undefined;
  }

  /** B4-2：本会话最后一个事件（静默检测别只翻全局最近 50 条）。 */
  lastEventForSession(sessionId: string): EventRow | undefined {
    return this.db
      .prepare("SELECT * FROM events WHERE session_id = ? ORDER BY seq DESC LIMIT 1")
      .get(sessionId) as EventRow | undefined;
  }

  insertTeamAttempt(row: TeamAttemptRow): void {
    // M4 新增列：旧调用点不传时补 null。
    insertRow(this.db, "team_attempts", TEAM_ATTEMPT_COLUMNS, {
      ...row,
      isolation_id: row.isolation_id ?? null,
      reservation_id: row.reservation_id ?? null,
    });
  }

  getTeamAttempt(id: string): TeamAttemptRow | undefined {
    return this.db.prepare("SELECT * FROM team_attempts WHERE id = ?").get(id) as
      | TeamAttemptRow
      | undefined;
  }

  listTeamAttempts(taskId: string): TeamAttemptRow[] {
    return this.db
      .prepare("SELECT * FROM team_attempts WHERE task_id = ? ORDER BY attempt_no ASC")
      .all(taskId) as unknown as TeamAttemptRow[];
  }

  listTeamAttemptsByStatus(teamId: string, statuses: string[]): TeamAttemptRow[] {
    if (statuses.length === 0) return [];
    const sql = `SELECT * FROM team_attempts WHERE team_id = ? AND status IN (${statuses
      .map(() => "?")
      .join(", ")}) ORDER BY created_at ASC`;
    return this.db.prepare(sql).all(teamId, ...statuses) as unknown as TeamAttemptRow[];
  }

  updateTeamAttempt(
    id: string,
    patch: Partial<
      Omit<TeamAttemptRow, "id" | "task_id" | "team_id" | "attempt_no" | "created_at">
    >,
  ): void {
    updateRow(this.db, "team_attempts", id, patch, TEAM_ATTEMPT_PATCH_COLUMNS);
  }

  /** 条件更新 attempt：仅当前状态在 allowed 中时生效，防取消与成功收尾竞态覆写。 */
  transitionTeamAttempt(
    id: string,
    allowed: readonly string[],
    patch: Partial<
      Omit<TeamAttemptRow, "id" | "task_id" | "team_id" | "attempt_no" | "created_at">
    >,
  ): boolean {
    if (allowed.length === 0) return false;
    const entries = Object.entries(patch).filter(
      ([k, v]) => TEAM_ATTEMPT_PATCH_COLUMNS.has(k) && v !== undefined,
    );
    if (entries.length === 0) return false;
    const sets = entries.map(([k]) => `${k} = ?`).join(", ");
    const values = entries.map(([, v]) => v);
    const placeholders = allowed.map(() => "?").join(", ");
    const info = this.db
      .prepare(`UPDATE team_attempts SET ${sets} WHERE id = ? AND status IN (${placeholders})`)
      .run(...(values as SqlValue[]), id, ...allowed);
    return Number(info.changes) > 0;
  }

  insertTeamMessage(row: TeamMessageRow): void {
    insertRow(this.db, "team_messages", TEAM_MESSAGE_COLUMNS, {
      ...row,
      sender_kind: row.sender_kind ?? "member",
      identity_source: row.identity_source ?? null,
      identity_credential_id: row.identity_credential_id ?? null,
      identity_fingerprint: row.identity_fingerprint ?? null,
      identity_digest: row.identity_digest ?? null,
    });
  }

  getTeamMessage(id: string): TeamMessageRow | undefined {
    return this.db.prepare("SELECT * FROM team_messages WHERE id = ?").get(id) as
      | TeamMessageRow
      | undefined;
  }

  getTeamMessageByClientId(teamId: string, clientMessageId: string): TeamMessageRow | undefined {
    return this.db
      .prepare("SELECT * FROM team_messages WHERE team_id = ? AND client_message_id = ?")
      .get(teamId, clientMessageId) as TeamMessageRow | undefined;
  }

  countTeamMessages(teamId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM team_messages WHERE team_id = ?")
      .get(teamId) as { n: number };
    return Number(row.n);
  }

  listTeamMessages(teamId: string): TeamMessageRow[] {
    return this.db
      .prepare("SELECT * FROM team_messages WHERE team_id = ? ORDER BY created_at ASC, id ASC")
      .all(teamId) as unknown as TeamMessageRow[];
  }

  insertTeamDelivery(row: TeamDeliveryRow): void {
    insertRow(this.db, "team_deliveries", TEAM_DELIVERY_COLUMNS, {
      ...row,
      wake_attempts: row.wake_attempts ?? 0,
      next_attempt_at: row.next_attempt_at ?? null,
      last_error_json: row.last_error_json ?? null,
    });
  }

  getTeamDelivery(id: string): TeamDeliveryRow | undefined {
    return this.db.prepare("SELECT * FROM team_deliveries WHERE id = ?").get(id) as
      | TeamDeliveryRow
      | undefined;
  }

  listTeamDeliveriesByMessage(messageId: string): TeamDeliveryRow[] {
    return this.db
      .prepare("SELECT * FROM team_deliveries WHERE message_id = ? ORDER BY seq ASC")
      .all(messageId) as unknown as TeamDeliveryRow[];
  }

  listTeamDeliveries(
    teamId: string,
    opts?: { recipientMemberId?: string; status?: string },
  ): TeamDeliveryRow[] {
    const where = ["team_id = ?"];
    const params: SqlValue[] = [teamId];
    if (opts?.recipientMemberId !== undefined) {
      where.push("recipient_member_id = ?");
      params.push(opts.recipientMemberId);
    }
    if (opts?.status !== undefined) {
      where.push("status = ?");
      params.push(opts.status);
    }
    const sql = `SELECT * FROM team_deliveries WHERE ${where.join(
      " AND ",
    )} ORDER BY recipient_member_id ASC, seq ASC`;
    return this.db.prepare(sql).all(...params) as unknown as TeamDeliveryRow[];
  }

  listPendingTeamDeliveries(recipientMemberId: string): TeamDeliveryRow[] {
    return this.db
      .prepare(
        "SELECT * FROM team_deliveries WHERE recipient_member_id = ? AND status = 'pending' ORDER BY seq ASC",
      )
      .all(recipientMemberId) as unknown as TeamDeliveryRow[];
  }

  nextTeamDeliverySeq(recipientMemberId: string): number {
    const row = this.db
      .prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM team_deliveries WHERE recipient_member_id = ?")
      .get(recipientMemberId) as { next: number };
    return Number(row.next);
  }

  updateTeamDelivery(
    id: string,
    patch: Partial<
      Omit<
        TeamDeliveryRow,
        "id" | "team_id" | "message_id" | "recipient_member_id" | "seq" | "created_at"
      >
    >,
  ): void {
    updateRow(this.db, "team_deliveries", id, patch, TEAM_DELIVERY_PATCH_COLUMNS);
  }

  appendTeamEvent(input: {
    team_id: string;
    ts: string;
    type: string;
    data_json: string;
  }): TeamEventRow {
    const result = this.db
      .prepare("INSERT INTO team_events (team_id, ts, type, data_json) VALUES (?, ?, ?, ?)")
      .run(input.team_id, input.ts, input.type, input.data_json);
    return { ...input, seq: Number(result.lastInsertRowid) };
  }

  listTeamEvents(teamId: string, afterSeq: number, limit: number): TeamEventRow[] {
    return this.db
      .prepare("SELECT * FROM team_events WHERE team_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?")
      .all(teamId, afterSeq, limit) as unknown as TeamEventRow[];
  }

  listTeamEventsBefore(teamId: string, beforeSeq: number | null, limit: number): TeamEventRow[] {
    const rows = beforeSeq === null
      ? this.db.prepare("SELECT * FROM team_events WHERE team_id = ? ORDER BY seq DESC LIMIT ?").all(teamId, limit)
      : this.db.prepare("SELECT * FROM team_events WHERE team_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?").all(teamId, beforeSeq, limit);
    return (rows as unknown as TeamEventRow[]).reverse();
  }

  countTeamEventsBefore(teamId: string, seq: number): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM team_events WHERE team_id = ? AND seq < ?")
      .get(teamId, seq) as { n: number };
    return Number(row.n);
  }

  headTeamEventSeq(teamId: string): number {
    const row = this.db
      .prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM team_events WHERE team_id = ?")
      .get(teamId) as { seq: number };
    return Number(row.seq);
  }

  // ── M4：能力画像（迁移 4） ──

  insertCapabilityProfile(row: CapabilityProfileRow): void {
    insertRow(this.db, "capability_profiles", CAPABILITY_PROFILE_COLUMNS, row);
  }

  getCapabilityProfile(id: string): CapabilityProfileRow | undefined {
    return this.db.prepare("SELECT * FROM capability_profiles WHERE id = ?").get(id) as
      | CapabilityProfileRow
      | undefined;
  }

  getCapabilityProfileByKey(comboKey: string): CapabilityProfileRow | undefined {
    return this.db
      .prepare("SELECT * FROM capability_profiles WHERE combo_key = ?")
      .get(comboKey) as CapabilityProfileRow | undefined;
  }

  listCapabilityProfiles(filter?: { harnessId?: string }): CapabilityProfileRow[] {
    if (filter?.harnessId !== undefined) {
      return this.db
        .prepare(
          "SELECT * FROM capability_profiles WHERE harness_id = ? ORDER BY harness_id ASC, combo_key ASC",
        )
        .all(filter.harnessId) as unknown as CapabilityProfileRow[];
    }
    return this.db
      .prepare("SELECT * FROM capability_profiles ORDER BY harness_id ASC, combo_key ASC")
      .all() as unknown as CapabilityProfileRow[];
  }

  updateCapabilityProfile(
    id: string,
    patch: Partial<Omit<CapabilityProfileRow, "id" | "created_at">>,
  ): void {
    updateRow(this.db, "capability_profiles", id, patch, CAPABILITY_PROFILE_PATCH_COLUMNS);
  }

  // ── M4：团队策略 ──

  getTeamPolicy(teamId: string): TeamPolicyRow | undefined {
    return this.db.prepare("SELECT * FROM team_policies WHERE team_id = ?").get(teamId) as
      | TeamPolicyRow
      | undefined;
  }

  upsertTeamPolicy(row: TeamPolicyRow): void {
    this.db
      .prepare(
        `INSERT INTO team_policies (
          team_id, strategy, weights_json, default_auto_dispatch, isolation_mode, auto_merge, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(team_id) DO UPDATE SET
          strategy = excluded.strategy,
          weights_json = excluded.weights_json,
          default_auto_dispatch = excluded.default_auto_dispatch,
          isolation_mode = excluded.isolation_mode,
          auto_merge = excluded.auto_merge,
          updated_at = excluded.updated_at`,
      )
      .run(
        row.team_id,
        row.strategy,
        row.weights_json,
        row.default_auto_dispatch,
        row.isolation_mode,
        row.auto_merge,
        row.updated_at,
      );
  }

  updateTeamPolicy(teamId: string, patch: Partial<Omit<TeamPolicyRow, "team_id">>): void {
    updateRowByKey(
      this.db,
      "team_policies",
      "team_id",
      teamId,
      patch,
      TEAM_POLICY_PATCH_COLUMNS,
    );
  }

  // ── M4：预算 ──

  getTeamBudget(teamId: string): TeamBudgetRow | undefined {
    return this.db.prepare("SELECT * FROM team_budgets WHERE team_id = ?").get(teamId) as
      | TeamBudgetRow
      | undefined;
  }

  upsertTeamBudget(row: TeamBudgetRow): void {
    this.db
      .prepare(
        `INSERT INTO team_budgets (
          team_id, hard_cap_tokens, soft_cap_tokens, unknown_reserve_tokens, created_at, updated_at, period
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(team_id) DO UPDATE SET
          hard_cap_tokens = excluded.hard_cap_tokens,
          soft_cap_tokens = excluded.soft_cap_tokens,
          unknown_reserve_tokens = excluded.unknown_reserve_tokens,
          updated_at = excluded.updated_at,
          period = excluded.period`,
      )
      .run(
        row.team_id,
        row.hard_cap_tokens,
        row.soft_cap_tokens,
        row.unknown_reserve_tokens,
        row.created_at,
        row.updated_at,
        row.period ?? "none",
      );
  }

  updateTeamBudget(
    teamId: string,
    patch: Partial<Omit<TeamBudgetRow, "team_id" | "created_at">>,
  ): void {
    updateRowByKey(
      this.db,
      "team_budgets",
      "team_id",
      teamId,
      patch,
      TEAM_BUDGET_PATCH_COLUMNS,
    );
  }

  getTeamMemberBudget(memberId: string): TeamMemberBudgetRow | undefined {
    return this.db
      .prepare("SELECT * FROM team_member_budgets WHERE member_id = ?")
      .get(memberId) as TeamMemberBudgetRow | undefined;
  }

  listTeamMemberBudgets(teamId: string): TeamMemberBudgetRow[] {
    return this.db
      .prepare("SELECT * FROM team_member_budgets WHERE team_id = ? ORDER BY member_id ASC")
      .all(teamId) as unknown as TeamMemberBudgetRow[];
  }

  upsertTeamMemberBudget(row: TeamMemberBudgetRow): void {
    this.db
      .prepare(
        `INSERT INTO team_member_budgets (member_id, team_id, hard_cap_tokens, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(member_id) DO UPDATE SET
           team_id = excluded.team_id,
           hard_cap_tokens = excluded.hard_cap_tokens,
           updated_at = excluded.updated_at`,
      )
      .run(row.member_id, row.team_id, row.hard_cap_tokens, row.updated_at);
  }

  insertBudgetReservation(row: BudgetReservationRow): void {
    insertRow(this.db, "budget_reservations", BUDGET_RESERVATION_COLUMNS, row);
  }

  getBudgetReservation(id: string): BudgetReservationRow | undefined {
    return this.db.prepare("SELECT * FROM budget_reservations WHERE id = ?").get(id) as
      | BudgetReservationRow
      | undefined;
  }

  listBudgetReservations(
    teamId: string,
    opts?: { status?: string; limit?: number },
  ): BudgetReservationRow[] {
    const limit = Math.min(Math.max(Math.trunc(opts?.limit ?? 100), 1), 500);
    if (opts?.status !== undefined) {
      return this.db
        .prepare(
          "SELECT * FROM budget_reservations WHERE team_id = ? AND status = ? ORDER BY created_at DESC, id DESC LIMIT ?",
        )
        .all(teamId, opts.status, limit) as unknown as BudgetReservationRow[];
    }
    return this.db
      .prepare(
        "SELECT * FROM budget_reservations WHERE team_id = ? ORDER BY created_at DESC, id DESC LIMIT ?",
      )
      .all(teamId, limit) as unknown as BudgetReservationRow[];
  }

  updateBudgetReservation(
    id: string,
    patch: Partial<
      Omit<BudgetReservationRow, "id" | "team_id" | "member_id" | "created_at">
    >,
  ): void {
    updateRow(this.db, "budget_reservations", id, patch, BUDGET_RESERVATION_PATCH_COLUMNS);
  }

  sumBudgetReservations(
    teamId: string,
    field: "reserved_tokens" | "settled_tokens",
    opts?: { memberId?: string; status?: string },
  ): number {
    if (field !== "reserved_tokens" && field !== "settled_tokens") {
      throw new Error(`非法的汇总列：${String(field)}`);
    }
    const where = ["team_id = ?"];
    const params: SqlValue[] = [teamId];
    if (opts?.memberId !== undefined) {
      where.push("member_id = ?");
      params.push(opts.memberId);
    }
    if (opts?.status !== undefined) {
      where.push("status = ?");
      params.push(opts.status);
    }
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(${field}), 0) AS total FROM budget_reservations WHERE ${where.join(
          " AND ",
        )}`,
      )
      .get(...params) as { total: number };
    return Number(row.total);
  }

  // ── M4：并发写入隔离 ──

  insertTaskIsolation(row: TaskIsolationRow): void {
    insertRow(this.db, "task_isolations", TASK_ISOLATION_COLUMNS, { ...row, include_dirty: row.include_dirty ?? 0 });
  }

  getTaskIsolation(id: string): TaskIsolationRow | undefined {
    return this.db.prepare("SELECT * FROM task_isolations WHERE id = ?").get(id) as
      | TaskIsolationRow
      | undefined;
  }

  listTaskIsolations(taskId: string): TaskIsolationRow[] {
    return this.db
      .prepare(
        "SELECT * FROM task_isolations WHERE task_id = ? ORDER BY created_at ASC, id ASC",
      )
      .all(taskId) as unknown as TaskIsolationRow[];
  }

  listTeamIsolations(teamId: string, opts?: { status?: string }): TaskIsolationRow[] {
    if (opts?.status !== undefined) {
      return this.db
        .prepare(
          "SELECT * FROM task_isolations WHERE team_id = ? AND status = ? ORDER BY created_at ASC, id ASC",
        )
        .all(teamId, opts.status) as unknown as TaskIsolationRow[];
    }
    return this.db
      .prepare("SELECT * FROM task_isolations WHERE team_id = ? ORDER BY created_at ASC, id ASC")
      .all(teamId) as unknown as TaskIsolationRow[];
  }

  updateTaskIsolation(
    id: string,
    patch: Partial<Omit<TaskIsolationRow, "id" | "team_id" | "task_id" | "created_at">>,
  ): void {
    updateRow(this.db, "task_isolations", id, patch, TASK_ISOLATION_PATCH_COLUMNS);
  }

  // ── CT0 核心表 CRUD（02a）：missions / revisions / agents / bindings / cycles /
  //    schedules / trigger_events / policy_revisions / decisions / decision_responses ──

  insertMission(row: MissionRow): void {
    insertRow(this.db, "missions", MISSION_COLUMNS, row);
  }

  getMission(id: string): MissionRow | undefined {
    return this.db.prepare("SELECT * FROM missions WHERE id = ?").get(id) as
      | MissionRow
      | undefined;
  }

  listMissions(filter?: { status?: string }): MissionRow[] {
    if (filter?.status !== undefined) {
      return this.db
        .prepare("SELECT * FROM missions WHERE status = ? ORDER BY updated_at DESC, id DESC")
        .all(filter.status) as unknown as MissionRow[];
    }
    return this.db
      .prepare("SELECT * FROM missions ORDER BY updated_at DESC, id DESC")
      .all() as unknown as MissionRow[];
  }

  updateMission(id: string, patch: Partial<MissionRow>): void {
    updateRow(this.db, "missions", id, patch, MISSION_PATCH_COLUMNS);
  }

  insertMissionRevision(row: MissionRevisionRow): void {
    insertRow(this.db, "mission_revisions", MISSION_REVISION_COLUMNS, row);
  }

  getMissionRevision(id: string): MissionRevisionRow | undefined {
    return this.db.prepare("SELECT * FROM mission_revisions WHERE id = ?").get(id) as
      | MissionRevisionRow
      | undefined;
  }

  getMissionRevisionByVersion(
    missionId: string,
    version: number,
  ): MissionRevisionRow | undefined {
    return this.db
      .prepare("SELECT * FROM mission_revisions WHERE mission_id = ? AND version = ?")
      .get(missionId, version) as MissionRevisionRow | undefined;
  }

  listMissionRevisions(missionId: string): MissionRevisionRow[] {
    return this.db
      .prepare("SELECT * FROM mission_revisions WHERE mission_id = ? ORDER BY version ASC")
      .all(missionId) as unknown as MissionRevisionRow[];
  }

  insertAgent(row: AgentRow): void {
    insertRow(this.db, "agents", AGENT_COLUMNS, row);
  }

  getAgent(id: string): AgentRow | undefined {
    return this.db.prepare("SELECT * FROM agents WHERE id = ?").get(id) as AgentRow | undefined;
  }

  listAgents(missionId?: string): AgentRow[] {
    if (missionId !== undefined) {
      return this.db
        .prepare("SELECT * FROM agents WHERE mission_id = ? ORDER BY created_at ASC, id ASC")
        .all(missionId) as unknown as AgentRow[];
    }
    return this.db
      .prepare("SELECT * FROM agents ORDER BY created_at ASC, id ASC")
      .all() as unknown as AgentRow[];
  }

  updateAgent(id: string, patch: Partial<AgentRow>): void {
    updateRow(this.db, "agents", id, patch, AGENT_PATCH_COLUMNS);
  }

  insertAgentBinding(row: AgentBindingRow): void {
    insertRow(this.db, "agent_bindings", AGENT_BINDING_COLUMNS, row);
  }

  getAgentBinding(id: string): AgentBindingRow | undefined {
    return this.db.prepare("SELECT * FROM agent_bindings WHERE id = ?").get(id) as
      | AgentBindingRow
      | undefined;
  }

  listAgentBindings(agentId: string): AgentBindingRow[] {
    return this.db
      .prepare("SELECT * FROM agent_bindings WHERE agent_id = ? ORDER BY created_at ASC, id ASC")
      .all(agentId) as unknown as AgentBindingRow[];
  }

  updateAgentBinding(id: string, patch: Partial<AgentBindingRow>): void {
    updateRow(this.db, "agent_bindings", id, patch, AGENT_BINDING_PATCH_COLUMNS);
  }

  insertMissionCycle(row: MissionCycleRow): void {
    insertRow(this.db, "mission_cycles", MISSION_CYCLE_COLUMNS, row);
  }

  getMissionCycle(id: string): MissionCycleRow | undefined {
    return this.db.prepare("SELECT * FROM mission_cycles WHERE id = ?").get(id) as
      | MissionCycleRow
      | undefined;
  }

  listMissionCycles(missionId: string): MissionCycleRow[] {
    return this.db
      .prepare("SELECT * FROM mission_cycles WHERE mission_id = ? ORDER BY cycle_no ASC")
      .all(missionId) as unknown as MissionCycleRow[];
  }

  updateMissionCycle(id: string, patch: Partial<MissionCycleRow>): void {
    updateRow(this.db, "mission_cycles", id, patch, MISSION_CYCLE_PATCH_COLUMNS);
  }

  insertSchedule(row: ScheduleRow): void {
    insertRow(this.db, "schedules", SCHEDULE_COLUMNS, row);
  }

  getSchedule(id: string): ScheduleRow | undefined {
    return this.db.prepare("SELECT * FROM schedules WHERE id = ?").get(id) as
      | ScheduleRow
      | undefined;
  }

  listSchedules(missionId: string, filter?: { status?: string }): ScheduleRow[] {
    // next_wake_at 可能为空：空值按 created_at 兜底排在后面。
    const order = "ORDER BY next_wake_at IS NULL ASC, next_wake_at ASC, created_at ASC, id ASC";
    if (filter?.status !== undefined) {
      return this.db
        .prepare(`SELECT * FROM schedules WHERE mission_id = ? AND status = ? ${order}`)
        .all(missionId, filter.status) as unknown as ScheduleRow[];
    }
    return this.db
      .prepare(`SELECT * FROM schedules WHERE mission_id = ? ${order}`)
      .all(missionId) as unknown as ScheduleRow[];
  }

  updateSchedule(id: string, patch: Partial<ScheduleRow>): void {
    updateRow(this.db, "schedules", id, patch, SCHEDULE_PATCH_COLUMNS);
  }

  listDueSchedules(nowIso: string): ScheduleRow[] {
    return this.db
      .prepare(
        "SELECT * FROM schedules WHERE status = 'active' AND next_wake_at IS NOT NULL AND next_wake_at <= ? ORDER BY next_wake_at ASC, id ASC",
      )
      .all(nowIso) as unknown as ScheduleRow[];
  }

  insertTriggerEvent(row: TriggerEventRow): void {
    insertRow(this.db, "trigger_events", TRIGGER_EVENT_COLUMNS, row);
  }

  getTriggerEvent(id: string): TriggerEventRow | undefined {
    return this.db.prepare("SELECT * FROM trigger_events WHERE id = ?").get(id) as
      | TriggerEventRow
      | undefined;
  }

  findTriggerEventByDedupe(missionId: string, dedupeKey: string): TriggerEventRow | undefined {
    return this.db
      .prepare("SELECT * FROM trigger_events WHERE mission_id = ? AND dedupe_key = ?")
      .get(missionId, dedupeKey) as TriggerEventRow | undefined;
  }

  listTriggerEvents(missionId: string, filter?: { status?: string }): TriggerEventRow[] {
    if (filter?.status !== undefined) {
      return this.db
        .prepare(
          "SELECT * FROM trigger_events WHERE mission_id = ? AND status = ? ORDER BY received_at ASC, id ASC",
        )
        .all(missionId, filter.status) as unknown as TriggerEventRow[];
    }
    return this.db
      .prepare(
        "SELECT * FROM trigger_events WHERE mission_id = ? ORDER BY received_at ASC, id ASC",
      )
      .all(missionId) as unknown as TriggerEventRow[];
  }

  updateTriggerEvent(id: string, patch: Partial<TriggerEventRow>): void {
    updateRow(this.db, "trigger_events", id, patch, TRIGGER_EVENT_PATCH_COLUMNS);
  }

  insertPolicyRevision(row: PolicyRevisionRow): void {
    insertRow(this.db, "policy_revisions", POLICY_REVISION_COLUMNS, row);
  }

  getPolicyRevision(id: string): PolicyRevisionRow | undefined {
    return this.db.prepare("SELECT * FROM policy_revisions WHERE id = ?").get(id) as
      | PolicyRevisionRow
      | undefined;
  }

  getPolicyRevisionByVersion(missionId: string, version: number): PolicyRevisionRow | undefined {
    return this.db
      .prepare("SELECT * FROM policy_revisions WHERE mission_id = ? AND version = ?")
      .get(missionId, version) as PolicyRevisionRow | undefined;
  }

  listPolicyRevisions(missionId: string): PolicyRevisionRow[] {
    return this.db
      .prepare("SELECT * FROM policy_revisions WHERE mission_id = ? ORDER BY version ASC")
      .all(missionId) as unknown as PolicyRevisionRow[];
  }

  insertDecision(row: DecisionRow): void {
    insertRow(this.db, "decisions", DECISION_COLUMNS, row);
  }

  getDecision(id: string): DecisionRow | undefined {
    return this.db.prepare("SELECT * FROM decisions WHERE id = ?").get(id) as
      | DecisionRow
      | undefined;
  }

  listDecisions(missionId: string, filter?: { status?: string }): DecisionRow[] {
    if (filter?.status !== undefined) {
      return this.db
        .prepare(
          "SELECT * FROM decisions WHERE mission_id = ? AND status = ? ORDER BY created_at DESC, id DESC",
        )
        .all(missionId, filter.status) as unknown as DecisionRow[];
    }
    return this.db
      .prepare("SELECT * FROM decisions WHERE mission_id = ? ORDER BY created_at DESC, id DESC")
      .all(missionId) as unknown as DecisionRow[];
  }

  updateDecision(id: string, patch: Partial<DecisionRow>): void {
    updateRow(this.db, "decisions", id, patch, DECISION_PATCH_COLUMNS);
  }

  insertDecisionResponse(row: DecisionResponseRow): void {
    insertRow(this.db, "decision_responses", DECISION_RESPONSE_COLUMNS, row);
  }

  getDecisionResponse(id: string): DecisionResponseRow | undefined {
    return this.db.prepare("SELECT * FROM decision_responses WHERE id = ?").get(id) as
      | DecisionResponseRow
      | undefined;
  }

  listDecisionResponses(decisionId: string): DecisionResponseRow[] {
    return this.db
      .prepare(
        "SELECT * FROM decision_responses WHERE decision_id = ? ORDER BY created_at ASC, id ASC",
      )
      .all(decisionId) as unknown as DecisionResponseRow[];
  }

  // ── CT0 其余表 CRUD（02b）：预算 / 记忆 / 审查 / 事件 / 检查点 / 通知 / 产物 / 反馈 ──

  // 资源池

  insertResourcePool(row: ResourcePoolRow): void {
    insertRow(this.db, "resource_pools", RESOURCE_POOL_COLUMNS, row);
  }

  getResourcePool(id: string): ResourcePoolRow | undefined {
    return this.db.prepare("SELECT * FROM resource_pools WHERE id = ?").get(id) as
      | ResourcePoolRow
      | undefined;
  }

  listResourcePools(filter?: { scope?: string; missionId?: string }): ResourcePoolRow[] {
    const where: string[] = [];
    const params: SqlValue[] = [];
    if (filter?.scope !== undefined) {
      where.push("scope = ?");
      params.push(filter.scope);
    }
    if (filter?.missionId !== undefined) {
      where.push("mission_id = ?");
      params.push(filter.missionId);
    }
    const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    return this.db
      .prepare(`SELECT * FROM resource_pools ${clause} ORDER BY created_at ASC, id ASC`)
      .all(...params) as unknown as ResourcePoolRow[];
  }

  updateResourcePool(id: string, patch: Partial<ResourcePoolRow>): void {
    updateRow(this.db, "resource_pools", id, patch, RESOURCE_POOL_PATCH_COLUMNS);
  }

  // 预算周期

  insertBudgetPeriod(row: BudgetPeriodRow): void {
    insertRow(this.db, "budget_periods", BUDGET_PERIOD_COLUMNS, row);
  }

  getBudgetPeriod(id: string): BudgetPeriodRow | undefined {
    return this.db.prepare("SELECT * FROM budget_periods WHERE id = ?").get(id) as
      | BudgetPeriodRow
      | undefined;
  }

  listBudgetPeriods(missionId: string): BudgetPeriodRow[] {
    return this.db
      .prepare(
        "SELECT * FROM budget_periods WHERE mission_id = ? ORDER BY period_start DESC, id DESC",
      )
      .all(missionId) as unknown as BudgetPeriodRow[];
  }

  updateBudgetPeriod(id: string, patch: Partial<BudgetPeriodRow>): void {
    updateRow(this.db, "budget_periods", id, patch, BUDGET_PERIOD_PATCH_COLUMNS);
  }

  // 使命用量台账

  insertMissionUsageLedgerEntry(row: MissionUsageLedgerRow): void {
    insertRow(this.db, "mission_usage_ledger", MISSION_USAGE_LEDGER_COLUMNS, row);
  }

  getMissionUsageLedgerEntry(id: string): MissionUsageLedgerRow | undefined {
    return this.db.prepare("SELECT * FROM mission_usage_ledger WHERE id = ?").get(id) as
      | MissionUsageLedgerRow
      | undefined;
  }

  listMissionUsageLedger(
    missionId: string,
    filter?: { status?: string; periodId?: string },
  ): MissionUsageLedgerRow[] {
    const where = ["mission_id = ?"];
    const params: SqlValue[] = [missionId];
    if (filter?.status !== undefined) {
      where.push("status = ?");
      params.push(filter.status);
    }
    if (filter?.periodId !== undefined) {
      where.push("period_id = ?");
      params.push(filter.periodId);
    }
    return this.db
      .prepare(
        `SELECT * FROM mission_usage_ledger WHERE ${where.join(
          " AND ",
        )} ORDER BY created_at ASC, id ASC`,
      )
      .all(...params) as unknown as MissionUsageLedgerRow[];
  }

  updateMissionUsageLedgerEntry(id: string, patch: Partial<MissionUsageLedgerRow>): void {
    updateRow(this.db, "mission_usage_ledger", id, patch, MISSION_USAGE_LEDGER_PATCH_COLUMNS);
  }

  /** 对非 NULL 值求和；无行时返回 0；字段名非法直接抛错。 */
  sumMissionUsageLedger(
    missionId: string,
    field: "reserved_amount" | "settled_amount",
    filter?: { status?: string; periodId?: string },
  ): number {
    if (field !== "reserved_amount" && field !== "settled_amount") {
      throw new Error(`非法的汇总列：${String(field)}`);
    }
    const where = ["mission_id = ?"];
    const params: SqlValue[] = [missionId];
    if (filter?.status !== undefined) {
      where.push("status = ?");
      params.push(filter.status);
    }
    if (filter?.periodId !== undefined) {
      where.push("period_id = ?");
      params.push(filter.periodId);
    }
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(${field}), 0) AS total FROM mission_usage_ledger WHERE ${where.join(
          " AND ",
        )}`,
      )
      .get(...params) as { total: number };
    return Number(row.total);
  }

  /** 全局共享池用量汇总（排除 grant）：已结算用量 + 进行中预留。 */
  sumGlobalLedger(): { used: number; reserved: number } {
    const row = this.db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN status = 'settled' AND kind != 'grant' THEN COALESCE(settled_amount, 0) ELSE 0 END), 0) AS used,
           COALESCE(SUM(CASE WHEN status = 'reserved' THEN reserved_amount ELSE 0 END), 0) AS reserved
         FROM mission_usage_ledger`,
      )
      .get() as { used: number; reserved: number };
    return { used: Number(row.used ?? 0), reserved: Number(row.reserved ?? 0) };
  }

  // 审查运行与发现项

  insertReviewRun(row: ReviewRunRow): void {
    insertRow(this.db, "review_runs", REVIEW_RUN_COLUMNS, row);
  }

  getReviewRun(id: string): ReviewRunRow | undefined {
    return this.db.prepare("SELECT * FROM review_runs WHERE id = ?").get(id) as
      | ReviewRunRow
      | undefined;
  }

  listReviewRuns(missionId: string, filter?: { status?: string }): ReviewRunRow[] {
    if (filter?.status !== undefined) {
      return this.db
        .prepare(
          "SELECT * FROM review_runs WHERE mission_id = ? AND status = ? ORDER BY created_at DESC, id DESC",
        )
        .all(missionId, filter.status) as unknown as ReviewRunRow[];
    }
    return this.db
      .prepare("SELECT * FROM review_runs WHERE mission_id = ? ORDER BY created_at DESC, id DESC")
      .all(missionId) as unknown as ReviewRunRow[];
  }

  /** CT3-BE-06：按审查员会话查最近一条审查运行（运行时注入 provider 判定 reviewer 用）。 */
  findReviewRunByReviewerSession(sessionId: string): ReviewRunRow | undefined {
    return this.db
      .prepare(
        "SELECT * FROM review_runs WHERE reviewer_session_id = ? ORDER BY created_at DESC, id DESC LIMIT 1",
      )
      .get(sessionId) as ReviewRunRow | undefined;
  }

  updateReviewRun(id: string, patch: Partial<ReviewRunRow>): void {
    updateRow(this.db, "review_runs", id, patch, REVIEW_RUN_PATCH_COLUMNS);
  }

  insertReviewFinding(row: ReviewFindingRow): void {
    insertRow(this.db, "review_findings", REVIEW_FINDING_COLUMNS, row);
  }

  getReviewFinding(id: string): ReviewFindingRow | undefined {
    return this.db.prepare("SELECT * FROM review_findings WHERE id = ?").get(id) as
      | ReviewFindingRow
      | undefined;
  }

  listReviewFindings(reviewRunId: string): ReviewFindingRow[] {
    return this.db
      .prepare("SELECT * FROM review_findings WHERE review_run_id = ? ORDER BY finding_no ASC")
      .all(reviewRunId) as unknown as ReviewFindingRow[];
  }

  updateReviewFinding(id: string, patch: Partial<ReviewFindingRow>): void {
    updateRow(this.db, "review_findings", id, patch, REVIEW_FINDING_PATCH_COLUMNS);
  }

  // 使命事件（append-only）

  insertMissionEvent(row: MissionEventRow): void {
    insertRow(this.db, "mission_events", MISSION_EVENT_COLUMNS, row);
  }

  listMissionEvents(missionId: string, afterSeq = 0, limit = 100): MissionEventRow[] {
    return this.db
      .prepare(
        "SELECT * FROM mission_events WHERE mission_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?",
      )
      .all(missionId, afterSeq, limit) as unknown as MissionEventRow[];
  }

  listMissionEventsBefore(missionId: string, beforeSeq: number | null, limit = 100): MissionEventRow[] {
    const rows = beforeSeq === null
      ? this.db.prepare("SELECT * FROM mission_events WHERE mission_id = ? ORDER BY seq DESC LIMIT ?").all(missionId, limit)
      : this.db.prepare("SELECT * FROM mission_events WHERE mission_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?").all(missionId, beforeSeq, limit);
    return (rows as unknown as MissionEventRow[]).reverse();
  }

  countMissionEventsBefore(missionId: string, seq: number): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM mission_events WHERE mission_id = ? AND seq < ?")
      .get(missionId, seq) as { n: number };
    return Number(row.n);
  }

  /** 当前最大 seq；无事件时返回 0。 */
  headMissionEventSeq(missionId: string): number {
    const row = this.db
      .prepare("SELECT COALESCE(MAX(seq), 0) AS head FROM mission_events WHERE mission_id = ?")
      .get(missionId) as { head: number };
    return Number(row.head);
  }

  findMissionEventByDedupe(missionId: string, dedupeKey: string): MissionEventRow | undefined {
    return this.db
      .prepare("SELECT * FROM mission_events WHERE mission_id = ? AND dedupe_key = ?")
      .get(missionId, dedupeKey) as MissionEventRow | undefined;
  }

  // 使命检查点

  insertMissionCheckpoint(row: MissionCheckpointRow): void {
    insertRow(this.db, "mission_checkpoints", MISSION_CHECKPOINT_COLUMNS, row);
  }

  getMissionCheckpoint(id: string): MissionCheckpointRow | undefined {
    return this.db.prepare("SELECT * FROM mission_checkpoints WHERE id = ?").get(id) as
      | MissionCheckpointRow
      | undefined;
  }

  listMissionCheckpoints(missionId: string): MissionCheckpointRow[] {
    return this.db
      .prepare(
        "SELECT * FROM mission_checkpoints WHERE mission_id = ? ORDER BY created_at DESC, id DESC",
      )
      .all(missionId) as unknown as MissionCheckpointRow[];
  }

  latestMissionCheckpoint(missionId: string): MissionCheckpointRow | undefined {
    return this.db
      .prepare(
        "SELECT * FROM mission_checkpoints WHERE mission_id = ? ORDER BY created_at DESC, id DESC LIMIT 1",
      )
      .get(missionId) as MissionCheckpointRow | undefined;
  }

  // 通知外发队列

  insertNotificationOutbox(row: NotificationOutboxRow): void {
    insertRow(this.db, "notification_outbox", NOTIFICATION_OUTBOX_COLUMNS, row);
  }

  getNotificationOutbox(id: string): NotificationOutboxRow | undefined {
    return this.db.prepare("SELECT * FROM notification_outbox WHERE id = ?").get(id) as
      | NotificationOutboxRow
      | undefined;
  }

  getNotificationOutboxByKey(idempotencyKey: string): NotificationOutboxRow | undefined {
    return this.db
      .prepare("SELECT * FROM notification_outbox WHERE idempotency_key = ?")
      .get(idempotencyKey) as NotificationOutboxRow | undefined;
  }

  listNotificationOutbox(filter?: {
    missionId?: string;
    status?: string;
  }): NotificationOutboxRow[] {
    const where: string[] = [];
    const params: SqlValue[] = [];
    if (filter?.missionId !== undefined) {
      where.push("mission_id = ?");
      params.push(filter.missionId);
    }
    if (filter?.status !== undefined) {
      where.push("status = ?");
      params.push(filter.status);
    }
    const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    return this.db
      .prepare(`SELECT * FROM notification_outbox ${clause} ORDER BY created_at ASC, id ASC`)
      .all(...params) as unknown as NotificationOutboxRow[];
  }

  updateNotificationOutbox(id: string, patch: Partial<NotificationOutboxRow>): void {
    updateRow(this.db, "notification_outbox", id, patch, NOTIFICATION_OUTBOX_PATCH_COLUMNS);
  }

  // 产物

  insertArtifact(row: ArtifactRow): void {
    insertRow(this.db, "artifacts", ARTIFACT_COLUMNS, row);
  }

  getArtifact(id: string): ArtifactRow | undefined {
    return this.db.prepare("SELECT * FROM artifacts WHERE id = ?").get(id) as
      | ArtifactRow
      | undefined;
  }

  listArtifacts(missionId: string, filter?: { cycleId?: string; taskId?: string }): ArtifactRow[] {
    const where = ["mission_id = ?"];
    const params: SqlValue[] = [missionId];
    if (filter?.cycleId !== undefined) {
      where.push("cycle_id = ?");
      params.push(filter.cycleId);
    }
    if (filter?.taskId !== undefined) {
      where.push("task_id = ?");
      params.push(filter.taskId);
    }
    return this.db
      .prepare(
        `SELECT * FROM artifacts WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC`,
      )
      .all(...params) as unknown as ArtifactRow[];
  }

  // 外部反馈

  insertFeedbackItem(row: FeedbackItemRow): void {
    insertRow(this.db, "feedback_items", FEEDBACK_ITEM_COLUMNS, row);
  }

  getFeedbackItem(id: string): FeedbackItemRow | undefined {
    return this.db.prepare("SELECT * FROM feedback_items WHERE id = ?").get(id) as
      | FeedbackItemRow
      | undefined;
  }

  findFeedbackItemByDedupe(missionId: string, dedupeKey: string): FeedbackItemRow | undefined {
    return this.db
      .prepare("SELECT * FROM feedback_items WHERE mission_id = ? AND dedupe_key = ?")
      .get(missionId, dedupeKey) as FeedbackItemRow | undefined;
  }

  listFeedbackItems(missionId: string, filter?: { status?: string }): FeedbackItemRow[] {
    if (filter?.status !== undefined) {
      return this.db
        .prepare(
          "SELECT * FROM feedback_items WHERE mission_id = ? AND status = ? ORDER BY received_at DESC, id DESC",
        )
        .all(missionId, filter.status) as unknown as FeedbackItemRow[];
    }
    return this.db
      .prepare(
        "SELECT * FROM feedback_items WHERE mission_id = ? ORDER BY received_at DESC, id DESC",
      )
      .all(missionId) as unknown as FeedbackItemRow[];
  }

  updateFeedbackItem(id: string, patch: Partial<FeedbackItemRow>): void {
    updateRow(this.db, "feedback_items", id, patch, FEEDBACK_ITEM_PATCH_COLUMNS);
  }

  // ── CT6（迁移 6）：Agent 派生继承记录 / 自我改进提案 ──

  insertAgentInheritance(row: AgentInheritanceRow): void {
    insertRow(this.db, "agent_inheritances", AGENT_INHERITANCE_COLUMNS, row);
  }

  getAgentInheritance(id: string): AgentInheritanceRow | undefined {
    return this.db
      .prepare("SELECT * FROM agent_inheritances WHERE id = ?")
      .get(id) as AgentInheritanceRow | undefined;
  }

  listAgentInheritances(filter?: {
    sourceAgentId?: string;
    targetAgentId?: string;
  }): AgentInheritanceRow[] {
    const where: string[] = [];
    const params: SqlValue[] = [];
    if (filter?.sourceAgentId !== undefined) {
      where.push("source_agent_id = ?");
      params.push(filter.sourceAgentId);
    }
    if (filter?.targetAgentId !== undefined) {
      where.push("target_agent_id = ?");
      params.push(filter.targetAgentId);
    }
    const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    return this.db
      .prepare(`SELECT * FROM agent_inheritances ${clause} ORDER BY created_at DESC, id DESC`)
      .all(...params) as unknown as AgentInheritanceRow[];
  }

  insertImprovementProposal(row: ImprovementProposalRow): void {
    insertRow(this.db, "improvement_proposals", IMPROVEMENT_PROPOSAL_COLUMNS, row);
  }

  getImprovementProposal(id: string): ImprovementProposalRow | undefined {
    return this.db
      .prepare("SELECT * FROM improvement_proposals WHERE id = ?")
      .get(id) as ImprovementProposalRow | undefined;
  }

  listImprovementProposals(filter?: {
    status?: string;
    missionId?: string;
    layer?: string;
    limit?: number;
  }): ImprovementProposalRow[] {
    const where: string[] = [];
    const params: SqlValue[] = [];
    if (filter?.status !== undefined) {
      where.push("status = ?");
      params.push(filter.status);
    }
    if (filter?.missionId !== undefined) {
      where.push("mission_id = ?");
      params.push(filter.missionId);
    }
    if (filter?.layer !== undefined) {
      where.push("layer = ?");
      params.push(filter.layer);
    }
    const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    // 默认 100，上限 200。
    const rawLimit = filter?.limit ?? 100;
    const limit = Number.isFinite(rawLimit)
      ? Math.min(200, Math.max(1, Math.trunc(rawLimit)))
      : 100;
    return this.db
      .prepare(
        `SELECT * FROM improvement_proposals ${clause} ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
      .all(...params, limit) as unknown as ImprovementProposalRow[];
  }

  updateImprovementProposal(
    id: string,
    patch: Partial<
      Pick<
        ImprovementProposalRow,
        "status" | "reviewed_by" | "reviewed_at" | "review_note" | "updated_at"
      >
    >,
  ): void {
    updateRow(this.db, "improvement_proposals", id, patch, IMPROVEMENT_PROPOSAL_PATCH_COLUMNS);
  }
}

const SESSION_COLUMNS = new Set([
  "id",
  "title",
  "harness",
  "harness_locked",
  "harness_session_id",
  "harness_slot",
  "harness_profile",
  "model",
  "effort",
  "permission_mode",
  "workspace_path",
  "project_id",
  "archived_at",
  "status",
  "adapter_protocol_version",
  "created_at",
  "updated_at",
  "mission_id",
  "kind",
  "pending_handoff",
]);

const TURN_COLUMNS = new Set([
  "id",
  "session_id",
  "ordinal",
  "user_item_id",
  "user_text",
  "status",
  "harness_session_id",
  "error_json",
  "usage_json",
  "started_at",
  "ended_at",
  "adapter_protocol_version",
]);

export function assertSessionColumn(key: string): void {
  if (!SESSION_COLUMNS.has(key)) throw new Error(`非法的会话列：${key}`);
}

export function assertTurnColumn(key: string): void {
  if (!TURN_COLUMNS.has(key)) throw new Error(`非法的轮次列：${key}`);
}

const INSTALL_JOB_COLUMNS = new Set([
  "id",
  "harness_id",
  "version",
  "slot_id",
  "status",
  "phase",
  "progress_message",
  "created_at",
  "started_at",
  "ended_at",
  "error_json",
  "log_tail_json",
]);

export function assertInstallJobColumn(key: string): void {
  if (!INSTALL_JOB_COLUMNS.has(key)) throw new Error(`非法的安装任务列：${key}`);
}

/** SQLite 默认变量上限 999，按 500 一批查询 IN 列表。 */
function queryInBatches<T>(
  db: DatabaseSync,
  prefix: string,
  suffix: string,
  ids: string[],
): T[] {
  if (ids.length === 0) return [];
  const out: T[] = [];
  for (let offset = 0; offset < ids.length; offset += 500) {
    const batch = ids.slice(offset, offset + 500);
    const sql = `${prefix}${batch.map(() => "?").join(", ")}${suffix}`;
    out.push(...(db.prepare(sql).all(...batch) as unknown as T[]));
  }
  return out;
}

// ── 团队运行时：列白名单与通用写入助手 ──

type SqlValue = string | number | null;

const TEAM_COLUMNS = [
  "id",
  "name",
  "parent_session_id",
  "status",
  "lead_member_id",
  "max_messages",
  "max_members",
  "discussion_turn_budget",
  "discussion_turns_used",
  "broadcast_cooldown_seconds",
  "closeout_json",
  "workspace_path",
  "project_id",
  "created_at",
  "updated_at",
] as const;

const TEAM_MEMBER_COLUMNS = [
  "id",
  "team_id",
  "name",
  "role",
  "harness_id",
  "harness_slot",
  "harness_profile",
  "model",
  "effort",
  "permission_mode",
  "writable_scope_json",
  "status",
  "session_id",
  "last_error_json",
  "instance_id",
  "removed_at",
  "last_seen_at",
  "workspace_path",
  "created_at",
  "updated_at",
] as const;

const TEAM_TASK_COLUMNS = [
  "id",
  "team_id",
  "title",
  "description",
  "acceptance",
  "assignee_member_id",
  "status",
  "priority",
  "depends_on_json",
  "writable_scope_json",
  "artifacts_json",
  "max_attempts",
  "attempt_count",
  "result_summary",
  "created_by_member_id",
  "created_at",
  "updated_at",
  "started_at",
  "ended_at",
  // M4 新增列。
  "auto_dispatch",
  "dispatch_json",
  "status_reason",
  "result_json",
  "task_kind",
  "acceptance_checks_json",
  "acceptance_commands_approved",
  "include_dirty_workspace",
  "rework_count",
  "gate_json",
  "gate_pending",
  "handoff_id",
  "budget_tokens",
  "assignment_locked",
  "dispatch_contract_json",
] as const;

const TEAM_ATTEMPT_COLUMNS = [
  "id",
  "task_id",
  "member_id",
  "team_id",
  "attempt_no",
  "status",
  "session_id",
  "turn_id",
  "error_json",
  "usage_json",
  "result_text",
  "created_at",
  "started_at",
  "ended_at",
  // M4 新增列。
  "isolation_id",
  "reservation_id",
  "acceptance_json",
] as const;

const TEAM_MESSAGE_COLUMNS = [
  "id",
  "client_message_id",
  "team_id",
  "from_member_id",
  "kind",
  "to_member_id",
  "body",
  "auto_reply",
  "sender_kind",
  "in_reply_to_message_id",
  "identity_source",
  "identity_credential_id",
  "identity_fingerprint",
  "identity_digest",
  "created_at",
] as const;

const TEAM_DELIVERY_COLUMNS = [
  "id",
  "team_id",
  "message_id",
  "recipient_member_id",
  "seq",
  "status",
  "delivered_at",
  "delivered_turn_id",
  "claimed_at",
  "acknowledged_at",
  "wake_attempts",
  "next_attempt_at",
  "last_error_json",
  "validation_error",
  "file_rel",
  "created_at",
] as const;

function columnSet(columns: readonly string[], exclude: readonly string[] = []): Set<string> {
  return new Set(columns.filter((column) => !exclude.includes(column)));
}

const TEAM_PATCH_COLUMNS = new Set([
  "name",
  // B11：lead 换绑时团队父会话跟着换（只有换绑路径写它）。
  "parent_session_id",
  "status",
  "lead_member_id",
  "max_messages",
  "max_members",
  "discussion_turn_budget",
  "discussion_turns_used",
  "broadcast_cooldown_seconds",
  "closeout_json",
  "workspace_path",
  "updated_at",
]);
const TEAM_MEMBER_PATCH_COLUMNS = columnSet(TEAM_MEMBER_COLUMNS, [
  "id",
  "team_id",
  "created_at",
]);
const TEAM_TASK_PATCH_COLUMNS = columnSet(TEAM_TASK_COLUMNS, ["id", "team_id", "created_at"]);
const TEAM_ATTEMPT_PATCH_COLUMNS = columnSet(TEAM_ATTEMPT_COLUMNS, [
  "id",
  "task_id",
  "team_id",
  "attempt_no",
  "created_at",
]);
const TEAM_DELIVERY_PATCH_COLUMNS = columnSet(TEAM_DELIVERY_COLUMNS, [
  "id",
  "team_id",
  "message_id",
  "recipient_member_id",
  "seq",
  "created_at",
]);

// ── M4 新增表的列白名单 ──

const CAPABILITY_PROFILE_COLUMNS = [
  "id",
  "combo_key",
  "harness_id",
  "harness_slot",
  "harness_profile",
  "provider",
  "model",
  "effort",
  "label",
  "subjective_json",
  "observed_json",
  "source",
  "user_overridden",
  "created_at",
  "updated_at",
] as const;
const CAPABILITY_PROFILE_PATCH_COLUMNS = columnSet(CAPABILITY_PROFILE_COLUMNS, ["id", "created_at"]);

const TEAM_POLICY_PATCH_COLUMNS = columnSet(
  [
    "team_id",
    "strategy",
    "weights_json",
    "default_auto_dispatch",
    "isolation_mode",
    "auto_merge",
    "updated_at",
  ],
  ["team_id"],
);

const TEAM_BUDGET_PATCH_COLUMNS = columnSet(
  [
    "team_id",
    "hard_cap_tokens",
    "soft_cap_tokens",
    "unknown_reserve_tokens",
    "created_at",
    "updated_at",
    "period",
  ],
  ["team_id", "created_at"],
);

const BUDGET_RESERVATION_COLUMNS = [
  "id",
  "team_id",
  "member_id",
  "task_id",
  "attempt_id",
  "turn_id",
  "reserved_tokens",
  "settled_tokens",
  "status",
  "created_at",
  "updated_at",
] as const;
const BUDGET_RESERVATION_PATCH_COLUMNS = columnSet(BUDGET_RESERVATION_COLUMNS, [
  "id",
  "team_id",
  "member_id",
  "created_at",
]);

const TASK_ISOLATION_COLUMNS = [
  "id",
  "team_id",
  "task_id",
  "attempt_id",
  "member_id",
  "mode",
  "main_workspace",
  "isolated_workspace",
  "branch",
  "base_ref",
  "commit_sha",
  "base_manifest_json",
  "status",
  "conflict_files_json",
  "merge_error",
  "baseline_json",
  "effective_scope_json",
  "changed_files_json",
  "conflict_detail_json",
  "merge_commit_sha",
  "include_dirty",
  "created_at",
  "updated_at",
] as const;
const TASK_ISOLATION_PATCH_COLUMNS = columnSet(TASK_ISOLATION_COLUMNS, [
  "id",
  "team_id",
  "task_id",
  "created_at",
]);

/** 按固定列名白名单插入整行。 */
function insertRow(
  db: DatabaseSync,
  table: string,
  columns: readonly string[],
  row: object,
): void {
  const record = row as Record<string, unknown>;
  const sql = `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns
    .map(() => "?")
    .join(", ")})`;
  const values = columns.map((column) => {
    const value = record[column];
    return (value === undefined ? null : value) as SqlValue;
  });
  db.prepare(sql).run(...values);
}

/** 按列名白名单更新，忽略 undefined 字段；非法列直接抛错。 */
function updateRow(
  db: DatabaseSync,
  table: string,
  id: string,
  patch: object,
  allowed: Set<string>,
): void {
  const entries = Object.entries(patch as Record<string, unknown>).filter(
    ([, value]) => value !== undefined,
  );
  for (const [key] of entries) {
    if (!allowed.has(key)) throw new Error(`非法的列：${key}`);
  }
  if (entries.length === 0) return;
  const sql = `UPDATE ${table} SET ${entries
    .map(([key]) => `${key} = ?`)
    .join(", ")} WHERE id = ?`;
  db.prepare(sql).run(...entries.map(([, value]) => value as SqlValue), id);
}

/** 按任意单列主键更新（team_policies / team_budgets 以 team_id 为主键）；非法列直接抛错。 */
function updateRowByKey(
  db: DatabaseSync,
  table: string,
  keyColumn: string,
  keyValue: string,
  patch: object,
  allowed: Set<string>,
): void {
  const entries = Object.entries(patch as Record<string, unknown>).filter(([, v]) => v !== undefined);
  for (const [key] of entries) if (!allowed.has(key)) throw new Error(`非法的列：${key}`);
  if (entries.length === 0) return;
  const sql = `UPDATE ${table} SET ${entries.map(([k]) => `${k} = ?`).join(", ")} WHERE ${keyColumn} = ?`;
  db.prepare(sql).run(...entries.map(([, v]) => v as SqlValue), keyValue);
}

// ── CT0（迁移 5）核心表的列白名单 ──

const MISSION_COLUMNS = [
  "id",
  "owner_id",
  "title",
  "status",
  "current_version",
  "contract_json",
  "lead_agent_id",
  "team_id",
  "next_wake_at",
  "created_at",
  "updated_at",
  "archived_at",
  "lead_mode",
  "lead_config_json",
  "workspace_path",
  "project_id",
] as const;
const MISSION_PATCH_COLUMNS = new Set([
  "title",
  "status",
  "current_version",
  "contract_json",
  "lead_agent_id",
  "team_id",
  "next_wake_at",
  "updated_at",
  "archived_at",
  "lead_mode",
  "lead_config_json",
  "workspace_path",
  "project_id",
]);

const MISSION_REVISION_COLUMNS = [
  "id",
  "mission_id",
  "version",
  "contract_json",
  "change_summary",
  "approved_by",
  "effective_at",
  "created_at",
] as const;

const AGENT_COLUMNS = [
  "id",
  "mission_id",
  "role",
  "name",
  "status",
  "behavior_tendency",
  "memory_scope",
  "current_binding_id",
  "created_at",
  "updated_at",
] as const;
const AGENT_PATCH_COLUMNS = new Set([
  "name",
  "status",
  "behavior_tendency",
  "memory_scope",
  "current_binding_id",
  "updated_at",
]);

const AGENT_BINDING_COLUMNS = [
  "id",
  "agent_id",
  "mission_id",
  "harness_id",
  "model",
  "effort",
  "permission_mode",
  "harness_slot",
  "harness_profile",
  "session_id",
  "status",
  "created_at",
  "retired_at",
] as const;
const AGENT_BINDING_PATCH_COLUMNS = new Set([
  "model",
  "effort",
  "permission_mode",
  "harness_slot",
  "harness_profile",
  "session_id",
  "status",
  "retired_at",
]);

const MISSION_CYCLE_COLUMNS = [
  "id",
  "mission_id",
  "cycle_no",
  "trigger_kind",
  "trigger_event_id",
  "status",
  "summary",
  "checkpoint_json",
  "lease_owner",
  "lease_expires_at",
  "started_at",
  "ended_at",
  "created_at",
] as const;
const MISSION_CYCLE_PATCH_COLUMNS = new Set([
  "status",
  "summary",
  "checkpoint_json",
  "lease_owner",
  "lease_expires_at",
  "started_at",
  "ended_at",
]);

const SCHEDULE_COLUMNS = [
  "id",
  "mission_id",
  "kind",
  "status",
  "next_wake_at",
  "timezone",
  "interval_seconds",
  "reason",
  "created_by_agent_id",
  "dedupe_key",
  "created_at",
  "updated_at",
] as const;
const SCHEDULE_PATCH_COLUMNS = new Set([
  "status",
  "next_wake_at",
  "timezone",
  "interval_seconds",
  "reason",
  "dedupe_key",
  "updated_at",
]);

const TRIGGER_EVENT_COLUMNS = [
  "id",
  "mission_id",
  "kind",
  "source",
  "dedupe_key",
  "payload_json",
  "status",
  "cycle_id",
  "received_at",
  "processed_at",
] as const;
const TRIGGER_EVENT_PATCH_COLUMNS = new Set(["status", "cycle_id", "processed_at"]);

const POLICY_REVISION_COLUMNS = [
  "id",
  "mission_id",
  "version",
  "config_json",
  "created_by",
  "effective_at",
  "created_at",
] as const;

const DECISION_COLUMNS = [
  "id",
  "mission_id",
  "cycle_id",
  "kind",
  "version",
  "title",
  "status",
  "background",
  "why_now",
  "options_json",
  "recommended_option_id",
  "risks_json",
  "reversibility",
  "cost_impact_tokens",
  "requested_by_agent_id",
  "expires_at",
  "created_at",
  "updated_at",
  "resolved_at",
] as const;
const DECISION_PATCH_COLUMNS = new Set([
  "cycle_id",
  "kind",
  "version",
  "title",
  "status",
  "background",
  "why_now",
  "options_json",
  "recommended_option_id",
  "risks_json",
  "reversibility",
  "cost_impact_tokens",
  "requested_by_agent_id",
  "expires_at",
  "updated_at",
  "resolved_at",
]);

const DECISION_RESPONSE_COLUMNS = [
  "id",
  "decision_id",
  "response",
  "option_id",
  "conditions",
  "responded_by",
  "created_at",
] as const;

// ── CT0（迁移 5）其余表的列白名单 ──

const RESOURCE_POOL_COLUMNS = [
  "id",
  "scope",
  "mission_id",
  "name",
  "metric",
  "hard_limit",
  "period",
  "reset_at",
  "created_at",
  "updated_at",
] as const;
const RESOURCE_POOL_PATCH_COLUMNS = new Set([
  "name",
  "metric",
  "hard_limit",
  "period",
  "reset_at",
  "updated_at",
]);

const BUDGET_PERIOD_COLUMNS = [
  "id",
  "mission_id",
  "pool_id",
  "period_start",
  "period_end",
  "hard_limit_tokens",
  "soft_limit_tokens",
  "used_tokens",
  "reserved_tokens",
  "created_at",
  "updated_at",
] as const;
const BUDGET_PERIOD_PATCH_COLUMNS = new Set([
  "pool_id",
  "period_start",
  "period_end",
  "hard_limit_tokens",
  "soft_limit_tokens",
  "used_tokens",
  "reserved_tokens",
  "updated_at",
]);

const MISSION_USAGE_LEDGER_COLUMNS = [
  "id",
  "mission_id",
  "period_id",
  "agent_id",
  "cycle_id",
  "task_id",
  "metric",
  "kind",
  "reserved_amount",
  "settled_amount",
  "source",
  "status",
  "created_at",
  "updated_at",
] as const;
const MISSION_USAGE_LEDGER_PATCH_COLUMNS = new Set([
  "period_id",
  "settled_amount",
  "source",
  "status",
  "updated_at",
]);

const REVIEW_RUN_COLUMNS = [
  "id",
  "mission_id",
  "cycle_id",
  "reviewer_agent_id",
  "reviewer_session_id",
  "harness_id",
  "model",
  "status",
  "isolation_json",
  "report_artifact_id",
  "report_summary",
  "started_at",
  "ended_at",
  "created_at",
] as const;
const REVIEW_RUN_PATCH_COLUMNS = new Set([
  "status",
  "isolation_json",
  "report_artifact_id",
  "report_summary",
  "started_at",
  "ended_at",
]);

const REVIEW_FINDING_COLUMNS = [
  "id",
  "review_run_id",
  "mission_id",
  "finding_no",
  "title",
  "category",
  "severity",
  "observation",
  "evidence",
  "impact",
  "suggestion",
  "estimated_cost",
  "confidence",
  "disposition",
  "disposition_reason",
  "created_at",
  "updated_at",
] as const;
const REVIEW_FINDING_PATCH_COLUMNS = new Set([
  "title",
  "category",
  "severity",
  "observation",
  "evidence",
  "impact",
  "suggestion",
  "estimated_cost",
  "confidence",
  "disposition",
  "disposition_reason",
  "updated_at",
]);

const MISSION_EVENT_COLUMNS = [
  "id",
  "mission_id",
  "seq",
  "cycle_id",
  "task_id",
  "agent_id",
  "type",
  "data_json",
  "dedupe_key",
  "schema_version",
  "visibility",
  "created_at",
] as const;

const MISSION_CHECKPOINT_COLUMNS = [
  "id",
  "mission_id",
  "cycle_id",
  "state_json",
  "created_at",
] as const;

const NOTIFICATION_OUTBOX_COLUMNS = [
  "id",
  "mission_id",
  "kind",
  "target",
  "payload_json",
  "idempotency_key",
  "status",
  "attempts",
  "next_attempt_at",
  "created_at",
  "updated_at",
  "sent_at",
] as const;
const NOTIFICATION_OUTBOX_PATCH_COLUMNS = new Set([
  "status",
  "attempts",
  "next_attempt_at",
  "payload_json",
  "target",
  "updated_at",
  "sent_at",
]);

const ARTIFACT_COLUMNS = [
  "id",
  "mission_id",
  "cycle_id",
  "task_id",
  "kind",
  "title",
  "ref",
  "sha256",
  "size_bytes",
  "created_at",
] as const;

const FEEDBACK_ITEM_COLUMNS = [
  "id",
  "mission_id",
  "source",
  "external_id",
  "dedupe_key",
  "content",
  "severity",
  "status",
  "received_at",
  "created_at",
  "updated_at",
  "consumed_cycle_id",
  "consumed_at",
] as const;
const FEEDBACK_ITEM_PATCH_COLUMNS = new Set(["content", "severity", "status", "updated_at", "consumed_cycle_id", "consumed_at"]);

// ── CT6（迁移 6）列白名单 ──

const AGENT_INHERITANCE_COLUMNS = [
  "id",
  "source_agent_id",
  "target_agent_id",
  "mission_id",
  "inherited_entry_ids_json",
  "note",
  "created_at",
  "binding_json",
] as const;

const IMPROVEMENT_PROPOSAL_COLUMNS = [
  "id",
  "mission_id",
  "agent_id",
  "layer",
  "title",
  "rationale",
  "proposal_json",
  "status",
  "reviewed_by",
  "reviewed_at",
  "review_note",
  "created_at",
  "updated_at",
] as const;
const IMPROVEMENT_PROPOSAL_PATCH_COLUMNS = new Set([
  "status",
  "reviewed_by",
  "reviewed_at",
  "review_note",
  "updated_at",
]);
