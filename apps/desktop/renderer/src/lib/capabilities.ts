import type {
  AuthState,
  HarnessCapabilities,
  HarnessDescriptor,
  PatchSessionBody,
  SessionView,
} from "@nexuscore/contracts";
import { copy } from "../i18n/index.js";
import { commonText } from "../i18n/common.js";

/**
 * 执行器能力驱动的纯逻辑层：
 *  - resolveCapabilities：由 HarnessDescriptor 推导各选择器是否可用与禁用原因（不硬编码任何执行器取值）；
 *  - buildHarnessCorrection：草稿切换 harness 后，按新 descriptor 校正 PATCH 返回的会话快照；
 *  - 详情面板的展示辅助（能力标签、auth_state / version 文案、列表格式化）。
 */

export interface CapabilityState {
  readonly descriptor: HarnessDescriptor | undefined;
  readonly modelsSupported: boolean;
  readonly modelsReason: string | null;
  readonly efforts: readonly string[];
  readonly effortsSupported: boolean;
  readonly effortsReason: string | null;
  readonly permissionModes: readonly string[];
  readonly permissionsSupported: boolean;
  readonly permissionsReason: string | null;
  readonly slotsSupported: boolean;
  readonly profilesSupported: boolean;
}

export function resolveCapabilities(descriptor: HarnessDescriptor | undefined): CapabilityState {
  const capabilities = descriptor?.capabilities;
  const models = descriptor?.models ?? [];

  // BUG-A5-1：这里以前要求目录非空，目录空的五家连手填模型都被禁用，
  // 尽管适配器明明接受 model。capabilities.models 说的是「吃不吃模型参数」，
  // 目录空只是没得选，手填必须可用（标未验证）。modelsReason 因此只在
  // 真传不进去时才有话说。
  void models;
  const modelsSupported = capabilities !== undefined && capabilities.models;
  let modelsReason: string | null = null;
  if (!modelsSupported) {
    modelsReason = capabilities === undefined
      ? copy.capabilities.descriptorMissing
      : copy.capabilities.modelsUnsupported;
  }

  const efforts = capabilities?.efforts ?? [];
  const effortsSupported = capabilities !== undefined && efforts.length > 0;
  const effortsReason = effortsSupported
    ? null
    : capabilities === undefined
      ? copy.capabilities.descriptorMissing
      : copy.capabilities.effortsUnsupported;

  const permissionModes = capabilities?.permission_modes ?? [];
  const permissionsSupported = capabilities !== undefined && permissionModes.length > 0;
  const permissionsReason = permissionsSupported
    ? null
    : capabilities === undefined
      ? copy.capabilities.descriptorMissing
      : copy.capabilities.permissionsUnsupported;

  return {
    descriptor,
    modelsSupported,
    modelsReason,
    efforts,
    effortsSupported,
    effortsReason,
    permissionModes,
    permissionsSupported,
    permissionsReason,
    slotsSupported: capabilities?.slots === true,
    profilesSupported: capabilities?.profiles === true,
  };
}

export interface HarnessCorrectionFields {
  readonly model?: string | null;
  readonly effort?: string | null;
  readonly permission_mode?: string | null;
  readonly harness_slot?: string | null;
  readonly harness_profile?: string | null;
}

/**
 * 切换 harness 后对照新 descriptor 计算需要清空的字段：
 *  - capability 关闭（models=false）→ 清空 model；
 *  - effort / permission_mode 非空但不在新执行器支持列表内 → 清空；
 *  - slots / profiles 关闭但会话仍带着值 → 清空。
 * 模型列表内的自定义模型 ID 属合法能力（models=true），不在此清空（换 harness 后端会重置默认模型）。
 * 无需校正时返回 null。
 */
export function buildHarnessCorrection(
  session: SessionView,
  descriptor: HarnessDescriptor,
): PatchSessionBody | null {
  if (session.harness !== descriptor.id) return null;
  const caps = descriptor.capabilities;
  const patch: {
    model?: string | null;
    effort?: string | null;
    permission_mode?: string | null;
    harness_slot?: string | null;
    harness_profile?: string | null;
  } = {};

  if (!caps.models && session.model !== null) patch.model = null;
  if (session.effort !== null && !caps.efforts.includes(session.effort)) patch.effort = null;
  if (session.permission_mode !== null && !caps.permission_modes.includes(session.permission_mode)) {
    patch.permission_mode = null;
  }
  if (!caps.slots && session.harness_slot !== null) patch.harness_slot = null;
  if (!caps.profiles && session.harness_profile !== null) patch.harness_profile = null;

  if (
    patch.model === undefined &&
    patch.effort === undefined &&
    patch.permission_mode === undefined &&
    patch.harness_slot === undefined &&
    patch.harness_profile === undefined
  ) {
    return null;
  }
  return patch;
}

export type CapabilityTagKey = keyof Pick<
  HarnessCapabilities,
  "streaming" | "resume" | "cancel" | "models" | "slots" | "profiles"
>;

export interface CapabilityTag {
  readonly key: CapabilityTagKey;
  readonly label: string;
  readonly supported: boolean;
}

const CAPABILITY_TAG_DEFS: readonly { readonly key: CapabilityTagKey; readonly label: string }[] = [
  { key: "streaming", label: copy.harnessDetail.capability.streaming },
  { key: "resume", label: copy.harnessDetail.capability.resume },
  { key: "cancel", label: copy.harnessDetail.capability.cancel },
  { key: "models", label: copy.harnessDetail.capability.models },
  { key: "slots", label: copy.harnessDetail.capability.slots },
  { key: "profiles", label: copy.harnessDetail.capability.profiles },
];

export function capabilityTags(descriptor: HarnessDescriptor): CapabilityTag[] {
  return CAPABILITY_TAG_DEFS.map((definition) => ({
    key: definition.key,
    label: definition.label,
    supported: descriptor.capabilities[definition.key],
  }));
}

export function authStateLabel(state: AuthState): string {
  switch (state) {
    case "configured":
      return copy.harnessDetail.auth.configured;
    case "missing":
      return copy.harnessDetail.auth.missing;
    case "blocked":
      return copy.harnessDetail.auth.blocked;
    case "unknown":
    default:
      return copy.harnessDetail.auth.unknown;
  }
}

/** 版本展示：null（或空白）时明确提示未探测（规范禁跑 --version），不伪装成已知版本。 */
export function versionLabel(version: string | null): string {
  if (version === null || version.trim().length === 0) return copy.harnessDetail.versionUnknown;
  return version;
}

/** 字符串列表展示：空列表给出明确说明，非空用顿号连接。 */
export function formatValueList(values: readonly string[]): string {
  if (values.length === 0) return copy.harnessDetail.listEmpty;
  return values.join(commonText.listSep);
}
