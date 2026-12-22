/**
 * CT3 NexusMemory 旧记忆只读扫描与逐项确认导入（CT3_SPEC §6 / D-041）。
 *
 * 安全红线：
 * - `scanLegacy` **只读**：只做 existsSync / statSync / readFileSync，绝不写、删、改任何源文件；
 *   扫描结果也不自动写入记忆库（导入必须由用户逐项确认后调用 `importLegacy`）。
 * - `importLegacy` 采用**整批预检 + 统一写入**：任一项含敏感内容或命中墓碑 → 整批拒绝，不写入任何项。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import type { Store } from "../db.js";
import {
  ERROR_CODES,
  legacyImportBodySchema,
  legacyImportResultSchema,
  legacyScanResultSchema,
  type LegacyCandidate,
  type LegacyImportBody,
  type LegacyImportResult,
  type LegacyScanResult,
  type NxmEntry,
} from "@nexuscore/contracts";
import { HttpError } from "../errors.js";
import { containsSensitiveContent, type MemoryService } from "./service.js";
import { isRuleLike } from "./content.js";
import type { LegacyCandidateKind } from "@nexuscore/contracts";
import { loc } from "@nexuscore/contracts";
import { localized } from "../locale.js";

/** 扫描上限选项（默认值：200 文件 / 1MB / 每文件 10 块）。 */
export interface LegacyScanOptions {
  maxFiles?: number;
  maxFileBytes?: number;
  maxBlocksPerFile?: number;
}

const DEFAULT_MAX_FILES = 200;
const DEFAULT_MAX_FILE_BYTES = 1_000_000;
const DEFAULT_MAX_BLOCKS_PER_FILE = 10;

/** 允许扫描的扩展名（外加精确规则文件名 .cursorrules）。 */
const SUPPORTED_EXTENSIONS = new Set([".md", ".txt", ".mdc"]);
const isSupportedFile = (name: string): boolean => {
  const lower = name.toLowerCase();
  return lower === ".cursorrules" || SUPPORTED_EXTENSIONS.has(extname(lower));
};

/** 递归时跳过的目录名。 */
const SKIPPED_DIRS = new Set([".git", "node_modules"]);

/** 类型启发式（按优先级顺序匹配）。 */
const TYPE_RULES: readonly { type: LegacyCandidate["suggested_type"]; pattern: RegExp }[] = [
  { type: "user", pattern: /偏好|喜欢|习惯|preference/i },
  { type: "feedback", pattern: /纠正|教训|踩坑|错误|失败|lesson|mistake/i },
  { type: "project", pattern: /决策|架构|项目|计划|里程碑|decision|architecture/i },
  { type: "reference", pattern: /https?:\/\/|文档|参考|参考链接|reference|issue/i },
];

/** 作用域启发式：文件名里的用户级词与项目级词。 */
const USER_FILE_PATTERN = /user|memory/;
const PROJECT_FILE_PATTERN = /project|项目/;

function sha1Hex(value: string): string {
  return createHash("sha1").update(value, "utf8").digest("hex");
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

interface Block {
  heading: string | null;
  text: string;
  index: number;
}

/** 按标题/空行切块；标题行只更新 currentHeading 并作为块边界。 */
function splitBlocks(raw: string): Block[] {
  const lines = raw.split(/\r?\n/);
  const blocks: Block[] = [];
  let currentHeading: string | null = null;
  let buffer: string[] = [];

  const flush = (): void => {
    if (buffer.length === 0) return;
    const text = buffer.join("\n").trim();
    buffer = [];
    if (text.length < 30) return;
    blocks.push({ heading: currentHeading, text, index: blocks.length });
  };

  for (const line of lines) {
    const heading = /^#{1,6}\s+(.+)$/.exec(line);
    if (heading !== null) {
      flush();
      currentHeading = (heading[1] ?? "").trim();
      continue;
    }
    if (line.trim() === "") {
      flush();
      continue;
    }
    buffer.push(line);
  }
  flush();
  return blocks;
}

function suggestType(haystack: string): { type: LegacyCandidate["suggested_type"]; matched: boolean } {
  for (const rule of TYPE_RULES) {
    if (rule.pattern.test(haystack)) return { type: rule.type, matched: true };
  }
  return { type: "project", matched: false };
}

function suggestScopeKind(
  absolutePath: string,
): { kind: LegacyCandidate["suggested_scope_kind"]; matched: boolean } {
  const file = basename(absolutePath).toLowerCase();
  const full = absolutePath.toLowerCase();
  if (USER_FILE_PATTERN.test(file) && !PROJECT_FILE_PATTERN.test(file)) {
    return { kind: "user", matched: true };
  }
  if (full.includes("team")) return { kind: "team", matched: true };
  if (full.includes("mission")) return { kind: "mission", matched: true };
  return { kind: "project", matched: false };
}

/**
 * 规则文件：这些文件里的强制约束是规则，不是可被整理合并掉的记忆。
 * 分隔符两边都认：Windows 上 sourcePath 是 C:\...\AGENTS.md，只认
 * 正斜杠会把规则文件整类判成「待判断」（CI run 50686205996 实测）。
 */
const RULE_FILE = /(?:^|[/\\])(?:AGENTS|CLAUDE|GEMINI|CONVENTIONS|RULES)\.md$|\.cursorrules$|\.mdc$|muse-instructions\.md$/i;

/**
 * C15 规则还是记忆。判据就两条：出自规则文件吗、措辞是强制约束吗。
 * 两条都中才是规则；只中一条老实标「待你判断」，不靠置信度公式
 * 替用户拍板——AGENTS.md 里也有项目事实，笔记里也有用户定的规矩。
 */
export function classifyLegacyBlock(
  sourcePath: string,
  text: string,
): { kind: LegacyCandidateKind; reason: string } {
  const ruleFile = RULE_FILE.test(sourcePath);
  const imperative = isRuleLike(text);
  const markers = (text.match(/(?:必须|务必|禁止|不许|一律|always|never|must|do not)/gi) ?? []).length;
  if (ruleFile && imperative) {
    return { kind: "rule", reason: localized(loc("出自规则文件，措辞是强制约束", "From a rules file, and the wording is a hard constraint")) };
  }
  if (ruleFile) return { kind: "unsure", reason: localized(loc("出自规则文件，但这块像事实陈述，不像约束", "From a rules file, but this block reads like a statement of fact, not a constraint")) };
  if (imperative && markers >= 2) {
    return { kind: "unsure", reason: localized(loc("强制措辞不少，但不在规则文件里，可能是你定的规矩也可能只是笔记", "Plenty of imperative wording, but it is not in a rules file — it could be a rule you set, or just notes")) };
  }
  return { kind: "memory", reason: localized(loc("事实陈述", "A statement of fact")) };
}

/** 置信度：0.5 基础 + 类型命中 0.2 + 范围命中 0.1，clamp 到 [0.4, 0.8]，两位小数。 */
function confidenceOf(typeMatched: boolean, scopeMatched: boolean): number {
  const raw = 0.5 + (typeMatched ? 0.2 : 0) + (scopeMatched ? 0.1 : 0);
  const clamped = Math.min(0.8, Math.max(0.4, raw));
  return Math.round(clamped * 100) / 100;
}

/**
 * 只读扫描旧记忆文件，产出候选清单。**不写、不删、不改任何源文件**，也不写记忆库。
 */
export function scanLegacy(paths: string[], options?: LegacyScanOptions): LegacyScanResult {
  const maxFiles = options?.maxFiles ?? DEFAULT_MAX_FILES;
  const maxFileBytes = options?.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const maxBlocksPerFile = options?.maxBlocksPerFile ?? DEFAULT_MAX_BLOCKS_PER_FILE;

  const candidates: LegacyCandidate[] = [];
  const skipped: string[] = [];
  const seenExcerpts = new Set<string>();
  let scannedFiles = 0;
  let readFileCount = 0;

  const collectFile = (file: string): void => {
    const absolute = resolve(file);
    if (!isSupportedFile(basename(absolute))) {
      skipped.push(`${file}: unsupported`);
      return;
    }
    let size: number;
    try {
      size = statSync(absolute).size;
    } catch {
      skipped.push(`${file}: unreadable`);
      return;
    }
    if (size > maxFileBytes) {
      skipped.push(`${file}: too_large`);
      return;
    }
    let raw: string;
    try {
      raw = readFileSync(absolute, "utf8");
    } catch {
      skipped.push(`${file}: unreadable`);
      return;
    }
    if (raw.startsWith("\uFEFF")) raw = raw.slice(1);
    scannedFiles += 1;

    const blocks = splitBlocks(raw);
    const usable = blocks.slice(0, maxBlocksPerFile);
    if (blocks.length > maxBlocksPerFile) {
      skipped.push(`${file}: blocks_truncated`);
    }

    for (const block of usable) {
      const excerpt = block.text.replace(/\s+/g, " ").slice(0, 200);
      const excerptHash = sha1Hex(excerpt);
      if (seenExcerpts.has(excerptHash)) continue;
      seenExcerpts.add(excerptHash);

      const firstLine = block.text.split(/\r?\n/)[0] ?? "";
      const title = block.heading ?? (firstLine.length > 0 ? firstLine.slice(0, 80) : basename(absolute));
      const { type, matched: typeMatched } = suggestType(`${title}\n${excerpt}`);
      const { kind, matched: scopeMatched } = suggestScopeKind(absolute);
      const classified = classifyLegacyBlock(absolute, block.text);
      candidates.push({
        candidate_id: `legacy:${sha1Hex(`${absolute}|${block.index}`).slice(0, 12)}`,
        source_path: absolute,
        excerpt,
        suggested_type: type,
        suggested_scope_kind: kind,
        confidence: confidenceOf(typeMatched, scopeMatched),
        kind: classified.kind,
        kind_reason: classified.reason,
        body_md: block.text,
        title: title.slice(0, 200),
      });
    }
  };

  const walk = (dir: string, rootPath: string): boolean => {
    // 返回 false 表示已达文件上限，调用方停止枚举。
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      skipped.push(`${dir}: unreadable`);
      return true;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.name.startsWith(".") && entry.name.toLowerCase() !== ".cursorrules" && entry.name !== ".cursor") continue;
      const full = `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (SKIPPED_DIRS.has(entry.name)) continue;
        if (!walk(full, rootPath)) return false;
        continue;
      }
      if (!entry.isFile()) continue;
      if (!isSupportedFile(entry.name)) continue;
      if (readFileCount >= maxFiles) {
        skipped.push(`${rootPath}: truncated_at_${maxFiles}`);
        return false;
      }
      readFileCount += 1;
      collectFile(full);
    }
    return true;
  };

  for (const input of paths) {
    const absolute = resolve(input);
    if (!existsSync(absolute)) {
      skipped.push(`${input}: not_found`);
      continue;
    }
    let isDirectory = false;
    try {
      isDirectory = statSync(absolute).isDirectory();
    } catch {
      skipped.push(`${input}: unreadable`);
      continue;
    }
    if (isDirectory) {
      walk(absolute, input);
    } else {
      if (readFileCount >= maxFiles) {
        skipped.push(`${input}: truncated_at_${maxFiles}`);
        continue;
      }
      readFileCount += 1;
      collectFile(absolute);
    }
  }

  return legacyScanResultSchema.parse({
    candidates,
    scanned_files: scannedFiles,
    skipped,
  });
}

/**
 * 用户逐项确认后的导入：整批预检（敏感内容 / 墓碑防复活）通过后统一写入。
 * 幂等键缺省为 `legacy:<sha256(source_path + "|" + body_md) 前 16 字节>`，重复导入不新增条目。
 */
export function importLegacy(
  memory: MemoryService,
  scopeId: string,
  body: LegacyImportBody,
): LegacyImportResult {
  const parsed = legacyImportBodySchema.parse(body);
  const scope = memory.store.getMemoryScope(scopeId);
  if (scope === undefined) {
    throw new HttpError(ERROR_CODES.MEMORY_SCOPE_NOT_FOUND, loc(`记忆作用域不存在: ${scopeId}`, `Memory scope doesn't exist: ${scopeId}`));
  }

  // ---------- 整批预检（任一失败则不写入任何项） ----------
  const upsertBodies = parsed.items.map((item) => ({
    scope_id: scopeId,
    type: item.type,
    title: item.title,
    summary: item.summary.length > 0 ? item.summary : item.body_md.replace(/\s+/g, " ").trim().slice(0, 200),
    body_md: item.body_md,
    tags: item.tags,
    source_refs: [item.source_path],
    idempotency_key:
      item.idempotency_key ?? `legacy:${sha256Hex(`${item.source_path}|${item.body_md}`).slice(0, 16)}`,
    change_reason: "legacy import",
  }));

  for (const upsert of upsertBodies) {
    if (containsSensitiveContent(upsert.title) || containsSensitiveContent(upsert.summary) || containsSensitiveContent(upsert.body_md)) {
      throw new HttpError(
        ERROR_CODES.MEMORY_SENSITIVE_CONTENT,
        loc("导入内容含疑似凭据/敏感内容，已拒绝整批导入", "The import contains suspected credentials or sensitive content, so the whole batch was refused"),
        loc("移除敏感内容后重试", "Remove the sensitive content and try again"),
      );
    }
  }

  for (const upsert of upsertBodies) {
    const tomb = memory.store.findTombstoneByIdempotency(scopeId, upsert.idempotency_key);
    if (tomb !== undefined) {
      throw new HttpError(ERROR_CODES.MEMORY_CONFLICT, loc("导入项对应的记忆已被遗忘，不可复活", "The memory an imported item points at has been forgotten and can't come back"), null);
    }
  }

  // ---------- 统一写入 ----------
  // C15：规则走规则审批，不进记忆库。以前 AGENTS.md 的强制约束被切块
  // 打成普通记忆，等 AutoDream 哪天把它们合并归档掉。
  let created = 0;
  let updated = 0;
  const entries: NxmEntry[] = [];
  const ruleProposalIds: string[] = [];
  const existingProposals = memory.store.listMemoryRuleProposals(scopeId);
  memory.store.transaction(() => {
    for (const [index, upsert] of upsertBodies.entries()) {
      if (parsed.items[index]?.kind === "rule") {
        const proposedRule = upsert.body_md.slice(0, 2000);
        const dup = existingProposals.find(
          (p) => p.title === upsert.title && p.proposed_rule === proposedRule && p.status === "pending_approval",
        );
        if (dup !== undefined) {
          ruleProposalIds.push(dup.id);
          continue;
        }
        const proposal = memory.proposeRule({ kind: "owner" }, {
          scope_id: scopeId,
          title: upsert.title,
          rationale: `从旧规则文件 ${upsert.source_refs[0] ?? ""} 导入的强制约束。批准之前它既不是规则也不是记忆。`,
          proposed_rule: proposedRule,
          source_entry_ids: [],
        });
        ruleProposalIds.push(proposal.id);
        continue;
      }
      const result = memory.upsertEntry({ kind: "owner" }, upsert, { trust: "import" });
      if (result.created) created += 1;
      else updated += 1;
      entries.push(result.entry);
    }
  });

  return legacyImportResultSchema.parse({ created, updated, entries, rule_proposal_ids: ruleProposalIds });
}

/**
 * C15 旧表退役：主库 CT0 的 memory_entries/memory_sources 迁进记忆库
 * 后删表。「没人再写旧表」不是结构保证，表没了才是。删之前把存量行
 * 整份快照到 memory/legacy-main-tables-snapshot.json（0600），迁错了
 * 还能对账；迁移按 legacy-main:<id> 幂等，中途崩了重跑不重复。
 * 敏感内容命中的行不进记忆库，但快照里留着，用户自己处置。
 */
export function migrateLegacyMainMemory(
  store: Store,
  memory: MemoryService,
  dataDir: string,
): { migrated: number; skipped: number; dropped: boolean } {
  const tables = store.db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('memory_entries', 'memory_sources')")
    .all() as unknown as { name: string }[];
  if (tables.length === 0) return { migrated: 0, skipped: 0, dropped: false };
  const has = (name: string): boolean => tables.some((t) => t.name === name);
  const entries = has("memory_entries")
    ? (store.db.prepare("SELECT * FROM memory_entries").all() as unknown as Record<string, unknown>[])
    : [];
  const sources = has("memory_sources")
    ? (store.db.prepare("SELECT * FROM memory_sources").all() as unknown as Record<string, unknown>[])
    : [];
  if (entries.length > 0 || sources.length > 0) {
    const dir = join(dataDir, "memory");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "legacy-main-tables-snapshot.json"),
      JSON.stringify({ exported_at: new Date().toISOString(), memory_entries: entries, memory_sources: sources }, null, 2),
      { encoding: "utf8", mode: 0o600 },
    );
  }
  let migrated = 0;
  let skipped = 0;
  let unexpectedFailures = 0;
  for (const row of entries) {
    const id = String(row["id"] ?? "");
    const missionId = typeof row["mission_id"] === "string" ? row["mission_id"] : null;
    const scopeId = missionId ? `scope_mission_${missionId}` : "scope_user_default";
    if (missionId) {
      memory.ensureScopeById(scopeId, {
        kind: "mission", owner: "owner",
        name: `使命：${missionId}`.slice(0, 120), access_policy: "granted",
      });
    }
    const layer = String(row["layer"] ?? "");
    const type = (["user", "feedback", "project", "reference"].includes(layer) ? layer : "project") as
      "user" | "feedback" | "project" | "reference";
    const refs = sources
      .filter((source) => source["memory_id"] === id)
      .map((source) => String(source["ref"] ?? ""))
      .filter(Boolean);
    try {
      const result = memory.upsertEntry({ kind: "owner" }, {
        scope_id: scopeId,
        type,
        title: String(row["title"] ?? "旧记忆").slice(0, 200) || "旧记忆",
        summary: "",
        body_md: String(row["content"] ?? "") || "（旧条目正文为空）",
        tags: ["legacy-main"],
        source_refs: refs,
        confidence: typeof row["confidence"] === "number" ? Math.min(1, Math.max(0, row["confidence"])) : null,
        expires_at: typeof row["expires_at"] === "string" ? row["expires_at"] : null,
        idempotency_key: `legacy-main:${id}`.slice(0, 120),
        change_reason: "主库旧表退役迁移",
      }, { trust: "import" });
      if (row["status"] !== "active" && result.entry.status === "active") {
        memory.forget({ kind: "owner" }, scopeId, result.entry.id, {
          reason: "旧表里就不是活跃状态", mode: "archive",
        });
      }
      migrated += 1;
    } catch (error) {
      if (
        error instanceof HttpError &&
        (error.code === ERROR_CODES.MEMORY_SENSITIVE_CONTENT || error.code === ERROR_CODES.MEMORY_CONFLICT)
      ) {
        skipped += 1; // 敏感/墓碑：快照里留着，不硬塞进记忆库。
      } else {
        skipped += 1;
        unexpectedFailures += 1;
      }
    }
  }
  if (unexpectedFailures > 0) {
    return { migrated, skipped, dropped: false };
  }
  store.db.exec("DROP TABLE IF EXISTS memory_sources; DROP TABLE IF EXISTS memory_entries;");
  return { migrated, skipped, dropped: true };
}
