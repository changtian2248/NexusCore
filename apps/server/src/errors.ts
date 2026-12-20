import {
  ERROR_CODES,
  ERROR_HTTP_STATUS,
  type Availability,
  type ErrorCode,
  type ErrorEnvelope,
} from "@nexuscore/contracts";

export class HttpError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly hint: string | null;
  readonly details: Record<string, unknown>;

  constructor(
    code: ErrorCode,
    message: string,
    hint?: string | null,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "HttpError";
    this.code = code;
    const status = ERROR_HTTP_STATUS[code];
    if (status === null) {
      throw new Error(`${code} 没有对应的 HTTP 状态`);
    }
    this.status = status;
    this.hint = hint ?? null;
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
      return new HttpError(ERROR_CODES.HARNESS_NOT_INSTALLED, "执行器未安装", reason);
    case "blocked":
      return new HttpError(ERROR_CODES.HARNESS_BLOCKED, "执行器被封禁", reason);
    case "unsupported":
      return new HttpError(ERROR_CODES.HARNESS_NOT_SUPPORTED, "执行器不受支持", reason);
    default:
      // not_configured 以及理论上不该走到这里的可运行状态，都按未配置报并带上原因。
      return new HttpError(ERROR_CODES.HARNESS_NOT_LOGGED_IN, "执行器未配置或未登录", reason);
  }
}

/**
 * A1：没有配置真实执行器时，使命主控/记忆自动化就老实报这个，
 * 不许静默退回 mock 跑一遍模拟规划还让用户以为是真的。
 */
export function executorNotConfiguredError(feature: string): HttpError {
  return new HttpError(
    ERROR_CODES.HARNESS_NOT_LOGGED_IN,
    `${feature}未配置执行器`,
    "先在设置里安装并登录一个真实执行器，再给这个功能指定执行器；模拟执行器不会被当成默认值",
  );
}
