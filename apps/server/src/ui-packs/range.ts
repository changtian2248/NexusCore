/**
 * 单区间 HTTP Byte Range（RFC 9110 §13.1.5 / §14.1.2 / §14.2）纯函数。
 * 供 UI 包静态文件路由（及媒体播放 seek）统一处理 200 / 206 / 416 / If-Range。
 */
import { createHash } from "node:crypto";

export type SingleByteRangeResult =
  | { kind: "none" }
  | { kind: "ignore" }
  | { kind: "unsatisfiable" }
  | { kind: "range"; start: number; end: number };

/** 生成基于文件元数据哈希的强 ETag（不暴露底层 inode 号）。 */
export function buildStrongEtag(size: number, mtimeMs: number, ino: number): string {
  const digest = createHash("sha256")
    .update(`${size}:${Math.trunc(mtimeMs)}:${ino}`, "utf8")
    .digest("hex")
    .slice(0, 16);
  return `"${digest}"`;
}

/**
 * RFC 9110 §13.1.5：If-Range 只接受强 ETag 或精确 HTTP-date；
 * 若带弱 ETag（W/）或验证子不匹配，必须忽略 Range 返回完整 200。
 */
export function isIfRangeSatisfied(
  ifRangeHeader: string | undefined,
  etag: string,
  lastModified: string,
): boolean {
  if (ifRangeHeader === undefined) return true;
  const value = ifRangeHeader.trim();
  if (value.length === 0) return true;
  if (value.startsWith("W/") || value.startsWith("w/")) return false;
  if (value.startsWith('"')) return value === etag;
  const candidateMs = Date.parse(value);
  const lastModMs = Date.parse(lastModified);
  if (!Number.isFinite(candidateMs) || !Number.isFinite(lastModMs)) return false;
  return candidateMs === Math.floor(lastModMs / 1000) * 1000;
}

/**
 * 解析单区间 `Range: bytes=...`。
 * - 多区间、非 bytes 单位、语法错误返回 `ignore`（按 RFC 9110 回退完整 200）。
 * - 越界、起止倒置、后缀为 0、空文件返回 `unsatisfiable`（返回 416 + `Content-Range: bytes *\/<size>`）。
 */
export function parseSingleByteRange(
  rangeHeader: string | undefined,
  size: number,
): SingleByteRangeResult {
  if (rangeHeader === undefined) return { kind: "none" };
  const raw = rangeHeader.trim();
  if (raw.length === 0) return { kind: "none" };
  const match = /^bytes=(.+)$/i.exec(raw);
  if (match === null) return { kind: "ignore" };
  const spec = match[1]!.trim();
  if (spec.length === 0 || spec.includes(",")) return { kind: "ignore" };
  const parts = /^(\d*)-(\d*)$/.exec(spec);
  if (parts === null) return { kind: "ignore" };
  const startStr = parts[1]!;
  const endStr = parts[2]!;
  if (startStr.length === 0 && endStr.length === 0) return { kind: "ignore" };

  // 后缀区间：bytes=-N
  if (startStr.length === 0) {
    const suffix = Number(endStr);
    if (!Number.isSafeInteger(suffix) || suffix <= 0 || size <= 0) {
      return { kind: "unsatisfiable" };
    }
    const start = Math.max(0, size - suffix);
    return { kind: "range", start, end: size - 1 };
  }

  const start = Number(startStr);
  if (!Number.isSafeInteger(start) || start < 0) return { kind: "ignore" };

  // 开放区间：bytes=start-
  if (endStr.length === 0) {
    if (size <= 0 || start >= size) return { kind: "unsatisfiable" };
    return { kind: "range", start, end: size - 1 };
  }

  // 闭区间：bytes=start-end
  const rawEnd = Number(endStr);
  if (!Number.isSafeInteger(rawEnd) || rawEnd < 0) return { kind: "ignore" };
  if (size <= 0 || start >= size || start > rawEnd) return { kind: "unsatisfiable" };
  return { kind: "range", start, end: Math.min(rawEnd, size - 1) };
}
