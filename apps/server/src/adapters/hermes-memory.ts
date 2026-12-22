/**
 * C10：Hermes 原生记忆的受管关闭。
 *
 * Hermes 没有每轮的记忆旗，开关在 HERMES_HOME/config.yaml 的 memory 段
 * （键名和层级来自官方 cli-config.yaml.example，2026-12-20 核过：
 * memory.memory_enabled / memory.user_profile_enabled / memory.nudge_interval）。
 * 所以这家是七家里唯一真要改受管配置文件的——manifest 的备份/回滚
 * 机制主要就是为它准备的。
 *
 * 改法是外科式的：只动 memory 段里这三个键，其余字节原样保留
 * （注释、供应商配置、用户的排版都不碰）。用 YAML 库整表重写会把注释
 * 全吃掉，那种「帮你整理配置」的事不许干。碰到看不懂的形态
 * （流式 `memory: {...}`、锚点）就当场报错让人处理，不猜。
 *
 * config.yaml 可能含供应商 Key。备份落在 NexusCore 数据目录里
 * （目录 0700、文件 0600），和原文件同机同权限级别，不扩大暴露面；
 * manifest 里只有哈希和路径，没有内容。
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ERROR_CODES, NxcError } from "@nexuscore/contracts";
import { atomicWriteText, backupBeforeWrite, type RestoreAction } from "../memory/harness-control.js";
import { loc } from "@nexuscore/contracts";
import { localized } from "../locale.js";

export const HERMES_MEMORY_KEYS = {
  memory_enabled: "false",
  user_profile_enabled: "false",
  nudge_interval: "0",
} as const;

/**
 * chat 通道的工具集：官方示例里列出的工具集减掉 memory 和 session_search。
 * session_search 是绕授权的跨会话入口（S3 §10 点名），memory 工具集
 * 则是原生记忆的写入口。代价写明：示例之外的第三方/新版本工具集
 * 在受管 chat 里不会出现——gateway 通道没有这个旗，那条路的缺口
 * 记在接管状态里，不在这里假装解决。
 */
export const HERMES_MANAGED_TOOLSETS = [
  "web",
  "terminal",
  "file",
  "browser",
  "vision",
  "image_gen",
  "skills",
  "todo",
  "tts",
  "cronjob",
] as const;

export interface HermesMemoryOverlay {
  /** 这次真改了文件吗。已经是关着的就不用重复备份。 */
  changed: boolean;
  path: string;
  originalHash: string | null;
  generatedHash: string;
  restoreAction: RestoreAction;
}

/** 把 memory 段的三个键设成关闭值，返回新文本。看不懂的形态抛错。 */
export function overlayHermesMemoryConfig(text: string): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  let blockStart = -1;
  let blockEnd = lines.length;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (blockStart === -1) {
      if (/^memory:\s*(#.*)?$/.test(line)) blockStart = i;
      else if (/^memory:\s*\S/.test(line)) {
        throw new NxcError(
          ERROR_CODES.CONFIG_INVALID,
          localized(loc("Hermes config.yaml 的 memory 段是流式写法（memory: {...}），受管叠加不敢猜它的结构", "The memory section of Hermes config.yaml uses flow style (memory: {...}), and the managed overlay won't guess at its structure")),
          localized(loc("把 memory 段改成普通缩进块，或者自己把 memory_enabled/user_profile_enabled 设成 false", "Turn the memory section into a normal indented block, or set memory_enabled/user_profile_enabled to false yourself")),
        );
      }
    } else if (/^\S/.test(line) && !line.startsWith("#")) {
      blockEnd = i;
      break;
    }
  }
  if (blockStart === -1) {
    const sep = text === "" || text.endsWith("\n") ? "" : eol;
    const block = [
      "# NexusCore C10：统一记忆接管，原生记忆关闭（回滚见 injection manifest）",
      "memory:",
      ...Object.entries(HERMES_MEMORY_KEYS).map(([k, v]) => `  ${k}: ${v}`),
      "",
    ].join(eol);
    return `${text}${sep}${block}`;
  }
  const remaining = new Map<string, string>(Object.entries(HERMES_MEMORY_KEYS));
  for (let i = blockStart + 1; i < blockEnd; i += 1) {
    const match = /^([ ]{1,4})([A-Za-z_]+):[ ]*([^\r\n]*?)([ ]+#.*)?$/.exec(lines[i]!);
    if (!match) continue;
    const key = match[2]!;
    const wanted = remaining.get(key);
    if (wanted === undefined) continue;
    lines[i] = `${match[1]}${key}: ${wanted}${match[4] ?? ""}`;
    remaining.delete(key);
  }
  if (remaining.size > 0) {
    const insert = [...remaining.entries()].map(([k, v]) => `  ${k}: ${v}`);
    lines.splice(blockStart + 1, 0, ...insert);
  }
  return lines.join(eol);
}

/** 当前 config.yaml 的 memory 开关读数（零成本核验用）。 */
export function readHermesMemorySwitches(home: string): Record<string, string | null> {
  const path = join(home, "config.yaml");
  const out: Record<string, string | null> = {};
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch {
    for (const key of Object.keys(HERMES_MEMORY_KEYS)) out[key] = null;
    return out;
  }
  let inBlock = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^memory:\s*(#.*)?$/.test(line)) {
      inBlock = true;
      continue;
    }
    if (inBlock && /^\S/.test(line) && !line.startsWith("#")) inBlock = false;
    if (!inBlock) continue;
    const match = /^[ ]{1,4}([A-Za-z_]+):[ ]*(.*?)(?:[ ]+#.*)?$/.exec(line);
    if (match && match[1]! in HERMES_MEMORY_KEYS) {
      const value = match[2]!.trim();
      out[match[1]!] = value === "" ? null : value;
    }
  }
  for (const key of Object.keys(HERMES_MEMORY_KEYS)) out[key] ??= null;
  return out;
}

/**
 * 启动前确保原生记忆关着。已经关着就什么都不写（manifest 记 ephemeral）；
 * 要改就先备份再原子写，RestoreAction 交给调用方进 manifest。
 */
export function ensureHermesMemoryOff(dataDir: string, home: string): HermesMemoryOverlay {
  const path = join(home, "config.yaml");
  const original = existsSync(path) ? readFileSync(path, "utf8") : "";
  const next = overlayHermesMemoryConfig(original);
  if (next === original) {
    const generatedHash = createHash("sha256").update(next).digest("hex");
    return {
      changed: false,
      path,
      originalHash: generatedHash,
      generatedHash,
      restoreAction: { kind: "ephemeral", note: "config.yaml 的记忆开关本来就是关着的，这轮没改文件" },
    };
  }
  const backup = backupBeforeWrite(dataDir, "hermes", path, next);
  atomicWriteText(path, next);
  return {
    changed: true,
    path,
    originalHash: backup.originalHash,
    generatedHash: backup.generatedHash,
    restoreAction: backup.action,
  };
}
