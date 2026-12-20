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
import { createGunzip, createGzip } from "node:zlib";
import { type LocalizedText, loc, ERROR_CODES } from "@nexuscore/contracts";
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
  format_version: 1;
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
}

export interface BackupManifest {
  format_version: 1;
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

function corrupt(message: string | LocalizedText): HttpError {
  return new HttpError(ERROR_CODES.BACKUP_CORRUPT, message);
}

function assertSafePath(path: string): void {
  if (typeof path !== "string" || path.length === 0) throw corrupt(loc("归档条目路径非法", "An archive entry path isn't valid"));
  if (path.includes("\\") || path.includes("\0")) throw corrupt(loc("归档条目路径非法", "An archive entry path isn't valid"));
  if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) throw corrupt(loc("归档条目路径非法", "An archive entry path isn't valid"));
  for (const segment of path.split("/")) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      throw corrupt(loc("归档条目路径非法", "An archive entry path isn't valid"));
    }
  }
}

function splitUstarPath(path: string): { name: string; prefix: string } {
  if (Buffer.byteLength(path) <= 100) return { name: path, prefix: "" };
  const slash = path.lastIndexOf("/");
  if (slash <= 0 || slash > 155 || Buffer.byteLength(path.slice(slash + 1)) > 100) {
    throw corrupt(loc("归档条目路径超出 ustar 长度上限", "An archive entry path exceeds the ustar length limit"));
  }
  const prefix = path.slice(0, slash);
  const name = path.slice(slash + 1);
  if (Buffer.byteLength(prefix) > 155) throw corrupt(loc("归档条目路径超出 ustar 长度上限", "An archive entry path exceeds the ustar length limit"));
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
        if (seen !== item.size) throw corrupt(loc("条目校验和不匹配：字节数不符", "Entry checksum mismatch: byte count differs"));
        if (hash && hash.digest("hex") !== item.verify?.sha256) {
          throw corrupt(loc("条目校验和不匹配：sha256 不符", "Entry checksum mismatch: sha256 differs"));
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
  if (!Number.isFinite(value)) throw corrupt(loc("归档 tar 头损坏", "The archive tar header is damaged"));
  return value;
}

export interface ParsedTarEntry {
  path: string;
  data: Buffer;
}

/** 解析内存中的 ustar。供测试与读取共用。 */
export function parseTar(buf: Buffer): ParsedTarEntry[] {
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
    if (`${checksumOctal(copy)}\0 ` !== stored.toString("ascii")) throw corrupt(loc("归档 tar 头校验失败", "The archive tar header failed its checksum"));
    const typeflag = header[156] ?? 0x30;
    if (typeflag !== 0x30 && typeflag !== 0x00) throw corrupt(loc("归档含不支持的 tar 条目类型", "The archive contains an unsupported tar entry type"));
    const name = header.subarray(0, 100).toString("utf8").replace(/\0.*/, "");
    const prefix = header.subarray(345, 500).toString("utf8").replace(/\0.*/, "");
    const path = prefix.length > 0 ? `${prefix}/${name}` : name;
    const size = parseOctal(header.subarray(124, 136));
    if (offset + size > buf.length) throw corrupt(loc("归档 tar 条目被截断", "An archive tar entry is truncated"));
    const data = Buffer.from(buf.subarray(offset, offset + size));
    offset += size + padding(size);
    entries.push({ path, data });
  }
  if (zeroRun < 2) throw corrupt(loc("归档 tar 缺少结束块", "The archive tar is missing its end blocks"));
  return entries;
}

function deriveKey(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCb(
      Buffer.from(password, "utf8"),
      salt,
      SCRYPT_PARAMS.keylen,
      { N: SCRYPT_PARAMS.N, r: SCRYPT_PARAMS.r, p: SCRYPT_PARAMS.p, maxmem: SCRYPT_MAXMEM },
      (error, key) => (error ? reject(error) : resolve(key)),
    );
  });
}

interface FramedHeader {
  header: ArchiveHeader;
  headerBytes: Buffer;
  bodyOffset: number;
}

function readFramedHeader(buf: Buffer): FramedHeader {
  if (buf.length < 9 || !buf.subarray(0, 4).equals(ARCHIVE_MAGIC)) throw corrupt(loc("不是 NexusCore 备份归档", "This isn't a NexusCore backup archive"));
  if (buf[4] !== HEADER_VERSION) throw corrupt(loc("不支持的归档版本", "Unsupported archive version"));
  const headerLen = buf.readUInt32BE(5);
  if (headerLen <= 0 || 9 + headerLen > buf.length) throw corrupt(loc("归档头长度非法", "The archive header length isn't valid"));
  const headerBytes = buf.subarray(9, 9 + headerLen);
  let parsed: unknown;
  try {
    parsed = JSON.parse(headerBytes.toString("utf8"));
  } catch {
    throw corrupt(loc("归档头不是合法 JSON", "The archive header isn't valid JSON"));
  }
  if (typeof parsed !== "object" || parsed === null) throw corrupt(loc("归档头结构非法", "The archive header structure isn't valid"));
  const header = parsed as ArchiveHeader;
  if (header.format !== BACKUP_FORMAT || header.format_version !== BACKUP_FORMAT_VERSION) {
    throw corrupt(loc("归档头格式标识非法", "The archive header format marker isn't valid"));
  }
  if (typeof header.created_at !== "string" || typeof header.encrypted !== "boolean") {
    throw corrupt(loc("归档头缺少必要字段", "The archive header is missing required fields"));
  }
  return { header, headerBytes: Buffer.from(headerBytes), bodyOffset: 9 + headerLen };
}

export function readArchiveHeader(filePath: string): ArchiveHeader {
  const fd = openSync(filePath, "r");
  try {
    const prefix = Buffer.alloc(9);
    const read = readSync(fd, prefix, 0, 9, 0);
    if (read < 9 || !prefix.subarray(0, 4).equals(ARCHIVE_MAGIC) || prefix[4] !== HEADER_VERSION) {
      throw corrupt(loc("不是 NexusCore 备份归档", "This isn't a NexusCore backup archive"));
    }
    const headerLen = prefix.readUInt32BE(5);
    if (headerLen <= 0 || headerLen > 1024 * 1024) throw corrupt(loc("归档头长度非法", "The archive header length isn't valid"));
    const headerBytes = Buffer.alloc(headerLen);
    const got = readSync(fd, headerBytes, 0, headerLen, 9);
    if (got !== headerLen) throw corrupt(loc("归档头被截断", "The archive header is truncated"));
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
  if (!Array.isArray(entries)) throw corrupt(loc("归档清单缺少 entries", "The archive manifest has no entries"));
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
      throw corrupt(loc("归档清单条目非法", "An archive manifest entry isn't valid"));
    }
    assertSafePath(entry.path);
    if (seen.has(entry.path)) throw corrupt(loc("归档清单含重复路径", "The archive manifest contains duplicate paths"));
    seen.add(entry.path);
  }
}

export async function writeArchive(filePath: string, opts: WriteArchiveOptions): Promise<ArchiveHeader> {
  const password = opts.password && opts.password.length > 0 ? opts.password : undefined;
  if (password !== undefined && [...password].length < MIN_PASSWORD_LENGTH) {
    throw new HttpError(ERROR_CODES.BACKUP_WEAK_PASSWORD, loc("密码至少 8 个字符", "The password needs at least 8 characters"), loc("请使用更长的密码", "Use a longer password"));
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
  if (inputs.length !== manifest.entries.length) throw corrupt(loc("条目与清单数量不一致", "Entry count doesn't match the manifest"));
  const byPath = new Map(manifest.entries.map((entry) => [entry.path, entry]));
  for (const input of inputs) {
    const declared = byPath.get(input.path);
    if (!declared || declared.size !== input.size || declared.sha256 !== input.sha256) {
      throw corrupt(loc("条目与清单不一致", "Entries don't match the manifest"));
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
  let cipher: CipherGCM | null = null;
  let key: Buffer | null = null;
  try {
    output.write(Buffer.concat([prefix, headerBytes]));
    if (password !== undefined && salt && nonce) {
      key = await deriveKey(password, salt);
      cipher = createCipheriv("aes-256-gcm", key, nonce) as CipherGCM;
      cipher.setAAD(headerBytes);
      await pipeline(tarStream(items), gzip, cipher, output);
      await fs.appendFile(filePath, cipher.getAuthTag());
    } else {
      await pipeline(tarStream(items), gzip, output);
    }
  } catch (error) {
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
      throw new HttpError(ERROR_CODES.BACKUP_PASSWORD_REQUIRED, loc("该归档已加密，需要密码", "That archive is encrypted and needs a password"));
    }
    if (
      header.cipher !== "aes-256-gcm" ||
      header.kdf?.name !== "scrypt" ||
      typeof header.salt !== "string" ||
      typeof header.nonce !== "string"
    ) {
      throw corrupt(loc("加密归档头缺少密钥参数", "The encrypted archive header is missing key parameters"));
    }
    if (body.length < TAG_LEN) throw corrupt(loc("加密归档被截断", "The encrypted archive is truncated"));
    const tag = body.subarray(body.length - TAG_LEN);
    const ciphertext = body.subarray(0, body.length - TAG_LEN);
    const key = await deriveKey(password, Buffer.from(header.salt, "base64"));
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(header.nonce, "base64")) as DecipherGCM;
      decipher.setAAD(headerBytes);
      decipher.setAuthTag(tag);
      compressed = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      throw new HttpError(ERROR_CODES.BACKUP_DECRYPT_FAILED, loc("密码错误或归档被篡改", "The password is wrong, or the archive was tampered with"));
    } finally {
      key.fill(0);
    }
  }
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      Readable.from([compressed])
        .pipe(createGunzip())
        .on("data", (chunk: Buffer) => chunks.push(chunk))
        .on("end", () => resolve(Buffer.concat(chunks)))
        .on("error", () => reject(corrupt(loc("归档内容无法解压", "The archive contents won't decompress"))));
    });
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw corrupt(loc("归档内容无法解压", "The archive contents won't decompress"));
  }
}

function parseManifest(data: Buffer): BackupManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data.toString("utf8"));
  } catch {
    throw corrupt(loc("归档清单不是合法 JSON", "The archive manifest isn't valid JSON"));
  }
  if (typeof parsed !== "object" || parsed === null) throw corrupt(loc("归档清单结构非法", "The archive manifest structure isn't valid"));
  const manifest = parsed as BackupManifest;
  if (manifest.format_version !== 1) throw corrupt(loc("归档清单版本不受支持", "The archive manifest version isn't supported"));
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
    throw corrupt(loc("归档内容无法解析", "The archive contents won't parse"));
  }
  if (raw.length === 0 || raw[0]?.path !== "manifest.json") throw corrupt(loc("归档缺少清单", "The archive has no manifest"));
  const manifest = parseManifest(raw[0].data);
  const payloads = raw.slice(1);
  if (payloads.length !== manifest.entries.length) throw corrupt(loc("归档内容与清单不一致", "Archive contents don't match the manifest"));
  const expected = new Map(manifest.entries.map((entry) => [entry.path, entry]));
  const entries: ArchiveEntry[] = [];
  const seen = new Set<string>();
  for (const payload of payloads) {
    if (!payload.path.startsWith("payload/")) throw corrupt(loc("归档含清单外的条目", "The archive contains entries outside the manifest"));
    const path = payload.path.slice("payload/".length);
    const declared = expected.get(path);
    if (!declared || seen.has(path)) throw corrupt(loc("归档内容与清单不一致", "Archive contents don't match the manifest"));
    seen.add(path);
    if (payload.data.length !== declared.size) throw corrupt(loc("归档条目大小与清单不符", "An archive entry size doesn't match the manifest"));
    if (createHash("sha256").update(payload.data).digest("hex") !== declared.sha256) {
      throw corrupt(loc("归档条目校验和不匹配", "An archive entry checksum doesn't match"));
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
