import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, type Dirent } from "node:fs";
import { homedir } from "node:os";
import { join, relative, sep } from "node:path";
import { loc, type BackupCategory } from "@nexuscore/contracts";
import { localized } from "../locale.js";
import type { Store } from "../db.js";
import { CATALOG } from "../install/catalog.js";
import { readDshSlots } from "../install/slots.js";
import type { BackupManifest, ManifestEntry } from "./archive.js";
import { snapshotDatabase, snapshotMemoryFile } from "./database.js";
import { effectiveCategories, type ResolvedPreset } from "./presets.js";
import { SecretScanner } from "./secret-content.js";

/**
 * C18 采集：覆盖面按无损换机迁移（推荐默认，待青柠最终点头），
 * 秘密判定全走内容扫描。
 *
 * 无损包里有：主库整库一致性快照（应用设置、执行器实例、供应商、
 * 团队/成员/任务/消息、使命/周期/决策、预算账本、通知、画像、
 * 会话全在表里）、NexusMemory 全库、团队信箱文件、各 Harness 的
 * 受管目录和实例 home、外部原配置与 prompts/skills/memory 树。
 * 不进包的也写清：OAuth 刷新令牌（记「要重新登录」）、本机身份令牌、
 * 安装状态、缓存日志、隔离 worktree（那是代码仓库的副本，不是数据）。
 *
 * 每一份内容入包前都过 SecretScanner，包括目录树里的每个文件和
 * 会话事件——审计四条漏路全在这一步堵。含密钥包把原值抽进加密的
 * 秘密清单；无密码包遮盖并列明，成品还会再扫一遍（service.ts）。
 */

const MAX_FILE_BYTES = 5 * 1024 * 1024;
// 双版声明，出门时 localized() 解析；清单里存的是备份当时那门语言。
export const MIGRATION_NOTE = loc(
  "无损换机迁移是当前按推荐默认推进的覆盖面，还待青柠最终点头；点头前名字和内容先按这个口径对齐。",
  "Lossless machine-to-machine migration is the recommended scope we're building to, and it still awaits Qingning's final sign-off; until then, names and content already line up with that scope.",
);

export interface CollectInput {
  store: Store;
  dataDir: string;
  homeDir?: string;
  scope: { mode: "all" | "harnesses"; harnesses: string[] };
  preset: ResolvedPreset;
  include_sessions: boolean;
  excluded_session_ids?: ReadonlySet<string>;
  /** C5 凭据库入口。没给就采不到 API Key，清单会明说。 */
  credentials?: { listRefs(): string[]; resolve(ref: string): string | null };
  /** 签名私钥的引用，永远不进包。 */
  exclude_credential_ref?: string | null;
  now?: () => string;
}

export interface CollectedFile {
  path: string;
  data: Buffer;
  sha256: string;
  size: number;
  harness_id: string;
  category: string;
}

export interface DshPluginManifest {
  slot_id: string;
  version: string | null;
  profiles: { profile: string; plugins: { name: string; version: string }[] }[];
}

export interface CollectResult {
  files: CollectedFile[];
  manifest: BackupManifest;
  dsh_plugins: DshPluginManifest[];
  contains_secrets: boolean;
}

interface Skip { harness_id: string; category: string; reason: string }
interface Relogin { harness_id: string; path: string; reason: string }

/** OAuth/登录态文件：刷新令牌跨机搬运可能触发厂商风控，永远不进包。 */
const OAUTH_FILES = new Set([".credentials.json", "auth.json", "grok-oauth.json", "oauth.json"]);
/** 受管 home 里不算数据的目录：缓存、日志、Harness 自己的会话历史、临时文件。 */
const SKIP_DIRS = new Set(["cache", "caches", "logs", "log", "tmp", "temp", "node_modules", ".git", "sessions", "projects", "history", "shell-snapshots", "statsig", "telemetry", "isolations"]);

class Collector {
  readonly files: CollectedFile[] = [];
  readonly skipped: Skip[] = [];
  readonly relogin: Relogin[] = [];
  readonly scanner: SecretScanner;
  private readonly seen = new Set<string>();

  constructor(readonly input: CollectInput, readonly home: string) {
    this.scanner = new SecretScanner(input.preset.categories.includes("secrets"));
  }

  get includeSecrets(): boolean { return this.input.preset.categories.includes("secrets"); }

  skip(harness_id: string, category: string, reason: string): void {
    this.skipped.push({ harness_id, category, reason });
  }

  /** 扫描后入包。扫出「整份不入包」（坏 JSON/二进制带钥匙）就记跳过。 */
  push(path: string, raw: Buffer, harnessId: string, category: string, kind: "json" | "text" | "auto" = "auto", prescanned = false): void {
    if (this.seen.has(path)) return;
    const data = prescanned ? raw : this.scanner.scanFile(path, raw, kind);
    if (data === null) {
      this.skip(harnessId, category, localized(loc(`${path} 含无法安全遮盖的秘密（坏 JSON 或二进制），整份没进包`, `${path} contains secrets that can't be redacted safely (broken JSON or binary), so the whole file stayed out`)));
      return;
    }
    this.seen.add(path);
    this.files.push({
      path, data, size: data.length,
      sha256: createHash("sha256").update(data).digest("hex"),
      harness_id: harnessId, category,
    });
  }

  pushJson(path: string, value: unknown, harnessId: string, category: string, exemptKeys?: ReadonlySet<string>): void {
    const scanned = this.scanner.scanJsonValue(path, value, "", exemptKeys);
    this.push(path, Buffer.from(`${JSON.stringify(scanned, null, 2)}\n`, "utf8"), harnessId, category, "auto", true);
  }

  tree(root: string, archiveBase: string, harnessId: string, category: string, opts: { skipDirs?: boolean; skipTop?: ReadonlySet<string>; filterOauth?: boolean } = {}): number {
    let count = 0;
    const filterOauth = opts.filterOauth !== false;
    const walk = (dir: string): void => {
      let entries: Dirent[];
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        const full = join(dir, entry.name);
        const stat = safeStat(full);
        if (stat === undefined) continue;
        if (stat.isSymbolicLink()) { this.skip(harnessId, category, localized(loc(`跳过符号链接 ${entry.name}`, `Skipped symlink ${entry.name}`))); continue; }
        if (stat.isDirectory()) {
          if (dir === root && opts.skipTop?.has(entry.name)) continue;
          if (opts.skipDirs === true && SKIP_DIRS.has(entry.name)) continue;
          walk(full);
          continue;
        }
        if (!stat.isFile()) continue;
        const rel = relative(root, full).split(sep).join("/");
        if (filterOauth && OAUTH_FILES.has(entry.name)) {
          this.relogin.push({ harness_id: harnessId, path: rel, reason: localized(loc("OAuth 登录态不进包，恢复后走官方登录", "OAuth sign-ins don't go into the package; sign in again through the official flow after restoring")) });
          continue;
        }
        if (stat.size > MAX_FILE_BYTES) { this.skip(harnessId, category, localized(loc(`单文件超过 5MB: ${rel}`, `A single file exceeds 5MB: ${rel}`))); continue; }
        let data: Buffer;
        try {
          data = readFileSync(full);
        } catch (error) {
          this.skip(harnessId, category, localized(loc(`读取失败已跳过 ${rel}：${error instanceof Error ? error.message : String(error)}`, `Skipped unreadable file ${rel}: ${error instanceof Error ? error.message : String(error)}`)));
          continue;
        }
        const kind = entry.name.endsWith(".json") ? "json" : "auto";
        this.push(`${archiveBase}/${rel}`, data, harnessId, category, kind);
        count += 1;
      }
    };
    walk(root);
    return count;
  }
}

export async function collectBackup(input: CollectInput): Promise<CollectResult> {
  const home = input.homeDir ?? homedir();
  const now = input.now ?? (() => new Date().toISOString());
  const harnesses = input.scope.mode === "all" ? CATALOG.map((e) => e.id) : [...input.scope.harnesses];
  const c = new Collector(input, home);
  const categories = new Set(input.preset.categories);
  const excludedSessions = input.excluded_session_ids ?? new Set<string>();
  let dshPlugins: DshPluginManifest[] = [];
  const sessionSummary: { harness_id: string; sessions: number; turns: number; events: number; bytes: number }[] = [];
  const databaseSummary: { kind: string; tables: number; rows: number }[] = [];
  const databaseNotes: string[] = [];

  if (categories.has("database") && input.scope.mode === "all") {
    const main = snapshotDatabase(input.store.db, "nexuscore-database", { excludedSessionIds: excludedSessions, now });
    c.pushJson("payload/database/nexuscore.json", main, "app", "database", new Set(["key"]));
    databaseSummary.push({ kind: main.kind, tables: Object.keys(main.tables).length, rows: Object.values(main.tables).reduce((n, t) => n + t.rows.length, 0) });
    databaseNotes.push(...main.notes);
    const memory = snapshotMemoryFile(join(input.dataDir, "memory", "memory.sqlite3"), { excludedSessionIds: excludedSessions, now });
    if (memory !== null) {
      c.pushJson("payload/database/nexusmemory.json", memory, "app", "database", new Set(["key"]));
      databaseSummary.push({ kind: memory.kind, tables: Object.keys(memory.tables).length, rows: Object.values(memory.tables).reduce((n, t) => n + t.rows.length, 0) });
    } else {
      c.skip("app", "database", localized(loc("NexusMemory 库还不存在", "The NexusMemory database doesn't exist yet")));
    }
    // 团队信箱文件（投递行指着它们）；隔离 worktree 是仓库副本，不进。
    c.tree(join(input.dataDir, "teams"), "payload/managed/teams", "app", "database", { skipDirs: true, filterOauth: false });
    // C15 记忆视图：库里只有账本和哈希，用户手改了还没导入的那份
    // 只在这些 Markdown 里。不带的话换机就把手改无声弄丢，还留一本
    // 指向源机器路径的账。视图路径由作用域/条目现算，换机对得上。
    c.tree(join(input.dataDir, "memory", "views"), "payload/memory-views", "app", "database", { filterOauth: false });
    // 第七阶段线一：附件和产物 diff 的本体。行在库里、文件不带的话，
    // 换机后每张截图都是断链。私有/关记忆会话的目录整棵不进包；
    // 单文件超 5MB 的按收集器的老规矩跳过并写进清单，不悄悄丢。
    c.tree(join(input.dataDir, "attachments"), "payload/managed/attachments", "app", "database", { skipTop: excludedSessions, filterOauth: false });
    c.tree(join(input.dataDir, "artifacts"), "payload/managed/artifacts", "app", "database", { skipTop: excludedSessions, filterOauth: false });
  } else if (categories.has("database")) {
    c.skip("app", "database", localized(loc("数据库只在「全部」范围里备份——半个库恢复出来是坏数据", "The database only backs up in the full scope — half a database restores as broken data")));
  } else if (input.scope.mode === "all") {
    // 没选数据库时至少带应用设置（含收回服务端的外观/主题/置顶）。
    c.pushJson("payload/app_settings/kv.json", { entries: input.store.listKv() }, "app", "app_settings", new Set(["key"]));
  }

  for (const harnessId of harnesses) {
    const wanted = new Set(effectiveCategories(input.preset, harnessId, { includeAppSettings: false }));
    if (wanted.has("settings")) {
      collectManaged(c, harnessId);
      collectExternal(c, harnessId, "settings");
    }
    for (const category of ["prompts", "skills", "memory"] as const) {
      if (wanted.has(category)) collectExternal(c, harnessId, category);
    }
    if (wanted.has("secrets")) collectExternal(c, harnessId, "secrets");
    if (wanted.has("plugins")) {
      if (harnessId === "dsh") dshPlugins = collectDshPlugins(c);
      else c.skip(harnessId, "plugins", localized(loc("该执行器没有插件", "This executor has no plugins")));
    }
    if (input.include_sessions && !categories.has("database")) {
      collectSessions(c, harnessId, sessionSummary, excludedSessions);
    }
  }
  if (categories.has("settings")) collectInstanceHomes(c, harnesses);

  // API Key：凭据库里的引用逐把取。库锁着 resolve 会抛——含密钥包采不到
  // 钥匙就该整个失败，不能产出一个「说了含 Key 其实没有」的包。
  const credentials: { ref: string; value: string }[] = [];
  if (c.includeSecrets) {
    if (input.credentials === undefined) {
      c.skip("app", "secrets", localized(loc("凭据库入口没接上，API Key 没进包", "The credential store isn't wired up, so API keys didn't go into the package")));
    } else {
      for (const ref of input.credentials.listRefs()) {
        if (ref === input.exclude_credential_ref) continue;
        const value = input.credentials.resolve(ref);
        if (value !== null) credentials.push({ ref, value });
      }
    }
  }
  const containsSecrets = Object.keys(c.scanner.substitutions).length > 0 || credentials.length > 0;
  if (containsSecrets) {
    // 秘密清单本身不过扫描器，它就是秘密；加密由归档层保证，密码闸在 service。
    const body = Buffer.from(JSON.stringify({ version: 1, substitutions: c.scanner.substitutions, credentials }, null, 2), "utf8");
    c.files.push({
      path: "payload/secrets/secrets.json", data: body, size: body.length,
      sha256: createHash("sha256").update(body).digest("hex"), harness_id: "app", category: "secrets",
    });
  }

  const entries: ManifestEntry[] = c.files.map((f) => ({
    path: f.path, size: f.size, sha256: f.sha256, harness_id: f.harness_id, category: f.category,
  }));
  const manifest: BackupManifest = {
    format_version: 2,
    kind: "backup",
    created_at: now(),
    app_version: "0.1.0",
    platform: process.platform,
    scope: { mode: input.scope.mode, harnesses },
    preset: { id: input.preset.preset_id, label: input.preset.label, categories: input.preset.categories, user_preset_id: input.preset.user_preset_id },
    include_sessions: input.include_sessions || categories.has("database"),
    contains_secrets: containsSecrets,
    contains_credentials: credentials.length > 0,
    credential_count: credentials.length,
    requires_password: containsSecrets,
    migration_note: localized(MIGRATION_NOTE),
    harnesses,
    entries,
    skipped: c.skipped,
    relogin_required: c.relogin,
    redacted_secrets: c.includeSecrets ? [] : c.scanner.findings,
    secret_locations: c.includeSecrets ? c.scanner.findings : [],
    database: databaseSummary,
    database_notes: databaseNotes,
    dsh_plugins: dshPlugins,
    session_summary: sessionSummary,
  };
  return { files: c.files, manifest, dsh_plugins: dshPlugins, contains_secrets: containsSecrets };
}

function collectManaged(c: Collector, harnessId: string): void {
  const base = join(c.input.dataDir, "harness", harnessId);
  for (const name of ["config.json", "slots.json"]) {
    const data = readRegular(join(base, name));
    if (data === undefined) continue;
    if (name === "slots.json") {
      // 槽位表是本机安装状态（源机绝对路径）。进包留档可以，恢复不写回，
      // 清单明说，免得用户以为槽位会跟着走。
      c.skip(harnessId, "settings", localized(loc("slots.json 是本机安装状态，不进包；新机器上重新发现槽位", "slots.json is this machine's install state and doesn't go in; slots get rediscovered on the new machine")));
      continue;
    }
    c.push(`payload/managed/harness/${harnessId}/${name}`, data, harnessId, "settings", "json");
  }
  const homeDir = join(base, "home");
  if (safeStat(homeDir)?.isDirectory()) {
    c.tree(homeDir, `payload/managed/harness/${harnessId}/home`, harnessId, "settings", { skipDirs: true });
  }
}

function collectInstanceHomes(c: Collector, harnesses: string[]): void {
  const root = join(c.input.dataDir, "instances");
  let ids: string[] = [];
  try { ids = readdirSync(root); } catch { return; }
  const harnessOf = new Map<string, string>();
  try {
    const rows = c.input.store.db.prepare("SELECT id, harness FROM executor_instances").all() as unknown as { id: string; harness: string }[];
    for (const row of rows) harnessOf.set(row.id, row.harness);
  } catch { /* 实例表还没建 */ }
  for (const id of ids) {
    const harnessId = harnessOf.get(id) ?? "app";
    if (c.input.scope.mode !== "all" && !harnesses.includes(harnessId)) continue;
    if (harnessId !== "app" && !effectiveCategories(c.input.preset, harnessId, { includeAppSettings: false }).includes("settings")) continue;
    const homeDir = join(root, id, "home");
    if (!safeStat(homeDir)?.isDirectory()) continue;
    c.tree(homeDir, `payload/managed/instances/${id}/home`, harnessId, "settings", { skipDirs: true });
  }
}

interface SourceSpec { category: BackupCategory; paths: string[]; kind: "json" | "text" | "tree" | "oauth" }

/**
 * 外部原配置的已知路径。受管目录和实例 home 是主路（以实例为单位收，
 * 不靠这张表），这张表只收用户自己在 ~/.claude 这类地方攒的东西。
 * 没验过的路径不编：Antigravity 只有 settings 是实测过的。
 */
const EXTERNAL: Record<string, SourceSpec[]> = {
  "cc-haha": [
    { category: "settings", paths: [".claude/cc-haha/providers.json", ".claude/cc-haha/settings.json"], kind: "json" },
    { category: "secrets", paths: [".claude/cc-haha/grok-oauth.json"], kind: "oauth" },
  ],
  mcode: [
    { category: "settings", paths: [".minimax/config.yaml"], kind: "text" },
    { category: "skills", paths: [".minimax/skills"], kind: "tree" },
    { category: "memory", paths: [".minimax/memory"], kind: "tree" },
    { category: "secrets", paths: [".minimax/auth.json"], kind: "oauth" },
  ],
  codex: [
    { category: "settings", paths: [".codex/config.toml"], kind: "text" },
    { category: "prompts", paths: [".codex/prompts"], kind: "tree" },
    { category: "skills", paths: [".codex/skills"], kind: "tree" },
    { category: "secrets", paths: [".codex/auth.json"], kind: "oauth" },
  ],
  "claude-code": [
    { category: "settings", paths: [".claude/settings.json"], kind: "json" },
    { category: "prompts", paths: [".claude/commands"], kind: "tree" },
    { category: "skills", paths: [".claude/skills"], kind: "tree" },
    { category: "memory", paths: [".claude/memory"], kind: "tree" },
    { category: "secrets", paths: [".claude/.credentials.json"], kind: "oauth" },
  ],
  antigravity: [
    { category: "settings", paths: [".gemini/antigravity-cli/settings.json"], kind: "json" },
  ],
};

export function hermesHome(home: string, dataDir: string): string {
  const config = readRegular(join(dataDir, "harness", "hermes", "config.json"));
  if (config !== undefined) {
    try {
      const parsed: unknown = JSON.parse(config.toString("utf8"));
      if (parsed !== null && typeof parsed === "object" && typeof (parsed as { home?: unknown }).home === "string") {
        return (parsed as { home: string }).home;
      }
    } catch { /* 配置坏了就退回默认目录 */ }
  }
  return join(home, ".hermes");
}

function collectExternal(c: Collector, harnessId: string, category: BackupCategory): void {
  if (harnessId === "hermes") {
    const root = hermesHome(c.home, c.input.dataDir);
    const map: Partial<Record<BackupCategory, { rel: string; kind: SourceSpec["kind"] }>> = {
      settings: { rel: "config.yaml", kind: "text" },
      skills: { rel: "skills", kind: "tree" },
      memory: { rel: "memories", kind: "tree" },
      secrets: { rel: ".env", kind: "text" }, // .env 里是 API Key，不是 OAuth；扫描器抽值
    };
    const spec = map[category];
    if (spec === undefined) { c.skip(harnessId, category, localized(loc("该执行器没有这一类内容", "This executor has nothing in this category"))); return; }
    takeSource(c, root, harnessId, category, spec.rel, spec.kind);
    return;
  }
  const specs = (EXTERNAL[harnessId] ?? []).filter((s) => s.category === category);
  if (specs.length === 0) {
    if (category !== "secrets") c.skip(harnessId, category, localized(loc("该执行器没有已知的外部原配置路径（受管目录照常收）", "This executor has no known external original configuration path (the managed directory is still collected)")));
    return;
  }
  for (const spec of specs) for (const rel of spec.paths) takeSource(c, c.home, harnessId, category, rel, spec.kind);
}

function takeSource(c: Collector, root: string, harnessId: string, category: BackupCategory, rel: string, kind: SourceSpec["kind"]): void {
  const full = join(root, ...rel.split("/"));
  const stat = safeStat(full);
  if (stat === undefined) { c.skip(harnessId, category, localized(loc(`${rel} 不存在`, `${rel} doesn't exist`))); return; }
  if (kind === "oauth") {
    c.relogin.push({ harness_id: harnessId, path: rel, reason: localized(loc("OAuth 登录态不进包，恢复后走官方登录", "OAuth sign-ins don't go into the package; sign in again through the official flow after restoring")) });
    return;
  }
  const archivePath = `payload/external/${harnessId}/${rel}`;
  if (kind === "tree") {
    if (!stat.isDirectory()) { c.skip(harnessId, category, localized(loc(`${rel} 不是目录`, `${rel} isn't a directory`))); return; }
    c.tree(full, archivePath, harnessId, category, { filterOauth: false });
    return;
  }
  if (!stat.isFile()) { c.skip(harnessId, category, localized(loc(`${rel} 不是文件`, `${rel} isn't a file`))); return; }
  if (stat.size > MAX_FILE_BYTES) { c.skip(harnessId, category, localized(loc(`${rel} 超过 5MB`, `${rel} exceeds 5MB`))); return; }
  let data: Buffer;
  try {
    data = readFileSync(full);
  } catch (error) {
    c.skip(harnessId, category, localized(loc(`读取失败已跳过 ${rel}：${error instanceof Error ? error.message : String(error)}`, `Skipped unreadable file ${rel}: ${error instanceof Error ? error.message : String(error)}`)));
    return;
  }
  c.push(archivePath, data, harnessId, category, kind === "json" ? "json" : "text");
}

function collectDshPlugins(c: Collector): DshPluginManifest[] {
  const slots = readDshSlots(c.input.dataDir);
  if (slots.length === 0) { c.skip("dsh", "plugins", localized(loc("没有槽位", "No slots"))); return []; }
  const manifests: DshPluginManifest[] = [];
  for (const slot of slots) {
    const profilesDir = join(slot.dshHome, "profiles");
    const names = listDirNames(profilesDir).filter((n) => safeStat(join(profilesDir, n))?.isDirectory());
    const profiles: DshPluginManifest["profiles"] = [];
    for (const profile of names) {
      const dir = join(profilesDir, profile);
      const pkg = readRegular(join(dir, "package.json"));
      profiles.push({ profile, plugins: pkg === undefined ? [] : packageDeps(pkg) });
      const lock = readRegular(join(dir, "package-lock.json"));
      if (lock !== undefined) c.push(`payload/dsh-plugins/${slot.id}/${profile}/package-lock.json`, lock, "dsh", "plugins", "json");
      // 插件设置：文本类文件逐个扫，node_modules 不进（清单重装）。
      const walk = (d: string): void => {
        let entries: Dirent[];
        try { entries = readdirSync(d, { withFileTypes: true }); } catch { return; }
        for (const entry of entries) {
          if (entry.isSymbolicLink()) continue;
          const full = join(d, entry.name);
          if (entry.isDirectory()) { if (entry.name !== "node_modules") walk(full); continue; }
          if (!entry.isFile() || entry.name === "package-lock.json" || entry.name === "package.json") continue;
          const ext = entry.name.split(".").at(-1) ?? "";
          if (!["json", "yaml", "yml", "toml", "env"].includes(ext)) continue;
          const data = readRegular(full);
          if (data === undefined) continue;
          const rel = relative(dir, full).split(sep).join("/");
          c.push(`payload/dsh-plugins/${slot.id}/${profile}/${rel}`, data, "dsh", "plugins", ext === "json" ? "json" : "text");
        }
      };
      walk(dir);
    }
    if (names.length === 0) c.skip("dsh", "plugins", localized(loc(`槽位 ${slot.id} 没有 profile`, `Slot ${slot.id} has no profile`)));
    manifests.push({ slot_id: slot.id, version: slot.version === "" ? null : slot.version, profiles });
  }
  c.pushJson("payload/dsh-plugins/manifest.json", manifests, "dsh", "plugins");
  return manifests;
}

function packageDeps(data: Buffer): { name: string; version: string }[] {
  let parsed: unknown;
  try { parsed = JSON.parse(data.toString("utf8")); } catch { return []; }
  if (parsed === null || typeof parsed !== "object") return [];
  const out: { name: string; version: string }[] = [];
  for (const field of ["dependencies", "devDependencies"]) {
    const deps = (parsed as Record<string, unknown>)[field];
    if (deps === null || typeof deps !== "object") continue;
    for (const [name, version] of Object.entries(deps as Record<string, unknown>)) {
      out.push({ name, version: typeof version === "string" ? version : String(version) });
    }
  }
  return out;
}

function collectSessions(
  c: Collector, harnessId: string,
  summary: { harness_id: string; sessions: number; turns: number; events: number; bytes: number }[],
  excluded: ReadonlySet<string>,
): void {
  const all = c.input.store.backupSessions(harnessId);
  const sessions = all.filter((s) => !excluded.has(s.id));
  if (all.length > sessions.length) {
    c.skip(harnessId, "sessions", localized(loc(`${all.length - sessions.length} 个私有或关了记忆的会话未包含（需要时在备份时显式勾选）`, `${all.length - sessions.length} private or memory-off sessions aren't included (tick them in explicitly when you back up, if you need them)`)));
  }
  if (sessions.length === 0) { if (all.length === 0) c.skip(harnessId, "sessions", localized(loc("没有会话", "No sessions"))); return; }
  const ids = sessions.map((s) => s.id);
  const turns = c.input.store.backupTurns(ids).filter((t) => !["running", "queued", "pending"].includes(t.status));
  const turnIds = new Set(turns.map((t) => t.id));
  const events = c.input.store.backupEvents(ids).filter((e) => e.turn_id === null || turnIds.has(e.turn_id));
  // 漏路四：events 原样导出。入库脱敏之外，导出再扫一道。
  const files: [string, unknown[]][] = [
    ["sessions.ndjson", sessions], ["turns.ndjson", turns], ["events.ndjson", events],
  ];
  let bytes = 0;
  for (const [name, rows] of files) {
    const body = rows.map((r) => JSON.stringify(r)).join("\n");
    const raw = Buffer.from(rows.length === 0 ? "" : `${body}\n`, "utf8");
    bytes += raw.length;
    c.push(`payload/sessions/${harnessId}/${name}`, raw, harnessId, "sessions", "text");
  }
  summary.push({ harness_id: harnessId, sessions: sessions.length, turns: turns.length, events: events.length, bytes });
}

function listDirNames(dir: string): string[] { try { return readdirSync(dir); } catch { return []; } }
function safeStat(path: string): ReturnType<typeof lstatSync> | undefined { try { return lstatSync(path); } catch { return undefined; } }
function readRegular(path: string): Buffer | undefined {
  const stat = safeStat(path);
  if (stat === undefined || !stat.isFile() || stat.isSymbolicLink()) return undefined;
  try {
    return readFileSync(path);
  } catch {
    return undefined;
  }
}
