/**
 * 子进程环境白名单（A4 / C5）。
 *
 * 以前七家全是 `{...process.env}`：服务端环境里的某家 Key、代理、
 * NEXUSCORE_AUTH_TOKEN、shell 里的云厂商密钥，每个模型子进程全看得见。
 * 模型有 shell，所以这不是理论问题——它 `env` 一下就全拿到了。
 *
 * 现在子进程 env = 基础白名单 + 实例声明的变量 + 本轮注入（受管 home、
 * 这个供应商的 Base URL/代理/凭据）。白名单按「不给它工具就跑不起来」
 * 的标准收，不按「给了大概没事」放。几个故意不给的：
 *
 * - 代理（HTTP_PROXY 等）：按供应商配，不再七家共享服务端的代理。
 * - DBUS_SESSION_BUS_ADDRESS / SSH_AUTH_SOCK / GPG_AGENT_INFO：
 *   拿到 D-Bus 地址就能问系统钥匙串要别的家的 Key。要 git ssh 的用户
 *   在实例声明里显式加，那是他自己的决定。
 * - NODE_OPTIONS / LD_PRELOAD / PYTHONSTARTUP 这类注入开关。
 * - 一切 NEXUSCORE_*。数据目录位置本身也不该告诉模型。
 */

const BASE_ENV_KEYS: readonly string[] = [
  // 通用
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LANGUAGE",
  "TZ",
  "TERM",
  "COLORTERM",
  "COLUMNS",
  "LINES",
  "TMPDIR",
  "TEMP",
  "TMP",
  "HOSTNAME",
  // 证书：企业代理/自签 CA 的机器上不给就全是 TLS 错误
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE",
  // XDG 基础目录（不含 RUNTIME_DIR，那里有 D-Bus 和钥匙串的 socket）
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  // Windows：少了这些 cmd.exe 和原生二进制会以很怪的方式失败
  "SystemRoot",
  "WINDIR",
  "ComSpec",
  "PATHEXT",
  "OS",
  "USERPROFILE",
  "USERNAME",
  "USERDOMAIN",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "PROGRAMDATA",
  "COMMONPROGRAMFILES",
  "COMMONPROGRAMFILES(X86)",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "PROCESSOR_IDENTIFIER",
  "HOMEDRIVE",
  "HOMEPATH",
  "SYSTEMDRIVE",
  "PUBLIC",
  "ALLUSERSPROFILE",
];

/** LC_ALL / LC_CTYPE 这类按前缀放行，其余一律点名。 */
const BASE_ENV_PREFIXES: readonly string[] = ["LC_"];

export function isBaseEnvKey(key: string): boolean {
  // Windows 的环境变量名不分大小写，Node 保留原始拼写（Path / PATH 都有）。
  const upper = key.toUpperCase();
  if (BASE_ENV_KEYS.some((known) => known.toUpperCase() === upper)) return true;
  return BASE_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

/**
 * 实例声明变量的闸。声明变量明文存数据库，所以秘密样子的键名一律拒绝：
 * Key 有凭据库这个正门，不许从声明变量这个口子绕回明文。
 * NEXUSCORE_* 和注入开关也拒——那不是用户想配的东西，是攻击面。
 */
const SECRET_LIKE_KEY = /(?:^|_)(?:API_?KEY|ACCESS_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_?KEY|CREDENTIAL|AUTH)(?:$|_)/i;
const FORBIDDEN_DECLARED = new Set([
  "NODE_OPTIONS",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "PYTHONSTARTUP",
  "PYTHONPATH",
  "RUBYOPT",
  "PERL5OPT",
]);

/** 名字里带 AUTH 但本身只是 socket 路径的。显式声明它就是用户的决定。 */
const DECLARED_EXCEPTIONS = new Set(["SSH_AUTH_SOCK", "GPG_AGENT_INFO"]);

export function declaredEnvProblem(key: string): string | null {
  const upper = key.toUpperCase();
  if (DECLARED_EXCEPTIONS.has(upper)) return null;
  if (upper.startsWith("NEXUSCORE_")) {
    return `${key} 是 NexusCore 自己的变量，不能声明给子进程`;
  }
  if (FORBIDDEN_DECLARED.has(upper)) {
    return `${key} 是运行时注入开关，不能声明；真需要的话这属于要单独讨论的事`;
  }
  if (SECRET_LIKE_KEY.test(key)) {
    return `${key} 看着像秘密。声明变量是明文存的，Key 请走供应商/实例的凭据录入`;
  }
  return null;
}

export interface ChildEnvParts {
  /** 服务端环境，默认 process.env。只从里面挑白名单。 */
  base?: NodeJS.ProcessEnv;
  /** 实例声明的变量（已过 declaredEnvProblem）。 */
  declared?: Record<string, string> | undefined;
  /** 本轮注入：受管 home、供应商地址/代理/凭据。优先级最高。 */
  injected?: Record<string, string | undefined> | undefined;
}

/**
 * 组装子进程环境。注入里值为 undefined 的键表示「确保没有」——
 * 比如官方端点的 Codex 要确保 OPENAI_BASE_URL 不在，而不是听天由命。
 */
export function assembleChildEnv(parts: ChildEnvParts = {}): NodeJS.ProcessEnv {
  const base = parts.base ?? process.env;
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined || !isBaseEnvKey(key)) continue;
    // Windows 的宿主拼写常是 Path，展开成普通对象后大小写就不再等价：
    // env["PATH"] 会是 undefined，注入 PATH 时还会留下两份互相打架的。
    // 白名单出去的键一律用表里的规范拼写。
    const canonical = BASE_ENV_KEYS.find((known) => known.toUpperCase() === key.toUpperCase()) ?? key;
    env[canonical] = value;
  }
  for (const [key, value] of Object.entries(parts.declared ?? {})) {
    // 防御第二道：就算数据库里被手改出一条秘密样子的声明，也不下发。
    if (declaredEnvProblem(key) === null) env[key] = value;
  }
  const injected = parts.injected ?? {};
  for (const [key, value] of Object.entries(injected)) {
    const upper = key.toUpperCase();
    // 清理来自 base/declared 的异大小写同名键，但保留 injected 自己显式双写的变量（如 HTTP_PROXY + http_proxy）。
    for (const existing of Object.keys(env)) {
      if (existing !== key && existing.toUpperCase() === upper && !Object.hasOwn(injected, existing)) {
        delete env[existing];
      }
    }
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

/** 供应商代理 → 子进程变量。大小写两份都给，各家工具认的不一样。 */
export function proxyEnv(proxy: string | null): Record<string, string> {
  if (proxy === null || proxy === "") return {};
  return {
    HTTP_PROXY: proxy,
    HTTPS_PROXY: proxy,
    http_proxy: proxy,
    https_proxy: proxy,
    NO_PROXY: "127.0.0.1,localhost,::1",
    no_proxy: "127.0.0.1,localhost,::1",
  };
}
