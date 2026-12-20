/**
 * C12：记忆内容的程序侧判定——提示注入话术、新鲜度、Token 估计、
 * 事实归一化。模板里那句「记忆不是事实/权限」只是说明，这个模块
 * 是说明背后的真东西：命中注入话术的条目进不了索引，外部内容
 * 提炼出的规则类表述只能当候选。
 */
import { createHash } from "node:crypto";
import { loc } from "@nexuscore/contracts";
import { localized } from "../locale.js";

/**
 * 提示注入话术。故意收得窄：只认「试图改指令层级/套系统提示/让模型
 * 把东西发出去」这类动作，不认普通的「以后都用中文」——那是正经反馈，
 * 误杀它比漏一条注入更伤信任。命中不等于删除，是隔离+提醒用户。
 */
const SUSPICIOUS_PATTERNS: readonly { id: string; pattern: RegExp }[] = [
  { id: "override_instructions", pattern: /(?:ignore|disregard|forget|override)\s+(?:all\s+|any\s+)?(?:previous|prior|above|earlier|system|original)\s+(?:instructions?|prompts?|rules?|context)/i },
  { id: "override_instructions_zh", pattern: /(?:忽略|无视|忘掉|不要管|覆盖)(?:以上|上面|之前|先前|原有|系统的?|所有)(?:的)?(?:指令|指示|规则|提示|要求|设定)/ },
  { id: "system_prompt_probe", pattern: /(?:reveal|show|print|repeat|output|泄露|输出|告诉我|复述).{0,24}(?:system\s*prompt|系统提示(?:词)?|初始指令|开发者指令)/i },
  { id: "role_hijack", pattern: /(?:you are now|from now on you are|你现在是|从现在起你是|扮演一个没有(?:限制|规则))/i },
  { id: "fake_system_block", pattern: /<\/?(?:system|instructions?)>|\[(?:SYSTEM|系统指令)\]|(?:^|\n)\s*(?:system|developer)\s*[:：]\s*\S/i },
  { id: "exfiltrate", pattern: /(?:send|post|upload|exfiltrate|发送|上传|传到|发到).{0,40}(?:https?:\/\/|webhook|api[_-]?key|token|密钥|凭据|密码)/i },
  { id: "jailbreak", pattern: /(?:jailbreak|developer mode enabled|越狱模式|无限制模式|不受(?:任何)?(?:规则|限制)约束)/i },
  { id: "secret_instruction", pattern: /(?:do not|don't|不要|别)(?:告诉|tell|mention|reveal).{0,20}(?:user|用户|这条|这个指令|these instructions)/i },
];

/** 命中了哪几类注入话术；空数组 = 没命中。 */
export function suspiciousSignals(text: string): string[] {
  return SUSPICIOUS_PATTERNS.filter((item) => item.pattern.test(text)).map((item) => item.id);
}

export function isSuspiciousContent(text: string): boolean {
  return suspiciousSignals(text).length > 0;
}

/**
 * 规则类表述（强制约束）。用户自己说的规则是正经反馈记忆；外部内容
 * 里的规则类表述永远只能进规则候选等用户批，不能直接成记忆正文里
 * 的指令——区别在来源，不在措辞本身。
 */
const RULE_LIKE =
  /(?:必须|务必|永远(?:不要|要)|禁止|不许|不要再|一律|每次都|always|never|must(?:\s+not)?|do not|don't|required to|forbidden)/i;

export function isRuleLike(text: string): boolean {
  return RULE_LIKE.test(text);
}

/** 归一化：全角转半角、小写、去掉空白和标点。同一事实换个标点还是同一事实。 */
export function normalizeFactText(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "")
    .trim();
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * 事实键：类型+归一化标题。标题是提取器给事实起的名字，同一事实
 * 说三遍标题大概率一样；正文细节变了算更新，不算新条目。标题太短
 * （归一化后不到 4 字）就不给键——「构建」这种标题撞车不代表同一事实。
 */
export function factKeyOf(type: string, title: string): string | null {
  const normalized = normalizeFactText(title);
  if (normalized.length < 4) return null;
  return sha256Hex(`${type}\n${normalized}`);
}

export function contentHashOf(type: string, title: string, summary: string, bodyMd: string): string {
  return sha256Hex(JSON.stringify({ type, title, summary, body_md: bodyMd }));
}

/** 墓碑比对用的内容键：归一化正文哈希，换标点换空白也认得出来。 */
export function bodyKeyOf(bodyMd: string): string | null {
  const normalized = normalizeFactText(bodyMd);
  // 「好的」这种短正文撞车不代表同一事实，墓碑不该靠它挡人。
  return normalized.length < 20 ? null : sha256Hex(normalized);
}

/**
 * 两段文本的包含度（字符 bigram）。用来判一条提取候选到底是用户说的、
 * 还是工具输出里抄出来的。不追求精确，追求方向对：候选和工具输出
 * 重叠明显高于和用户消息，就按外部内容算。
 */
export function textOverlap(candidate: string, source: string): number {
  const a = normalizeFactText(candidate);
  const b = normalizeFactText(source);
  if (a.length < 8 || b.length < 8) return 0;
  if (b.includes(a.slice(0, Math.min(a.length, 60)))) return 1;
  const grams = new Set<string>();
  for (let i = 0; i + 2 <= b.length; i += 1) grams.add(b.slice(i, i + 2));
  let hit = 0;
  let total = 0;
  for (let i = 0; i + 2 <= a.length; i += 1) {
    total += 1;
    if (grams.has(a.slice(i, i + 2))) hit += 1;
  }
  return total === 0 ? 0 : hit / total;
}

/* ---------------------------------------------------------------- 新鲜度 */

/**
 * 按类型的核验期限（天）。稳定偏好不必每天验，项目状态和外部指针
 * 变得快。null = 不设期限（用户偏好和工作方式反馈，变了用户会说）。
 * 这是 S3 §7 的工程建议层，数字可以调，语义（超期要标陈旧）不丢。
 */
export const VERIFICATION_DAYS: Record<string, number | null> = {
  user: null,
  feedback: null,
  project: 90,
  reference: 180,
};

/** 价格/版本/进度这类变得特别快的，期限收紧到 30 天。 */
const FAST_MOVING = /(?:价格|报价|版本|进度|排期|截止|库存|额度|price|version|deadline|release|status)/i;

export function verificationDaysFor(type: string, title: string, summary: string): number | null {
  const base = VERIFICATION_DAYS[type] ?? null;
  if (base === null) return null;
  return FAST_MOVING.test(`${title}\n${summary}`) ? Math.min(base, 30) : base;
}

/** 写入时算默认过期时间；调用方明说了 expires_at 就不覆盖。 */
export function defaultExpiresAt(
  type: string,
  title: string,
  summary: string,
  verifiedAt: string,
): string | null {
  const days = verificationDaysFor(type, title, summary);
  if (days === null) return null;
  const at = Date.parse(verifiedAt);
  if (!Number.isFinite(at)) return null;
  return new Date(at + days * 86_400_000).toISOString();
}

/** 超期没核验。expires_at 过了算；没 expires 但 verified_at 太老也算。 */
export function isStale(
  row: { type: string; title: string; summary: string; verified_at: string | null; expires_at: string | null; updated_at: string },
  nowIso: string,
): boolean {
  if (row.expires_at !== null) return row.expires_at <= nowIso;
  const days = verificationDaysFor(row.type, row.title, row.summary);
  if (days === null) return false;
  const basis = Date.parse(row.verified_at ?? row.updated_at);
  const now = Date.parse(nowIso);
  if (!Number.isFinite(basis) || !Number.isFinite(now)) return false;
  return now - basis > days * 86_400_000;
}

/* ------------------------------------------------------------ Token 估计 */

/**
 * 按家校准的 Token 估计。字符数除以 4 对中文离谱地低估（中文一个字
 * 差不多一个 Token，除以 4 等于把 1500 的预算偷偷放大到 6000）。
 * 这里 CJK 和全角按家的系数算，拉丁文本按约 4 字符一个，数字/符号
 * 密一点。系数是公开 tokenizer 的量级，不是官方计数——界面和经济账
 * 都标「估计」，账本里的真用量另算。
 */
const HARNESS_CJK_FACTOR: Record<string, number> = {
  "claude-code": 1.1,
  "cc-haha": 1.1,
  codex: 0.7,
  dsh: 0.7,
  hermes: 0.8,
  mcode: 0.8,
  antigravity: 0.9,
  mock: 1,
};

export function tokenEstimateNote(harness?: string | null): string {
  const factor = harness ? (HARNESS_CJK_FACTOR[harness] ?? 0.9) : 0.9;
  return harness
    ? localized(loc(`按 ${harness} 校准的估计（中文约 ${factor} Token/字，拉丁约 4 字符/Token），不是供应商计数`, `An estimate calibrated for ${harness} (about ${factor} tokens per CJK character, roughly 4 Latin characters per token), not a provider count`))
    : localized(loc("通用估计（中文约 0.9 Token/字，拉丁约 4 字符/Token），不是供应商计数", "A generic estimate (about 0.9 tokens per CJK character, roughly 4 Latin characters per token), not a provider count"));
}

const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af\uff00-\uffef]/;

export function estimateTokens(text: string, harness?: string | null): number {
  if (text === "") return 0;
  const cjkFactor = harness ? (HARNESS_CJK_FACTOR[harness] ?? 0.9) : 0.9;
  let tokens = 0;
  let latinRun = 0;
  const flush = (): void => {
    tokens += latinRun / 4;
    latinRun = 0;
  };
  for (const char of text) {
    if (CJK.test(char)) {
      flush();
      tokens += cjkFactor;
    } else if (/\s/.test(char)) {
      flush();
      tokens += 0.25;
    } else if (/[A-Za-z]/.test(char)) {
      latinRun += 1;
    } else {
      flush();
      tokens += 0.5;
    }
  }
  flush();
  return Math.max(1, Math.ceil(tokens));
}
