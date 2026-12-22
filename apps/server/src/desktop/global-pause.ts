/**
 * 可恢复的全局暂停（托盘菜单「暂停全部 / 恢复全部」与设置页共用）。
 *
 * 与 C6 紧急停止（EmergencyStop）严格区分：
 *  - 紧急停止会立刻取消所有在跑轮次（破坏性），用于止损与排障；
 *  - 全局暂停**不取消**任何正在执行的轮次，允许在跑轮次自然完成；只暂停新增后台动作：
 *    团队 worker 派单/唤醒、使命 worker 调度、定时唤醒触发、记忆自动化/AutoDream、
 *    额度冷却自动续跑，以及会话排队消息的自动排空。
 *  - 显式人工交互发消息、审批、紧急停止、安装与备份不受影响。
 *
 * 状态落在 app_kv，重启服务端后保持暂停直到用户主动恢复，避免重启意外恢复后台开销。
 * 记录损坏时按安全方向（paused: true）失败关闭。
 */
import { loc } from "@nexuscore/contracts";
import type { Store } from "../db.js";
import { localized } from "../locale.js";
import type { SecurityAudit } from "../security/audit.js";

export const GLOBAL_PAUSE_KV_KEY = "runtime.global_pause";

export const GLOBAL_PAUSE_SCOPE = {
  paused_scopes: [
    "team_worker",
    "mission_worker",
    "scheduled_wakes",
    "memory_automation",
    "quota_auto_resume",
    "queued_turns",
  ],
  unaffected_scopes: [
    "in_flight_turns",
    "interactive_post_message",
    "approvals",
    "emergency_stop",
    "install_and_backup",
  ],
} as const;

export interface GlobalPauseRecord {
  paused: boolean;
  paused_at: string | null;
  paused_by: string | null;
  reason: string | null;
  resumed_at: string | null;
  resumed_by: string | null;
}

export interface GlobalPauseState extends GlobalPauseRecord {
  reversible: true;
  cancels_running_turns: false;
  scope: typeof GLOBAL_PAUSE_SCOPE;
  note: string;
}

const IDLE: GlobalPauseRecord = {
  paused: false,
  paused_at: null,
  paused_by: null,
  reason: null,
  resumed_at: null,
  resumed_by: null,
};

export class GlobalPause {
  constructor(
    private readonly store: Store,
    private readonly audit?: SecurityAudit,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

  private readRecord(): GlobalPauseRecord {
    const raw = this.store.getKv(GLOBAL_PAUSE_KV_KEY);
    if (raw === undefined) return { ...IDLE };
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (
        parsed === null ||
        typeof parsed !== "object" ||
        Array.isArray(parsed) ||
        typeof (parsed as Record<string, unknown>)["paused"] !== "boolean"
      ) {
        return { ...IDLE, paused: true, reason: "global pause record invalid" };
      }
      const rec = parsed as Partial<GlobalPauseRecord>;
      return {
        paused: rec.paused === true,
        paused_at: typeof rec.paused_at === "string" ? rec.paused_at : null,
        paused_by: typeof rec.paused_by === "string" ? rec.paused_by : null,
        reason: typeof rec.reason === "string" ? rec.reason : null,
        resumed_at: typeof rec.resumed_at === "string" ? rec.resumed_at : null,
        resumed_by: typeof rec.resumed_by === "string" ? rec.resumed_by : null,
      };
    } catch {
      return { ...IDLE, paused: true, reason: "global pause record unreadable" };
    }
  }

  private decorate(record: GlobalPauseRecord): GlobalPauseState {
    const note = record.paused
      ? localized(loc(
          "已全局暂停：团队/使命/定时唤醒/记忆自动化/额度自动续跑与会话排队自动发车已冻结；在跑轮次不会被取消，会自然完成。显式手动发消息、审批、紧急停止、安装与备份不受影响。",
          "Globally paused: team worker, mission worker, scheduled wakes, memory automation, quota auto-resume, and queued auto-drain are held. In-flight turns are NOT cancelled and will finish naturally. Interactive sends, approvals, emergency stop, install, and backup remain unaffected.",
        ))
      : localized(loc(
          "后台调度正常运行。开启全局暂停后可随时恢复，不会取消正在运行的轮次；与紧急停止（会取消在跑轮次）相互独立。",
          "Background scheduling is running. Global pause is reversible and does not cancel in-flight turns; it is separate from emergency stop (which cancels running turns).",
        ));
    return {
      ...record,
      reversible: true,
      cancels_running_turns: false,
      scope: GLOBAL_PAUSE_SCOPE,
      note,
    };
  }

  state(): GlobalPauseState {
    return this.decorate(this.readRecord());
  }

  paused(): boolean {
    return this.readRecord().paused;
  }

  pause(input: { by?: string; reason?: string | null } = {}): GlobalPauseState {
    const by = input.by ?? "owner";
    const at = this.now();
    const prev = this.readRecord();
    const reason =
      typeof input.reason === "string" && input.reason.trim().length > 0
        ? input.reason.trim().slice(0, 500)
        : prev.paused
          ? prev.reason
          : null;
    const next: GlobalPauseRecord = {
      paused: true,
      paused_at: prev.paused && prev.paused_at ? prev.paused_at : at,
      paused_by: prev.paused && prev.paused_by ? prev.paused_by : by,
      reason,
      resumed_at: null,
      resumed_by: null,
    };
    this.store.setKv(GLOBAL_PAUSE_KV_KEY, JSON.stringify(next), at);
    this.audit?.record({
      actor: by,
      action: "runtime.global_pause",
      objectKind: "runtime",
      objectId: "global_pause",
      result: "executed",
      authorization: "owner",
      detail: { reason, already_paused: prev.paused, cancels_running_turns: false },
    });
    return this.decorate(next);
  }

  resume(input: { by?: string } = {}): GlobalPauseState {
    const by = input.by ?? "owner";
    const at = this.now();
    const prev = this.readRecord();
    const next: GlobalPauseRecord = {
      ...prev,
      paused: false,
      resumed_at: at,
      resumed_by: by,
    };
    this.store.setKv(GLOBAL_PAUSE_KV_KEY, JSON.stringify(next), at);
    this.audit?.record({
      actor: by,
      action: "runtime.global_resume",
      objectKind: "runtime",
      objectId: "global_pause",
      result: "executed",
      authorization: "owner",
      detail: { was_paused: prev.paused, paused_at: prev.paused_at },
    });
    return this.decorate(next);
  }
}
