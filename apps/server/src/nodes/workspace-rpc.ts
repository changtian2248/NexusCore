/**
 * 节点工作区文件与终端 RPC 实现（受 workspaceRoot 严格边界约束）。
 *
 * 安全边界：
 * - 所有文件读写、列举、建目录、删除与上传落盘严格限制在 workspaceRoot 内，
 *   拒绝绝对路径越界、`..` 遍历、软链逃逸与 `.nexuscore-secrets` 目录。
 * - 分块上传按 actor.id 隔离，设备 A 不可写入/完成/取消设备 B 的上传任务。
 * - `terminal.exec` 需要显式 `terminal:exec` scope（不在 DEFAULT_PAIRED_DEVICE_SCOPES 中），
 *   默认拒绝未授权设备执行命令；`read_only` 档位执行尽力而为的写命令拦截并如实说明限制。
 */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  ERROR_CODES,
  NODE_FILE_UPLOAD_CHUNK_BYTES,
  NODE_FILE_UPLOAD_MAX_BYTES,
  filesDeleteParamsSchema,
  filesListParamsSchema,
  filesMkdirParamsSchema,
  filesReadParamsSchema,
  filesUploadCancelParamsSchema,
  filesUploadChunkParamsSchema,
  filesUploadFinishParamsSchema,
  filesUploadInitParamsSchema,
  loc,
  terminalExecParamsSchema,
} from "@nexuscore/contracts";
import { HttpError } from "../errors.js";

const UPLOADS_DIR_NAME = ".nexuscore-uploads";
const MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_ACTIVE_UPLOADS = 128;
const UPLOAD_TTL_MS = 60 * 60 * 1000;

const READ_ONLY_DENY_PATTERNS: readonly RegExp[] = [
  /(^|[;&|]\s*)(rm|mv|cp|mkdir|rmdir|touch|chmod|chown|ln|dd|tee|truncate|sed\s+-i|perl\s+-i)\b/i,
  /(^|[;&|]\s*)git\s+(push|commit|reset|clean|checkout\s+--|rm)\b/i,
  /(>|>>)/,
];

interface PendingUpload {
  id: string;
  actorId: string;
  fileName: string;
  targetDirRel: string;
  targetAbsPath: string;
  partAbsPath: string;
  expectedBytes: number;
  receivedBytes: number;
  expectedSha256: string | null;
  createdAtMs: number;
}

function parseParams<T>(
  schema: { safeParse: (v: unknown) => { success: true; data: T } | { success: false; error: { issues: unknown[] } } },
  raw: Record<string, unknown>,
): T {
  const res = schema.safeParse(raw);
  if (!res.success) {
    throw new HttpError(
      ERROR_CODES.VALIDATION_INVALID_REQUEST,
      loc("RPC 参数校验失败", "RPC parameter validation failed"),
      loc("请检查字段名、路径与大小限制", "Check field names, paths, and size limits"),
      { issues: res.error.issues.slice(0, 6) },
    );
  }
  return res.data;
}

function normalizeRelativeInput(raw: string): string {
  const cleaned = raw.trim().replace(/\\/g, "/");
  if (cleaned === "" || cleaned === "." || cleaned === "/") return "";
  if (cleaned.includes("\0")) {
    throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST, loc("路径包含非法空字节", "Path contains null byte"));
  }
  if (isAbsolute(cleaned) || /^[a-zA-Z]:/.test(cleaned)) {
    throw new HttpError(
      ERROR_CODES.AUTH_FORBIDDEN,
      loc("只允许访问节点工作区相对路径", "Only workspace-relative paths are allowed"),
    );
  }
  const segments = cleaned.split("/").filter((s) => s.length > 0 && s !== ".");
  for (const seg of segments) {
    if (seg === "..") {
      throw new HttpError(
        ERROR_CODES.AUTH_FORBIDDEN,
        loc("禁止使用 .. 越出工作区根目录", "Path traversal outside workspace root is forbidden"),
      );
    }
    if (seg === ".nexuscore-secrets" || seg === UPLOADS_DIR_NAME) {
      throw new HttpError(
        ERROR_CODES.AUTH_FORBIDDEN,
        loc("禁止访问受保护的系统目录", "Access to protected internal directory is forbidden"),
      );
    }
  }
  return segments.join("/");
}

function sanitizeFileName(raw: string): string {
  const trimmed = raw.trim();
  const base = basename(trimmed.replace(/\\/g, "/"));
  if (
    base === "" ||
    base === "." ||
    base === ".." ||
    base.includes("\0") ||
    base.includes("/") ||
    base.includes("\\") ||
    base === ".nexuscore-secrets"
  ) {
    throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST, loc("文件名非法", "Invalid file name"));
  }
  return base;
}

function computeFileSha256(absPath: string): string {
  const buf = readFileSync(absPath);
  return createHash("sha256").update(buf).digest("hex");
}

function looksBinary(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 4096);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export class NodeWorkspaceRpc {
  private readonly rootReal: string;
  private readonly uploadsDir: string;
  private readonly now: () => string;
  private readonly uploads = new Map<string, PendingUpload>();

  constructor(workspaceRoot: string, now: () => string = () => new Date().toISOString()) {
    mkdirSync(workspaceRoot, { recursive: true });
    this.rootReal = realpathSync(workspaceRoot);
    this.uploadsDir = join(this.rootReal, UPLOADS_DIR_NAME);
    mkdirSync(this.uploadsDir, { recursive: true });
    this.now = now;
  }

  get rootPath(): string {
    return this.rootReal;
  }

  private assertInsideRoot(absCandidate: string): void {
    const rel = relative(this.rootReal, absCandidate);
    if (rel === "" ) return;
    if (rel.startsWith("..") || isAbsolute(rel)) {
      throw new HttpError(
        ERROR_CODES.AUTH_FORBIDDEN,
        loc("路径超出节点工作区边界", "Path escapes node workspace boundary"),
      );
    }
    const first = rel.split(sep)[0];
    if (first === UPLOADS_DIR_NAME || first === ".nexuscore-secrets") {
      throw new HttpError(
        ERROR_CODES.AUTH_FORBIDDEN,
        loc("禁止访问受保护的系统目录", "Access to protected internal directory is forbidden"),
      );
    }
  }

  private resolveSafe(rawRel: string, mustExist: boolean): { rel: string; abs: string } {
    const rel = normalizeRelativeInput(rawRel);
    const abs = rel === "" ? this.rootReal : resolve(this.rootReal, rel);
    this.assertInsideRoot(abs);
    if (existsSync(abs)) {
      const real = realpathSync(abs);
      this.assertInsideRoot(real);
      return { rel, abs: real };
    }
    if (mustExist) {
      throw new HttpError(
        ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc(`路径不存在：${rel || "/"}`, `Path not found: ${rel || "/"}`),
      );
    }
    // 校验最近存在的父目录未通过软链逃逸
    let cursor = resolve(abs, "..");
    while (cursor !== this.rootReal && !existsSync(cursor)) {
      const parent = resolve(cursor, "..");
      if (parent === cursor) break;
      cursor = parent;
    }
    if (existsSync(cursor)) {
      this.assertInsideRoot(realpathSync(cursor));
    }
    return { rel, abs };
  }

  private cleanupExpiredUploads(): void {
    const cutoff = Date.now() - UPLOAD_TTL_MS;
    for (const [id, entry] of this.uploads) {
      if (entry.createdAtMs < cutoff) {
        try {
          if (existsSync(entry.partAbsPath)) unlinkSync(entry.partAbsPath);
        } catch {
          // 清理临时文件失败不阻塞后续请求
        }
        this.uploads.delete(id);
      }
    }
  }

  listFiles(rawParams: Record<string, unknown>): Record<string, unknown> {
    const params = parseParams(filesListParamsSchema, rawParams);
    const target = this.resolveSafe(params.path, true);
    const st = statSync(target.abs);
    if (!st.isDirectory()) {
      throw new HttpError(
        ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc("目标不是目录", "Target path is not a directory"),
      );
    }
    const entries = readdirSync(target.abs, { withFileTypes: true })
      .filter((d) => d.name !== UPLOADS_DIR_NAME && d.name !== ".nexuscore-secrets")
      .map((d) => {
        const childAbs = join(target.abs, d.name);
        const childRel = target.rel === "" ? d.name : `${target.rel}/${d.name}`;
        try {
          const lst = lstatSync(childAbs);
          if (lst.isSymbolicLink()) {
            const resolved = realpathSync(childAbs);
            this.assertInsideRoot(resolved);
          }
          const cs = statSync(childAbs);
          return {
            name: d.name,
            path: childRel,
            is_directory: cs.isDirectory(),
            size_bytes: cs.isDirectory() ? 0 : cs.size,
            modified_at: cs.mtime.toISOString(),
          };
        } catch {
          return null;
        }
      })
      .filter((item): item is NonNullable<typeof item> => item !== null)
      .sort((a, b) => {
        if (a.is_directory !== b.is_directory) return a.is_directory ? -1 : 1;
        return a.name.localeCompare(b.name);
      });

    return {
      path: target.rel,
      workspace_root_name: basename(this.rootReal),
      entries,
    };
  }

  readFilePreview(rawParams: Record<string, unknown>): Record<string, unknown> {
    const params = parseParams(filesReadParamsSchema, rawParams);
    const target = this.resolveSafe(params.path, true);
    const st = statSync(target.abs);
    if (st.isDirectory()) {
      throw new HttpError(
        ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc("无法预览目录内容", "Cannot preview a directory"),
      );
    }
    if (st.size > params.max_bytes) {
      return {
        path: target.rel,
        size_bytes: st.size,
        previewable: false,
        reason: "too_large",
        content: null,
      };
    }
    const buf = readFileSync(target.abs);
    if (looksBinary(buf)) {
      return {
        path: target.rel,
        size_bytes: st.size,
        previewable: false,
        reason: "binary",
        content: null,
      };
    }
    return {
      path: target.rel,
      size_bytes: st.size,
      previewable: true,
      content: buf.toString("utf8"),
    };
  }

  createDirectory(rawParams: Record<string, unknown>): Record<string, unknown> {
    const params = parseParams(filesMkdirParamsSchema, rawParams);
    const target = this.resolveSafe(params.path, false);
    if (target.rel === "") {
      throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST, loc("目录路径不能为空", "Directory path cannot be empty"));
    }
    mkdirSync(target.abs, { recursive: true });
    return { path: target.rel, created: true };
  }

  deletePath(rawParams: Record<string, unknown>): Record<string, unknown> {
    const params = parseParams(filesDeleteParamsSchema, rawParams);
    const target = this.resolveSafe(params.path, true);
    if (target.rel === "") {
      throw new HttpError(ERROR_CODES.AUTH_FORBIDDEN, loc("禁止删除工作区根目录", "Cannot delete workspace root"));
    }
    const st = lstatSync(target.abs);
    if (st.isDirectory()) {
      const remaining = readdirSync(target.abs);
      if (remaining.length > 0) {
        throw new HttpError(
          ERROR_CODES.VALIDATION_INVALID_REQUEST,
          loc("只能删除空目录，请先清理目录内文件", "Directory is not empty"),
        );
      }
      rmdirSync(target.abs);
    } else {
      unlinkSync(target.abs);
    }
    return { path: target.rel, deleted: true };
  }

  uploadInit(actorId: string, rawParams: Record<string, unknown>): Record<string, unknown> {
    this.cleanupExpiredUploads();
    if (this.uploads.size >= MAX_ACTIVE_UPLOADS) {
      throw new HttpError(
        ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc("同时进行的上传任务过多，请稍后重试", "Too many active uploads"),
      );
    }
    const params = parseParams(filesUploadInitParamsSchema, rawParams);
    const safeName = sanitizeFileName(params.file_name);
    const dir = this.resolveSafe(params.target_dir, false);
    if (!existsSync(dir.abs)) {
      mkdirSync(dir.abs, { recursive: true });
    }
    const dirReal = realpathSync(dir.abs);
    this.assertInsideRoot(dirReal);
    const targetAbsPath = resolve(dirReal, safeName);
    this.assertInsideRoot(targetAbsPath);
    const targetRel = dir.rel === "" ? safeName : `${dir.rel}/${safeName}`;
    const uploadId = `upl_${randomUUID()}`;
    const partAbsPath = join(this.uploadsDir, `${uploadId}.part`);
    const fd = openSync(partAbsPath, "w");
    closeSync(fd);

    this.uploads.set(uploadId, {
      id: uploadId,
      actorId,
      fileName: safeName,
      targetDirRel: dir.rel,
      targetAbsPath,
      partAbsPath,
      expectedBytes: params.size_bytes,
      receivedBytes: 0,
      expectedSha256: params.sha256?.toLowerCase() ?? null,
      createdAtMs: Date.now(),
    });

    return {
      upload_id: uploadId,
      chunk_size_bytes: NODE_FILE_UPLOAD_CHUNK_BYTES,
      max_bytes: NODE_FILE_UPLOAD_MAX_BYTES,
      target_path: targetRel,
      received_bytes: 0,
      created_at: this.now(),
    };
  }

  private getOwnedUpload(actorId: string, uploadId: string): PendingUpload {
    const entry = this.uploads.get(uploadId);
    if (!entry) {
      throw new HttpError(
        ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc("上传任务不存在或已结束", "Upload session not found or already closed"),
      );
    }
    if (entry.actorId !== actorId) {
      throw new HttpError(
        ERROR_CODES.AUTH_FORBIDDEN,
        loc("无权操作其他设备的上传任务", "Cannot access another device's upload session"),
      );
    }
    return entry;
  }

  uploadChunk(actorId: string, rawParams: Record<string, unknown>): Record<string, unknown> {
    const params = parseParams(filesUploadChunkParamsSchema, rawParams);
    const entry = this.getOwnedUpload(actorId, params.upload_id);
    if (params.offset !== entry.receivedBytes) {
      throw new HttpError(
        ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc(
          `分块偏移不匹配：期望 ${entry.receivedBytes}，收到 ${params.offset}`,
          `Chunk offset mismatch: expected ${entry.receivedBytes}, got ${params.offset}`,
        ),
        null,
        { expected_offset: entry.receivedBytes },
      );
    }
    const chunk = Buffer.from(params.data_base64, "base64");
    if (entry.receivedBytes + chunk.length > entry.expectedBytes || entry.receivedBytes + chunk.length > NODE_FILE_UPLOAD_MAX_BYTES) {
      throw new HttpError(
        ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc("上传字节超出声明大小", "Uploaded bytes exceed declared file size"),
      );
    }
    const fd = openSync(entry.partAbsPath, "r+");
    try {
      writeSync(fd, chunk, 0, chunk.length, params.offset);
    } finally {
      closeSync(fd);
    }
    entry.receivedBytes += chunk.length;
    return {
      upload_id: entry.id,
      received_bytes: entry.receivedBytes,
      expected_bytes: entry.expectedBytes,
    };
  }

  uploadFinish(actorId: string, rawParams: Record<string, unknown>): Record<string, unknown> {
    const params = parseParams(filesUploadFinishParamsSchema, rawParams);
    const entry = this.getOwnedUpload(actorId, params.upload_id);
    if (entry.receivedBytes !== entry.expectedBytes) {
      throw new HttpError(
        ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc(
          `文件尚未传完：已收 ${entry.receivedBytes} / 声明 ${entry.expectedBytes} 字节`,
          `Incomplete upload: received ${entry.receivedBytes} of ${entry.expectedBytes} bytes`,
        ),
      );
    }
    const actualSha256 = computeFileSha256(entry.partAbsPath);
    const expectedSha = (params.sha256 ?? entry.expectedSha256)?.toLowerCase() ?? null;
    if (expectedSha !== null && actualSha256 !== expectedSha) {
      try { unlinkSync(entry.partAbsPath); } catch { /* 忽略清理错误 */ }
      this.uploads.delete(entry.id);
      throw new HttpError(
        ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc("文件 SHA-256 校验失败，已拒绝落盘", "File SHA-256 checksum mismatch"),
      );
    }
    this.assertInsideRoot(entry.targetAbsPath);
    renameSync(entry.partAbsPath, entry.targetAbsPath);
    this.uploads.delete(entry.id);
    const targetRel = entry.targetDirRel === "" ? entry.fileName : `${entry.targetDirRel}/${entry.fileName}`;
    return {
      upload_id: entry.id,
      path: targetRel,
      size_bytes: entry.receivedBytes,
      sha256: actualSha256,
      completed_at: this.now(),
    };
  }

  uploadCancel(actorId: string, rawParams: Record<string, unknown>): Record<string, unknown> {
    const params = parseParams(filesUploadCancelParamsSchema, rawParams);
    const entry = this.getOwnedUpload(actorId, params.upload_id);
    this.uploads.delete(entry.id);
    try {
      if (existsSync(entry.partAbsPath)) unlinkSync(entry.partAbsPath);
    } catch {
      // 忽略清理异常
    }
    return { upload_id: entry.id, cancelled: true };
  }

  async execTerminal(rawParams: Record<string, unknown>): Promise<Record<string, unknown>> {
    const params = parseParams(terminalExecParamsSchema, rawParams);
    const dir = this.resolveSafe(params.cwd, true);
    if (!statSync(dir.abs).isDirectory()) {
      throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST, loc("cwd 不是有效目录", "cwd is not a directory"));
    }
    if (params.permission_preset === "read_only") {
      if (READ_ONLY_DENY_PATTERNS.some((p) => p.test(params.command))) {
        throw new HttpError(
          ERROR_CODES.AUTH_FORBIDDEN,
          loc(
            "当前终端权限为只读（read_only），已拦截可能的写入/删除命令（注意：仅为命令级尽力拦截，非内核级沙箱）",
            "Blocked potentially mutating command in read_only mode (best-effort command filter, not a kernel sandbox)",
          ),
        );
      }
    }

    const shell = process.platform === "win32" ? (process.env["COMSPEC"] ?? "cmd.exe") : "/bin/sh";
    const shellArgs = process.platform === "win32" ? ["/d", "/s", "/c", params.command] : ["-c", params.command];

    return await new Promise<Record<string, unknown>>((resolvePromise) => {
      const child = spawn(shell, shellArgs, {
        cwd: dir.abs,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let truncated = false;
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, params.timeout_ms);

      child.stdout.on("data", (chunk: Buffer) => {
        if (stdoutBytes < MAX_OUTPUT_BYTES) {
          const take = Math.min(chunk.length, MAX_OUTPUT_BYTES - stdoutBytes);
          stdoutChunks.push(chunk.subarray(0, take));
          stdoutBytes += take;
        }
        if (stdoutBytes >= MAX_OUTPUT_BYTES) truncated = true;
      });

      child.stderr.on("data", (chunk: Buffer) => {
        if (stderrBytes < MAX_OUTPUT_BYTES) {
          const take = Math.min(chunk.length, MAX_OUTPUT_BYTES - stderrBytes);
          stderrChunks.push(chunk.subarray(0, take));
          stderrBytes += take;
        }
        if (stderrBytes >= MAX_OUTPUT_BYTES) truncated = true;
      });

      child.once("error", (err) => {
        clearTimeout(timer);
        resolvePromise({
          exit_code: -1,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: err.message,
          timed_out: timedOut,
          truncated,
          cwd: dir.rel,
          permission_preset: params.permission_preset,
        });
      });

      child.once("close", (code) => {
        clearTimeout(timer);
        resolvePromise({
          exit_code: code ?? -1,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
          timed_out: timedOut,
          truncated,
          cwd: dir.rel,
          permission_preset: params.permission_preset,
        });
      });
    });
  }
}
