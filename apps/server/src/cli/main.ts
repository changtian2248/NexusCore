#!/usr/bin/env node
/**
 * nexuscore —— 完整产品面，不是调试附属。
 *
 * 桌面 UI 是壳：它调服务端的 REST，CLI 调的是同一套 REST、同一份数据、
 * 同一个预算闸和审批收件箱。界面上能干的业务操作这里基本都有对应命令，
 * 对照表在 docs/CLI_COVERAGE.md，缺的在表里明说，不藏。
 *
 * 这个文件只做四件事：解析、帮助、把命令表里的声明变成请求、以及少数
 * 真需要逻辑的命令（等一轮跑完、审批先取凭据、二进制导出）。业务规则
 * 一条都不在这里重写。
 */
import type { UiPackListResponse, UiPackActiveResponse, UiThemeName } from "@nexuscore/contracts";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { SERVER_VERSION } from "../config.js";
import { readBuildInfo } from "../build-info.js";
import {
  CliError, EXIT, baseUrlOf, connect, pidAlive, readRuntimeFile, request, requestBytes,
  resolveDataDir, runtimeFilePath, serverEntry, startServerDetached,
  type ClientOptions, type Connection,
} from "./client.js";
import { CORE_COMMANDS } from "./commands-core.js";
import { REST_COMMANDS } from "./commands-rest.js";
import { WORK_COMMANDS } from "./commands-work.js";
import { SCHEDULING_COMMANDS } from "./commands-scheduling.js";
import { STAGE7_COMMANDS } from "./commands-stage7.js";
import { RELIABILITY_COMMANDS } from "./commands-reliability.js";
import { basename, join as joinPath } from "node:path";
import { STRINGS, pick, resolveLocale, type Locale, type Localized } from "./i18n.js";
import { render } from "./render.js";
import type { CommandDef, OptionDef } from "./types.js";

export const COMMANDS: CommandDef[] = [...CORE_COMMANDS, ...WORK_COMMANDS, ...REST_COMMANDS, ...SCHEDULING_COMMANDS, ...STAGE7_COMMANDS, ...RELIABILITY_COMMANDS];
export const CLI_VERSION = SERVER_VERSION;

interface Globals {
  json: boolean;
  lang?: string | undefined;
  dataDir?: string | undefined;
  server?: string | undefined;
  noStart: boolean;
  timeoutSeconds: number;
  yes: boolean;
  body?: string | undefined;
  bodyFile?: string | undefined;
  secretEnv?: string | undefined;
  secretStdin: boolean;
  help: boolean;
}

const GLOBAL_HELP: { name: string; help: Localized }[] = [
  { name: "--json", help: { zh: "原样输出服务端 JSON。脚本请用这个；人看的表格不是契约，格式会变。", en: "Print the server's JSON unchanged. Scripts should use this; the human tables are not a contract." } },
  { name: "--lang <zh-CN|en>", help: { zh: "界面语言。缺省跟 NEXUSCORE_LANG、LANG，再缺省跟系统语言。", en: "Language. Defaults to NEXUSCORE_LANG, then LANG, then the system language." } },
  { name: "--data-dir <path>", help: { zh: "数据目录。缺省 NEXUSCORE_DATA_DIR，再缺省 ~/.nexuscore，和桌面同一份。", en: "Data directory. Defaults to NEXUSCORE_DATA_DIR, then ~/.nexuscore — the same one the desktop uses." } },
  { name: "--server <url>", help: { zh: "连这个服务端（令牌走 NEXUSCORE_AUTH_TOKEN）。给了就不会自动拉起本地的。", en: "Use this server (token from NEXUSCORE_AUTH_TOKEN). With it set, the CLI never starts a local one." } },
  { name: "--no-start", help: { zh: "服务端没跑就直接报错退出 5，别自己拉。", en: "Fail with exit code 5 instead of starting a server." } },
  { name: "--timeout <seconds>", help: { zh: "单次请求超时，缺省 120 秒。连接测试和 canary 慢，可以放宽。", en: "Per-request timeout, 120 seconds by default. Connection tests and canaries are slow; raise it if needed." } },
  { name: "--yes", help: { zh: "确认破坏性操作。非交互终端必须带。", en: "Confirm a destructive operation. Required when the terminal is not interactive." } },
  { name: "--body <json>", help: { zh: "整份请求体。显式选项会盖掉里面的同名字段。", en: "The whole request body. Explicit options override fields inside it." } },
  { name: "--body-file <path>", help: { zh: "从文件读请求体，- 表示 stdin。结构复杂的东西用这个。", en: "Read the request body from a file, or stdin with -. Best for anything nested." } },
  { name: "--secret-env <NAME>", help: { zh: "密钥从这个环境变量读。命令行明文 CLI 不收。", en: "Read the secret from this environment variable. Plaintext on the command line is refused." } },
  { name: "--secret-stdin", help: { zh: "密钥从 stdin 读。", en: "Read the secret from stdin." } },
  { name: "--help, -h", help: { zh: "帮助。", en: "Help." } },
];

const GLOBAL_VALUE = new Set(["--lang", "--data-dir", "--server", "--timeout", "--body", "--body-file", "--secret-env"]);
const GLOBAL_FLAG = new Set(["--json", "--no-start", "--yes", "--secret-stdin", "--help", "-h"]);

function applyGlobal(globals: Globals, name: string, value: string | undefined): void {
  switch (name) {
    case "--json": globals.json = true; break;
    case "--no-start": globals.noStart = true; break;
    case "--yes": globals.yes = true; break;
    case "--secret-stdin": globals.secretStdin = true; break;
    case "--help": case "-h": globals.help = true; break;
    case "--lang": globals.lang = value; break;
    case "--data-dir": globals.dataDir = value; break;
    case "--server": globals.server = value; break;
    case "--body": globals.body = value; break;
    case "--body-file": globals.bodyFile = value; break;
    case "--secret-env": globals.secretEnv = value; break;
    case "--timeout": {
      const seconds = Number(value);
      if (!Number.isFinite(seconds) || seconds <= 0) throw new CliError(EXIT.usage, `--timeout: ${value}`);
      globals.timeoutSeconds = seconds;
      break;
    }
    default: break;
  }
}

function splitOption(token: string): { name: string; inline?: string } {
  const eq = token.indexOf("=");
  return eq > 2 ? { name: token.slice(0, eq), inline: token.slice(eq + 1) } : { name: token };
}

function usageError(locale: Locale, text: Localized, detail: string): CliError {
  return new CliError(EXIT.usage, `${pick(locale, text)}：${detail}`);
}

/* ── 帮助 ─────────────────────────────────────────────────────────── */

function commandName(command: CommandDef): string {
  return command.path.join(" ");
}

function usageLine(command: CommandDef): string {
  const args = (command.args ?? []).map((a) => (a.optional ? `[<${a.name}>]` : `<${a.name}${a.rest ? "…" : ""}>`)).join(" ");
  const required = (command.options ?? []).filter((o) => o.required).map((o) => `--${o.name} <${o.placeholder ?? o.name}>`).join(" ");
  const optional = (command.options ?? []).some((o) => !o.required) ? "[options]" : "";
  return ["nexuscore", commandName(command), args, required, optional].filter(Boolean).join(" ");
}

function wrap(text: string, indent: string): string {
  return text.split("\n").map((line) => indent + line).join("\n");
}

function optionLine(option: OptionDef, locale: Locale): string {
  const value = option.type === "flag" ? "" : ` <${option.placeholder ?? option.name}>`;
  const marks: string[] = [];
  if (option.required) marks.push(pick(locale, STRINGS.required));
  if (option.choices) marks.push(option.choices.join("|"));
  if (option.default !== undefined) marks.push(`${locale === "zh-CN" ? "缺省" : "default"} ${JSON.stringify(option.default)}`);
  if (option.list) marks.push(locale === "zh-CN" ? "可重复" : "repeatable");
  const head = `  --${option.name}${value}`;
  const body = pick(locale, option.help) + (marks.length > 0 ? ` (${marks.join("; ")})` : "");
  return head.length <= 34 ? `${head.padEnd(36)}${body}` : `${head}\n${" ".repeat(36)}${body}`;
}

export function commandHelp(command: CommandDef, locale: Locale): string {
  const lines: string[] = [
    `${commandName(command)} — ${pick(locale, command.summary)}`,
    "",
    `${pick(locale, STRINGS.usage)}: ${usageLine(command)}`,
  ];
  if (command.detail) lines.push("", wrap(pick(locale, command.detail), "  "));
  if (command.confirm) lines.push("", `  ${locale === "zh-CN" ? "破坏性操作" : "Destructive"}: ${pick(locale, command.confirm)}`);
  if ((command.args ?? []).length > 0) {
    lines.push("", locale === "zh-CN" ? "参数" : "Arguments");
    for (const a of command.args ?? []) lines.push(`  <${a.name}>`.padEnd(36) + pick(locale, a.help));
  }
  if ((command.options ?? []).length > 0 || command.secretField) {
    lines.push("", pick(locale, STRINGS.options));
    for (const option of command.options ?? []) lines.push(optionLine(option, locale));
    if (command.secretField) {
      lines.push(`  --secret-env <NAME>`.padEnd(36) + (locale === "zh-CN" ? "密钥所在的环境变量（或 --secret-stdin）" : "Environment variable holding the secret (or --secret-stdin)"));
    }
  }
  if (command.example) lines.push("", pick(locale, STRINGS.examples), `  ${command.example}`);
  if (command.route) lines.push("", `  ${command.method} ${command.route}`);
  return lines.join("\n");
}

function groupHelp(prefix: string[], locale: Locale): string | null {
  const inside = COMMANDS.filter((c) => prefix.every((part, i) => c.path[i] === part) && c.path.length > prefix.length);
  if (inside.length === 0) return null;
  const lines = [`nexuscore ${prefix.join(" ")}`, "", pick(locale, STRINGS.commands)];
  const width = Math.max(...inside.map((c) => commandName(c).length));
  for (const command of inside) lines.push(`  ${commandName(command).padEnd(width + 2)}${pick(locale, command.summary)}`);
  lines.push("", pick(locale, STRINGS.moreHelp));
  return lines.join("\n");
}

export function rootHelp(locale: Locale): string {
  const lines = [
    `NexusCore ${CLI_VERSION}`,
    pick(locale, STRINGS.tagline),
    "",
    `${pick(locale, STRINGS.usage)}: nexuscore <${locale === "zh-CN" ? "命令" : "command"}> [${locale === "zh-CN" ? "参数" : "arguments"}] [options]`,
    "",
    pick(locale, STRINGS.commands),
  ];
  const groups = new Map<string, CommandDef[]>();
  for (const command of COMMANDS) {
    const key = command.path[0] as string;
    groups.set(key, [...(groups.get(key) ?? []), command]);
  }
  for (const [group, commands] of groups) {
    const single = commands.length === 1 && commands[0]?.path.length === 1;
    lines.push(
      single
        ? `  ${group.padEnd(22)}${pick(locale, (commands[0] as CommandDef).summary)}`
        : `  ${group.padEnd(22)}${commands.map((c) => c.path.slice(1).join(" ") || "·").join("  ")}`,
    );
  }
  lines.push("", pick(locale, STRINGS.globalOptions));
  for (const option of GLOBAL_HELP) lines.push(`  ${option.name}`.padEnd(36) + pick(locale, option.help));
  lines.push("", pick(locale, STRINGS.moreHelp));
  return lines.join("\n");
}

/* ── 解析 ─────────────────────────────────────────────────────────── */

interface Parsed {
  command: CommandDef;
  args: Record<string, string>;
  values: Map<string, unknown>;
}

function coerce(option: OptionDef, raw: string, locale: Locale): unknown {
  if (option.choices && !(option.choices as readonly string[]).includes(raw)) {
    throw usageError(locale, STRINGS.badEnum, `--${option.name} ${raw} (${option.choices.join("|")})`);
  }
  switch (option.type) {
    case "number": {
      const value = Number(raw);
      if (!Number.isFinite(value)) throw usageError(locale, STRINGS.badNumber, `--${option.name} ${raw}`);
      return value;
    }
    case "boolean": {
      if (["true", "1", "yes"].includes(raw.toLowerCase())) return true;
      if (["false", "0", "no"].includes(raw.toLowerCase())) return false;
      throw usageError(locale, STRINGS.badEnum, `--${option.name} ${raw} (true|false)`);
    }
    case "json": {
      try {
        return JSON.parse(raw) as unknown;
      } catch {
        throw usageError(locale, STRINGS.badJson, `--${option.name}`);
      }
    }
    case "csv":
      return raw === "" ? [] : raw.split(",").map((item) => item.trim()).filter(Boolean);
    default:
      return raw;
  }
}

function parseCommand(command: CommandDef, tokens: string[], globals: Globals, locale: Locale): Parsed {
  const options = new Map((command.options ?? []).map((o) => [`--${o.name}`, o]));
  const values = new Map<string, unknown>();
  const positionals: string[] = [];
  let literal = false;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i] as string;
    if (!literal && token === "--") { literal = true; continue; }
    if (!literal && token.startsWith("-") && token !== "-") {
      const { name, inline } = splitOption(token);
      if (GLOBAL_FLAG.has(name)) { applyGlobal(globals, name, undefined); continue; }
      if (GLOBAL_VALUE.has(name)) {
        const value = inline ?? tokens[++i];
        if (value === undefined) throw usageError(locale, STRINGS.missingValue, name);
        applyGlobal(globals, name, value);
        continue;
      }
      const option = options.get(name);
      if (option === undefined) {
        const known = [...options.keys(), ...GLOBAL_FLAG, ...GLOBAL_VALUE].join(" ");
        throw new CliError(EXIT.usage, `${pick(locale, STRINGS.unknownOption)}：${name}\n  ${locale === "zh-CN" ? "这条命令认" : "This command accepts"}: ${known}`);
      }
      if (option.type === "flag") { values.set(option.name, true); continue; }
      const raw = inline ?? tokens[++i];
      if (raw === undefined) throw usageError(locale, STRINGS.missingValue, name);
      const value = coerce(option, raw, locale);
      if (option.list) values.set(option.name, [...((values.get(option.name) as unknown[]) ?? []), value]);
      else values.set(option.name, value);
      continue;
    }
    positionals.push(token);
  }

  const args: Record<string, string> = {};
  const defs = command.args ?? [];
  let cursor = 0;
  for (const def of defs) {
    if (def.rest) {
      const rest = positionals.slice(cursor);
      cursor = positionals.length;
      if (rest.length === 0 && !def.optional) throw usageError(locale, STRINGS.missingRequired, `<${def.name}>`);
      args[def.name] = rest.join(" ");
      continue;
    }
    const value = positionals[cursor];
    if (value === undefined) {
      if (!def.optional) throw usageError(locale, STRINGS.missingRequired, `<${def.name}>  (${usageLine(command)})`);
      continue;
    }
    args[def.name] = value;
    cursor += 1;
  }
  if (cursor < positionals.length) {
    throw usageError(locale, STRINGS.extraArgs, `${positionals.slice(cursor).join(" ")}  (${usageLine(command)})`);
  }
  return { command, args, values };
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function setField(target: Record<string, unknown>, field: string, value: unknown): void {
  const parts = field.split(".");
  let node = target;
  for (const part of parts.slice(0, -1)) {
    const next = node[part];
    if (next === null || typeof next !== "object" || Array.isArray(next)) node[part] = {};
    node = node[part] as Record<string, unknown>;
  }
  node[parts[parts.length - 1] as string] = value;
}

function hasField(target: Record<string, unknown>, field: string): boolean {
  let node: unknown = target;
  for (const part of field.split(".")) {
    if (node === null || typeof node !== "object") return false;
    node = (node as Record<string, unknown>)[part];
  }
  return node !== undefined;
}

async function buildBody(parsed: Parsed, globals: Globals, locale: Locale): Promise<Record<string, unknown>> {
  const body: Record<string, unknown> = structuredClone(parsed.command.bodyDefaults ?? {});
  let raw: string | undefined;
  if (globals.bodyFile !== undefined) {
    if (globals.bodyFile === "-") raw = await readStdin();
    else {
      try {
        raw = readFileSync(globals.bodyFile, "utf8");
      } catch {
        throw usageError(locale, STRINGS.fileNotFound, globals.bodyFile);
      }
    }
  } else if (globals.body !== undefined) raw = globals.body;
  if (raw !== undefined && raw.trim() !== "") {
    let fromFile: unknown;
    try {
      fromFile = JSON.parse(raw) as unknown;
    } catch {
      throw usageError(locale, STRINGS.badJson, globals.bodyFile ?? "--body");
    }
    if (fromFile === null || typeof fromFile !== "object" || Array.isArray(fromFile)) {
      throw usageError(locale, STRINGS.badJson, locale === "zh-CN" ? "请求体得是 JSON 对象" : "the body must be a JSON object");
    }
    Object.assign(body, fromFile);
  }
  for (const option of parsed.command.options ?? []) {
    if (option.query) continue;
    const field = option.field ?? option.name.replace(/-/g, "_");
    if (parsed.values.has(option.name)) setField(body, field, parsed.values.get(option.name));
    else if (option.default !== undefined && !hasField(body, field)) setField(body, field, option.default);
  }
  for (const [field, argName] of Object.entries(parsed.command.bodyArgs ?? {})) {
    setField(body, field, parsed.args[argName]);
  }
  if (parsed.command.secretField) {
    const secret = await readSecret(globals, locale, parsed.command.secretRequired === true);
    if (secret !== null) setField(body, parsed.command.secretField, secret);
  }
  for (const option of parsed.command.options ?? []) {
    if (!option.required) continue;
    const field = option.field ?? option.name.replace(/-/g, "_");
    const present = option.query ? parsed.values.has(option.name) : hasField(body, field);
    if (!present) throw usageError(locale, STRINGS.missingRequired, `--${option.name}  (${usageLine(parsed.command)})`);
  }
  return body;
}

async function readSecret(globals: Globals, locale: Locale, required: boolean): Promise<string | null> {
  if (globals.secretEnv !== undefined) {
    const value = process.env[globals.secretEnv];
    if (value === undefined || value === "") throw usageError(locale, STRINGS.secretEnvEmpty, globals.secretEnv);
    return value;
  }
  if (globals.secretStdin) {
    const value = (await readStdin()).replace(/\r?\n$/, "");
    if (value === "") throw new CliError(EXIT.usage, pick(locale, STRINGS.secretMissing));
    return value;
  }
  if (required) throw new CliError(EXIT.usage, pick(locale, STRINGS.secretMissing));
  return null;
}

function buildQuery(parsed: Parsed): string {
  const params = new URLSearchParams();
  for (const option of parsed.command.options ?? []) {
    if (!option.query) continue;
    const value = parsed.values.has(option.name) ? parsed.values.get(option.name) : option.default;
    if (value === undefined) continue;
    params.set(option.field ?? option.name.replace(/-/g, "_"), value === true ? "1" : String(value));
  }
  const text = params.toString();
  return text === "" ? "" : `?${text}`;
}

function routeOf(parsed: Parsed): string {
  const route = (parsed.command.route as string).replace(/\{([^}]+)\}/g, (_all, name: string) =>
    encodeURIComponent(parsed.args[name] ?? ""),
  );
  return route + buildQuery(parsed);
}

async function confirmIfNeeded(command: CommandDef, globals: Globals, locale: Locale): Promise<void> {
  const confirm = command.confirm;
  if (!confirm || globals.yes) return;
  if (!process.stdin.isTTY || !process.stderr.isTTY) {
    throw new CliError(EXIT.usage, `${pick(locale, confirm)}\n${pick(locale, STRINGS.needsYes)}`);
  }
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await new Promise<string>((done) =>
      rl.question(`${pick(locale, confirm)}\n${pick(locale, STRINGS.confirmPrompt)}`, done),
    );
    if (!["y", "yes"].includes(answer.trim().toLowerCase())) {
      throw new CliError(EXIT.usage, pick(locale, STRINGS.aborted));
    }
  } finally {
    rl.close();
  }
}

/* ── 真需要逻辑的命令 ─────────────────────────────────────────────── */

interface Outcome {
  json?: unknown;
  text?: string;
  exitCode?: number;
  columns?: string[] | undefined;
}

interface Context {
  globals: Globals;
  locale: Locale;
  options: ClientOptions;
  connection: () => Promise<Connection>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

async function probe(base: string, token: string): Promise<Record<string, unknown> | null> {
  try {
    const response = await fetch(`${base}/api/v1/health`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(2_500),
    });
    return response.ok ? ((await response.json()) as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function serverState(context: Context): Promise<Record<string, unknown>> {
  const runtime = readRuntimeFile(context.options.dataDir);
  if (runtime === null) {
    return { running: false, stale: false, data_dir: context.options.dataDir, runtime_file: runtimeFilePath(context.options.dataDir) };
  }
  // pid 活着但一次探测没回，多半是忙不是死了（同步重活会堵事件循环）。
  // 多探几轮再判 running，免得 status 把忙着的服务端报成没在跑。
  let health = await probe(baseUrlOf(runtime), runtime.token);
  const deadline = Date.now() + 8_000;
  while (health === null && pidAlive(runtime.pid) && Date.now() < deadline) {
    await sleep(250);
    health = await probe(baseUrlOf(runtime), runtime.token);
  }
  return {
    running: health !== null,
    stale: health === null,
    data_dir: context.options.dataDir,
    url: baseUrlOf(runtime),
    pid: runtime.pid,
    pid_alive: pidAlive(runtime.pid),
    started_at: runtime.started_at,
    server_version: health?.["server_version"] ?? runtime.server_version ?? null,
    api_version: health?.["api_version"] ?? runtime.api_version ?? null,
  };
}

const HANDLERS: Record<string, (parsed: Parsed, context: Context, body: Record<string, unknown>) => Promise<Outcome>> = {
  version: async (_parsed, context) => {
    const state = await serverState(context);
    return {
      json: {
        nexuscore: CLI_VERSION,
        node: process.version,
        platform: `${process.platform}-${process.arch}`,
        data_dir: context.options.dataDir,
        build: readBuildInfo(),
        server_running: state["running"],
        server_version: state["running"] ? state["server_version"] : null,
        api_version: state["running"] ? state["api_version"] : null,
      },
    };
  },

  commands: async (_parsed, context) => ({
    json: {
      commands: COMMANDS.map((c) => ({
        command: commandName(c),
        summary: pick(context.locale, c.summary),
        method: c.method ?? null,
        route: c.route ?? null,
        local: c.local === true,
        destructive: c.confirm !== undefined,
        arguments: (c.args ?? []).map((a) => a.name),
        options: (c.options ?? []).map((o) => `--${o.name}`),
      })),
      total: COMMANDS.length,
    },
    columns: ["command", "method", "route"],
  }),

  doctor: async (_parsed, context) => {
    const entry = serverEntry();
    const state = await serverState(context);
    const checks: Record<string, unknown>[] = [
      { check: "node", ok: Number(process.versions.node.split(".")[0]) >= 24, detail: process.version },
      { check: "server_entry", ok: existsSync(entry), detail: entry },
      { check: "data_dir", ok: true, detail: `${context.options.dataDir}${existsSync(context.options.dataDir) ? "" : context.locale === "zh-CN" ? "（还不存在，第一条命令会建）" : " (does not exist yet; the first command creates it)"}` },
      {
        check: "server",
        ok: true,
        detail: state["running"]
          ? `${state["url"]} pid ${state["pid"]}`
          : state["stale"]
            ? pick(context.locale, STRINGS.staleRuntime)
            : `${pick(context.locale, STRINGS.notRunning)}${context.locale === "zh-CN" ? "——下一条真命令会自动拉起" : " — the next real command will start one"}`,
      },
    ];
    if (state["running"]) {
      const runtime = readRuntimeFile(context.options.dataDir);
      if (runtime !== null) {
        try {
          const response = await fetch(`${baseUrlOf(runtime)}/api/v1/harnesses`, {
            headers: { authorization: `Bearer ${runtime.token}`, "accept-language": context.locale },
            signal: AbortSignal.timeout(20_000),
          });
          const json = (await response.json()) as { harnesses?: { id: string; availability: string }[] };
          checks.push({
            check: "harnesses",
            ok: response.ok,
            detail: (json.harnesses ?? []).map((h) => `${h.id}=${h.availability}`).join(" "),
          });
        } catch (error) {
          checks.push({ check: "harnesses", ok: false, detail: error instanceof Error ? error.message : String(error) });
        }
      }
    }
    const failed = checks.filter((c) => c["ok"] !== true);
    return { json: { ok: failed.length === 0, checks }, exitCode: failed.length === 0 ? 0 : EXIT.failure, columns: ["check", "ok", "detail"] };
  },

  // D10 离线库工具。服务端起不来时也要能用，所以不连 REST。
  "db-check": async (_parsed, context) => {
    const { inspectDatabase } = await import("../db-guard.js");
    const dir = context.options.dataDir;
    const main = inspectDatabase(joinPath(dir, "nexuscore.db"), "schema_migrations");
    const memory = inspectDatabase(joinPath(dir, "memory", "memory.sqlite3"), "memory_migrations");
    const ok = [main, memory].every((d) => d["exists"] !== true || d["ok"] === true);
    return { json: { ok, main, memory }, exitCode: ok ? 0 : EXIT.failure };
  },
  "db-snapshots": async (_parsed, context) => {
    const { listDatabaseSnapshots } = await import("../db-guard.js");
    const dir = context.options.dataDir;
    return { json: { main: listDatabaseSnapshots(joinPath(dir, "nexuscore.db")), memory: listDatabaseSnapshots(joinPath(dir, "memory", "memory.sqlite3")) } };
  },
  "db-restore-snapshot": async (parsed, context) => {
    const state = await serverState(context);
    if (state["running"] || state["pid_alive"] === true) {
      throw new CliError(EXIT.conflict, context.locale === "zh-CN"
        ? "服务端还在跑（或进程仍存活），不能在它脚下换库。先 nexuscore server stop。"
        : "The server is still running (or its process is still alive), and swapping its database underneath it isn't safe. Run nexuscore server stop first.");
    }
    const { listDatabaseSnapshots, restoreDatabaseSnapshot } = await import("../db-guard.js");
    const dir = context.options.dataDir;
    const wanted = parsed.args["snapshot"] as string;
    const which = (parsed.values.get("database") as string | undefined) ?? (basename(wanted).startsWith("memory") ? "memory" : "main");
    const file = which === "memory" ? joinPath(dir, "memory", "memory.sqlite3") : joinPath(dir, "nexuscore.db");
    const found = listDatabaseSnapshots(file).find((s) => s.path === wanted || s.name === basename(wanted));
    if (found === undefined) {
      throw new CliError(EXIT.notFound ?? EXIT.failure, context.locale === "zh-CN"
        ? `没这份快照：${wanted}。nexuscore db snapshots 看现有的。`
        : `No such snapshot: ${wanted}. nexuscore db snapshots lists what exists.`);
    }
    const result = restoreDatabaseSnapshot(file, found.name);
    return { json: { database: which, ...result, note: context.locale === "zh-CN" ? "当前库已改名保留，快照本身还在。下次启动用快照状态。" : "The previous database was kept under a new name and the snapshot remains. The next start uses the snapshot." } };
  },

  "server-status": async (_parsed, context) => {
    const state = await serverState(context);
    return { json: state, exitCode: state["running"] ? 0 : EXIT.unreachable };
  },

  "server-start": async (_parsed, context) => {
    const state = await serverState(context);
    if (state["running"]) return { json: { ...state, started_by_us: false, note: pick(context.locale, STRINGS.alreadyRunning) } };
    if (state["pid_alive"] === true) {
      throw new CliError(
        EXIT.conflict,
        context.locale === "zh-CN"
          ? "server.json 记录的服务端进程仍存活但健康检查超时，拒绝重复拉起第二个实例。"
          : "The server process recorded in server.json is still alive though the health check timed out; refusing to spawn a second instance.",
      );
    }
    const runtime = await startServerDetached(context.options);
    return { json: { ...(await serverState(context)), url: baseUrlOf(runtime), started_by_us: true } };
  },

  "server-stop": async (_parsed, context) => {
    const runtime = readRuntimeFile(context.options.dataDir);
    if (runtime === null) {
      return { json: { running: false, note: pick(context.locale, STRINGS.notRunning) } };
    }
    let probed = await probe(baseUrlOf(runtime), runtime.token);
    if (probed === null && pidAlive(runtime.pid)) {
      const deadline = Date.now() + 8_000;
      while (probed === null && Date.now() < deadline && pidAlive(runtime.pid)) {
        await sleep(250);
        probed = await probe(baseUrlOf(runtime), runtime.token);
      }
      if (probed === null && pidAlive(runtime.pid)) {
        throw new CliError(
          EXIT.conflict,
          context.locale === "zh-CN"
            ? `pid ${runtime.pid} 仍存活但健康检查无响应，未能安全核对并停止。`
            : `pid ${runtime.pid} is still alive but not responding to health checks; refusing to stop without verifying.`,
        );
      }
    }
    if (probed === null) {
      return { json: { running: false, note: pick(context.locale, STRINGS.notRunning) } };
    }
    // 停之前核对：这个端口上回话的，确实是 server.json 里记的那个 pid。
    // 端口被别的东西占了的时候，CLI 不能顺手把人家的进程杀了。
    const response = await fetch(`${baseUrlOf(runtime)}/api/v1/runtime`, {
      headers: { authorization: `Bearer ${runtime.token}` },
      signal: AbortSignal.timeout(5_000),
    });
    const info = (await response.json()) as { pid?: number };
    if (info.pid !== runtime.pid) {
      throw new CliError(
        EXIT.conflict,
        context.locale === "zh-CN"
          ? `端口上回话的是 pid ${info.pid}，server.json 里记的是 ${runtime.pid}。对不上，CLI 不动手。`
          : `The process answering is pid ${info.pid}, but server.json records ${runtime.pid}. They disagree, so the CLI will not touch either.`,
      );
    }
    process.kill(runtime.pid, "SIGTERM");
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && pidAlive(runtime.pid)) await sleep(150);
    if (pidAlive(runtime.pid)) {
      throw new CliError(EXIT.failure, context.locale === "zh-CN" ? `pid ${runtime.pid} 15 秒还没退。它可能卡在清理里；CLI 不会替你强杀。` : `pid ${runtime.pid} has not exited after 15 seconds. It may be stuck cleaning up; the CLI will not force-kill it for you.`);
    }
    return { json: { running: false, stopped_pid: runtime.pid, note: pick(context.locale, STRINGS.stopped) } };
  },

  "session-events": async (parsed, context) => {
    const connection = await context.connection();
    const params = new URLSearchParams({ session_id: parsed.args["session-id"] as string });
    for (const name of ["after-seq", "limit"]) {
      if (parsed.values.has(name)) params.set(name.replace(/-/g, "_"), String(parsed.values.get(name)));
    }
    const { json } = await request(connection, context.options, "GET", `/api/v1/events?${params.toString()}`);
    return { json, columns: parsed.command.columns };
  },

  "session-send": async (parsed, context) => {
    const connection = await context.connection();
    const sessionId = parsed.args["session-id"] as string;
    let text = parsed.args["text"] as string;
    if (text === "-") text = (await readStdin()).trim();
    if (text.trim() === "") throw usageError(context.locale, STRINGS.missingRequired, "<text>");
    const before = (await request(connection, context.options, "GET", `/api/v1/events?session_id=${encodeURIComponent(sessionId)}&limit=1`)).json as { head_seq?: number };
    const allow = parsed.values.get("allow-secret") as string[] | undefined;
    // D3：--file 先上传拿 id，--attachment 带已有 id。拒收在上传时
    // 就报，不等发出去。
    const attachmentIds: string[] = [...((parsed.values.get("attachment") as string[] | undefined) ?? [])];
    for (const file of (parsed.values.get("file") as string[] | undefined) ?? []) {
      let encoded: string;
      try { encoded = readFileSync(file).toString("base64"); }
      catch { throw usageError(context.locale, STRINGS.fileNotFound, file); }
      const up = (await request(connection, context.options, "POST", `/api/v1/sessions/${encodeURIComponent(sessionId)}/attachments`, {
        name: basename(file), base64: encoded,
        ...(parsed.values.get("confirm") ? { confirm: true } : {}),
      })).json as { attachment: { id: string } };
      attachmentIds.push(up.attachment.id);
    }
    const sent = (await request(connection, context.options, "POST", `/api/v1/sessions/${encodeURIComponent(sessionId)}/messages`, {
      text,
      ...(attachmentIds.length ? { attachment_ids: attachmentIds } : {}),
      ...(parsed.values.get("no-queue") === true ? { queue: false } : {}),
      ...(allow !== undefined && allow.length > 0
        ? { secret_scan: { allow_fingerprints: allow, remember: parsed.values.get("remember-secret") === true } }
        : {}),
    })).json as Record<string, unknown>;
    if (sent["queued"] === true) return { json: sent }; // 排队了就没轮次可等，如实回队列
    if (parsed.values.get("wait") !== true) return { json: sent };

    const turnId = sent["turn_id"] as string;
    const deadline = Date.now() + Number(parsed.values.get("wait-timeout") ?? 1800) * 1000;
    let after = before.head_seq ?? 0;
    let reply = "";
    let usage: unknown = null;
    let approvals: unknown[] = [];
    while (Date.now() < deadline) {
      const page = (await request(
        connection, context.options, "GET",
        `/api/v1/events?session_id=${encodeURIComponent(sessionId)}&after_seq=${after}&limit=500`,
      )).json as { events: { seq: number; type: string; turn_id: string | null; data: Record<string, unknown> }[]; last_seq: number };
      after = page.last_seq;
      for (const event of page.events) {
        if (event.turn_id !== null && event.turn_id !== turnId) continue;
        if (event.type === "item.text.delta") reply += String(event.data["delta"] ?? "");
        else if (event.type === "usage") usage = event.data["usage"];
        else if (event.type === "approval.requested") approvals = [...approvals, event.data["item"]];
        else if (event.type === "turn.completed" && event.data["turn_id"] === turnId) {
          const status = String(event.data["status"]);
          const result = { turn_id: turnId, session_id: sessionId, status, reply, usage, error: event.data["error"] ?? null, approvals_requested: approvals };
          if (status !== "succeeded") {
            const error = event.data["error"] as { code?: string; message?: string; hint?: string | null } | null;
            return {
              json: result,
              exitCode: EXIT.failure,
              ...(context.globals.json ? {} : { text: `${reply}${reply === "" ? "" : "\n"}${pick(context.locale, STRINGS.turnFailed)}（${status}）${error?.message ? `：${error.message}` : ""}${error?.hint ? `\n${pick(context.locale, STRINGS.hint)}：${error.hint}` : ""}` }),
            };
          }
          return { json: result, ...(context.globals.json ? {} : { text: reply === "" ? render(result, context.locale) : reply }) };
        }
      }
      if (page.events.length === 0) await sleep(300);
    }
    throw new CliError(EXIT.unreachable, pick(context.locale, STRINGS.waitTimeout));
  },


  "session-attach": async (parsed, context) => {
    const connection = await context.connection();
    const file = parsed.args["file"] as string;
    let encoded: string;
    try { encoded = readFileSync(file).toString("base64"); }
    catch { throw usageError(context.locale, STRINGS.fileNotFound, file); }
    const { json } = await request(connection, context.options, "POST",
      `/api/v1/sessions/${encodeURIComponent(parsed.args["session-id"] as string)}/attachments`,
      { name: basename(file), base64: encoded, ...(parsed.values.get("confirm") ? { confirm: true } : {}) });
    return { json };
  },
  "attachment-download": async (parsed, context) => {
    const connection = await context.connection();
    const { bytes, filename } = await requestBytes(connection, context.options,
      `/api/v1/attachments/${encodeURIComponent(parsed.args["id"] as string)}/content${parsed.values.get("confirm") ? "?confirm=1" : ""}`);
    const safeName = filename ? basename(filename.replace(/\\/g, "/")) : "";
    const out = (parsed.values.get("out") as string | undefined) ?? (safeName && safeName !== "." && safeName !== ".." ? safeName : "attachment");
    try { writeFileSync(out, bytes); }
    catch (error) { throw new CliError(EXIT.failure, context.locale === "zh-CN" ? `写入文件失败：${out}（${error instanceof Error ? error.message : String(error)}）` : `Failed to write file: ${out} (${error instanceof Error ? error.message : String(error)})`); }
    return { json: { path: out, bytes: bytes.length } };
  },
  "session-export": async (parsed, context) => {
    const connection = await context.connection();
    const format = (parsed.values.get("format") as string | undefined) ?? "md";
    const { bytes, filename } = await requestBytes(connection, context.options,
      `/api/v1/sessions/${encodeURIComponent(parsed.args["session-id"] as string)}/export?format=${encodeURIComponent(format)}${parsed.values.get("confirm") ? "&confirm=1" : ""}`);
    const safeName = filename ? basename(filename.replace(/\\/g, "/")) : "";
    const out = (parsed.values.get("out") as string | undefined) ?? (safeName && safeName !== "." && safeName !== ".." ? safeName : `session.${format}`);
    try { writeFileSync(out, bytes); }
    catch (error) { throw new CliError(EXIT.failure, context.locale === "zh-CN" ? `写入文件失败：${out}（${error instanceof Error ? error.message : String(error)}）` : `Failed to write file: ${out} (${error instanceof Error ? error.message : String(error)})`); }
    return { json: { path: out, bytes: bytes.length, format } };
  },
  "artifact-export": async (parsed, context) => {
    const connection = await context.connection();
    const { bytes, filename } = await requestBytes(connection, context.options,
      `/api/v1/artifacts/${encodeURIComponent(parsed.args["id"] as string)}/export${parsed.values.get("confirm") ? "?confirm=1" : ""}`);
    const safeName = filename ? basename(filename.replace(/\\/g, "/")) : "";
    const out = (parsed.values.get("out") as string | undefined) ?? (safeName && safeName !== "." && safeName !== ".." ? safeName : "artifact");
    try { writeFileSync(out, bytes); }
    catch (error) { throw new CliError(EXIT.failure, context.locale === "zh-CN" ? `写入文件失败：${out}（${error instanceof Error ? error.message : String(error)}）` : `Failed to write file: ${out} (${error instanceof Error ? error.message : String(error)})`); }
    return { json: { path: out, bytes: bytes.length } };
  },
  search: async (parsed, context) => {
    const connection = await context.connection();
    const params = new URLSearchParams({ q: parsed.args["q"] as string });
    if (parsed.values.has("limit")) params.set("limit", String(parsed.values.get("limit")));
    const { json } = await request(connection, context.options, "GET", `/api/v1/search?${params.toString()}`);
    return { json };
  },
  "approval-decide": async (parsed, context, body) => {
    const connection = await context.connection();
    const id = parsed.args["approval-id"] as string;
    const item = ((await request(connection, context.options, "GET", `/api/v1/approvals/${encodeURIComponent(id)}`)).json as { item: Record<string, unknown> }).item;
    const { json } = await request(connection, context.options, "POST", `/api/v1/approvals/${encodeURIComponent(id)}/decide`, {
      ...body,
      action_hash: item["action_hash"],
      version: item["version"],
    });
    return { json };
  },

  "approval-decide-many": async (parsed, context) => {
    const connection = await context.connection();
    const ids = (parsed.args["approval-ids"] as string).split(/\s+/).filter(Boolean);
    const items = [];
    for (const id of ids) {
      const item = ((await request(connection, context.options, "GET", `/api/v1/approvals/${encodeURIComponent(id)}`)).json as { item: Record<string, unknown> }).item;
      items.push({
        id,
        decision: parsed.values.get("decision"),
        action_hash: item["action_hash"],
        version: item["version"],
        ...(parsed.values.has("reason") ? { reason: parsed.values.get("reason") } : {}),
      });
    }
    const { json } = await request(connection, context.options, "POST", "/api/v1/approvals/batch-decide", { items });
    // 有一条没批成，退出码就不能是 0。高风险条目服务端不许批量批准，
    // 脚本只看退出码的话，报 0 等于骗它说全批了。结果照样全打出来。
    const results = (json as { results?: { ok: boolean }[] }).results ?? [];
    return { json, exitCode: results.every((r) => r.ok) ? 0 : EXIT.conflict };
  },

  "mission-policy-evaluate": async (parsed, context, body) => {
    const connection = await context.connection();
    const payload: Record<string, unknown> = { ...((body["request"] as Record<string, unknown>) ?? body), mission_id: parsed.args["mission-id"] };
    delete payload["request"];
    const { json } = await request(connection, context.options, "POST", `/api/v1/missions/${encodeURIComponent(parsed.args["mission-id"] as string)}/policy/evaluate`, payload);
    return { json };
  },

  "backup-create": async (parsed, context, body) => {
    const connection = await context.connection();
    const harnesses = body["harnesses"] as string[] | undefined;
    delete body["harnesses"];
    const wait = body["wait"] === true;
    delete body["wait"];
    const payload = { ...body, scope: body["scope"] ?? (harnesses && harnesses.length > 0 ? { mode: "harnesses", harnesses } : { mode: "all" }) };
    const created = (await request(connection, context.options, "POST", "/api/v1/backups", payload)).json as { job: { id: string } };
    return wait ? waitBackupJob(connection, context, created.job.id) : { json: created };
  },

  "backup-restore": async (parsed, context, body) => {
    const connection = await context.connection();
    const wait = body["wait"] === true;
    delete body["wait"];
    const created = (await request(
      connection, context.options, "POST",
      `/api/v1/backups/${encodeURIComponent(parsed.args["backup-id"] as string)}/restore`,
      { ...body, confirm: true },
    )).json as { job: { id: string } };
    return wait ? waitBackupJob(connection, context, created.job.id) : { json: created };
  },

  "backup-export": async (parsed, context) => {
    const connection = await context.connection();
    const { bytes, filename } = await requestBytes(
      connection, context.options,
      `/api/v1/backups/${encodeURIComponent(parsed.args["backup-id"] as string)}/export`,
    );
    const safeName = filename ? basename(filename.replace(/\\/g, "/")) : "";
    const out = (parsed.values.get("out") as string | undefined) ?? (safeName && safeName !== "." && safeName !== ".." ? safeName : "nexuscore-backup.zip");
    try { writeFileSync(out, bytes); }
    catch (error) { throw new CliError(EXIT.failure, context.locale === "zh-CN" ? `写入文件失败：${out}（${error instanceof Error ? error.message : String(error)}）` : `Failed to write file: ${out} (${error instanceof Error ? error.message : String(error)})`); }
    return {
      json: { path: out, bytes: bytes.length },
      ...(context.globals.json ? {} : { text: `${pick(context.locale, STRINGS.wrote)} ${out} (${bytes.length} bytes)` }),
    };
  },

  theme: async (parsed, context) => {
    const { UI_PACK_THEME_IDS } = await import("@nexuscore/contracts");
    const key = parsed.args["theme"];
    if (key !== undefined && !Object.hasOwn(UI_PACK_THEME_IDS, key)) {
      throw usageError(context.locale, { zh: "请选择内置主题", en: "Choose a built-in theme" }, "ember | plain | abyss");
    }
    const connection = await context.connection();
    const path = key === undefined ? routeOf(parsed) :
      `/api/v1/ui-packs/${UI_PACK_THEME_IDS[key as UiThemeName]}/activate`;
    const { json } = await request(connection, context.options, parsed.command.method!, path);
    const nameOf = (id: string) => Object.entries(UI_PACK_THEME_IDS).find(([, value]) => id === value)?.[0] ?? id;
    if (parsed.command.path[1] === "list") {
      const list = json as UiPackListResponse;
      const packs = list.packs.filter((pack) => pack.builtin && pack.theme_role === "theme");
      const text = packs.map((pack) =>
        `${list.active_id === pack.id ? "*" : " "} ${nameOf(pack.id).padEnd(7)} ${pack.id}`,
      ).join("\n");
      return { json: { active_id: list.active_id, packs }, text };
    }
    const { active } = json as UiPackActiveResponse;
    return { json, text: `${nameOf(active.id)}  (${active.id})` };
  },

  "ui-pack-import": async (parsed, context) => {
    const connection = await context.connection();
    const zip = parsed.values.get("zip") as string | undefined;
    const directory = parsed.values.get("directory") as string | undefined;
    if ((zip === undefined) === (directory === undefined)) {
      throw usageError(context.locale, STRINGS.missingRequired, "--zip <path> | --directory <path>");
    }
    if (directory !== undefined) {
      const { json } = await request(connection, context.options, "POST", "/api/v1/ui-packs/import", { source_path: directory });
      return { json };
    }
    let bytes: Buffer;
    try {
      bytes = readFileSync(zip as string);
    } catch {
      throw usageError(context.locale, STRINGS.fileNotFound, zip as string);
    }
    const { json } = await request(connection, context.options, "POST", "/api/v1/ui-packs/import", undefined, { raw: bytes, contentType: "application/zip" });
    return { json };
  },
};

async function waitBackupJob(connection: Connection, context: Context, jobId: string): Promise<Outcome> {
  const deadline = Date.now() + 30 * 60_000;
  while (Date.now() < deadline) {
    const { json } = await request(connection, context.options, "GET", `/api/v1/backup/jobs/${encodeURIComponent(jobId)}`);
    const job = (json as { job: Record<string, unknown> }).job;
    if (job["status"] === "succeeded") return { json };
    if (job["status"] === "failed" || job["status"] === "cancelled") return { json, exitCode: EXIT.failure };
    await sleep(300);
  }
  throw new CliError(EXIT.unreachable, pick(context.locale, STRINGS.waitTimeout));
}

function credentialImport(kind: "providers" | "instances", argName: string, pathSuffix: "credential" | "proxy-credential" = "credential") {
  return async (parsed: Parsed, context: Context): Promise<Outcome> => {
    const connection = await context.connection();
    const env = parsed.values.get("env") as string | undefined;
    const envFile = parsed.values.get("env-file") as string | undefined;
    const rawFile = parsed.values.get("raw-file") as string | undefined;
    const chosen = [env, envFile, rawFile].filter((v) => v !== undefined);
    if (chosen.length !== 1) throw usageError(context.locale, STRINGS.missingRequired, "--env NAME | --env-file PATH --variable NAME | --raw-file PATH");
    const source =
      env !== undefined
        ? { kind: "environment", variable: env }
        : rawFile !== undefined
          ? { kind: "raw_file", path: rawFile }
          : { kind: "env_file", path: envFile, variable: parsed.values.get("variable") ?? (() => { throw usageError(context.locale, STRINGS.missingRequired, "--variable"); })() };
    const { json } = await request(
      connection, context.options, "POST",
      `/api/v1/${kind}/${encodeURIComponent(parsed.args[argName] as string)}/${pathSuffix}/import`,
      { source },
    );
    return { json };
  };
}
HANDLERS["credential-import-provider"] = credentialImport("providers", "provider-id");
HANDLERS["credential-import-instance"] = credentialImport("instances", "instance-id");
HANDLERS["proxy-credential-import-provider"] = credentialImport("providers", "provider-id", "proxy-credential");
HANDLERS["proxy-credential-import-instance"] = credentialImport("instances", "instance-id", "proxy-credential");

/* ── 入口 ─────────────────────────────────────────────────────────── */

function suggestion(tokens: string[]): string | null {
  const wanted = tokens.join(" ");
  let best: string | null = null;
  let bestScore = 0;
  for (const command of COMMANDS) {
    const name = commandName(command);
    const score = name.split(" ").filter((part) => tokens.includes(part)).length * 10 - Math.abs(name.length - wanted.length) / 10;
    if (score > bestScore) { bestScore = score; best = name; }
  }
  return bestScore > 0 ? best : null;
}

export async function run(argv: string[]): Promise<number> {
  const globals: Globals = { json: false, noStart: false, timeoutSeconds: 120, yes: false, secretStdin: false, help: false };
  const tokens = [...argv];
  // 命令前面的全局选项先吃掉，nexuscore --json session list 也成立。
  while (tokens.length > 0 && (tokens[0] as string).startsWith("-")) {
    const { name, inline } = splitOption(tokens[0] as string);
    if (GLOBAL_FLAG.has(name)) { applyGlobal(globals, name, undefined); tokens.shift(); continue; }
    if (GLOBAL_VALUE.has(name)) {
      tokens.shift();
      const value = inline ?? tokens.shift();
      if (value === undefined) throw new CliError(EXIT.usage, `${name}: ?`);
      applyGlobal(globals, name, value);
      continue;
    }
    break;
  }
  const locale = resolveLocale(globals.lang);
  if (tokens[0] === "--version" || tokens[0] === "-V") tokens[0] = "version";
  if (tokens.length === 0 || tokens[0] === "help") {
    const rest = tokens.slice(1).filter((t) => !t.startsWith("-"));
    if (rest.length > 0) {
      const command = COMMANDS.find((c) => commandName(c) === rest.join(" "));
      process.stdout.write(`${command ? commandHelp(command, locale) : (groupHelp(rest, locale) ?? rootHelp(locale))}\n`);
      return command || groupHelp(rest, locale) ? 0 : EXIT.usage;
    }
    process.stdout.write(`${rootHelp(locale)}\n`);
    return globals.help || tokens[0] === "help" ? 0 : EXIT.usage;
  }

  let command: CommandDef | undefined;
  let consumed = 0;
  for (let length = Math.min(4, tokens.length); length >= 1; length -= 1) {
    const candidate = tokens.slice(0, length);
    if (candidate.some((t) => t.startsWith("-"))) continue;
    command = COMMANDS.find((c) => c.path.length === length && c.path.every((part, i) => part === candidate[i]));
    if (command) { consumed = length; break; }
  }
  if (!command) {
    const plain = tokens.filter((t) => !t.startsWith("-"));
    const group = groupHelp(plain.slice(0, 2), locale) ?? groupHelp(plain.slice(0, 1), locale);
    if (group && tokens.every((t) => !t.startsWith("-") || GLOBAL_FLAG.has(splitOption(t).name))) {
      process.stdout.write(`${group}\n`);
      return globals.help || tokens.includes("--help") || tokens.includes("-h") ? 0 : EXIT.usage;
    }
    const hint = suggestion(plain.slice(0, 3));
    throw new CliError(
      EXIT.usage,
      `${pick(locale, STRINGS.unknownCommand)}：${plain.slice(0, 3).join(" ")}${hint ? `\n${pick(locale, STRINGS.didYouMean)}：nexuscore ${hint}` : ""}\n${pick(locale, STRINGS.moreHelp)}`,
    );
  }

  const rest = tokens.slice(consumed);
  {
    // 只把真正出现在选项位置的 --help/-h 当作求助，跳过带值选项的参数值及 -- 之后的内容。
    let wantsHelp = globals.help;
    const optMap = new Map((command.options ?? []).map((o) => [`--${o.name}`, o]));
    for (let i = 0; !wantsHelp && i < rest.length; i += 1) {
      const tok = rest[i]!;
      if (tok === "--") break;
      if (tok === "--help" || tok === "-h") { wantsHelp = true; break; }
      if (tok.startsWith("-") && tok !== "-") {
        const { name, inline } = splitOption(tok);
        if (inline === undefined) {
          if (GLOBAL_VALUE.has(name) || (optMap.get(name)?.type !== undefined && optMap.get(name)?.type !== "flag")) {
            i += 1;
          }
        }
      }
    }
    if (wantsHelp) {
      process.stdout.write(`${commandHelp(command, locale)}\n`);
      return 0;
    }
  }

  const parsed = parseCommand(command, rest, globals, locale);
  const finalLocale = resolveLocale(globals.lang);
  await confirmIfNeeded(command, globals, finalLocale);
  const options: ClientOptions = {
    dataDir: resolveDataDir(globals.dataDir),
    serverUrl: globals.server,
    noStart: globals.noStart || process.env["NEXUSCORE_CLI_NO_START"] === "1",
    locale: finalLocale,
    announce: true,
    timeoutMs: globals.timeoutSeconds * 1000,
  };
  let cached: Promise<Connection> | null = null;
  const context: Context = {
    globals, locale: finalLocale, options,
    connection: () => (cached ??= connect(options)),
  };
  const body = await buildBody(parsed, globals, finalLocale);

  let outcome: Outcome;
  if (command.handler) {
    const handler = HANDLERS[command.handler];
    if (!handler) throw new CliError(EXIT.failure, `internal: no handler ${command.handler}`);
    outcome = await handler(parsed, context, body);
  } else {
    const connection = await context.connection();
    const method = command.method as string;
    const { json } = await request(
      connection, options, method, routeOf(parsed),
      method === "GET" ? undefined : body,
    );
    outcome = { json, columns: command.columns };
  }

  if (globals.json) {
    if (outcome.json !== undefined) process.stdout.write(`${JSON.stringify(outcome.json, null, 2)}\n`);
  } else if (outcome.text !== undefined) {
    process.stdout.write(`${outcome.text}${outcome.text.endsWith("\n") ? "" : "\n"}`);
  } else if (outcome.json !== undefined) {
    process.stdout.write(`${render(outcome.json, finalLocale, outcome.columns ?? command.columns)}\n`);
  }
  return outcome.exitCode ?? 0;
}

const invokedDirectly = process.argv[1] !== undefined && /cli[/\\]main\.(js|ts)$/.test(process.argv[1]);
if (invokedDirectly) {
  // `nexuscore commands --json | head` 是正常用法，下游先关管子不是错误，
  // 更不该喷一屏 Node 栈。安静退出就行。
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EPIPE") process.exit(0);
    throw error;
  });
  const locale = resolveLocale(undefined);
  run(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (error: unknown) => {
      if (error instanceof CliError) {
        const parts = [error.code ? `${error.code}: ${error.message}` : error.message];
        if (error.hint) parts.push(`${pick(locale, STRINGS.hint)}：${error.hint}`);
        process.stderr.write(`${parts.join("\n")}\n`);
        process.exitCode = error.exitCode;
      } else {
        process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
        process.exitCode = EXIT.failure;
      }
    },
  );
}
