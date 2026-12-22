import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  scrypt as scryptCb,
  type CipherGCM,
  type DecipherGCM,
} from "node:crypto";
import { closeSync, createWriteStream, openSync, promises as fs, readSync } from "node:fs";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { crc32 as zlibCrc32, createGunzip, createGzip, deflateRawSync, gzipSync } from "node:zlib";
import { extractZip, ZipError } from "../ui-packs/zip.js";
import { ERROR_CODES, loc } from "@nexuscore/contracts";
import { localized } from "../locale.js";
import { HttpError } from "../errors.js";

export const ARCHIVE_MAGIC = Buffer.from("NXCB", "ascii");
export const BACKUP_FORMAT = "nexuscore-backup";
export const BACKUP_FORMAT_VERSION = 1;
export const SCRYPT_PARAMS = { N: 131072, r: 8, p: 1, keylen: 32 };
export const MIN_PASSWORD_LENGTH = 8;

const HEADER_VERSION = 1;
const SALT_LEN = 16;
const NONCE_LEN = 12;
const TAG_LEN = 16;
const TAR_BLOCK = 512;
const SCRYPT_MAXMEM = 512 * 1024 * 1024;

export interface ArchiveHeader {
  format: "nexuscore-backup";
  format_version: number;
  created_at: string;
  encrypted: boolean;
  kdf?: { name: "scrypt"; N: number; r: number; p: number; keylen: number };
  salt?: string;
  nonce?: string;
  cipher?: "aes-256-gcm";
}

export interface ManifestEntry {
  path: string;
  size: number;
  sha256: string;
  harness_id?: string;
  category?: string;
}

export interface BackupManifest {
  format_version: number;
  created_at: string;
  entries: ManifestEntry[];
  [key: string]: unknown;
}

export interface ArchiveEntryInput {
  path: string;
  data: Buffer | NodeJS.ReadableStream;
  size: number;
  sha256: string;
}

export interface ArchiveEntry {
  path: string;
  data: Buffer;
}

export interface WriteArchiveOptions {
  manifest: BackupManifest;
  entries: Iterable<ArchiveEntryInput> | AsyncIterable<ArchiveEntryInput>;
  /** 不传或空串 = 不加密；非空必须不少于 MIN_PASSWORD_LENGTH 个字符。 */
  password?: string;
  createdAt?: string;
}

function corrupt(message: string): HttpError {
  return new HttpError(ERROR_CODES.BACKUP_CORRUPT, message);
}

function assertSafePath(path: string): void {
  if (typeof path !== "string" || path.length === 0) throw corrupt(localized(loc("归档条目路径非法", "An archive entry path isn't valid")));
  if (path.includes("\\") || path.includes("\0")) throw corrupt(localized(loc("归档条目路径非法", "An archive entry path isn't valid")));
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) throw corrupt(localized(loc("归档条目路径非法", "An archive entry path isn't valid")));
  for (const segment of path.split("/")) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      throw corrupt(localized(loc("归档条目路径非法", "An archive entry path isn't valid")));
    }
  }
}

function splitUstarPath(path: string): { name: string; prefix: string } {
  if (Buffer.byteLength(path) <= 100) return { name: path, prefix: "" };
  const slash = path.lastIndexOf("/");
  if (slash <= 0 || slash > 155 || Buffer.byteLength(path.slice(slash + 1)) > 100) {
    throw corrupt(localized(loc("归档条目路径超出 ustar 长度上限", "An archive entry path exceeds the ustar length limit")));
  }
  const prefix = path.slice(0, slash);
  const name = path.slice(slash + 1);
  if (Buffer.byteLength(prefix) > 155) throw corrupt(localized(loc("归档条目路径超出 ustar 长度上限", "An archive entry path exceeds the ustar length limit")));
  return { name, prefix };
}

function checksumOctal(header: Buffer): string {
  let sum = 0;
  for (let i = 0; i < TAR_BLOCK; i++) sum += header[i] ?? 0;
  return sum.toString(8).padStart(6, "0");
}

/** 构造一条 ustar 文件头（typeflag '0'）。供测试构造恶意归档。 */
export function tarHeader(path: string, size: number): Buffer {
  const { name, prefix } = splitUstarPath(path);
  const header = Buffer.alloc(TAR_BLOCK, 0);
  header.write(name, 0, 100, "utf8");
  header.write("0000644\0", 100, "ascii");
  header.write("0000000\0", 108, "ascii");
  header.write("0000000\0", 116, "ascii");
  header.write(`${size.toString(8).padStart(11, "0")}\0`, 124, "ascii");
  header.write("00000000000\0", 136, "ascii");
  header.fill(0x20, 148, 156);
  header.write("0", 156, "ascii");
  header.write("ustar\0", 257, "ascii");
  header.write("00", 263, "ascii");
  if (prefix) header.write(prefix, 345, 155, "utf8");
  const sum = checksumOctal(header);
  header.write(sum, 148, 6, "ascii");
  header[154] = 0;
  return header;
}

function padding(size: number): number {
  const remainder = size % TAR_BLOCK;
  return remainder === 0 ? 0 : TAR_BLOCK - remainder;
}

interface TarItem {
  path: string;
  data: Buffer | NodeJS.ReadableStream;
  size: number;
  verify?: { sha256: string };
}

/** 把条目流式写成 ustar。verify 存在时边写边核对字节数与 sha256。 */
export function tarStream(items: AsyncIterable<TarItem>): Readable {
  return Readable.from(
    (async function* () {
      for await (const item of items) {
        yield tarHeader(item.path, item.size);
        const hash = item.verify ? createHash("sha256") : null;
        let seen = 0;
        const source = Buffer.isBuffer(item.data) ? Readable.from([item.data]) : item.data;
        for await (const chunk of source as AsyncIterable<Buffer | string>) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          seen += buf.length;
          hash?.update(buf);
          yield buf;
        }
        if (seen !== item.size) throw corrupt(localized(loc("条目校验和不匹配：字节数不符", "Entry checksum mismatch: byte count differs")));
        if (hash && hash.digest("hex") !== item.verify?.sha256) {
          throw corrupt(localized(loc("条目校验和不匹配：sha256 不符", "Entry checksum mismatch: sha256 differs")));
        }
        const pad = padding(item.size);
        if (pad > 0) yield Buffer.alloc(pad, 0);
      }
      yield Buffer.alloc(TAR_BLOCK * 2, 0);
    })(),
  );
}

function parseOctal(buf: Buffer): number {
  const text = buf.toString("ascii").replace(/\0.*/, "").trim();
  if (text.length === 0) return 0;
  const value = Number.parseInt(text, 8);
  if (!Number.isFinite(value) || value < 0) throw corrupt(localized(loc("归档 tar 头损坏", "The archive tar header is damaged")));
  return value;
}

export interface ParsedTarEntry {
  path: string;
  data: Buffer;
}

/** 解析内存中的 ustar。供测试与读取共用。 */
export function parseTar(buf: Buffer, limits: BackupLimits = BACKUP_LIMITS): ParsedTarEntry[] {
  const entries: ParsedTarEntry[] = [];
  let offset = 0;
  let zeroRun = 0;
  while (offset + TAR_BLOCK <= buf.length) {
    const header = buf.subarray(offset, offset + TAR_BLOCK);
    offset += TAR_BLOCK;
    if (header.every((byte) => byte === 0)) {
      zeroRun += 1;
      if (zeroRun >= 2) break;
      continue;
    }
    zeroRun = 0;
    const stored = header.subarray(148, 156);
    const copy = Buffer.from(header);
    copy.fill(0x20, 148, 156);
    if (`${checksumOctal(copy)}\0 ` !== stored.toString("ascii")) throw corrupt(localized(loc("归档 tar 头校验失败", "The archive tar header failed its checksum")));
    const typeflag = header[156] ?? 0x30;
    if (typeflag !== 0x30 && typeflag !== 0x00) throw corrupt(localized(loc("归档含不支持的 tar 条目类型", "The archive contains an unsupported tar entry type")));
    const name = header.subarray(0, 100).toString("utf8").replace(/\0.*/, "");
    const prefix = header.subarray(345, 500).toString("utf8").replace(/\0.*/, "");
    const path = prefix.length > 0 ? `${prefix}/${name}` : name;
    const size = parseOctal(header.subarray(124, 136));
    if (entries.length >= limits.maxEntries) throw limitError(localized(loc("归档条目数超过上限", "The archive has more entries than the limit allows")));
    if (size > limits.maxFileBytes) throw limitError(localized(loc("归档单文件超过上限", "A single file in the archive exceeds the size limit")));
    if (offset + size > buf.length) throw corrupt(localized(loc("归档 tar 条目被截断", "An archive tar entry is truncated")));
    const data = Buffer.from(buf.subarray(offset, offset + size));
    offset += size + padding(size);
    entries.push({ path, data });
  }
  if (zeroRun < 2) throw corrupt(localized(loc("归档 tar 缺少结束块", "The archive tar is missing its end blocks")));
  return entries;
}

export interface ScryptParams { N: number; r: number; p: number; keylen: number }

/**
 * C17：KDF 参数读头里的，不读写死常量——不然将来调参数旧包就解不开。
 * 上下限同时防两头：太小是降级攻击（把 N 改成 2 再暴力），太大是 DoS
 * （N=2^30 让恢复把内存吃光）。越界直接判损坏，不试。
 */
export function validatedScryptParams(raw: unknown): ScryptParams {
  const k = raw as Partial<ScryptParams> | null;
  if (k === null || typeof k !== "object") throw corrupt(localized(loc("加密归档缺少 KDF 参数", "The encrypted archive is missing its KDF parameters")));
  const { N, r, p, keylen } = k;
  if (
    typeof N !== "number" || !Number.isInteger(N) || N < 16384 || N > 1048576 || (N & (N - 1)) !== 0 ||
    typeof r !== "number" || !Number.isInteger(r) || r < 1 || r > 32 ||
    typeof p !== "number" || !Number.isInteger(p) || p < 1 || p > 8 ||
    keylen !== 32
  ) throw corrupt(localized(loc("KDF 参数越界（可能是降级或 DoS 构造），拒绝解密", "KDF parameters are out of bounds (possibly a downgrade or DoS construction); refusing to decrypt")));
  return { N, r, p, keylen };
}

function deriveKey(password: string, salt: Buffer, params: ScryptParams = SCRYPT_PARAMS): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCb(
      Buffer.from(password, "utf8"),
      salt,
      params.keylen,
      { N: params.N, r: params.r, p: params.p, maxmem: SCRYPT_MAXMEM },
      (error, key) => (error ? reject(error) : resolve(key)),
    );
  });
}

/** C17 解压三重上限：机制复用 UI 包那套，数值按备份体量放宽但仍有界。 */
export const BACKUP_LIMITS = {
  maxEntries: 20000,
  maxFileBytes: 128 * 1024 * 1024,
  maxTotalBytes: 256 * 1024 * 1024,
  maxArchiveBytes: 320 * 1024 * 1024,
};
export type BackupLimits = typeof BACKUP_LIMITS;

export function limitError(message: string): HttpError {
  return new HttpError(ERROR_CODES.BACKUP_CORRUPT, message, localized(loc("归档超过解压上限，已拒绝。真备份不该这么大；如果是你自己的包，先查是不是混进了缓存或模型文件。", "The archive exceeds the decompression limit and was rejected. A real backup shouldn't be this big; if it's your own package, check whether caches or model files slipped in.")));
}

interface FramedHeader {
  header: ArchiveHeader;
  headerBytes: Buffer;
  bodyOffset: number;
}

function readFramedHeader(buf: Buffer): FramedHeader {
  if (buf.length < 9 || !buf.subarray(0, 4).equals(ARCHIVE_MAGIC)) throw corrupt(localized(loc("不是 NexusCore 备份归档", "This isn't a NexusCore backup archive")));
  if (buf[4] !== HEADER_VERSION) throw corrupt(localized(loc("不支持的归档版本", "Unsupported archive version")));
  const headerLen = buf.readUInt32BE(5);
  if (headerLen <= 0 || 9 + headerLen > buf.length) throw corrupt(localized(loc("归档头长度非法", "The archive header length isn't valid")));
  const headerBytes = buf.subarray(9, 9 + headerLen);
  let parsed: unknown;
  try {
    parsed = JSON.parse(headerBytes.toString("utf8"));
  } catch {
    throw corrupt(localized(loc("归档头不是合法 JSON", "The archive header isn't valid JSON")));
  }
  if (typeof parsed !== "object" || parsed === null) throw corrupt(localized(loc("归档头结构非法", "The archive header structure isn't valid")));
  const header = parsed as ArchiveHeader;
  if (header.format !== BACKUP_FORMAT || header.format_version !== BACKUP_FORMAT_VERSION) {
    throw corrupt(localized(loc("归档头格式标识非法", "The archive header format marker isn't valid")));
  }
  if (typeof header.created_at !== "string" || typeof header.encrypted !== "boolean") {
    throw corrupt(localized(loc("归档头缺少必要字段", "The archive header is missing required fields")));
  }
  return { header, headerBytes: Buffer.from(headerBytes), bodyOffset: 9 + headerLen };
}

export function readArchiveHeader(filePath: string): ArchiveHeader {
  const fd = openSync(filePath, "r");
  try {
    const prefix = Buffer.alloc(9);
    const read = readSync(fd, prefix, 0, 9, 0);
    if (read < 9 || !prefix.subarray(0, 4).equals(ARCHIVE_MAGIC) || prefix[4] !== HEADER_VERSION) {
      throw corrupt(localized(loc("不是 NexusCore 备份归档", "This isn't a NexusCore backup archive")));
    }
    const headerLen = prefix.readUInt32BE(5);
    if (headerLen <= 0 || headerLen > 1024 * 1024) throw corrupt(localized(loc("归档头长度非法", "The archive header length isn't valid")));
    const headerBytes = Buffer.alloc(headerLen);
    const got = readSync(fd, headerBytes, 0, headerLen, 9);
    if (got !== headerLen) throw corrupt(localized(loc("归档头被截断", "The archive header is truncated")));
    return readFramedHeader(Buffer.concat([prefix, headerBytes])).header;
  } finally {
    closeSync(fd);
  }
}

async function entriesOf(entries: WriteArchiveOptions["entries"]): Promise<ArchiveEntryInput[]> {
  const list: ArchiveEntryInput[] = [];
  for await (const entry of entries as AsyncIterable<ArchiveEntryInput>) list.push(entry);
  return list;
}

function validateManifestEntries(entries: ManifestEntry[]): void {
  if (!Array.isArray(entries)) throw corrupt(localized(loc("归档清单缺少 entries", "The archive manifest has no entries")));
  const seen = new Set<string>();
  for (const entry of entries) {
    if (
      typeof entry?.path !== "string" ||
      typeof entry.size !== "number" ||
      !Number.isInteger(entry.size) ||
      entry.size < 0 ||
      typeof entry.sha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(entry.sha256)
    ) {
      throw corrupt(localized(loc("归档清单条目非法", "An archive manifest entry isn't valid")));
    }
    assertSafePath(entry.path);
    if (seen.has(entry.path)) throw corrupt(localized(loc("归档清单含重复路径", "The archive manifest contains duplicate paths")));
    seen.add(entry.path);
  }
}

export async function writeArchive(filePath: string, opts: WriteArchiveOptions): Promise<ArchiveHeader> {
  const password = opts.password && opts.password.length > 0 ? opts.password : undefined;
  if (password !== undefined && [...password].length < MIN_PASSWORD_LENGTH) {
    throw new HttpError(ERROR_CODES.BACKUP_WEAK_PASSWORD, localized(loc("密码至少 8 个字符", "The password needs at least 8 characters")), localized(loc("请使用更长的密码", "Use a longer password")));
  }
  const inputs = await entriesOf(opts.entries);
  const manifest: BackupManifest = {
    ...opts.manifest,
    format_version: 1,
    entries: opts.manifest.entries.map((entry) => ({
      path: entry.path,
      size: entry.size,
      sha256: entry.sha256,
    })),
  };
  validateManifestEntries(manifest.entries);
  if (inputs.length !== manifest.entries.length) throw corrupt(localized(loc("条目与清单数量不一致", "Entry count doesn't match the manifest")));
  const byPath = new Map(manifest.entries.map((entry) => [entry.path, entry]));
  const seenInputs = new Set<string>();
  for (const input of inputs) {
    if (seenInputs.has(input.path)) throw corrupt(localized(loc("条目路径重复", "Duplicate archive entry path")));
    seenInputs.add(input.path);
    const declared = byPath.get(input.path);
    if (!declared || declared.size !== input.size || declared.sha256 !== input.sha256) {
      throw corrupt(localized(loc("条目与清单不一致", "Entries don't match the manifest")));
    }
  }

  const createdAt = opts.createdAt ?? new Date().toISOString();
  const header: ArchiveHeader = {
    format: BACKUP_FORMAT,
    format_version: BACKUP_FORMAT_VERSION,
    created_at: createdAt,
    encrypted: password !== undefined,
  };
  let salt: Buffer | null = null;
  let nonce: Buffer | null = null;
  if (password !== undefined) {
    salt = randomBytes(SALT_LEN);
    nonce = randomBytes(NONCE_LEN);
    header.kdf = { name: "scrypt", ...SCRYPT_PARAMS };
    header.salt = salt.toString("base64");
    header.nonce = nonce.toString("base64");
    header.cipher = "aes-256-gcm";
  }
  const headerBytes = Buffer.from(JSON.stringify(header), "utf8");
  const prefix = Buffer.alloc(9);
  ARCHIVE_MAGIC.copy(prefix, 0);
  prefix[4] = HEADER_VERSION;
  prefix.writeUInt32BE(headerBytes.length, 5);

  const manifestBytes = Buffer.from(JSON.stringify(manifest), "utf8");
  const items = (async function* () {
    yield { path: "manifest.json", data: manifestBytes, size: manifestBytes.length } satisfies TarItem;
    for (const input of inputs) {
      yield {
        path: `payload/${input.path}`,
        data: input.data,
        size: input.size,
        verify: { sha256: input.sha256 },
      } satisfies TarItem;
    }
  })();

  const gzip = createGzip();
  const output = createWriteStream(filePath);
  let outputError: Error | null = null;
  const onOutputError = (err: Error): void => { outputError = err; };
  output.on("error", onOutputError);
  let cipher: CipherGCM | null = null;
  let key: Buffer | null = null;
  try {
    output.write(Buffer.concat([prefix, headerBytes]));
    if (password !== undefined && salt && nonce) {
      key = await deriveKey(password, salt);
      if (outputError !== null) throw outputError;
      output.off("error", onOutputError);
      cipher = createCipheriv("aes-256-gcm", key, nonce) as CipherGCM;
      cipher.setAAD(headerBytes);
      await pipeline(tarStream(items), gzip, cipher, output);
      await fs.appendFile(filePath, cipher.getAuthTag());
    } else {
      output.off("error", onOutputError);
      await pipeline(tarStream(items), gzip, output);
    }
  } catch (error) {
    output.off("error", onOutputError);
    output.destroy();
    await fs.rm(filePath, { force: true }).catch(() => undefined);
    throw error;
  } finally {
    key?.fill(0);
  }
  return header;
}

async function inflateBody(body: Buffer, header: ArchiveHeader, headerBytes: Buffer, password: string | undefined): Promise<Buffer> {
  let compressed = body;
  if (header.encrypted) {
    if (password === undefined || password.length === 0) {
      throw new HttpError(ERROR_CODES.BACKUP_PASSWORD_REQUIRED, localized(loc("该归档已加密，需要密码", "That archive is encrypted and needs a password")));
    }
    if (
      header.cipher !== "aes-256-gcm" ||
      header.kdf?.name !== "scrypt" ||
      typeof header.salt !== "string" ||
      typeof header.nonce !== "string"
    ) {
      throw corrupt(localized(loc("加密归档头缺少密钥参数", "The encrypted archive header is missing key parameters")));
    }
    if (body.length < TAG_LEN) throw corrupt(localized(loc("加密归档被截断", "The encrypted archive is truncated")));
    const tag = body.subarray(body.length - TAG_LEN);
    const ciphertext = body.subarray(0, body.length - TAG_LEN);
    let key: Buffer;
    try {
      key = await deriveKey(password, Buffer.from(header.salt, "base64"), validatedScryptParams(header.kdf));
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw corrupt(localized(loc("加密归档 KDF 参数非法或超出内存上限", "Encrypted archive KDF parameters are invalid or exceed memory limits")));
    }
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(header.nonce, "base64")) as DecipherGCM;
      decipher.setAAD(headerBytes);
      decipher.setAuthTag(tag);
      compressed = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      throw new HttpError(ERROR_CODES.BACKUP_DECRYPT_FAILED, localized(loc("密码错误或归档被篡改", "The password is wrong, or the archive was tampered with")));
    } finally {
      key.fill(0);
    }
  }
  try {
    return await gunzipBounded(compressed, BACKUP_LIMITS.maxTotalBytes + 16 * 1024 * 1024);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw corrupt(localized(loc("归档内容无法解压", "The archive contents won't decompress")));
  }
}

async function gunzipBounded(compressed: Buffer, cap: number): Promise<Buffer> {
  // 流式解压边数边停：炸弹在越界那一刻就被掐掉，不等它展开完再量。
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const gun = createGunzip();
    gun.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > cap) { gun.destroy(); reject(limitError(localized(loc("归档解压总大小超过上限", "The archive's total decompressed size exceeds the limit")))); return; }
      chunks.push(chunk);
    });
    gun.on("end", () => resolve(Buffer.concat(chunks)));
    gun.on("error", () => reject(corrupt(localized(loc("归档内容无法解压", "The archive contents won't decompress")))));
    Readable.from([compressed]).pipe(gun);
  });
}


function parseManifest(data: Buffer): BackupManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data.toString("utf8"));
  } catch {
    throw corrupt(localized(loc("归档清单不是合法 JSON", "The archive manifest isn't valid JSON")));
  }
  if (typeof parsed !== "object" || parsed === null) throw corrupt(localized(loc("归档清单结构非法", "The archive manifest structure isn't valid")));
  const manifest = parsed as BackupManifest;
  if (manifest.format_version !== 1 && manifest.format_version !== 2) throw corrupt(localized(loc("归档清单版本不受支持", "The archive manifest version isn't supported")));
  validateManifestEntries(manifest.entries);
  return manifest;
}

export async function readArchive(
  filePath: string,
  opts?: { password?: string },
): Promise<{ header: ArchiveHeader; manifest: BackupManifest; entries: ArchiveEntry[] }> {
  const file = await fs.readFile(filePath);
  const framed = readFramedHeader(file);
  const tar = await inflateBody(file.subarray(framed.bodyOffset), framed.header, framed.headerBytes, opts?.password);
  let raw: ParsedTarEntry[];
  try {
    raw = parseTar(tar);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw corrupt(localized(loc("归档内容无法解析", "The archive contents won't parse")));
  }
  if (raw.length === 0 || raw[0]?.path !== "manifest.json") throw corrupt(localized(loc("归档缺少清单", "The archive has no manifest")));
  const manifest = parseManifest(raw[0].data);
  const payloads = raw.slice(1);
  if (payloads.length !== manifest.entries.length) throw corrupt(localized(loc("归档内容与清单不一致", "Archive contents don't match the manifest")));
  const expected = new Map(manifest.entries.map((entry) => [entry.path, entry]));
  const entries: ArchiveEntry[] = [];
  const seen = new Set<string>();
  for (const payload of payloads) {
    if (!payload.path.startsWith("payload/")) throw corrupt(localized(loc("归档含清单外的条目", "The archive contains entries outside the manifest")));
    const path = payload.path.slice("payload/".length);
    const declared = expected.get(path);
    if (!declared || seen.has(path)) throw corrupt(localized(loc("归档内容与清单不一致", "Archive contents don't match the manifest")));
    seen.add(path);
    if (payload.data.length !== declared.size) throw corrupt(localized(loc("归档条目大小与清单不符", "An archive entry size doesn't match the manifest")));
    if (createHash("sha256").update(payload.data).digest("hex") !== declared.sha256) {
      throw corrupt(localized(loc("归档条目校验和不匹配", "An archive entry checksum doesn't match")));
    }
    entries.push({ path, data: payload.data });
  }
  return { header: framed.header, manifest, entries };
}

/** 测试辅助：把给定 tar 字节包成未加密归档。 */
export async function writeRawArchive(filePath: string, tarBytes: Buffer, createdAt = "2026-01-01T00:00:00.000Z"): Promise<void> {
  const header: ArchiveHeader = {
    format: BACKUP_FORMAT,
    format_version: BACKUP_FORMAT_VERSION,
    created_at: createdAt,
    encrypted: false,
  };
  const headerBytes = Buffer.from(JSON.stringify(header), "utf8");
  const prefix = Buffer.alloc(9);
  ARCHIVE_MAGIC.copy(prefix, 0);
  prefix[4] = HEADER_VERSION;
  prefix.writeUInt32BE(headerBytes.length, 5);
  const gzip = createGzip();
  const chunks: Buffer[] = [];
  await pipeline(Readable.from([tarBytes]), gzip, new PassThroughCollect(chunks));
  await fs.writeFile(filePath, Buffer.concat([prefix, headerBytes, ...chunks]));
}

class PassThroughCollect extends Transform {
  constructor(private readonly chunks: Buffer[]) {
    super();
  }
  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: (error?: Error | null) => void): void {
    this.chunks.push(chunk);
    cb();
  }
}

/* ================= C17 v2：真 ZIP + Ed25519 签名 =================
 *
 * 包是系统自带工具能打开的 ZIP。未加密包的载荷直接是 ZIP 条目，用户
 * 不用 NexusCore 也能把设置解出来；加密包保留原来的 AEAD 质量
 * （scrypt + AES-256-GCM，参数写在清单里、读的时候真用），ZIP 里
 * 至少能看到结构、清单和说明。旧 .nxcbackup 只读兼容，不再产出。
 *
 * 签名签的是 manifest.json 的原始字节（带域前缀），清单里有每个条目
 * 的 sha256 和加密载荷的 sha256，所以改内容再顺手改哈希也过不了——
 * 哈希本身被签住了。包自带公钥只是为了让用户核对指纹（首次信任），
 * 信任判定在 signing.ts，绝不「包里有公钥就算验过」。
 */

export const BACKUP_FORMAT_VERSION_V2 = 2;
export const SIGNATURE_DOMAIN = "NexusCoreBackupV2\0";

const crc32 = (data: Buffer): number => zlibCrc32(data) >>> 0;

/** 标准 ZIP 写入（store/deflate、UTF-8 名、CRC32）。unzip/资源管理器/Python zipfile 都能开。 */
export function buildZip(entries: { name: string; data: Buffer }[], when = new Date()): Buffer {
  const dosTime =
    ((when.getHours() & 31) << 11) | ((when.getMinutes() & 63) << 5) | ((Math.floor(when.getSeconds() / 2)) & 31);
  const dosDate =
    (((Math.max(1980, when.getFullYear()) - 1980) & 127) << 9) |
    (((when.getMonth() + 1) & 15) << 5) |
    (when.getDate() & 31);
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const deflated = entry.data.length > 0 ? deflateRawSync(entry.data, { level: 6 }) : Buffer.alloc(0);
    const useDeflate = deflated.length < entry.data.length;
    const body = useDeflate ? deflated : entry.data;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 文件名
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, body);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4); // Unix, ZIP 2.0
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

export interface ArchiveSigner {
  fingerprint: string;
  publicKeyPem: string;
  sign(data: Buffer): Buffer;
}

export interface SignatureInfo {
  algorithm: "ed25519";
  fingerprint: string;
  public_key_pem: string;
  signature_b64: string;
  /** 被签的原始 manifest 字节，验签必须用它，不许重新序列化。 */
  manifest_bytes: Buffer;
}

export function backupReadme(manifest: BackupManifest, encrypted: boolean): string {
  return [
    "NexusCore 备份包（格式 v2）",
    "==============================",
    "",
    `创建时间：${manifest.created_at}`,
    `预设：${String((manifest["preset"] as { label?: unknown } | undefined)?.label ?? "自定义")}`,
    `加密：${encrypted ? "是（密码）" : "否"}`,
    `包含 API Key：${manifest["contains_secrets"] === true ? "是，所以这个包必须有密码" : "否。打包前全内容扫过，扫到的秘密已遮盖，清单 redacted_secrets 里列了位置"}`,
    "",
    "这个 ZIP 里有什么",
    "------------------",
    "- manifest.json：清单。版本、范围、每个条目的大小和 sha256、跳过项、",
    "  需要重新登录的执行器、遮盖掉的秘密位置。明文，没有秘密。",
    "- signature.json：Ed25519 签名，签的是 manifest.json 的原始字节。",
    "  恢复时 NexusCore 用本机可信公钥验；换机恢复会让你核对指纹。",
    encrypted
      ? "- payload.enc：加密载荷。scrypt（参数在 manifest.encryption）派生密钥，\n  AES-256-GCM 加密，里面是 gzip 过的 tar。没有密码解不开，这是故意的。"
      : "- payload/…：数据本身，就是普通文件。NexusCore 跑不起来的时候，\n  你可以直接解开这个 ZIP 把设置、技能、记忆拿出来用。",
    "- payload/database/*.json（无损迁移包）：主库和 NexusMemory 的一致性快照，",
    "  每张表一份 rows，附建表语句。是 JSON，不是私有二进制。",
    "",
    "OAuth 登录态（Claude .credentials.json、Codex auth.json 这类刷新令牌）",
    "永远不进包：跨机搬刷新令牌可能触发厂商风控。清单 relogin_required",
    "写了哪几家恢复后要走官方登录。API Key 可以备份，但带 Key 必须设密码。",
    "",
    "口径说明：无损换机迁移是当前按推荐默认推进的覆盖面，还待青柠最终点头。",
    "",
    // 包里的 README 中英都在：它跟着包走，打开它的人未必是备份的人，
    // 也不该靠备份当时界面选了哪门语言。
    "NexusCore backup package (format v2)",
    "====================================",
    "",
    `Created: ${manifest.created_at}`,
    `Preset: ${String((manifest["preset"] as { label?: unknown } | undefined)?.label ?? "Custom")}`,
    `Encrypted: ${encrypted ? "yes (password)" : "no"}`,
    `Contains API keys: ${manifest["contains_secrets"] === true ? "yes, which is why this package must have a password" : "no. Everything was scanned before packing, anything secret was redacted, and the manifest's redacted_secrets lists where"}`,
    "",
    "What's in this ZIP",
    "------------------",
    "- manifest.json: the manifest. Version, scope, every entry's size and sha256,",
    "  skipped items, executors that need a fresh sign-in, and where secrets were",
    "  redacted. Plaintext, no secrets in it.",
    "- signature.json: an Ed25519 signature over manifest.json's raw bytes.",
    "  On restore, NexusCore verifies it with this machine's trusted public keys;",
    "  a restore on a new machine asks you to compare fingerprints.",
    encrypted
      ? "- payload.enc: the encrypted payload. scrypt (parameters in\n  manifest.encryption) derives the key, AES-256-GCM encrypts a gzipped tar.\n  Without the password it doesn't open, and that's the point."
      : "- payload/…: the data itself, ordinary files. If NexusCore won't start,\n  you can unzip this and take your settings, skills and memory straight out.",
    "- payload/database/*.json (lossless migration packages): consistent snapshots",
    "  of the main database and NexusMemory, one rows set per table with its",
    "  CREATE statement. JSON, not a private binary format.",
    "",
    "OAuth sign-ins (refresh tokens like Claude's .credentials.json or Codex's",
    "auth.json) never go into the package: moving refresh tokens between machines",
    "can trip a provider's risk controls. The manifest's relogin_required says",
    "which harnesses need an official sign-in after restoring. API keys can be",
    "backed up, but anything carrying keys must have a password.",
    "",
    "Scope note: lossless machine-to-machine migration is the recommended scope",
    "we're building to, and it still awaits Qingning's final sign-off.",
    "",
  ].join("\n");
}

export async function writeArchiveV2(
  filePath: string,
  opts: {
    manifest: BackupManifest;
    entries: { path: string; data: Buffer }[];
    password?: string;
    signer: ArchiveSigner;
    kdfParams?: ScryptParams;
  },
): Promise<{ encrypted: boolean; fingerprint: string }> {
  const password = opts.password && opts.password.length > 0 ? opts.password : undefined;
  if (password !== undefined && [...password].length < MIN_PASSWORD_LENGTH) {
    throw new HttpError(ERROR_CODES.BACKUP_WEAK_PASSWORD, localized(loc("密码至少 8 个字符", "The password needs at least 8 characters")), localized(loc("请使用更长的密码", "Use a longer password")));
  }
  const entries = [...opts.entries].sort((a, b) => (a.path < b.path ? -1 : 1));
  for (const entry of entries) assertSafePath(entry.path);
  const manifest: BackupManifest = {
    ...opts.manifest,
    format_version: BACKUP_FORMAT_VERSION_V2,
    entries: entries.map((entry) => {
      const declared = opts.manifest.entries.find((item) => item.path === entry.path);
      return {
        path: entry.path,
        size: entry.data.length,
        sha256: createHash("sha256").update(entry.data).digest("hex"),
        ...(declared?.harness_id !== undefined ? { harness_id: declared.harness_id } : {}),
        ...(declared?.category !== undefined ? { category: declared.category } : {}),
      };
    }),
  };
  validateManifestEntries(manifest.entries);

  const zipEntries: { name: string; data: Buffer }[] = [];
  if (password !== undefined) {
    const params = opts.kdfParams ?? SCRYPT_PARAMS;
    const salt = randomBytes(SALT_LEN);
    const nonce = randomBytes(NONCE_LEN);
    manifest["encryption"] = {
      cipher: "aes-256-gcm",
      kdf: { name: "scrypt", ...params },
      salt: salt.toString("base64"),
      nonce: nonce.toString("base64"),
      payload: "payload.enc",
      inner: "gzip(tar)",
    };
    const tarChunks: Buffer[] = [];
    for await (const chunk of tarStream(
      (async function* () {
        for (const entry of entries) yield { path: entry.path, data: entry.data, size: entry.data.length };
      })(),
    ) as AsyncIterable<Buffer>) tarChunks.push(chunk);
    let key: Buffer;
    try {
      key = await deriveKey(password, salt, params);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw corrupt(localized(loc("加密归档 KDF 参数非法或超出内存上限", "Encrypted archive KDF parameters are invalid or exceed memory limits")));
    }
    try {
      const cipher = createCipheriv("aes-256-gcm", key, nonce) as CipherGCM;
      // AAD 绑创建时间+盐：把别的包的载荷换进来解不开。
      cipher.setAAD(Buffer.from(`${SIGNATURE_DOMAIN}${manifest.created_at}\0${salt.toString("base64")}`, "utf8"));
      const ciphertext = Buffer.concat([cipher.update(gzipSync(Buffer.concat(tarChunks))), cipher.final(), cipher.getAuthTag()]);
      manifest["payload_sha256"] = createHash("sha256").update(ciphertext).digest("hex");
      zipEntries.push({ name: "payload.enc", data: ciphertext });
    } finally {
      key.fill(0);
    }
  } else {
    for (const entry of entries) zipEntries.push({ name: entry.path, data: entry.data });
  }
  manifest["encrypted"] = password !== undefined;
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  const signature = opts.signer.sign(Buffer.concat([Buffer.from(SIGNATURE_DOMAIN, "utf8"), manifestBytes]));
  const signatureJson = Buffer.from(`${JSON.stringify({
    algorithm: "ed25519",
    fingerprint: opts.signer.fingerprint,
    public_key_pem: opts.signer.publicKeyPem,
    signature: signature.toString("base64"),
    signed: "NexusCoreBackupV2\\0 + manifest.json 原始字节",
  }, null, 2)}\n`, "utf8");
  const zip = buildZip([
    { name: "README.txt", data: Buffer.from(backupReadme(manifest, password !== undefined), "utf8") },
    { name: "manifest.json", data: manifestBytes },
    { name: "signature.json", data: signatureJson },
    ...zipEntries,
  ]);
  await fs.writeFile(filePath, zip);
  return { encrypted: password !== undefined, fingerprint: opts.signer.fingerprint };
}

export interface OpenedArchive {
  format_version: number;
  encrypted: boolean;
  created_at: string;
  manifest: BackupManifest;
  entries: ArchiveEntry[];
  /** v1 旧包没有签名，恒为 null——恢复时按未验签处理。 */
  signature: SignatureInfo | null;
}

function verifyEntries(manifest: BackupManifest, found: Map<string, Buffer>): ArchiveEntry[] {
  if (found.size !== manifest.entries.length) throw corrupt("归档内容与清单不一致（条目数）");
  const entries: ArchiveEntry[] = [];
  for (const declared of manifest.entries) {
    const data = found.get(declared.path);
    if (data === undefined) throw corrupt("归档内容与清单不一致（缺条目）");
    if (data.length !== declared.size) throw corrupt(localized(loc("归档条目大小与清单不符", "An archive entry size doesn't match the manifest")));
    if (createHash("sha256").update(data).digest("hex") !== declared.sha256) {
      throw corrupt(localized(loc("归档条目校验和不匹配", "An archive entry checksum doesn't match")));
    }
    entries.push({ path: declared.path, data });
  }
  return entries;
}

export async function readArchiveAny(
  filePath: string,
  opts?: { password?: string; limits?: BackupLimits },
): Promise<OpenedArchive> {
  const limits = opts?.limits ?? BACKUP_LIMITS;
  const stat = await fs.stat(filePath);
  if (stat.size > limits.maxArchiveBytes) throw limitError("归档文件本身超过上限");
  const file = await fs.readFile(filePath);
  if (file.subarray(0, 4).equals(ARCHIVE_MAGIC)) {
    const old = await readArchive(filePath, opts?.password === undefined ? {} : { password: opts.password });
    return { format_version: 1, encrypted: old.header.encrypted, created_at: old.header.created_at, manifest: old.manifest, entries: old.entries, signature: null };
  }
  let zipEntries;
  try {
    zipEntries = extractZip(file, limits);
  } catch (error) {
    if (error instanceof ZipError) {
      throw error.code.startsWith("zip_limit") ? limitError(error.message) : corrupt(error.message);
    }
    throw error;
  }
  const byName = new Map(zipEntries.map((entry) => [entry.name, entry.data]));
  const manifestBytes = byName.get("manifest.json");
  if (manifestBytes === undefined) throw corrupt("ZIP 里没有 manifest.json，不是 NexusCore 备份");
  const manifest = parseManifest(manifestBytes);
  if (manifest.format_version !== BACKUP_FORMAT_VERSION_V2) throw corrupt("ZIP 备份的清单版本不受支持");
  const sigBytes = byName.get("signature.json");
  let signature: SignatureInfo | null = null;
  if (sigBytes !== undefined) {
    try {
      const raw = JSON.parse(sigBytes.toString("utf8")) as Record<string, unknown>;
      if (raw["algorithm"] === "ed25519" && typeof raw["fingerprint"] === "string" &&
          typeof raw["public_key_pem"] === "string" && typeof raw["signature"] === "string") {
        signature = {
          algorithm: "ed25519",
          fingerprint: raw["fingerprint"],
          public_key_pem: raw["public_key_pem"],
          signature_b64: raw["signature"],
          manifest_bytes: manifestBytes,
        };
      }
    } catch { /* 签名文件坏了等于没签，信任判定会拒绝 */ }
  }
  const encrypted = manifest["encrypted"] === true;
  let found: Map<string, Buffer>;
  if (encrypted) {
    const enc = manifest["encryption"] as Record<string, unknown> | undefined;
    const ciphertext = byName.get("payload.enc");
    if (enc === undefined || ciphertext === undefined || enc["cipher"] !== "aes-256-gcm" ||
        typeof enc["salt"] !== "string" || typeof enc["nonce"] !== "string") {
      throw corrupt("加密包缺少载荷或密钥参数");
    }
    if (createHash("sha256").update(ciphertext).digest("hex") !== manifest["payload_sha256"]) {
      throw corrupt("加密载荷与清单哈希不符（包被动过）");
    }
    const password = opts?.password;
    if (password === undefined || password.length === 0) {
      throw new HttpError(ERROR_CODES.BACKUP_PASSWORD_REQUIRED, localized(loc("该归档已加密，需要密码", "That archive is encrypted and needs a password")));
    }
    const params = validatedScryptParams(enc["kdf"]);
    const salt = Buffer.from(enc["salt"], "base64");
    let key: Buffer;
    try {
      key = await deriveKey(password, salt, params);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw corrupt(localized(loc("加密归档 KDF 参数非法或超出内存上限", "Encrypted archive KDF parameters are invalid or exceed memory limits")));
    }
    let plain: Buffer;
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(enc["nonce"], "base64")) as DecipherGCM;
      decipher.setAAD(Buffer.from(`${SIGNATURE_DOMAIN}${manifest.created_at}\0${enc["salt"]}`, "utf8"));
      decipher.setAuthTag(ciphertext.subarray(ciphertext.length - TAG_LEN));
      plain = Buffer.concat([decipher.update(ciphertext.subarray(0, ciphertext.length - TAG_LEN)), decipher.final()]);
    } catch {
      throw new HttpError(ERROR_CODES.BACKUP_DECRYPT_FAILED, localized(loc("密码错误或归档被篡改", "The password is wrong, or the archive was tampered with")));
    } finally {
      key.fill(0);
    }
    const tar = await gunzipBounded(plain, limits.maxTotalBytes + 16 * 1024 * 1024);
    found = new Map(parseTar(tar, limits).map((entry) => [entry.path, entry.data]));
  } else {
    found = new Map([...byName].filter(([name]) => name.startsWith("payload/")));
  }
  return {
    format_version: 2,
    encrypted,
    created_at: manifest.created_at,
    manifest,
    entries: verifyEntries(manifest, found),
    signature,
  };
}

/** 只看头（列表/导入用）：ZIP 读清单，旧格式读帧头。加密包不需要密码。 */
export async function readAnyHeader(filePath: string): Promise<{
  format_version: number; encrypted: boolean; created_at: string; manifest?: BackupManifest; fingerprint?: string;
}> {
  let stat;
  try { stat = await fs.stat(filePath); } catch { throw corrupt("归档文件不存在或读不了"); }
  if (stat.size > BACKUP_LIMITS.maxArchiveBytes) throw limitError("归档文件本身超过上限");
  const head = Buffer.alloc(4);
  const fd = openSync(filePath, "r");
  try { readSync(fd, head, 0, 4, 0); } finally { closeSync(fd); }
  if (head.equals(ARCHIVE_MAGIC)) {
    const header = readArchiveHeader(filePath);
    return { format_version: 1, encrypted: header.encrypted, created_at: header.created_at };
  }
  const file = await fs.readFile(filePath);
  let zipEntries;
  try {
    zipEntries = extractZip(file, BACKUP_LIMITS);
  } catch (error) {
    if (error instanceof ZipError) throw corrupt(error.message);
    throw error;
  }
  const byName = new Map(zipEntries.map((entry) => [entry.name, entry.data]));
  const manifestBytes = byName.get("manifest.json");
  if (manifestBytes === undefined) throw corrupt("ZIP 里没有 manifest.json，不是 NexusCore 备份");
  const manifest = parseManifest(manifestBytes);
  let fingerprint: string | undefined;
  try {
    const sig = JSON.parse(byName.get("signature.json")?.toString("utf8") ?? "{}") as Record<string, unknown>;
    if (typeof sig["fingerprint"] === "string") fingerprint = sig["fingerprint"];
  } catch { /* 没签名 */ }
  return {
    format_version: 2,
    encrypted: manifest["encrypted"] === true,
    created_at: manifest.created_at,
    manifest,
    ...(fingerprint !== undefined ? { fingerprint } : {}),
  };
}
