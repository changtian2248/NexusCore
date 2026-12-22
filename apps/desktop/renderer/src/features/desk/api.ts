/**
 * 工作台 REST 客户端：只读第六阶段已经落地的服务端面（调度 B8/B9/B10/B13/B15/B16、
 * C6 审计与紧急停止、断路器、画像）。这一线不开新路由——缺口记进
 * docs/STAGE7_UI.md，界面不自己编数据补齐。
 *
 * 类型照 apps/server/src/scheduling/* 和 security/* 的实际返回写，不猜。
 */
import type { ApprovalItem, CapabilityProfile } from "@nexuscore/contracts";
import { ApiError, parseErrorEnvelope } from "../../lib/api.js";
import { fetchWithLocale } from "../../i18n/locale.js";

export interface EmergencyStopState {
  engaged: boolean;
  engaged_at: string | null;
  engaged_by: string | null;
  reason: string | null;
  released_at: string | null;
  released_by: string | null;
}
export interface RunningItem {
  kind: "turn" | "team_task" | "mission_cycle" | "install_job";
  id: string; label: string; session_id: string | null;
  harness: string | null; instance_id: string | null;
  tokens_reserved: number | null; tokens_settled: number | null;
  started_at: string | null; elapsed_ms: number | null;
  team_id?: string; mission_id?: string; status: string;
}
export interface RunningList { items: RunningItem[]; emergency_stop: EmergencyStopState; generated_at: string }
export interface RuntimePresence {
  background_service: boolean; tray: boolean; autostart: boolean;
  active_missions: number; active_wakes: number; next_wake_at: string | null; warning: string;
}
export interface Digest {
  since: string; generated_at: string; quiet_hours_now: boolean;
  spend: { tokens: number; output_tokens: number; calls: number;
    by_entry: Array<{ entry: string; calls: number; tokens: number }> };
  pending_approvals: Array<{ id: string; kind: string; summary: string; risk: string; mission_id: string | null; expires_at: string }>;
  pending_count: number;
  cycles: Array<{ status: string; n: number }>; empty_cycles: number;
  tasks: Array<{ status: string; n: number }>;
  stuck_tasks: Array<{ id: string; title: string; status: string; status_reason: string | null }>;
  missions: Array<{ id: string; title: string; status: string; next_wake_at: string | null }>;
  wakes: { active: number; missed_total: number };
  running_now: number; emergency_stop: boolean;
}
export interface WakeRow {
  id: string; owner_kind: string; owner_id: string; kind: string; status: string;
  timezone: string; next_wake_at: string | null; interval_seconds: number | null;
  time_of_day: string | null; weekday: number | null; monitor_json: string | null;
  prompt: string | null; reason: string | null; user_request_id: string | null;
  catchup: string; missed_count: number; last_fired_at: string | null;
  last_result: string | null; created_at: string; updated_at: string;
}
export interface NotifyPrefs {
  default_level: "immediate" | "batched" | "digest_only";
  levels: Record<string, string>;
  quiet_hours: { start: string; end: string; timezone: string } | null;
  system_notifications: boolean;
}
export interface ExtensionView {
  id: string; kind: string; name: string; harness: string | null;
  workspace_path: string | null; enabled: boolean; config: Record<string, unknown>;
  tools: string[] | null;
  last_diagnostic: { ok: boolean; tools?: string[]; error?: string; tools_changed?: boolean; at?: string; warning?: string } | null;
  runtime_injection: string; injection_note: string | null;
  created_at: string; updated_at: string;
}
export interface ExtensionList {
  items: ExtensionView[];
  builtin: Array<{ id: string; kind: string; name: string; enabled: boolean; builtin: boolean; note: string }>;
  wired_harnesses: string[];
}
export interface LedgerAgg {
  key: string; calls: number; tokens: number; output_tokens: number;
  input_tokens: number; cache_read_tokens: number; cache_hit_rate: number | null;
}
export interface BudgetDashboard {
  since: string; days: number;
  total: { calls: number; tokens: number; output_tokens: number };
  burn_rate_tokens_per_hour: number;
  by_day: Array<{ day: string; calls: number; tokens: number }>;
  by_harness: LedgerAgg[]; by_provider: LedgerAgg[]; by_model: LedgerAgg[];
  by_entry: LedgerAgg[]; by_mission: LedgerAgg[]; by_team: LedgerAgg[];
  comparability_note: string;
}
export interface WasteReview {
  since: string; days: number;
  top_findings: Array<{ kind: string; items: Array<Record<string, unknown>> }>;
  biggest_calls: Array<Record<string, unknown>>;
  failed_spend: { calls: number; tokens: number };
  note: string;
}
export interface Preflight {
  estimate_id: string; is_estimate: true; note: string;
  components: Record<string, number>; estimated_input_tokens: number;
  last_actual: { input_tokens: number | null; cache_read_tokens: number | null; cache_hit_rate: number | null; at: string } | null;
  pools: Array<{ id: string; scope: string; name: string; hard_limit: number | null; used: number;
    reserved: number; remaining: number | null; period: string; reset_at: string | null }>;
  over_threshold: boolean; threshold_tokens: number;
  options: Array<{ id: string; label: string }>;
  attachments?: Array<{ id: string; name: string; kind: string; estimated_tokens: number; basis: string }>;
  attachment_note?: string;
}
export interface AuditEntry {
  id: string; at: string; actor: string; action: string;
  object_kind: string | null; object_id: string | null; result: string;
  authorization: string | null; detail: Record<string, unknown>; source: string;
}
export interface BreakerState {
  key: string; harness: string; instance_id: string | null; provider_id: string | null;
  state: "closed" | "open" | "half_open"; consecutive_failures: number;
  last_class: string | null; reason: string | null; opened_at: string | null;
  recover_at: string | null; updated_at: string;
}
export interface DiagnosticsSnapshot {
  at: string;
  database: {
    file: string;
    schema_version: number | null;
    integrity: { ok: boolean; full: boolean; problems: string[]; foreign_key_problems: string[] };
    migrated_this_start: number[];
    pre_migration_snapshot: { name: string; schema_version: number | null } | null;
    snapshots: Array<{ name: string; schema_version: number | null; taken_at: string | null; bytes: number }>;
  };
  memory_database: {
    exists: boolean;
    ok?: boolean;
    schema_version?: number | null;
    integrity_problems?: string[];
    foreign_key_problems?: string[];
  };
  unknown: {
    turns: Array<{ id: string; session_id: string; started_at: string; ended_at: string | null }>;
    tool_calls: Array<{ session_id: string; tool: string; call_id: string; created_at: string; finished_at: string | null }>;
    wakes: Array<{ id: string; owner_kind: string; owner_id: string; kind: string; status: string; last_result: string | null; next_wake_at: string | null }>;
    tasks_in_review: Array<{ id: string; team_id: string; title: string; status_reason: string | null; updated_at: string }>;
  };
  session_queue: Array<{ id: string; session_id: string; position: number; status: string; last_error: string | null; created_at: string }>;
  worker_errors: Array<{ at: string; worker: string; phase: string | null; message: string }>;
  temp_cleanup_queue: Array<{ path?: string; code?: string; message?: string; [k: string]: unknown }>;
  emergency_stop: { engaged?: boolean; reason?: string | null };
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** 统一请求：非 2xx 解析错误信封抛 ApiError，网络错误也归一（空数据和断线长得不一样）。 */
export async function deskRequest<T>(
  path: string,
  init: { method?: string; body?: unknown; timeoutMs?: number } = {},
  fetchImpl: FetchLike = (i, o) => fetchWithLocale(i, o),
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), init.timeoutMs ?? 15_000);
  let response: Response;
  let text: string;
  try {
    response = await fetchImpl(path, {
      method: init.method ?? "GET",
      signal: controller.signal,
      ...(init.body !== undefined
        ? { headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(init.body) }
        : { headers: { accept: "application/json" } }),
    });
    text = await response.text();
  } catch {
    throw new ApiError(parseErrorEnvelope(undefined, 0));
  } finally {
    clearTimeout(timer);
  }
  let parsed: unknown;
  try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = undefined; }
  if (!response.ok) throw new ApiError(parseErrorEnvelope(parsed, response.status));
  if (response.status === 204 || text.trim() === "") return undefined as T;
  if (parsed === undefined) {
    throw new ApiError({
      code: "NXC-CLIENT-BAD_RESPONSE",
      message: `Invalid JSON response (HTTP ${response.status})`,
      hint: null,
      status: response.status,
    });
  }
  return parsed as T;
}

const q = (params: Record<string, string | number | undefined>): string => {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") u.set(k, String(v));
  const s = u.toString();
  return s ? `?${s}` : "";
};
const seg = encodeURIComponent;

export const deskApi = {
  running: () => deskRequest<RunningList>("/api/v1/ops/running"),
  stopOne: (kind: string, id: string) =>
    deskRequest<{ stopped: boolean; detail: string }>(`/api/v1/ops/stop/${seg(kind)}/${seg(id)}`, { method: "POST", body: {} }),
  digest: (hours = 24) => deskRequest<Digest>(`/api/v1/ops/digest${q({ hours })}`),
  presence: () => deskRequest<RuntimePresence>("/api/v1/runtime/presence"),
  notifyPrefs: () => deskRequest<{ prefs: NotifyPrefs; quiet_now: boolean }>("/api/v1/ops/notification-prefs"),
  saveNotifyPrefs: (prefs: Partial<NotifyPrefs>) =>
    deskRequest<{ prefs: NotifyPrefs }>("/api/v1/ops/notification-prefs", { method: "PUT", body: prefs }),

  /* 紧急停止：全界面只准 EmergencyStopControl 调这三个（见那个文件头）。 */
  emergencyStopState: () => deskRequest<{ state: EmergencyStopState; running: unknown }>("/api/v1/security/emergency-stop"),
  engageEmergencyStop: (reason: string) =>
    deskRequest<{ state: EmergencyStopState; cancelled: unknown[]; failed: unknown[] }>(
      "/api/v1/security/emergency-stop/engage", { method: "POST", body: reason ? { reason } : {} }),
  releaseEmergencyStop: () =>
    deskRequest<{ state: EmergencyStopState }>("/api/v1/security/emergency-stop/release", { method: "POST", body: {} }),

  approvals: (status?: string, limit = 200) =>
    deskRequest<{ items: ApprovalItem[] }>(`/api/v1/approvals${q({ status, limit })}`).then((r) => r.items),
  decide: (id: string, body: Record<string, unknown>) =>
    deskRequest<Record<string, unknown>>(`/api/v1/approvals/${seg(id)}/decide`, { method: "POST", body }),
  batchDecide: (items: Array<Record<string, unknown>>) =>
    deskRequest<{ results: Array<{ id: string; ok: boolean; error?: string }> }>(
      "/api/v1/approvals/batch-decide", { method: "POST", body: { items } }),

  wakes: () => deskRequest<{ wakes: WakeRow[]; presence: RuntimePresence }>("/api/v1/wakes"),
  createWake: (body: Record<string, unknown>) =>
    deskRequest<{ wake: WakeRow }>("/api/v1/wakes", { method: "POST", body }),
  patchWake: (id: string, body: Record<string, unknown>) =>
    deskRequest<{ wake: WakeRow }>(`/api/v1/wakes/${seg(id)}`, { method: "PATCH", body }),
  tickWakes: () => deskRequest<{ fired: number; checked: number; emergency_stop?: boolean }>(
    "/api/v1/wakes/tick", { method: "POST", body: {} }),

  extensions: () => deskRequest<ExtensionList>("/api/v1/extensions"),
  createExtension: (body: Record<string, unknown>) =>
    deskRequest<{ extension: ExtensionView }>("/api/v1/extensions", { method: "POST", body }),
  patchExtension: (id: string, body: Record<string, unknown>) =>
    deskRequest<{ extension: ExtensionView }>(`/api/v1/extensions/${seg(id)}`, { method: "PATCH", body }),
  deleteExtension: (id: string) => deskRequest<{ removed: boolean }>(`/api/v1/extensions/${seg(id)}`, { method: "DELETE" }),
  enableExtension: (id: string) =>
    deskRequest<{ extension: ExtensionView; approval: { id: string } | null; note?: string }>(
      `/api/v1/extensions/${seg(id)}/enable`, { method: "POST", body: {} }),
  disableExtension: (id: string) =>
    deskRequest<{ extension: ExtensionView }>(`/api/v1/extensions/${seg(id)}/disable`, { method: "POST", body: {} }),
  diagnoseExtension: (id: string) =>
    deskRequest<{ diagnostic: NonNullable<ExtensionView["last_diagnostic"]> }>(
      `/api/v1/extensions/${seg(id)}/diagnose`, { method: "POST", body: {}, timeoutMs: 20_000 }),

  dashboard: (days = 30) => deskRequest<BudgetDashboard>(`/api/v1/budget/dashboard${q({ days })}`),
  waste: (days = 7) => deskRequest<WasteReview>(`/api/v1/budget/waste-review${q({ days })}`),
  preflight: (sessionId: string, draft: string, reduceMemory = false, attachmentIds: readonly string[] = []) =>
    deskRequest<Preflight>(`/api/v1/sessions/${seg(sessionId)}/preflight`,
      { method: "POST", body: { draft, ...(reduceMemory ? { reduce_memory: true } : {}), ...(attachmentIds.length ? { attachment_ids: [...attachmentIds] } : {}) } }),
  preflightAccuracy: (sessionId: string) =>
    deskRequest<{ items: Array<{ estimate_id: string; estimated: number; at: string; actual_input: number | null; error_ratio: number | null }> }>(
      `/api/v1/sessions/${seg(sessionId)}/preflight-accuracy`),

  concurrency: () => deskRequest<{ global: number; per_harness: number }>("/api/v1/dispatch/concurrency"),
  saveConcurrency: (body: { global: number; per_harness: number }) =>
    deskRequest<{ global: number; per_harness: number }>("/api/v1/dispatch/concurrency", { method: "PUT", body }),
  breakers: () => deskRequest<{ breakers: BreakerState[]; failover_chains: Record<string, string[]> }>("/api/v1/breakers"),
  resetBreaker: (key: string) => deskRequest<{ reset: boolean }>(`/api/v1/breakers/${seg(key)}/reset`, { method: "POST", body: {} }),
  profiles: () => deskRequest<{ profiles: CapabilityProfile[] }>("/api/v1/profiles?include_observed=1").then((r) => r.profiles),
  audit: (params: { limit?: number; actor?: string; result?: string } = {}) =>
    deskRequest<{ entries: AuditEntry[]; not_included: string }>(`/api/v1/security/audit${q(params)}`),
  missions: () => deskRequest<{ missions: Array<{ id: string; title: string; status: string }> }>("/api/v1/missions")
    .then((r) => r.missions ?? []),
  diagnostics: (full = false) => deskRequest<DiagnosticsSnapshot>(`/api/v1/diagnostics${q({ full: full ? "1" : undefined })}`),
  exportDiagnostics: () => deskRequest<{ path: string; contains: string }>("/api/v1/diagnostics/export", { method: "POST", body: {} }),
};

/** 账本导出：走 fetch 拿 blob 再触发下载（同源代理带凭据，直链也行，但错误要能显示）。 */
export async function downloadLedger(format: "csv" | "json", days: number): Promise<void> {
  const response = await fetchWithLocale(`/api/v1/budget/export${q({ format, days })}`);
  if (!response.ok) {
    const body = await response.json().catch(() => undefined);
    throw new ApiError(parseErrorEnvelope(body, response.status));
  }
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `nexuscore-ledger.${format}`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
