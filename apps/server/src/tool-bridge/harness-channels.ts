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
    status: "wired",
    transport: "mcp_stdio",
    form: "app-server 启动参数 -c mcp_servers.nexuscore.command/args/env，不污染 config.toml；mcpServerStatus/list 真连上并列出工具",
    evidence: "binary_handshake",
    next: "2026-12-22 codex 0.179.0 完整发行包（含同级 codex-code-mode-host）已真跑通 nexus_status.session（tool_bridge_audit=ok，证据 docs/evidence/stage9-codex-live/conformance-codex-0.179.0.json）；宿主 0.164.0-alpha.9 缺同级二进制仍 fail closed",
  },
  {
    harness: "antigravity",
    status: "wired",
    transport: "mcp_stdio",
    form: "受管 HOME 下 .gemini/config/mcp_config.json + --no-server + 会话级 --settings permissions.allow 逐工具精确放行 mcp(<server>/<tool>)（永不改用户 settings.json，不用 mcp(*) 通配）；轮末原文恢复",
    evidence: "binary_handshake",
    next: "2026-12-21 agy 1.6.1 已真跑通 nexus_status.session（tool_bridge_audit=ok，证据 docs/evidence/stage8-real-chain/agy-bridge-whitelist-result.json）；写入类团队工具可继续按需复核",
  },
  {
    harness: "hermes",
    status: "limited",
    transport: "mcp_stdio",
    form: "config.yaml 的 mcp_servers 本身真能调（探针 token 正确到达），但每目录常驻 gateway 守护进程会缓存启动那一刻的环境",
    evidence: "a2_probe",
    next: "故意不接：静态配置加每轮 env 在守护进程下会吃旧环境，有跨轮身份串桥风险。要接得先解决守护进程生命周期",
  },
  {
    harness: "mcode",
    status: "wired",
    transport: "mcp_stdio",
    form: "数据目录 mcp.json 只写命令，stdio server 继承 exec 环境拿本轮桥配置",
    evidence: "binary_handshake",
    next: "真模型已调通状态工具（stage6 证据）；项目级 .mcp.json 也会被它加载",
  },
  {
    harness: "dsh",
    status: "wired",
    transport: "mcp_stdio",
    form: "每轮 Cordis patch 用 - insert: 插 @deepseek-ai/dsh-mcp-client，桥路径显式进 config.env",
    evidence: "binary_handshake",
    next: "真模型已调通状态工具（stage6 证据）",
  },
] as const;

export function toolChannelOf(harness: string): HarnessToolChannel | undefined {
  return HARNESS_TOOL_CHANNELS.find((c) => c.harness === harness);
}
