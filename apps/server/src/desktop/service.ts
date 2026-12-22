/**
 * 托盘与桌面生命周期服务端地基（关窗口隐藏到托盘、单实例、后台使命继续、干净退出、开机自启开关）。
 *
 * 分工边界：
 *  - 系统托盘 UI 本体（Tauri TrayIconBuilder / 菜单 / 图标 / CloseRequested 拦截）归 Astra。
 *  - 本服务只管持久化偏好、宿主挂载状态、窗口事件裁决、开机自启三平台后端与干净退出接线。
 *  - 诚实原则：托盘宿主尚未挂载时，effective_close_behavior 如实回报 "quit"，绝不虚报已在后台托盘运行。
 */
import { loc } from "@nexuscore/contracts";
import type { Store } from "../db.js";
import { localized } from "../locale.js";
import type { SecurityAudit } from "../security/audit.js";
import { EmergencyStop } from "../security/emergency-stop.js";
import { GlobalPause, type GlobalPauseState } from "./global-pause.js";
import {
  AutostartManager,
  type AutostartApplyResult,
  type AutostartManagerOptions,
  type AutostartPreference,
  type AutostartStatus,
} from "./autostart.js";

export type CloseBehavior = "hide_to_tray" | "quit";
export type DesktopWindowEvent = "close_requested" | "hidden_to_tray" | "restored" | "quit_requested";

const KV_KEY = "desktop.lifecycle";

interface StoredDesktopPrefs {
  close_behavior: CloseBehavior;
  autostart_enabled: boolean;
  start_minimized: boolean;
  autostart_executable: string | null;
  updated_at: string | null;
}

const DEFAULT_PREFS: StoredDesktopPrefs = {
  close_behavior: "hide_to_tray",
  autostart_enabled: false,
  start_minimized: false,
  autostart_executable: null,
  updated_at: null,
};

export interface TrayHostState {
  attached: boolean;
  tray_available: boolean;
  platform: string | null;
  version: string | null;
  pid: number | null;
  attached_at: string | null;
  last_event_at: string | null;
}

export interface DesktopActiveCounts {
  active_missions: number;
  active_wakes: number;
  active_turns: number;
  next_wake_at: string | null;
}

export interface DesktopLifecycleDeps {
  store: Store;
  audit?: SecurityAudit;
  instanceLockFile?: string | null;
  getActiveCounts?: () => DesktopActiveCounts;
  autostart?: AutostartManagerOptions;
  now?: () => string;
}

export class DesktopLifecycleService {
  private readonly store: Store;
  private readonly audit: SecurityAudit | undefined;
  private readonly instanceLockFile: string | null;
  private readonly getActiveCounts: () => DesktopActiveCounts;
  private readonly now: () => string;
  readonly autostart: AutostartManager;
  readonly globalPause: GlobalPause;

  private trayHost: TrayHostState = {
    attached: false,
    tray_available: false,
    platform: null,
    version: null,
    pid: null,
    attached_at: null,
    last_event_at: null,
  };
  private windowVisible = true;
  private shuttingDown = false;
  private quitHandler: (() => void) | null = null;

  constructor(deps: DesktopLifecycleDeps) {
    this.store = deps.store;
    this.audit = deps.audit;
    this.instanceLockFile = deps.instanceLockFile ?? null;
    this.now = deps.now ?? (() => new Date().toISOString());
    this.getActiveCounts =
      deps.getActiveCounts ??
      (() => ({ active_missions: 0, active_wakes: 0, active_turns: 0, next_wake_at: null }));
    this.autostart = new AutostartManager(deps.autostart);
    this.globalPause = new GlobalPause(deps.store, deps.audit, this.now);
  }

  globalPauseState(): GlobalPauseState & { in_flight_turns: number; emergency_stop_engaged: boolean } {
    const counts = this.getActiveCounts();
    return {
      ...this.globalPause.state(),
      in_flight_turns: counts.active_turns,
      emergency_stop_engaged: new EmergencyStop(this.store).engaged(),
    };
  }

  pauseAll(reason?: string | null): GlobalPauseState & {
    in_flight_turns: number;
    cancelled_turns: [];
    emergency_stop_engaged: boolean;
  } {
    const state = this.globalPause.pause({ by: "owner", reason: reason ?? null });
    const counts = this.getActiveCounts();
    return {
      ...state,
      in_flight_turns: counts.active_turns,
      cancelled_turns: [],
      emergency_stop_engaged: new EmergencyStop(this.store).engaged(),
    };
  }

  resumeAll(): GlobalPauseState & {
    in_flight_turns: number;
    emergency_stop_engaged: boolean;
  } {
    const state = this.globalPause.resume({ by: "owner" });
    const counts = this.getActiveCounts();
    return {
      ...state,
      in_flight_turns: counts.active_turns,
      emergency_stop_engaged: new EmergencyStop(this.store).engaged(),
    };
  }

  setQuitHandler(handler: () => void): void {
    this.quitHandler = handler;
    if (this.shuttingDown) {
      setImmediate(() => handler());
    }
  }

  private readPrefs(): StoredDesktopPrefs {
    const raw = this.store.getKv(KV_KEY);
    if (!raw) return { ...DEFAULT_PREFS };
    try {
      const parsed = JSON.parse(raw) as Partial<StoredDesktopPrefs>;
      const closeBehavior: CloseBehavior =
        parsed.close_behavior === "quit" || parsed.close_behavior === "hide_to_tray"
          ? parsed.close_behavior
          : DEFAULT_PREFS.close_behavior;
      return {
        close_behavior: closeBehavior,
        autostart_enabled: parsed.autostart_enabled === true,
        start_minimized: parsed.start_minimized === true,
        autostart_executable:
          typeof parsed.autostart_executable === "string" && parsed.autostart_executable.trim().length > 0
            ? parsed.autostart_executable.trim()
            : null,
        updated_at: typeof parsed.updated_at === "string" ? parsed.updated_at : null,
      };
    } catch {
      return { ...DEFAULT_PREFS };
    }
  }

  private writePrefs(next: StoredDesktopPrefs): StoredDesktopPrefs {
    const stamped = { ...next, updated_at: this.now() };
    this.store.setKv(KV_KEY, JSON.stringify(stamped), stamped.updated_at);
    return stamped;
  }

  private autostartPref(prefs: StoredDesktopPrefs): AutostartPreference {
    return {
      enabled: prefs.autostart_enabled,
      start_minimized: prefs.start_minimized,
      executable: prefs.autostart_executable,
    };
  }

  getAutostart(): AutostartStatus {
    return this.autostart.status(this.autostartPref(this.readPrefs()));
  }

  setAutostart(input: {
    enabled: boolean;
    executable?: string | null;
    start_minimized?: boolean;
  }): AutostartApplyResult {
    const prev = this.readPrefs();
    const startMinimized = input.start_minimized ?? prev.start_minimized;
    const explicitExe = input.executable !== undefined ? input.executable : prev.autostart_executable;
    const result = this.autostart.apply(input.enabled, {
      startMinimized,
      executable: explicitExe,
    });
    this.writePrefs({
      ...prev,
      autostart_enabled: input.enabled,
      start_minimized: startMinimized,
      autostart_executable: explicitExe ?? result.executable,
    });
    this.audit?.record({
      actor: "owner",
      action: input.enabled ? "desktop.autostart.enable" : "desktop.autostart.disable",
      objectKind: "autostart",
      objectId: result.backend,
      result: result.applied ? "executed" : "failed",
      authorization: "owner_setting",
      detail: {
        backend: result.backend,
        enabled: input.enabled,
        os_registered: result.os_registered,
        os_state: result.os_state,
        start_minimized: startMinimized,
        applied: result.applied,
      },
    });
    return result;
  }

  updatePrefs(patch: { close_behavior?: CloseBehavior; start_minimized?: boolean }): ReturnType<DesktopLifecycleService["state"]> {
    const prev = this.readPrefs();
    const next = this.writePrefs({
      ...prev,
      ...(patch.close_behavior !== undefined ? { close_behavior: patch.close_behavior } : {}),
      ...(patch.start_minimized !== undefined ? { start_minimized: patch.start_minimized } : {}),
    });
    this.audit?.record({
      actor: "owner",
      action: "desktop.lifecycle.update",
      objectKind: "desktop",
      objectId: "lifecycle",
      result: "executed",
      authorization: "owner_setting",
      detail: {
        close_behavior: next.close_behavior,
        start_minimized: next.start_minimized,
      },
    });
    return this.state();
  }

  attachTrayHost(input: {
    attached: boolean;
    tray_available?: boolean;
    platform?: string | null;
    version?: string | null;
    pid?: number | null;
  }): ReturnType<DesktopLifecycleService["state"]> {
    const ts = this.now();
    this.trayHost = input.attached
      ? {
          attached: true,
          tray_available: input.tray_available ?? true,
          platform: input.platform ?? process.platform,
          version: input.version ?? null,
          pid: typeof input.pid === "number" ? input.pid : null,
          attached_at: ts,
          last_event_at: ts,
        }
      : {
          attached: false,
          tray_available: false,
          platform: null,
          version: null,
          pid: null,
          attached_at: null,
          last_event_at: ts,
        };
    if (!input.attached) this.windowVisible = true;
    this.audit?.record({
      actor: "owner",
      action: input.attached ? "desktop.tray.attach" : "desktop.tray.detach",
      objectKind: "tray_host",
      objectId: this.trayHost.platform ?? "none",
      result: "info",
      authorization: "owner_desktop_host",
      detail: {
        attached: this.trayHost.attached,
        tray_available: this.trayHost.tray_available,
        pid: this.trayHost.pid,
      },
    });
    return this.state();
  }

  private effectiveCloseBehavior(prefs: StoredDesktopPrefs): CloseBehavior {
    const trayReady = this.trayHost.attached && this.trayHost.tray_available;
    return prefs.close_behavior === "hide_to_tray" && trayReady ? "hide_to_tray" : "quit";
  }

  handleWindowEvent(input: { event: DesktopWindowEvent; execute?: boolean; reason?: string }): Record<string, unknown> {
    const prefs = this.readPrefs();
    const effective = this.effectiveCloseBehavior(prefs);
    const counts = this.getActiveCounts();
    const ts = this.now();
    this.trayHost.last_event_at = ts;

    if (input.event === "close_requested") {
      const hide = effective === "hide_to_tray";
      return {
        event: input.event,
        action: effective,
        keep_background_running: hide,
        tray_attached: this.trayHost.attached && this.trayHost.tray_available,
        close_behavior_pref: prefs.close_behavior,
        single_instance: true,
        clean_shutdown: true,
        ...counts,
        reason: hide
          ? localized(loc(
              "托盘宿主已挂载且关闭策略为隐藏到托盘：隐藏主窗口，后台使命、团队与定时唤醒继续运行。",
              "Tray host is attached and close behavior is hide_to_tray: hide the window and keep missions, teams, and wakes running.",
            ))
          : localized(loc(
              prefs.close_behavior === "hide_to_tray"
                ? "托盘 UI 尚未挂载，当前关闭窗口将干净退出并停止活跃子进程，不会留孤儿。"
                : "关闭策略设为直接退出：将干净退出并停止活跃子进程，不会留孤儿。",
              prefs.close_behavior === "hide_to_tray"
                ? "Tray UI is not attached yet, so closing the window exits cleanly and stops active child processes with no orphans."
                : "Close behavior is set to quit: exiting cleanly and stopping active child processes with no orphans.",
            )),
      };
    }

    if (input.event === "hidden_to_tray") {
      const trayReady = this.trayHost.attached && this.trayHost.tray_available;
      if (trayReady) this.windowVisible = false;
      return {
        event: input.event,
        window_visible: this.windowVisible,
        tray_attached: trayReady,
        keep_background_running: trayReady,
        ...counts,
      };
    }

    if (input.event === "restored") {
      this.windowVisible = true;
      return {
        event: input.event,
        window_visible: true,
        tray_attached: this.trayHost.attached && this.trayHost.tray_available,
        ...counts,
      };
    }

    // quit_requested
    const shouldExecute = input.execute === true;
    if (shouldExecute) this.scheduleQuit(input.reason ?? "window_quit_requested");
    return {
      event: input.event,
      action: "quit",
      keep_background_running: false,
      clean_shutdown: true,
      shutting_down: shouldExecute || this.shuttingDown,
      ...counts,
    };
  }

  private scheduleQuit(reason: string): void {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    this.audit?.record({
      actor: "owner",
      action: "desktop.quit.request",
      objectKind: "desktop",
      objectId: "runtime",
      result: "info",
      authorization: "owner_quit",
      detail: { reason, has_handler: this.quitHandler !== null },
    });
    if (this.quitHandler) {
      const handler = this.quitHandler;
      setImmediate(() => handler());
    }
  }

  requestQuit(reason = "tray_menu_quit"): Record<string, unknown> {
    const counts = this.getActiveCounts();
    this.scheduleQuit(reason);
    return {
      ok: true,
      shutting_down: true,
      clean_shutdown: true,
      quit_handler_attached: this.quitHandler !== null,
      reason,
      ...counts,
    };
  }

  private warningText(prefs: StoredDesktopPrefs, effective: CloseBehavior, autostart: AutostartStatus): string {
    if (effective === "hide_to_tray") {
      return localized(loc(
        "系统托盘已就绪：关闭窗口会隐藏到托盘，使命、团队与定时唤醒在后台继续运行；点击托盘菜单「退出」将干净取消在跑子进程且不留孤儿。",
        "System tray is active: closing the window hides to tray while missions, teams, and scheduled wakes keep running. Use tray Quit to exit cleanly with no orphans.",
      ));
    }
    const autostartNoteZh = autostart.enabled
      ? (autostart.os_registered ? "开机自启已开启。" : "开机自启已设为开启但尚未落盘生效。")
      : "开机自启默认关闭。";
    const autostartNoteEn = autostart.enabled
      ? (autostart.os_registered ? "Autostart is enabled." : "Autostart is enabled in preferences but not yet applied to the OS.")
      : "Autostart is off by default.";
    if (prefs.close_behavior === "hide_to_tray" && (!this.trayHost.attached || !this.trayHost.tray_available)) {
      return localized(loc(
        this.trayHost.attached
          ? `托盘宿主已挂载但当前系统托盘不可用：当前关闭窗口仍会干净退出并停止使命、团队与定时唤醒，不留孤儿；重启后漏跑按策略只补一次并去重或跳过。${autostartNoteZh}`
          : `托盘后端地基已就绪（等待桌面托盘 UI 挂载）：当前关闭窗口仍会干净退出并停止使命、团队与定时唤醒，不留孤儿；重启后漏跑按策略只补一次并去重或跳过。${autostartNoteZh}`,
        this.trayHost.attached
          ? `Tray host is attached but system tray is unavailable: closing the window currently exits cleanly and stops missions, teams, and scheduled wakes with no orphans; missed wakes follow the misfire policy on reopen. ${autostartNoteEn}`
          : `Tray backend foundation is ready (awaiting desktop tray UI): closing the window currently exits cleanly and stops missions, teams, and scheduled wakes with no orphans; missed wakes follow the misfire policy on reopen. ${autostartNoteEn}`,
      ));
    }
    return localized(loc(
      `关闭策略为直接退出：关闭窗口将干净退出并停止使命、团队与定时唤醒，不留孤儿。${autostartNoteZh}`,
      `Close behavior is set to quit: closing the window exits cleanly and stops missions, teams, and scheduled wakes with no orphans. ${autostartNoteEn}`,
    ));
  }

  state(): Record<string, unknown> {
    const prefs = this.readPrefs();
    const effective = this.effectiveCloseBehavior(prefs);
    const autostart = this.autostart.status(this.autostartPref(prefs));
    const counts = this.getActiveCounts();
    const trayActive = this.trayHost.attached && this.trayHost.tray_available;
    return {
      tray_backend_ready: true,
      tray: trayActive,
      tray_status: trayActive ? "active" : "ready_backend_awaiting_ui",
      tray_host: { ...this.trayHost },
      close_behavior: prefs.close_behavior,
      effective_close_behavior: effective,
      window_visible: this.windowVisible,
      shutting_down: this.shuttingDown,
      single_instance: {
        enabled: true,
        lock_file: this.instanceLockFile,
      },
      clean_shutdown: true,
      background_service: false,
      autostart: autostart.enabled,
      autostart_status: autostart.os_registered
        ? "enabled"
        : autostart.enabled
          ? "configured_unapplied"
          : "disabled",
      autostart_detail: autostart,
      misfire_policy: "catchup_once_or_skip_with_dedupe",
      global_paused: this.globalPause.paused(),
      global_pause: this.globalPause.state(),
      ...counts,
      warning: this.warningText(prefs, effective, autostart),
    };
  }

  presenceOverlay(): Record<string, unknown> {
    const s = this.state();
    return {
      background_service: s["background_service"],
      tray: s["tray"],
      tray_backend_ready: s["tray_backend_ready"],
      tray_status: s["tray_status"],
      close_behavior: s["close_behavior"],
      effective_close_behavior: s["effective_close_behavior"],
      window_visible: s["window_visible"],
      single_instance: s["single_instance"],
      autostart: s["autostart"],
      autostart_status: s["autostart_status"],
      autostart_platform: s["autostart_detail"],
      clean_shutdown: s["clean_shutdown"],
      misfire_policy: s["misfire_policy"],
      global_paused: s["global_paused"],
      global_pause: s["global_pause"],
      warning: s["warning"],
    };
  }
}
