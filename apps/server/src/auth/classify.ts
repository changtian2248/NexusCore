import type { AuthFailureClass } from "@nexuscore/contracts";

/**
 * 认证失败形态分类（A6）。判据来自 A2 的真实探针
 * （docs/evidence/a2-probes/），回归测试直接读那些样本文件，
 * 不是照着想象手写夹具。
 *
 * 没测到的格子老实标 pending_real_call：封禁 403、额度耗尽、模型撤销
 * 零成本拿不到，判据先按 HTTP 状态和常见文本写，等级不冒充探针。
 * 认证类一律 circuit_break——Claude 对 401 自己就重试 10 次退避到 36 秒，
 * NexusCore 再自动重试只是烧时间，正确动作是停下来引导重新登录。
 */

export interface AuthFailureRaw {
  harness: string;
  exit_code: number | null;
  stdout: string;
  stderr: string;
  http_status?: number | null;
}

const NEXT: Record<string, string> = {
  not_logged_in: "在设置里给这个实例点「官方登录」，或者导入已有的原生配置",
  auth_rejected: "凭据被上游拒了。检查 Key 是不是填错或已撤销，替换后下一轮生效",
  auth_expired: "登录过期了，重新走一次官方登录",
  banned: "账号可能被限制。换账号，或者去官方渠道申诉；重试没用",
  quota_exhausted: "额度用完了。等窗口重置、换账号，或在预算里调整",
  rate_limited: "被限流了。等一会儿再试，或降低并发",
  model_revoked: "这个模型上游不给了，换一个模型",
  network: "网络不通。检查代理和 Base URL",
  unknown: "没认出这个失败形态，原始输出在诊断里",
};

function result(
  cls: AuthFailureClass["class"],
  basis: AuthFailureClass["basis"],
  evidence: AuthFailureClass["evidence"],
  retryable = false,
): AuthFailureClass {
  return {
    class: cls,
    retryable,
    circuit_break: ["not_logged_in", "auth_rejected", "auth_expired", "banned", "quota_exhausted", "model_revoked"].includes(cls),
    next_step: NEXT[cls] ?? NEXT["unknown"]!,
    basis,
    evidence,
  };
}

export function classifyAuthFailure(raw: AuthFailureRaw): AuthFailureClass {
  const text = `${raw.stdout}\n${raw.stderr}`;
  const status = raw.http_status ?? null;

  // 结构化字段优先：Claude/cc-haha 的 api_retry 带 error_status，
  // dsh 带机器可读 code，Hermes 的 result.error 带 HTTP 状态。
  const errorStatus = /"error_status"\s*:\s*(\d{3})/.exec(raw.stdout);
  const httpInText = /\bHTTP (\d{3})\b/.exec(text);
  const effective = status ?? (errorStatus ? Number(errorStatus[1]) : httpInText ? Number(httpInText[1]) : null);

  if (/"code"\s*:\s*"MISSING_CREDENTIAL"/.test(text) || /MISSING_CREDENTIAL/.test(raw.stderr)) {
    return result("not_logged_in", "structured_event", "probed");
  }
  if (effective === 401) return result("auth_rejected", "http_status", "probed");
  if (effective === 403) {
    // 403 可能是封禁也可能是权限/地区。零成本没测到真实形态，
    // 有封禁文本才判 banned，其余按 auth_rejected 并标待真实调用。
    return /suspend|banned|disabled|violation|appeal|封禁|限制/i.test(text)
      ? result("banned", "http_status", "pending_real_call")
      : result("auth_rejected", "http_status", "pending_real_call");
  }
  if (effective === 429) {
    return /quota|额度|insufficient|exhaust/i.test(text)
      ? result("quota_exhausted", "http_status", "pending_real_call")
      : result("rate_limited", "http_status", "pending_real_call", true);
  }
  if (effective === 404 && /model/i.test(text)) return result("model_revoked", "http_status", "pending_real_call");

  // 过期要和没登录分开：下一步一个是重新登录，一个是首次登录。
  if (/token (?:has )?expired|expired token|session expired|refresh token.*(?:invalid|revoked)|登录.*过期/i.test(text)) {
    return result("auth_expired", "stderr_text", "pending_real_call");
  }

  // 逐家探针形态。
  if (raw.harness === "mcode" && raw.exit_code === 3) {
    return result("not_logged_in", "exit_code", "probed");
  }
  if (/"error"\s*:\s*"authentication_failed"/.test(raw.stdout)) {
    return /Not logged in/i.test(text)
      ? result("not_logged_in", "structured_event", "probed")
      : result("auth_rejected", "structured_event", "probed");
  }
  if (
    /Not logged in|Please sign in|Authentication required|Sign in to MiniMax|not connected to any AI provider|authentication failed or timed out/i.test(
      text,
    )
  ) {
    return result("not_logged_in", "stderr_text", "probed");
  }
  if (/"error_status"\s*:\s*null/.test(raw.stdout) || /ENOTFOUND|ECONNREFUSED|getaddrinfo|TRANSPORT/.test(text)) {
    return result("network", "structured_event", "probed", true);
  }
  return result("unknown", "stderr_text", "pending_real_call");
}
