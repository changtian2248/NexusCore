/**
 * 阶段 4：手机操控授权骨架服务端控制面。
 *
 * 核心安全不变量：
 * 1. 设备配对信任 ≠ 任务级操控授权。每个会话必须绑定已配对设备 peer_id、target_node_id 和 task_id。
 * 2. Harness 预设（即便为 full_access / bypassPermissions）和 Shizuku/ADB 桥权限都绝不能跳过 App 内授权。
 * 3. 未获悬浮窗权限或悬浮窗不可见（overlay_permission !== "granted" || !overlay_visible），
 *    不得进入 authorized 状态；运行中悬浮窗权限被撤销或不可见立即中断会话并取消未执行队列。
 * 4. 悬浮窗“×”停止按钮具有最高优先级：原子置为 stopped/interrupted，取消全部未执行动作，
 *    拒绝任何后续动作，并忽略迟到的结果（绝不复活终止态）。
 * 5. 金融/支付类 App 硬禁在服务端预检 + 手机执行桥终审双重强制执行，不可被用户禁用名单覆盖或放行。
 * 6. 对外产生内容的动作（send_message / post_content）即便在已授权会话内也必须逐条二次确认。
 */
import { createHash, randomUUID } from "node:crypto";
import {
  AUTHORIZATION_LAYERS,
  ERROR_CODES,
  EXTERNAL_CONTENT_ACTION_KINDS,
  FINANCIAL_PAYMENT_HARD_BAN_PACKAGES,
  PHONE_CONTROL_PROTOCOL_VERSION,
  SYSTEM_BRIDGE_REQUIRED_CAPABILITY_BY_ACTION,
  addBlocklistRuleBodySchema,
  completePhoneControlSessionBodySchema,
  confirmExternalActionBodySchema,
  createPhoneControlSessionBodySchema,
  decidePhoneControlAuthBodySchema,
  evaluatePhoneAppAccess,
  isHardBannedFinancialApp,
  isPhoneControlTerminalStatus,
  isValidPhoneControlTransition,
  loc,
  overlayStateSchema,
  reportBridgeStateBodySchema,
  reportOverlayStateBodySchema,
  reportPhoneControlActionResultBodySchema,
  requiresExternalContentConfirm,
  shouldOverridePhoneControlStopSource,
  stopPhoneControlSessionBodySchema,
  submitPhoneControlActionBodySchema,
  systemBridgeStatusSchema,
  type AddBlocklistRuleBody,
  type ConfirmExternalActionBody,
  type CreatePhoneControlSessionBody,
  type DecidePhoneControlAuthBody,
  type NodePeer,
  type NodeRpcMethod,
  type OverlayState,
  type PhoneAppTarget,
  type PhoneBlocklistRule,
  type PhoneControlAction,
  type PhoneControlAuditEntry,
  type PhoneControlPolicySnapshot,
  type PhoneControlRejectReason,
  type PhoneControlSession,
  type PhoneControlSessionStatus,
  type PhoneControlStopSource,
  type ReportBridgeStateBody,
  type ReportOverlayStateBody,
  type ReportPhoneControlActionResultBody,
  type SubmitPhoneControlActionBody,
  type SystemBridgeStatus,
} from "@nexuscore/contracts";
import type { Store } from "../db.js";
import { HttpError } from "../errors.js";
import { actorLabel, type Actor } from "../identity.js";
import type { NodeService } from "../nodes/service.js";
import type { NodeWsHub } from "../nodes/ws-hub.js";
import type { SecurityAudit } from "../security/audit.js";
import type { EmergencyStop } from "../security/emergency-stop.js";

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string" || raw === "") return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function toSessionView(row: Record<string, unknown>): PhoneControlSession {
  return {
    id: String(row["id"]),
    task_id: String(row["task_id"]),
    initiating_node_id: String(row["initiating_node_id"]),
    peer_id: String(row["peer_id"]),
    target_node_id: String(row["target_node_id"]),
    purpose: String(row["purpose"]),
    status: String(row["status"]) as PhoneControlSessionStatus,
    version: Number(row["version"]),
    auth_request_hash: String(row["auth_request_hash"]),
    overlay_required: true,
    overlay_permission: String(row["overlay_permission"]) as PhoneControlSession["overlay_permission"],
    overlay_visible: Number(row["overlay_visible"] ?? 0) === 1,
    harness_permission_preset: (row["harness_permission_preset"] as string | null) ?? null,
    stop_source: (row["stop_source"] as PhoneControlStopSource | null) ?? null,
    stop_reason: (row["stop_reason"] as string | null) ?? null,
    failure_reason: (row["failure_reason"] as string | null) ?? null,
    cancelled_action_count: Number(row["cancelled_action_count"] ?? 0),
    requested_at: String(row["requested_at"]),
    authorized_at: (row["authorized_at"] as string | null) ?? null,
    started_at: (row["started_at"] as string | null) ?? null,
    ended_at: (row["ended_at"] as string | null) ?? null,
    expires_at: String(row["expires_at"]),
    created_at: String(row["created_at"]),
    updated_at: String(row["updated_at"]),
  };
}

function toActionView(row: Record<string, unknown>): PhoneControlAction {
  return {
    id: String(row["id"]),
    session_id: String(row["session_id"]),
    seq: Number(row["seq"]),
    kind: String(row["kind"]) as PhoneControlAction["kind"],
    target_package: (row["target_package"] as string | null) ?? null,
    target_app_label: (row["target_app_label"] as string | null) ?? null,
    target_component: (row["target_component"] as string | null) ?? null,
    target_category: (row["target_category"] as string | null) ?? null,
    params: parseJsonObject(row["params_json"]),
    requires_external_confirm: Number(row["requires_external_confirm"] ?? 0) === 1,
    external_confirm_status: String(row["external_confirm_status"]) as PhoneControlAction["external_confirm_status"],
    external_confirm_decided_by: (row["external_confirm_decided_by"] as string | null) ?? null,
    external_confirm_decided_at: (row["external_confirm_decided_at"] as string | null) ?? null,
    status: String(row["status"]) as PhoneControlAction["status"],
    reject_reason: (row["reject_reason"] as PhoneControlRejectReason | null) ?? null,
    error_message: (row["error_message"] as string | null) ?? null,
    result: row["result_json"] === null || row["result_json"] === undefined ? null : parseJsonObject(row["result_json"]),
    idempotency_key: (row["idempotency_key"] as string | null) ?? null,
    created_at: String(row["created_at"]),
    dispatched_at: (row["dispatched_at"] as string | null) ?? null,
    ended_at: (row["ended_at"] as string | null) ?? null,
  };
}

function toBlocklistRule(row: Record<string, unknown>): PhoneBlocklistRule {
  return {
    package_pattern: String(row["package_pattern"]),
    app_label: (row["app_label"] as string | null) ?? null,
    reason: (row["reason"] as string | null) ?? null,
    added_by: String(row["added_by"]),
    created_at: String(row["created_at"]),
  };
}

function interruptStatusFor(source: PhoneControlStopSource): PhoneControlSessionStatus {
  if (
    source === "overlay_permission_revoked" ||
    source === "bridge_disconnected" ||
    source === "peer_disconnected" ||
    source === "system_error"
  ) {
    return "interrupted";
  }
  if (source === "auth_timeout") return "timed_out";
  if (source === "agent_completed") return "completed";
  return "stopped";
}

export interface PhoneControlServiceDeps {
  store: Store;
  nodes: NodeService;
  audit?: SecurityAudit;
  emergencyStop?: EmergencyStop;
  wsHub?: NodeWsHub;
  now?: () => string;
}

export class PhoneControlService {
  private readonly store: Store;
  private readonly nodes: NodeService;
  private readonly audit: SecurityAudit | undefined;
  private readonly emergencyStop: EmergencyStop | undefined;
  private wsHub: NodeWsHub | undefined;
  private readonly now: () => string;

  constructor(deps: PhoneControlServiceDeps) {
    this.store = deps.store;
    this.nodes = deps.nodes;
    this.audit = deps.audit;
    this.emergencyStop = deps.emergencyStop;
    this.wsHub = deps.wsHub;
    this.now = deps.now ?? (() => new Date().toISOString());

    this.nodes.onPeerRevoked((peer, reason) => {
      this.handlePeerRevoked(peer.id, reason);
    });
    this.nodes.attachPhoneControlRpc((actor, method, params) =>
      this.handleNodeRpc(actor, method, params),
    );
    this.emergencyStop?.onEngage((state) => {
      this.stopAllActive("emergency_stop", state.reason ?? "全局紧急停止已触发", { kind: "owner", id: "owner" });
    });
  }

  attachWsHub(wsHub: NodeWsHub): void {
    this.wsHub = wsHub;
  }

  private nowMs(): number {
    const parsed = Date.parse(this.now());
    return Number.isFinite(parsed) ? parsed : Date.now();
  }

  private assertNotEmergencyStopped(): void {
    this.emergencyStop?.assertClear("手机操控请求");
  }

  /* --------------------------------------------------- 禁用名单与策略快照 */

  listBlocklist(): PhoneBlocklistRule[] {
    const rows = this.store.db
      .prepare("SELECT * FROM phone_control_blocklist ORDER BY created_at DESC, package_pattern ASC")
      .all() as unknown as Record<string, unknown>[];
    return rows.map(toBlocklistRule);
  }

  addBlocklistRule(raw: AddBlocklistRuleBody, actor: Actor = { kind: "owner", id: "owner" }): PhoneBlocklistRule {
    const body = addBlocklistRuleBodySchema.parse(raw);
    const pattern = body.package_pattern.trim().toLowerCase();
    const ts = this.now();
    this.store.db
      .prepare(
        `INSERT INTO phone_control_blocklist (package_pattern, app_label, reason, added_by, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(package_pattern) DO UPDATE SET
           app_label = COALESCE(excluded.app_label, app_label),
           reason = COALESCE(excluded.reason, reason)`,
      )
      .run(pattern, body.app_label ?? null, body.reason ?? null, actorLabel(actor), ts);
    const row = this.store.db
      .prepare("SELECT * FROM phone_control_blocklist WHERE package_pattern = ?")
      .get(pattern) as unknown as Record<string, unknown>;
    const rule = toBlocklistRule(row);
    this.audit?.record({
      actor: actorLabel(actor),
      action: "phone_control.blocklist.added",
      objectKind: "phone_blocklist",
      objectId: pattern,
      result: "executed",
      authorization: actorLabel(actor),
      detail: { app_label: rule.app_label, reason: rule.reason },
    });
    return rule;
  }

  removeBlocklistRule(packagePattern: string, actor: Actor = { kind: "owner", id: "owner" }): {
    removed: boolean;
    still_hard_banned: boolean;
    hard_ban_reason: string | null;
  } {
    const pattern = packagePattern.trim().toLowerCase();
    const result = this.store.db
      .prepare("DELETE FROM phone_control_blocklist WHERE package_pattern = ?")
      .run(pattern);
    const hard = isHardBannedFinancialApp({ package_name: pattern.replace(/\.\*$/, "") });
    this.audit?.record({
      actor: actorLabel(actor),
      action: "phone_control.blocklist.removed",
      objectKind: "phone_blocklist",
      objectId: pattern,
      result: "executed",
      authorization: actorLabel(actor),
      detail: { removed: Number(result.changes) > 0, still_hard_banned: hard.banned },
    });
    return {
      removed: Number(result.changes) > 0,
      still_hard_banned: hard.banned,
      hard_ban_reason: hard.reason,
    };
  }

  checkAppAccess(target: PhoneAppTarget) {
    const userPatterns = this.listBlocklist().map((r) => r.package_pattern);
    return evaluatePhoneAppAccess(target, userPatterns);
  }

  policySnapshot(): PhoneControlPolicySnapshot {
    return {
      protocol_version: PHONE_CONTROL_PROTOCOL_VERSION,
      authorization_layers: [...AUTHORIZATION_LAYERS],
      overlay_required: true,
      external_content_action_kinds: [...EXTERNAL_CONTENT_ACTION_KINDS],
      financial_hard_ban_packages: [...FINANCIAL_PAYMENT_HARD_BAN_PACKAGES],
      financial_hard_ban_note:
        "金融与支付类应用属于硬性禁止范围，即使用户表示允许、启用高权限预设或接入 Shizuku/ADB 也不得操作",
      user_blocklist: this.listBlocklist(),
      harness_can_override_phone_auth: false,
      bridge_can_override_phone_auth: false,
      pairing_implies_phone_control: false,
    };
  }

  /* --------------------------------------------------- 设备悬浮窗与系统桥状态 */

  private getDeviceStateRow(peerId: string): { overlay: OverlayState | null; bridge: SystemBridgeStatus | null } {
    const row = this.store.db
      .prepare("SELECT overlay_json, bridge_json FROM phone_control_device_states WHERE peer_id = ?")
      .get(peerId) as { overlay_json: string | null; bridge_json: string | null } | undefined;
    if (!row) return { overlay: null, bridge: null };
    let overlay: OverlayState | null = null;
    let bridge: SystemBridgeStatus | null = null;
    if (row.overlay_json) {
      const parsed = overlayStateSchema.safeParse(parseJsonObject(row.overlay_json));
      if (parsed.success) overlay = parsed.data;
    }
    if (row.bridge_json) {
      const parsed = systemBridgeStatusSchema.safeParse(parseJsonObject(row.bridge_json));
      if (parsed.success) bridge = parsed.data;
    }
    return { overlay, bridge };
  }

  reportOverlayState(peerId: string, raw: ReportOverlayStateBody, actor: Actor): OverlayState {
    const body = reportOverlayStateBodySchema.parse(raw);
    const peer = this.nodes.getPeer(peerId);
    const ts = this.now();
    const state: OverlayState = {
      permission: body.permission,
      visible: body.permission === "granted" && body.visible,
      draggable: body.draggable,
      showing_stop_button: body.permission === "granted" && body.visible && body.showing_stop_button,
      active_session_id: body.active_session_id ?? null,
      x: body.x ?? null,
      y: body.y ?? null,
      reason: body.reason ?? null,
      updated_at: ts,
    };
    this.store.db
      .prepare(
        `INSERT INTO phone_control_device_states (peer_id, overlay_json, bridge_json, updated_at)
         VALUES (?, ?, NULL, ?)
         ON CONFLICT(peer_id) DO UPDATE SET overlay_json = excluded.overlay_json, updated_at = excluded.updated_at`,
      )
      .run(peerId, JSON.stringify(state), ts);
    this.store.db
      .prepare("UPDATE phone_control_sessions SET overlay_permission = ?, overlay_visible = ?, updated_at = ? WHERE peer_id = ? AND status IN ('requested','awaiting_auth','authorized','executing','awaiting_external_confirm')")
      .run(state.permission, state.visible ? 1 : 0, ts, peerId);

    this.nodes.appendEvent("phone_control.overlay.state_changed", { peer_id: peerId, overlay: state }, peer.node_id);
    if (state.permission !== "granted" || !state.visible) {
      this.audit?.record({
        actor: actorLabel(actor),
        action: "phone_control.overlay.state_changed",
        objectKind: "node_peer",
        objectId: peerId,
        result: "info",
        authorization: state.permission,
        detail: {
          permission: state.permission,
          visible: state.visible,
          showing_stop_button: state.showing_stop_button,
          reason: state.reason,
        },
      });
    }

    // 关键约束：运行中悬浮窗权限被撤销或不可见 → 立即中断操控会话并取消未执行动作。
    if (state.permission !== "granted" || !state.visible) {
      const activeRows = this.store.db
        .prepare(
          `SELECT id FROM phone_control_sessions
            WHERE peer_id = ? AND status IN ('authorized', 'executing', 'awaiting_external_confirm')`,
        )
        .all(peerId) as { id: string }[];
      const stopSource: PhoneControlStopSource =
        state.permission !== "granted" ? "overlay_permission_revoked" : "system_error";
      const reason =
        state.permission !== "granted"
          ? "悬浮窗权限被撤销，已强制中断手机操控并取消队列"
          : state.reason ?? "悬浮窗不可见或异常关闭，已强制中断手机操控并取消队列";
      for (const row of activeRows) {
        this.stopSession(row.id, { stop_source: stopSource, reason }, actor);
      }
    }
    return state;
  }

  reportBridgeState(
    peerId: string,
    raw: ReportBridgeStateBody,
    actor: Actor = { kind: "owner", id: "owner" },
  ): SystemBridgeStatus {
    const body = reportBridgeStateBodySchema.parse(raw);
    const peer = this.nodes.getPeer(peerId);
    const ts = this.now();
    const state: SystemBridgeStatus = {
      mode: body.mode,
      state: body.state,
      capabilities: body.capabilities,
      unsupported_capabilities: body.unsupported_capabilities,
      auto_recover_attempt: body.auto_recover_attempt,
      error_reason: body.error_reason ?? null,
      updated_at: ts,
    };
    this.store.db
      .prepare(
        `INSERT INTO phone_control_device_states (peer_id, overlay_json, bridge_json, updated_at)
         VALUES (?, NULL, ?, ?)
         ON CONFLICT(peer_id) DO UPDATE SET bridge_json = excluded.bridge_json, updated_at = excluded.updated_at`,
      )
      .run(peerId, JSON.stringify(state), ts);
    this.audit?.record({
      actor: actorLabel(actor),
      action: "phone_control.bridge.state_changed",
      objectKind: "node_peer",
      objectId: peerId,
      result: state.state === "connected" ? "allowed" : "info",
      authorization: state.mode,
      detail: {
        peer_id: peerId,
        mode: state.mode,
        state: state.state,
        capabilities: state.capabilities,
        unsupported_capabilities: state.unsupported_capabilities,
        auto_recover_attempt: state.auto_recover_attempt,
        error_reason: state.error_reason,
      },
    });
    this.nodes.appendEvent("phone_control.bridge.state_changed", { peer_id: peerId, bridge: state }, peer.node_id);
    return state;
  }

  listDevices(): Array<{
    peer: NodePeer;
    online: boolean;
    overlay: OverlayState | null;
    bridge: SystemBridgeStatus | null;
  }> {
    return this.nodes.listPeers().map((peer) => {
      const state = this.getDeviceStateRow(peer.id);
      return {
        peer,
        online: this.wsHub?.isPeerOnline(peer.id) ?? peer.connection_state === "connected",
        overlay: state.overlay,
        bridge: state.bridge,
      };
    });
  }

  /* --------------------------------------------------- 操控会话生命周期 */

  expirePendingSessions(): number {
    const nowIso = this.now();
    const rows = this.store.db
      .prepare(
        `SELECT id, peer_id, target_node_id FROM phone_control_sessions
          WHERE status IN ('requested', 'awaiting_auth') AND expires_at <= ?`,
      )
      .all(nowIso) as { id: string; peer_id: string; target_node_id: string }[];
    for (const row of rows) {
      this.stopSession(
        row.id,
        { stop_source: "auth_timeout", reason: "手机端授权请求超时，未执行任何操作" },
        { kind: "owner", id: "owner" },
      );
    }
    return rows.length;
  }

  requestSession(raw: CreatePhoneControlSessionBody, actor: Actor = { kind: "owner", id: "owner" }): {
    session: PhoneControlSession;
    delivery_state: "sent" | "phone_offline";
    delivery_error: string | null;
  } {
    this.assertNotEmergencyStopped();
    this.expirePendingSessions();
    const body = createPhoneControlSessionBodySchema.parse(raw);
    const peer = this.nodes.getPeer(body.peer_id);
    if (peer.trust_status !== "approved") {
      throw new HttpError(
        peer.trust_status === "revoked" ? ERROR_CODES.NODE_REVOKED : ERROR_CODES.NODE_UNTRUSTED,
        loc("目标设备尚未配对批准或信任已撤销，不能申请手机操控", "Target device is not paired or trust was revoked"),
      );
    }
    const localNodeId = this.nodes.localNode().node_id;
    const sessionId = `pcs_${randomUUID()}`;
    const ts = this.now();
    const expiresAt = new Date(this.nowMs() + body.auth_ttl_seconds * 1000).toISOString();
    const deviceState = this.getDeviceStateRow(peer.id);
    const overlayPermission = deviceState.overlay?.permission ?? "unknown";
    const overlayVisible = deviceState.overlay?.visible === true;
    const authRequestHash = sha256Hex(
      canonicalJson({
        initiating_node_id: localNodeId,
        peer_id: peer.id,
        purpose: body.purpose,
        target_node_id: peer.node_id,
        task_id: body.task_id,
      }),
    );

    // 无论 harness_permission_preset 是否为 full_access，一律从 awaiting_auth 开始，绝不自动放行。
    this.store.db
      .prepare(
        `INSERT INTO phone_control_sessions
         (id, task_id, initiating_node_id, peer_id, target_node_id, purpose, status, version,
          auth_request_hash, overlay_required, overlay_permission, overlay_visible,
          harness_permission_preset, stop_source, stop_reason, failure_reason, cancelled_action_count,
          requested_at, authorized_at, started_at, ended_at, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'awaiting_auth', 1, ?, 1, ?, ?, ?, NULL, NULL, NULL, 0, ?, NULL, NULL, NULL, ?, ?, ?)`,
      )
      .run(
        sessionId,
        body.task_id,
        localNodeId,
        peer.id,
        peer.node_id,
        body.purpose,
        authRequestHash,
        overlayPermission,
        overlayVisible ? 1 : 0,
        body.harness_permission_preset ?? null,
        ts,
        expiresAt,
        ts,
        ts,
      );

    const session = this.getSession(sessionId);
    this.audit?.record({
      actor: actorLabel(actor),
      action: "phone_control.auth.requested",
      objectKind: "phone_control_session",
      objectId: sessionId,
      result: "info",
      authorization: "requires_in_app_task_auth",
      detail: {
        task_id: body.task_id,
        peer_id: peer.id,
        target_node_id: peer.node_id,
        harness_permission_preset: body.harness_permission_preset ?? null,
        auth_request_hash: authRequestHash,
      },
    });
    this.nodes.appendEvent("phone_control.auth.requested", { session }, peer.node_id);

    let deliveryState: "sent" | "phone_offline" = "phone_offline";
    let deliveryError: string | null = null;
    if (this.wsHub?.isPeerOnline(peer.id)) {
      deliveryState = "sent";
      void this.wsHub
        .callPeer(peer.id, "phone_control.request_auth", { session })
        .catch((err: unknown) => {
          deliveryError = err instanceof Error ? err.message : String(err);
        });
    }
    return { session, delivery_state: deliveryState, delivery_error: deliveryError };
  }

  getSession(sessionId: string): PhoneControlSession {
    const row = this.store.db
      .prepare("SELECT * FROM phone_control_sessions WHERE id = ?")
      .get(sessionId) as unknown as Record<string, unknown> | undefined;
    if (row === undefined) {
      throw new HttpError(
        ERROR_CODES.PHONE_CONTROL_SESSION_NOT_FOUND,
        loc("手机操控会话不存在", "Phone control session not found"),
      );
    }
    return toSessionView(row);
  }

  listSessions(query: { peerId?: string; taskId?: string; status?: string; limit?: number } = {}): PhoneControlSession[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (query.peerId) { where.push("peer_id = ?"); params.push(query.peerId); }
    if (query.taskId) { where.push("task_id = ?"); params.push(query.taskId); }
    if (query.status) { where.push("status = ?"); params.push(query.status); }
    const limit = Math.min(Math.max(query.limit ?? 100, 1), 500);
    const rows = this.store.db
      .prepare(
        `SELECT * FROM phone_control_sessions ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
          ORDER BY created_at DESC LIMIT ?`,
      )
      .all(...(params as never[]), limit) as unknown as Record<string, unknown>[];
    return rows.map(toSessionView);
  }

  decideAuth(
    sessionId: string,
    raw: DecidePhoneControlAuthBody,
    actor: Actor,
  ): PhoneControlSession {
    const body = decidePhoneControlAuthBodySchema.parse(raw);
    const ts = this.now();
    const nowMs = this.nowMs();
    let expiredNow = false;

    const updated = this.store.transaction(() => {
      const current = this.getSession(sessionId);
      if (actor.kind === "remote-device" && actor.id !== current.peer_id) {
        throw new HttpError(
          ERROR_CODES.AUTH_FORBIDDEN,
          loc("无权替其他设备决定手机操控授权", "Cannot decide auth for a different peer"),
        );
      }
      if (isPhoneControlTerminalStatus(current.status) || current.status !== "awaiting_auth") {
        throw new HttpError(
          ERROR_CODES.PHONE_CONTROL_INVALID_STATE,
          loc(`操控会话当前状态为 ${current.status}，无法重复决定授权`, `Session is ${current.status} and cannot decide auth`),
        );
      }
      if (current.auth_request_hash !== body.auth_request_hash || current.version !== body.version) {
        throw new HttpError(
          ERROR_CODES.PHONE_CONTROL_AUTH_MISMATCH,
          loc("授权摘要或版本号不匹配，已拒绝", "Authorization request hash or version mismatch"),
        );
      }
      if (Date.parse(current.expires_at) <= nowMs) {
        this.store.db
          .prepare(
            `UPDATE phone_control_sessions
                SET status = 'timed_out', version = version + 1, stop_source = 'auth_timeout',
                    failure_reason = '授权请求已过期', ended_at = ?, updated_at = ?
              WHERE id = ?`,
          )
          .run(ts, ts, sessionId);
        expiredNow = true;
        return this.getSession(sessionId);
      }

      if (body.decision === "approve") {
        this.assertNotEmergencyStopped();
        const peer = this.nodes.getPeer(current.peer_id);
        if (peer.trust_status !== "approved") {
          throw new HttpError(ERROR_CODES.NODE_REVOKED, loc("设备信任已撤销，无法授权", "Device trust revoked"));
        }
        const deviceState = this.getDeviceStateRow(current.peer_id);
        const overlayPermission = body.overlay_permission ?? deviceState.overlay?.permission ?? current.overlay_permission;
        const overlayVisible = body.overlay_visible ?? deviceState.overlay?.visible ?? current.overlay_visible;
        // 关键硬禁：未获悬浮窗权限或悬浮窗不可见，绝不得开始手机操控！
        if (overlayPermission !== "granted" || !overlayVisible) {
          throw new HttpError(
            ERROR_CODES.PHONE_CONTROL_OVERLAY_REQUIRED,
            loc(
              "未获得悬浮窗权限或悬浮窗尚未显示，禁止开启手机操控",
              "Overlay permission and visible stop overlay are required before starting phone control",
            ),
            loc(
              "请在手机端授予悬浮窗权限并确认带“×”停止按钮的悬浮窗已可见后重试",
              "Grant overlay permission and confirm the draggable stop overlay is visible on the phone",
            ),
            { overlay_permission: overlayPermission, overlay_visible: overlayVisible },
          );
        }
        if (!isValidPhoneControlTransition(current.status, "authorized")) {
          throw new HttpError(ERROR_CODES.PHONE_CONTROL_INVALID_STATE, loc("非法状态转移", "Invalid state transition"));
        }
        this.store.db
          .prepare(
            `UPDATE phone_control_sessions
                SET status = 'authorized', version = version + 1,
                    overlay_permission = ?, overlay_visible = 1,
                    authorized_at = ?, started_at = ?, updated_at = ?
              WHERE id = ?`,
          )
          .run(overlayPermission, ts, ts, ts, sessionId);
      } else {
        const nextStatus: PhoneControlSessionStatus = body.decision === "timeout" ? "timed_out" : "denied";
        const stopSource: PhoneControlStopSource | null = body.decision === "timeout" ? "auth_timeout" : null;
        this.store.db
          .prepare(
            `UPDATE phone_control_sessions
                SET status = ?, version = version + 1, stop_source = ?,
                    stop_reason = ?, failure_reason = ?, ended_at = ?, updated_at = ?
              WHERE id = ?`,
          )
          .run(
            nextStatus,
            stopSource,
            body.reason ?? (body.decision === "timeout" ? "授权等待超时" : "用户在手机端拒绝操控授权"),
            body.decision === "timeout" ? "授权等待超时" : "用户拒绝授权",
            ts,
            ts,
            sessionId,
          );
      }
      return this.getSession(sessionId);
    });

    this.audit?.record({
      actor: actorLabel(actor),
      action: "phone_control.auth.decided",
      objectKind: "phone_control_session",
      objectId: sessionId,
      result: updated.status === "authorized" ? "approved" : "rejected",
      authorization: updated.status === "authorized" ? "in_app_task_auth" : body.decision,
      detail: {
        task_id: updated.task_id,
        peer_id: updated.peer_id,
        decision: body.decision,
        status: updated.status,
        overlay_permission: updated.overlay_permission,
        overlay_visible: updated.overlay_visible,
        reason: body.reason ?? null,
      },
    });
    this.nodes.appendEvent("phone_control.auth.decided", { session: updated }, updated.target_node_id);

    if (expiredNow) {
      throw new HttpError(
        ERROR_CODES.PHONE_CONTROL_INVALID_STATE,
        loc("手机操控授权请求已过期", "Phone control authorization request has expired"),
      );
    }
    return updated;
  }

  /* --------------------------------------------------- 动作提交与执行检查点 */

  submitAction(
    sessionId: string,
    raw: SubmitPhoneControlActionBody,
    actor: Actor = { kind: "owner", id: "owner" },
  ): {
    action: PhoneControlAction;
    session: PhoneControlSession;
    forwarded: boolean;
    deduplicated: boolean;
  } {
    this.assertNotEmergencyStopped();
    const body = submitPhoneControlActionBodySchema.parse(raw);
    const ts = this.now();

    if (body.idempotency_key) {
      const existing = this.store.db
        .prepare("SELECT * FROM phone_control_actions WHERE session_id = ? AND idempotency_key = ?")
        .get(sessionId, body.idempotency_key) as unknown as Record<string, unknown> | undefined;
      if (existing) {
        return {
          action: toActionView(existing),
          session: this.getSession(sessionId),
          forwarded: false,
          deduplicated: true,
        };
      }
    }

    const session = this.getSession(sessionId);
    if (isPhoneControlTerminalStatus(session.status)) {
      this.audit?.record({
        actor: actorLabel(actor),
        action: "phone_control.action.session_stopped",
        objectKind: "phone_control_session",
        objectId: sessionId,
        result: "denied",
        authorization: session.stop_source ?? session.status,
        detail: { task_id: session.task_id, kind: body.kind, status: session.status },
      });
      throw new HttpError(
        ERROR_CODES.PHONE_CONTROL_STOPPED,
        loc(`操控会话已结束（${session.status}），拒绝接收新动作`, `Phone control session is ${session.status} and rejects new actions`),
        loc("如需继续操控请为当前任务重新发起授权", "Request a new task-level authorization to resume"),
      );
    }
    if (session.status !== "authorized" && session.status !== "executing") {
      this.audit?.record({
        actor: actorLabel(actor),
        action: "phone_control.action.session_not_authorized",
        objectKind: "phone_control_session",
        objectId: sessionId,
        result: "denied",
        authorization: "requires_in_app_task_auth",
        detail: { task_id: session.task_id, kind: body.kind, status: session.status },
      });
      throw new HttpError(
        ERROR_CODES.PHONE_CONTROL_NOT_AUTHORIZED,
        loc(`操控会话当前状态为 ${session.status}，尚未获批或正在等待确认`, `Session is ${session.status} and not ready to execute actions`),
      );
    }
    const peer = this.nodes.getPeer(session.peer_id);
    if (peer.trust_status !== "approved") {
      this.stopSession(sessionId, { stop_source: "peer_trust_revoked", reason: "设备信任已撤销" }, actor);
      throw new HttpError(ERROR_CODES.NODE_REVOKED, loc("目标设备信任已撤销", "Peer trust has been revoked"));
    }
    // 复核悬浮窗状态：一旦丢失即刻中断会话。
    const deviceState = this.getDeviceStateRow(session.peer_id);
    const overlayPermission = deviceState.overlay?.permission ?? session.overlay_permission;
    const overlayVisible = deviceState.overlay?.visible ?? session.overlay_visible;
    if (overlayPermission !== "granted" || !overlayVisible) {
      this.audit?.record({
        actor: actorLabel(actor),
        action:
          overlayPermission !== "granted"
            ? "phone_control.action.overlay_permission_missing"
            : "phone_control.action.overlay_unavailable",
        objectKind: "phone_control_session",
        objectId: sessionId,
        result: "denied",
        authorization: overlayPermission,
        detail: { task_id: session.task_id, kind: body.kind, overlay_visible: overlayVisible },
      });
      this.stopSession(
        sessionId,
        {
          stop_source: overlayPermission !== "granted" ? "overlay_permission_revoked" : "system_error",
          reason: "悬浮窗未显示或权限缺失，已终止操控",
        },
        actor,
      );
      throw new HttpError(
        ERROR_CODES.PHONE_CONTROL_OVERLAY_REQUIRED,
        loc("悬浮窗不可用，已终止当前手机操控会话", "Overlay unavailable; control session stopped"),
      );
    }

    // 分配单调序号。
    const maxRow = this.store.db
      .prepare("SELECT COALESCE(MAX(seq), 0) AS m FROM phone_control_actions WHERE session_id = ?")
      .get(sessionId) as { m: number };
    const nextSeq = Number(maxRow.m) + 1;
    if (body.seq !== undefined && body.seq !== nextSeq) {
      this.audit?.record({
        actor: actorLabel(actor),
        action: "phone_control.action.sequence_conflict",
        objectKind: "phone_control_session",
        objectId: sessionId,
        result: "denied",
        authorization: "strict_sequence",
        detail: { task_id: session.task_id, expected_seq: nextSeq, received_seq: body.seq },
      });
      throw new HttpError(
        ERROR_CODES.PHONE_CONTROL_SEQUENCE_CONFLICT,
        loc(`动作序号必须严格递增（期望 ${nextSeq}，收到 ${body.seq}）`, `Expected seq ${nextSeq}, got ${body.seq}`),
      );
    }

    // 检查 1：金融/支付硬禁 + 用户禁用名单。
    const access = this.checkAppAccess({
      package_name: body.target_package,
      app_label: body.target_app_label,
      component_name: body.target_component,
      category: body.target_category,
    });
    if (!access.allowed) {
      const actionId = `pca_${randomUUID()}`;
      this.store.db
        .prepare(
          `INSERT INTO phone_control_actions
           (id, session_id, seq, kind, target_package, target_app_label, target_component, target_category,
            params_json, requires_external_confirm, external_confirm_status, external_confirm_decided_by, external_confirm_decided_at,
            status, reject_reason, error_message, result_json, idempotency_key, created_at, dispatched_at, ended_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'not_required', NULL, NULL, 'rejected', ?, ?, NULL, ?, ?, NULL, ?)`,
        )
        .run(
          actionId,
          sessionId,
          nextSeq,
          body.kind,
          body.target_package ?? null,
          body.target_app_label ?? null,
          body.target_component ?? null,
          body.target_category ?? null,
          JSON.stringify(body.params),
          requiresExternalContentConfirm(body.kind) ? 1 : 0,
          access.reject_reason,
          access.reason,
          body.idempotency_key ?? null,
          ts,
          ts,
        );
      this.audit?.record({
        actor: actorLabel(actor),
        action: `phone_control.action.${access.reject_reason}`,
        objectKind: "phone_control_action",
        objectId: actionId,
        result: "denied",
        authorization: access.matched_rule,
        detail: {
          session_id: sessionId,
          task_id: session.task_id,
          kind: body.kind,
          target_package: body.target_package ?? null,
          target_component: body.target_component ?? null,
          hard_banned: access.hard_banned,
        },
      });
      const rejectedAction = this.getAction(actionId);
      this.nodes.appendEvent("phone_control.action.updated", { action: rejectedAction }, session.target_node_id);
      throw new HttpError(
        access.hard_banned
          ? ERROR_CODES.PHONE_CONTROL_FINANCIAL_HARD_BANNED
          : ERROR_CODES.PHONE_CONTROL_APP_BLOCKLISTED,
        loc(access.reason ?? "目标应用被禁止操作", access.reason ?? "Target app is blocked"),
        access.hard_banned
          ? loc("金融与支付类应用属于硬性禁止范围，不可通过设置或高权限放行", "Financial/payment apps are hard-banned and cannot be overridden")
          : loc("可在手机端设置中调整「禁止 AI 操作」禁用名单", "Adjust the AI blocklist in Android settings if intended"),
        { action_id: actionId, matched_rule: access.matched_rule, reject_reason: access.reject_reason },
      );
    }

    // 检查 2：需要 Shizuku/ADB 系统桥的动作必须确认桥在线且真实具备对应能力。
    const neededBridgeCap = SYSTEM_BRIDGE_REQUIRED_CAPABILITY_BY_ACTION[body.kind];
    if (neededBridgeCap !== undefined) {
      const bridge = deviceState.bridge;
      const ok =
        bridge !== null &&
        bridge.state === "connected" &&
        bridge.capabilities.includes(neededBridgeCap);
      if (!ok) {
        const actionId = `pca_${randomUUID()}`;
        const rejectReason: PhoneControlRejectReason =
          bridge !== null && bridge.state === "connected" ? "capability_not_supported" : "bridge_unavailable";
        const errMsg =
          rejectReason === "bridge_unavailable"
            ? "系统桥（Shizuku/ADB）未连接，拒绝执行系统级动作"
            : `当前系统桥不支持能力 ${neededBridgeCap}`;
        this.store.db
          .prepare(
            `INSERT INTO phone_control_actions
             (id, session_id, seq, kind, target_package, target_app_label, target_component, target_category,
              params_json, requires_external_confirm, external_confirm_status, external_confirm_decided_by, external_confirm_decided_at,
              status, reject_reason, error_message, result_json, idempotency_key, created_at, dispatched_at, ended_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'not_required', NULL, NULL, 'rejected', ?, ?, NULL, ?, ?, NULL, ?)`,
          )
          .run(
            actionId,
            sessionId,
            nextSeq,
            body.kind,
            body.target_package ?? null,
            body.target_app_label ?? null,
            body.target_component ?? null,
            body.target_category ?? null,
            JSON.stringify(body.params),
            rejectReason,
            errMsg,
            body.idempotency_key ?? null,
            ts,
            ts,
          );
        const rejectedAction = this.getAction(actionId);
        this.audit?.record({
          actor: actorLabel(actor),
          action: `phone_control.action.${rejectReason}`,
          objectKind: "phone_control_action",
          objectId: actionId,
          result: "denied",
          authorization: bridge?.mode ?? "none",
          detail: {
            session_id: sessionId,
            task_id: session.task_id,
            kind: body.kind,
            required_capability: neededBridgeCap,
            bridge_state: bridge?.state ?? "missing",
          },
        });
        this.nodes.appendEvent("phone_control.action.updated", { action: rejectedAction }, session.target_node_id);
        throw new HttpError(
          ERROR_CODES.PHONE_CONTROL_BRIDGE_UNAVAILABLE,
          loc(errMsg, errMsg),
          loc("请先在桥状态页激活并连接 Shizuku / ADB", "Activate and connect Shizuku / ADB on the Bridge Status page"),
          { action_id: actionId, required_capability: neededBridgeCap, reject_reason: rejectReason },
        );
      }
    }

    // 检查 3：对外发送消息/发布内容必须单独二次确认，不得直接下发！
    const needsExternalConfirm = requiresExternalContentConfirm(body.kind);
    const actionId = `pca_${randomUUID()}`;
    const actionStatus = needsExternalConfirm
      ? "awaiting_external_confirm"
      : this.wsHub?.isPeerOnline(session.peer_id)
        ? "dispatched"
        : "queued";
    const nextSessionStatus: PhoneControlSessionStatus = needsExternalConfirm
      ? "awaiting_external_confirm"
      : "executing";

    this.store.transaction(() => {
      this.store.db
        .prepare(
          `INSERT INTO phone_control_actions
           (id, session_id, seq, kind, target_package, target_app_label, target_component, target_category,
            params_json, requires_external_confirm, external_confirm_status, external_confirm_decided_by, external_confirm_decided_at,
            status, reject_reason, error_message, result_json, idempotency_key, created_at, dispatched_at, ended_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, NULL, NULL, NULL, ?, ?, ?, NULL)`,
        )
        .run(
          actionId,
          sessionId,
          nextSeq,
          body.kind,
          body.target_package ?? null,
          body.target_app_label ?? null,
          body.target_component ?? null,
          body.target_category ?? null,
          JSON.stringify(body.params),
          needsExternalConfirm ? 1 : 0,
          needsExternalConfirm ? "pending" : "not_required",
          actionStatus,
          body.idempotency_key ?? null,
          ts,
          actionStatus === "dispatched" ? ts : null,
        );
      this.store.db
        .prepare("UPDATE phone_control_sessions SET status = ?, version = version + 1, updated_at = ? WHERE id = ?")
        .run(nextSessionStatus, ts, sessionId);
    });

    const action = this.getAction(actionId);
    const updatedSession = this.getSession(sessionId);
    if (needsExternalConfirm) {
      this.audit?.record({
        actor: actorLabel(actor),
        action: "phone_control.external_confirm.requested",
        objectKind: "phone_control_action",
        objectId: actionId,
        result: "info",
        authorization: "requires_external_send_confirm",
        detail: {
          session_id: sessionId,
          task_id: session.task_id,
          kind: body.kind,
          target_package: body.target_package ?? null,
        },
      });
      this.nodes.appendEvent(
        "phone_control.external_confirm.requested",
        { session_id: sessionId, task_id: session.task_id, action },
        session.target_node_id,
      );
      return { action, session: updatedSession, forwarded: false, deduplicated: false };
    }

    this.audit?.record({
      actor: actorLabel(actor),
      action: "phone_control.action.submitted",
      objectKind: "phone_control_action",
      objectId: actionId,
      result: "allowed",
      authorization: "in_app_task_auth",
      detail: {
        session_id: sessionId,
        task_id: session.task_id,
        seq: nextSeq,
        kind: body.kind,
        status: actionStatus,
        target_package: body.target_package ?? null,
      },
    });
    this.nodes.appendEvent("phone_control.action.updated", { action }, session.target_node_id);
    let forwarded = false;
    if (actionStatus === "dispatched" && this.wsHub?.isPeerOnline(session.peer_id)) {
      forwarded = true;
      void this.wsHub
        .callPeer(session.peer_id, "phone_control.submit_action", {
          session_id: sessionId,
          task_id: session.task_id,
          action,
        })
        .catch(() => {
          // 下发失败由连接中断或结果超时路径收口，绝不谎报成功。
        });
    }
    return { action, session: updatedSession, forwarded, deduplicated: false };
  }

  confirmExternalAction(
    sessionId: string,
    actionId: string,
    raw: ConfirmExternalActionBody,
    actor: Actor = { kind: "owner", id: "owner" },
  ): { action: PhoneControlAction; session: PhoneControlSession; forwarded: boolean } {
    const body = confirmExternalActionBodySchema.parse(raw);
    const ts = this.now();
    const session = this.getSession(sessionId);
    if (actor.kind === "remote-device" && actor.id !== session.peer_id) {
      throw new HttpError(ERROR_CODES.AUTH_FORBIDDEN, loc("无权替其他设备确认发送操作", "Cannot confirm for a different peer"));
    }
    if (isPhoneControlTerminalStatus(session.status)) {
      throw new HttpError(ERROR_CODES.PHONE_CONTROL_STOPPED, loc("操控会话已停止，拒绝继续发送", "Session is stopped"));
    }
    const action = this.getAction(actionId);
    if (action.session_id !== sessionId) {
      throw new HttpError(ERROR_CODES.PHONE_CONTROL_ACTION_NOT_FOUND, loc("动作不属于当前操控会话", "Action does not belong to session"));
    }
    if (action.status !== "awaiting_external_confirm") {
      throw new HttpError(
        ERROR_CODES.PHONE_CONTROL_INVALID_STATE,
        loc(`动作当前状态为 ${action.status}，无法重复确认`, `Action is ${action.status}`),
      );
    }

    let forwarded = false;
    if (body.decision === "deny") {
      this.store.transaction(() => {
        this.store.db
          .prepare(
            `UPDATE phone_control_actions
                SET status = 'rejected', external_confirm_status = 'denied',
                    external_confirm_decided_by = ?, external_confirm_decided_at = ?,
                    reject_reason = 'external_confirm_denied', error_message = ?, ended_at = ?
              WHERE id = ?`,
          )
          .run(actorLabel(actor), ts, body.reason ?? "用户拒绝发送对外内容", ts, actionId);
        const remaining = this.countPendingExternalConfirms(sessionId);
        if (remaining === 0) {
          this.store.db
            .prepare("UPDATE phone_control_sessions SET status = 'executing', version = version + 1, updated_at = ? WHERE id = ?")
            .run(ts, sessionId);
        }
      });
    } else {
      this.assertNotEmergencyStopped();
      // 二次确认通过前再次检查悬浮窗状态、金融硬禁与禁用名单。
      const latestDevice = this.getDeviceStateRow(session.peer_id);
      const ovPerm = latestDevice.overlay?.permission ?? session.overlay_permission;
      const ovVis = latestDevice.overlay?.visible ?? session.overlay_visible;
      if (ovPerm !== "granted" || !ovVis) {
        this.stopSession(
          sessionId,
          {
            stop_source: ovPerm !== "granted" ? "overlay_permission_revoked" : "system_error",
            reason: "悬浮窗不可用，已取消待确认的对外发送动作",
          },
          actor,
        );
        throw new HttpError(
          ERROR_CODES.PHONE_CONTROL_OVERLAY_REQUIRED,
          loc("悬浮窗不可用，已终止当前手机操控会话", "Overlay unavailable; control session stopped"),
        );
      }
      const access = this.checkAppAccess({
        package_name: action.target_package,
        app_label: action.target_app_label,
        component_name: action.target_component,
        category: action.target_category,
      });
      if (!access.allowed) {
        this.store.transaction(() => {
          this.store.db
            .prepare(
              `UPDATE phone_control_actions
                  SET status = 'rejected', external_confirm_status = 'denied',
                      external_confirm_decided_by = ?, external_confirm_decided_at = ?,
                      reject_reason = ?, error_message = ?, ended_at = ?
                WHERE id = ?`,
            )
            .run(actorLabel(actor), ts, access.reject_reason, access.reason ?? "目标应用禁止操作", ts, actionId);
          const remaining = this.countPendingExternalConfirms(sessionId);
          if (remaining === 0) {
            this.store.db
              .prepare("UPDATE phone_control_sessions SET status = 'executing', version = version + 1, updated_at = ? WHERE id = ?")
              .run(ts, sessionId);
          }
        });
        const blockedAction = this.getAction(actionId);
        this.audit?.record({
          actor: actorLabel(actor),
          action: "phone_control.external_confirm.blocked",
          objectKind: "phone_control_action",
          objectId: actionId,
          result: "denied",
          authorization: access.matched_rule,
          detail: {
            session_id: sessionId,
            task_id: session.task_id,
            kind: action.kind,
            reject_reason: access.reject_reason,
            hard_banned: access.hard_banned,
          },
        });
        this.nodes.appendEvent("phone_control.action.updated", { action: blockedAction }, session.target_node_id);
        throw new HttpError(
          access.hard_banned
            ? ERROR_CODES.PHONE_CONTROL_FINANCIAL_HARD_BANNED
            : ERROR_CODES.PHONE_CONTROL_APP_BLOCKLISTED,
          loc(access.reason ?? "目标应用禁止操作", access.reason ?? "Target app blocked"),
        );
      }
      const nextActionStatus = this.wsHub?.isPeerOnline(session.peer_id) ? "dispatched" : "queued";
      this.store.transaction(() => {
        this.store.db
          .prepare(
            `UPDATE phone_control_actions
                SET status = ?, external_confirm_status = 'approved',
                    external_confirm_decided_by = ?, external_confirm_decided_at = ?,
                    dispatched_at = CASE WHEN ? = 'dispatched' THEN ? ELSE dispatched_at END
              WHERE id = ?`,
          )
          .run(nextActionStatus, actorLabel(actor), ts, nextActionStatus, ts, actionId);
        const remaining = this.countPendingExternalConfirms(sessionId);
        if (remaining === 0) {
          this.store.db
            .prepare("UPDATE phone_control_sessions SET status = 'executing', version = version + 1, updated_at = ? WHERE id = ?")
            .run(ts, sessionId);
        }
      });
      forwarded = nextActionStatus === "dispatched";
      if (forwarded && this.wsHub) {
        const refreshed = this.getAction(actionId);
        void this.wsHub
          .callPeer(session.peer_id, "phone_control.submit_action", {
            session_id: sessionId,
            task_id: session.task_id,
            action: refreshed,
          })
          .catch(() => {});
      }
    }

    const updatedAction = this.getAction(actionId);
    const updatedSession = this.getSession(sessionId);
    this.audit?.record({
      actor: actorLabel(actor),
      action: "phone_control.external_confirm.decided",
      objectKind: "phone_control_action",
      objectId: actionId,
      result: body.decision === "approve" ? "approved" : "rejected",
      authorization: "explicit_external_send_confirm",
      detail: { session_id: sessionId, task_id: session.task_id, kind: action.kind, decision: body.decision },
    });
    this.nodes.appendEvent(
      "phone_control.external_confirm.decided",
      { session_id: sessionId, action: updatedAction },
      session.target_node_id,
    );
    return { action: updatedAction, session: updatedSession, forwarded };
  }

  private countPendingExternalConfirms(sessionId: string): number {
    const row = this.store.db
      .prepare("SELECT COUNT(*) AS n FROM phone_control_actions WHERE session_id = ? AND status = 'awaiting_external_confirm'")
      .get(sessionId) as { n: number };
    return Number(row.n);
  }

  getAction(actionId: string): PhoneControlAction {
    const row = this.store.db
      .prepare("SELECT * FROM phone_control_actions WHERE id = ?")
      .get(actionId) as unknown as Record<string, unknown> | undefined;
    if (!row) {
      throw new HttpError(ERROR_CODES.PHONE_CONTROL_ACTION_NOT_FOUND, loc("操控动作不存在", "Phone control action not found"));
    }
    return toActionView(row);
  }

  listActions(sessionId: string): PhoneControlAction[] {
    this.getSession(sessionId);
    const rows = this.store.db
      .prepare("SELECT * FROM phone_control_actions WHERE session_id = ? ORDER BY seq ASC")
      .all(sessionId) as unknown as Record<string, unknown>[];
    return rows.map(toActionView);
  }

  reportActionResult(raw: ReportPhoneControlActionResultBody, actor: Actor): PhoneControlAction {
    const body = reportPhoneControlActionResultBodySchema.parse(raw);
    const session = this.getSession(body.session_id);
    if (actor.kind === "remote-device" && actor.id !== session.peer_id) {
      throw new HttpError(ERROR_CODES.AUTH_FORBIDDEN, loc("无权上报其他设备的动作结果", "Cannot report results for another peer"));
    }
    const action = this.getAction(body.action_id);
    if (action.session_id !== session.id) {
      throw new HttpError(ERROR_CODES.PHONE_CONTROL_ACTION_NOT_FOUND, loc("动作不属于当前会话", "Action does not belong to session"));
    }
    // 如果会话已经终止（例如用户按了悬浮窗“×”），迟到结果不复活会话，也不覆盖 cancelled。
    if (action.status === "cancelled" || isPhoneControlTerminalStatus(session.status)) {
      this.audit?.record({
        actor: actorLabel(actor),
        action: "phone_control.action.late_result_ignored",
        objectKind: "phone_control_action",
        objectId: action.id,
        result: "info",
        authorization: session.stop_source ?? session.status,
        detail: {
          session_id: session.id,
          task_id: session.task_id,
          session_status: session.status,
          action_status: action.status,
          reported_status: body.status,
        },
      });
      return action;
    }
    const ts = this.now();
    this.store.db
      .prepare(
        `UPDATE phone_control_actions
            SET status = ?, reject_reason = ?, error_message = ?, result_json = ?, ended_at = ?
          WHERE id = ?`,
      )
      .run(
        body.status,
        body.reject_reason ?? null,
        body.error_message ?? null,
        body.result ? JSON.stringify(body.result) : null,
        ts,
        action.id,
      );
    const updated = this.getAction(action.id);
    this.nodes.appendEvent("phone_control.action.updated", { action: updated }, session.target_node_id);
    return updated;
  }

  /* --------------------------------------------------- 强制停止与任务完成 */

  /**
   * 原子停止语义（幂等）：
   * - 立即把会话切入 stopped / interrupted / timed_out / completed
   * - 立即取消全部 queued / awaiting_external_confirm / dispatched 动作
   * - 记录 stop_source 与 cancelled_action_count
   * - 非手机端发起时尽力通知手机端同步关闭悬浮窗
   */
  stopSession(
    sessionId: string,
    raw: { stop_source?: PhoneControlStopSource; reason?: string | undefined },
    actor: Actor = { kind: "owner", id: "owner" },
  ): PhoneControlSession {
    const body = stopPhoneControlSessionBodySchema.parse(raw);
    const ts = this.now();
    let changed = false;
    let priorityOverriddenFrom: PhoneControlStopSource | null = null;

    const session = this.store.transaction(() => {
      const current = this.getSession(sessionId);
      if (actor.kind === "remote-device" && actor.id !== current.peer_id) {
        throw new HttpError(ERROR_CODES.AUTH_FORBIDDEN, loc("无权停止其他设备的操控会话", "Cannot stop another peer's session"));
      }
      if (isPhoneControlTerminalStatus(current.status)) {
        // 强停优先级语义：绝不复活会话为活跃态；但若迟到的是更高优先级的手机端/紧急停止，
        // 提升 stop_source 记录并补齐审计（例如 overlay_stop_button > remote_stop / agent_completed）。
        if (shouldOverridePhoneControlStopSource(current.stop_source, body.stop_source)) {
          const cancelled = this.store.db
            .prepare(
              `UPDATE phone_control_actions
                  SET status = 'cancelled', error_message = COALESCE(error_message, ?), ended_at = ?
                WHERE session_id = ? AND status IN ('queued', 'awaiting_external_confirm', 'dispatched')`,
            )
            .run(`操控已停止（来源：${body.stop_source}）`, ts, sessionId);
          const extraCancelled = Number(cancelled.changes);
          const nextStatus = interruptStatusFor(body.stop_source);
          const combinedReason = [
            body.reason ?? `高优先级停止来源：${body.stop_source}`,
            current.stop_source ? `（覆盖原停止来源：${current.stop_source}）` : null,
          ]
            .filter(Boolean)
            .join(" ");
          this.store.db
            .prepare(
              `UPDATE phone_control_sessions
                  SET status = ?, version = version + 1, stop_source = ?,
                      stop_reason = ?, failure_reason = ?,
                      cancelled_action_count = cancelled_action_count + ?,
                      updated_at = ?
                WHERE id = ?`,
            )
            .run(nextStatus, body.stop_source, combinedReason, combinedReason, extraCancelled, ts, sessionId);
          priorityOverriddenFrom = current.stop_source;
          changed = true;
          return this.getSession(sessionId);
        }
        return current;
      }
      const nextStatus = interruptStatusFor(body.stop_source);
      const cancelled = this.store.db
        .prepare(
          `UPDATE phone_control_actions
              SET status = 'cancelled', error_message = COALESCE(error_message, ?), ended_at = ?
            WHERE session_id = ? AND status IN ('queued', 'awaiting_external_confirm', 'dispatched')`,
        )
        .run(`操控已停止（来源：${body.stop_source}）`, ts, sessionId);
      const cancelledCount = Number(cancelled.changes);
      this.store.db
        .prepare(
          `UPDATE phone_control_sessions
              SET status = ?, version = version + 1, stop_source = ?,
                  stop_reason = ?, failure_reason = ?,
                  cancelled_action_count = cancelled_action_count + ?,
                  ended_at = ?, updated_at = ?
            WHERE id = ?`,
        )
        .run(
          nextStatus,
          body.stop_source,
          body.reason ?? null,
          nextStatus === "completed" ? null : body.reason ?? `停止来源：${body.stop_source}`,
          cancelledCount,
          ts,
          ts,
          sessionId,
        );
      changed = true;
      return this.getSession(sessionId);
    });

    if (changed) {
      this.audit?.record({
        actor: actorLabel(actor),
        action: priorityOverriddenFrom !== null
          ? "phone_control.stop.priority_override"
          : session.status === "completed"
            ? "phone_control.completed"
            : "phone_control.stopped",
        objectKind: "phone_control_session",
        objectId: sessionId,
        result: "executed",
        authorization: body.stop_source,
        detail: {
          task_id: session.task_id,
          peer_id: session.peer_id,
          status: session.status,
          stop_source: body.stop_source,
          previous_stop_source: priorityOverriddenFrom,
          cancelled_action_count: session.cancelled_action_count,
          reason: body.reason ?? null,
        },
      });
      this.nodes.appendEvent("phone_control.stopped", { session }, session.target_node_id);
      if (actor.kind !== "remote-device" && this.wsHub?.isPeerOnline(session.peer_id)) {
        void this.wsHub
          .callPeer(session.peer_id, "phone_control.stop", {
            session_id: sessionId,
            stop_source: body.stop_source,
            reason: body.reason ?? null,
          })
          .catch(() => {});
      }
    }
    return session;
  }

  completeSession(
    sessionId: string,
    raw: { summary?: string | undefined },
    actor: Actor = { kind: "owner", id: "owner" },
  ): PhoneControlSession {
    const body = completePhoneControlSessionBodySchema.parse(raw);
    const current = this.getSession(sessionId);
    if (current.status !== "authorized" && current.status !== "executing" && current.status !== "awaiting_external_confirm") {
      throw new HttpError(
        ERROR_CODES.PHONE_CONTROL_INVALID_STATE,
        loc(`操控会话当前状态为 ${current.status}，无法标记完成`, `Session is ${current.status}`),
      );
    }
    return this.stopSession(
      sessionId,
      { stop_source: "agent_completed", reason: body.summary ?? "Agent 已完成任务并结束手机操控" },
      actor,
    );
  }

  handlePeerRevoked(peerId: string, reason: string): number {
    const rows = this.store.db
      .prepare(
        `SELECT id FROM phone_control_sessions
          WHERE peer_id = ? AND status IN ('requested', 'awaiting_auth', 'authorized', 'executing', 'awaiting_external_confirm')`,
      )
      .all(peerId) as { id: string }[];
    for (const row of rows) {
      this.stopSession(
        row.id,
        { stop_source: "peer_trust_revoked", reason: `设备信任已撤销：${reason}` },
        { kind: "owner", id: "owner" },
      );
    }
    return rows.length;
  }

  stopAllActive(source: PhoneControlStopSource, reason: string, actor: Actor): number {
    const rows = this.store.db
      .prepare(
        `SELECT id FROM phone_control_sessions
          WHERE status IN ('requested', 'awaiting_auth', 'authorized', 'executing', 'awaiting_external_confirm')`,
      )
      .all() as { id: string }[];
    for (const row of rows) {
      this.stopSession(row.id, { stop_source: source, reason }, actor);
    }
    return rows.length;
  }

  listAudit(query: { peerId?: string; taskId?: string; sessionId?: string; stopSource?: string; limit?: number } = {}): PhoneControlAuditEntry[] {
    let sessions = this.listSessions(query);
    if (query.sessionId) {
      sessions = sessions.filter((s) => s.id === query.sessionId);
    }
    if (query.stopSource) {
      sessions = sessions.filter((s) => s.stop_source === query.stopSource);
    }
    return sessions.map((s) => ({
      session_id: s.id,
      task_id: s.task_id,
      initiating_node_id: s.initiating_node_id,
      peer_id: s.peer_id,
      target_node_id: s.target_node_id,
      status: s.status,
      auth_outcome: s.authorized_at
        ? "approved"
        : s.status === "denied"
          ? "denied"
          : s.status === "timed_out"
            ? "timed_out"
            : s.status === "stopped" || s.status === "interrupted"
              ? "stopped_before_auth"
              : "pending",
      requested_at: s.requested_at,
      started_at: s.started_at,
      ended_at: s.ended_at,
      failure_reason: s.failure_reason,
      stop_source: s.stop_source,
      cancelled_action_count: s.cancelled_action_count,
    }));
  }

  /** 返回指定会话及关联动作在统一安全审计表里的完整轨迹。 */
  listSessionAuditEvents(sessionId: string, limit = 100) {
    this.getSession(sessionId);
    if (!this.audit) return [];
    const sessionEvents = this.audit.list({ objectId: sessionId, limit });
    const actions = this.listActions(sessionId);
    const actionIds = new Set(actions.map((a) => a.id));
    const actionEvents = actionIds.size > 0
      ? this.audit.list({ limit: 500 }).filter((e) => e.object_id !== null && actionIds.has(e.object_id))
      : [];
    return [...sessionEvents, ...actionEvents]
      .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id.localeCompare(b.id)))
      .slice(-Math.min(Math.max(limit, 1), 500));
  }

  /* --------------------------------------------------- 远端节点 RPC 分发 */

  private parseRpc<T>(
    schema: { safeParse: (raw: unknown) => { success: true; data: T } | { success: false; error: { issues: unknown[] } } },
    raw: unknown,
  ): T {
    const res = schema.safeParse(raw);
    if (!res.success) {
      throw new HttpError(
        ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc("手机操控 RPC 参数校验失败", "Invalid phone control RPC params"),
        null,
        { issues: res.error.issues.slice(0, 8) },
      );
    }
    return res.data;
  }

  private async handleNodeRpc(
    actor: Extract<Actor, { kind: "remote-device" }>,
    method: NodeRpcMethod,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    switch (method) {
      case "phone_control.policy_sync":
        return { policy: this.policySnapshot() };
      case "bridge.status":
        return { bridge: this.getDeviceStateRow(actor.id).bridge };
      case "phone_control.overlay_state": {
        const body = this.parseRpc(reportOverlayStateBodySchema, params);
        return { overlay: this.reportOverlayState(actor.id, body, actor) };
      }
      case "phone_control.bridge_state": {
        const body = this.parseRpc(reportBridgeStateBodySchema, params);
        return { bridge: this.reportBridgeState(actor.id, body, actor) };
      }
      case "phone_control.auth_response": {
        const sessionId = typeof params["session_id"] === "string" ? params["session_id"] : "";
        if (!sessionId) throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST, loc("缺少 session_id", "Missing session_id"));
        const { session_id: _ignored, ...rest } = params;
        const body = this.parseRpc(decidePhoneControlAuthBodySchema, rest);
        return { session: this.decideAuth(sessionId, body, actor) };
      }
      case "phone_control.action_result": {
        const body = this.parseRpc(reportPhoneControlActionResultBodySchema, params);
        return { action: this.reportActionResult(body, actor) };
      }
      case "phone_control.stop": {
        const sessionId = typeof params["session_id"] === "string" ? params["session_id"] : "";
        if (!sessionId) throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST, loc("缺少 session_id", "Missing session_id"));
        const { session_id: _ignored, ...rest } = params;
        const body = this.parseRpc(stopPhoneControlSessionBodySchema, rest);
        return { session: this.stopSession(sessionId, body, actor) };
      }
      case "phone_control.status": {
        const sessionId = typeof params["session_id"] === "string" ? params["session_id"] : "";
        if (sessionId) {
          const session = this.getSession(sessionId);
          if (session.peer_id !== actor.id) {
            throw new HttpError(ERROR_CODES.AUTH_FORBIDDEN, loc("无权查询其他设备的会话", "Forbidden"));
          }
          return { session, actions: this.listActions(sessionId) };
        }
        return { sessions: this.listSessions({ peerId: actor.id }) };
      }
      case "phone_control.confirm_external": {
        const sessionId = typeof params["session_id"] === "string" ? params["session_id"] : "";
        const actionId = typeof params["action_id"] === "string" ? params["action_id"] : "";
        if (!sessionId || !actionId) {
          throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST, loc("缺少 session_id 或 action_id", "Missing session_id or action_id"));
        }
        const { session_id: _s, action_id: _a, ...rest } = params;
        const body = this.parseRpc(confirmExternalActionBodySchema, rest);
        return this.confirmExternalAction(sessionId, actionId, body, actor);
      }
      default:
        throw new HttpError(
          ERROR_CODES.VALIDATION_INVALID_REQUEST,
          loc(`不支持的手机操控 RPC 方法：${method}`, `Unsupported phone control RPC method: ${method}`),
        );
    }
  }
}
