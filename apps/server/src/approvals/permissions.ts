/**
 * A7 权限预设 → 逐家原生旗标的映射声明（任务书 A7 第 2、3 条，SEC-04）。
 *
 * 以前用户看到的是七套互不一致的原生档位，默认值还藏在各适配器里：
 * Codex 没指定权限就 workspace-write + 永不询问（BUG-A7-1），Claude
 * 没指定就什么旗都不传（-p 里没人应答，写文件直接被原生拒）。现在
 * runtime 每轮先在这里把预设解析成这家的原生旗、审批通道和降级说明，
 * 适配器照着拼；表达不了的预设在建轮次之前就拒绝并说清为什么，
 * 不降级成「大概差不多」，更不靠提示词劝模型自觉——只读是沙箱和
 * 工具清单的事，不是文风问题。
 *
 * 每条映射的证据等级写在注释里。真跑过的才敢说真跑过：
 * - claude-code：--permission-prompt-tool 黑盒确认存在（2.1.353，
 *   未知旗会报错它没报），逐动作审批和只读负例在 A7 真测里跑。
 * - codex：app-server 审批 RPC 形状来自旧客户端核实和 A2 探针；
 *   没有 OpenAI 账号，真模型链路没跑过（报告里标阻塞），通道用
 *   协议级假进程测，负例的首次定性等账号。
 * - dsh：--approval-policy ask/never、--add-dir 静态确认
 *   （HARNESS_SHAPES），headless 里 ask 没人应答，所以一律 never
 *   靠沙箱硬扛，明说不能逐动作审批。
 * - cc-haha：只用官方二进制黑盒。--permission-prompt-tool 没黑盒
 *   验证过之前不声明通道，先按权限模式硬扛并标有限。
 * - mcode / antigravity / hermes：没有原生审批通道。mcode 的
 *   smart/full/off、AG 的 plan 语义都没真测过，降级说明里写清。
 */
import {
  DEFAULT_PERMISSION_PRESET,
  ERROR_CODES,
  FULL_ACCESS_NATIVE_MODES,
  isPermissionPreset,
  loc,
  type ApprovalChannel,
  type LocalizedText,
  type PermissionPreset,
  type ResolvedPermission,
} from "@nexuscore/contracts";
import { HttpError } from "../errors.js";
import { localized } from "../locale.js";

/** 一家对一个预设的声明。unsupported 非空 = 运行前拒绝，值是给用户的人话。 */
interface PresetMapping {
  native_mode: string | null;
  approval_policy: string | null;
  // 降级和不支持说明是声明本身，界面照着显示、不自己编，所以双版写在这里。
  degradation: LocalizedText | null;
  unsupported?: LocalizedText;
}

interface HarnessPermissionDeclaration {
  /** 这家逐动作审批的通道（预设需要问的时候才真用上）。 */
  channel: ApprovalChannel;
  /** 原生档位清单（旧会话显式选的校验归适配器，这里只认是不是原生档）。 */
  native_modes: readonly string[];
  presets: Record<PermissionPreset, PresetMapping>;
  /** 显式原生档位时审批策略旗怎么给（通道照接，不因为旧会话就关审批）。 */
  legacy_approval_policy: (mode: string) => string | null;
}

const NO_CHANNEL = loc(
  "这家没有逐动作审批通道，只能事前定权限档位；NexusCore 不假装能逐个问你",
  "This executor has no per-action approval channel, so the permission mode can only be set in advance; NexusCore won't pretend it can ask you about each action",
);
/** 「没通道」加这家自己的后半句，两门语言一起拼，免得各处手拼一遍。 */
const noChannel = (zh: string, en: string): LocalizedText =>
  loc(`${NO_CHANNEL["zh-CN"]}${zh}`, `${NO_CHANNEL.en}${en}`);

const DECLARATIONS: Record<string, HarnessPermissionDeclaration> = {
  "claude-code": {
    channel: "permission_prompt_tool",
    native_modes: ["default", "acceptEdits", "plan", "dontAsk", "bypassPermissions", "manual", "auto"],
    presets: {
      // plan 模式 + 写工具进 --disallowedTools（适配器拼旗时加）。
      // 光 plan 还留着 Bash，只读负例要的是「文件不许变」，两道一起上。
      read_only: { native_mode: "plan", approval_policy: null, degradation: null },
      // acceptEdits：工作区内编辑自动，Bash、工作区外写、网络走
      // --permission-prompt-tool 进 NexusCore 收件箱。
      workspace: { native_mode: "acceptEdits", approval_policy: null, degradation: null },
      ask: { native_mode: "default", approval_policy: null, degradation: null },
      full_access: { native_mode: "bypassPermissions", approval_policy: null, degradation: null },
    },
    legacy_approval_policy: () => null,
  },
  codex: {
    channel: "native_rpc",
    native_modes: ["read-only", "workspace-write", "danger-full-access"],
    presets: {
      // 只读不留提权口：read-only 沙箱 + never，模型想写也问不出来。
      // 用户要让它写就换预设，别在只读里偷偷开后门。
      read_only: { native_mode: "read-only", approval_policy: "never", degradation: null },
      workspace: { native_mode: "workspace-write", approval_policy: "on-request", degradation: null },
      // untrusted：只有可信只读命令免批，其余都问。
      ask: { native_mode: "workspace-write", approval_policy: "untrusted", degradation: null },
      full_access: { native_mode: "danger-full-access", approval_policy: "never", degradation: null },
    },
    // 旧会话显式选了沙箱档位：审批照接（on-request），只有 danger 档
    // 本来就是不问的。以前这里写死 never，那正是 BUG-A7-1 的一半。
    legacy_approval_policy: (mode) => (mode === "danger-full-access" ? "never" : "on-request"),
  },
  "cc-haha": {
    // --permission-prompt-tool 没对 cc-haha 官方二进制黑盒验证过，
    // 验证之前不声明。-p 里没人应答的询问会被原生自动拒绝，
    // 所以 workspace 预设下 Bash 等要问的动作实际跑不了——明说。
    channel: "none",
    native_modes: ["default", "acceptEdits", "plan", "dontAsk", "bypassPermissions", "auto"], // auto 是权限档（A9 --help 实测），effort 的 auto 才是硬错误
    presets: {
      read_only: {
        native_mode: "plan",
        approval_policy: null,
        degradation: loc("cc-haha 的 plan 模式没黑盒验证过只读强度（写工具也没法确认能禁），只读是未验证的", "cc-haha's plan mode hasn't been black-box verified for read-only strength (and there's no way to confirm write tools can be banned), so read-only here is unverified"),
      },
      workspace: {
        native_mode: "acceptEdits",
        approval_policy: null,
        degradation: noChannel("（--permission-prompt-tool 待黑盒验证）；要询问的动作会被原生自动拒绝，不会偷偷放行", " (--permission-prompt-tool still needs black-box verification). Actions that would prompt get refused by the tool itself; nothing slips through quietly"),
      },
      ask: {
        native_mode: null,
        approval_policy: null,
        degradation: null,
        unsupported: loc("cc-haha 的逐动作审批通道还没黑盒验证，「每个动作都问」现在表达不了。改用工作区预设，或等通道验证完", "cc-haha's per-action approval channel hasn't been black-box verified yet, so “ask about every action” can't be expressed right now. Use the workspace preset, or wait until the channel is verified"),
      },
      full_access: { native_mode: "bypassPermissions", approval_policy: null, degradation: null },
    },
    legacy_approval_policy: () => null,
  },
  dsh: {
    // headless 里 --approval-policy ask 没人应答（没有回调给宿主的
    // 通道），所以 ask 不是审批、是挂起或自动拒，行为没真测过。
    // 诚实做法：沙箱定边界 + never，越界直接失败而不是假装问过。
    channel: "none",
    native_modes: ["read-only", "workspace-write", "danger-full-access"], // plan-mode 是旧广告编的（A2/A5/A9），存量会话由适配器当场拒
    presets: {
      read_only: {
        native_mode: "read-only",
        approval_policy: "never",
        degradation: loc("只有带权限旗的槽位（0.2.2 起）能强制只读，旧槽位会在运行前被拒绝；只读强度没真模型验过", "Only slots with permission flags (0.2.2 and up) can enforce read-only; older slots get refused before the run. The read-only strength hasn't been checked with a real model"),
      },
      workspace: {
        native_mode: "workspace-write",
        approval_policy: "never",
        degradation: noChannel("；工作区外动作会被沙箱直接拒绝，不会来问你", ". Actions outside the workspace get refused by the sandbox outright; nobody comes to ask you"),
      },
      ask: {
        native_mode: null,
        approval_policy: null,
        degradation: null,
        unsupported: loc("DSH headless 没有把审批回调给宿主的通道，「每个动作都问」表达不了。改用工作区预设（沙箱硬扛）", "DSH headless has no channel to call the host back for approvals, so “ask about every action” can't be expressed. Use the workspace preset, where the sandbox holds the line"),
      },
      full_access: { native_mode: "danger-full-access", approval_policy: "never", degradation: null },
    },
    legacy_approval_policy: () => "never",
  },
  mcode: {
    // exec 的 --permission ask 直接抛错（需要交互宿主），smart/full/off
    // 的确切语义没真测过。没有只读档，就不许把 smart 说成只读。
    channel: "none",
    native_modes: ["smart", "full", "off"],
    presets: {
      read_only: {
        native_mode: null,
        approval_policy: null,
        degradation: null,
        unsupported: loc("MiniMax Code 的 exec 没有只读档（smart/full/off 都不是只读），NexusCore 不拿 smart 冒充。只读任务换一家", "MiniMax Code's exec has no read-only mode (smart/full/off aren't read-only), and NexusCore won't pass smart off as one. Give read-only tasks to another executor"),
      },
      workspace: {
        native_mode: "smart",
        approval_policy: null,
        degradation: noChannel("；smart 是它自己的判断，工作区边界没真测过，不保证越界会被拦", ". smart is its own judgment, and the workspace boundary hasn't been run for real, so there's no promise that crossing it gets stopped"),
      },
      ask: {
        native_mode: null,
        approval_policy: null,
        degradation: null,
        unsupported: loc("MiniMax Code exec 的 ask 需要交互宿主、直接抛错，「每个动作都问」表达不了", "MiniMax Code exec's ask needs an interactive host and throws immediately, so “ask about every action” can't be expressed"),
      },
      full_access: { native_mode: "full", approval_policy: null, degradation: null },
    },
    legacy_approval_policy: () => null,
  },
  antigravity: {
    channel: "none",
    native_modes: ["accept-edits", "plan", "auto"],
    presets: {
      read_only: {
        native_mode: "plan",
        approval_policy: null,
        degradation: loc("Antigravity 的 plan 模式没真测过只读强度（没账号），只读是未验证的", "Antigravity's plan mode hasn't been checked for read-only strength with a real run (no account), so read-only here is unverified"),
      },
      workspace: {
        native_mode: "accept-edits",
        approval_policy: null,
        degradation: noChannel("；accept-edits 的工作区边界没真测过", ". The workspace boundary of accept-edits hasn't been run for real"),
      },
      ask: {
        native_mode: null,
        approval_policy: null,
        degradation: null,
        unsupported: loc("Antigravity 没有逐动作审批通道，「每个动作都问」表达不了", "Antigravity has no per-action approval channel, so “ask about every action” can't be expressed"),
      },
      full_access: {
        native_mode: "auto",
        approval_policy: null,
        degradation: loc("auto 是 Antigravity 最放任的模式，但它到底放多开没真测过", "auto is Antigravity's most permissive mode, but how far it actually opens up hasn't been run for real"),
      },
    },
    legacy_approval_policy: () => null,
  },
  hermes: {
    // 适配器以前直接拒绝一切权限模式，等于主力执行器没有只读还不说清。
    // 现在：只读和逐动作问在运行前明确拒绝（限制它能接的任务类型），
    // 工作区预设能跑但每轮明说没有强制。真解决归 A14（--safe-mode
    // 语义待真测），这一包不编。
    channel: "none",
    native_modes: [],
    presets: {
      read_only: {
        native_mode: null,
        approval_policy: null,
        degradation: null,
        unsupported: loc("Hermes 没有权限模式，只读强制不了。只读任务换一家，或者明知它能写也要用就选工作区预设", "Hermes has no permission modes, so read-only can't be enforced. Give read-only tasks to another executor, or pick the workspace preset knowing full well that it can write"),
      },
      workspace: {
        native_mode: null,
        approval_policy: null,
        degradation: loc("Hermes 没有权限模式也没有审批通道：工作区预设对它只是标签，它实际能写能跑命令、不会问你", "Hermes has neither permission modes nor an approval channel: the workspace preset is only a label for it. In practice it can write, it can run commands, and it won't ask you"),
      },
      ask: {
        native_mode: null,
        approval_policy: null,
        degradation: null,
        unsupported: loc("Hermes 没有逐动作审批通道，「每个动作都问」表达不了", "Hermes has no per-action approval channel, so “ask about every action” can't be expressed"),
      },
      full_access: {
        native_mode: null,
        approval_policy: null,
        degradation: loc("Hermes 本来就没有权限闸，完全放行和工作区预设对它没区别", "Hermes never had a permission gate, so full access and the workspace preset make no difference to it"),
      },
    },
    legacy_approval_policy: () => null,
  },
  mock: {
    channel: "none",
    native_modes: ["default", "plan"],
    presets: {
      read_only: { native_mode: "plan", approval_policy: null, degradation: null },
      workspace: { native_mode: "default", approval_policy: null, degradation: null },
      ask: { native_mode: "default", approval_policy: null, degradation: null },
      full_access: { native_mode: "default", approval_policy: null, degradation: null },
    },
    legacy_approval_policy: () => null,
  },
};

/** 这家的权限声明（能力矩阵和 UI 文案也从这里取，单一事实源）。 */
export function permissionDeclaration(harness: string): {
  channel: ApprovalChannel;
  presets: Record<PermissionPreset, { degradation: string | null; unsupported: string | null }>;
} | null {
  const declaration = DECLARATIONS[harness];
  if (declaration === undefined) return null;
  return {
    channel: declaration.channel,
    presets: Object.fromEntries(
      Object.entries(declaration.presets).map(([preset, mapping]) => [
        preset,
        { degradation: localized(mapping.degradation), unsupported: mapping.unsupported ? localized(mapping.unsupported) : null },
      ]),
    ) as Record<PermissionPreset, { degradation: string | null; unsupported: string | null }>,
  };
}

export function isFullAccessChoice(mode: string | null | undefined): boolean {
  return (
    mode === "full_access" ||
    (mode !== null && mode !== undefined && (FULL_ACCESS_NATIVE_MODES as readonly string[]).includes(mode))
  );
}

/**
 * 会话里存的选择 → 这一轮的原生旗。
 *
 * - 没选（null/空）：落到推荐默认「工作区内自动、工作区外和网络要批」。
 *   这是 BUG-A7-1 的修法核心：没指定权限不等于没给权限，也不等于全给。
 * - 预设名：按映射表；表达不了当场抛，轮次压根不建。
 * - 旧原生档位：尊重显式选择，但审批通道照接。
 * - 认不出来的字符串：原样交给适配器校验（它会拒），这里不猜。
 * 没登记的家（测试适配器等）：不发明旗标，native_mode 原样透传。
 */
export function resolvePermission(
  harness: string,
  stored: string | null | undefined,
  workspacePath: string | null,
): ResolvedPermission {
  const choice = stored === "" ? null : (stored ?? null);
  const declaration = DECLARATIONS[harness];
  if (declaration === undefined) {
    return {
      preset: isPermissionPreset(choice) ? choice : DEFAULT_PERMISSION_PRESET,
      native_mode: isPermissionPreset(choice) ? null : choice,
      approval_policy: null,
      approval_channel: "none",
      degradation: null,
      legacy_native_mode: isPermissionPreset(choice) ? null : choice,
      additional_dirs: [],
    };
  }

  if (choice !== null && !isPermissionPreset(choice)) {
    // 显式原生档位（或垃圾字符串，适配器会拒）。
    const known = declaration.native_modes.includes(choice);
    return {
      preset: DEFAULT_PERMISSION_PRESET,
      native_mode: choice,
      approval_policy: known ? declaration.legacy_approval_policy(choice) : null,
      approval_channel:
        known && !isFullAccessChoice(choice) ? declaration.channel : "none",
      degradation: null,
      legacy_native_mode: choice,
      additional_dirs: [],
    };
  }

  const preset = choice ?? DEFAULT_PERMISSION_PRESET;
  const mapping = declaration.presets[preset];
  if (mapping.unsupported !== undefined) {
    throw new HttpError(
      ERROR_CODES.APPROVAL_PRESET_UNSUPPORTED,
      mapping.unsupported,
      loc("换个权限预设，或者换一家能表达它的执行器", "Pick a different permission preset, or an executor that can express this one"),
      { harness, preset },
    );
  }
  return {
    preset,
    native_mode: mapping.native_mode,
    approval_policy: mapping.approval_policy,
    // 只读和完全放行都不问：只读问了就是留提权口，完全放行问了是骗人。
    approval_channel:
      preset === "workspace" || preset === "ask" ? declaration.channel : "none",
    degradation: localized(mapping.degradation),
    legacy_native_mode: null,
    // BUG-A7-2：dsh 的 --add-dir 只在 workspace-write 下有意义，
    // 工作区就是那个附加目录（cwd 之外的工作区也算工作区内）。
    additional_dirs:
      harness === "dsh" && mapping.native_mode === "workspace-write" && workspacePath
        ? [workspacePath]
        : [],
  };
}
