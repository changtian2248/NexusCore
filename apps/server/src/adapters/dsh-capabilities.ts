import { readdirSync, readFileSync, statSync, type Stats } from "node:fs";
import { join } from "node:path";

/**
 * 从槽位已安装的包里静态读出来的能力。
 * 只读文件，不执行任何 dsh 进程；读失败时 `detected` 为 false。
 */
export interface DshCapabilities {
  detected: boolean;
  /** 读到的 headless 包目录。detected 为 false 时为 null。 */
  headlessDir: string | null;
  flags: {
    json: boolean;
    sessionId: boolean;
    permissionMode: boolean;
    approvalPolicy: boolean;
    addDir: boolean;
  };
  /** json-stream 里观测到的事件 type 字面量。 */
  events: string[];
  usageStyle: "camel" | "snake" | "both" | "unknown";
  headlessEntryFound: boolean;
}

export const EMPTY_CAPABILITIES: DshCapabilities = Object.freeze({
  detected: false,
  headlessDir: null,
  flags: Object.freeze({ json: false, sessionId: false, permissionMode: false, approvalPolicy: false, addDir: false }),
  events: Object.freeze([]) as unknown as string[],
  usageStyle: "unknown",
  headlessEntryFound: false,
});

function emptyCapabilities(headlessDir: string | null = null): DshCapabilities {
  return {
    detected: false,
    headlessDir,
    flags: { json: false, sessionId: false, permissionMode: false, approvalPolicy: false, addDir: false },
    events: [],
    usageStyle: "unknown",
    headlessEntryFound: false,
  };
}

const CAMEL_KEYS = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens", "totalTokens"];
const SNAKE_KEYS = ["input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "reasoning_tokens", "total_tokens"];
const TYPE_RE = /["']type["']\s*:\s*["']([a-z][a-z0-9_]*)["']|type:\s*["']([a-z][a-z0-9_]*)["']/g;

function fileStat(path: string): Stats | null {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** 旗名按独立参数匹配，避免 `--session` 误中 `--session-id`。 */
function hasFlag(text: string, flag: string): boolean {
  const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`${escaped}(?![a-z0-9-])`).test(text);
}

function listJs(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith(".js"))
      .map((name) => join(dir, name));
  } catch {
    return [];
  }
}

/**
 * 从槽位 root 找到 `@deepseek-ai/dsh-headless` 包目录。
 * 覆盖三种常见布局：root 是安装前缀、root 本身就是 dsh 包、root 本身就是 headless 包。
 */
export function findHeadlessDir(rootDir: string): string | null {
  const candidates = [
    join(rootDir, "node_modules", "@deepseek-ai", "dsh-headless"),
    join(rootDir, "node_modules", "@deepseek-ai", "dsh", "node_modules", "@deepseek-ai", "dsh-headless"),
    join(rootDir, "..", "dsh-headless"),
  ];
  for (const dir of candidates) {
    if (isHeadlessPackage(dir)) return dir;
  }
  if (isHeadlessPackage(rootDir)) return rootDir;
  return null;
}

function isHeadlessPackage(dir: string): boolean {
  const text = readText(join(dir, "package.json"));
  if (text === null) return false;
  try {
    const parsed = JSON.parse(text) as unknown;
    return (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      (parsed as Record<string, unknown>)["name"] === "@deepseek-ai/dsh-headless"
    );
  } catch {
    return false;
  }
}

function usageStyleOf(text: string): DshCapabilities["usageStyle"] {
  const camel = CAMEL_KEYS.some((key) => text.includes(key));
  const snake = SNAKE_KEYS.some((key) => text.includes(key));
  if (camel && snake) return "both";
  if (camel) return "camel";
  if (snake) return "snake";
  return "unknown";
}

function eventTypesOf(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(TYPE_RE)) {
    const type = match[1] ?? match[2];
    if (type) found.add(type);
  }
  return [...found].sort();
}

/** 读槽位里的 headless 包。任何读写失败都返回 `detected:false`，不抛错。 */
export function detectDshCapabilities(rootDir: string): DshCapabilities {
  try {
    const headlessDir = findHeadlessDir(rootDir);
    if (headlessDir === null) return emptyCapabilities();
    const libDir = join(headlessDir, "lib");
    const startupText = readText(join(libDir, "startup.js"));
    // A10：startup.js 缺失时以前照样报 detected:true 且全部旗为 false，
    // 好槽位会被误判成「不支持 --json」直接跳过。读不到旗表就老实报
    // 没读到，调用方按版本号保守推断。
    if (startupText === null) return emptyCapabilities(headlessDir);
    const startup = startupText;
    const files = listJs(libDir);
    // 事件字面量扫整个 lib：`error` 写在 index.js / startup.js，其余在 json-stream-*.js。
    const scanned = files.map((file) => readText(file) ?? "").join("\n");
    return {
      detected: true,
      headlessDir,
      flags: {
        json: hasFlag(startup, "--json"),
        sessionId: hasFlag(startup, "--session-id"),
        permissionMode: hasFlag(startup, "--permission-mode"),
        approvalPolicy: hasFlag(startup, "--approval-policy"),
        addDir: hasFlag(startup, "--add-dir"),
      },
      events: eventTypesOf(scanned),
      usageStyle: usageStyleOf(scanned),
      headlessEntryFound: fileStat(join(libDir, "index.js"))?.isFile() === true,
    };
  } catch {
    return emptyCapabilities();
  }
}
