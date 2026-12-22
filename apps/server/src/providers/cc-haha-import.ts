import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { loc, type CcHahaImportPreview, type CcHahaProviderCandidate } from "@nexuscore/contracts";
import { localized } from "../locale.js";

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

export type { CcHahaImportPreview, CcHahaProviderCandidate };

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
  const rawBaseUrl =
    str(r, "baseUrl", "base_url", "url", "endpoint", "apiUrl", "api_url") ??
    str(env, "ANTHROPIC_BASE_URL", "OPENAI_BASE_URL");
  const protocolRaw = str(r, "protocol", "apiFormat", "api_format", "format", "type", "kind");
  const notes: string[] = [];
  let baseUrl = rawBaseUrl;
  if (rawBaseUrl !== null) {
    try {
      const parsedUrl = new URL(rawBaseUrl);
      if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
        baseUrl = null;
        notes.push(localized(loc(`Base URL 协议「${parsedUrl.protocol}」不受支持（仅允许 http/https），先不导`, `Base URL scheme "${parsedUrl.protocol}" is not supported (only http/https); skipping import`)));
      }
    } catch {
      baseUrl = null;
      notes.push(localized(loc(`Base URL「${rawBaseUrl}」不是合法 URL，先不导`, `Base URL "${rawBaseUrl}" is not a valid URL; skipping import`)));
    }
  }
  let protocol: CcHahaProviderCandidate["protocol"] = null;
  const p = (protocolRaw ?? "").toLowerCase();
  if (p === "" || p.includes("anthropic") || p.includes("claude")) protocol = "anthropic_compat";
  else if (p.includes("openai")) {
    protocol = "openai_compat";
    notes.push(localized(loc("cc-haha 对 openai_chat/openai_responses 会自己起本地回环代理翻译；NexusCore 导入后是普通 OpenAI 兼容供应商，cc-haha 实例能不能直接吃还没真测过", "cc-haha runs its own loopback proxy to translate openai_chat/openai_responses. Imported into NexusCore this becomes an ordinary OpenAI-compatible provider, and whether a cc-haha instance can take it directly has not been tested for real yet")));
  } else if (p.includes("local") || p.includes("ollama") || p.includes("lmstudio") || p.includes("lm_studio")) protocol = "local";
  else if (p.includes("oauth") || p.includes("official") || p.includes("subscription")) {
    notes.push(localized(loc("官方账号订阅不导入：订阅只走 cc-haha 自己的登录，NexusCore 不搬 OAuth 凭据", "Official account subscriptions are not imported: subscriptions only go through cc-haha's own sign-in, and NexusCore does not move OAuth credentials")));
  } else {
    notes.push(localized(loc(`协议「${protocolRaw}」认不出来，不猜着导`, `The protocol "${protocolRaw}" was not recognized, so nothing gets guessed in`)));
  }
  if (baseUrl !== null && /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/.test(baseUrl) && protocol === "anthropic_compat") {
    // 本地端点保留 anthropic 协议也行，只提醒一句。
    notes.push(localized(loc("端点在本机，导入后记得确认那个本地服务在跑", "The endpoint is on this machine; after importing, check that the local service is actually running")));
  }
  if (baseUrl === null && protocol !== null) notes.push(localized(loc("没认出 Base URL，导进来也打不通，先不导", "No base URL was recognized. Importing it would not connect to anything, so it stays out for now")));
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
    return { preview: { path, found: false, candidates: [], notes: [localized(loc("没找到这个文件。cc-haha 桌面端配过供应商才会有；装在别处就把路径指过来", "That file was not found. It only exists once providers are configured in the cc-haha desktop app; point the path here if yours lives elsewhere"))] }, parsed: [] };
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { preview: { path, found: true, candidates: [], notes: [localized(loc("文件不是合法 JSON，没法解析，也没改动它", "The file is not valid JSON, so it could not be parsed — and it was not touched"))] }, parsed: [] };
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
  if (list.length === 0) notes.push(localized(loc("文件在，但没认出供应商列表的形状。公开文档没给格式，这里不猜；把脱敏后的结构（只留键名）发出来就能补上", "The file is there, but the provider list shape was not recognized. The public docs do not give the format and this will not guess; share the redacted structure (key names only) and it can be added")));
  const parsed: ParsedCandidate[] = [];
  list.forEach((raw, i) => {
    const c = candidateOf(raw, i, activeId);
    if (c) parsed.push(c);
    else notes.push(localized(loc(`第 ${i + 1} 条不是对象，跳过了`, `Entry ${i + 1} is not an object, so it was skipped`)));
  });
  const candidates = parsed.map(({ key: _key, ...rest }) => rest);
  return { preview: { path, found: true, candidates, notes }, parsed };
}
