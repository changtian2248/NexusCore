import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * cc-haha 已有供应商的只读探测与导入预览（A13）。
 *
 * 公开文档只给了位置（`~/.claude/cc-haha/providers.json`，桌面端的
 * 供应商索引）和协议名字（Anthropic 兼容、`openai_chat`、
 * `openai_responses`），没给文件形状，我们也不读它的源码。所以这里
 * 是防御式解析：认得出的字段逐项摆进预览，认不出的条目明说认不出、
 * 不猜着导入。Key 只判「有没有」，预览和 API 里永远不出现值；
 * 确认导入时服务端自己再读一次文件，Key 直接进凭据库。
 *
 * 这条路没拿真实的 providers.json 验过（这台机器的隔离安装里没有
 * 用户配置，青柠机器上的那份我们没碰），形状对不上时预览会把
 * 「认出了什么、没认出什么」说清楚，不会静默导一个空壳。
 */

export interface CcHahaProviderCandidate {
  /** 文件里的 id 或下标，确认导入时按它点名。 */
  source_id: string;
  name: string;
  protocol: "anthropic_compat" | "openai_compat" | "local" | null;
  protocol_raw: string | null;
  base_url: string | null;
  models: string[];
  default_model: string | null;
  has_key: boolean;
  active: boolean;
  importable: boolean;
  /** 不能导或要小心的具体原因，逐条给。 */
  notes: string[];
}

export interface CcHahaImportPreview {
  path: string;
  found: boolean;
  candidates: CcHahaProviderCandidate[];
  /** 文件级说明：形状认没认出来、跳过了什么。 */
  notes: string[];
}

interface ParsedCandidate extends CcHahaProviderCandidate {
  key: string | null;
}

function rec(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}
function str(r: Record<string, unknown>, ...keys: string[]): string | null {
  for (const k of keys) {
    const v = r[k];
    if (typeof v === "string" && v.trim() !== "") return v.trim();
  }
  return null;
}

const KEY_FIELDS = ["apiKey", "api_key", "key", "token", "authToken", "auth_token", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"];

function modelsOf(r: Record<string, unknown>): string[] {
  const out = new Set<string>();
  const add = (v: unknown) => {
    if (typeof v === "string" && v.trim() !== "") out.add(v.trim());
    else if (Array.isArray(v)) v.forEach(add);
    else {
      const m = rec(v);
      if (m) {
        const id = str(m, "id", "name", "model", "modelId");
        if (id) out.add(id);
        // 模型映射表（main/haiku/sonnet/opus → 具体模型）的值也是模型。
        else Object.values(m).forEach((x) => { if (typeof x === "string") add(x); });
      }
    }
  };
  add(r["models"]);
  add(r["modelMapping"] ?? r["model_mapping"] ?? r["modelMap"]);
  const env = rec(r["env"]);
  if (env) for (const k of ["ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_FABLE_MODEL"]) add(env[k]);
  return [...out].filter((m) => /^[A-Za-z0-9._:/@+-]{1,128}$/.test(m));
}

function candidateOf(raw: unknown, index: number, activeId: string | null): ParsedCandidate | null {
  const r = rec(raw);
  if (!r) return null;
  const env = rec(r["env"]) ?? {};
  const sourceId = str(r, "id", "uuid", "slug", "selector") ?? String(index);
  const name = str(r, "name", "label", "title", "displayName") ?? sourceId;
  const baseUrl =
    str(r, "baseUrl", "base_url", "url", "endpoint", "apiUrl", "api_url") ??
    str(env, "ANTHROPIC_BASE_URL", "OPENAI_BASE_URL");
  const protocolRaw = str(r, "protocol", "apiFormat", "api_format", "format", "type", "kind");
  const notes: string[] = [];
  let protocol: CcHahaProviderCandidate["protocol"] = null;
  const p = (protocolRaw ?? "").toLowerCase();
  if (p === "" || p.includes("anthropic") || p.includes("claude")) protocol = "anthropic_compat";
  else if (p.includes("openai")) {
    protocol = "openai_compat";
    notes.push("cc-haha 对 openai_chat/openai_responses 会自己起本地回环代理翻译；NexusCore 导入后是普通 OpenAI 兼容供应商，cc-haha 实例能不能直接吃还没真测过");
  } else if (p.includes("local") || p.includes("ollama") || p.includes("lmstudio") || p.includes("lm_studio")) protocol = "local";
  else if (p.includes("oauth") || p.includes("official") || p.includes("subscription")) {
    notes.push("官方账号订阅不导入：订阅只走 cc-haha 自己的登录，NexusCore 不搬 OAuth 凭据");
  } else {
    notes.push(`协议「${protocolRaw}」认不出来，不猜着导`);
  }
  if (baseUrl !== null && /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/.test(baseUrl) && protocol === "anthropic_compat") {
    // 本地端点保留 anthropic 协议也行，只提醒一句。
    notes.push("端点在本机，导入后记得确认那个本地服务在跑");
  }
  if (baseUrl === null && protocol !== null) notes.push("没认出 Base URL，导进来也打不通，先不导");
  const key = str(r, ...KEY_FIELDS) ?? str(env, ...KEY_FIELDS);
  const models = modelsOf(r);
  const defaultModel =
    str(r, "defaultModel", "default_model", "model", "mainModel", "main_model") ??
    str(env, "ANTHROPIC_MODEL") ??
    models[0] ??
    null;
  return {
    source_id: sourceId,
    name,
    protocol,
    protocol_raw: protocolRaw,
    base_url: baseUrl,
    models: defaultModel && !models.includes(defaultModel) ? [defaultModel, ...models] : models,
    default_model: defaultModel,
    has_key: key !== null,
    active: r["active"] === true || r["isActive"] === true || (activeId !== null && sourceId === activeId),
    importable: protocol !== null && baseUrl !== null,
    notes,
    key,
  };
}

export function defaultCcHahaProvidersPath(): string {
  return join(homedir(), ".claude", "cc-haha", "providers.json");
}

export function parseCcHahaProviders(path: string): { preview: CcHahaImportPreview; parsed: ParsedCandidate[] } {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return { preview: { path, found: false, candidates: [], notes: ["没找到这个文件。cc-haha 桌面端配过供应商才会有；装在别处就把路径指过来"] }, parsed: [] };
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { preview: { path, found: true, candidates: [], notes: ["文件不是合法 JSON，没法解析，也没改动它"] }, parsed: [] };
  }
  const notes: string[] = [];
  let list: unknown[] = [];
  let activeId: string | null = null;
  if (Array.isArray(data)) list = data;
  else {
    const r = rec(data) ?? {};
    activeId = str(r, "activeProviderId", "active_provider_id", "activeId", "active", "currentProviderId", "current");
    const inner = r["providers"] ?? r["items"] ?? r["list"];
    if (Array.isArray(inner)) list = inner;
    else if (rec(inner)) list = Object.entries(rec(inner)!).map(([id, v]) => (rec(v) ? { id, ...rec(v) } : v));
    else {
      // 顶层就是 id → 供应商的表？
      const values = Object.entries(r).filter(([, v]) => rec(v) !== null);
      if (values.length > 0 && values.every(([, v]) => str(rec(v)!, "baseUrl", "base_url", "url", "name") !== null)) {
        list = values.map(([id, v]) => ({ id, ...rec(v) }));
      }
    }
  }
  if (list.length === 0) notes.push("文件在，但没认出供应商列表的形状。公开文档没给格式，这里不猜；把脱敏后的结构（只留键名）发出来就能补上");
  const parsed: ParsedCandidate[] = [];
  list.forEach((raw, i) => {
    const c = candidateOf(raw, i, activeId);
    if (c) parsed.push(c);
    else notes.push(`第 ${i + 1} 条不是对象，跳过了`);
  });
  const candidates = parsed.map(({ key: _key, ...rest }) => rest);
  return { preview: { path, found: true, candidates, notes }, parsed };
}
