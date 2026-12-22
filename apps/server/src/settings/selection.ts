import { type LocalizedText,
  ERROR_CODES,
  HARNESS_MODEL_SUPPORT,
  isPermissionPreset,
  type HarnessDescriptor,
  type SlotCapability,
} from "@nexuscore/contracts";
import { permissionDeclaration, resolvePermission } from "../approvals/permissions.js";
import { HttpError } from "../errors.js";
import { loc } from "@nexuscore/contracts";
import { localized } from "../locale.js";

/**
 * A5：一个会话/实例的选择到底合不合法，一处判定。
 *
 * 界面按 `capabilitiesFor` 收窄选项，服务端建会话时按 `validateSelection`
 * 再验一遍——两处共用同一份槽位能力，所以「界面能选、接口拒绝」和
 * 「界面拦了、接口放行」都不会发生。CFG-08 的题中之义就是后半句：
 * 写错当场报错，不等发消息时子进程炸。
 *
 * 模型是唯一的宽松项，而且宽松得有理由：目录不完整是常态（订阅家没登录
 * 就没目录），手填模型 ID 是本来能用的路径（BUG-A5-1）。所以模型只查
 * 「这家吃不吃模型参数」和形状，不查在不在目录里；不在目录里的由调用方
 * 标未验证。effort 和权限不一样——合法值是探针给的有限清单，错了就是错了。
 */

/** 适配器可选暴露的槽位能力（目前只有 dsh 有包内特征这种真判据）。 */
export interface AdapterSlotCapability extends SlotCapability {
  default_profile?: string;
  home?: string;
}

export function slotCapabilitiesOf(adapter: unknown): AdapterSlotCapability[] {
  const candidate = adapter as { slotCapabilities?: () => AdapterSlotCapability[] };
  if (typeof candidate.slotCapabilities !== "function") return [];
  try {
    return candidate.slotCapabilities();
  } catch {
    return [];
  }
}

export interface ResolvedCapabilities {
  acceptsModel: boolean;
  efforts: string[];
  permissionModes: string[];
  permissionNote: string | null;
  slots: AdapterSlotCapability[];
  notes: string[];
}

/**
 * 按（可选的）槽位算真实能力。选了槽位就用那个槽位的；没选而槽位之间
 * 能力不一致时给交集并说清——交集之外的权限不是不能用，是得先选槽位。
 */
export function capabilitiesFor(
  descriptor: HarnessDescriptor,
  adapter: unknown,
  slot: string | null,
  installSlots: SlotCapability[] = [],
): ResolvedCapabilities {
  const caps = descriptor.capabilities;
  const support = HARNESS_MODEL_SUPPORT[descriptor.id];
  // 声明表优先（它记的是探针结论）；没登记的家（测试假适配器）退到描述符。
  const acceptsModel = support?.accepts_model ?? caps.models;
  const adapterSlots = slotCapabilitiesOf(adapter);
  const slots = adapterSlots.length > 0 ? adapterSlots : installSlots;
  const notes: string[] = [];
  let permissionModes = [...caps.permission_modes];
  let permissionNote: string | null = null;

  if (adapterSlots.length > 0) {
    const chosen = slot === null ? undefined : adapterSlots.find((item) => item.id === slot);
    if (chosen !== undefined) {
      permissionModes = [...chosen.permission_modes];
      permissionNote = chosen.note;
      if (!chosen.usable) notes.push(chosen.note ?? localized(loc(`槽位 ${chosen.id} 跑不了`, `Slot ${chosen.id} can't run`)));
    } else if (slot !== null) {
      permissionModes = [];
      permissionNote = localized(loc(
        `槽位 ${slot} 不存在（现有：${adapterSlots.map((s) => s.id).join("、") || "无"}）`,
        `Slot ${slot} doesn't exist (existing: ${adapterSlots.map((s) => s.id).join(", ") || "none"})`,
      ));
    } else {
      const usable = adapterSlots.filter((item) => item.usable);
      const first = usable[0];
      permissionModes =
        first === undefined
          ? []
          : first.permission_modes.filter((mode) =>
              usable.every((item) => item.permission_modes.includes(mode)),
            );
      const richer = usable.filter((item) => item.permission_modes.length > permissionModes.length);
      if (richer.length > 0) {
        const listed = (zh: boolean) => usable
          .map((item) => zh
            ? `${item.id}（${item.version ?? "?"}）${item.permission_modes.length > 0 ? "有权限旗" : "没权限旗"}`
            : `${item.id} (${item.version ?? "?"}) ${item.permission_modes.length > 0 ? "has permission flags" : "has no permission flags"}`)
          .join(zh ? "、" : ", ");
        permissionNote = localized(loc(
          `槽位之间权限能力不一致：${listed(true)}。没选槽位时这里只给所有槽位都支持的；选定槽位后按那个槽位给。`,
          `Slots don't agree on permission capabilities: ${listed(false)}. With no slot picked, this offers only what every slot supports; pick a slot and it follows that slot.`,
        ));
      }
    }
  }
  if (!acceptsModel && support !== undefined) notes.push(localized(support.catalog_note ?? support.model_channel));
  if (caps.efforts.length === 0 && support !== undefined) notes.push(localized(support.effort_note));
  return { acceptsModel, efforts: [...caps.efforts], permissionModes, permissionNote, slots, notes };
}

export interface SessionSelection {
  model?: string | null | undefined;
  effort?: string | null | undefined;
  permission_mode?: string | null | undefined;
  harness_slot?: string | null | undefined;
  harness_profile?: string | null | undefined;
}

/** 模型 ID 的形状闸：不许空白、不许控制字符、不许长得像命令行旗。 */
export function assertModelShape(model: string): void {
  if (model.trim() !== model || model.length === 0 || model.length > 200 || /[\s\u0000-\u001f]/.test(model) || model.startsWith("-")) {
    throw new HttpError(
      ERROR_CODES.VALIDATION_INVALID_REQUEST,
      loc(`模型 ID「${model.slice(0, 60)}」形状不合法`, `Model ID “${model.slice(0, 60)}” isn't in a valid shape`),
      loc("模型 ID 不能带空格或控制字符，也不能以 - 开头。复制供应商目录里的原样 ID。", "A model ID can't carry spaces or control characters, and it can't start with -. Copy the exact ID from the provider catalog."),
    );
  }
}

/**
 * 建会话/改会话/绑成员共用的校验。抛 HttpError，消息要能直接摆给用户看：
 * 哪一项错、合法值是什么、下一步干什么。
 */
export function validateSelection(
  descriptor: HarnessDescriptor,
  adapter: unknown,
  selection: SessionSelection,
): void {
  const caps = descriptor.capabilities;
  const harness = descriptor.id;
  const invalid = (message: string | LocalizedText, hint: string | LocalizedText | null): HttpError =>
    new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST, message, hint);

  const slot = selection.harness_slot ?? null;
  if (slot !== null) {
    if (!caps.slots) throw invalid(loc(`${harness} 没有槽位，槽位 ${slot} 用不上`, `${harness} has no slots, so slot ${slot} can't apply`), loc("清空槽位再建", "Clear the slot and create again"));
    const known = slotCapabilitiesOf(adapter);
    if (known.length > 0) {
      const chosen = known.find((item) => item.id === slot);
      if (chosen === undefined) {
        throw invalid(
          loc(`槽位 ${slot} 不存在`, `Slot ${slot} doesn't exist`),
          loc(`现有槽位：${known.map((s) => `${s.id}（${s.version ?? "?"}）`).join("、")}。槽位在设置里选，不用手打。`, `Existing slots: ${known.map((s) => `${s.id} (${s.version ?? "?"})`).join(", ")}. Slots are picked in Settings, not typed by hand.`),
        );
      }
      if (!chosen.usable) {
        throw invalid(loc(`槽位 ${slot} 跑不了`, `Slot ${slot} can't run`), chosen.note ?? loc("换一个槽位", "Pick another slot"));
      }
    }
  }
  if (selection.harness_profile != null && !caps.profiles) {
    throw invalid(loc(`${harness} 没有 Profile`, `${harness} has no Profiles`), loc("清空 Profile 再建", "Clear the Profile and create again"));
  }

  const resolved = capabilitiesFor(descriptor, adapter, slot);
  if (selection.effort != null && !resolved.efforts.includes(selection.effort)) {
    throw invalid(
      loc(`effort ${selection.effort} 不属于 ${harness}`, `Effort ${selection.effort} doesn't belong to ${harness}`),
      resolved.efforts.length > 0
        ? loc(
            `合法值：${resolved.efforts.join(" / ")}${HARNESS_MODEL_SUPPORT[harness] ? `。${HARNESS_MODEL_SUPPORT[harness]!.effort_note["zh-CN"]}` : ""}`,
            `Legal values: ${resolved.efforts.join(" / ")}${HARNESS_MODEL_SUPPORT[harness] ? `. ${HARNESS_MODEL_SUPPORT[harness]!.effort_note.en}` : ""}`,
          )
        : (HARNESS_MODEL_SUPPORT[harness]?.effort_note ?? loc("这家不支持设置 effort", "This executor doesn't support setting effort")),
    );
  }
  if (selection.permission_mode != null && isPermissionPreset(selection.permission_mode)) {
    // A7 接缝：统一预设不是原生档，拿原生清单验它会把合法选择全拒了。
    // 预设的合法性由 A7 声明定：表达不了的（Hermes 只读、各家没有
    // 通道的「每个动作都问」）在建会话时就当场拒，别等发消息才发现。
    // 没登记的家（测试替身）不发明限制，runtime 那边也按透传处理。
    if (permissionDeclaration(harness) !== null) {
      const resolvedPermission = resolvePermission(harness, selection.permission_mode, null);
      // 槽位收窄对预设照样算：只读落到没权限旗的槽位上就是没闸，
      // 适配器运行前会拒，建会话时先说清。工作区/完全放行在旧槽位
      // 上能跑（每轮警告没有沙箱），这里不替适配器收紧。
      if (
        selection.permission_mode === "read_only" &&
        resolvedPermission.native_mode !== null &&
        resolved.slots.length > 0 &&
        !resolved.permissionModes.includes(resolvedPermission.native_mode)
      ) {
        const supporting = resolved.slots.filter(
          (item) => item.usable && item.permission_modes.includes(resolvedPermission.native_mode!),
        );
        throw invalid(
          slot === null
            ? loc("只读预设不是每个槽位都支持，得先选槽位", "The read-only preset isn't supported by every slot, so pick a slot first")
            : loc(`槽位 ${slot} 没有权限旗，只读预设在它上面强制不了`, `Slot ${slot} has no permission flags, so the read-only preset can't be enforced on it`),
          supporting.length > 0
            ? loc(
                `带权限旗的槽位：${supporting.map((s) => `${s.id}（${s.version ?? "?"}）`).join("、")}。${resolved.permissionNote ?? ""}`,
                `Slots with permission flags: ${supporting.map((s) => `${s.id} (${s.version ?? "?"})`).join(", ")}. ${resolved.permissionNote ?? ""}`,
              )
            : (resolved.permissionNote ?? loc("换带权限旗的槽位，或者换一家能强制只读的执行器", "Switch to a slot with permission flags, or to an executor that can enforce read-only")),
        );
      }
    }
  } else if (selection.permission_mode != null && !resolved.permissionModes.includes(selection.permission_mode)) {
    // 没选槽位时交集为空、但某个槽位其实支持：这时候该说的是「先选槽位」，
    // 不是「这家不支持」。两种错的下一步完全不同。
    const supporting = resolved.slots.filter(
      (item) => item.usable && item.permission_modes.includes(selection.permission_mode!),
    );
    if (slot === null && supporting.length > 0) {
      throw invalid(
        loc(`权限 ${selection.permission_mode} 不是每个槽位都支持，得先选槽位`, `Permission ${selection.permission_mode} isn't supported by every slot, so pick a slot first`),
        loc(`支持它的槽位：${supporting.map((s) => `${s.id}（${s.version ?? "?"}）`).join("、")}。${resolved.permissionNote ?? ""}`, `Slots that support it: ${supporting.map((s) => `${s.id} (${s.version ?? "?"})`).join(", ")}. ${resolved.permissionNote ?? ""}`),
      );
    }
    throw invalid(
      slot === null
        ? loc(`权限模式 ${selection.permission_mode} 不属于 ${harness}`, `Permission mode ${selection.permission_mode} doesn't belong to ${harness}`)
        : loc(`槽位 ${slot} 不支持权限模式 ${selection.permission_mode}`, `Slot ${slot} doesn't support permission mode ${selection.permission_mode}`),
      resolved.permissionModes.length > 0
        ? loc(
            `这个${slot === null ? "执行器" : "槽位"}能用的：${resolved.permissionModes.join(" / ")}`,
            `What this ${slot === null ? "executor" : "slot"} can use: ${resolved.permissionModes.join(" / ")}`,
          )
        : (resolved.permissionNote ?? loc("这家不支持设置权限模式，权限只能靠它自己的配置", "This executor doesn't support setting a permission mode; permissions come from its own configuration")),
    );
  }
  if (selection.model != null) {
    assertModelShape(selection.model);
    if (!resolved.acceptsModel) {
      throw invalid(
        loc(`${harness} 传不进模型，模型 ${selection.model} 不会生效`, `${harness} can't take a model, so model ${selection.model} wouldn't take effect`),
        HARNESS_MODEL_SUPPORT[harness]?.catalog_note ?? loc("这家的模型由它自己的配置决定，NexusCore 现在传不进去。清空模型再建。", "This executor's own configuration decides its model, and NexusCore can't pass one in right now. Clear the model and create again."),
      );
    }
  }
}
