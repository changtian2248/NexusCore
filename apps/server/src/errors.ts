import {
  ERROR_CODES,
  ERROR_HTTP_STATUS,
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

export function unavailableError(
  availability: "not_installed" | "not_configured" | "blocked" | "unsupported",
  reason: string | null,
): HttpError {
  switch (availability) {
    case "not_installed":
      return new HttpError(ERROR_CODES.HARNESS_NOT_INSTALLED, "执行器未安装", reason);
    case "not_configured":
      return new HttpError(ERROR_CODES.HARNESS_NOT_LOGGED_IN, "执行器未登录", reason);
    case "blocked":
      return new HttpError(ERROR_CODES.HARNESS_BLOCKED, "执行器被封禁", reason);
    case "unsupported":
      return new HttpError(ERROR_CODES.HARNESS_NOT_SUPPORTED, "执行器不受支持", reason);
  }
}
