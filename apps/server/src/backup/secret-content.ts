import { loc } from "@nexuscore/contracts";
import { localized } from "../locale.js";
/**
 * C18 秘密判定：看内容，不信类别。
 *
 * 旧实现信「用户选没选 secrets 类别」加一份行首键名正则，审计实测四条
 * 漏路全通：JSON 解析失败原样入包、目录树整棵拷贝不扫、单独的 `key`
 * 字段和 TOML 内联表漏检、会话 events 原样导出。这里换成打包前对每一
 * 份内容做两道扫描：
 *
 * 1. 结构道：能真解析的 JSON 按结构走（键名是 key/api_key/token/secret/
 *    password/authorization/credential 一类、值是非空字符串，就当秘密）；
 *    文本（TOML/YAML/env/ini/Markdown/NDJSON）找任意位置的赋值，内联表
 *    `{ key = "..." }`、`"apiKey": "..."`、行首 `token: ...` 都算。
 * 2. 形态道：已知的钥匙长相（sk-、ghp_、AKIA、Bearer、JWT、PEM 私钥……）
 *    出现在任何字符串里都算，哪怕键名叫 note、哪怕它躺在会话事件的
 *    工具输出里。
 *
 * 扫到之后怎么办由调用方选：含密钥包（强制密码）把原值抽进加密的秘密
 * 清单、原地留唯一标记，恢复时换回去；无密码包直接遮盖并在清单里列明
 * 遮盖了哪几处（只报位置和种类，永远不报值，连长度都不报）。
 *
 * 解析失败的 JSON 不猜：整份文件当秘密处理。它可能是手改坏的配置，
 * 里面躺着什么没人知道，原样入包就是审计漏路一。
 */

export interface SecretFinding {
  /** 归档内路径或调用方给的来源标识。 */
  path: string;
  /** 结构道给键路径，形态道给形态名。永远不含值。 */
  locator: string;
  kind: "structured" | "pattern" | "unparseable_json" | "binary";
}

export interface ScanResult {
  /** 遮盖/打标记之后的内容。unparseable 且不含密钥时为 null（整份不入包）。 */
  data: Buffer | null;
  findings: SecretFinding[];
  /** 含密钥包：标记 → 原值。恢复时按标记换回去。 */
  substitutions: Record<string, string>;
}

const REDACTED = "__NEXUSCORE_REDACTED_SECRET__";

/** 秘密键名。单独的 key 必须认（漏路三），但 keyboard/monkey 不算。 */
const SECRET_KEY_NAME =
  /^(?:.*[-_])?(?:api[-_]?key|apikey|access[-_]?key|secret[-_]?key|private[-_]?key|key|token|access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|secret|client[-_]?secret|password|passwd|pwd|authorization|credential|credentials|oauth[-_]?token|bearer|session[-_]?token|cookie)$/i;
const SECRET_KEY_LOOSE =
  /(?:api[-_]?key|apikey|access[-_]?key|secret|token|password|passwd|authorization|credential|private[-_]?key)/i;

export function isSecretKeyName(key: string): boolean {
  // camelCase 先拆：apiKey -> api-key，accessToken -> access-token。
  const normalized = key.replace(/([a-z0-9])([A-Z])/g, "$1-$2");
  return SECRET_KEY_NAME.test(normalized) || SECRET_KEY_NAME.test(key);
}

/** 已知钥匙形态。顺序有意义：长的、具体的先吃，免得被短规则切碎。 */
const PATTERNS: { name: string; re: RegExp }[] = [
  { name: "pem_private_key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
  { name: "anthropic_key", re: /\bsk-ant-[A-Za-z0-9_-]{16,}/g },
  { name: "openai_style_key", re: /\bsk-(?:proj-|svcacct-|live-|test-)?[A-Za-z0-9_-]{16,}/g },
  { name: "github_pat", re: /\bgithub_pat_[A-Za-z0-9_]{20,}/g },
  { name: "github_token", re: /\bgh[pousr]_[A-Za-z0-9]{20,}/g },
  { name: "aws_access_key", re: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g },
  { name: "google_api_key", re: /\bAIza[A-Za-z0-9_-]{30,}/g },
  { name: "slack_token", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}/g },
  { name: "jwt", re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g },
  { name: "bearer", re: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/g },
  // 通用长串不抓：哈希、uuid、base64 图片全是长串，抓了备份就废了。
  // 结构道负责「键名像秘密」的任意值，形态道只认已知钥匙长相。
];

/**
 * 文本赋值：任意位置，键名可以带引号（JSON/NDJSON）、可以是裸的
 * （TOML/YAML/env），分隔符 `=` 或 `:`，值带引号或裸到分隔符为止。
 * 内联表 `{ key = "x", model = "y" }` 里的 key 就靠它。
 */
const ASSIGNMENT =
  /(["']?)([A-Za-z_][A-Za-z0-9_-]*)\1\s*[:=]\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([^\s,}\]#;]+))/g;

const PLACEHOLDERS = new Set([
  "", "null", "none", "true", "false", "changeme", "your-api-key", "your_api_key",
  "xxx", "***", REDACTED, "undefined", "0", "1", "bearer", "basic", "digest",
]);

function looksLikeSecretValue(value: string): boolean {
  const v = value.trim();
  if (v.length < 6) return false;
  if (PLACEHOLDERS.has(v.toLowerCase())) return false;
  if (v.startsWith("__NEXUSCORE_")) return false;
  if (/^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(v)) return false; // 环境变量引用不是值
  if (/^https?:\/\//.test(v) && !/[@?](?:key|token)=/.test(v)) return false;
  return true;
}

export class SecretScanner {
  private counter = 0;
  readonly findings: SecretFinding[] = [];
  readonly substitutions: Record<string, string> = {};

  constructor(private readonly includeSecrets: boolean) {}

  private replacement(path: string, locator: string, kind: SecretFinding["kind"], value: string): string {
    this.findings.push({ path, locator, kind });
    if (!this.includeSecrets) return REDACTED;
    this.counter += 1;
    const marker = `__NEXUSCORE_SECRET_${this.counter}__`;
    this.substitutions[marker] = value;
    return marker;
  }

  /** 扫一份文本（形态道先于结构赋值，避免把 `Authorization: Bearer <tok>` 拆开漏掉令牌）。 */
  scanText(path: string, text: string): string {
    let out = text;
    for (const { name, re } of PATTERNS) {
      out = out.replace(re, (match) => this.replacement(path, name, "pattern", match));
    }
    out = out.replace(ASSIGNMENT, (whole, _q: string, key: string, dq?: string, sq?: string, bare?: string) => {
      if (!isSecretKeyName(key) && !SECRET_KEY_LOOSE.test(key)) return whole;
      if (!isSecretKeyName(key)) return whole; // 宽松匹配只作提示，判定用严的
      const value = dq ?? sq ?? bare ?? "";
      if (!looksLikeSecretValue(value)) return whole;
      const marker = this.replacement(path, key, "structured", value);
      // 只换值那一段，引号和分隔符原样留着，文件形状不变。
      const at = whole.lastIndexOf(value);
      return whole.slice(0, at) + marker + whole.slice(at + value.length);
    });
    return out;
  }

  /** 扫已解析的 JSON 值（结构道走键路径，字符串再过文本道）。 */
  scanJsonValue(path: string, value: unknown, locator = "", exemptKeys?: ReadonlySet<string>): unknown {
    if (Array.isArray(value)) {
      return value.map((item, i) => this.scanJsonValue(path, item, `${locator}[${i}]`, exemptKeys));
    }
    if (value !== null && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        const here = locator === "" ? key : `${locator}.${key}`;
        if (!exemptKeys?.has(key) && isSecretKeyName(key) && typeof child === "string" && looksLikeSecretValue(child)) {
          out[key] = this.replacement(path, here, "structured", child);
        } else if (isSecretKeyName(key) && child !== null && typeof child === "object") {
          // credentials: { ... } 整棵按结构继续扫，里面的叶子会各自命中或被形态道抓。
          out[key] = this.scanJsonValue(path, child, here, exemptKeys);
        } else {
          out[key] = this.scanJsonValue(path, child, here, exemptKeys);
        }
      }
      return out;
    }
    if (typeof value === "string") return this.scanText(path, value);
    return value;
  }

  /**
   * 扫一份文件。kind 由调用方按扩展名给：json 真解析（失败整份当秘密），
   * text 走文本道，auto 按内容猜（二进制只查形态，查到整份不入包）。
   */
  scanFile(path: string, data: Buffer, kind: "json" | "text" | "auto"): Buffer | null {
    if (kind === "json") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(data.toString("utf8"));
      } catch {
        const text = data.toString("utf8");
        this.findings.push({ path, locator: localized(loc("(整个文件，JSON 解析失败)", "(whole file; JSON didn't parse)")), kind: "unparseable_json" });
        if (!this.includeSecrets) return null;
        this.counter += 1;
        const marker = `__NEXUSCORE_SECRET_${this.counter}__`;
        this.substitutions[marker] = text;
        return Buffer.from(marker, "utf8");
      }
      const before = this.findings.length;
      const scanned = this.scanJsonValue(path, parsed);
      if (this.findings.length === before) return data;
      return Buffer.from(`${JSON.stringify(scanned, null, 2)}\n`, "utf8");
    }
    const isBinary = data.includes(0);
    if (isBinary && kind === "auto") {
      const latin = data.toString("latin1");
      for (const { name, re } of PATTERNS) {
        re.lastIndex = 0;
        if (re.test(latin)) {
          re.lastIndex = 0;
          // 二进制里抠不出干净的替换（偏移和校验都会坏），整份不入包并列明。
          this.findings.push({ path, locator: name, kind: "binary" });
          return null;
        }
        re.lastIndex = 0;
      }
      return data;
    }
    const text = data.toString("utf8");
    const out = this.scanText(path, text);
    return out === text ? data : Buffer.from(out, "utf8");
  }
}

/** 防御纵深：成品再扫一遍，还有已知形态残留就报出来（无密码包用）。 */
export function residualSecretPatterns(data: Buffer): string[] {
  const text = data.toString("latin1");
  const hits: string[] = [];
  for (const { name, re } of PATTERNS) {
    re.lastIndex = 0;
    if (re.test(text)) hits.push(name);
    re.lastIndex = 0;
  }
  return hits;
}

/** 恢复时把标记换回原值。标记是纯 ASCII，对文本做替换即可。 */
export function applySubstitutions(data: Buffer, substitutions: Record<string, string>): Buffer {
  if (Object.keys(substitutions).length === 0) return data;
  const text = data.toString("utf8");
  if (!text.includes("__NEXUSCORE_SECRET_")) return data;
  let out = text;
  // 长标记先换，免得 _1__ 吃掉 _10__ 的前缀（标记带尾 __ 其实不会，便宜的保险）。
  for (const marker of Object.keys(substitutions).sort((a, b) => b.length - a.length)) {
    out = out.split(marker).join(substitutions[marker]!);
  }
  return Buffer.from(out, "utf8");
}
