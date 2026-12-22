import { execFile, spawn as nodeSpawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, statfsSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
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
  nodeEnginesVerdict,
  type InstallUpdate,
  type InstallVersionInfo,
  type SlotInfo,
} from "@nexuscore/contracts";
import type { Store, InstallJobRow } from "../db.js";
import { assembleChildEnv } from "../adapters/child-env.js";
import { HttpError } from "../errors.js";
import { gateExecution } from "../security/execution-policy.js";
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
import { loc } from "@nexuscore/contracts";
import { localized } from "../locale.js";
import { classifyHomePath, isExecutableFile } from "../adapters/common/detect.js";
import { findBundledNpm, probeSlot, verifySlotStructure, type ProbeImpl } from "./verify.js";
export { findBundledNpm } from "./verify.js";
import { environmentDiagnostics } from "./diagnostics.js";
import { homedir } from "node:os";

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
    options: { cwd: string; env: NodeJS.ProcessEnv; stdio: ["ignore", "pipe", "pipe"]; windowsHide: boolean; detached?: boolean },
  ) => SpawnedProcess;
  statfsImpl?: (path: string) => { bavail: number; bsize: number };
  killTreeImpl?: (pid: number) => void | Promise<void>;
  registryBaseUrl?: string;
  npmCliPath?: string | null;
  minFreeBytes?: number;
  nodePath?: string;
  platform?: NodeJS.Platform;
  now?: () => string;
  /** 随包 Node 版本，默认 process.version。测试注入来验 engines 预检。 */
  nodeVersion?: string;
  arch?: string;
  /** 装后零成本探针。默认真跑槽位入口的 --version。 */
  probeImpl?: ProbeImpl;
  homeDir?: string;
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



/** DSH 0.1.6 之前没有 --json 无头事件流（docs/DSH_VERSION_MATRIX.md，55 版普查）。 */
export function knownUnusable(harness: string, version: string): string | null {
  if (harness !== "dsh") return null;
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) return null;
  const [major, minor, patch] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (major === 0 && (minor < 1 || (minor === 1 && patch < 6))) {
    return localized(loc("这个 DSH 版本没有 --json 无头事件流（0.1.6 起才有），装了也跑不了会话", "This DSH version has no --json headless event stream (that arrived in 0.1.6), so installing it still can't run sessions"));
  }
  return null;
}

function redact(text: string): string {
  return text
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, "***")
    .replace(/Bearer\s+\S+/g, "***")
    .replace(/\b[A-Fa-f0-9]{32,}\b/g, "***");
}

/** 分段比较：数字段按数值，其余按字符串；正式版排在预发布版前（降序，新版本在前）。 */
export function compareVersions(a: string, b: string): number {
  const [aCore = a, aPre] = a.split("-", 2);
  const [bCore = b, bPre] = b.split("-", 2);
  const as = aCore.split(/[.+_]/);
  const bs = bCore.split(/[.+_]/);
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
  if (aPre === bPre) return 0;
  if (aPre === undefined) return -1;
  if (bPre === undefined) return 1;
  return aPre < bPre ? 1 : -1;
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
          message: localized(loc("服务重启，安装任务中断", "The service restarted and the install job was interrupted")),
          hint: localized(loc("重新发起安装", "Start the install again")),
        }),
        ended_at: this.now(),
        progress_message: localized(loc("服务重启中断", "Interrupted by a service restart")),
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
        manual_hint: localized(entry.manualHint),
        slots: hasSlots ? listSlotsFor(this.deps.dataDir, entry.id, entry.npmPackage!) : [],
        recommended: isRecommended(entry, descriptor),
        kind: descriptor.kind,
        install_state: descriptor.install_state,
        verification: descriptor.verification,
        run_warning: descriptor.run_warning ?? null,
        detection: descriptor.detection ?? null,
        manual_guide: entry.manualGuide === null ? null : { url: entry.manualGuide.url, steps: entry.manualGuide.steps.map((step) => localized(step)), pick: localized(entry.manualGuide.pick) },
      });
    }
    return { harnesses, onboarding: this.onboarding() };
  }

  async versions(harness: string): Promise<InstallVersions> {
    const entry = catalogEntry(harness);
    if (!entry) {
      throw new HttpError(ERROR_CODES.HARNESS_NOT_FOUND, loc(`未知执行器: ${harness}`, `Unknown executor: ${harness}`), loc(localized(loc("检查 harness id", "Check the harness id")), "Check the harness id"));
    }
    if (entry.installable !== "one_click" || !entry.npmPackage) {
      throw new HttpError(
        ERROR_CODES.INSTALL_NOT_ALLOWED,
        loc(`${harness} 不支持查询版本`, `${harness} doesn't support version lookup`),
        loc("只有已登记 npm 包的一键安装执行器可以查版本", "Only one-click executors with a registered npm package can look up versions"),
      );
    }
    const url = `${this.registryBaseUrl}/${encodeURIComponent(entry.npmPackage)}`;
    let body: unknown;
    try {
      const response = await this.fetchImpl(url, { signal: AbortSignal.timeout(10_000) });
      if (!response.ok) {
        throw new HttpError(ERROR_CODES.INSTALL_NETWORK, loc(`registry 返回 ${response.status}`, `The registry returned ${response.status}`), loc("稍后重试", "Try again shortly"));
      }
      body = await response.json();
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(
        ERROR_CODES.INSTALL_NETWORK,
        error instanceof Error ? error.message : localized(loc("访问 registry 失败", "Reaching the registry failed")),
        loc("检查网络后重试", "Check the network and try again"),
      );
    }
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      throw new HttpError(ERROR_CODES.INSTALL_NETWORK, loc("registry 响应无法解析", "The registry response can't be parsed"), loc("稍后重试", "Try again shortly"));
    }
    const versions = (body as { versions?: unknown }).versions;
    if (versions === null || typeof versions !== "object" || Array.isArray(versions)) {
      throw new HttpError(ERROR_CODES.INSTALL_NETWORK, loc("registry 响应缺少 versions", "The registry response is missing versions"), loc("稍后重试", "Try again shortly"));
    }
    const tags = (body as { "dist-tags"?: unknown })["dist-tags"];
    const distTags: Record<string, string> = {};
    if (tags !== null && typeof tags === "object" && !Array.isArray(tags)) {
      for (const [key, value] of Object.entries(tags)) {
        if (typeof value === "string") distTags[key] = value;
      }
    }
    const sorted = Object.keys(versions).sort(compareVersions);
    return {
      harness_id: harness,
      package: entry.npmPackage,
      dist_tags: distTags,
      versions: sorted,
      version_info: sorted.map((version) =>
        this.versionInfo(harness, version, (versions as Record<string, unknown>)[version]),
      ),
    };
  }

  /** 注册表一个版本的预检信息：engines、体积、弃用、已知不可用。 */
  private versionInfo(harness: string, version: string, raw: unknown): InstallVersionInfo & { os: string[] | null; cpu: string[] | null } {
    const record = raw !== null && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    const enginesRaw = record["engines"];
    const engines =
      enginesRaw !== null && typeof enginesRaw === "object" && !Array.isArray(enginesRaw)
        ? ((enginesRaw as Record<string, unknown>)["node"] as string | undefined) ?? null
        : null;
    const dist = record["dist"];
    const unpacked =
      dist !== null && typeof dist === "object" && !Array.isArray(dist)
        ? (dist as Record<string, unknown>)["unpackedSize"]
        : null;
    const strings = (value: unknown): string[] | null =>
      Array.isArray(value) && value.every((item) => typeof item === "string") ? (value as string[]) : null;
    const verdict = nodeEnginesVerdict(this.deps.nodeVersion ?? process.version, engines);
    const unusable = knownUnusable(harness, version);
    return {
      version,
      engines: typeof engines === "string" ? engines : null,
      unpacked_size: typeof unpacked === "number" ? Math.trunc(unpacked) : null,
      deprecated: typeof record["deprecated"] === "string" && record["deprecated"] !== "" ? record["deprecated"] : null,
      compatible: verdict.ok,
      note: unusable ?? (verdict.ok === false ? localized(verdict.detail) : null),
      os: strings(record["os"]),
      cpu: strings(record["cpu"]),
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

  async createJob(body: { harness: string; version: string; slot_id?: string; allow_incompatible?: boolean; allow_unusable?: boolean; confirm?: boolean }): Promise<InstallJob> {
    gateExecution(this.store, { action: "tool_install", actor: "owner", objectKind: "harness", objectId: body.harness, confirmed: body.confirm === true, detail: { version: body.version } });
    const entry = catalogEntry(body.harness);
    if (!entry) {
      throw new HttpError(ERROR_CODES.HARNESS_NOT_FOUND, loc(localized(loc(`未知执行器: ${body.harness}`, `Unknown executor: ${body.harness}`)), `Unknown executor: ${body.harness}`), loc(localized(loc("检查 harness id", "Check the harness id")), "Check the harness id"));
    }
    if (entry.installer === null || entry.npmPackage === null) {
      throw new HttpError(
        ERROR_CODES.INSTALL_NOT_ALLOWED,
        loc(`${body.harness} 不支持一键安装`, `${body.harness} doesn't support one-click install`),
        loc("dsh、mcode、claude-code、codex 可一键安装；cc-haha、antigravity、hermes 需手动安装", "dsh, mcode, claude-code, and codex install in one click; cc-haha, antigravity, and hermes need a manual install"),
      );
    }
    if (!VERSION_RE.test(body.version)) {
      throw new HttpError(ERROR_CODES.INSTALL_VERSION_NOT_FOUND, loc(`版本号不合法: ${body.version}`, `Invalid version: ${body.version}`), loc("使用 registry 上的版本号", "Use a version from the registry"));
    }
    const listed = await this.versions(body.harness);
    if (!listed.versions.includes(body.version)) {
      throw new HttpError(ERROR_CODES.INSTALL_VERSION_NOT_FOUND, loc(`版本不存在: ${body.version}`, `That version doesn't exist: ${body.version}`), loc("先查询可用版本", "Look up the available versions first"));
    }
    // A11 装前预检：以前只校验版本号字符串，engines 不满足、平台不对、
    // 已知跑不了的版本全都装得上、跑不了、还不说为什么。
    const info = listed.version_info?.find((item) => item.version === body.version) as
      | (InstallVersionInfo & { os?: string[] | null; cpu?: string[] | null })
      | undefined;
    const unusable = knownUnusable(body.harness, body.version);
    if (unusable && !body.allow_unusable) {
      throw new HttpError(ERROR_CODES.INSTALL_NOT_ALLOWED, unusable, localized(loc("选 0.1.6 以上的版本；研究用可以带 allow_unusable 强装", "Pick 0.1.6 or newer; pass allow_unusable if you really want it for research")));
    }
    if (info?.compatible === false && !body.allow_incompatible) {
      throw new HttpError(
        ERROR_CODES.INSTALL_NOT_ALLOWED,
        localized(loc(`这个版本在随包 Node 上跑不了：${info.note ?? `需要 ${info.engines}`}`, `This version can't run on the bundled Node: ${info.note ?? `needs ${info.engines}`}`)),
        localized(loc("选一个兼容的版本，或者更新 NexusCore（随包 Node 会跟着升）。确信要试可以带 allow_incompatible，装后探针照样把关", "Pick a compatible version, or update NexusCore (the bundled Node moves with it). Pass allow_incompatible if you're sure you want to try — the post-install probe still has the final say")),
      );
    }
    const arch = this.deps.arch ?? process.arch;
    const matchesNpmConstraint = (list: readonly string[], current: string): boolean => {
      const positives = list.filter((item) => !item.startsWith("!"));
      const negatives = list.filter((item) => item.startsWith("!")).map((item) => item.slice(1));
      if (negatives.includes(current)) return false;
      if (positives.length > 0 && !positives.includes(current)) return false;
      return true;
    };
    if (info?.os && info.os.length > 0 && !matchesNpmConstraint(info.os, this.platform)) {
      throw new HttpError(ERROR_CODES.INSTALL_NOT_ALLOWED, localized(loc(`这个版本只支持 ${info.os.join("/")}，当前是 ${this.platform}`, `This version only supports ${info.os.join("/")}, and this machine is ${this.platform}`)), localized(loc("选支持当前系统的版本", "Pick a version that supports this system")));
    }
    if (info?.cpu && info.cpu.length > 0 && !matchesNpmConstraint(info.cpu, arch)) {
      throw new HttpError(ERROR_CODES.INSTALL_NOT_ALLOWED, localized(loc(`这个版本只支持 ${info.cpu.join("/")} 架构，当前是 ${arch}`, `This version only supports ${info.cpu.join("/")} architectures, and this machine is ${arch}`)), localized(loc("选支持当前架构的版本", "Pick a version that supports this architecture")));
    }
    // 磁盘按包估算，不再一刀切 1.5GB：dsh 单槽约 1.2G 加 npm 缓存，
    // claude-code 小得多。注册表的 unpackedSize 只是主包，依赖在外面，
    // 所以和目录估算取大者。显式 minFreeBytes（测试/环境变量）优先。
    const estimated = Math.max(entry.estimatedBytes, (info?.unpacked_size ?? 0) * 3);
    const needBytes = this.deps.minFreeBytes ?? (process.env["NEXUSCORE_INSTALL_MIN_FREE_BYTES"] ? this.minFreeBytes : estimated);
    try {
      const stat = this.statfsImpl(this.deps.dataDir);
      const free = stat.bavail * stat.bsize;
      if (Number.isFinite(free) && free < needBytes) {
        const needMb = Math.ceil(needBytes / (1024 * 1024));
        const freeMb = Math.floor(free / (1024 * 1024));
        throw new HttpError(
          ERROR_CODES.INSTALL_DISK_SPACE,
          localized(loc(`磁盘空间不足：${body.harness}@${body.version} 估计要 ${needMb} MB（槽位加 npm 缓存），可用 ${freeMb} MB`, `Not enough disk space: ${body.harness}@${body.version} needs about ${needMb} MB (slot plus npm cache), and ${freeMb} MB is free`)),
          localized(loc("清理旧槽位（安装中心能看每个槽位占多少）或磁盘空间后重试", "Clean out old slots (the install center shows what each one takes up) or free up disk space, then retry")),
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
          loc(`槽位 id 不合法: ${requested}`, `Invalid slot id: ${requested}`),
          loc("只能用小写字母、数字、.、_、-，且以字母或数字开头", "Only lowercase letters, digits, ., _, and -, starting with a letter or digit"),
        );
      }
      if (existing.includes(requested)) {
        throw new HttpError(ERROR_CODES.SLOT_INVALID, loc(`槽位 id 已存在: ${requested}`, `That slot id already exists: ${requested}`), loc("换一个 slot_id", "Pick another slot_id"));
      }
      if (this.active.has(this.activeKey(body.harness, requested))) {
        throw new HttpError(ERROR_CODES.INSTALL_IN_PROGRESS, loc(`槽位 ${requested} 正在安装`, `Slot ${requested} is installing`), loc("等当前任务结束或取消后再试", "Wait for the current job to finish or cancel it, then try again"));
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
        throw new HttpError(ERROR_CODES.INSTALL_IN_PROGRESS, loc(`槽位 ${slotId} 正在安装`, `Slot ${slotId} is installing`), loc("等当前任务结束或取消后再试", "Wait for the current job to finish or cancel it, then try again"));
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
      progress_message: localized(loc("排队中", "Queued")),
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

  private npmCommand(root: string, version: string, pkgName: string, harness = ""): { command: string; args: string[] } {
    // A11 逐家脚本策略：claude-code/mcode 的 postinstall 是必需的
    // （原生二进制/绑定），在槽位沙箱里跑；codex/dsh 没脚本，保持
    // --ignore-scripts。以前一刀切忽略，空壳也报成功。
    const scriptsRequired = catalogEntry(harness)?.scripts === "required";
    const installArgs = [
      "install",
      "--prefix",
      root,
      "--no-audit",
      "--no-fund",
      ...(scriptsRequired ? [] : ["--ignore-scripts"]),
      "--loglevel=error",
      `${pkgName}@${version}`,
    ];
    const npmCli = this.deps.npmCliPath !== undefined ? this.deps.npmCliPath : findBundledNpm(this.nodePath);
    if (npmCli) {
      return { command: this.nodePath, args: [npmCli, ...installArgs] };
    }
    if (this.platform === "win32") {
      // Windows cmd /c 需对含空格或元字符的参数加引号，防路径被拆碎或触发命令注入。
      const quoted = ["npm.cmd", ...installArgs].map((arg) =>
        /[\s"&|<>^()]/.test(arg) ? `"${arg.replace(/"/g, '""')}"` : arg,
      );
      return { command: process.env["ComSpec"] || "cmd.exe", args: ["/d", "/s", "/c", quoted.join(" ")] };
    }
    return { command: "npm", args: installArgs };
  }

  private appendLog(id: string, chunk: string, buffer: string[], pending: { text: string }): void {
    const parts = `${pending.text}${chunk}`.split(/\r?\n/);
    pending.text = parts.pop() ?? "";
    for (const part of parts) buffer.push(redact(part).slice(0, LOG_LINE_LIMIT));
    if (buffer.length > LOG_TAIL_LIMIT) buffer.splice(0, buffer.length - LOG_TAIL_LIMIT);
    const stored = pending.text === "" ? buffer : [...buffer, redact(pending.text).slice(0, LOG_LINE_LIMIT)];
    try {
      this.store.updateInstallJob(id, { log_tail_json: JSON.stringify(stored.slice(-LOG_TAIL_LIMIT)) });
    } catch {
      // 日志写库失败不该在 stream data 回调里抛出未捕获异常拖垮进程。
    }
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
      progress_message: localized(loc("安装失败", "Install failed")),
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
        progress_message: localized(loc("准备安装", "Preparing the install")),
      });
      if (handle.cancelRequested) {
        this.finishCancelled(harness, jobId, slotId);
        return;
      }
      if (pkg === "") {
        this.fail(harness, jobId, slotId, localized(loc("校验失败：安装结果与请求版本不符", "Verification failed: the install result doesn't match the requested version")), localized(loc("重新发起安装", "Start the install again")));
        return;
      }
      mkdirSync(root, { recursive: true });
      mkdirSync(home, { recursive: true });
      this.patch(jobId, { phase: "downloading", progress_message: localized(loc(`正在下载并安装 ${pkg}@${version}`, `Downloading and installing ${pkg}@${version}`)) });

      const { command, args } = this.npmCommand(root, version, pkg, harness);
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
              // 槽位沙箱：postinstall 是第三方代码，它的 HOME 只能是
              // 槽位自己的 home，摸不到用户真实目录。
              HOME: home,
              USERPROFILE: home,
              XDG_CACHE_HOME: join(home, ".cache"),
              XDG_CONFIG_HOME: join(home, ".config"),
              DISABLE_AUTOUPDATER: "1",
              // 真装 mcode 撞出来的：postinstall 里直接调 PATH 上的
              // node（sh -c node ./verify-native-install.mjs），干净
              // 机器上 PATH 里没有 node，随包 Node 的目录必须排最前。
              PATH: [dirname(this.nodePath), process.env["PATH"] ?? ""].filter(Boolean).join(delimiter),
            },
          }),
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          detached: this.platform !== "win32",
        });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const message =
          code === "ENOENT" ? localized(loc("找不到 npm，无法安装", "npm wasn't found, so nothing can install")) : error instanceof Error ? error.message : localized(loc("启动 npm 失败", "Starting npm failed"));
        this.fail(harness, jobId, slotId, message, code === "ENOENT" ? localized(loc("这是 NexusCore 打包的问题（npm 应该随包带），不是你的机器缺 Node。重装最新版 NexusCore，环境诊断页能看随包 npm 在不在", "That's a NexusCore packaging problem (npm should come in the package), not your machine missing Node. Reinstall the latest NexusCore; the environment diagnostics page shows whether the bundled npm is there")) : localized(loc("查看安装日志", "Check the install log")));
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
        const detail = enoent ? localized(loc(localized(loc("找不到 npm，无法安装", "npm wasn't found, so nothing can install")), "npm wasn't found, so nothing can install")) : raw || localized(loc(`npm 退出码 ${outcome.code ?? "未知"}`, `npm exit code ${outcome.code ?? "unknown"}`));
        this.fail(
          harness,
          jobId,
          slotId,
          redact(detail),
          enoent ? localized(loc("这是 NexusCore 打包的问题（npm 应该随包带），不是你的机器缺 Node。重装最新版 NexusCore，环境诊断页能看随包 npm 在不在", "That's a NexusCore packaging problem (npm should come in the package), not your machine missing Node. Reinstall the latest NexusCore; the environment diagnostics page shows whether the bundled npm is there")) : localized(loc("查看安装日志后重试", "Check the install log, then retry")),
        );
        return;
      }

      this.patch(jobId, { phase: "verifying", progress_message: localized(loc("校验安装结果（结构特征 + 零成本探针）", "Verifying the install (package structure + zero-cost probe)")) });
      const structure = verifySlotStructure(harness, root, pkg, version, this.platform);
      for (const check of structure.checks) lines.push(localized(loc(`校验 ${check.name}: ${check.ok ? "通过" : "失败"}（${check.detail}）`, `Check ${check.name}: ${check.ok ? "passed" : "failed"} (${check.detail})`)));
      this.appendLog(jobId, "\n", lines, pending);
      if (!structure.ok || structure.binPath === null) {
        const failed = structure.checks.filter((check) => !check.ok).map((check) => check.detail).join(localized(loc("；", "; ")));
        this.fail(harness, jobId, slotId, localized(loc(`校验失败：${failed}`, `Verification failed: ${failed}`)), localized(loc("半截槽位已清理。检查网络后重新安装，环境诊断页能看 Node 和磁盘状态", "The half-finished slot was cleaned up. Check your network and install again; the environment diagnostics page shows Node and disk state")));
        return;
      }
      const probe = await probeSlot(harness, structure.binPath, home, this.nodePath, this.deps.probeImpl);
      lines.push(localized(loc(`探针: ${probe.detail}`, `Probe: ${probe.detail}`)));
      this.appendLog(jobId, "\n", lines, pending);
      if (handle.cancelRequested) {
        this.finishCancelled(harness, jobId, slotId);
        return;
      }
      if (!probe.ok) {
        this.fail(harness, jobId, slotId, localized(loc(`装上了但跑不起来：${probe.detail}`, `It installed but won't run: ${probe.detail}`)), localized(loc("半截槽位已清理。环境诊断页看随包 Node 和这个版本的 engines 是否合得来", "The half-finished slot was cleaned up. The environment diagnostics page shows whether the bundled Node and this version's engines get along")));
        return;
      }
      // 槽位供给：home 不许是空的。实例配置在建实例时物化（A4），
      // DSH 的 profile 真创建归 A12；这里先把槽位身份和目录骨架落好，
      // 槽位切换/回退时每槽数据互不串。
      mkdirSync(home, { recursive: true });
      writeFileSync(
        join(home, ".nexuscore-slot.json"),
        `${JSON.stringify({ harness, slot_id: slotId, version, package: pkg, installed_at: this.now(), probe: probe.detail }, null, 2)}\n`,
        "utf8",
      );

      this.patch(jobId, { phase: "registering", progress_message: localized(loc("登记槽位", "Registering the slot")) });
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
          error instanceof Error ? error.message : localized(loc("登记槽位失败", "Registering the slot failed")),
          localized(loc("重新发起安装", "Start the install again")),
        );
        return;
      }

      if (handle.cancelRequested) {
        this.finishCancelled(harness, jobId, slotId);
        return;
      }
      this.patch(jobId, {
        status: "succeeded",
        phase: "done",
        ended_at: this.now(),
        progress_message: localized(loc("安装完成", "Install complete")),
      });
    } catch (error) {
      try {
        this.fail(
          harness,
          jobId,
          slotId,
          error instanceof Error ? error.message : localized(loc("安装过程中发生未预期错误", "Unexpected error during install")),
          localized(loc("查看安装日志后重试", "Check the install log, then retry")),
        );
      } catch {
        // DB 自身异常时尽力收尾，绝不把未处理拒绝丢回 queueMicrotask。
      }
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
      progress_message: localized(loc("已取消", "Cancelled")),
    });
  }

  listJobs(): InstallJob[] {
    return this.store.listInstallJobs(50).map((row) => this.rowToJob(row));
  }

  getJob(id: string): InstallJob {
    const row = this.store.getInstallJob(id);
    if (!row) {
      throw new HttpError(ERROR_CODES.INSTALL_JOB_NOT_FOUND, loc(`安装任务不存在: ${id}`, `Install job doesn't exist: ${id}`), loc("检查任务 id", "Check the job id"));
    }
    return this.rowToJob(row);
  }

  async cancel(id: string): Promise<InstallJob> {
    const current = this.getJob(id);
    if (current.status !== "queued" && current.status !== "running") {
      throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST, loc("任务已结束，无法取消", "The job has already ended and can't be canceled"));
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
      throw new HttpError(ERROR_CODES.SLOT_NOT_FOUND, loc(`槽位不存在: ${harness}/${id}`, `Slot doesn't exist: ${harness}/${id}`), loc("该执行器没有托管槽位", "That executor has no managed slots"));
    }
    const dataDir = this.deps.dataDir;
    const records = readSlots(dataDir, harness);
    const target = records.find((record) => record.id === id);
    if (!target) {
      throw new HttpError(ERROR_CODES.SLOT_NOT_FOUND, loc(localized(loc(`槽位不存在: ${id}`, `Slot not found: ${id}`)), `Slot doesn't exist: ${id}`), loc(localized(loc("检查槽位 id", "Check the slot id")), "Check the slot id"));
    }
    if (target.locked) {
      throw new HttpError(ERROR_CODES.SLOT_IN_USE, localized(loc(`槽位 ${id} 锁定了版本，不能直接删`, `Slot ${id} has its version locked, so it can't be deleted directly`)), localized(loc("先在安装中心解锁", "Unlock it in the install center first")));
    }
    if (this.store.slotInUse(harness, id)) {
      throw new HttpError(ERROR_CODES.SLOT_IN_USE, loc(`槽位正在被会话使用: ${id}`, `The slot is in use by a session: ${id}`), loc("先删除引用该槽位的会话", "Delete the sessions that reference this slot first"));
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

  /** A10 环境诊断（真数据，见 diagnostics.ts）。 */
  async diagnostics(port?: number | null) {
    return environmentDiagnostics(this.registry, {
      dataDir: this.deps.dataDir,
      platform: this.platform,
      ...(this.deps.arch ? { arch: this.deps.arch } : {}),
      ...(this.deps.nodeVersion ? { nodeVersion: this.deps.nodeVersion } : {}),
      nodePath: this.nodePath,
      port: port ?? null,
      ...(this.deps.statfsImpl ? { statfsImpl: this.deps.statfsImpl } : {}),
      now: this.now,
    });
  }

  /** A11 版本锁定。锁定的槽位不参与更新提醒，也不能直接删。 */
  lockSlot(harness: string, id: string, locked: boolean): { locked: boolean } {
    const records = readSlots(this.deps.dataDir, harness);
    const target = records.find((record) => record.id === id);
    if (!target) throw new HttpError(ERROR_CODES.SLOT_NOT_FOUND, localized(loc(`槽位不存在: ${id}`, `Slot not found: ${id}`)), localized(loc("检查槽位 id", "Check the slot id")));
    if (locked) target.locked = true;
    else delete target.locked;
    writeSlots(this.deps.dataDir, harness, records);
    return { locked };
  }

  /**
   * 更新雷达（NEW-018）：只报告，不动手。升级永远是用户的动作——
   * NexusCore 不自动装新版本、不动现有槽位、不擅自升级用户自己装的
   * 那份。真要升级也是装进新槽位（createJob 永远建新槽位，已有槽位
   * id 直接拒绝），旧槽位继续能用；新槽位过装后结构校验和零成本
   * 探针，但 canary 真会话验证归 A19，没接通前这里不冒充已验证。
   */
  async updates(): Promise<InstallUpdate[]> {
    const out: InstallUpdate[] = [];
    for (const entry of CATALOG) {
      if (entry.installer === null || entry.npmPackage === null) continue;
      const records = readSlots(this.deps.dataDir, entry.id);
      const installed = records.map((record) => record.version).filter(Boolean);
      const locked = records.filter((record) => record.locked).map((record) => record.version);
      let latest: string | null = null;
      let note = "";
      try {
        const listed = await this.versions(entry.id);
        latest = listed.dist_tags["latest"] ?? listed.versions[0] ?? null;
      } catch {
        note = localized(loc("注册表没查到（网络问题），更新状态未知", "The registry couldn't be reached (network problem), so the update state is unknown"));
      }
      const updateAvailable =
        latest !== null &&
        installed.length > 0 &&
        !installed.includes(latest) &&
        locked.length < records.length;
      if (note === "") {
        note =
          installed.length === 0
            ? localized(loc("还没装槽位", "No slots installed yet"))
            : locked.length === records.length
              ? localized(loc(`全部槽位都锁定了版本（${locked.join(", ")}），不提醒更新`, `Every slot has its version locked (${locked.join(", ")}), so no update reminders`))
              : updateAvailable
                ? localized(loc(`有新版本 ${latest}。要装也是装进新槽位，现有槽位 ${installed.join(", ")} 原样保留；新槽位没跑过真会话前不算已验证`, `A new version is out: ${latest}. Installing it means a new slot — the existing slots (${installed.join(", ")}) stay exactly as they are, and a new slot doesn't count as verified until it has run a real session`))
                : localized(loc("槽位已经是最新", "Slots are already current"));
      }
      out.push({
        harness_id: entry.id,
        latest,
        installed_versions: installed,
        locked_versions: locked,
        update_available: updateAvailable,
        note,
      });
    }
    return out;
  }

  /**
   * 手选路径（A10/A11）：文件选择器选完落到这里，不用手写 JSON。
   * 校验真做：路径要在、形态要对（可执行文件/安装目录），DSH 和
   * npm 家的目录会登记成槽位（每槽独立托管 home，不碰全局数据）。
   */
  async manualPath(body: { harness: string; path: string; allow_external_home?: boolean | undefined }): Promise<InstallOverview> {
    const entry = catalogEntry(body.harness);
    if (!entry || entry.id === "mock") {
      throw new HttpError(ERROR_CODES.HARNESS_NOT_FOUND, localized(loc(`未知执行器: ${body.harness}`, `Unknown executor: ${body.harness}`)), localized(loc("检查 harness id", "Check the harness id")));
    }
    const target = body.path.trim();
    let stat: ReturnType<typeof statSync> | null = null;
    try {
      stat = statSync(target);
    } catch {
      stat = null;
    }
    if (!stat) {
      throw new HttpError(ERROR_CODES.SLOT_INVALID, localized(loc(`这个路径不存在：${target}`, `That path doesn't exist: ${target}`)), localized(loc("确认路径，或者装好官方版后点复扫", "Check the path, or install the official version and rescan")));
    }
    const dataDir = this.deps.dataDir;
    const writeConfig = (patch: Record<string, unknown>): void => {
      const file = join(dataDir, "harness", entry.id, "config.json");
      let current: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) current = parsed as Record<string, unknown>;
      } catch {
        current = {};
      }
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify({ ...current, ...patch }, null, 2)}\n`, "utf8");
    };

    if (stat.isDirectory()) {
      // Hermes 的 runtime 目录（entry.py）单独认。
      if (entry.id === "hermes" && existsSync(join(target, "entry.py"))) {
        writeConfig({ root: target, exe: undefined });
        return this.overview();
      }
      if (entry.npmPackage === null) {
        throw new HttpError(ERROR_CODES.SLOT_INVALID, localized(loc(`${entry.id} 要选可执行文件，不是目录`, `${entry.id} needs the executable itself, not a directory`)), (entry.manualGuide ? localized(entry.manualGuide.pick) : localized(loc("选可执行文件", "pick the executable"))));
      }
      // npm 家：目录可以是安装前缀、包目录或 node_modules 的父目录。
      const candidates = [target, join(target, "..", ".."), join(target, "..", "..", "..")];
      const root = candidates.find((candidate) => checkNpmPackage(candidate, entry.npmPackage!) !== null);
      if (root === undefined) {
        throw new HttpError(
          ERROR_CODES.SLOT_INVALID,
          localized(loc(`这个目录里没有 ${entry.npmPackage}（找过 node_modules 布局）`, `There's no ${entry.npmPackage} in that directory (the node_modules layouts were checked)`)),
          localized(loc("选安装目录本身，或者直接手选可执行文件", "Pick the install directory itself, or pick the executable directly")),
        );
      }
      const pkg = checkNpmPackage(root, entry.npmPackage)!;
      const records = readSlots(dataDir, entry.id);
      if (records.some((record) => record.root === root)) return this.overview();
      const slotId = allocateSlotIdFor(entry.id, records.map((record) => record.id), pkg.version);
      const home = slotHome(dataDir, entry.id, slotId);
      mkdirSync(home, { recursive: true });
      writeSlots(dataDir, entry.id, [
        ...records,
        {
          id: slotId,
          root,
          home,
          defaultProfile: entry.id === "dsh" ? "headless" : "",
          version: pkg.version,
          source: { kind: "manual", package: entry.npmPackage },
          installedAt: this.now(),
        },
      ]);
      return this.overview();
    }

    if (this.platform !== "win32" && !isExecutableFile(target, this.platform) && !/\.(?:c|m)?js$/i.test(target)) {
      throw new HttpError(ERROR_CODES.SLOT_INVALID, localized(loc(`这个文件没有可执行权限：${target}`, `That file isn't executable: ${target}`)), localized(loc(`先 chmod +x，或者选对的可执行文件`, `chmod +x it first, or pick the right executable`)));
    }
    if (entry.id === "dsh") {
      throw new HttpError(ERROR_CODES.SLOT_INVALID, localized(loc("DSH 要选安装目录（它按槽位跑，每槽独立 home）", "DSH needs its install directory (it runs per slot, each with its own home)")), localized(loc("选含 node_modules/@deepseek-ai/dsh 的目录", "Pick the directory that contains node_modules/@deepseek-ai/dsh")));
    }
    if (entry.id === "mcode" && /\.(?:c|m)?js$/i.test(target)) {
      writeConfig({ root: dirname(target) });
      return this.overview();
    }
    writeConfig(entry.id === "hermes" ? { exe: target, root: undefined } : { exe: target });
    return this.overview();
  }
}

function defaultKillTree(pid: number): Promise<void> {
  return new Promise((resolve) => {
    if (process.platform === "win32") {
      execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => resolve());
      return;
    }
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // 进程可能已经不在。
      }
    }
    resolve();
  });
}
