/**
 * CT3-BE-06：harness 受管注入的控制面工具（docs/CT3_SPEC.md §5/§7/§8、docs/NEXUSMEMORY_SPEC.md §9/§10/§11）。
 *
 * - `composeMemoryInjectionText`：把注入清单拼成要交给 harness 的受管文本；
 * - `readInjectionManifest` / `appendInjectionManifest`：`<dataDir>/memory/injection-manifest.json` 可审计清单。
 *
 * 全部同步，只依赖 node:crypto / node:fs / node:path 与契约类型，不反向依赖 service.ts / store.ts。
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { MemoryInjection } from "@nexuscore/contracts";

/** manifest 最多保留的条目数。 */
const MANIFEST_MAX_ENTRIES = 100;

/** UTF-8 sha256，小写十六进制（64 位）。 */
export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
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

/** 一条注入/隔离审计记录。 */
export interface InjectionManifestEntry {
  adapter: string;
  adapter_version: string | null;
  profile: string | null;
  method: string;
  target_paths: string[];
  original_hash: string | null;
  generated_hash: string;
  injection_sha256: string | null;
  template_sha256: string | null;
  index_sha256: string | null;
  disabled_switches: string[];
  isolation: {
    mechanism: "managed_config_dir" | "managed_home" | "none";
    path: string | null;
    user_global_config_untouched: true;
  };
  global_config_touched: false;
  restore_action: string;
  applied_at: string;
}

/** manifest 文件形状。 */
export interface InjectionManifestFile {
  version: 1;
  entries: InjectionManifestEntry[];
}

/** manifest 绝对路径（固定 `<dataDir>/memory/injection-manifest.json`）。 */
function manifestPath(dataDir: string): string {
  return join(dataDir, "memory", "injection-manifest.json");
}

/** 文件不存在 / 损坏 / 版本不符时回退空清单，绝不抛错。 */
export function readInjectionManifest(dataDir: string): InjectionManifestFile {
  const file = manifestPath(dataDir);
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return { version: 1, entries: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { version: 1, entries: [] };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { version: 1, entries: [] };
  }
  const record = parsed as Record<string, unknown>;
  if (record["version"] !== 1 || !Array.isArray(record["entries"])) {
    return { version: 1, entries: [] };
  }
  return { version: 1, entries: record["entries"] as InjectionManifestEntry[] };
}

/** 追加一条记录（只保留最近 100 条），原子写入，返回 manifest 绝对路径。写失败让异常抛出。 */
export function appendInjectionManifest(dataDir: string, entry: InjectionManifestEntry): string {
  const file = manifestPath(dataDir);
  const current = readInjectionManifest(dataDir);
  const entries = [...current.entries, entry].slice(-MANIFEST_MAX_ENTRIES);
  const next: InjectionManifestFile = { version: 1, entries };
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  renameSync(tmp, file);
  return file;
}
