/**
 * 行级 YAML 工具（A4）。故意不用真 YAML 解析器，两个理由：
 *
 * 1. mcode 的 config.yaml 要保注释、保未知字段。真解析器读进来再写出去，
 *    注释和格式全没了（CFG-16 骂的就是这个）。行级拼接只动 NexusCore
 *    管的那几个块，文件其余部分逐字保留。
 * 2. 登录探测只许判「provider.<slug>.options.apiKey 这个键在不在、值
 *    非不非空」（BUG-A4-1）。这里的扫描器根本不产出值——条目里只有路径、
 *    行号和一个布尔，想把 Key 顺手带出去都没地方放。
 *
 * 代价是它只认块式映射这一种形态。流式映射、锚点、别名、多行标量会
 * 明确拒绝或判 unknown，不猜。mcode 自己写出来的就是块式，够用；
 * 用户手写成流式的，报错里说清请他改回块式或手动合并。
 */

export interface YamlKeyEntry {
  path: string[];
  line: number;
  indent: number;
  /** 值非空（不是空、null、~、""、''、[]、{}）。值本身不产出。 */
  has_value: boolean;
  /** 这一行带了内联值还是下面挂着块。 */
  inline: boolean;
}

const KEY_LINE = /^([ ]*)([A-Za-z0-9_][A-Za-z0-9_.\-/]*|"[^"]+"|'[^']+'):(?:[ ]+(.*))?$/;

function unquoteKey(raw: string): string {
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    return raw.slice(1, -1);
  }
  return raw;
}

/** 内联值算不算「有值」。注释、null、空引号都不算。 */
function inlineHasValue(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  let value = raw.trim();
  if (value.startsWith("#")) return false;
  // 带引号标量后面同样可能跟尾随注释（如 apiKey: "" # comment）。
  if (value.startsWith('"') || value.startsWith("'")) {
    const quoted = /^("(?:\\.|[^"\\])*"|'[^']*')\s*(?:#.*)?$/.exec(value);
    if (quoted) value = quoted[1]!;
  } else {
    const hash = value.indexOf(" #");
    if (hash >= 0) value = value.slice(0, hash).trim();
  }
  return !["", "null", "Null", "NULL", "~", '""', "''", "[]", "{}"].includes(value);
}

/**
 * 扫出块式映射的全部键路径。列表项（`- `）当不透明内容跳过其子树：
 * 我们关心的路径不在列表里，硬解析只会把缩进栈弄乱。
 */
export function scanYamlKeys(text: string): YamlKeyEntry[] {
  const lines = text.split(/\r?\n/);
  const entries: YamlKeyEntry[] = [];
  const stack: { key: string; indent: number }[] = [];
  let listIndent: number | null = null;
  let blockScalarIndent: number | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.trim() === "") continue;
    if (blockScalarIndent !== null) {
      const scalarIndent = line.length - line.trimStart().length;
      if (scalarIndent > blockScalarIndent) continue;
      blockScalarIndent = null;
    }
    if (line.trim().startsWith("#")) continue;
    if (line.includes("\t")) continue; // tab 缩进的 YAML 本身不合法，不猜
    const indent = line.length - line.trimStart().length;
    if (listIndent !== null) {
      if (indent > listIndent) continue;
      listIndent = null;
    }
    if (line.trimStart().startsWith("- ") || line.trim() === "-") {
      listIndent = indent;
      continue;
    }
    const match = KEY_LINE.exec(line);
    if (match === null) continue;
    const keyIndent = match[1]!.length;
    while (stack.length > 0 && stack[stack.length - 1]!.indent >= keyIndent) stack.pop();
    const key = unquoteKey(match[2]!);
    const path = [...stack.map((item) => item.key), key];
    const inlineRaw = match[3]?.trim();
    entries.push({
      path,
      line: i,
      indent: keyIndent,
      has_value: inlineHasValue(match[3]),
      inline: inlineRaw !== undefined && inlineRaw !== "" && !inlineRaw.startsWith("#"),
    });
    if (inlineRaw !== undefined && /^[|>][-+]?\d*(?:\s+#.*)?$/.test(inlineRaw)) {
      blockScalarIndent = keyIndent;
      continue;
    }
    stack.push({ key, indent: keyIndent });
  }
  return entries;
}

/**
 * BUG-A4-1 的判据，第六阶段拿真二进制纠正过：mcode 自己写的形状是
 * `minimax_api.apiKey`（官方 API Key）和
 * `custom_provider.<slug>.options.apiKey`（自定义供应商）。
 * 旧的 `provider.<slug>` 是 A4 猜的，真 mcode 不认，继续认它只会把
 * 一份跑不了的配置报成已登录。注释行、空值、别的段落里的 apiKey
 * 都不算；扫描器只给布尔，值从头到尾没被取出来过。
 */
export function yamlHasProviderApiKey(text: string): boolean {
  return scanYamlKeys(text).some(
    (entry) =>
      entry.has_value &&
      ((entry.path.length === 2 && entry.path[0] === "minimax_api" && entry.path[1] === "apiKey") ||
        (entry.path.length === 4 &&
          entry.path[0] === "custom_provider" &&
          entry.path[2] === "options" &&
          entry.path[3] === "apiKey")),
  );
}

/** 某个键的块范围 [start, end)：键行 + 缩进更深的行（空行和注释跟随其后内容）。 */
function blockRange(lines: string[], entry: YamlKeyEntry): { start: number; end: number } {
  let end = entry.line + 1;
  let pendingBlank = 0;
  for (let i = entry.line + 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.trim() === "" || line.trim().startsWith("#")) {
      pendingBlank += 1;
      continue;
    }
    const indent = line.length - line.trimStart().length;
    if (indent <= entry.indent) break;
    end = i + 1;
    pendingBlank = 0;
  }
  void pendingBlank;
  return { start: entry.line, end };
}

export class YamlShapeError extends Error {}

function findEntry(entries: YamlKeyEntry[], path: string[]): YamlKeyEntry | undefined {
  return entries.find(
    (entry) => entry.path.length === path.length && entry.path.every((part, i) => part === path[i]),
  );
}

/**
 * 把一个块拼进 YAML：路径存在就整块替换，不存在就挂到父块末尾，
 * 父块也不存在就从缺的那层开始追加到文件末尾。块外一行不动。
 *
 * `blockLines` 是已经按目标缩进排好的行（第一行是键行）。
 */
export function spliceYamlBlock(text: string, path: string[], blockLines: string[]): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text === "" ? [] : text.split(/\r?\n/);
  // 末尾空行先摘掉，最后统一补一个换行，免得拼接时空行越长越多。
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") lines.pop();
  const entries = scanYamlKeys(lines.join("\n"));

  // 路径上任何一层是内联值（流式映射/标量），块式拼接就没法下手。
  for (let depth = 1; depth <= path.length; depth += 1) {
    const entry = findEntry(entries, path.slice(0, depth));
    if (entry?.inline === true && depth < path.length) {
      throw new YamlShapeError(
        `${path.slice(0, depth).join(".")} 是内联写法（流式映射或标量），受管配置只认块式映射。` +
          "请把这一段改成块式，或在漂移处理里选手动合并。",
      );
    }
  }

  for (let depth = 1; depth <= path.length; depth += 1) {
    const entry = findEntry(entries, path.slice(0, depth));
    if (entry !== undefined && entry.indent !== (depth - 1) * 2) {
      throw new YamlShapeError(
        `${entry.path.join(".")} 的缩进是 ${entry.indent} 格，受管配置按每层 2 格生成。` +
          "混着写会把文件写坏，请统一缩进或选手动合并。",
      );
    }
  }

  const existing = findEntry(entries, path);
  if (existing !== undefined) {
    const range = blockRange(lines, existing);
    lines.splice(range.start, range.end - range.start, ...blockLines);
    return `${lines.join(eol)}${eol}`;
  }

  // 找最深的已存在祖先，挂到它块的末尾；缺的中间层一起补。
  for (let depth = path.length - 1; depth >= 1; depth -= 1) {
    const parent = findEntry(entries, path.slice(0, depth));
    if (parent === undefined) continue;
    const missing = path.slice(depth, -1);
    const insert: string[] = [];
    missing.forEach((key, i) => {
      insert.push(`${" ".repeat((depth + i) * 2)}${yamlKey(key)}:`);
    });
    insert.push(...blockLines);
    const range = blockRange(lines, parent);
    lines.splice(range.end, 0, ...insert);
    return `${lines.join(eol)}${eol}`;
  }

  const insert: string[] = [];
  path.slice(0, -1).forEach((key, i) => insert.push(`${" ".repeat(i * 2)}${yamlKey(key)}:`));
  insert.push(...blockLines);
  return `${[...lines, ...insert].join(eol)}${eol}`;
}

/** 顶层标量键：有就换那一行（注释不保——那一行归 NexusCore 管），没有就追加。 */
export function setYamlTopScalar(text: string, key: string, value: string): string {
  return spliceYamlBlock(text, [key], [`${yamlKey(key)}: ${yamlScalar(value)}`]);
}

/** 安全的 YAML 标量：能裸写就裸写，其余走 JSON 双引号（合法的 YAML 子集）。 */
export function yamlScalar(value: string): string {
  if (/^[A-Za-z0-9][A-Za-z0-9_.\-/:@+]*$/.test(value) && !/^(true|false|null|yes|no|on|off)$/i.test(value)) {
    return value;
  }
  return JSON.stringify(value);
}

export function yamlKey(key: string): string {
  return /^[A-Za-z0-9_][A-Za-z0-9_.\-/]*$/.test(key) ? key : JSON.stringify(key);
}

/** 校验：扫描器能认出结构、没有 tab 缩进、顶层键不重复。够拦住我们生成坏文件。 */
export function yamlProblems(text: string): string[] {
  const problems: string[] = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, i) => {
    if (/^\t/.test(line) || /^ +\t/.test(line)) problems.push(`第 ${i + 1} 行用 tab 缩进`);
  });
  const seen = new Set<string>();
  for (const entry of scanYamlKeys(text)) {
    const joined = entry.path.join(".");
    if (seen.has(joined)) problems.push(`键 ${joined} 重复`);
    seen.add(joined);
  }
  return problems;
}
