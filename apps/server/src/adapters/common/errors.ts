/**
 * A9 错误分类：七家共用一套判据，别再拿 HARNESS_EXEC_FAILED 装全部。
 *
 * 判据来自 A2 的真实探针（docs/evidence/a2-probes/ERROR_TAXONOMY.md），
 * 认证那半边复用 A6 的 classifyAuthFailure（它的回归测试直接读探针
 * 样本）。这里补齐探针里的其余形态：坏旗、会话不存在、安装坏了、
 * 被杀、没终局事件。限流/额度/封禁/模型撤销零成本测不到，判据按
 * HTTP 状态和常见文本写，evidence 如实标 pending_real_call，不冒充。
 *
 * 每类带处置语义，团队重试和断路器都靠它，不许各处再写一份码表：
 * - retry：普通瞬时失败，退避后可重试
 * - wait_reset：限流/额度，等窗口重置，重试同一成员没用
 * - user_action：要青柠动手（登录、换 Key、换模型），自动重试只烧时间
 * - our_bug：坏旗/协议对不上，是 NexusCore 的问题，提示别甩锅给用户
 */
import { ERROR_CODES, NxcError, type HarnessErrorClass } from "@nexuscore/contracts";
import { classifyAuthFailure } from "../../auth/classify.js";
import { redactText } from "../../tool-bridge/redact.js";
import { loc, type LocalizedText } from "@nexuscore/contracts";
import { localized } from "../../locale.js";

export type ErrorDisposition = "retry" | "wait_reset" | "user_action" | "our_bug";

export interface ClassifiedFailure {
  class: HarnessErrorClass;
  code: string;
  disposition: ErrorDisposition;
  retryable: boolean;
  /** 这类失败该不该喂断路器（连续出现就停派）。 */
  circuit: boolean;
  next_step: string;
  basis: "structured_event" | "exit_code" | "stderr_text" | "http_status" | "signal" | "preflight_stat";
  evidence: "probed" | "official_docs" | "pending_real_call";
  /** 429 的 Retry-After（毫秒），文本里真给了才有，不编。 */
  retry_after_ms: number | null;
}

const CODE_OF: Record<HarnessErrorClass, string> = {
  not_installed: ERROR_CODES.HARNESS_NOT_INSTALLED,
  bad_cwd: ERROR_CODES.HARNESS_BAD_WORKSPACE,
  usage_error: ERROR_CODES.HARNESS_USAGE_ERROR,
  not_logged_in: ERROR_CODES.HARNESS_NOT_LOGGED_IN,
  auth_rejected: ERROR_CODES.HARNESS_AUTH_REJECTED,
  auth_expired: ERROR_CODES.HARNESS_AUTH_EXPIRED,
  rate_limited: ERROR_CODES.HARNESS_RATE_LIMITED,
  quota_exhausted: ERROR_CODES.HARNESS_QUOTA_EXHAUSTED,
  banned: ERROR_CODES.HARNESS_BLOCKED,
  model_revoked: ERROR_CODES.HARNESS_MODEL_REVOKED,
  network: ERROR_CODES.HARNESS_NETWORK,
  session_not_found: ERROR_CODES.HARNESS_SESSION_NOT_FOUND,
  runtime_broken: ERROR_CODES.HARNESS_RUNTIME_BROKEN,
  killed: ERROR_CODES.HARNESS_KILLED,
  timeout: ERROR_CODES.HARNESS_TIMEOUT,
  no_terminal_event: ERROR_CODES.HARNESS_PROTOCOL_MISMATCH,
  protocol_error: ERROR_CODES.HARNESS_PROTOCOL_MISMATCH,
  unknown: ERROR_CODES.HARNESS_EXEC_FAILED,
};

const DISPOSITION: Record<HarnessErrorClass, ErrorDisposition> = {
  not_installed: "user_action",
  bad_cwd: "user_action",
  usage_error: "our_bug",
  not_logged_in: "user_action",
  auth_rejected: "user_action",
  auth_expired: "user_action",
  rate_limited: "wait_reset",
  quota_exhausted: "wait_reset",
  banned: "user_action",
  model_revoked: "user_action",
  network: "retry",
  session_not_found: "retry",
  runtime_broken: "user_action",
  killed: "retry",
  timeout: "retry",
  no_terminal_event: "our_bug",
  protocol_error: "our_bug",
  unknown: "retry",
};

const NEXT: Record<HarnessErrorClass, LocalizedText> = {
  not_installed: loc("这个执行器没装好或入口不存在，去设置里安装或重新探测", "This executor isn't installed properly or its entry point doesn't exist. Install it or re-probe in Settings"),
  bad_cwd: loc("工作目录不存在，检查会话的工作区路径", "The working directory doesn't exist. Check the session's workspace path"),
  usage_error: loc("NexusCore 传给执行器的参数它不认，这是适配器的问题；诊断里有原始报错", "The executor doesn't recognize the arguments NexusCore passed it, which is an adapter problem; diagnostics hold the raw error"),
  not_logged_in: loc("在设置里给这个实例点「官方登录」，或者导入已有的原生配置", "Use “official sign-in” for this instance in Settings, or import an existing native configuration"),
  auth_rejected: loc("凭据被上游拒了。检查 Key 是不是填错或已撤销，替换后下一轮生效", "The upstream refused the credential. Check whether the key is wrong or revoked; a replacement takes effect next turn"),
  auth_expired: loc("登录过期了，重新走一次官方登录；自动重试没用", "The sign-in expired. Run the official sign-in again; automatic retries won't help"),
  rate_limited: loc("被限流了。断路器会暂停派单并到点探测，也可以降低并发", "Rate limited. The circuit breaker pauses dispatch and probes when the time comes; lowering concurrency helps too"),
  quota_exhausted: loc("额度用完了。等窗口重置、换账号，或在预算里调整", "The quota is used up. Wait for the window to reset, switch accounts, or adjust the budget"),
  banned: loc("账号可能被限制。换账号，或者去官方渠道申诉；重试没用", "The account may be restricted. Switch accounts or appeal through official channels; retrying won't help"),
  model_revoked: loc("这个模型上游不给了，换一个模型", "The upstream doesn't offer this model any more. Pick another model"),
  network: loc("网络不通。检查代理和 Base URL，退避后可以重试", "The network isn't getting through. Check the proxy and the Base URL; retrying after backoff is fine"),
  session_not_found: loc("原生会话不在了。新建会话，或者清掉续接 ID 再发", "The native session is gone. Create a new session, or clear the resume id and send again"),
  runtime_broken: loc("执行器的安装坏了（比如原生绑定缺失），在设置里重装这个槽位", "The executor's install is broken (missing native bindings, say). Reinstall this slot in Settings"),
  killed: loc("执行器进程被信号杀掉了。可以重试；反复出现就查系统内存和杀毒软件", "A signal killed the executor process. Retrying is fine; if it keeps happening, check system memory and antivirus software"),
  timeout: loc("这一轮超过了总时限。长任务可以调大时限，或者把任务拆小", "This turn exceeded the overall limit. Long tasks can raise the limit, or split the work smaller"),
  no_terminal_event: loc("执行器结束了但没给出终局事件，协议可能变了；诊断里有原始输出摘要", "The executor ended without a terminal event, so the protocol may have changed; diagnostics hold a raw output summary"),
  protocol_error: loc("执行器的输出和适配器认的协议对不上；诊断里有原始输出摘要", "The executor's output doesn't match the protocol the adapter knows; diagnostics hold a raw output summary"),
  unknown: loc("没认出这个失败形态，原始输出在诊断里", "This failure shape wasn't recognized; the raw output is in diagnostics"),
};

export function classified(
  cls: HarnessErrorClass,
  basis: ClassifiedFailure["basis"],
  evidence: ClassifiedFailure["evidence"] = "probed",
  retryAfterMs: number | null = null,
): ClassifiedFailure {
  const disposition = DISPOSITION[cls];
  return {
    class: cls,
    code: CODE_OF[cls],
    disposition,
    // 可重试白名单：只有 retry 类。wait_reset 靠断路器冷却放行，
    // user_action / our_bug 重试一百次也是同一个结果。
    retryable: disposition === "retry",
    circuit: ["rate_limited", "quota_exhausted", "auth_rejected", "auth_expired", "not_logged_in", "banned", "network", "model_revoked"].includes(cls),
    next_step: localized(NEXT[cls]),
    basis,
    evidence,
    retry_after_ms: retryAfterMs,
  };
}

/** 错误码 → 类。团队 worker 只有 turn.error 的码时靠它判重试。 */
const CLASS_OF_CODE = new Map<string, HarnessErrorClass>();
for (const [cls, code] of Object.entries(CODE_OF)) {
  if (!CLASS_OF_CODE.has(code)) CLASS_OF_CODE.set(code, cls as HarnessErrorClass);
}
CLASS_OF_CODE.set(ERROR_CODES.HARNESS_PROTOCOL_MISMATCH, "protocol_error");

export function classOfCode(code: string): HarnessErrorClass | null {
  return CLASS_OF_CODE.get(code) ?? null;
}

/** 重试白名单（REL-06）：认不出的码按旧行为可重试，认得出的按处置语义。 */
export function isRetryableCode(code: string): boolean {
  const cls = classOfCode(code);
  if (cls === null) {
    return ![
      ERROR_CODES.HARNESS_NOT_SUPPORTED,
      ERROR_CODES.ADAPTER_INCOMPATIBLE,
      ERROR_CODES.HARNESS_CIRCUIT_OPEN,
      ERROR_CODES.BUDGET_EXCEEDED,
    ].includes(code as never);
  }
  return DISPOSITION[cls] === "retry";
}

/**
 * 实例/供应商没设「重试次数」时的默认值：首发之外再试两次。
 * 设了就按设的（0 = 不自动重试，上限在契约里是 10）。
 */
export const DEFAULT_RUN_RETRIES = 2;

export function runRetriesOf(configured: number | null | undefined): number {
  if (configured === null || configured === undefined || !Number.isFinite(configured)) {
    return DEFAULT_RUN_RETRIES;
  }
  return Math.max(0, Math.min(10, Math.trunc(configured)));
}

/**
 * 一次失败之后该怎么办（断路器同一套分类，不许调用方再写一份码表）：
 *
 * - retry：网络/被杀/超时/原生会话找不到/没认出的执行失败。退避后
 *   再试，次数由实例「重试次数」封顶。
 * - wait_reset：限流/额度/断路器冷却中。等窗口或冷却到点再派，
 *   不吃重试次数——额度没重置之前试几次都一样，重置之后不该因为
 *   次数早被吃光而永远停着。节奏由 Retry-After 和断路器冷却管。
 * - stop：要人动手（登录、换 Key、换模型、装好执行器）、我们自己的
 *   协议 bug、预算硬上限。自动重试只烧时间，停下来把人喊来。
 *
 * 优先认轮次错误里存下的 error_class / disposition（适配器分类时
 * 证据最全），只有码时才回查码表；码也认不出的按旧行为当瞬时失败。
 */
export type RetryAction = "retry" | "wait_reset" | "stop";

export interface RetryVerdict {
  action: RetryAction;
  error_class: HarnessErrorClass | null;
  disposition: ErrorDisposition | null;
}

const DISPOSITIONS = new Set<string>(["retry", "wait_reset", "user_action", "our_bug"]);

export function retryActionOf(error: {
  code: string;
  error_class?: string | null | undefined;
  disposition?: string | null | undefined;
}): RetryVerdict {
  if (error.code === ERROR_CODES.HARNESS_CIRCUIT_OPEN) {
    return { action: "wait_reset", error_class: null, disposition: "wait_reset" };
  }
  if (
    [
      ERROR_CODES.HARNESS_NOT_SUPPORTED,
      ERROR_CODES.ADAPTER_INCOMPATIBLE,
      ERROR_CODES.BUDGET_EXCEEDED,
    ].includes(error.code as never)
  ) {
    return { action: "stop", error_class: null, disposition: null };
  }
  const cls =
    error.error_class && Object.hasOwn(DISPOSITION, error.error_class)
      ? (error.error_class as HarnessErrorClass)
      : classOfCode(error.code);
  const disposition =
    error.disposition && DISPOSITIONS.has(error.disposition)
      ? (error.disposition as ErrorDisposition)
      : cls !== null
        ? DISPOSITION[cls]
        : null;
  if (disposition === null) return { action: "retry", error_class: cls, disposition };
  return {
    action: disposition === "retry" ? "retry" : disposition === "wait_reset" ? "wait_reset" : "stop",
    error_class: cls,
    disposition,
  };
}

/**
 * 第 failures 次失败之后等多久：指数退避封顶，上游给了 Retry-After
 * 就至少等那么久（它比我们的猜测准）。base 为 0（测试）时不退避，
 * 但 Retry-After 照样算——那是上游明说的时间，不是节奏偏好。
 */
export function backoffMsOf(
  failures: number,
  baseMs: number,
  maxMs: number,
  retryAfterMs?: number | null | undefined,
): number {
  const grown = baseMs <= 0 ? 0 : Math.min(maxMs, baseMs * 2 ** Math.max(0, failures - 1));
  return Math.max(grown, retryAfterMs ?? 0);
}

export interface FailureEvidence {
  harness: string;
  exit_code: number | null;
  signal?: string | null;
  stdout: string;
  stderr: string;
  /** 结构化事件里已经拿到的消息（result.error、final.reason 等）。 */
  message?: string;
  /** 结构化机器码（dsh MISSING_CREDENTIAL / TRANSPORT、mcode error.code）。 */
  structured_code?: string | null;
  http_status?: number | null;
  timed_out?: boolean;
}

function retryAfterOf(text: string): number | null {
  const seconds = /retry[-_ ]?after["']?\s*[:=]\s*"?(\d+(?:\.\d+)?)/i.exec(text);
  if (seconds) return Math.round(Number(seconds[1]) * 1000);
  const inSeconds = /(?:retry|try again) in (\d+(?:\.\d+)?)\s*(?:s\b|seconds?)/i.exec(text);
  if (inSeconds) return Math.round(Number(inSeconds[1]) * 1000);
  const inMinutes = /(?:retry|try again) in (\d+(?:\.\d+)?)\s*(?:m\b|minutes?)/i.exec(text);
  if (inMinutes) return Math.round(Number(inMinutes[1]) * 60_000);
  return null;
}

/**
 * 一次失败的全部证据 → 分类。顺序有讲究：结构化机器码 > 信号/超时 >
 * 认证分类器（HTTP 状态在里面）> 逐家文本形态 > unknown。
 */
export function classifyFailure(raw: FailureEvidence): ClassifiedFailure {
  const text = `${raw.message ?? ""}\n${raw.stdout}\n${raw.stderr}`;
  const retryAfter = retryAfterOf(text);

  if (raw.timed_out) return classified("timeout", "signal");
  const structured = (raw.structured_code ?? "").toUpperCase();
  if (structured === "MISSING_CREDENTIAL") return classified("not_logged_in", "structured_event");
  if (structured === "TRANSPORT") return classified("network", "structured_event");
  if (/RATE_LIMIT|TOO_MANY_REQUESTS/.test(structured)) return classified("rate_limited", "structured_event", "pending_real_call", retryAfter);
  if (/QUOTA|INSUFFICIENT|BILLING/.test(structured)) return classified("quota_exhausted", "structured_event", "pending_real_call", retryAfter);
  if (/MODEL.*(NOT_FOUND|REVOKED|UNAVAILABLE)/.test(structured)) return classified("model_revoked", "structured_event", "pending_real_call");
  if (structured === "INTERACTION_NOT_AVAILABLE") return classified("unknown", "structured_event");

  if (raw.signal) return classified("killed", "signal");

  // 会话不存在要在认证之前判：Claude 的 resume 失败文本里也带
  // error_during_execution，先认认证会误判。
  if (
    /No conversation found with session ID|no rollout found for thread id|unknown session|session (?:not found|does not exist)|session "[^"]*" does not exist|conversation (?:not found|does not exist)/i.test(text)
  ) {
    return classified("session_not_found", "stderr_text");
  }

  // 安装坏了：mcode 缺原生绑定（退出码 4 + bindings 清单）、Hermes 换
  // home 后 ModuleNotFoundError。这两条都是 A2 实测。
  if (/better-sqlite3|Could not locate the bindings file|ModuleNotFoundError|Cannot find module|ERR_MODULE_NOT_FOUND|native binding/i.test(text)) {
    return classified("runtime_broken", "stderr_text");
  }
  if (raw.harness === "mcode" && raw.exit_code === 4) return classified("runtime_broken", "exit_code");

  // 坏旗/坏枚举是我们的 bug。mcode 退出码 1=未知选项、2=用法；
  // agy/codex/hermes 的 argparse/clap 是 2，但 Hermes -z 无供应商也退 2，
  // 所以 hermes 只认文本。cc-haha 坏 effort 是硬错误（官方只警告）。
  if (raw.harness === "mcode" && (raw.exit_code === 1 || raw.exit_code === 2)) {
    return classified("usage_error", "exit_code");
  }
  if (
    /unknown option|unknown flag|flags provided but not defined|unrecognized arguments|invalid value .* for|argument .* is invalid|option '--[a-z-]+' argument|error: unexpected argument|missing mode argument|unknown preset|a task is required/i.test(text)
  ) {
    return classified("usage_error", "stderr_text");
  }
  if ((raw.harness === "antigravity" || raw.harness === "codex") && raw.exit_code === 2) {
    return classified("usage_error", "exit_code");
  }

  const auth = classifyAuthFailure({
    harness: raw.harness,
    exit_code: raw.exit_code,
    stdout: `${raw.message ?? ""}\n${raw.stdout}`,
    stderr: raw.stderr,
    http_status:
      raw.http_status ??
      (() => {
        const m = /\b(?:status|HTTP|code)[:= ]+(401|403|404|429|5\d\d)\b/i.exec(text);
        return m ? Number(m[1]) : null;
      })(),
  });
  if (auth.class !== "unknown") {
    return classified(auth.class, auth.basis, auth.evidence, retryAfter);
  }

  // 额度/限流的纯文本形态（没带 HTTP 状态时）。待真实调用，不冒充探针。
  if (/quota (?:exhausted|exceeded)|insufficient (?:quota|balance|credits)|额度(?:用完|耗尽|不足)|余额不足|usage limit reached/i.test(text)) {
    return classified("quota_exhausted", "stderr_text", "pending_real_call", retryAfter);
  }
  if (/rate.?limit|too many requests|overloaded/i.test(text)) {
    return classified("rate_limited", "stderr_text", "pending_real_call", retryAfter);
  }
  if (/model .* (?:not found|is not available|has been deprecated|does not exist)/i.test(text)) {
    return classified("model_revoked", "stderr_text", "pending_real_call");
  }
  if (/EPROTO|Unable to connect to API|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|network (?:error|unreachable)|fetch failed|Broken pipe|responseStreamDisconnected/i.test(text)) {
    return classified("network", "stderr_text");
  }
  return classified("unknown", "stderr_text", "pending_real_call");
}

export function clip(text: string, limit: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= limit) return trimmed;
  let end = limit;
  const code = trimmed.charCodeAt(end - 1);
  // 避免在 UTF-16 代理对中间截断产生孤立代理字符。
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return trimmed.slice(0, end);
}

/** 统一脱敏（A8 的模式表，比各适配器以前自带的三条正则全得多）。 */
export function redact(text: string): string {
  // A8 模式表之外补长十六进制串：适配器 stderr 里的裸 token 常是这个形态。
  return redactText(text).replace(/\bBearer\s+\S+/gi, "Bearer ***").replace(/<redacted:[^>]+>/g, "***").replace(/\b[A-Fa-f0-9]{32,}\b/g, "***");
}

/** 分类结果 → NxcError。details 带类和处置，runtime 把它们落进轮次错误。 */
export function failureError(
  verdict: ClassifiedFailure,
  message: string,
  details: Record<string, unknown> = {},
): NxcError {
  return new NxcError(verdict.code, redact(clip(message, 600)) || localized(loc("执行器运行失败", "The executor run failed")), verdict.next_step, {
    error_class: verdict.class,
    disposition: verdict.disposition,
    retryable: verdict.retryable,
    circuit: verdict.circuit,
    basis: verdict.basis,
    evidence: verdict.evidence,
    retry_after_ms: verdict.retry_after_ms,
    ...details,
  });
}

/** 证据直接变错误：分类、脱敏、下一步一次做完。 */
export function classifiedError(raw: FailureEvidence, message: string, details: Record<string, unknown> = {}): NxcError {
  return failureError(classifyFailure(raw), message, details);
}
