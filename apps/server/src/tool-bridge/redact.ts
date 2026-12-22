/**
 * A8 工具桥的脱敏：审计摘要和错误文本进库之前先过这一道。
 *
 * 模式表复用 A2 录制器（scripts/probes/recorder.mjs）的那套——服务端
 * 构建够不着 scripts/，所以这里是同一张表的 TS 副本，外加 NexusCore
 * 自己两种凭据的形态（nxs_ 长效会话凭据、nxt_ 轮次 capability）。
 * 契约 v2 草案 §5 明说 capability 形态必须进扫描表：模型就算把它
 * echo 进工具参数，也进不了审计库。改模式时两处一起改。
 */

const SECRET_PATTERNS: [string, RegExp, string | ((m: string, ...g: string[]) => string)][] = [
  // NexusCore 自家凭据排最前：nxs_ 长效凭据、nxt_ 轮次 capability。
  ["nexuscore-credential", /\bnx[st]_[0-9a-fA-F]{16,}\b/g, "<redacted:nexuscore-credential>"],
  ["private-key", /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "<redacted:private-key>"],
  ["bearer", /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer <redacted:token>"],
  ["sk-key", /\bsk-(?:ant-|proj-|live-)?[A-Za-z0-9_-]{8,}/g, "<redacted:sk-key>"],
  ["github-token", /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b|\bgithub_pat_[A-Za-z0-9_]{16,}\b/g, "<redacted:github-token>"],
  ["google-api-key", /\bAIza[0-9A-Za-z_-]{20,}\b/g, "<redacted:google-api-key>"],
  ["slack-token", /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "<redacted:slack-token>"],
  ["aws-key-id", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "<redacted:aws-key-id>"],
  ["jwt", /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, "<redacted:jwt>"],
  ["url-credentials", /([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, "$1<redacted>@"],
  [
    "sensitive-kv",
    /(["']?(?:[A-Za-z0-9_-]*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret|password|passwd|credentials|private[_-]?key|session[_-]?token|id[_-]?token)[A-Za-z0-9_-]*)["']?\s*[:=]\s*)("(?!<redacted)(?!(?:none|missing|undefined|null|env|oauth|file|default|present|disabled|enabled|apiKeyHelper|claude\.ai)")[^"\n]{4,}"|'(?!<redacted)[^'\n]{4,}'|(?!<redacted)(?!(?:missing|undefined|null|none|true|false|required|invalid|empty|unset|present|disabled|enabled)\b)[^\s,;}"']{4,})/gi,
    (_m, head, val) =>
      val.startsWith('"') ? `${head}"<redacted>"` : val.startsWith("'") ? `${head}'<redacted>'` : `${head}<redacted>`,
  ],
  ["oauth-param", /([?&](?:code_challenge|code_verifier|state|code|nonce)=)(?!<redacted>)[^&\s"']+/g, "$1<redacted>"],
];

/** 抹掉文本里的凭据形态。显式登记的秘密值（本轮 capability）逐字抹，不靠模式猜。 */
export function redactText(text: string, explicitSecrets: readonly string[] = []): string {
  let out = text;
  for (const secret of explicitSecrets) {
    if (secret.length >= 4) out = out.split(secret).join("<redacted:explicit-secret>");
  }
  for (const [, re, rep] of SECRET_PATTERNS) {
    re.lastIndex = 0;
    out = out.replace(re, rep as never);
  }
  return out;
}

/**
 * 工具参数 → 审计摘要。审计要能回答「谁在什么时候拿什么参数调了什么」，
 * 但记忆正文这类长文本不进审计库：短标量原样留（脱敏后），长字符串
 * 只记长度，数组/对象递归但封顶。查正文去记忆库本体，别在审计里存第二份。
 */
export function summarizeArgs(args: unknown, explicitSecrets: readonly string[] = []): string {
  const MAX_STRING = 80;
  const walk = (value: unknown, depth: number): unknown => {
    if (typeof value === "string") {
      return value.length > MAX_STRING ? `<text:${value.length} chars>` : value;
    }
    if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
    if (Array.isArray(value)) {
      if (depth >= 3) return `<array:${value.length}>`;
      const items = value.slice(0, 8).map((item) => walk(item, depth + 1));
      return value.length > 8 ? [...items, `<+${value.length - 8} more>`] : items;
    }
    if (value !== null && typeof value === "object") {
      if (depth >= 3) return "<object>";
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value as Record<string, unknown>).slice(0, 24)) {
        out[key] = walk(item, depth + 1);
      }
      return out;
    }
    return String(value);
  };
  let json: string;
  try {
    json = JSON.stringify(walk(args ?? {}, 0)) ?? "{}";
  } catch {
    json = "<unserializable>";
  }
  const redacted = redactText(json, explicitSecrets);
  return redacted.length > 1000 ? `${redacted.slice(0, 1000)}…` : redacted;
}

const SENSITIVE_KEY_NAME =
  /^(?:.*[-_])?(?:api[-_]?key|apikey|access[-_]?token|refresh[-_]?token|auth[-_]?token|secret|client[-_]?secret|password|passwd|pwd|credential|credentials|private[-_]?key|session[-_]?token|id[-_]?token|authorization|bearer|cookie)$/i;

const HARMLESS_SECRET_PLACEHOLDER =
  /^(?:|none|missing|undefined|null|env|oauth|file|default|present|disabled|enabled|true|false|required|invalid|empty|unset|apiKeyHelper|claude\.ai)$/i;

function isSensitiveKeyName(key: string): boolean {
  const normalized = key.replace(/([a-z0-9])([A-Z])/g, "$1-$2");
  return SENSITIVE_KEY_NAME.test(normalized) || SENSITIVE_KEY_NAME.test(key);
}

/**
 * C5：整棵事件数据入库前脱敏。成员 cat 一次 .env，工具输出以前
 * 同时进事件库、事件流和含会话备份——截断不是脱敏。字符串逐个过
 * 上面的模式表（键名+值形态），结构原样保留，命中处换成
 * <redacted:...>，看的人知道这里本来有东西被抹了。
 */
export function redactDeep(value: unknown, depth = 0, seen: WeakSet<object> = new WeakSet()): unknown {
  if (typeof value === "string") return redactText(value);
  if (value === null || typeof value !== "object") return value;
  if (depth > 8) return "<redacted:max-depth>";
  if (seen.has(value)) return "<redacted:circular>";
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => redactDeep(item, depth + 1, seen));
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => {
        if (
          typeof item === "string" &&
          isSensitiveKeyName(key) &&
          !item.startsWith("<redacted") &&
          !HARMLESS_SECRET_PLACEHOLDER.test(item.trim())
        ) {
          return [key, "<redacted>"];
        }
        return [key, redactDeep(item, depth + 1, seen)];
      }),
    );
  } finally {
    seen.delete(value);
  }
}
