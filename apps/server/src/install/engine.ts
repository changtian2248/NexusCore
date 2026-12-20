import { execFile, spawn as nodeSpawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, statfsSync } from "node:fs";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import {
  ERROR_CODES,
  INSTALL_JOB_PHASES,
  INSTALL_JOB_STATUSES,
  type InstallJob,
  type InstallJobError,
  type InstallJobPhase,
  type InstallJobStatus,
  type InstallOverview,
  type InstallOverviewItem,
  type InstallVersions,
  type OnboardingState,
  type SlotInfo,
} from "@nexuscore/contracts";
import type { Store, InstallJobRow } from "../db.js";
import { assembleChildEnv } from "../adapters/child-env.js";
import { HttpError } from "../errors.js";
import type { AdapterRegistry } from "../registry.js";
import { CATALOG, catalogEntry, detectVia, isRecommended } from "./catalog.js";
import {
  SLOT_ID_RE,
  allocateSlotIdFor,
  assertManagedPath,
  checkNpmPackage,
  listSlots as listSlotsFor,
  readSlots,
  removeManagedDir,
  slotHome,
  slotRoot,
  writeSlots,
  type SlotRecord,
} from "./slots.js";

const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const LOG_TAIL_LIMIT = 20;
const LOG_LINE_LIMIT = 500;
const DEFAULT_MIN_FREE = 1.5 * 1024 * 1024 * 1024;

export interface SpawnedProcess {
  stdout: Readable | null;
  stderr: Readable | null;
  pid?: number;
  kill(): boolean;
  once(event: "exit", listener: (code: number | null) => void): unknown;
  once(event: "error", listener: (error: Error) => void): unknown;
}

export interface InstallDeps {
  dataDir: string;
  fetchImpl?: typeof fetch;
  spawnImpl?: (
    command: string,
    args: string[],
    options: { cwd: string; env: NodeJS.ProcessEnv; stdio: ["ignore", "pipe", "pipe"]; windowsHide: boolean },
  ) => SpawnedProcess;
  statfsImpl?: (path: string) => { bavail: number; bsize: number };
  killTreeImpl?: (pid: number) => void | Promise<void>;
  registryBaseUrl?: string;
  npmCliPath?: string | null;
  minFreeBytes?: number;
  nodePath?: string;
  platform?: NodeJS.Platform;
  now?: () => string;
}

interface ActiveJob {
  jobId: string;
  slotId: string;
  harness: string;
  child?: SpawnedProcess;
  cancelRequested: boolean;
}

function defaultMinFree(): number {
  const raw = process.env["NEXUSCORE_INSTALL_MIN_FREE_BYTES"];
  if (raw === undefined) return DEFAULT_MIN_FREE;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_MIN_FREE;
}

function defaultNpmCli(): string | null {
  const candidate = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
  return existsSync(candidate) ? candidate : null;
}

function redact(text: string): string {
  return text
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, "***")
    .replace(/Bearer\s+\S+/g, "***")
    .replace(/\b[A-Fa-f0-9]{32,}\b/g, "***");
}

/** 分段比较：数字段按数值，其余按字符串。降序（新版本在前）。 */
export function compareVersions(a: string, b: string): number {
  const as = a.split(/[.+_-]/);
  const bs = b.split(/[.+_-]/);
  const len = Math.max(as.length, bs.length);
  for (let i = 0; i < len; i += 1) {
    const av = as[i];
    const bv = bs[i];
    if (av === undefined) return 1;
    if (bv === undefined) return -1;
    const an = /^\d+$/.test(av) ? Number(av) : null;
    const bn = /^\d+$/.test(bv) ? Number(bv) : null;
    if (an !== null && bn !== null) {
      if (an !== bn) return bn - an;
    } else if (av !== bv) {
      return av < bv ? 1 : -1;
    }
  }
  return 0;
}

function isJobStatus(value: string): value is InstallJobStatus {
  return (INSTALL_JOB_STATUSES as readonly string[]).includes(value);
}

function isJobPhase(value: string): value is InstallJobPhase {
  return (INSTALL_JOB_PHASES as readonly string[]).includes(value);
}

export class InstallCenter {
  private readonly listeners = new Set<(job: InstallJob) => void>();
  private readonly active = new Map<string, ActiveJob>();
  private slotsChain: Promise<void> = Promise.resolve();
  private readonly fetchImpl: typeof fetch;
  private readonly statfsImpl: (path: string) => { bavail: number; bsize: number };
  private readonly now: () => string;
  private readonly registryBaseUrl: string;
  private readonly minFreeBytes: number;
  private readonly nodePath: string;
  private readonly platform: NodeJS.Platform;

  constructor(
    private readonly store: Store,
    private readonly registry: AdapterRegistry,
    private readonly deps: InstallDeps,
  ) {
    this.fetchImpl = deps.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.statfsImpl = deps.statfsImpl ?? ((path) => statfsSync(path));
    this.now = deps.now ?? (() => new Date().toISOString());
    this.registryBaseUrl = (deps.registryBaseUrl ?? "https://registry.npmjs.org").replace(/\/$/, "");
    this.minFreeBytes = deps.minFreeBytes ?? defaultMinFree();
    this.nodePath = deps.nodePath ?? process.execPath;
    this.platform = deps.platform ?? process.platform;
  }

  subscribe(listener: (job: InstallJob) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private broadcast(job: InstallJob): void {
    for (const listener of this.listeners) {
      try {
        listener(job);
      } catch {
        // 单个订阅者抛错不影响其它订阅者，也不打断阶段机。
      }
    }
  }

  private rowToJob(row: InstallJobRow): InstallJob {
    let logTail: string[] = [];
    try {
      const parsed: unknown = JSON.parse(row.log_tail_json);
      if (Array.isArray(parsed) && parsed.every((line) => typeof line === "string")) logTail = parsed;
    } catch {
      logTail = [];
    }
    let error: InstallJobError | null = null;
    if (row.error_json) {
      try {
        const parsed: unknown = JSON.parse(row.error_json);
        if (
          parsed !== null &&
          typeof parsed === "object" &&
          !Array.isArray(parsed) &&
          typeof (parsed as { code?: unknown }).code === "string" &&
          typeof (parsed as { message?: unknown }).message === "string"
        ) {
          const hint = (parsed as { hint?: unknown }).hint;
          error = {
            code: (parsed as { code: string }).code,
            message: (parsed as { message: string }).message,
            hint: typeof hint === "string" ? hint : null,
          };
        }
      } catch {
        error = null;
      }
    }
    return {
      id: row.id,
      harness_id: row.harness_id,
      version: row.version,
      slot_id: row.slot_id,
      status: isJobStatus(row.status) ? row.status : "failed",
      phase: row.phase !== null && isJobPhase(row.phase) ? row.phase : null,
      progress_message: row.progress_message,
      created_at: row.created_at,
      started_at: row.started_at,
      ended_at: row.ended_at,
      error,
      log_tail: logTail,
    };
  }

  private patch(id: string, patch: Partial<InstallJobRow>): InstallJob {
    this.store.updateInstallJob(id, patch);
    const job = this.rowToJob(this.store.getInstallJob(id)!);
    this.broadcast(job);
    return job;
  }

  recover(): void {
    for (const row of this.store.activeInstallJobs()) {
      this.store.updateInstallJob(row.id, {
        status: "failed",
        error_json: JSON.stringify({
          code: ERROR_CODES.INSTALL_INTERRUPTED,
          message: "服务重启，安装任务中断",
          hint: "重新发起安装",
        }),
        ended_at: this.now(),
        progress_message: "服务重启中断",
      });
    }
  }

  onboarding(): OnboardingState {
    const dismissed = this.store.getKv("onboarding.dismissed") === "1";
    return { first_run: !dismissed, dismissed };
  }

  dismissOnboarding(): OnboardingState {
    this.store.setKv("onboarding.dismissed", "1", this.now());
    return { first_run: false, dismissed: true };
  }

  async overview(): Promise<InstallOverview> {
    const descriptors = await this.registry.describeAll();
    const byId = new Map(descriptors.map((descriptor) => [descriptor.id, descriptor]));
    const harnesses: InstallOverviewItem[] = [];
    for (const entry of CATALOG) {
      const descriptor = byId.get(entry.id);
      if (!descriptor) continue;
      const hasSlots = entry.installer !== null && entry.npmPackage !== null;
      const slotCount = hasSlots ? readSlots(this.deps.dataDir, entry.id).length : 0;
      harnesses.push({
        harness_id: entry.id,
        name: descriptor.name,
        installed: descriptor.installed,
        availability: descriptor.availability,
        auth_state: descriptor.auth_state,
        version: descriptor.version,
        detected_via: detectVia(entry, descriptor, {
          hasConfigFile: existsSync(join(this.deps.dataDir, "harness", entry.id, "config.json")),
          slotCount,
        }),
        installable: entry.installable,
        source: entry.source,
        manual_hint: entry.manualHint,
        slots: hasSlots ? listSlotsFor(this.deps.dataDir, entry.id, entry.npmPackage!) : [],
        recommended: isRecommended(entry, descriptor),
        kind: descriptor.kind,
        install_state: descriptor.install_state,
        verification: descriptor.verification,
        run_warning: descriptor.run_warning ?? null,
      });
    }
    return { harnesses, onboarding: this.onboarding() };
  }

  async versions(harness: string): Promise<InstallVersions> {
    const entry = catalogEntry(harness);
    if (!entry) {
      throw new HttpError(ERROR_CODES.HARNESS_NOT_FOUND, `未知执行器: ${harness}`, "检查 harness id");
    }
    if (entry.installable !== "one_click" || !entry.npmPackage) {
      throw new HttpError(
        ERROR_CODES.INSTALL_NOT_ALLOWED,
        `${harness} 不支持查询版本`,
        "只有已登记 npm 包的一键安装执行器可以查版本",
      );
    }
    const url = `${this.registryBaseUrl}/${encodeURIComponent(entry.npmPackage)}`;
    let body: unknown;
    try {
      const response = await this.fetchImpl(url, { signal: AbortSignal.timeout(10_000) });
      if (!response.ok) {
        throw new HttpError(ERROR_CODES.INSTALL_NETWORK, `registry 返回 ${response.status}`, "稍后重试");
      }
      body = await response.json();
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(
        ERROR_CODES.INSTALL_NETWORK,
        error instanceof Error ? error.message : "访问 registry 失败",
        "检查网络后重试",
      );
    }
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      throw new HttpError(ERROR_CODES.INSTALL_NETWORK, "registry 响应无法解析", "稍后重试");
    }
    const versions = (body as { versions?: unknown }).versions;
    if (versions === null || typeof versions !== "object" || Array.isArray(versions)) {
      throw new HttpError(ERROR_CODES.INSTALL_NETWORK, "registry 响应缺少 versions", "稍后重试");
    }
    const tags = (body as { "dist-tags"?: unknown })["dist-tags"];
    const distTags: Record<string, string> = {};
    if (tags !== null && typeof tags === "object" && !Array.isArray(tags)) {
      for (const [key, value] of Object.entries(tags)) {
        if (typeof value === "string") distTags[key] = value;
      }
    }
    return {
      harness_id: harness,
      package: entry.npmPackage,
      dist_tags: distTags,
      versions: Object.keys(versions).sort(compareVersions),
    };
  }

  private activeKey(harness: string, slotId: string): string {
    return `${harness}:${slotId}`;
  }

  private activeSlotIds(harness: string): string[] {
    const ids: string[] = [];
    for (const job of this.active.values()) {
      if (job.harness === harness) ids.push(job.slotId);
    }
    return ids;
  }

  async createJob(body: { harness: string; version: string; slot_id?: string }): Promise<InstallJob> {
    const entry = catalogEntry(body.harness);
    if (!entry) {
      throw new HttpError(ERROR_CODES.HARNESS_NOT_FOUND, `未知执行器: ${body.harness}`, "检查 harness id");
    }
    if (entry.installer === null || entry.npmPackage === null) {
      throw new HttpError(
        ERROR_CODES.INSTALL_NOT_ALLOWED,
        `${body.harness} 不支持一键安装`,
        "dsh、mcode、claude-code、codex 可一键安装；cc-haha、antigravity、hermes 需手动安装",
      );
    }
    if (!VERSION_RE.test(body.version)) {
      throw new HttpError(ERROR_CODES.INSTALL_VERSION_NOT_FOUND, `版本号不合法: ${body.version}`, "使用 registry 上的版本号");
    }
    const listed = await this.versions(body.harness);
    if (!listed.versions.includes(body.version)) {
      throw new HttpError(ERROR_CODES.INSTALL_VERSION_NOT_FOUND, `版本不存在: ${body.version}`, "先查询可用版本");
    }
    try {
      const stat = this.statfsImpl(this.deps.dataDir);
      const free = stat.bavail * stat.bsize;
      if (Number.isFinite(free) && free < this.minFreeBytes) {
        const needMb = Math.ceil(this.minFreeBytes / (1024 * 1024));
        const freeMb = Math.floor(free / (1024 * 1024));
        throw new HttpError(
          ERROR_CODES.INSTALL_DISK_SPACE,
          `磁盘空间不足：需要 ${needMb} MB，可用 ${freeMb} MB`,
          "清理磁盘空间后重试",
        );
      }
    } catch (error) {
      if (error instanceof HttpError) throw error;
    }

    const existing = readSlots(this.deps.dataDir, body.harness).map((record) => record.id);
    const requested = body.slot_id;
    let slotId: string;
    if (requested !== undefined) {
      if (!SLOT_ID_RE.test(requested)) {
        throw new HttpError(
          ERROR_CODES.SLOT_INVALID,
          `槽位 id 不合法: ${requested}`,
          "只能用小写字母、数字、.、_、-，且以字母或数字开头",
        );
      }
      if (existing.includes(requested)) {
        throw new HttpError(ERROR_CODES.SLOT_INVALID, `槽位 id 已存在: ${requested}`, "换一个 slot_id");
      }
      if (this.active.has(this.activeKey(body.harness, requested))) {
        throw new HttpError(ERROR_CODES.INSTALL_IN_PROGRESS, `槽位 ${requested} 正在安装`, "等当前任务结束或取消后再试");
      }
      slotId = requested;
    } else {
      slotId = allocateSlotIdFor(
        body.harness,
        [...existing, ...this.activeSlotIds(body.harness)],
        body.version,
        requested,
      );
      if (this.active.has(this.activeKey(body.harness, slotId))) {
        throw new HttpError(ERROR_CODES.INSTALL_IN_PROGRESS, `槽位 ${slotId} 正在安装`, "等当前任务结束或取消后再试");
      }
    }

    const jobId = randomUUID();
    const createdAt = this.now();
    const row: InstallJobRow = {
      id: jobId,
      harness_id: body.harness,
      version: body.version,
      slot_id: slotId,
      status: "queued",
      phase: null,
      progress_message: "排队中",
      created_at: createdAt,
      started_at: null,
      ended_at: null,
      error_json: null,
      log_tail_json: "[]",
    };
    this.store.insertInstallJob(row);
    const handle: ActiveJob = { jobId, slotId, harness: body.harness, cancelRequested: false };
    this.active.set(this.activeKey(body.harness, slotId), handle);
    const job = this.rowToJob(row);
    queueMicrotask(() => {
      void this.run(handle, body.version);
    });
    this.broadcast(job);
    return job;
  }

  private npmCommand(root: string, version: string, pkgName: string): { command: string; args: string[] } {
    const installArgs = [
      "install",
      "--prefix",
      root,
      "--no-audit",
      "--no-fund",
      "--ignore-scripts",
      "--loglevel=error",
      `${pkgName}@${version}`,
    ];
    const npmCli = this.deps.npmCliPath !== undefined ? this.deps.npmCliPath : defaultNpmCli();
    if (npmCli) {
      return { command: this.nodePath, args: [npmCli, ...installArgs] };
    }
    if (this.platform === "win32") {
      return { command: process.env["ComSpec"] || "cmd.exe", args: ["/d", "/s", "/c", "npm.cmd", ...installArgs] };
    }
    return { command: "npm", args: installArgs };
  }

  private appendLog(id: string, chunk: string, buffer: string[], pending: { text: string }): void {
    const parts = `${pending.text}${chunk}`.split(/\r?\n/);
    pending.text = parts.pop() ?? "";
    for (const part of parts) buffer.push(redact(part).slice(0, LOG_LINE_LIMIT));
    if (buffer.length > LOG_TAIL_LIMIT) buffer.splice(0, buffer.length - LOG_TAIL_LIMIT);
    const stored = pending.text === "" ? buffer : [...buffer, redact(pending.text).slice(0, LOG_LINE_LIMIT)];
    this.store.updateInstallJob(id, { log_tail_json: JSON.stringify(stored.slice(-LOG_TAIL_LIMIT)) });
  }

  private cleanup(harness: string, slotId: string): void {
    const dataDir = this.deps.dataDir;
    try {
      removeManagedDir(dataDir, slotRoot(dataDir, harness, slotId));
    } catch {
      // 半成品清不掉不阻断终态。
    }
    try {
      removeManagedDir(dataDir, slotHome(dataDir, harness, slotId));
    } catch {
      // 同上。
    }
  }

  private fail(harness: string, id: string, slotId: string, message: string, hint: string): void {
    this.cleanup(harness, slotId);
    this.patch(id, {
      status: "failed",
      error_json: JSON.stringify({ code: ERROR_CODES.INSTALL_NPM_FAILED, message: message.slice(0, 300), hint }),
      ended_at: this.now(),
      progress_message: "安装失败",
    });
  }

  private async withSlotsLock<T>(fn: () => T): Promise<T> {
    const previous = this.slotsChain;
    let release: () => void = () => {};
    this.slotsChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return fn();
    } finally {
      release();
    }
  }

  private async run(handle: ActiveJob, version: string): Promise<void> {
    const { jobId, slotId } = handle;
    const harness = handle.harness;
    const dataDir = this.deps.dataDir;
    const pkg = catalogEntry(harness)?.npmPackage ?? "";
    const root = slotRoot(dataDir, harness, slotId);
    const home = slotHome(dataDir, harness, slotId);
    const key = this.activeKey(harness, slotId);
    try {
      this.patch(jobId, {
        status: "running",
        phase: "preparing",
        started_at: this.now(),
        progress_message: "准备安装",
      });
      if (handle.cancelRequested) {
        this.finishCancelled(harness, jobId, slotId);
        return;
      }
      if (pkg === "") {
        this.fail(harness, jobId, slotId, "校验失败：安装结果与请求版本不符", "重新发起安装");
        return;
      }
      mkdirSync(root, { recursive: true });
      mkdirSync(home, { recursive: true });
      this.patch(jobId, { phase: "downloading", progress_message: `正在下载并安装 ${pkg}@${version}` });

      const { command, args } = this.npmCommand(root, version, pkg);
      const spawn =
        this.deps.spawnImpl ??
        ((cmd, cmdArgs, options) => nodeSpawn(cmd, cmdArgs, options) as unknown as SpawnedProcess);
      let child: SpawnedProcess;
      try {
        child = spawn(command, args, {
          cwd: dataDir,
          // A4：npm 的安装脚本是第三方代码，比模型子进程更不该看到服务端
          // 环境。代理单独放行——没它很多网络里 npm 根本下不动。
          env: assembleChildEnv({
            injected: {
              ...Object.fromEntries(
                ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "NO_PROXY", "no_proxy"]
                  .filter((key) => process.env[key] !== undefined)
                  .map((key) => [key, process.env[key]!]),
              ),
              npm_config_cache: join(dataDir, "cache", "npm"),
              npm_config_update_notifier: "false",
            },
          }),
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const message =
          code === "ENOENT" ? "找不到 npm，无法安装" : error instanceof Error ? error.message : "启动 npm 失败";
        this.fail(harness, jobId, slotId, message, code === "ENOENT" ? "安装 Node.js 并确保 npm 可用" : "查看安装日志");
        return;
      }
      handle.child = child;

      const lines: string[] = [];
      const pending = { text: "" };
      const onData = (chunk: unknown): void => {
        this.appendLog(jobId, String(chunk), lines, pending);
      };
      child.stdout?.on("data", onData);
      child.stderr?.on("data", onData);

      const outcome = await new Promise<{ code: number | null; error?: Error }>((resolve) => {
        child.once("error", (error) => resolve({ code: null, error }));
        child.once("exit", (code) => resolve({ code }));
      });

      if (handle.cancelRequested) {
        this.finishCancelled(harness, jobId, slotId);
        return;
      }
      if (outcome.error || outcome.code !== 0) {
        const raw = lines.join("\n").trim();
        const enoent = outcome.error !== undefined && (outcome.error as NodeJS.ErrnoException).code === "ENOENT";
        const detail = enoent ? "找不到 npm，无法安装" : raw || `npm 退出码 ${outcome.code ?? "未知"}`;
        this.fail(
          harness,
          jobId,
          slotId,
          redact(detail),
          enoent ? "安装 Node.js 并确保 npm 可用" : "查看安装日志后重试",
        );
        return;
      }

      this.patch(jobId, { phase: "verifying", progress_message: "校验安装结果" });
      const verified = checkNpmPackage(root, pkg, version) !== null;
      if (!verified) {
        this.fail(harness, jobId, slotId, "校验失败：安装结果与请求版本不符", "重新发起安装");
        return;
      }

      this.patch(jobId, { phase: "registering", progress_message: "登记槽位" });
      try {
        await this.withSlotsLock(() => {
          const records = readSlots(dataDir, harness);
          const record: SlotRecord = {
            id: slotId,
            root,
            home,
            defaultProfile: harness === "dsh" ? "headless" : "",
            version,
            source: { kind: "npm", package: pkg, spec: `${pkg}@${version}` },
            installedAt: this.now(),
          };
          writeSlots(dataDir, harness, [...records, record]);
        });
      } catch (error) {
        this.fail(
          harness,
          jobId,
          slotId,
          error instanceof Error ? error.message : "登记槽位失败",
          "重新发起安装",
        );
        return;
      }

      this.patch(jobId, {
        status: "succeeded",
        phase: "done",
        ended_at: this.now(),
        progress_message: "安装完成",
      });
    } finally {
      this.active.delete(key);
    }
  }

  private finishCancelled(harness: string, jobId: string, slotId: string): void {
    this.cleanup(harness, slotId);
    this.patch(jobId, {
      status: "cancelled",
      error_json: null,
      ended_at: this.now(),
      progress_message: "已取消",
    });
  }

  listJobs(): InstallJob[] {
    return this.store.listInstallJobs(50).map((row) => this.rowToJob(row));
  }

  getJob(id: string): InstallJob {
    const row = this.store.getInstallJob(id);
    if (!row) {
      throw new HttpError(ERROR_CODES.INSTALL_JOB_NOT_FOUND, `安装任务不存在: ${id}`, "检查任务 id");
    }
    return this.rowToJob(row);
  }

  async cancel(id: string): Promise<InstallJob> {
    const current = this.getJob(id);
    if (current.status !== "queued" && current.status !== "running") {
      throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST, "任务已结束，无法取消");
    }
    const handle = [...this.active.values()].find((job) => job.jobId === id);
    if (handle) handle.cancelRequested = true;
    const child = handle?.child;
    if (child?.pid !== undefined) {
      const kill = this.deps.killTreeImpl ?? defaultKillTree;
      await kill(child.pid);
      try {
        child.kill();
      } catch {
        // 进程可能已经退出。
      }
    } else if (child) {
      try {
        child.kill();
      } catch {
        // 同上。
      }
    }
    const deadline = Date.now() + 3000;
    let latest = this.getJob(id);
    while (latest.status !== "cancelled" && latest.status !== "failed" && latest.status !== "succeeded") {
      if (Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
      latest = this.getJob(id);
    }
    return latest;
  }

  listSlots(harness: string): SlotInfo[] {
    const entry = catalogEntry(harness);
    if (!entry || entry.npmPackage === null || entry.installer === null) return [];
    return listSlotsFor(this.deps.dataDir, harness, entry.npmPackage);
  }

  deleteSlot(harness: string, id: string, purge: boolean): { removed: true; purged: boolean } {
    const entry = catalogEntry(harness);
    if (!entry || entry.npmPackage === null || entry.installer === null) {
      throw new HttpError(ERROR_CODES.SLOT_NOT_FOUND, `槽位不存在: ${harness}/${id}`, "该执行器没有托管槽位");
    }
    const dataDir = this.deps.dataDir;
    const records = readSlots(dataDir, harness);
    const target = records.find((record) => record.id === id);
    if (!target) {
      throw new HttpError(ERROR_CODES.SLOT_NOT_FOUND, `槽位不存在: ${id}`, "检查槽位 id");
    }
    if (this.store.slotInUse(harness, id)) {
      throw new HttpError(ERROR_CODES.SLOT_IN_USE, `槽位正在被会话使用: ${id}`, "先删除引用该槽位的会话");
    }
    writeSlots(
      dataDir,
      harness,
      records.filter((record) => record.id !== id),
    );
    let purged = false;
    if (purge) {
      for (const targetPath of [target.root, target.home]) {
        try {
          assertManagedPath(dataDir, targetPath);
        } catch {
          continue;
        }
        if (removeManagedDir(dataDir, targetPath)) purged = true;
      }
    }
    return { removed: true, purged };
  }
}

function defaultKillTree(pid: number): Promise<void> {
  return new Promise((resolve) => {
    if (process.platform === "win32") {
      execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => resolve());
      return;
    }
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // 进程可能已经不在。
    }
    resolve();
  });
}
