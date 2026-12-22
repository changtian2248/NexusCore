/**
 * UI 包后端服务（D-045 / docs/UI_PACK_SPEC.md §2、§3、§7、§9）。
 * 负责 UI 包索引（<dataDir>/ui-packs/index.json）、ZIP/目录导入校验、
 * 激活/重载/删除、以及包内静态资源解析（防目录穿越）。
 */
import { type LocalizedText,
  BUILTIN_UI_PACK_ENTRY_URL,
  BUILTIN_UI_PACK_ID,
  BUILTIN_UI_PACK_VERSION,
  ERROR_CODES,
  UI_PACK_CAPABILITIES,
  UI_PACK_LEGACY_CAPABILITIES,
  type UiPackCapability,
  UI_PACK_MANIFEST_FILE,
  UI_PACK_PROTOCOL_VERSION,
  UI_PACK_INDEX_VERSION,
  UI_PACK_THEME_IDS,
  uiPackActiveResponseSchema,
  uiPackActiveSchema,
  uiPackDeleteResponseSchema,
  uiPackListResponseSchema,
  uiPackManifestSchema,
  uiPackViewSchema,
  type UiPackActive,
  type UiPackActiveResponse,
  type UiPackDeleteResponse,
  type UiPackImportResponse,
  type UiPackListResponse,
  type UiPackManifest,
  type UiPackReloadResponse,
  type UiPackView,
} from "@nexuscore/contracts";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { HttpError } from "../errors.js";
import { validatePackMedia } from "./media.js";
import { buildStrongEtag } from "./range.js";
import { NEXUS_UI_SDK_SOURCE } from "./sdk-source.js";
import { ZipError, extractZip, type ZipEntry } from "./zip.js";
import { loc } from "@nexuscore/contracts";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { SecurityAudit } from "../security/audit.js";

export interface UiPackLimits {
  maxEntries?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
}

export interface UiPackServiceOptions {
  dataDir: string;
  now?: () => string;
  sdkSource?: string;
  /** 随安装分发的只读主题目录，不从数据目录发现内置包。 */
  builtinRoot?: string;
  limits?: UiPackLimits;
  /** C4/C6：导入、确认、激活、签发凭据、超声明调用都进安全审计。 */
  audit?: SecurityAudit;
}

/** 服务端签发的短期 ui-pack 凭据（内存表，库里只留哈希也不必——重启就全失效，宿主重取）。 */
export interface UiPackCredentialRecord {
  packId: string;
  generation: number;
  capabilities: UiPackCapability[];
  expiresAt: string;
}

const UI_PACK_CREDENTIAL_TTL_MS = 12 * 60 * 60 * 1000;
export const UI_PACK_CREDENTIAL_PREFIX = "nxu_";

function hashCredential(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** 能力集比对：顺序无关。确认和更新判定都用它，别各写一份。 */
export function sameCapabilitySet(a: readonly string[], b: readonly string[]): boolean {
  const left = [...new Set(a)].sort();
  const right = [...new Set(b)].sort();
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

/** 索引中的已安装包记录：视图 + 相对 root 的目录 + 原始清单对象。 */
interface UiPackRecord extends UiPackView {
  dir: string;
  manifest: UiPackManifest;
}

interface UiPackIndex {
  schema_version: typeof UI_PACK_INDEX_VERSION;
  active_id: string;
  packs: UiPackRecord[];
  updated_at: string;
}

const DEFAULT_MAX_ENTRIES = 2000;
const DEFAULT_MAX_FILE_BYTES = 25 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 100 * 1024 * 1024;
const DEFAULT_BOOT_TIMEOUT_MS = 15000;
const DEFAULT_BOOT_BACKGROUND = "#0b0f14";
const BUILTIN_UPDATED_AT = "2026-12-19T00:00:00.000Z";

/** 禁止的可执行/脚本宿主文件扩展名（docs/UI_PACK_SPEC.md §3.3，大小写不敏感）。 */
const FORBIDDEN_EXTENSIONS = new Set([
  ".exe",
  ".dll",
  ".com",
  ".bat",
  ".cmd",
  ".ps1",
  ".psm1",
  ".sh",
  ".bash",
  ".zsh",
  ".vbs",
  ".jse",
  ".wsf",
  ".msi",
  ".scr",
  ".so",
  ".dylib",
  ".jar",
  ".node",
]);

/** 按扩展名映射 Content-Type；未知类型回退 application/octet-stream。 */
const MIME_TYPES: Record<string, string> = {
  ".html": "text/html",
  ".htm": "text/html",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".cjs": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".map": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".eot": "application/vnd.ms-fontobject",
  ".wasm": "application/wasm",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".xml": "application/xml",
  ".webmanifest": "application/manifest+json",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".opus": "audio/ogg",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".glsl": "text/plain",
  ".vert": "text/plain",
  ".frag": "text/plain",
};

function invalidPack(message: string | LocalizedText, hint?: string | LocalizedText | null, details?: Record<string, unknown>): HttpError {
  return new HttpError(ERROR_CODES.UI_PACK_INVALID, message, hint ?? null, details);
}

function notFoundPack(id: string): HttpError {
  return new HttpError(ERROR_CODES.UI_PACK_NOT_FOUND, loc(`UI 包不存在: ${id}`, `UI pack doesn't exist: ${id}`), null);
}

/** 校验条目/相对路径：非绝对、无 `\`/NUL/盘符/`.`/`..`/空段。 */
function assertSafeRelativePath(name: string, what: LocalizedText): void {
  if (name.length === 0) throw invalidPack(loc(`${what["zh-CN"]}名称为空`, `The ${what.en} name is empty`));
  if (name.startsWith("/")) throw invalidPack(loc(`${what["zh-CN"]}不得为绝对路径: ${name}`, `A ${what.en} can't be an absolute path: ${name}`));
  if (name.includes("\\")) throw invalidPack(loc(`${what["zh-CN"]}不得包含反斜杠: ${name}`, `A ${what.en} can't contain backslashes: ${name}`));
  if (name.includes("\0")) throw invalidPack(loc(`${what["zh-CN"]}包含 NUL 字符`, `A ${what.en} contains a NUL character`));
  if (/^[A-Za-z]:/.test(name)) throw invalidPack(loc(`${what["zh-CN"]}不得包含盘符: ${name}`, `A ${what.en} can't contain a drive letter: ${name}`));
  const trimmed = name.endsWith("/") ? name.slice(0, -1) : name;
  if (trimmed.length === 0) throw invalidPack(loc(`${what["zh-CN"]}名称不合法: ${name}`, `Invalid ${what.en} name: ${name}`));
  for (const segment of trimmed.split("/")) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      throw invalidPack(loc(`${what["zh-CN"]}路径不安全: ${name}`, `Unsafe ${what.en} path: ${name}`));
    }
  }
}

/** macOS/压缩工具产生的元数据文件：忽略而非拒绝。 */
function isIgnoredEntry(name: string): boolean {
  const segments = name.split("/");
  const base = segments[segments.length - 1] ?? "";
  if (base === ".DS_Store") return true;
  return segments.includes("__MACOSX");
}

function contentTypeFor(filePath: string): string {
  return MIME_TYPES[extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

export class UiPackService {
  private readonly root: string;
  private readonly packsRoot: string;
  private readonly indexFile: string;
  private readonly now: () => string;
  private readonly sdk: string;
  private readonly limits: UiPackLimits;
  private readonly audit: SecurityAudit | null;
  private index: UiPackIndex;
  private readonly themes = new Map<string, UiPackRecord>();
  /** 哈希 → 凭据记录。明文只在签发响应里出现一次。 */
  private readonly credentials = new Map<string, UiPackCredentialRecord>();

  constructor(options: UiPackServiceOptions) {
    this.root = join(options.dataDir, "ui-packs");
    this.packsRoot = join(this.root, "packs");
    this.indexFile = join(this.root, "index.json");
    this.now = options.now ?? (() => new Date().toISOString());
    this.sdk = options.sdkSource ?? NEXUS_UI_SDK_SOURCE;
    this.limits = { ...(options.limits ?? {}) };
    this.audit = options.audit ?? null;
    mkdirSync(this.packsRoot, { recursive: true });
    if (options.builtinRoot) this.registerThemes(options.builtinRoot);
    this.index = this.loadIndex();
  }

  private isBuiltin(id: string): boolean {
    return id === BUILTIN_UI_PACK_ID || this.themes.has(id);
  }

  /** 内置主题与导入包使用同一清单和媒体检查。只读安装目录永远不写入用户索引。 */
  private registerThemes(root: string): void {
    for (const id of Object.values(UI_PACK_THEME_IDS)) {
      const dir = resolve(root, id);
      const path = join(dir, UI_PACK_MANIFEST_FILE);
      if (!existsSync(path)) continue;
      const manifest = uiPackManifestSchema.parse(JSON.parse(readFileSync(path, "utf8")));
      if (manifest.schema_version !== 2 || manifest.theme_role !== "theme" || manifest.id !== id ||
          manifest.capabilities?.length || !statSync(join(dir, manifest.entry)).isFile()) {
        throw invalidPack(loc(`内置主题清单有误：${id}`, `Invalid built-in theme manifest: ${id}`));
      }
      let size = 0;
      for (const item of readdirSync(dir, { recursive: true, withFileTypes: true })) {
        if (item.isFile()) size += statSync(join(item.parentPath, item.name)).size;
      }
      validatePackMedia(manifest, (name) => readFileSync(join(dir, name)));
      this.themes.set(id, {
        ...this.builtinView(), id, dir, manifest, name: manifest.name, entry: manifest.entry,
        version: manifest.version, description: manifest.description ?? null, icon: manifest.icon ?? null,
        schema_version: 2, theme_role: "theme", theme: manifest.theme, audio: manifest.audio,
        start_path: manifest.start_path ?? null, size_bytes: size,
        boot: { ...manifest.boot, timeout_ms: manifest.boot?.timeout_ms ?? DEFAULT_BOOT_TIMEOUT_MS, background: manifest.boot?.background ?? null },
      });
    }
  }

  // ── 索引读写 ─────────────────────────────────────────────────────────

  private loadIndex(): UiPackIndex {
    const fresh = (): UiPackIndex => ({
      schema_version: UI_PACK_INDEX_VERSION,
      active_id: BUILTIN_UI_PACK_ID,
      packs: [],
      updated_at: this.now(),
    });
    if (!existsSync(this.indexFile)) {
      const first = fresh();
      if (this.themes.has(UI_PACK_THEME_IDS.ember)) first.active_id = UI_PACK_THEME_IDS.ember;
      return first;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(this.indexFile, "utf8").replace(/^\uFEFF/, ""));
    } catch {
      // 索引损坏：重置为空（保持服务可用；下次写入覆盖）。
      return fresh();
    }
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return fresh();
    const obj = raw as Record<string, unknown>;
    if (obj["schema_version"] !== UI_PACK_INDEX_VERSION) return fresh();
    if (typeof obj["active_id"] !== "string") return fresh();
    if (!Array.isArray(obj["packs"])) return fresh();
    const packs: UiPackRecord[] = [];
    const seen = new Set<string>();
    for (const item of obj["packs"]) {
      if (item === null || typeof item !== "object" || Array.isArray(item)) return fresh();
      const { dir, manifest, ...viewRaw } = item as Record<string, unknown>;
      // C4 旧索引迁移：老记录没有确认字段，能力里可能有已作废的 "api"。
      // 认事实不重置整个索引——丢掉 "api"、其余能力保留但标未确认，
      // 用户重新确认之前这个包激活不了（下面还会把未确认的活动包退回内置）。
      if (Array.isArray(viewRaw["capabilities"])) {
        viewRaw["capabilities"] = (viewRaw["capabilities"] as unknown[]).filter(
          (cap) => typeof cap === "string" && (UI_PACK_CAPABILITIES as readonly string[]).includes(cap),
        );
      }
      if (typeof viewRaw["capabilities_confirmed"] !== "boolean") {
        const caps = Array.isArray(viewRaw["capabilities"]) ? viewRaw["capabilities"] : [];
        viewRaw["capabilities_confirmed"] = caps.length === 0;
        viewRaw["capabilities_confirmed_at"] = null;
      }
      const viewParsed = uiPackViewSchema.safeParse(viewRaw);
      const manifestParsed = uiPackManifestSchema.safeParse(manifest);
      if (!viewParsed.success || !manifestParsed.success) return fresh();
      const view = viewParsed.data;
      // dir 必须位于 packsRoot 内；ZIP reload 只递增 generation 而文件目录保持不变，故不要求两者相等。
      if (view.id !== manifestParsed.data.id || view.builtin || typeof dir !== "string" || dir.length === 0 || seen.has(view.id)) {
        return fresh();
      }
      const dirAbs = resolve(this.root, dir);
      if (!dirAbs.startsWith(this.packsRoot + sep)) return fresh();
      // 升级前恰好与新保留 id 重名的外部包不获得内置身份。
      if (this.isBuiltin(view.id)) continue;
      seen.add(view.id);
      packs.push({ ...view, dir, manifest: manifestParsed.data });
    }
    const updatedAt = typeof obj["updated_at"] === "string" ? obj["updated_at"] : this.now();
    // 未确认的包不许是活动包：旧索引里正跑着的第三方包能力从没被
    // 确认过，升级后先退回内置界面，用户确认了再激活。不悄悄续跑。
    const activeRecord = packs.find((pack) => pack.id === obj["active_id"]);
    const activeId =
      this.isBuiltin(obj["active_id"]) || (activeRecord !== undefined && activeRecord.capabilities_confirmed)
        ? obj["active_id"]
        : BUILTIN_UI_PACK_ID;
    return {
      schema_version: UI_PACK_INDEX_VERSION,
      active_id: activeId,
      packs,
      updated_at: updatedAt,
    };
  }

  /** 索引原子写：先写临时文件，再 rename 覆盖，成功后更新内存。 */
  private writeIndex(next: UiPackIndex): void {
    mkdirSync(this.root, { recursive: true });
    const tmp = `${this.indexFile}.tmp`;
    writeFileSync(tmp, JSON.stringify(next, null, 2), "utf8");
    renameSync(tmp, this.indexFile);
    this.index = next;
  }

  // ── 视图转换 ─────────────────────────────────────────────────────────

  private builtinView(): UiPackView {
    return uiPackViewSchema.parse({
      id: BUILTIN_UI_PACK_ID,
      name: "默认界面（内置）",
      version: BUILTIN_UI_PACK_VERSION,
      description: "NexusCore 内置默认界面（现有 renderer）",
      author: "NexusCore",
      builtin: true,
      schema_version: 2,
      theme_role: "fallback",
      entry: "index.html",
      ui_protocol: UI_PACK_PROTOCOL_VERSION,
      // 内置界面不走桥、没有包能力这回事；列全套是撒谎。
      capabilities: [],
      capabilities_confirmed: true,
      capabilities_confirmed_at: null,
      boot: { timeout_ms: DEFAULT_BOOT_TIMEOUT_MS, background: DEFAULT_BOOT_BACKGROUND },
      start_path: null,
      icon: null,
      source: "builtin",
      size_bytes: 0,
      generation: 1,
      installed_at: null,
      updated_at: BUILTIN_UPDATED_AT,
      source_path: null,
    });
  }

  private builtinActive(): UiPackActive {
    return uiPackActiveSchema.parse({
      id: BUILTIN_UI_PACK_ID,
      builtin: true,
      name: "默认界面（内置）",
      version: BUILTIN_UI_PACK_VERSION,
      description: "NexusCore 内置默认界面（现有 renderer）",
      entry_url: BUILTIN_UI_PACK_ENTRY_URL,
      generation: 1,
      ui_protocol: UI_PACK_PROTOCOL_VERSION,
      capabilities: [],
      capabilities_confirmed: true,
      capabilities_confirmed_at: null,
      boot: { timeout_ms: DEFAULT_BOOT_TIMEOUT_MS, background: DEFAULT_BOOT_BACKGROUND },
      start_path: null,
      source: "builtin",
      size_bytes: 0,
      updated_at: BUILTIN_UPDATED_AT,
      manifest: null,
    });
  }

  private activeFromRecord(record: UiPackRecord): UiPackActive {
    return uiPackActiveSchema.parse({
      id: record.id,
      builtin: record.builtin,
      name: record.name,
      version: record.version,
      description: record.description,
      entry_url: `/api/v1/ui-packs/${record.id}/files/${record.entry}?gen=${record.generation}`,
      generation: record.generation,
      ui_protocol: record.ui_protocol,
      capabilities: record.capabilities,
      capabilities_confirmed: record.capabilities_confirmed,
      capabilities_confirmed_at: record.capabilities_confirmed_at,
      boot: record.boot,
      start_path: record.start_path,
      source: record.source,
      size_bytes: record.size_bytes,
      updated_at: record.updated_at,
      manifest: record.manifest,
    });
  }

  private viewOf(record: UiPackRecord): UiPackView {
    return uiPackViewSchema.parse({
      id: record.id,
      name: record.name,
      version: record.version,
      description: record.description,
      author: record.author,
      builtin: record.builtin,
      schema_version: record.manifest.schema_version,
      theme_role: record.manifest.schema_version === 2 ? record.manifest.theme_role : undefined,
      theme: record.manifest.theme,
      audio: record.manifest.schema_version === 2 ? record.manifest.audio : undefined,
      entry: record.entry,
      ui_protocol: record.ui_protocol,
      capabilities: record.capabilities,
      capabilities_confirmed: record.capabilities_confirmed,
      capabilities_confirmed_at: record.capabilities_confirmed_at,
      boot: record.boot,
      start_path: record.start_path,
      icon: record.icon,
      source: record.source,
      size_bytes: record.size_bytes,
      generation: record.generation,
      installed_at: record.installed_at,
      updated_at: record.updated_at,
      source_path: record.source_path,
    });
  }

  // ── 查询 ─────────────────────────────────────────────────────────────

  list(): UiPackListResponse {
    const installed = this.index.packs.slice().sort((a, b) => {
      if (a.updated_at !== b.updated_at) return a.updated_at < b.updated_at ? 1 : -1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    return uiPackListResponseSchema.parse({
      active_id: this.index.active_id,
      packs: [this.builtinView(), ...[...this.themes.values(), ...installed].map((record) => this.viewOf(record))],
    });
  }

  getActive(): UiPackActiveResponse {
    if (this.index.active_id === BUILTIN_UI_PACK_ID) {
      return uiPackActiveResponseSchema.parse({ active: this.builtinActive() });
    }
    const record = this.themes.get(this.index.active_id) ?? this.index.packs.find((item) => item.id === this.index.active_id);
    if (record === undefined) {
      return uiPackActiveResponseSchema.parse({ active: this.builtinActive() });
    }
    return uiPackActiveResponseSchema.parse({ active: this.activeFromRecord(record) });
  }

  getPack(id: string): UiPackView | undefined {
    if (id === BUILTIN_UI_PACK_ID) return this.builtinView();
    const record = this.themes.get(id) ?? this.index.packs.find((item) => item.id === id);
    return record === undefined ? undefined : this.viewOf(record);
  }

  sdkSource(): string {
    return this.sdk;
  }

  // ── 导入 ─────────────────────────────────────────────────────────────

  importZip(buffer: Buffer): { pack: UiPackView; replaced: boolean; dropped_capabilities: string[] } {
    const maxTotalBytes = this.limits.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      throw invalidPack(loc("ZIP 内容为空或不合法", "The ZIP is empty or invalid"));
    }
    if (buffer.length > maxTotalBytes) {
      throw invalidPack(loc(`ZIP 体积超过限制（最大 ${maxTotalBytes} 字节）`, `The ZIP exceeds the size limit (max ${maxTotalBytes} bytes)`));
    }
    let entries: ZipEntry[];
    try {
      entries = extractZip(buffer, this.limits);
    } catch (error) {
      if (error instanceof ZipError) {
        throw new HttpError(
          ERROR_CODES.UI_PACK_INVALID,
          loc(`ZIP 不合法/不支持: ${error.code}（${error.message}）`, `Invalid or unsupported ZIP: ${error.code} (${error.message})`),
          loc("仅支持未加密、非 ZIP64 的 store/deflate ZIP 包", "Only unencrypted, non-ZIP64 store/deflate ZIP packs are supported"),
          { zip_code: error.code },
        );
      }
      throw error;
    }
    return this.importFromEntries(
      entries.map((entry) => ({ name: entry.name, data: entry.data })),
      { source: "zip", sourcePath: null },
    );
  }

  importDirectory(sourcePath: string): { pack: UiPackView; replaced: boolean; dropped_capabilities: string[] } {
    const resolved = resolve(sourcePath);
    let st;
    try {
      st = statSync(resolved);
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        throw new HttpError(
          ERROR_CODES.UI_PACK_NOT_FOUND,
          loc(`目录不存在: ${resolved}`, `Directory doesn't exist: ${resolved}`),
          loc("提供本机已存在的 UI 包目录绝对路径", "Provide the absolute path of a UI pack directory that exists on this machine"),
          { source_path: sourcePath },
        );
      }
      throw invalidPack(loc(`无法读取源目录: ${resolved}`, `Couldn't read the source folder: ${resolved}`));
    }
    if (!st.isDirectory()) {
      throw invalidPack(loc(`不是目录: ${resolved}`, `Not a folder: ${resolved}`), loc("source_path 必须指向一个文件夹", "source_path must point at a folder"));
    }
    if (lstatSync(resolved).isSymbolicLink()) {
      throw invalidPack(loc(`源目录不能是符号链接: ${resolved}`, `The source folder can't be a symlink: ${resolved}`));
    }

    const maxEntries = this.limits.maxEntries ?? DEFAULT_MAX_ENTRIES;
    const maxFileBytes = this.limits.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    const maxTotalBytes = this.limits.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
    const entries: { name: string; data: Buffer }[] = [];
    let totalBytes = 0;

    const walk = (dir: string): void => {
      const items = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      );
      for (const item of items) {
        const full = join(dir, item.name);
        const lst = lstatSync(full);
        if (lst.isSymbolicLink()) {
          throw invalidPack(loc(`源目录包含符号链接: ${relative(resolved, full).split(sep).join("/")}`, `The source folder contains a symlink: ${relative(resolved, full).split(sep).join("/")}`));
        }
        const rel = relative(resolved, full).split(sep).join("/");
        if (lst.isDirectory()) {
          if (isIgnoredEntry(rel)) continue;
          walk(full);
          continue;
        }
        if (!lst.isFile()) {
          throw invalidPack(loc(`源目录包含非普通文件: ${rel}`, `The source folder contains something that isn't a regular file: ${rel}`));
        }
        if (isIgnoredEntry(rel)) continue;
        if (entries.length >= maxEntries) {
          throw invalidPack(loc(`文件条目数超过限制（最多 ${maxEntries} 个）`, `Too many file entries (max ${maxEntries})`));
        }
        if (lst.size > maxFileBytes) {
          throw invalidPack(loc(`单文件超过大小限制（最大 ${maxFileBytes} 字节）: ${rel}`, `A file exceeds the size limit (max ${maxFileBytes} bytes): ${rel}`));
        }
        totalBytes += lst.size;
        if (totalBytes > maxTotalBytes) {
          throw invalidPack(loc(`UI 包总大小超过限制（最大 ${maxTotalBytes} 字节）`, `The UI pack exceeds the total size limit (max ${maxTotalBytes} bytes)`));
        }
        entries.push({ name: rel, data: readFileSync(full) });
      }
    };

    try {
      walk(resolved);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw invalidPack(loc(`读取源目录失败: ${(error as Error).message}`, `Reading the source folder failed: ${(error as Error).message}`));
    }

    return this.importFromEntries(entries, { source: "directory", sourcePath: resolved });
  }

  importFromEntries(
    entries: { name: string; data: Buffer }[],
    meta: { source: "zip" | "directory"; sourcePath: string | null },
  ): { pack: UiPackView; replaced: boolean; dropped_capabilities: string[] } {
    const maxEntries = this.limits.maxEntries ?? DEFAULT_MAX_ENTRIES;
    const maxFileBytes = this.limits.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    const maxTotalBytes = this.limits.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;

    if (!Array.isArray(entries)) throw invalidPack(loc("UI 包条目列表不合法", "The UI pack entry list isn't valid"));

    const files: { name: string; data: Buffer }[] = [];
    const seen = new Set<string>();
    let totalBytes = 0;

    for (const entry of entries) {
      if (entry === null || typeof entry !== "object" || typeof entry.name !== "string") {
        throw invalidPack(loc("UI 包条目名称不合法", "A UI pack entry name isn't valid"));
      }
      const name = entry.name;
      assertSafeRelativePath(name, loc("UI 包条目", "UI pack entry"));
      // 目录条目跳过；工具生成的元数据文件忽略。
      if (name.endsWith("/")) continue;
      if (isIgnoredEntry(name)) continue;
      if (!Buffer.isBuffer(entry.data)) throw invalidPack(loc(`条目内容不是 Buffer: ${name}`, `Entry content isn't a Buffer: ${name}`));
      if (seen.has(name)) throw invalidPack(loc(`UI 包含重复条目: ${name}`, `The UI pack contains a duplicate entry: ${name}`));
      if (files.length >= maxEntries) {
        throw invalidPack(loc(`文件条目数超过限制（最多 ${maxEntries} 个）`, `Too many file entries (max ${maxEntries})`));
      }
      const trimmed = name.replace(/[. ]+$/g, "");
      const ext = extname(trimmed).toLowerCase();
      if (FORBIDDEN_EXTENSIONS.has(ext)) {
        throw invalidPack(loc(`包含禁止的可执行/脚本文件: ${name}`, `Contains a forbidden executable/script file: ${name}`), loc(`移除 ${ext} 文件后重试`, `Remove ${ext} files and retry`));
      }
      if (entry.data.length > maxFileBytes) {
        throw invalidPack(loc(`单文件超过大小限制（最大 ${maxFileBytes} 字节）: ${name}`, `A file exceeds the size limit (max ${maxFileBytes} bytes): ${name}`));
      }
      totalBytes += entry.data.length;
      if (totalBytes > maxTotalBytes) {
        throw invalidPack(loc(`UI 包总大小超过限制（最大 ${maxTotalBytes} 字节）`, `The UI pack exceeds the total size limit (max ${maxTotalBytes} bytes)`));
      }
      seen.add(name);
      files.push({ name, data: entry.data });
    }

    if (files.length === 0) throw invalidPack(loc("UI 包为空（没有任何文件）", "The UI pack is empty (no files at all)"));

    // 定位清单：根目录 nexus-ui-pack.json，或唯一顶层目录 <top>/nexus-ui-pack.json。
    let rootPrefix = "";
    let manifestEntry: { name: string; data: Buffer } | undefined;
    const rootManifest = files.find((file) => file.name === UI_PACK_MANIFEST_FILE);
    if (rootManifest !== undefined) {
      manifestEntry = rootManifest;
    } else {
      const candidates = files.filter((file) => {
        const segments = file.name.split("/");
        return segments.length === 2 && segments[1] === UI_PACK_MANIFEST_FILE;
      });
      if (candidates.length === 0) {
        throw invalidPack(
          loc(`缺少清单文件 ${UI_PACK_MANIFEST_FILE}（必须在包根目录或唯一顶层目录下）`, `Missing manifest ${UI_PACK_MANIFEST_FILE} (it must sit at the pack root or under a single top-level folder)`),
          loc("按 docs/UI_PACK_SPEC.md §3.2 在包根放置 nexus-ui-pack.json", "Put nexus-ui-pack.json at the pack root per docs/UI_PACK_SPEC.md §3.2"),
        );
      }
      if (candidates.length > 1) {
        throw invalidPack(loc(`发现多个清单文件 ${UI_PACK_MANIFEST_FILE}，只允许一个包根`, `Found several manifests named ${UI_PACK_MANIFEST_FILE}; only one pack root is allowed`));
      }
      const candidate = candidates[0];
      if (candidate === undefined) throw invalidPack(loc(`缺少清单文件 ${UI_PACK_MANIFEST_FILE}`, `Missing manifest ${UI_PACK_MANIFEST_FILE}`));
      const top = candidate.name.split("/")[0] ?? "";
      if (top === "") throw invalidPack(loc("清单路径不合法", "The manifest path isn't valid"));
      rootPrefix = `${top}/`;
      manifestEntry = candidate;
    }

    // 以清单所在目录为包根：所有条目必须位于该根下，并剥离顶层目录前缀。
    const normalized: { name: string; data: Buffer }[] = [];
    for (const file of files) {
      if (rootPrefix === "") {
        normalized.push(file);
        continue;
      }
      if (!file.name.startsWith(rootPrefix)) {
        throw invalidPack(loc(`顶层包装目录 ${rootPrefix.slice(0, -1)} 之外存在文件: ${file.name}`, `Files exist outside the top-level wrapper folder ${rootPrefix.slice(0, -1)}: ${file.name}`));
      }
      const rel = file.name.slice(rootPrefix.length);
      if (rel === "") throw invalidPack(loc(`条目名称不合法: ${file.name}`, `Invalid entry name: ${file.name}`));
      normalized.push({ name: rel, data: file.data });
    }

    // 解析并校验清单（严格 JSON + zod）。
    let manifestRaw: unknown;
    try {
      manifestRaw = JSON.parse(manifestEntry.data.toString("utf8").replace(/^\uFEFF/, ""));
    } catch (error) {
      throw invalidPack(
        loc(`清单不是合法 JSON: ${(error as Error).message}`, `The manifest isn't valid JSON: ${(error as Error).message}`),
        loc("nexus-ui-pack.json 必须是严格 UTF-8 JSON", "nexus-ui-pack.json must be strict UTF-8 JSON"),
      );
    }
    const manifestParsed = uiPackManifestSchema.safeParse(manifestRaw);
    if (!manifestParsed.success) {
      const issues = manifestParsed.error.issues.map(
        (issue) => `${issue.path.length > 0 ? issue.path.join(".") : "(root)"}: ${issue.message}`,
      );
      throw invalidPack(
        loc(`清单不合法: ${issues.slice(0, 5).join("；")}`, `Invalid manifest: ${issues.slice(0, 5).join("；")}`),
        loc("按 docs/UI_PACK_SPEC.md §3.2 修正 nexus-ui-pack.json", "Fix nexus-ui-pack.json per docs/UI_PACK_SPEC.md §3.2"),
        { issues },
      );
    }
    const manifest = manifestParsed.data;
    if ([BUILTIN_UI_PACK_ID, ...Object.values(UI_PACK_THEME_IDS)].includes(manifest.id)) {
      throw invalidPack(loc(`id 不能使用保留的内置标识 ${manifest.id}`, `The id can't use the reserved built-in identifier ${manifest.id}`), loc("请更换包 id", "Change the pack id"));
    }

    const normalizedMap = new Map<string, { name: string; data: Buffer }>();
    for (const file of normalized) {
      if (normalizedMap.has(file.name)) throw invalidPack(loc(`UI 包含重复条目: ${file.name}`, `The UI pack contains a duplicate entry: ${file.name}`));
      normalizedMap.set(file.name, file);
    }
    const entryFile = normalizedMap.get(manifest.entry);
    if (entryFile === undefined) {
      throw invalidPack(loc(`入口文件不存在: ${manifest.entry}`, `The entry file doesn't exist: ${manifest.entry}`), loc("entry 必须指向包内实际存在的 .html 文件", "entry must point at an .html file that exists in the pack"));
    }
    if (entryFile.data.length === 0) {
      throw invalidPack(loc(`入口文件为空: ${manifest.entry}`, `The entry file is empty: ${manifest.entry}`));
    }
    if (manifest.icon !== undefined && !normalizedMap.has(manifest.icon)) {
      throw invalidPack(loc(`清单声明的 icon 文件不存在: ${manifest.icon}`, `The icon file the manifest declares doesn't exist: ${manifest.icon}`));
    }

    validatePackMedia(manifest, (name) => normalizedMap.get(name)?.data);

    const existing = this.index.packs.find((item) => item.id === manifest.id);
    const replaced = existing !== undefined;
    // C4：清单没写 capabilities = 零能力（纯展示），不再默认全套。
    // 旧 "api" 不对应任何权限，丢掉并在响应里点名，不替用户翻译授权。
    const declared = manifest.capabilities ?? [];
    const droppedCapabilities = declared.filter((cap) =>
      (UI_PACK_LEGACY_CAPABILITIES as readonly string[]).includes(cap),
    );
    const capabilities = [...new Set(declared)].filter(
      (cap): cap is UiPackCapability => (UI_PACK_CAPABILITIES as readonly string[]).includes(cap),
    );
    // 确认状态：零能力没什么可确认的，导入即确认；更新时能力集没变
    // 才延续旧确认，变了（哪怕只是少一项）就重新确认——用户确认的是
    // 它当时看到的那组，不是这个包以后想要的任何一组。
    const confirmationCarries =
      existing !== undefined &&
      existing.capabilities_confirmed &&
      sameCapabilitySet(existing.capabilities, capabilities);
    const capabilitiesConfirmed = capabilities.length === 0 || confirmationCarries;
    const generation = existing === undefined ? 1 : existing.generation + 1;
    const now = this.now();
    const staging = join(this.packsRoot, `_staging-${manifest.id}`);
    const idDir = join(this.packsRoot, manifest.id);
    const finalDir = join(idDir, String(generation));
    const oldDir = existing === undefined ? undefined : resolve(this.root, existing.dir);

    const record: UiPackRecord = {
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      description: manifest.description ?? null,
      author: manifest.author ?? null,
      builtin: false,
      entry: manifest.entry,
      ui_protocol: UI_PACK_PROTOCOL_VERSION,
      capabilities,
      capabilities_confirmed: capabilitiesConfirmed,
      capabilities_confirmed_at: confirmationCarries ? existing.capabilities_confirmed_at : null,
      boot: { ...manifest.boot, timeout_ms: manifest.boot?.timeout_ms ?? DEFAULT_BOOT_TIMEOUT_MS, background: manifest.boot?.background ?? null },
      start_path: manifest.start_path ?? null,
      icon: manifest.icon ?? null,
      source: meta.source,
      size_bytes: totalBytes,
      generation,
      installed_at: existing === undefined ? now : existing.installed_at,
      updated_at: now,
      source_path: meta.sourcePath,
      dir: `packs/${manifest.id}/${generation}`,
      manifest,
    };
    // 先按视图 schema 自检，失败不落盘。
    const view = this.viewOf(record);

    let moved = false;
    try {
      if (existsSync(staging)) rmSync(staging, { recursive: true, force: true });
      mkdirSync(staging, { recursive: true });
      for (const file of normalized) {
        const target = resolve(staging, file.name);
        if (!target.startsWith(staging + sep)) {
          throw invalidPack(loc(`条目路径越界: ${file.name}`, `An entry path escapes the pack: ${file.name}`));
        }
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, file.data);
      }
      mkdirSync(idDir, { recursive: true });
      if (finalDir !== oldDir && existsSync(finalDir)) {
        rmSync(finalDir, { recursive: true, force: true });
      }
      renameSync(staging, finalDir);
      moved = true;
      const nextPacks = existing === undefined
        ? [...this.index.packs, record]
        : this.index.packs.map((item) => (item.id === manifest.id ? record : item));
      // 正跑着的包更新后能力没确认：先退回内置界面，不能让新代码
      // 借旧确认继续跑。它的旧凭据也一并作废（generation 变了本来就对不上）。
      const nextActiveId =
        this.index.active_id === manifest.id && !capabilitiesConfirmed
          ? BUILTIN_UI_PACK_ID
          : this.index.active_id;
      this.writeIndex({
        schema_version: UI_PACK_INDEX_VERSION,
        active_id: nextActiveId,
        packs: nextPacks,
        updated_at: now,
      });
      this.revokeCredentials(manifest.id);
      this.audit?.record({
        actor: "owner",
        action: replaced ? "ui_pack.updated" : "ui_pack.imported",
        objectKind: "ui_pack",
        objectId: manifest.id,
        result: "executed",
        authorization: capabilitiesConfirmed ? "capabilities_confirmed" : "awaiting_capability_confirmation",
        detail: { version: manifest.version, capabilities, dropped_capabilities: droppedCapabilities, source: meta.source },
      });
    } catch (error) {
      try {
        if (existsSync(staging)) rmSync(staging, { recursive: true, force: true });
      } catch {
        // 清理 staging 失败不覆盖原始错误。
      }
      if (moved) {
        try {
          if (existsSync(finalDir)) rmSync(finalDir, { recursive: true, force: true });
        } catch {
          // 同上。
        }
      }
      throw error;
    }

    // 新版本已生效后再清理旧 generation 目录（仅限 packsRoot 内）。
    if (existing !== undefined && oldDir !== undefined && oldDir !== finalDir) {
      try {
        if (oldDir.startsWith(this.packsRoot + sep) && existsSync(oldDir)) {
          rmSync(oldDir, { recursive: true, force: true });
        }
      } catch {
        // 旧目录清理失败不影响新版本。
      }
    }

    return { pack: view, replaced, dropped_capabilities: droppedCapabilities };
  }

  // ── 激活 / 重载 / 删除 ───────────────────────────────────────────────

  /**
   * C4：用户确认这个包声明的能力。确认的必须正是当前这组——界面
   * 显示之后包被更新过，确认就对不上，409 让用户重看，不能拿旧
   * 确认盖新能力。
   */
  confirmCapabilities(id: string, capabilities: readonly string[]): UiPackView {
    if (this.isBuiltin(id)) {
      throw invalidPack(loc("内置界面没有包能力，不需要确认", "The built-in interface has no pack capabilities, so there's nothing to confirm"));
    }
    const record = this.index.packs.find((item) => item.id === id);
    if (record === undefined) throw notFoundPack(id);
    if (!sameCapabilitySet(record.capabilities, capabilities)) {
      throw new HttpError(
        ERROR_CODES.UI_PACK_CONFLICT,
        loc("你确认的能力和包现在声明的对不上（包可能刚更新过）", "The capabilities you confirmed don't match what the pack declares now (it may have just updated)"),
        loc("重新打开能力清单看一遍再确认", "Open the capability list again, review it, and confirm"),
        { declared: record.capabilities, confirmed: [...capabilities] },
      );
    }
    const now = this.now();
    const updated: UiPackRecord = { ...record, capabilities_confirmed: true, capabilities_confirmed_at: now, updated_at: now };
    this.writeIndex({
      schema_version: UI_PACK_INDEX_VERSION,
      active_id: this.index.active_id,
      packs: this.index.packs.map((item) => (item.id === id ? updated : item)),
      updated_at: now,
    });
    this.audit?.record({
      actor: "owner", action: "ui_pack.capabilities_confirmed", objectKind: "ui_pack", objectId: id,
      result: "approved", authorization: "user_confirmation",
      detail: { capabilities: record.capabilities, version: record.version, generation: record.generation },
    });
    return this.viewOf(updated);
  }

  /**
   * 给宿主桥签一枚短期 ui-pack 凭据（主人面端点调用）。凭据绑包 id +
   * generation + 已确认能力快照；包一更新 generation 就变，旧凭据
   * 自动对不上。未确认的包签不出来——桥那边就算被改了也没凭据可用。
   */
  issueCredential(id: string): { credential: string; pack_id: string; generation: number; capabilities: UiPackCapability[]; expires_at: string } {
    const record = this.index.packs.find((item) => item.id === id);
    if (record === undefined) throw notFoundPack(id);
    if (!record.capabilities_confirmed) {
      throw new HttpError(
        ERROR_CODES.AUTH_FORBIDDEN,
        loc("这个 UI 包的能力还没经你确认，不能给它签凭据", "You haven't confirmed this UI pack's capabilities yet, so it can't get a credential"),
        loc("先在 UI 包管理里看清它声明了什么并确认", "Review what it declares in UI pack management and confirm first"),
        { pack_id: id, capabilities: record.capabilities },
      );
    }
    const credential = `${UI_PACK_CREDENTIAL_PREFIX}${randomBytes(32).toString("hex")}`;
    const expiresAt = new Date(Date.parse(this.now()) + UI_PACK_CREDENTIAL_TTL_MS).toISOString();
    this.credentials.set(hashCredential(credential), {
      packId: record.id, generation: record.generation,
      capabilities: [...record.capabilities], expiresAt,
    });
    this.audit?.record({
      actor: "owner", action: "ui_pack.credential_issued", objectKind: "ui_pack", objectId: id,
      result: "executed", authorization: "capabilities_confirmed",
      detail: { generation: record.generation, capabilities: record.capabilities, expires_at: expiresAt },
    });
    return { credential, pack_id: record.id, generation: record.generation, capabilities: [...record.capabilities], expires_at: expiresAt };
  }

  /**
   * 服务端再验一道：凭据头认不出来、过期、包已更新/删除/能力被
   * 取消确认，一律 null（调用方给 403 并落审计）。回来的能力以
   * 当前索引为准，不信签发时的快照——确认被收回时凭据当场缩水。
   */
  authenticateCredential(credential: string): UiPackCredentialRecord | null {
    if (!credential.startsWith(UI_PACK_CREDENTIAL_PREFIX)) return null;
    const hash = hashCredential(credential);
    let found: UiPackCredentialRecord | null = null;
    for (const [key, record] of this.credentials) {
      const a = Buffer.from(key, "utf8");
      const b = Buffer.from(hash, "utf8");
      if (a.length === b.length && timingSafeEqual(a, b)) found = record;
    }
    if (found === null) return null;
    if (Date.parse(found.expiresAt) <= Date.parse(this.now())) {
      this.credentials.delete(hash);
      return null;
    }
    const current = this.index.packs.find((item) => item.id === found.packId);
    if (current === undefined || current.generation !== found.generation || !current.capabilities_confirmed) {
      this.credentials.delete(hash);
      return null;
    }
    return { ...found, capabilities: [...current.capabilities] };
  }

  revokeCredentials(packId: string): void {
    for (const [key, record] of this.credentials) {
      if (record.packId === packId) this.credentials.delete(key);
    }
  }

  activate(id: string): UiPackActiveResponse {
    if (!this.isBuiltin(id) && !this.index.packs.some((item) => item.id === id)) {
      throw notFoundPack(id);
    }
    // C4：「装了不能激活」——能力未经确认的包激活不了，这条在服务端
    // 判，界面藏不藏按钮都一样。
    const target = this.index.packs.find((item) => item.id === id);
    if (target !== undefined && !target.capabilities_confirmed) {
      this.audit?.record({
        actor: "owner", action: "ui_pack.activate", objectKind: "ui_pack", objectId: id,
        result: "denied", authorization: "awaiting_capability_confirmation",
        detail: { capabilities: target.capabilities },
      });
      throw new HttpError(
        ERROR_CODES.AUTH_FORBIDDEN,
        loc("这个 UI 包的能力还没经你确认，不能激活", "You haven't confirmed this UI pack's capabilities yet, so it can't be activated"),
        loc("先看清它声明了什么能力、意味着什么，确认后再激活", "Review what it declares and what that means, confirm, then activate"),
        { pack_id: id, capabilities: target.capabilities },
      );
    }
    this.audit?.record({
      actor: "owner", action: "ui_pack.activate", objectKind: "ui_pack", objectId: id,
      result: "executed", authorization: target === undefined ? "builtin" : "capabilities_confirmed",
      detail: { capabilities: target?.capabilities ?? [] },
    });
    this.writeIndex({
      schema_version: UI_PACK_INDEX_VERSION,
      active_id: id,
      packs: this.index.packs,
      updated_at: this.now(),
    });
    return this.getActive();
  }

  reload(id: string): UiPackReloadResponse {
    const theme = this.themes.get(id);
    if (theme) {
      theme.generation++;
      theme.updated_at = this.now();
      return { pack: this.viewOf(theme) };
    }
    if (id === BUILTIN_UI_PACK_ID) {
      throw invalidPack(loc("内置界面不支持服务端重载", "The built-in interface doesn't support server reload"), loc("内置包始终跟随 renderer 当前版本", "The built-in pack always follows the renderer's current version"));
    }
    const record = this.index.packs.find((item) => item.id === id);
    if (record === undefined) throw notFoundPack(id);

    if (record.source === "directory" && record.source_path !== null) {
      try {
        const result = this.importDirectory(record.source_path);
        return { pack: result.pack };
      } catch (error) {
        if (error instanceof HttpError && error.code === ERROR_CODES.UI_PACK_NOT_FOUND) {
          throw invalidPack(
            loc(`目录来源已不可用，无法重载: ${record.source_path}`, `The folder source is gone, so it can't reload: ${record.source_path}`),
            loc("源目录被移动或删除后只能重新导入该包", "Once the source folder moves or goes away, the pack can only be re-imported"),
            { source_path: record.source_path },
          );
        }
        if (error instanceof HttpError) throw error;
        throw invalidPack(loc(`重载目录来源失败: ${(error as Error).message}`, `Reloading the folder source failed: ${(error as Error).message}`));
      }
    }

    // ZIP 来源：仅递增 generation（文件目录不变，entry_url ?gen= 更新）。
    const now = this.now();
    const updated: UiPackRecord = {
      ...record,
      generation: record.generation + 1,
      updated_at: now,
    };
    this.writeIndex({
      schema_version: UI_PACK_INDEX_VERSION,
      active_id: this.index.active_id,
      packs: this.index.packs.map((item) => (item.id === id ? updated : item)),
      updated_at: now,
    });
    return { pack: this.viewOf(updated) };
  }

  remove(id: string): UiPackDeleteResponse {
    if (this.isBuiltin(id)) {
      throw invalidPack(loc("内置界面不可删除", "Built-in packs can't be deleted"));
    }
    const record = this.index.packs.find((item) => item.id === id);
    if (record === undefined) throw notFoundPack(id);

    this.revokeCredentials(id);
    const activeId = this.index.active_id === id ? BUILTIN_UI_PACK_ID : this.index.active_id;
    this.writeIndex({
      schema_version: UI_PACK_INDEX_VERSION,
      active_id: activeId,
      packs: this.index.packs.filter((item) => item.id !== id),
      updated_at: this.now(),
    });

    // 仅删除 packsRoot 内该包目录；失败不影响索引删除结果。
    const packDir = join(this.packsRoot, record.id);
    const targetDir = resolve(this.root, record.dir);
    try {
      if (packDir.startsWith(this.packsRoot + sep) && existsSync(packDir)) {
        rmSync(packDir, { recursive: true, force: true });
      }
      if (
        targetDir !== packDir &&
        targetDir.startsWith(this.packsRoot + sep) &&
        existsSync(targetDir)
      ) {
        rmSync(targetDir, { recursive: true, force: true });
      }
    } catch {
      // 文件被占用时索引已移除，目录残留不阻塞响应。
    }

    return uiPackDeleteResponseSchema.parse({ deleted: true, active_id: activeId });
  }

  // ── 静态资源解析 ─────────────────────────────────────────────────────

  resolveFile(
    id: string,
    relativePath: string,
  ): { filePath: string; contentType: string; size: number; etag: string; lastModified: string } | null {
    if (id === BUILTIN_UI_PACK_ID) return null;
    const record = this.themes.get(id) ?? this.index.packs.find((item) => item.id === id);
    if (record === undefined) return null;
    if (typeof relativePath !== "string" || relativePath.length === 0) return null;
    if (
      relativePath.includes("\0") ||
      relativePath.includes("\\") ||
      relativePath.startsWith("/") ||
      /^[A-Za-z]:/.test(relativePath)
    ) {
      return null;
    }
    const segments = relativePath.split("/");
    if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
      return null;
    }
    const dir = record.builtin ? record.dir : resolve(this.root, record.dir);
    if (!record.builtin && !dir.startsWith(this.packsRoot + sep)) return null;
    const full = resolve(dir, relativePath);
    if (!full.startsWith(dir + sep)) return null;
    let st;
    try {
      st = statSync(full);
    } catch {
      return null;
    }
    if (!st.isFile()) return null;
    return {
      filePath: full,
      contentType: contentTypeFor(relativePath),
      size: st.size,
      etag: buildStrongEtag(st.size, st.mtimeMs, st.ino),
      lastModified: new Date(st.mtimeMs).toUTCString(),
    };
  }
}
