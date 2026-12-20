/**
 * A8 七家工具通道形态声明。证据等级不许混：验过的写验过，help 里有
 * 写 help 有，没测到的就标有限/未验证并写清解锁条件。UI 和模板的
 * 「工具不可用」最终都该读这里，别各写一份乐观文案。
 *
 * 证据：docs/evidence/a8-tool-bridge/（mcp-forms.json 是官方二进制
 * 帮助，*-mcp-init.json 是真连桥握手的 init 事件）。
 */

export interface HarnessToolChannel {
  harness: string;
  /** wired = 适配器真注入了；form_known = 形态有证据但没接；limited = 没有可靠接口或没测到。 */
  status: "wired" | "form_known" | "limited";
  transport: "mcp_stdio" | "controlled_cli" | "none";
  /** 这家怎么吃 MCP 配置（启动参数/配置文件/插件），一句话说清形状。 */
  form: string;
  evidence: "binary_handshake" | "binary_help" | "a2_probe" | "unverified";
  /** 没接通的家差哪一步；接通的写还没验的那半。 */
  next: string;
}

export const HARNESS_TOOL_CHANNELS: readonly HarnessToolChannel[] = [
  {
    harness: "claude-code",
    status: "wired",
    transport: "mcp_stdio",
    form: "--mcp-config <0600 文件> + --strict-mcp-config；-p 模式必须 --allowedTools 逐个放行 mcp__nexuscore__<工具>，不放行就被权限层拒",
    evidence: "binary_handshake",
    next: "真实模型调用见 real-call 证据；审批回调（--permission-prompt-tool）归 A7",
  },
  {
    harness: "cc-haha",
    status: "wired",
    transport: "mcp_stdio",
    form: "同族旗表：--mcp-config + --strict-mcp-config + --allowedTools（黑盒 help 与 init 事件证实，不是从源码推的）",
    evidence: "binary_handshake",
    next: "真实模型调用未单独验（供应商链路和 Claude 不同，等 A4 实例配置落地后同法跑）",
  },
  {
    harness: "codex",
    status: "form_known",
    transport: "mcp_stdio",
    form: "CODEX_HOME/config.toml 的 mcp_servers（codex mcp add -- <命令>，--env KEY=VALUE），或 -c dotted key 覆盖；app-server 是否吃同一份配置没测",
    evidence: "binary_help",
    next: "受管 CODEX_HOME 里写轮次级 config 的隔离方式要先定（不能污染用户 config.toml），再拿 app-server 握手验工具清单",
  },
  {
    harness: "antigravity",
    status: "form_known",
    transport: "mcp_stdio",
    form: "agy mcp add [--env K=V] [--type stdio] <name> <命令>，配置落点和 --settings 的关系没测",
    evidence: "binary_help",
    next: "这家现在连隔离都没有（C10），先隔离再谈注入；还要青柠本人登录一次",
  },
  {
    harness: "hermes",
    status: "form_known",
    transport: "mcp_stdio",
    form: "hermes mcp 子命令管连接（A2 installed-home help）；本轮探针时隔离 venv 缺 ruamel，没拿到 mcp add 的旗表",
    evidence: "a2_probe",
    next: "install_per_home 意味着每实例自己的 home 里配 MCP，先修探针环境再录旗表和握手",
  },
  {
    harness: "mcode",
    status: "limited",
    transport: "controlled_cli",
    form: "mcode mcp 只有 login/logout（远程 server 授权），exec 旗表里没有 MCP 配置入口；--config 显式 Runtime 配置里能不能声明 stdio server 没测",
    evidence: "binary_help",
    next: "先测 --config 的 MCP 声明；测不通就走受控 CLI 并在界面标「工具通道有限」",
  },
  {
    harness: "dsh",
    status: "limited",
    transport: "controlled_cli",
    form: "没有 mcp 子命令（dsh mcp 被当成 profile 名直接报错）；插件体系是 profile patch 层，MCP 大概率要写一个 dsh 插件或找官方插件",
    evidence: "binary_help",
    next: "逐槽插件归 C10/A12+；在那之前工具通道有限，模板明说调不了",
  },
] as const;

export function toolChannelOf(harness: string): HarnessToolChannel | undefined {
  return HARNESS_TOOL_CHANNELS.find((c) => c.harness === harness);
}
