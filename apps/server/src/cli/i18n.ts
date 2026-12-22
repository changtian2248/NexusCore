/**
 * CLI 语言：--lang > NEXUSCORE_LANG > LC_ALL/LC_MESSAGES/LANG > 系统 locale
 * （Windows 上 LANG 常常不存在，Intl 拿到的是系统显示语言）。
 * zh* 用中文，其余用英文——不猜第三种，也不因为认不出就默认中文糊弄英文用户。
 *
 * CLI 自己的帮助、报错、提示双语；每个请求还盖上 Accept-Language，
 * 服务端返回的错误 message/hint、能力矩阵和诊断也跟同一门语言
 * （docs/I18N.md）。给模型看的提示词、交接包和写进库的历史不跟界面
 * 语言走，CLI 原样透传；脚本判定靠稳定的 error.code，不靠文案。
 */
export type Locale = "zh-CN" | "en";

export interface Localized {
  zh: string;
  en: string;
}

export function pick(locale: Locale, text: Localized): string {
  return locale === "zh-CN" ? text.zh : text.en;
}

export function normalizeLocale(raw: string | undefined): Locale | null {
  if (raw === undefined) return null;
  const value = raw.trim().toLowerCase().replace(/_/g, "-");
  if (value === "") return null;
  if (value === "c" || value === "posix") return null;
  return value.startsWith("zh") ? "zh-CN" : "en";
}

export function resolveLocale(
  flag: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Locale {
  const fromFlag = normalizeLocale(flag);
  if (fromFlag !== null) return fromFlag;
  for (const key of ["NEXUSCORE_LANG", "LC_ALL", "LC_MESSAGES", "LANG", "LANGUAGE"]) {
    const found = normalizeLocale(env[key]?.split(":")[0]?.split(".")[0]);
    if (found !== null) return found;
  }
  try {
    return normalizeLocale(Intl.DateTimeFormat().resolvedOptions().locale) ?? "en";
  } catch {
    return "en";
  }
}

export const STRINGS = {
  tagline: {
    zh: "NexusCore 命令行——桌面 UI 只是壳，这里调的是同一个服务端、同一份数据。",
    en: "NexusCore on the command line. The desktop UI is only a shell; this talks to the same server and the same data.",
  },
  usage: { zh: "用法", en: "Usage" },
  commands: { zh: "命令", en: "Commands" },
  options: { zh: "选项", en: "Options" },
  globalOptions: { zh: "全局选项（每条命令都能带）", en: "Global options (accepted by every command)" },
  examples: { zh: "例子", en: "Examples" },
  required: { zh: "必填", en: "required" },
  moreHelp: {
    zh: "看某条命令的细节：nexuscore <命令> --help。机器可读的命令清单：nexuscore commands --json。",
    en: "Details for one command: nexuscore <command> --help. Machine-readable list: nexuscore commands --json.",
  },
  unknownCommand: { zh: "没有这个命令", en: "Unknown command" },
  didYouMean: { zh: "你是不是想敲", en: "Did you mean" },
  unknownOption: { zh: "不认识这个选项", en: "Unknown option" },
  missingValue: { zh: "这个选项后面要跟一个值", en: "This option needs a value" },
  missingRequired: { zh: "缺必填项", en: "Missing required" },
  extraArgs: { zh: "参数给多了", en: "Too many arguments" },
  badNumber: { zh: "不是合法数字", en: "Not a valid number" },
  badJson: { zh: "不是合法 JSON", en: "Not valid JSON" },
  badEnum: { zh: "取值不在允许范围里", en: "Value is not one of the allowed choices" },
  noServer: {
    zh: "NexusCore 服务端没在跑（--no-start 挡住了自动拉起）。先跑 nexuscore server start，或者去掉 --no-start。",
    en: "The NexusCore server is not running, and --no-start prevented starting it. Run `nexuscore server start`, or drop --no-start.",
  },
  startingServer: { zh: "服务端没在跑，正在拉起…", en: "Server is not running; starting it…" },
  serverStartFailed: { zh: "服务端拉不起来", en: "The server failed to start" },
  serverLog: { zh: "服务端日志", en: "Server log" },
  confirmPrompt: { zh: "确定要继续吗？[y/N] ", en: "Continue? [y/N] " },
  needsYes: {
    zh: "这是破坏性操作。终端不是交互式的，所以要显式带 --yes 才执行。",
    en: "This is destructive. The terminal is not interactive, so pass --yes to go ahead.",
  },
  aborted: { zh: "已取消，什么都没做。", en: "Cancelled; nothing was done." },
  empty: { zh: "（空）", en: "(empty)" },
  secretMissing: {
    zh: "没拿到密钥。密钥不许写在命令行里（会进 shell 历史和进程列表），用 --secret-env 变量名 或 --secret-stdin。",
    en: "No secret supplied. Secrets never go on the command line (shell history, process list); use --secret-env NAME or --secret-stdin.",
  },
  secretEnvEmpty: { zh: "这个环境变量是空的或不存在", en: "That environment variable is empty or unset" },
  requestFailed: { zh: "请求失败", en: "Request failed" },
  hint: { zh: "提示", en: "Hint" },
  turnFailed: { zh: "这一轮失败了", en: "The turn failed" },
  waitTimeout: {
    zh: "等超时了，这一轮可能还在跑。用 session events 接着看，或 session cancel 取消。",
    en: "Timed out waiting; the turn may still be running. Follow it with `session events`, or stop it with `session cancel`.",
  },
  fileNotFound: { zh: "读不了这个文件", en: "Cannot read this file" },
  wrote: { zh: "已写入", en: "Wrote" },
  alreadyRunning: { zh: "服务端已经在跑了", en: "The server is already running" },
  notRunning: { zh: "服务端没在跑", en: "The server is not running" },
  stopped: { zh: "服务端已停", en: "Server stopped" },
  staleRuntime: {
    zh: "runtime/server.json 还在，但那个进程已经不在了（上次大概是被强杀的）。下一条命令会自动拉起新的。",
    en: "runtime/server.json is still there, but that process is gone (it was probably killed). The next command will start a fresh server.",
  },
  stopWarning: {
    zh: "桌面应用如果开着，停服务端会让它断线，直到它或 CLI 重新拉起。",
    en: "If the desktop app is open, stopping the server disconnects it until the app or the CLI starts it again.",
  },
} as const;
