/** 托盘与开机自启后端路由（全为 owner 面，UI 本体归 Astra）。 */
import type { FastifyInstance } from "fastify";
import { ERROR_CODES, loc } from "@nexuscore/contracts";
import { HttpError } from "../errors.js";
import { AutostartValidationError } from "./autostart.js";
import type { CloseBehavior, DesktopLifecycleService, DesktopWindowEvent } from "./service.js";

const VALID_CLOSE: ReadonlySet<string> = new Set(["hide_to_tray", "quit"]);
const VALID_EVENTS: ReadonlySet<string> = new Set(["close_requested", "hidden_to_tray", "restored", "quit_requested"]);

export function registerDesktopLifecycleRoutes(app: FastifyInstance, desktop: DesktopLifecycleService): void {
  app.get("/api/v1/runtime/desktop", async () => desktop.state());

  app.patch("/api/v1/runtime/desktop", async (request) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const patch: { close_behavior?: CloseBehavior; start_minimized?: boolean } = {};
    if (body["close_behavior"] !== undefined) {
      if (typeof body["close_behavior"] !== "string" || !VALID_CLOSE.has(body["close_behavior"])) {
        throw new HttpError(
          ERROR_CODES.VALIDATION_INVALID_REQUEST,
          loc(`非法的 close_behavior: ${String(body["close_behavior"])}`, `Invalid close_behavior: ${String(body["close_behavior"])}`),
          loc("仅支持 hide_to_tray 或 quit", "Only hide_to_tray or quit is supported"),
        );
      }
      patch.close_behavior = body["close_behavior"] as CloseBehavior;
    }
    if (body["start_minimized"] !== undefined) {
      if (typeof body["start_minimized"] !== "boolean") {
        throw new HttpError(
          ERROR_CODES.VALIDATION_INVALID_REQUEST,
          loc("start_minimized 必须是布尔值", "start_minimized must be a boolean"),
        );
      }
      patch.start_minimized = body["start_minimized"];
    }
    return desktop.updatePrefs(patch);
  });

  app.get("/api/v1/runtime/autostart", async () => desktop.getAutostart());

  app.put("/api/v1/runtime/autostart", async (request) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    if (typeof body["enabled"] !== "boolean") {
      throw new HttpError(
        ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc("enabled 必须是布尔值", "enabled must be a boolean"),
      );
    }
    if (body["start_minimized"] !== undefined && typeof body["start_minimized"] !== "boolean") {
      throw new HttpError(
        ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc("start_minimized 必须是布尔值", "start_minimized must be a boolean"),
      );
    }
    if (body["executable"] !== undefined && body["executable"] !== null && typeof body["executable"] !== "string") {
      throw new HttpError(
        ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc("executable 必须是字符串或 null", "executable must be a string or null"),
      );
    }
    const startMinimized = typeof body["start_minimized"] === "boolean" ? body["start_minimized"] : undefined;
    const executable =
      body["executable"] === null
        ? null
        : typeof body["executable"] === "string"
          ? body["executable"]
          : undefined;
    try {
      return desktop.setAutostart({
        enabled: body["enabled"],
        ...(startMinimized !== undefined ? { start_minimized: startMinimized } : {}),
        ...(executable !== undefined ? { executable } : {}),
      });
    } catch (error) {
      if (error instanceof AutostartValidationError) {
        throw new HttpError(
          ERROR_CODES.VALIDATION_INVALID_REQUEST,
          loc(`非法的自启参数：${error.message}`, `Invalid autostart parameter: ${error.message}`),
          loc("检查可执行文件路径（不能含换行、NUL 或非法引号）", "Check the executable path (no newlines, NUL, or invalid quotes)"),
        );
      }
      throw error;
    }
  });

  app.post("/api/v1/runtime/tray/attach", async (request) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    if (typeof body["attached"] !== "boolean") {
      throw new HttpError(
        ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc("attached 必须是布尔值", "attached must be a boolean"),
      );
    }
    if (body["pid"] !== undefined && (typeof body["pid"] !== "number" || !Number.isInteger(body["pid"]) || body["pid"] <= 0)) {
      throw new HttpError(
        ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc("pid 必须是正整数", "pid must be a positive integer"),
      );
    }
    return desktop.attachTrayHost({
      attached: body["attached"],
      ...(typeof body["tray_available"] === "boolean" ? { tray_available: body["tray_available"] } : {}),
      ...(typeof body["platform"] === "string" ? { platform: body["platform"] } : {}),
      ...(typeof body["version"] === "string" ? { version: body["version"] } : {}),
      ...(typeof body["pid"] === "number" ? { pid: body["pid"] } : {}),
    });
  });

  app.post("/api/v1/runtime/window-event", async (request) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const rawEvent = body["event"];
    if (typeof rawEvent !== "string" || !VALID_EVENTS.has(rawEvent)) {
      throw new HttpError(
        ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc(`非法的窗口事件: ${String(rawEvent ?? "")}`, `Invalid window event: ${String(rawEvent ?? "")}`),
        loc("仅支持 close_requested/hidden_to_tray/restored/quit_requested", "Use close_requested, hidden_to_tray, restored, or quit_requested"),
      );
    }
    return desktop.handleWindowEvent({
      event: rawEvent as DesktopWindowEvent,
      ...(typeof body["execute"] === "boolean" ? { execute: body["execute"] } : {}),
      ...(typeof body["reason"] === "string" ? { reason: body["reason"] } : {}),
    });
  });

  app.post("/api/v1/runtime/quit", async (request) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const reason = typeof body["reason"] === "string" && body["reason"].trim().length > 0
      ? body["reason"].trim()
      : "tray_menu_quit";
    return desktop.requestQuit(reason);
  });

  app.get("/api/v1/runtime/pause", async () => desktop.globalPauseState());

  app.post("/api/v1/runtime/pause", async (request) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    if (body["reason"] !== undefined && body["reason"] !== null && typeof body["reason"] !== "string") {
      throw new HttpError(
        ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc("reason 必须是字符串或 null", "reason must be a string or null"),
      );
    }
    const reason = typeof body["reason"] === "string" ? body["reason"] : null;
    return desktop.pauseAll(reason);
  });

  app.post("/api/v1/runtime/resume", async () => desktop.resumeAll());
}
