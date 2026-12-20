import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, type Dirent } from "node:fs";
import { homedir } from "node:os";
import { join, relative, sep } from "node:path";
import type { BackupCategory } from "@nexuscore/contracts";
import type { Store } from "../db.js";
import { CATALOG } from "../install/catalog.js";
import { readDshSlots } from "../install/slots.js";
import type { BackupManifest, ManifestEntry } from "./archive.js";
import { effectiveCategories, type ResolvedPreset } from "./presets.js";
import { localized } from "../locale.js";
import { loc } from "@nexuscore/contracts";

export const SECRET_KEY_RE =
  /(api[-_]?key|apikey|token|secret|password|passwd|authorization|credential|oauth)/i;

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const TEXT_CATEGORIES = new Set(["yaml", "yml", "toml", "env"]);

export interface CollectInput {
  store: Store;
  dataDir: string;
  /** 默认 os.homedir()；测试注入临时目录，避免读真实 home。 */
  homeDir?: string;
  scope: { mode: "all" | "harnesses"; harnesses: string[] };
  preset: ResolvedPreset;
  include_sessions: boolean;
  /** C9：默认排除的会话（私有/关了记忆）。include_private_sessions=true 时调用方传空集。 */
  excluded_session_ids?: ReadonlySet<string>;
  now?: () => string;
}

export interface CollectedFile {
  path: string;
  data: Buffer;
  sha256: string;
  size: number;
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
}

interface Skip {
  harness_id: string;
  category: string;
  reason: string;
}

interface SecretRef {
  harness_id: string;
  path: string;
}

interface SecretBlob {
  archivePath: string;
  json?: Record<string, string>;
  text?: string[];
}

export function stripSecretJson(value: unknown): { clean: unknown; removed: string[] } {
  const removed: string[] = [];
  return { clean: stripValue(value, "", removed), removed };
}

function stripValue(value: unknown, prefix: string, removed: string[]): unknown {
  if (Array.isArray(value)) {
    return value.map((item, index) => stripValue(item, `${prefix}[${index}]`, removed));
  }
  if (value !== null && typeof value === "object") {
    const clean: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const path = prefix === "" ? key : `${prefix}.${key}`;
      if (SECRET_KEY_RE.test(key)) {
        removed.push(path);
        continue;
      }
      clean[key] = stripValue(child, path, removed);
    }
    return clean;
  }
  return value;
}

export function splitSecretLines(text: string): { clean: string; secret: string | null } {
  const clean: string[] = [];
  const secret: string[] = [];
  const lines = text.split(/\r?\n/);
  const trailingNewline = text.endsWith("\n");
  lines.forEach((line, index) => {
    const last = index === lines.length - 1 && line === "" && trailingNewline;
    if (last) return;
    const key = lineKey(line);
    if (key !== null && SECRET_KEY_RE.test(key)) secret.push(line);
    else clean.push(line);
  });
  return {
    clean: clean.length === 0 ? "" : `${clean.join("\n")}\n`,
    secret: secret.length === 0 ? null : `${secret.join("\n")}\n`,
  };
}

/** 行首键名：第一个 `:` 或 `=` 之前，去引号与空白。注释/空行返回 null。 */
function lineKey(line: string): string | null {
  const trimmed = line.trim();
  if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith(";")) return null;
  const match = /^["']?([^"'=:]+?)["']?\s*[:=]/.exec(trimmed);
  return match?.[1]?.trim() ?? null;
}

export async function collectBackup(input: CollectInput): Promise<CollectResult> {
  const home = input.homeDir ?? homedir();
  const now = input.now ?? (() => new Date().toISOString());
  const harnesses =
    input.scope.mode === "all" ? CATALOG.map((entry) => entry.id) : [...input.scope.harnesses];
  const files: CollectedFile[] = [];
  const skipped: Skip[] = [];
  const secretsExcluded: SecretRef[] = [];
  const secrets = new Map<string, SecretBlob>();
  const includeSecrets = input.preset.categories.includes("secrets");

  const keepSecret = (harnessId: string, source: string, blob: SecretBlob): void => {
    secretsExcluded.push({ harness_id: harnessId, path: source });
    if (!includeSecrets) return;
    const existing = secrets.get(blob.archivePath);
    if (existing === undefined) {
      secrets.set(blob.archivePath, blob);
      return;
    }
    if (blob.json !== undefined) Object.assign(existing.json ?? (existing.json = {}), blob.json);
    if (blob.text !== undefined) (existing.text ?? (existing.text = [])).push(...blob.text);
  };

  if (input.scope.mode === "all") {
    collectAppSettings(input.store, files, secretsExcluded);
  }

  const sessionSummary: {
    harness_id: string;
    sessions: number;
    turns: number;
    events: number;
    bytes: number;
  }[] = [];
  let dshPlugins: DshPluginManifest[] = [];

  for (const harnessId of harnesses) {
    const categories = new Set(
      effectiveCategories(input.preset, harnessId, { includeAppSettings: false }),
    );
    if (categories.has("settings")) {
      collectManagedSettings(input.dataDir, harnessId, files, keepSecret);
      collectExternal(home, input.dataDir, harnessId, "settings", files, skipped, keepSecret);
    }
    for (const category of ["prompts", "skills", "memory"] as const) {
      if (!categories.has(category)) continue;
      collectExternal(home, input.dataDir, harnessId, category, files, skipped, keepSecret);
    }
    if (categories.has("secrets")) {
      collectExternal(home, input.dataDir, harnessId, "secrets", files, skipped, keepSecret);
    }
    if (categories.has("plugins")) {
      if (harnessId === "dsh") {
        dshPlugins = collectDshPlugins(input.dataDir, files, skipped, keepSecret);
      } else {
        skipped.push({ harness_id: harnessId, category: "plugins", reason: localized(loc("该执行器没有插件", "This executor has no plugins")) });
      }
    }
    if (input.include_sessions) {
      collectSessions(input.store, harnessId, files, skipped, sessionSummary, input.excluded_session_ids);
    }
  }

  if (includeSecrets) {
    for (const blob of secrets.values()) {
      const body = blob.json !== undefined ? jsonBuffer(blob.json) : Buffer.from(blob.text?.join("") ?? "", "utf8");
      if (body.length === 0) continue;
      pushFile(files, blob.archivePath, body);
    }
  }

  const entries: ManifestEntry[] = files.map((file) => ({
    path: file.path,
    size: file.size,
    sha256: file.sha256,
  }));
  const manifest: BackupManifest = {
    format_version: 1,
    kind: "backup",
    created_at: now(),
    app_version: "0.1.0",
    scope: { mode: input.scope.mode, harnesses },
    preset: {
      id: input.preset.preset_id,
      label: input.preset.label,
      categories: input.preset.categories,
      user_preset_id: input.preset.user_preset_id,
    },
    include_sessions: input.include_sessions,
    contains_secrets: includeSecrets,
    requires_password: includeSecrets,
    harnesses,
    entries,
    skipped,
    secrets_excluded: secretsExcluded,
    dsh_plugins: dshPlugins,
    session_summary: sessionSummary,
  };
  return { files, manifest, dsh_plugins: dshPlugins };
}

function collectAppSettings(store: Store, files: CollectedFile[], excluded: SecretRef[]): void {
  const entries = store.listKv().flatMap((row) => {
    if (SECRET_KEY_RE.test(row.key)) {
      excluded.push({ harness_id: "app", path: `app_kv/${row.key}` });
      return [];
    }
    return [row];
  });
  pushFile(files, "payload/app_settings/kv.json", jsonBuffer({ entries }));
}

function collectManagedSettings(
  dataDir: string,
  harnessId: string,
  files: CollectedFile[],
  keepSecret: (harnessId: string, source: string, blob: SecretBlob) => void,
): void {
  for (const name of ["config.json", "slots.json"]) {
    const full = join(dataDir, "harness", harnessId, name);
    const data = readRegular(full);
    if (data === undefined) continue;
    absorbJson(harnessId, `harness/${harnessId}/${name}`, name, data, files, keepSecret, `payload/harness/${harnessId}/settings/${name}`);
  }
}

interface SourceSpec {
  category: BackupCategory;
  /** 相对 homeDir；hermes 的目录由 dataDir 决定，单独处理。 */
  paths: string[];
  kind: "json" | "text" | "tree" | "secret-file";
}

const EXTERNAL: Record<string, SourceSpec[]> = {
  "cc-haha": [
    { category: "settings", paths: [".claude/cc-haha/providers.json", ".claude/cc-haha/settings.json"], kind: "json" },
    { category: "secrets", paths: [".claude/cc-haha/grok-oauth.json"], kind: "secret-file" },
  ],
  mcode: [
    { category: "settings", paths: [".minimax/config.yaml"], kind: "text" },
    { category: "skills", paths: [".minimax/skills"], kind: "tree" },
    { category: "memory", paths: [".minimax/memory"], kind: "tree" },
    { category: "secrets", paths: [".minimax/auth.json"], kind: "secret-file" },
  ],
  codex: [
    { category: "settings", paths: [".codex/config.toml"], kind: "text" },
    { category: "prompts", paths: [".codex/prompts"], kind: "tree" },
    { category: "skills", paths: [".codex/skills"], kind: "tree" },
    { category: "secrets", paths: [".codex/auth.json"], kind: "secret-file" },
  ],
  "claude-code": [
    { category: "settings", paths: [".claude/settings.json"], kind: "json" },
    { category: "prompts", paths: [".claude/commands"], kind: "tree" },
    { category: "skills", paths: [".claude/skills"], kind: "tree" },
    { category: "memory", paths: [".claude/memory"], kind: "tree" },
    { category: "secrets", paths: [".claude/.credentials.json"], kind: "secret-file" },
  ],
  antigravity: [
    { category: "settings", paths: [".gemini/antigravity-cli/settings.json"], kind: "json" },
  ],
};

function collectExternal(
  home: string,
  dataDir: string,
  harnessId: string,
  category: BackupCategory,
  files: CollectedFile[],
  skipped: Skip[],
  keepSecret: (harnessId: string, source: string, blob: SecretBlob) => void,
): void {
  if (harnessId === "hermes") {
    collectHermes(home, dataDir, category, files, skipped, keepSecret);
    return;
  }
  const specs = (EXTERNAL[harnessId] ?? []).filter((spec) => spec.category === category);
  if (specs.length === 0) {
    if (category !== "secrets") {
      skipped.push({ harness_id: harnessId, category, reason: localized(loc("该执行器没有这一类内容", "This executor has nothing in this category")) });
    }
    return;
  }
  for (const spec of specs) {
    for (const rel of spec.paths) {
      takeSource(home, harnessId, category, rel, spec.kind, files, skipped, keepSecret);
    }
  }
}

function hermesHome(home: string, dataDir: string): string {
  const config = readRegular(join(dataDir, "harness", "hermes", "config.json"));
  if (config !== undefined) {
    try {
      const parsed: unknown = JSON.parse(config.toString("utf8"));
      if (parsed !== null && typeof parsed === "object" && typeof (parsed as { home?: unknown }).home === "string") {
        return (parsed as { home: string }).home;
      }
    } catch {
      // 配置坏了就退回默认目录。
    }
  }
  return join(home, ".hermes");
}

function collectHermes(
  home: string,
  dataDir: string,
  category: BackupCategory,
  files: CollectedFile[],
  skipped: Skip[],
  keepSecret: (harnessId: string, source: string, blob: SecretBlob) => void,
): void {
  const root = hermesHome(home, dataDir);
  const map: Partial<Record<BackupCategory, { rel: string; kind: SourceSpec["kind"] }>> = {
    settings: { rel: "config.yaml", kind: "text" },
    skills: { rel: "skills", kind: "tree" },
    memory: { rel: "memories", kind: "tree" },
    secrets: { rel: ".env", kind: "text" },
  };
  const spec = map[category];
  if (spec === undefined) {
    skipped.push({ harness_id: "hermes", category, reason: localized(loc("该执行器没有这一类内容", "This executor has nothing in this category")) });
    return;
  }
  takeSource(root, "hermes", category, spec.rel, spec.kind, files, skipped, keepSecret, true);
}

function takeSource(
  root: string,
  harnessId: string,
  category: BackupCategory,
  rel: string,
  kind: SourceSpec["kind"],
  files: CollectedFile[],
  skipped: Skip[],
  keepSecret: (harnessId: string, source: string, blob: SecretBlob) => void,
  rootIsHome = false,
): void {
  const full = join(root, ...rel.split("/"));
  const stat = safeStat(full);
  if (stat === undefined) {
    skipped.push({ harness_id: harnessId, category, reason: localized(loc("文件/目录不存在", "The file or directory doesn't exist")) });
    return;
  }
  const source = rootIsHome ? rel : rel;
  if (kind === "tree") {
    if (!stat.isDirectory()) {
      skipped.push({ harness_id: harnessId, category, reason: localized(loc("文件/目录不存在", "The file or directory doesn't exist")) });
      return;
    }
    walkTree(full, full, harnessId, category, files, skipped);
    return;
  }
  if (!stat.isFile()) {
    skipped.push({ harness_id: harnessId, category, reason: localized(loc("文件/目录不存在", "The file or directory doesn't exist")) });
    return;
  }
  if (stat.size > MAX_FILE_BYTES) {
    skipped.push({ harness_id: harnessId, category, reason: localized(loc("单文件超过 5MB", "A single file exceeds 5MB")) });
    return;
  }
  const data = readFileSync(full);
  const fileName = rel.split("/").at(-1) ?? rel;
  if (kind === "secret-file") {
    const archivePath = `payload/secrets/${harnessId}/${fileName}`;
    let parsed: unknown;
    try {
      parsed = JSON.parse(data.toString("utf8"));
    } catch {
      parsed = undefined;
    }
    if (parsed === undefined) {
      keepSecret(harnessId, source, { archivePath: archivePath.replace(/\.json$/, ".secrets.txt"), text: [data.toString("utf8")] });
    } else {
      keepSecret(harnessId, source, { archivePath: archivePath.replace(/\.json$/, ".secrets.json"), json: flattenJson(parsed, "") });
    }
    return;
  }
  if (kind === "json") {
    absorbJson(harnessId, source, fileName, data, files, keepSecret, `payload/harness/${harnessId}/${category}/${fileName}`);
    return;
  }
  absorbText(harnessId, source, fileName, data.toString("utf8"), files, keepSecret, `payload/harness/${harnessId}/${category}/${fileName}`);
}

function absorbJson(
  harnessId: string,
  source: string,
  fileName: string,
  data: Buffer,
  files: CollectedFile[],
  keepSecret: (harnessId: string, source: string, blob: SecretBlob) => void,
  archivePath: string,
): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data.toString("utf8"));
  } catch {
    pushFile(files, archivePath, data);
    return;
  }
  const { clean, removed } = stripSecretJson(parsed);
  if (removed.length > 0) {
    const extracted: Record<string, string> = {};
    for (const path of removed) {
      const value = valueAt(parsed, path);
      extracted[path] = typeof value === "string" ? value : JSON.stringify(value);
    }
    keepSecret(harnessId, source, {
      archivePath: `payload/secrets/${harnessId}/${fileName}.secrets.json`,
      json: extracted,
    });
  }
  pushFile(files, archivePath, jsonBuffer(clean));
}

function absorbText(
  harnessId: string,
  source: string,
  fileName: string,
  text: string,
  files: CollectedFile[],
  keepSecret: (harnessId: string, source: string, blob: SecretBlob) => void,
  archivePath: string,
): void {
  const { clean, secret } = splitSecretLines(text);
  if (secret !== null) {
    keepSecret(harnessId, source, {
      archivePath: `payload/secrets/${harnessId}/${fileName}.secrets.txt`,
      text: [secret],
    });
  }
  pushFile(files, archivePath, Buffer.from(clean, "utf8"));
}

function walkTree(
  root: string,
  dir: string,
  harnessId: string,
  category: BackupCategory,
  files: CollectedFile[],
  skipped: Skip[],
): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    skipped.push({ harness_id: harnessId, category, reason: localized(loc("文件/目录不存在", "The file or directory doesn't exist")) });
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    const stat = safeStat(full);
    if (stat === undefined) continue;
    if (stat.isSymbolicLink()) {
      skipped.push({ harness_id: harnessId, category, reason: localized(loc(`跳过符号链接 ${entry.name}`, `Skipped symlink ${entry.name}`)) });
      continue;
    }
    if (stat.isDirectory()) {
      walkTree(root, full, harnessId, category, files, skipped);
      continue;
    }
    if (!stat.isFile()) continue;
    if (stat.size > MAX_FILE_BYTES) {
      skipped.push({ harness_id: harnessId, category, reason: localized(loc(`单文件超过 5MB: ${entry.name}`, `Single file over 5MB: ${entry.name}`)) });
      continue;
    }
    const rel = relative(root, full).split(sep).join("/");
    pushFile(files, `payload/harness/${harnessId}/${category}/${rel}`, readFileSync(full));
  }
}

function collectDshPlugins(
  dataDir: string,
  files: CollectedFile[],
  skipped: Skip[],
  keepSecret: (harnessId: string, source: string, blob: SecretBlob) => void,
): DshPluginManifest[] {
  const slots = readDshSlots(dataDir);
  if (slots.length === 0) {
    skipped.push({ harness_id: "dsh", category: "plugins", reason: localized(loc("没有槽位", "No slots")) });
    return [];
  }
  const manifests: DshPluginManifest[] = [];
  for (const slot of slots) {
    const profilesDir = join(slot.dshHome, "profiles");
    const profileNames = listDirNames(profilesDir).filter((name) => safeStat(join(profilesDir, name))?.isDirectory());
    const profiles: DshPluginManifest["profiles"] = [];
    for (const profile of profileNames) {
      const profileDir = join(profilesDir, profile);
      const pkg = readRegular(join(profileDir, "package.json"));
      const plugins = pkg === undefined ? [] : packageDeps(pkg);
      profiles.push({ profile, plugins });
      const lock = readRegular(join(profileDir, "package-lock.json"));
      if (lock !== undefined) {
        pushFile(files, `payload/harness/dsh/plugins/${slot.id}/${profile}/package-lock.json`, lock);
      }
      collectPluginSettings(profileDir, profileDir, slot.id, profile, files, keepSecret);
    }
    if (profileNames.length === 0) {
      skipped.push({ harness_id: "dsh", category: "plugins", reason: localized(loc(`槽位 ${slot.id} 没有 profile`, `Slot ${slot.id} has no profile`)) });
    }
    manifests.push({ slot_id: slot.id, version: slot.version === "" ? null : slot.version, profiles });
  }
  pushFile(files, "payload/harness/dsh/plugins/manifest.json", jsonBuffer(manifests));
  return manifests;
}

function packageDeps(data: Buffer): { name: string; version: string }[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data.toString("utf8"));
  } catch {
    return [];
  }
  if (parsed === null || typeof parsed !== "object") return [];
  const record = parsed as Record<string, unknown>;
  const out: { name: string; version: string }[] = [];
  for (const field of ["dependencies", "devDependencies"]) {
    const deps = record[field];
    if (deps === null || typeof deps !== "object") continue;
    for (const [name, version] of Object.entries(deps as Record<string, unknown>)) {
      out.push({ name, version: typeof version === "string" ? version : String(version) });
    }
  }
  return out;
}

function collectPluginSettings(
  root: string,
  dir: string,
  slotId: string,
  profile: string,
  files: CollectedFile[],
  keepSecret: (harnessId: string, source: string, blob: SecretBlob) => void,
): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectPluginSettings(root, full, slotId, profile, files, keepSecret);
      continue;
    }
    if (!entry.isFile()) continue;
    if (entry.name === "package-lock.json" || entry.name === "package.json") continue;
    const ext = entry.name.split(".").at(-1) ?? "";
    if (!TEXT_CATEGORIES.has(ext) && ext !== "json") continue;
    const rel = relative(root, full).split(sep).join("/");
    const data = readRegular(full);
    if (data === undefined) continue;
    const archivePath = `payload/harness/dsh/plugins/${slotId}/${profile}/${rel}`;
    if (ext === "json") absorbJson("dsh", `dsh/${slotId}/${profile}/${rel}`, entry.name, data, files, keepSecret, archivePath);
    else absorbText("dsh", `dsh/${slotId}/${profile}/${rel}`, entry.name, data.toString("utf8"), files, keepSecret, archivePath);
  }
}

function collectSessions(
  store: Store,
  harnessId: string,
  files: CollectedFile[],
  skipped: Skip[],
  summary: { harness_id: string; sessions: number; turns: number; events: number; bytes: number }[],
  excluded?: ReadonlySet<string>,
): void {
  const all = store.backupSessions(harnessId);
  // C9：私有/关了记忆的会话默认不进备份。跳过理由只报数量，标题都不写进清单。
  const sessions = excluded === undefined ? all : all.filter((session) => !excluded.has(session.id));
  const dropped = all.length - sessions.length;
  if (dropped > 0) {
    skipped.push({
      harness_id: harnessId,
      category: "sessions",
      reason: localized(loc(`${dropped} 个私有或关了记忆的会话未包含（需要时在备份时显式勾选）`, `${dropped} private or memory-off sessions aren't included (tick them explicitly when backing up if you need them)`)),
    });
  }
  if (sessions.length === 0) {
    if (dropped === 0) skipped.push({ harness_id: harnessId, category: "sessions", reason: localized(loc("没有会话", "No sessions")) });
    return;
  }
  const ids = sessions.map((session) => session.id);
  const turns = store.backupTurns(ids);
  const events = store.backupEvents(ids);
  const sessionsFile = ndjson(sessions);
  const turnsFile = ndjson(turns);
  const eventsFile = ndjson(events);
  pushFile(files, `payload/sessions/${harnessId}/sessions.ndjson`, sessionsFile);
  pushFile(files, `payload/sessions/${harnessId}/turns.ndjson`, turnsFile);
  pushFile(files, `payload/sessions/${harnessId}/events.ndjson`, eventsFile);
  summary.push({
    harness_id: harnessId,
    sessions: sessions.length,
    turns: turns.length,
    events: events.length,
    bytes: sessionsFile.length + turnsFile.length + eventsFile.length,
  });
}

function listDirNames(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function safeStat(path: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

function readRegular(path: string): Buffer | undefined {
  const stat = safeStat(path);
  if (stat === undefined || !stat.isFile() || stat.isSymbolicLink()) return undefined;
  return readFileSync(path);
}

function ndjson(rows: unknown[]): Buffer {
  const body = rows.map((row) => JSON.stringify(row)).join("\n");
  return Buffer.from(rows.length === 0 ? "" : `${body}\n`, "utf8");
}

function jsonBuffer(value: unknown): Buffer {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function pushFile(files: CollectedFile[], path: string, data: Buffer): void {
  files.push({
    path: path.split(sep).join("/"),
    data,
    size: data.length,
    sha256: createHash("sha256").update(data).digest("hex"),
  });
}

function flattenJson(value: unknown, prefix: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (Array.isArray(value)) {
    value.forEach((item, index) => Object.assign(out, flattenJson(item, `${prefix}[${index}]`)));
    return out;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const path = prefix === "" ? key : `${prefix}.${key}`;
      if (child !== null && typeof child === "object") Object.assign(out, flattenJson(child, path));
      else out[path] = typeof child === "string" ? child : JSON.stringify(child);
    }
    return out;
  }
  if (prefix !== "") out[prefix] = typeof value === "string" ? value : JSON.stringify(value);
  return out;
}

function valueAt(value: unknown, path: string): unknown {
  const segments = path.split(".").flatMap((segment) => {
    const parts: (string | number)[] = [];
    const head = /^([^[]+)/.exec(segment);
    if (head?.[1] !== undefined && head[1] !== "") parts.push(head[1]);
    for (const index of segment.matchAll(/\[(\d+)\]/g)) parts.push(Number(index[1]));
    return parts;
  });
  let current = value;
  for (const segment of segments) {
    if (typeof segment === "number") {
      if (!Array.isArray(current)) return undefined;
      current = current[segment];
    } else {
      if (current === null || typeof current !== "object") return undefined;
      current = (current as Record<string, unknown>)[segment];
    }
  }
  return current;
}
