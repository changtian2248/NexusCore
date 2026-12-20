/**
 * 最小 ZIP 读取/解压（D-045 / docs/UI_PACK_SPEC.md §3.3）。
 * 纯 Node（node:zlib），仅支持 store(0) / deflate(8)，不支持加密与 ZIP64。
 * 校验路径安全、符号链接、条目数、单文件与总解压大小（防 zip bomb）。
 */
import { inflateRawSync } from "node:zlib";
import { loc, type LocalizedText } from "@nexuscore/contracts";
import { localized } from "../locale.js";

export interface ZipEntry {
  name: string;
  data: Buffer;
  externalAttrs: number;
}

export interface ZipLimits {
  maxEntries?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
}

export class ZipError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ZipError";
    this.code = code;
  }
}

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const DEFAULT_MAX_ENTRIES = 2000;
const DEFAULT_MAX_FILE_BYTES = 25 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 100 * 1024 * 1024;

function invalid(message: string | LocalizedText): ZipError {
  return new ZipError("zip_invalid", localized(message));
}

/** 从文件尾部搜索 EOCD（注释长度 ≤ 65535）。 */
function findEocd(buffer: Buffer): number {
  const minPos = Math.max(0, buffer.length - 22 - 0xffff);
  for (let pos = buffer.length - 22; pos >= minPos; pos--) {
    if (buffer.readUInt32LE(pos) !== EOCD_SIGNATURE) continue;
    const commentLen = buffer.readUInt16LE(pos + 20);
    if (pos + 22 + commentLen === buffer.length) return pos;
  }
  throw invalid(loc("找不到 ZIP 结束记录（EOCD），文件可能损坏或被截断", "No ZIP end record (EOCD) found; the file may be damaged or truncated"));
}

/** 条目路径安全：相对路径、`/` 分隔，禁止绝对路径/反斜杠/NUL/盘符/`.`/`..`/空段。 */
function assertSafeEntryName(name: string): void {
  if (name.length === 0) throw invalid(loc("ZIP 条目名称为空", "A ZIP entry name is empty"));
  if (name.startsWith("/")) throw new ZipError("zip_path_unsafe", `ZIP 条目不得为绝对路径: ${name}`);
  if (name.includes("\\")) throw new ZipError("zip_path_unsafe", `ZIP 条目不得包含反斜杠: ${name}`);
  if (name.includes("\0")) throw new ZipError("zip_path_unsafe", "ZIP 条目名称包含 NUL 字符");
  if (/^[A-Za-z]:/.test(name)) throw new ZipError("zip_path_unsafe", `ZIP 条目不得包含盘符: ${name}`);
  const isDir = name.endsWith("/");
  const trimmed = isDir ? name.slice(0, -1) : name;
  if (trimmed.length === 0) throw new ZipError("zip_path_unsafe", `ZIP 条目名称不合法: ${name}`);
  for (const segment of trimmed.split("/")) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      throw new ZipError("zip_path_unsafe", `ZIP 条目路径不安全: ${name}`);
    }
  }
}

/**
 * 解析并解压 ZIP Buffer。
 * 所有失败均抛 ZipError（带可读消息与 code），由 service 统一转 NXC-UI_PACK-INVALID。
 */
export function extractZip(
  buffer: Buffer,
  limits: { maxEntries?: number; maxFileBytes?: number; maxTotalBytes?: number } = {},
): ZipEntry[] {
  if (!Buffer.isBuffer(buffer)) throw invalid(loc("ZIP 输入不是 Buffer", "The ZIP input isn't a Buffer"));
  if (buffer.length < 22) throw invalid(loc("ZIP 文件过短，不是合法 ZIP", "The ZIP is too short to be valid"));

  const maxEntries = limits.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxFileBytes = limits.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const maxTotalBytes = limits.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;

  const eocd = findEocd(buffer);
  const diskNo = buffer.readUInt16LE(eocd + 4);
  const cdDisk = buffer.readUInt16LE(eocd + 6);
  const entriesOnDisk = buffer.readUInt16LE(eocd + 8);
  const entriesTotal = buffer.readUInt16LE(eocd + 10);
  const cdSize = buffer.readUInt32LE(eocd + 12);
  const cdOffset = buffer.readUInt32LE(eocd + 16);

  if (
    entriesTotal === 0xffff ||
    entriesOnDisk === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    throw new ZipError("zip64_unsupported", "不支持 ZIP64 格式");
  }
  if (diskNo !== 0 || cdDisk !== 0 || entriesOnDisk !== entriesTotal) {
    throw new ZipError("zip_multidisk_unsupported", "不支持分卷 ZIP");
  }

  const cdEnd = cdOffset + cdSize;
  if (cdOffset > buffer.length || cdEnd > buffer.length || cdEnd > eocd) {
    throw invalid(loc("ZIP 中央目录越界", "The ZIP central directory is out of bounds"));
  }

  const entries: ZipEntry[] = [];
  let pos = cdOffset;
  let totalBytes = 0;

  for (let i = 0; i < entriesTotal; i++) {
    if (pos + 46 > cdEnd || pos + 46 > buffer.length) {
      throw invalid(loc("ZIP 中央目录条目被截断", "A ZIP central directory entry is truncated"));
    }
    if (buffer.readUInt32LE(pos) !== CENTRAL_SIGNATURE) {
      throw invalid(loc("ZIP 中央目录签名不合法", "The ZIP central directory signature isn't valid"));
    }
    const flags = buffer.readUInt16LE(pos + 8);
    const method = buffer.readUInt16LE(pos + 10);
    const compressedSize = buffer.readUInt32LE(pos + 20);
    const uncompressedSize = buffer.readUInt32LE(pos + 24);
    const nameLen = buffer.readUInt16LE(pos + 28);
    const extraLen = buffer.readUInt16LE(pos + 30);
    const commentLen = buffer.readUInt16LE(pos + 32);
    const externalAttrs = buffer.readUInt32LE(pos + 38);
    const localHeaderOffset = buffer.readUInt32LE(pos + 42);
    const next = pos + 46 + nameLen + extraLen + commentLen;
    if (next > cdEnd || next > buffer.length) {
      throw invalid(loc("ZIP 中央目录条目长度越界", "A ZIP central directory entry length is out of bounds"));
    }
    // 兼容 Windows 打包工具（资源管理器「压缩为 ZIP」/ PowerShell Compress-Archive 等）：
    // ZIP 条目名可能用反斜杠分隔，先规范化为 "/" 再做安全校验（".."、绝对路径、盘符、NUL 仍会被拒绝）。
    const name = buffer
      .subarray(pos + 46, pos + 46 + nameLen)
      .toString("utf8")
      .replace(/\\/g, "/");
    pos = next;

    if ((flags & 0x0001) !== 0) {
      throw new ZipError("zip_encrypted", `不支持加密 ZIP 条目: ${name}`);
    }
    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      throw new ZipError("zip64_unsupported", "不支持 ZIP64 条目");
    }
    if (method !== 0 && method !== 8) {
      throw new ZipError("zip_unsupported_method", `不支持的 ZIP 压缩方法 ${method}: ${name}`);
    }

    assertSafeEntryName(name);
    // 目录条目跳过（不占文件条目配额）。
    if (name.endsWith("/")) continue;

    // UNIX 文件类型：拒绝符号链接与其它非普通文件。
    const unixMode = (externalAttrs >>> 16) & 0xffff;
    const fileType = unixMode & 0o170000;
    if (fileType === 0o120000) {
      throw new ZipError("zip_symlink", `ZIP 不允许包含符号链接: ${name}`);
    }
    if (fileType !== 0 && fileType !== 0o100000) {
      throw invalid(loc(`ZIP 包含非普通文件: ${name}`, `The ZIP contains something that isn't a regular file: ${name}`));
    }

    if (entries.length >= maxEntries) {
      throw new ZipError("zip_limit_entries", `ZIP 文件条目数超过限制 ${maxEntries}`);
    }
    if (uncompressedSize > maxFileBytes) {
      throw new ZipError("zip_limit_file", `ZIP 单文件解压后大小超过限制: ${name}`);
    }
    if (totalBytes + uncompressedSize > maxTotalBytes) {
      throw new ZipError("zip_limit_total", "ZIP 解压总大小超过限制");
    }
    if (method === 0 && compressedSize > maxFileBytes) {
      throw new ZipError("zip_limit_file", `ZIP 单文件大小超过限制: ${name}`);
    }

    // 本地文件头：取 nameLen/extraLen 定位数据偏移。
    if (localHeaderOffset + 30 > buffer.length) {
      throw invalid(loc(`ZIP 本地文件头越界: ${name}`, `A ZIP local file header is out of bounds: ${name}`));
    }
    if (buffer.readUInt32LE(localHeaderOffset) !== LOCAL_SIGNATURE) {
      throw invalid(loc(`ZIP 本地文件头签名不合法: ${name}`, `A ZIP local file header signature isn't valid: ${name}`));
    }
    const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buffer.length || dataEnd < dataStart) {
      throw invalid(loc(`ZIP 条目数据越界: ${name}`, `ZIP entry data is out of bounds: ${name}`));
    }
    const compressed = buffer.subarray(dataStart, dataEnd);

    let data: Buffer;
    if (method === 0) {
      data = Buffer.from(compressed);
    } else {
      const remainingTotal = maxTotalBytes - totalBytes;
      const maxOut = Math.min(maxFileBytes, remainingTotal);
      if (maxOut <= 0 && uncompressedSize > 0) {
        throw new ZipError("zip_limit_total", "ZIP 解压总大小超过限制");
      }
      try {
        data = inflateRawSync(compressed, { maxOutputLength: maxOut > 0 ? maxOut : 1 });
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === "ERR_BUFFER_TOO_LARGE") {
          if (remainingTotal < maxFileBytes) {
            throw new ZipError("zip_limit_total", "ZIP 解压总大小超过限制");
          }
          throw new ZipError("zip_limit_file", `ZIP 单文件解压后大小超过限制: ${name}`);
        }
        throw new ZipError("zip_inflate_failed", `ZIP 条目解压失败: ${name}`);
      }
    }

    if (data.length !== uncompressedSize) {
      throw new ZipError("zip_size_mismatch", `ZIP 条目实际解压大小与声明不一致: ${name}`);
    }
    if (data.length > maxFileBytes) {
      throw new ZipError("zip_limit_file", `ZIP 单文件解压后大小超过限制: ${name}`);
    }
    totalBytes += data.length;
    if (totalBytes > maxTotalBytes) {
      throw new ZipError("zip_limit_total", "ZIP 解压总大小超过限制");
    }
    entries.push({ name, data, externalAttrs });
  }

  return entries;
}
