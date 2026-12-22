/**
 * Node engines 范围判断（A10/A11 共用一份）。
 *
 * 为什么要自己写：打包脚本、安装预检、环境诊断三处都要回答同一个问题——
 * 「这个 bundled node 跑不跑得了这个槽位」。以前三处都没真判过：打包只验
 * 主版本 ≥24，于是 node 24.15 跑不了要 `^24.22.3` 的 dsh 0.3、node 27
 * 跑不了要 `<27` 的 mcode，开发机恰好满足交集就永远暴露不出来。
 *
 * 支持 npm engines 里实际出现的写法：`||` 分支、空格与（AND）、
 * `>= <= > < =`、`^`、`~`、裸版本、`24.x` / `24` 这类部分版本、`*`。
 * 认不出的写法返回 `ok: null`（未知），不猜——未知在界面上要和
 * 「不兼容」长得不一样。
 */
import { loc, type LocalizedText } from "./i18n.js";

export interface EnginesVerdict {
  /** true 满足，false 不满足，null 范围认不出或没声明。 */
  ok: boolean | null;
  /** 给人看的一句话，双版；服务端出门时解析，打包脚本取中文。 */
  detail: LocalizedText;
}

type Triple = [number, number, number];

function parseTriple(raw: string): { parts: Triple; given: number } | null {
  const cleaned = raw.trim().replace(/^v/, "");
  const match = /^(\d+)(?:\.(\d+|x|X|\*))?(?:\.(\d+|x|X|\*))?(?:[-+].*)?$/.exec(cleaned);
  if (!match) return null;
  const seg = (value: string | undefined): number | null =>
    value === undefined || value === "x" || value === "X" || value === "*" ? null : Number(value);
  const major = Number(match[1]);
  const minor = seg(match[2]);
  const patch = seg(match[3]);
  const given = minor === null ? 1 : patch === null ? 2 : 3;
  return { parts: [major, minor ?? 0, patch ?? 0], given };
}

function compare(a: Triple, b: Triple): number {
  for (let i = 0; i < 3; i += 1) {
    if (a[i]! !== b[i]!) return a[i]! < b[i]! ? -1 : 1;
  }
  return 0;
}

/** 一个比较式。返回 null 表示这条写法认不出。 */
function satisfiesOne(version: Triple, token: string): boolean | null {
  const trimmed = token.trim();
  if (trimmed === "" || trimmed === "*" || trimmed === "x" || trimmed === "X" || trimmed === "latest") return true;
  const match = /^(\^|~|>=|<=|>|<|=)?\s*(.+)$/.exec(trimmed);
  if (!match) return null;
  const op = match[1] ?? "";
  const parsed = parseTriple(match[2]!);
  if (!parsed) return null;
  const { parts, given } = parsed;
  const cmp = compare(version, parts);
  switch (op) {
    case ">=":
      return cmp >= 0;
    case "<=":
      // npm 语义：<=24 等于 <25.0.0，<=24.2 等于 <24.3.0。
      if (given === 1) return compare(version, [parts[0] + 1, 0, 0]) < 0;
      if (given === 2) return compare(version, [parts[0], parts[1] + 1, 0]) < 0;
      return cmp <= 0;
    case ">":
      if (given === 1) return compare(version, [parts[0] + 1, 0, 0]) >= 0;
      if (given === 2) return compare(version, [parts[0], parts[1] + 1, 0]) >= 0;
      return cmp > 0;
    case "<":
      return cmp < 0;
    case "^": {
      // ^24.22.3 = >=24.22.3 <25；^0 = >=0 <1；^0.0 = >=0.0 <0.1；^0.2.3 = >=0.2.3 <0.3；^0.0.3 = 恰好 0.0.3。
      if (cmp < 0) return false;
      if (parts[0] > 0 || given === 1) return version[0] === parts[0];
      if (parts[1] > 0 || given === 2) return version[0] === 0 && version[1] === parts[1];
      return compare(version, parts) === 0;
    }
    case "~": {
      if (cmp < 0) return false;
      if (given === 1) return version[0] === parts[0];
      return version[0] === parts[0] && version[1] === parts[1];
    }
    default: {
      // 裸版本 / = ：给几段就锁几段（24 = 24.x，24.2 = 24.2.x）。
      if (given === 1) return version[0] === parts[0];
      if (given === 2) return version[0] === parts[0] && version[1] === parts[1];
      return cmp === 0;
    }
  }
}

/**
 * `version` 是 node 版本（`v24.22.1` 或 `24.22.1` 都行），
 * `range` 是 package.json `engines.node` 的原文。没声明返回未知，
 * 不当成兼容——「没说」和「说了能跑」是两回事。
 */
export function nodeEnginesVerdict(version: string, range: string | null | undefined): EnginesVerdict {
  if (range === null || range === undefined || range.trim() === "") {
    return { ok: null, detail: loc("这个包没声明 engines.node，兼容性未知", "This package doesn't declare engines.node, so compatibility is unknown") };
  }
  const parsed = parseTriple(version);
  if (!parsed) return { ok: null, detail: loc(`Node 版本「${version}」认不出，没法判断`, `Node version “${version}” isn't recognizable, so there's nothing to judge`) };
  let unknown = false;
  for (const branch of range.split("||")) {
    const tokens = branch.trim().split(/\s+/).filter((token) => token !== "" && token !== "-");
    // 连字符范围（24 - 26）不在支持表里：拆开判会判错，宁可报未知。
    if (branch.includes(" - ")) {
      unknown = true;
      continue;
    }
    if (tokens.length === 0) continue;
    let branchOk = true;
    let branchUnknown = false;
    for (const token of tokens) {
      const one = satisfiesOne(parsed.parts, token);
      if (one === null) branchUnknown = true;
      else if (!one) branchOk = false;
    }
    if (branchOk && !branchUnknown) {
      return { ok: true, detail: loc(`Node ${version.replace(/^v/, "")} 满足 ${range}`, `Node ${version.replace(/^v/, "")} satisfies ${range}`) };
    }
    if (branchUnknown && branchOk) unknown = true;
  }
  if (unknown) return { ok: null, detail: loc(`engines 写法「${range}」没法完全判断`, `The engines range “${range}” can't be judged completely`) };
  return { ok: false, detail: loc(`Node ${version.replace(/^v/, "")} 不满足 ${range}`, `Node ${version.replace(/^v/, "")} doesn't satisfy ${range}`) };
}

/**
 * 已知执行器对 bundled Node 的要求（A2 隔离安装实测的 package.json 原文，
 * 2026-12-20）。打包时拿这份交集验随包 Node；运行时以槽位自己 package.json
 * 的声明为准，这份只管构建门槛。新版本改了 engines 就更新这里并注明日期。
 */
export const BUNDLED_NODE_REQUIREMENTS: readonly { harness: string; sample: string; range: string }[] = [
  { harness: "dsh", sample: "@deepseek-ai/dsh@0.3.0-rc.4", range: "^24.22.3 || >=26.13.1" },
  { harness: "mcode", sample: "@minimax-ai/code@0.8.9", range: ">=22.19 <23 || >=24 <27" },
  { harness: "claude-code", sample: "@anthropic-ai/claude-code@2.1.353", range: ">=18.0.0" },
  { harness: "codex", sample: "@openai/codex@0.179.0", range: ">=16" },
  { harness: "nexuscore", sample: "nexuscore server", range: ">=24" },
];

/** 随包 Node 是否同时满足全部已知要求。逐条给结论，构建失败时能直接看差在哪。 */
export function bundledNodeVerdicts(
  version: string,
): { harness: string; sample: string; range: string; ok: boolean | null; detail: LocalizedText }[] {
  return BUNDLED_NODE_REQUIREMENTS.map((req) => ({ ...req, ...nodeEnginesVerdict(version, req.range) }));
}
