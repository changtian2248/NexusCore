import { randomBytes } from "node:crypto";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type Dirent,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { ERROR_CODES, type SlotInfo, type SlotSource } from "@nexuscore/contracts";
import { HttpError } from "../errors.js";
import { loc } from "@nexuscore/contracts";

export const SLOT_ID_RE = /^[a-z0-9][a-z0-9._-]{0,48}$/;
/** harness id 只允许小写字母、数字与连字符，且以字母或数字开头。 */
export const HARNESS_ID_RE = /^[a-z0-9][a-z0-9-]*$/;

export interface DshSlotRecord {
  id: string;
  label?: string;
  root: string;
  dshHome: string;
  defaultProfile: string;
  version: string;
  source?: SlotSource;
  installedAt?: string;
}

export interface SlotRecord {
  id: string;
  label?: string;
  root: string;
  /** dsh 落盘为 dsh_home，其它 harness 落盘为 home。 */
  home: string;
  defaultProfile: string;
  version: string;
  source?: SlotSource;
  installedAt?: string;
  /** A11 版本锁定：不参与更新提醒，不能直接删。 */
  locked?: boolean;
  /** 用户显式同意 home 指回真实目录（S1A-6）。 */
  allowExternalHome?: boolean;
}

const SIZE_ENTRY_LIMIT = 20_000;

function assertHarnessId(harness: string): void {
  if (!HARNESS_ID_RE.test(harness)) {
    throw new HttpError(ERROR_CODES.SLOT_INVALID, loc(`harness id 不合法: ${harness}`, `Invalid harness id: ${harness}`), loc("只能用小写字母、数字与 -，且以字母或数字开头", "Only lowercase letters, digits, and -, starting with a letter or digit"));
  }
}

export function slotsFile(dataDir: string, harness: string): string {
  assertHarnessId(harness);
  return join(dataDir, "harness", harness, "slots.json");
}

export function slotRoot(dataDir: string, harness: string, id: string): string {
  assertHarnessId(harness);
  if (!SLOT_ID_RE.test(id)) {
    throw new HttpError(ERROR_CODES.SLOT_INVALID, loc(`槽位 id 不合法: ${id}`, `Invalid slot id: ${id}`), loc("只能用小写字母、数字、.、_、-，且以字母或数字开头", "Only lowercase letters, digits, ., _, and -, starting with a letter or digit"));
  }
  return join(dataDir, "harness", harness, "slots", id);
}

export function slotHome(dataDir: string, harness: string, id: string): string {
  assertHarnessId(harness);
  if (!SLOT_ID_RE.test(id)) {
    throw new HttpError(ERROR_CODES.SLOT_INVALID, loc(`槽位 id 不合法: ${id}`, `Invalid slot id: ${id}`), loc("只能用小写字母、数字、.、_、-，且以字母或数字开头", "Only lowercase letters, digits, ., _, and -, starting with a letter or digit"));
  }
  return join(dataDir, "harness", harness, "homes", id);
}

export function dshSlotsFile(dataDir: string): string {
  return join(dataDir, "harness", "dsh", "slots.json");
}

export function dshSlotRoot(dataDir: string, id: string): string {
  return join(dataDir, "harness", "dsh", "slots", id);
}

export function dshSlotHome(dataDir: string, id: string): string {
  return join(dataDir, "harness", "dsh", "homes", id);
}

export function managedRoot(dataDir: string): string {
  return join(dataDir, "harness");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readSource(value: unknown): SlotSource | undefined {
  if (!isRecord(value)) return undefined;
  const kind = value["kind"];
  if (kind !== "npm" && kind !== "manual" && kind !== "local") return undefined;
  const source: SlotSource = { kind };
  if (typeof value["package"] === "string") source.package = value["package"];
  if (typeof value["spec"] === "string") source.spec = value["spec"];
  return source;
}

function homeKey(harness: string): "dsh_home" | "home" {
  return harness === "dsh" ? "dsh_home" : "home";
}

export function readSlots(dataDir: string, harness: string): SlotRecord[] {
  let raw: string;
  try {
    raw = readFileSync(slotsFile(dataDir, harness), "utf8");
  } catch {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const list = isRecord(parsed) ? parsed["slots"] : undefined;
  if (!Array.isArray(list)) return [];
  const key = homeKey(harness);
  const records: SlotRecord[] = [];
  for (const item of list) {
    if (!isRecord(item)) continue;
    const id = item["id"];
    const root = item["root"];
    if (typeof id !== "string" || !SLOT_ID_RE.test(id) || typeof root !== "string" || root === "") continue;
    const record: SlotRecord = {
      id,
      root,
      home: typeof item[key] === "string" ? (item[key] as string) : slotHome(dataDir, harness, id),
      defaultProfile: typeof item["default_profile"] === "string" ? item["default_profile"] : "",
      version: typeof item["version"] === "string" ? item["version"] : "",
    };
    if (typeof item["label"] === "string") record.label = item["label"];
    const source = readSource(item["source"]);
    if (source) record.source = source;
    if (typeof item["installed_at"] === "string") record.installedAt = item["installed_at"];
    if (item["locked"] === true) record.locked = true;
    if (item["allow_external_home"] === true) record.allowExternalHome = true;
    records.push(record);
  }
  return records;
}

function slotJsonFor(harness: string, record: SlotRecord): Record<string, unknown> {
  const json: Record<string, unknown> = { id: record.id, root: record.root, [homeKey(harness)]: record.home };
  if (record.label !== undefined) json["label"] = record.label;
  json["default_profile"] = record.defaultProfile;
  json["version"] = record.version;
  if (record.source !== undefined) json["source"] = record.source;
  if (record.installedAt !== undefined) json["installed_at"] = record.installedAt;
  if (record.locked) json["locked"] = true;
  if (record.allowExternalHome) json["allow_external_home"] = true;
  return json;
}

function atomicWrite(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = join(dirname(file), `.slots.json.tmp-${process.pid}-${randomBytes(4).toString("hex")}`);
  writeFileSync(tmp, content, "utf8");
  try {
    renameSync(tmp, file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EEXIST" && code !== "EPERM") {
      try {
        unlinkSync(tmp);
      } catch {
        // 临时文件清不掉不影响原始错误。
      }
      throw error;
    }
    try {
      unlinkSync(file);
    } catch {
      // 目标本就不存在，交给下面的 rename 报真正的错。
    }
    try {
      renameSync(tmp, file);
    } catch (retry) {
      try {
        unlinkSync(tmp);
      } catch {
        // 临时文件清不掉不影响原始错误。
      }
      throw retry;
    }
  }
}

export function writeSlots(dataDir: string, harness: string, records: SlotRecord[]): void {
  assertHarnessId(harness);
  const body = `${JSON.stringify({ slots: records.map((record) => slotJsonFor(harness, record)) }, null, 2)}\n`;
  atomicWrite(slotsFile(dataDir, harness), body);
}

export function readDshSlots(dataDir: string): DshSlotRecord[] {
  return readSlots(dataDir, "dsh").map((record) => {
    const dsh: DshSlotRecord = {
      id: record.id,
      root: record.root,
      dshHome: record.home,
      defaultProfile: record.defaultProfile,
      version: record.version,
    };
    if (record.label !== undefined) dsh.label = record.label;
    if (record.source !== undefined) dsh.source = record.source;
    if (record.installedAt !== undefined) dsh.installedAt = record.installedAt;
    return dsh;
  });
}

function slotJson(record: DshSlotRecord): Record<string, unknown> {
  const slot: SlotRecord = {
    id: record.id,
    root: record.root,
    home: record.dshHome,
    defaultProfile: record.defaultProfile,
    version: record.version,
  };
  if (record.label !== undefined) slot.label = record.label;
  if (record.source !== undefined) slot.source = record.source;
  if (record.installedAt !== undefined) slot.installedAt = record.installedAt;
  return slotJsonFor("dsh", slot);
}

export function writeDshSlots(dataDir: string, records: DshSlotRecord[]): void {
  const file = dshSlotsFile(dataDir);
  atomicWrite(file, `${JSON.stringify({ slots: records.map(slotJson) }, null, 2)}\n`);
}

function sanitizeVersion(version: string): string {
  return version
    .toLowerCase()
    .replaceAll("+", "-")
    .replace(/[^a-z0-9._-]/g, "");
}

export function allocateSlotIdFor(harness: string, existing: string[], version: string, requested?: string): string {
  if (requested !== undefined) {
    if (!SLOT_ID_RE.test(requested)) {
      throw new HttpError(ERROR_CODES.SLOT_INVALID, loc(`槽位 id 不合法: ${requested}`, `Invalid slot id: ${requested}`), loc("只能用小写字母、数字、.、_、-，且以字母或数字开头", "Only lowercase letters, digits, ., _, and -, starting with a letter or digit"));
    }
    if (existing.includes(requested)) {
      throw new HttpError(ERROR_CODES.SLOT_INVALID, loc(`槽位 id 已存在: ${requested}`, `That slot id already exists: ${requested}`), loc("换一个 slot_id", "Pick another slot_id"));
    }
    return requested;
  }
  const cleaned = sanitizeVersion(version);
  const base = `${harness}-${cleaned}`;
  if (cleaned === "" || !SLOT_ID_RE.test(base)) {
    throw new HttpError(ERROR_CODES.SLOT_INVALID, loc(`版本号无法生成槽位 id: ${version}`, `That version can't produce a slot id: ${version}`), loc("改用显式 slot_id", "Use an explicit slot_id"));
  }
  if (!existing.includes(base)) return base;
  for (let n = 2; n <= 50; n += 1) {
    const candidate = `${base}-${n}`;
    if (SLOT_ID_RE.test(candidate) && !existing.includes(candidate)) return candidate;
  }
  throw new HttpError(ERROR_CODES.SLOT_INVALID, loc(`槽位 id 冲突过多: ${base}`, `Too many slot id collisions: ${base}`), loc("改用显式 slot_id", "Use an explicit slot_id"));
}

export function allocateSlotId(existing: string[], version: string, requested?: string): string {
  return allocateSlotIdFor("dsh", existing, version, requested);
}

/** 解析后必须严格落在 `<dataDir>/harness` 之内，等于 harness 根本身也不行。 */
export function assertManagedPath(dataDir: string, target: string): void {
  const base = resolve(dataDir, "harness");
  const resolved = resolve(target);
  const rel = relative(base, resolved);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new HttpError(ERROR_CODES.SLOT_INVALID, loc(`路径不在托管目录内: ${target}`, `That path isn't inside the managed directory: ${target}`), loc("只能操作 <data_dir>/harness 下的子目录", "Only subdirectories under <data_dir>/harness can be touched"));
  }
}

export function removeManagedDir(dataDir: string, target: string): boolean {
  assertManagedPath(dataDir, target);
  try {
    if (!statSync(target).isDirectory()) return false;
  } catch {
    return false;
  }
  try {
    rmSync(target, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

export function dirSize(dir: string): number | null {
  try {
    if (!statSync(dir).isDirectory()) return null;
  } catch {
    return null;
  }
  let total = 0;
  let seen = 0;
  const walk = (current: string): boolean => {
    let entries: Dirent[];
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return true;
    }
    for (const entry of entries) {
      seen += 1;
      if (seen > SIZE_ENTRY_LIMIT) return false;
      if (entry.isSymbolicLink()) continue;
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        if (!walk(path)) return false;
      } else if (entry.isFile()) {
        try {
          total += statSync(path).size;
        } catch {
          // 单个文件读不到就跳过。
        }
      }
    }
    return true;
  };
  try {
    walk(dir);
    return total;
  } catch {
    return null;
  }
}

function readPackage(root: string): { name: string; version: string } | null {
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(join(root, "node_modules", "@deepseek-ai", "dsh", "package.json"), "utf8"),
    );
    if (!isRecord(parsed)) return null;
    const name = parsed["name"];
    const version = parsed["version"];
    if (name !== "@deepseek-ai/dsh" || typeof version !== "string" || version === "") return null;
    return { name, version };
  } catch {
    return null;
  }
}

function isManaged(dataDir: string, target: string): boolean {
  try {
    assertManagedPath(dataDir, target);
    return true;
  } catch {
    return false;
  }
}

export function inspectSlot(dataDir: string, record: DshSlotRecord): SlotInfo {
  const pkg = readPackage(record.root);
  const managed = isManaged(dataDir, record.root);
  const status = pkg ? "ready" : managed ? "unusable" : "unknown";
  return {
    harness_id: "dsh",
    id: record.id,
    version: pkg ? pkg.version : record.version || null,
    label: record.label ?? null,
    root: record.root,
    home: record.dshHome || null,
    status,
    size_bytes: managed ? dirSize(record.root) : null,
    installed_at: record.installedAt ?? null,
    source: record.source ?? null,
  };
}

export function listDshSlots(dataDir: string): SlotInfo[] {
  return readDshSlots(dataDir).map((record) => inspectSlot(dataDir, record));
}

export interface NpmPackageCheck {
  name: string;
  version: string;
  binPath: string;
}

/** 解析 package.json 的 bin 字段，返回包目录内的入口文件绝对路径；解析不到或越界/不存在则 null。 */
function resolveBinPath(pkgDir: string, bin: unknown): string | null {
  let rel: string | null = null;
  if (typeof bin === "string") {
    rel = bin;
  } else if (isRecord(bin)) {
    for (const value of Object.values(bin)) {
      if (typeof value === "string" && value !== "") {
        rel = value;
        break;
      }
    }
  }
  if (rel === null || rel === "") return null;
  const base = resolve(pkgDir);
  const abs = isAbsolute(rel) ? resolve(rel) : resolve(base, rel);
  const inside = relative(base, abs);
  if (inside === "" || inside.startsWith("..") || isAbsolute(inside)) return null;
  try {
    if (!statSync(abs).isFile()) return null;
  } catch {
    return null;
  }
  return abs;
}

/** 校验 <root>/node_modules/<pkgName> 下的包：name 与版本必须匹配，bin 入口文件必须存在。 */
export function checkNpmPackage(root: string, pkgName: string, expectedVersion?: string): NpmPackageCheck | null {
  if (pkgName === "") return null;
  const pkgDir = join(root, "node_modules", ...pkgName.split("/"));
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const name = parsed["name"];
  const version = parsed["version"];
  if (name !== pkgName) return null;
  if (typeof version !== "string" || version === "") return null;
  if (expectedVersion !== undefined && version !== expectedVersion) return null;
  const binPath = resolveBinPath(pkgDir, parsed["bin"]);
  if (binPath === null) return null;
  return { name, version, binPath };
}

/** 通用槽位检查：包可读为 ready，托管目录内缺包为 unusable，其余为 unknown。 */
export function inspectSlotFor(dataDir: string, harness: string, record: SlotRecord, pkgName: string): SlotInfo {
  const pkg = checkNpmPackage(record.root, pkgName);
  const managed = isManaged(dataDir, record.root);
  const status = pkg ? "ready" : managed ? "unusable" : "unknown";
  return {
    harness_id: harness,
    id: record.id,
    version: pkg ? pkg.version : record.version || null,
    label: record.label ?? null,
    root: record.root,
    home: record.home || null,
    status,
    size_bytes: managed ? dirSize(record.root) : null,
    installed_at: record.installedAt ?? null,
    source: record.source ?? null,
    locked: record.locked === true,
  };
}

export function listSlots(dataDir: string, harness: string, pkgName: string): SlotInfo[] {
  return readSlots(dataDir, harness).map((record) => inspectSlotFor(dataDir, harness, record, pkgName));
}
