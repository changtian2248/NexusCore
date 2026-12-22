/**
 * CT3-BE-06 + C10：harness 受管注入的控制面工具（S3 §11）。
 *
 * - `composeMemoryInjectionText`：把注入清单拼成要交给 harness 的受管文本；
 * - manifest：每家每次受管启动都写一条，带 session_id、真哈希、可执行的
 *   回滚操作。C10 之前它只是两家的审计小纸条（只留 100 条、哈希恒 null、
 *   `global_config_touched` 类型上写死 false、`restore_action` 是一句中文），
 *   现在它是回滚机制本体：改了受管配置的家（Hermes）靠它把原文件找回来，
 *   而且回滚前先比对当前哈希，用户后来的修改不许被回滚盖掉。
 *
 * 全部同步，只依赖 node 内置与契约类型，不反向依赖 service.ts / store.ts。
 */
import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { MemoryInjection } from "@nexuscore/contracts";

/** UTF-8 sha256，小写十六进制（64 位）。 */
export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** 文件内容的 sha256；文件不存在返回 null（那本身就是事实，别编哈希）。 */
export function fileSha256(path: string): string | null {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return null;
  }
}

/**
 * 注入文本 = 指令模板 + （仅在 memory_enabled 且索引非空时）`## NexusMemory 索引` + index_text。
 * 两者皆空（或完全关闭）时返回 ""，调用方据此不追加任何 prompt 前缀 / developerInstructions。
 */
export function composeMemoryInjectionText(injection: MemoryInjection): string {
  const parts: string[] = [];
  const template = injection.instruction_template.trim();
  if (template !== "") parts.push(template);
  // memory_enabled=false 时绝不拼索引（reviewer / 完全关闭路径）。
  if (injection.memory_enabled && injection.index_text.trim() !== "") {
    parts.push(`## NexusMemory 索引\n${injection.index_text.trim()}`);
  }
  return parts.join("\n\n");
}

/**
 * C10：可执行的恢复操作，不再是一句中文。
 * - `ephemeral`：只有启动参数/临时文件，进程结束就没了，无可回滚；
 * - `restore_file`：我们改过一个真文件，原内容备份在 backup_path；
 * - `delete_file`：文件是我们新建的，回滚就是删掉；
 * - `manual`：机器回滚不了的，写清人要做什么（不许拿它当默认偷懒）。
 */
export type RestoreAction =
  | { kind: "ephemeral"; note: string }
  | {
      kind: "restore_file";
      path: string;
      backup_path: string;
      original_hash: string;
      generated_hash: string;
    }
  | { kind: "delete_file"; path: string; generated_hash: string }
  | { kind: "manual"; note: string };

/** 一条注入/隔离记录。v2 起带 session_id 和真回滚信息。 */
export interface InjectionManifestEntry {
  /** 条目自己的 id，回滚按它找。旧 v1 条目读出来时补一个确定性的。 */
  id: string;
  adapter: string;
  adapter_version: string | null;
  profile: string | null;
  session_id: string | null;
  method: string;
  target_paths: string[];
  /** 被改文件的原哈希；没改真文件（纯启动参数）就是 null，不编。 */
  original_hash: string | null;
  generated_hash: string;
  injection_sha256: string | null;
  template_sha256: string | null;
  index_sha256: string | null;
  disabled_switches: string[];
  isolation: {
    mechanism: "managed_config_dir" | "managed_home" | "none";
    path: string | null;
    user_global_config_untouched: boolean;
  };
  /** 真布尔。改了用户全局配置就写 true，类型不许替代码撒谎。 */
  global_config_touched: boolean;
  restore_action: RestoreAction;
  applied_at: string;
  /** 回滚过的话记在这里；同一条不重复回滚。 */
  rolled_back_at?: string | null;
}

export interface InjectionManifestFile {
  version: 2;
  entries: InjectionManifestEntry[];
}

function manifestPath(dataDir: string): string {
  return join(dataDir, "memory", "injection-manifest.json");
}
function manifestLogPath(dataDir: string): string {
  return join(dataDir, "memory", "injection-manifest.jsonl");
}

/** v1 条目升级：中文 restore_action 变成 manual，老实标它机器回滚不了。 */
function upgradeEntry(raw: Record<string, unknown>, index: number): InjectionManifestEntry {
  const restore = raw["restore_action"];
  const entry = raw as unknown as InjectionManifestEntry;
  return {
    ...entry,
    id: typeof raw["id"] === "string" && raw["id"] !== "" ? raw["id"] : `v1-${index}-${String(raw["applied_at"] ?? "")}`,
    session_id: typeof raw["session_id"] === "string" ? raw["session_id"] : null,
    global_config_touched: raw["global_config_touched"] === true,
    restore_action:
      restore !== null && typeof restore === "object"
        ? (restore as RestoreAction)
        : {
            kind: "ephemeral",
            note: `v1 记录（原文：${String(restore ?? "无")}）。v1 只记临时参数，没改过真文件，无可回滚。`,
          },
    rolled_back_at: typeof raw["rolled_back_at"] === "string" ? raw["rolled_back_at"] : null,
  };
}

/**
 * 读全部 manifest 条目：新条目在 JSONL 里只追加（不再「只留最近 100 条」，
 * 审计记录被自己截断等于没有审计），旧 JSON 文件还认，读的时候合并。
 * 损坏的行跳过并继续——一行坏了不该让整个回滚能力消失。
 */
export function readInjectionManifest(dataDir: string): InjectionManifestFile {
  const entries: InjectionManifestEntry[] = [];
  try {
    const parsed = JSON.parse(readFileSync(manifestPath(dataDir), "utf8")) as Record<string, unknown>;
    if (Array.isArray(parsed["entries"])) {
      parsed["entries"].forEach((e, i) => {
        if (e !== null && typeof e === "object") entries.push(upgradeEntry(e as Record<string, unknown>, i));
      });
    }
  } catch {
    // 没旧文件或旧文件损坏：JSONL 才是现在的事实源，继续。
  }
  try {
    const lines = readFileSync(manifestLogPath(dataDir), "utf8").split("\n");
    lines.forEach((line, i) => {
      if (line.trim() === "") return;
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        // 回滚标记是单独一行事件，读的时候叠到对应条目上。
        if (parsed["event"] === "rolled_back" && typeof parsed["id"] === "string") {
          const target = entries.find((e) => e.id === parsed["id"]);
          if (target) target.rolled_back_at = String(parsed["at"] ?? "");
          return;
        }
        entries.push(upgradeEntry(parsed, i));
      } catch {
        // 坏行跳过。
      }
    });
  } catch {
    // 还没写过。
  }
  return { version: 2, entries };
}

/**
 * 追加一条记录（JSONL 只追加，不截断）。写失败让异常抛出——
 * 调用方要么让轮次失败，要么发可见警告，不许静默吞（C10 已知 Bug）。
 */
export function appendInjectionManifest(dataDir: string, entry: InjectionManifestEntry): string {
  const file = manifestLogPath(dataDir);
  mkdirSync(dirname(file), { recursive: true });
  const full: InjectionManifestEntry = {
    ...entry,
    id: entry.id !== "" ? entry.id : randomUUID(),
    rolled_back_at: entry.rolled_back_at ?? null,
  };
  appendFileSync(file, `${JSON.stringify(full)}\n`, "utf8");
  return file;
}

/** 适配器组装条目时的公共部分，免得七家各抄一份哈希逻辑再抄错。 */
export function manifestBase(input: {
  adapter: string;
  adapterVersion?: string | null;
  profile?: string | null;
  sessionId: string | null;
  method: string;
  injection: MemoryInjection | null;
  injectionText: string;
  disabledSwitches: string[];
  isolation: InjectionManifestEntry["isolation"];
}): Omit<
  InjectionManifestEntry,
  "target_paths" | "original_hash" | "generated_hash" | "global_config_touched" | "restore_action"
> {
  const injection = input.injection;
  return {
    id: randomUUID(),
    adapter: input.adapter,
    adapter_version: input.adapterVersion ?? null,
    profile: input.profile ?? null,
    session_id: input.sessionId,
    method: input.method,
    injection_sha256: input.injectionText === "" ? null : sha256Hex(input.injectionText),
    template_sha256:
      injection === null || injection.instruction_template === ""
        ? null
        : sha256Hex(injection.instruction_template),
    index_sha256:
      injection === null || injection.index_text === "" ? null : sha256Hex(injection.index_text),
    disabled_switches: input.disabledSwitches,
    isolation: input.isolation,
    applied_at: new Date().toISOString(),
    rolled_back_at: null,
  };
}

/**
 * 改真文件之前先备份非敏感原内容。备份落在数据目录里、按内容哈希命名，
 * 同一份原内容不重复存。返回的 RestoreAction 直接进 manifest。
 *
 * 调用方负责确认文件里没有凭据——这里不做内容扫描，改 Hermes config.yaml
 * 那种可能带 apiKey 的文件时，适配器必须先判断（见 hermes.ts 的说明：
 * 备份目录 0700、文件 0600，且只在用户自己的数据目录里）。
 */
export function backupBeforeWrite(
  dataDir: string,
  adapter: string,
  path: string,
  nextContent: string,
): { action: RestoreAction; originalHash: string | null; generatedHash: string } {
  const generatedHash = sha256Hex(nextContent);
  const originalHash = fileSha256(path);
  if (originalHash === null) {
    if (existsSync(path)) {
      return {
        action: { kind: "manual", note: `${path} 已存在但当前不可读，无法自动生成回滚备份，请人工检查权限后再恢复` },
        originalHash: null,
        generatedHash,
      };
    }
    return { action: { kind: "delete_file", path, generated_hash: generatedHash }, originalHash, generatedHash };
  }
  const dir = join(dataDir, "memory", "config-backups", adapter);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const backupPath = join(dir, `${originalHash}.bak`);
  if (!existsSync(backupPath)) {
    const tmp = `${backupPath}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, readFileSync(path), { mode: 0o600 });
      renameSync(tmp, backupPath);
    } catch (error) {
      try { rmSync(tmp, { force: true }); } catch { /* 忽略清理失败 */ }
      throw error;
    }
  }
  return {
    action: {
      kind: "restore_file",
      path,
      backup_path: backupPath,
      original_hash: originalHash,
      generated_hash: generatedHash,
    },
    originalHash,
    generatedHash,
  };
}

/** 原子写文本文件（同目录临时文件 + rename），保留原文件权限的大意。 */
export function atomicWriteText(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${randomUUID()}.tmp`;
  let mode = 0o600;
  try {
    mode = statSync(path).mode & 0o777;
  } catch {
    // 新文件用 0600，受管配置没理由更宽。
  }
  try {
    writeFileSync(tmp, content, { encoding: "utf8", mode });
    renameSync(tmp, path);
  } catch (error) {
    try { rmSync(tmp, { force: true }); } catch { /* 忽略清理失败 */ }
    throw error;
  }
}

export interface RollbackResult {
  id: string;
  status: "rolled_back" | "already" | "ephemeral" | "conflict" | "missing_backup" | "manual";
  detail: string;
}

/**
 * 回滚一条 manifest。三方判断（S3 §11）：
 * 当前哈希 == 我们生成时的哈希 → 没人动过，放心恢复；
 * 当前哈希 == 原哈希 → 已经是原样了；
 * 别的 → 用户后来改过，默认拒绝覆盖，把冲突说清（force 才盖，
 * 而且盖之前把用户版本也备份一份，回滚本身不该毁数据）。
 * 不恢复已轮换凭据这条靠调用方：备份里若含凭据，回滚是用户显式操作，
 * 结果文案会提醒。
 */
export function rollbackInjection(
  dataDir: string,
  entryId: string,
  options: { force?: boolean } = {},
): RollbackResult {
  const { entries } = readInjectionManifest(dataDir);
  const entry = entries.find((e) => e.id === entryId);
  if (!entry) return { id: entryId, status: "missing_backup", detail: "manifest 里没有这条记录" };
  if (entry.rolled_back_at) {
    return { id: entryId, status: "already", detail: `已在 ${entry.rolled_back_at} 回滚过` };
  }
  const action = entry.restore_action;
  const mark = (): void => {
    appendFileSync(
      manifestLogPath(dataDir),
      `${JSON.stringify({ event: "rolled_back", id: entryId, at: new Date().toISOString() })}\n`,
      "utf8",
    );
  };
  if (action.kind === "ephemeral") {
    return { id: entryId, status: "ephemeral", detail: `无可回滚：${action.note}` };
  }
  if (action.kind === "manual") {
    return { id: entryId, status: "manual", detail: action.note };
  }
  const current = fileSha256(action.path);
  if (action.kind === "delete_file") {
    if (current === null) {
      if (existsSync(action.path)) {
        return {
          id: entryId,
          status: "conflict",
          detail: `${action.path} 仍存在但当前不可读，无法核对哈希，已跳过自动删除`,
        };
      }
      mark();
      return { id: entryId, status: "already", detail: "文件已经不在了" };
    }
    if (current !== action.generated_hash && options.force !== true) {
      return {
        id: entryId,
        status: "conflict",
        detail: `${action.path} 在注入后被改过（哈希对不上），默认不删。确认要删就带 force 再来。`,
      };
    }
    if (current !== action.generated_hash) backupBeforeWrite(dataDir, entry.adapter, action.path, "");
    rmSync(action.path, { force: true });
    mark();
    return { id: entryId, status: "rolled_back", detail: `已删除我们新建的 ${action.path}` };
  }
  // restore_file
  if (current === action.original_hash) {
    mark();
    return { id: entryId, status: "already", detail: "文件已经是注入前的样子" };
  }
  if (!existsSync(action.backup_path)) {
    return { id: entryId, status: "missing_backup", detail: `备份不见了：${action.backup_path}` };
  }
  if (current !== null && current !== action.generated_hash && options.force !== true) {
    return {
      id: entryId,
      status: "conflict",
      detail: `${action.path} 在注入后被改过，默认不覆盖你的修改。确认要用备份盖回去就带 force，当前版本会先另存一份。`,
    };
  }
  if (current !== null && current !== action.generated_hash) {
    backupBeforeWrite(dataDir, entry.adapter, action.path, "");
  }
  const original = readFileSync(action.backup_path, "utf8");
  atomicWriteText(action.path, original);
  mark();
  return {
    id: entryId,
    status: "rolled_back",
    detail: `已把 ${action.path} 恢复到注入前。若原文件里有后来轮换过的凭据，恢复回来的是旧值，自己确认一下。`,
  };
}

/**
 * 写 manifest，失败返回一句给用户看的警告而不是静默吞掉（C10 已知 Bug：
 * Codex 以前 catch 里什么都不做）。轮次本身不因审计写失败而死——
 * 记忆开关已经带上了，杀轮次只会让用户莫名其妙；但他必须看见。
 */
export function recordInjection(
  dataDir: string,
  entry: InjectionManifestEntry,
): { warning: string | null } {
  try {
    appendInjectionManifest(dataDir, entry);
    return { warning: null };
  } catch (error) {
    const message = error instanceof Error ? error.message : "未知错误";
    return {
      warning: `这轮的记忆注入记录（manifest）没写进去：${message}。开关照常带了，但这轮没有可审计/可回滚的记录，检查数据目录是否可写。`,
    };
  }
}

/** manifest 警告的事件形状，七家共用。 */
export function manifestWarningEvent(warning: string): {
  type: "adapter.warning";
  data: { code: string; message: string };
} {
  return { type: "adapter.warning", data: { code: "MEMORY_MANIFEST_WRITE_FAILED", message: warning } };
}
