import { loc } from "@nexuscore/contracts";
import { localized } from "../../locale.js";
/**
 * 跨平台入口探测（A10）。七家共用一份，适配器只声明自己叫什么、官方装在哪。
 *
 * 以前每家自己拼路径，清一色 Windows 形态：PATH 里放可执行的 `claude`、
 * `codex`、`agy`，Ubuntu 上三家全报未安装，文案还在说「未找到 agy.exe」。
 * 这里的规矩：
 *
 * - 形态按平台。Windows 找 `.exe/.cmd/.bat`（大小写不敏感），Linux/macOS
 *   找无扩展名文件并查可执行位——没 +x 的同名文件不是安装，认了它只会把
 *   失败推迟到发消息时。严格同名：`claude-haha` 永远不是 `claude`。
 * - 只 stat 和读静态文件，绝不执行被探测的程序。版本从 package.json /
 *   pyproject.toml 读，读不到就明说版本未知。
 * - npm 全局布局按真实形态拼。POSIX 是 `<prefix>/lib/node_modules`，
 *   Windows 是 `<prefix>/node_modules`；前缀不光靠环境变量猜，还从 PATH
 *   目录反推（PATH 里有 `<prefix>/bin`，包就在它旁边），nvm / volta /
 *   ~/.npm-global 这类布局因此不用逐个点名。
 * - 探测结果带来源和理由。适配器按「受管槽位 → 用户显式配置 → PATH →
 *   官方默认位置」组装（槽位和配置的先后沿用各家既有语义：会话指定槽位
 *   时只用该槽位，显式配置写错时不悄悄回退到别的安装）。
 */

import { readFileSync, readdirSync, realpathSync, statSync, type Stats } from "node:fs";
import { delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";

export function fileStatOf(path: string): Stats | null {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

export function isFile(path: string): boolean {
  return fileStatOf(path)?.isFile() === true;
}

/**
 * 文件能不能直接执行。POSIX 查可执行位；Windows 没有这个位，按扩展名判。
 * 注入平台做跨平台测试时，POSIX 分支查的是宿主文件系统的位——CI 的
 * Windows 上跑 linux 分支时位恒为 0o666 一类，所以测试要按宿主分开写，
 * 别在 Windows 上断言可执行位。
 */
export function isExecutableFile(path: string, platform: NodeJS.Platform): boolean {
  const stat = fileStatOf(path);
  if (stat?.isFile() !== true) return false;
  if (platform === "win32") return /\.(exe|cmd|bat|com)$/i.test(path);
  return (stat.mode & 0o111) !== 0;
}

/** 一个命令名在该平台上的全部文件名形态，按优先序。 */
export function executableNames(base: string, platform: NodeJS.Platform): string[] {
  return platform === "win32" ? [`${base}.exe`, `${base}.cmd`, `${base}.bat`] : [base];
}

/**
 * 目录里找严格同名的可执行文件。Windows 大小写不敏感（`Claude.CMD` 算），
 * POSIX 严格区分。`requireExecutable` 关掉时只要求是文件——显式配置的
 * 路径用那条，自动发现必须查可执行位。
 */
export function findNamedExecutable(
  dir: string,
  base: string,
  platform: NodeJS.Platform,
  requireExecutable = true,
): string | null {
  const names = executableNames(base, platform);
  if (platform !== "win32") {
    const full = join(dir, base);
    return (requireExecutable ? isExecutableFile(full, platform) : isFile(full)) ? full : null;
  }
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return null;
  }
  for (const name of names) {
    const hit = entries.find((entry) => entry.toLowerCase() === name.toLowerCase());
    if (hit === undefined) continue;
    const full = join(dir, hit);
    if (isFile(full)) return full;
  }
  return null;
}

/**
 * 在 PATH 上找命令。分隔符用宿主的：真实 Windows 的 PATH 是 `;`、POSIX
 * 是 `:`，Node 的 delimiter 本来就对；注入平台模拟时宿主分隔符才能让
 * 测试在两边都成立。
 */
export function findOnPath(
  bases: readonly string[],
  pathValue: string,
  platform: NodeJS.Platform,
): string | null {
  for (const dir of pathValue.split(delimiter)) {
    if (dir.trim() === "") continue;
    for (const base of bases) {
      const found = findNamedExecutable(dir, base, platform);
      if (found) return found;
    }
  }
  return null;
}

/** PATH 目录清单（去空、去重）。 */
export function pathDirs(pathValue: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const dir of pathValue.split(delimiter)) {
    const trimmed = dir.trim();
    if (trimmed === "" || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * npm 全局 `node_modules` 的候选目录。
 *
 * 1. `NPM_CONFIG_PREFIX` 显式前缀；
 * 2. Windows 的 `%APPDATA%\npm`；
 * 3. 从 PATH 反推：POSIX 上 `<prefix>/bin` 在 PATH 里，包在
 *    `<prefix>/lib/node_modules`；Windows 上 PATH 里直接是前缀本身，
 *    包在 `<prefix>/node_modules`。两种都试，stat 不到自然落空。
 */
export function npmGlobalModulesDirs(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const out: string[] = [];
  const push = (dir: string): void => {
    if (!out.includes(dir)) out.push(dir);
  };
  const prefix = env["NPM_CONFIG_PREFIX"] ?? env["npm_config_prefix"];
  if (typeof prefix === "string" && prefix.trim() !== "") {
    push(platform === "win32" ? join(prefix, "node_modules") : join(prefix, "lib", "node_modules"));
    push(join(prefix, "node_modules"));
    push(join(prefix, "lib", "node_modules"));
  }
  const appData = env["APPDATA"];
  if (platform === "win32" && typeof appData === "string" && appData.trim() !== "") {
    push(join(appData, "npm", "node_modules"));
  }
  for (const dir of pathDirs(env["PATH"] ?? "")) {
    if (platform === "win32") {
      push(join(dir, "node_modules"));
    } else {
      push(join(dirname(dir), "lib", "node_modules"));
    }
  }
  return out;
}

/** 在 npm 全局候选里找一个包目录（package.json 在才算）。 */
export function findNpmGlobalPackage(
  pkgName: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | null {
  for (const modules of npmGlobalModulesDirs(env, platform)) {
    const dir = join(modules, ...pkgName.split("/"));
    if (isFile(join(dir, "package.json"))) return dir;
  }
  return null;
}

export interface StaticVersion {
  version: string;
  /** 从哪个文件读的，给 detection.version_source。 */
  source: string;
}

function readJsonRecord(path: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** package.json 的版本。给了期望包名就必须对上，防把邻居包的版本安到这家头上。 */
export function packageVersion(pkgDir: string, expectedName?: string): StaticVersion | null {
  const file = join(pkgDir, "package.json");
  const record = readJsonRecord(file);
  if (!record) return null;
  if (expectedName !== undefined && record["name"] !== expectedName) return null;
  const version = record["version"];
  return typeof version === "string" && version.trim() !== ""
    ? { version: version.trim(), source: file }
    : null;
}

/**
 * 入口附近的静态版本：先跟符号链接走到真文件（npm 全局 bin 在 POSIX 上是
 * 指向包内入口的链接），再逐层往上找名字对得上的 package.json。
 * PATH 上的原生二进制（官方安装脚本那种）附近没有 package.json，
 * 那就返回 null，界面明说版本未知。
 */
export function versionNearExecutable(exe: string, expectedName: string): StaticVersion | null {
  let real = exe;
  try {
    real = realpathSync(exe);
  } catch {
    // 链接坏了就按原路径找，找不到自然是 null。
  }
  let dir = dirname(real);
  for (let depth = 0; depth < 6; depth += 1) {
    const found = packageVersion(dir, expectedName);
    if (found) return found;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  // Windows 的 .cmd shim 和包是兄弟关系：<prefix>/claude.cmd 旁边是
  // <prefix>/node_modules/@anthropic-ai/claude-code。
  const sibling = packageVersion(join(dirname(exe), "node_modules", ...expectedName.split("/")), expectedName);
  if (sibling) return sibling;
  return packageVersion(
    join(dirname(dirname(exe)), "lib", "node_modules", ...expectedName.split("/")),
    expectedName,
  );
}

/** pyproject.toml 里 [project] 的 name/version。只认简单的键值行，不引 TOML 解析器。 */
export function pyprojectVersion(root: string, expectedName?: string): StaticVersion | null {
  const file = join(root, "pyproject.toml");
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  // 只看 [project] 段，免得把依赖的 version 读成自己的。
  const section = /\[project\]([\s\S]*?)(?:\n\[|$)/.exec(text)?.[1] ?? text;
  const name = /^name\s*=\s*"([^"]+)"/m.exec(section)?.[1];
  if (expectedName !== undefined && name !== expectedName) return null;
  const version = /^version\s*=\s*"([^"]+)"/m.exec(section)?.[1];
  return version ? { version, source: file } : null;
}

/* ── 受保护路径（S1A-6）────────────────────────────────────────────────── */

/**
 * 各家在用户 home 下的真实数据目录。配置把受管数据指回这里，等于
 * NexusCore 和用户自己的 CLI 抢同一份会话与凭据——默认拒绝，
 * 用户显式同意（allow_external_home）才放行，并且持续标注外部目录。
 */
export const PROTECTED_HOME_DIRS: readonly string[] = [
  ".claude",
  ".codex",
  ".gemini",
  ".hermes",
  ".minimax",
  ".dsh",
  ".config/cc-haha",
  ".local/share/cc-haha-cli",
];

function isInside(parent: string, target: string): boolean {
  const rel = relative(resolve(parent), resolve(target));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export interface HomePathVerdict {
  kind: "managed" | "external" | "protected";
  detail: string;
}

/**
 * 一个数据目录落在什么地界。托管目录内最干净；托管外但不是真实用户
 * 目录的算外部（手动槽位常见，标注即可）；指回 `~/.minimax` 这类真实
 * 目录是 protected，调用方默认要拒绝。
 */
export function classifyHomePath(target: string, dataDir: string, homeDir: string): HomePathVerdict {
  if (isInside(dataDir, target)) return { kind: "managed", detail: localized(loc("在 NexusCore 托管目录内", " is inside NexusCore's managed directory")) };
  for (const dir of PROTECTED_HOME_DIRS) {
    const real = join(homeDir, ...dir.split("/"));
    if (isInside(real, target)) {
      return { kind: "protected", detail: localized(loc(`指回了真实用户目录 ${real}`, ` points back at the real user directory ${real}`)) };
    }
  }
  return { kind: "external", detail: localized(loc("在托管目录之外（手动指定的外部目录）", " is outside the managed directory (an external directory you picked by hand)")) };
}

/**
 * 探测用的环境。注入了 envPath 就说明调用方要隔离（测试），这时不许再从
 * 宿主环境漏进 APPDATA / NPM_CONFIG_PREFIX 把真机上的全局安装探出来。
 */
export function detectionEnv(
  env: NodeJS.ProcessEnv | undefined,
  envPath: string | undefined,
): NodeJS.ProcessEnv {
  if (envPath !== undefined) {
    const clean: NodeJS.ProcessEnv = {};
    const isolateHost = env === undefined;
    for (const [k, v] of Object.entries(env ?? process.env)) {
      const upper = k.toUpperCase();
      if (upper === "PATH") continue;
      if (isolateHost && (upper === "APPDATA" || upper === "NPM_CONFIG_PREFIX")) continue;
      clean[k] = v;
    }
    clean["PATH"] = envPath;
    return clean;
  }
  const source = env ?? process.env;
  // {...process.env} 在 Windows 上保留宿主拼写 Path，普通对象上
  // env["PATH"] 就是 undefined，探测会当 PATH 是空的——工具明明在
  // PATH 上却报未安装。没规范键时把任意大小写的补到 PATH 上。
  if (source["PATH"] !== undefined) return source;
  const actual = Object.keys(source).find((key) => key.toUpperCase() === "PATH");
  return actual === undefined ? source : { ...source, PATH: source[actual] };
}
