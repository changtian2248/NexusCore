import {
  ERROR_CODES,
  ERROR_HTTP_STATUS,
  type Availability,
  type ErrorCode,
  loc,
  type ErrorEnvelope,
  type LocalizedText,
} from "@nexuscore/contracts";
import { localized } from "./locale.js";

export class HttpError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly hint: string | null;
  readonly details: Record<string, unknown>;

  constructor(
    code: ErrorCode,
    message: string | LocalizedText,
    hint?: string | LocalizedText | null,
    details?: Record<string, unknown>,
  ) {
    // 构造时就按这次请求的语言定下来：下游拿到的永远是字符串，
    // 信封、日志、落库的轮次错误都不用再知道语言这回事。
    super(localized(message));
    this.name = "HttpError";
    this.code = code;
    const status = ERROR_HTTP_STATUS[code];
    if (status === null) {
      throw new Error(`${code} 没有对应的 HTTP 状态`);
    }
    this.status = status;
    this.hint = hint === undefined || hint === null ? null : localized(hint);
    this.details = details ?? {};
  }

  toEnvelope(): ErrorEnvelope {
    return {
      error: {
        code: this.code,
        message: this.message,
        hint: this.hint,
        details: this.details,
      },
    };
  }
}

export function unavailableError(availability: Availability, reason: string | null): HttpError {
  switch (availability) {
    case "not_installed":
      return new HttpError(ERROR_CODES.HARNESS_NOT_INSTALLED, loc("执行器未安装", "The executor isn't installed"), reason);
    case "blocked":
      return new HttpError(ERROR_CODES.HARNESS_BLOCKED, loc("执行器被封禁", "The executor is blocked"), reason);
    case "unsupported":
      return new HttpError(ERROR_CODES.HARNESS_NOT_SUPPORTED, loc("执行器不受支持", "The executor isn't supported"), reason);
    default:
      // not_configured 以及理论上不该走到这里的可运行状态，都按未配置报并带上原因。
      return new HttpError(ERROR_CODES.HARNESS_NOT_LOGGED_IN, loc("执行器未配置或未登录", "The executor isn't configured or logged in"), reason);
  }
}

/**
 * A1：没有配置真实执行器时，使命主控/记忆自动化就老实报这个，
 * 不许静默退回 mock 跑一遍模拟规划还让用户以为是真的。
 */
export function executorNotConfiguredError(feature: string | LocalizedText): HttpError {
  const name = localized(feature);
  return new HttpError(
    ERROR_CODES.HARNESS_NOT_LOGGED_IN,
    loc(`${name}未配置执行器`, `${name} has no executor configured`),
    loc("先在设置里安装并登录一个真实执行器，再给这个功能指定执行器；模拟执行器不会被当成默认值", "Install a real executor in Settings and log in, then assign an executor to this feature; the simulated executor won't be used as a default"),
  );
}
