import type { CreateSessionBody, HarnessDescriptor, SessionView } from "@nexuscore/contracts";
import { localized } from "../i18n/locale.js";

export const sessionCopy = localized("session.copy", {
  settings: "会话设置",
  more: "更多设置",
  defaultModel: "默认模型",
  current: "当前值",
  modelRequired: "请输入模型 ID，或改选执行器默认模型。",
  titleBlank: "标题不能全为空格，不需要标题时请留空。",
  titleLimit: "标题最多 120 个字符。",
  titleCount: "{count} / 120",
  sending: "发送中…",
  enter: "Enter",
  newlineKey: "Shift + Enter",
} as const, {
  settings: "Session settings",
  more: "More settings",
  defaultModel: "default model",
  current: "Current value",
  modelRequired: "Enter a model ID, or switch back to the executor's default model.",
  titleBlank: "The title can't be all spaces. Leave it empty if you don't need one.",
  titleLimit: "Titles can be at most 120 characters.",
  titleCount: "{count} / 120",
  sending: "Sending…",
  enter: "Enter",
  newlineKey: "Shift + Enter",
});

export function validateSessionTitle(title: string): string | null {
  if (title.length > 120) return sessionCopy.titleLimit;
  if (title.length > 0 && title.trim().length === 0) return sessionCopy.titleBlank;
  return null;
}

export async function createSessionWithTitleValidation(
  title: string,
  body: CreateSessionBody,
  onCreate: (body: CreateSessionBody) => Promise<SessionView>,
): Promise<SessionView> {
  const validationError = validateSessionTitle(title);
  if (validationError !== null) throw new Error(validationError);
  return onCreate(body);
}

export function buildNewSessionBody(
  harness: HarnessDescriptor,
  input: {
    readonly title: string;
    readonly modelChoice: string;
    readonly customModel: string;
    readonly defaultModel: string;
    readonly customModelChoice: string;
    readonly effort: string;
    readonly permission: string;
    readonly slot: string;
    readonly profile: string;
    readonly workspace: string;
  },
): CreateSessionBody {
  const body: CreateSessionBody = { harness: harness.id };
  const title = input.title.trim();
  if (title.length > 0) body.title = title;
  if (harness.capabilities.models && input.modelChoice !== input.defaultModel) {
    const model = input.modelChoice === input.customModelChoice ? input.customModel.trim() : input.modelChoice;
    if (model.length > 0) body.model = model;
  }
  if (harness.capabilities.efforts.includes(input.effort)) body.effort = input.effort;
  if (harness.capabilities.permission_modes.includes(input.permission)) body.permission_mode = input.permission;
  if (harness.capabilities.slots) {
    const slot = input.slot.trim();
    if (slot.length > 0) body.harness_slot = slot;
  }
  if (harness.capabilities.profiles) {
    const profile = input.profile.trim();
    if (profile.length > 0) body.harness_profile = profile;
  }
  const workspace = input.workspace.trim();
  if (workspace.length > 0) body.workspace_path = workspace;
  return body;
}
