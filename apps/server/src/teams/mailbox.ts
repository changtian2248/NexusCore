// 团队信箱的落盘与校验层（只做文件系统 + schema 校验；不碰 DB / HTTP / 进程）
// 规格：docs/TEAM_RUNTIME_SPEC.md §2「信箱落盘」、§7「路径安全」
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { ERROR_CODES } from "@nexuscore/contracts";
import { HttpError } from "../errors.js";
import { loc } from "@nexuscore/contracts";

/**
 * zod 只在 `@nexuscore/contracts` 的依赖里（server 未直接依赖、也不允许改 package.json / 锁文件），
 * 所以这里按 workspace 依赖做运行时解析；类型用下面的最小结构声明（结构与 zod v3 一致）。
 */
interface ZodIssueLike {
  path: Array<string | number>;
  message: string;
}
type SafeParseResult<T> =
  | { success: true; data: T }
  | { success: false; error: { issues: ZodIssueLike[] } };
interface ZodSchema<T> {
  safeParse(input: unknown): SafeParseResult<T>;
}
interface ZodFactory {
  object(shape: Record<string, unknown>): { strict(): ZodSchema<MailboxFile> };
  string(): { min(n: number): unknown };
  number(): { int(): { min(n: number): unknown } };
  boolean(): unknown;
  enum(values: readonly [string, ...string[]]): unknown;
}

function loadZod(): ZodFactory {
  const requireFromHere = createRequire(import.meta.url);
  try {
    return (requireFromHere("zod") as { z: ZodFactory }).z;
  } catch {
    const contractsEntry = requireFromHere.resolve("@nexuscore/contracts");
    const zodEntry = requireFromHere.resolve("zod", { paths: [dirname(contractsEntry)] });
    return (requireFromHere(zodEntry) as { z: ZodFactory }).z;
  }
}

const z: ZodFactory = loadZod();

/** 落盘文件内容（每收件人目录下一个文件 = 一次投递）。 */
export interface MailboxFile {
  delivery_id: string;
  seq: number;
  message_id: string;
  from_member_id: string;
  kind: "dm" | "broadcast";
  body: string;
  auto_reply: boolean;
  created_at: string;
}

export const mailboxFileSchema: ZodSchema<MailboxFile> = z
  .object({
    delivery_id: z.string().min(1),
    seq: z.number().int().min(1),
    message_id: z.string().min(1),
    from_member_id: z.string().min(1),
    kind: z.enum(["dm", "broadcast"]),
    body: z.string().min(1),
    auto_reply: z.boolean(),
    created_at: z.string().min(1),
  })
  .strict();

/** 路径段白名单：`[A-Za-z0-9._-]+`，长度 1..80，且不是 "." / ".."（拒绝路径穿越）。 */
const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;
const MAX_SEGMENT_LENGTH = 80;

/** 路径段是否安全（teamId / memberId / deliveryId 都要过这一关）。 */
export function safeSegment(segment: string): boolean {
  if (typeof segment !== "string") return false;
  if (segment.length < 1 || segment.length > MAX_SEGMENT_LENGTH) return false;
  if (segment === "." || segment === "..") return false;
  return SAFE_SEGMENT.test(segment);
}

/** 非法路径段直接抛 400，避免拼出 `<dataDir>` 之外的路径。 */
export function assertSafeSegment(segment: string, label: string): void {
  if (!safeSegment(segment)) {
    throw new HttpError(
      ERROR_CODES.VALIDATION_INVALID_REQUEST,
      loc(`非法路径段（${label}）: ${segment}`, `Illegal path segment (${label}): ${segment}`),
      loc("teamId / memberId 只允许 [A-Za-z0-9._-]，长度 1..80，且不能是 . 或 ..", "teamId / memberId only allow [A-Za-z0-9._-], 1..80 long, and can't be . or .."),
    );
  }
}

/** 收件人信箱目录：`<dataDir>/teams/<teamId>/mailbox/<memberId>`。 */
export function mailboxDir(dataDir: string, teamId: string, memberId: string): string {
  assertSafeSegment(teamId, "teamId");
  assertSafeSegment(memberId, "memberId");
  return join(dataDir, "teams", teamId, "mailbox", memberId);
}

/** 隔离目录：`<mailboxDir>/quarantine`（坏文件不丢弃，挪到这里）。 */
export function quarantineDir(dataDir: string, teamId: string, memberId: string): string {
  return join(mailboxDir(dataDir, teamId, memberId), "quarantine");
}

/** 投递文件名：`<seq 左补零 8 位>-<deliveryId>.json`（seq 必须正整数、deliveryId 必须是安全路径段）。 */
export function deliveryFileName(seq: number, deliveryId: string): string {
  if (!Number.isInteger(seq) || seq < 1) {
    throw new HttpError(
      ERROR_CODES.VALIDATION_INVALID_REQUEST,
      loc(`非法投递序号（seq）: ${String(seq)}`, `Illegal delivery sequence (seq): ${String(seq)}`),
      loc("seq 必须是 >= 1 的整数", "seq must be an integer >= 1"),
    );
  }
  assertSafeSegment(deliveryId, "deliveryId");
  return `${String(seq).padStart(8, "0")}-${deliveryId}.json`;
}

export type ReadDeliveryResult = { ok: true; payload: MailboxFile } | { ok: false; error: string };

/** fileRel 必须是纯文件名：不能含 `/`、`\`、`..`，不能是 "." / ".."，不能为空。 */
function isPlainFileName(fileRel: string): boolean {
  if (typeof fileRel !== "string") return false;
  if (fileRel.length < 1) return false;
  if (fileRel === "." || fileRel === "..") return false;
  if (fileRel.includes("/") || fileRel.includes("\\")) return false;
  if (fileRel.includes("..")) return false;
  return true;
}

/** 校验 payload：不过则抛 400（调用方事务回滚，不允许半写）。 */
function parsePayload(payload: MailboxFile): MailboxFile {
  const parsed = mailboxFileSchema.safeParse(payload);
  if (!parsed.success) {
    const summary = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
      .join("; ");
    throw new HttpError(
      ERROR_CODES.VALIDATION_INVALID_REQUEST,
      loc(`信箱文件校验失败: ${summary}`, `Mailbox file validation failed: ${summary}`),
      loc("投递内容必须严格匹配 mailboxFileSchema", "Delivered content must match mailboxFileSchema exactly"),
      { issues: parsed.error.issues },
    );
  }
  return parsed.data;
}

/**
 * 写入一次投递：校验 → mkdir -p 收件人目录 → 同目录临时文件 → rename 原子替换。
 * 返回 file_rel（纯文件名）。
 */
export function writeDelivery(
  dataDir: string,
  teamId: string,
  memberId: string,
  payload: MailboxFile,
): string {
  const data = parsePayload(payload);
  const dir = mailboxDir(dataDir, teamId, memberId);
  const fileRel = deliveryFileName(data.seq, data.delivery_id);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.tmp-${process.pid}-${Math.random().toString(36).slice(2)}-${fileRel}`);
  const target = join(dir, fileRel);
  try {
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    renameSync(tmp, target);
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // 清理失败不影响抛错：临时文件不会被当成投递（文件名以 .tmp- 开头）。
    }
    throw error;
  }
  return fileRel;
}

/** 读取并校验单个文件；任何失败都转成 `{ ok:false, error }`，绝不抛异常。 */
function readPayloadFile(absPath: string): ReadDeliveryResult {
  if (!existsSync(absPath)) {
    return { ok: false, error: `信箱文件不存在: ${absPath}` };
  }
  let raw: string;
  try {
    raw = readFileSync(absPath, "utf8");
  } catch (error) {
    return { ok: false, error: `信箱文件读取失败: ${(error as Error).message}` };
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch (error) {
    return { ok: false, error: `信箱文件 JSON 解析失败: ${(error as Error).message}` };
  }
  const parsed = mailboxFileSchema.safeParse(parsedJson);
  if (!parsed.success) {
    const summary = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
      .join("; ");
    return { ok: false, error: `信箱文件校验失败: ${summary}` };
  }
  return { ok: true, payload: parsed.data };
}

/** 读取收件箱中的 fileRel 并校验；失败时返回 `{ ok:false, error }`（不抛）。 */
export function readDelivery(
  dataDir: string,
  teamId: string,
  memberId: string,
  fileRel: string,
): ReadDeliveryResult {
  if (!isPlainFileName(fileRel)) {
    return { ok: false, error: `非法文件名: ${String(fileRel)}` };
  }
  let dir: string;
  try {
    dir = mailboxDir(dataDir, teamId, memberId);
  } catch (error) {
    return { ok: false, error: `非法路径段: ${(error as Error).message}` };
  }
  return readPayloadFile(join(dir, fileRel));
}

/**
 * 隔离：把收件箱里的 fileRel 移到 quarantine（同名覆盖）。
 * 固定行为：非法 fileRel 与文件不存在一致 → 返回 false，不抛错（调用方无需 try/catch）。
 */
export function quarantineDelivery(
  dataDir: string,
  teamId: string,
  memberId: string,
  fileRel: string,
): boolean {
  if (!isPlainFileName(fileRel)) return false;
  try {
    const dir = mailboxDir(dataDir, teamId, memberId);
    const src = join(dir, fileRel);
    if (!existsSync(src)) return false;
    const qdir = quarantineDir(dataDir, teamId, memberId);
    mkdirSync(qdir, { recursive: true });
    renameSync(src, join(qdir, fileRel));
    return true;
  } catch {
    return false;
  }
}

/** 列出隔离区所有文件名（字典序；目录不存在/为空/路径段非法返回 []）。 */
export function listQuarantined(dataDir: string, teamId: string, memberId: string): string[] {
  try {
    const qdir = quarantineDir(dataDir, teamId, memberId);
    if (!existsSync(qdir)) return [];
    return readdirSync(qdir, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

/**
 * 修复：扫描隔离区文件并重新校验——合法 → 移回收件箱（同名覆盖）记入 repaired；
 * 仍非法 → 留在隔离区记入 remaining。返回的文件名均为字典序。
 */
export function repairMailbox(
  dataDir: string,
  teamId: string,
  memberId: string,
): { repaired: string[]; remaining: string[] } {
  const names = listQuarantined(dataDir, teamId, memberId);
  if (names.length === 0) return { repaired: [], remaining: [] };
  let dir: string;
  let qdir: string;
  try {
    dir = mailboxDir(dataDir, teamId, memberId);
    qdir = quarantineDir(dataDir, teamId, memberId);
  } catch {
    return { repaired: [], remaining: names.sort() };
  }
  const repaired: string[] = [];
  const remaining: string[] = [];
  for (const name of names) {
    const result = readPayloadFile(join(qdir, name));
    if (result.ok) {
      try {
        mkdirSync(dir, { recursive: true });
        renameSync(join(qdir, name), join(dir, name));
        repaired.push(name);
      } catch {
        remaining.push(name);
      }
    } else {
      remaining.push(name);
    }
  }
  return { repaired: repaired.sort(), remaining: remaining.sort() };
}
