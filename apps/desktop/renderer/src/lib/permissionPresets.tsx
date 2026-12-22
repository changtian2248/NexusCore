/**
 * 第三阶段接缝：A7 统一预设进 A5 的两个表单（新建会话、实例默认）。
 *
 * 会话头（SessionHeader）先接了预设，新建和实例表单还只摆七套原生档——
 * 用户建会话时选不到「只读」，建完又能在会话头选，两处对不上。预设在
 * 这家实际意味着什么（降级/表达不了）只认服务端声明，界面不自己编：
 * 表达不了的预设摆出来但禁用并写清为什么，藏起来用户只会以为功能没了。
 * 原生档保留在下面，旧习惯不用改；完全放行无论预设还是原生档都要确认。
 */
import { useEffect, useState } from "react";
import { isPermissionPreset } from "@nexuscore/contracts";
import { api, type PermissionPresetsInfo } from "./api.js";
import { localized, useLocale } from "../i18n/locale.js";

// 预设自己的 label / unsupported / degradation 是服务端声明，服务端按
// Accept-Language 出双版；这里只管界面自己的话。
const t = localized("permissions", {
  fullAccessConfirm: "完全放行：模型能写任何文件、跑任何命令，NexusCore 不会再逐个问你。确定？",
  mappingMissing: "统一预设；这家的映射声明没拉到，服务端建会话时还会再验一遍。",
  mapped: "统一预设，runtime 每轮映射成这家的原生旗。",
  mappedWithChannel: (channel: string) => `统一预设，runtime 每轮映射成这家的原生旗；要问人的动作进审批收件箱（通道 ${channel}）。`,
  presets: "统一预设", native: "这家的原生档", cannotExpress: "（这家表达不了）", limited: "（有限）",
}, {
  fullAccessConfirm: "Full access: the model can write any file and run any command, and NexusCore won't ask you each time. Are you sure?",
  mappingMissing: "A unified preset. This executor's mapping declaration didn't load; the service checks again when the session is created.",
  mapped: "A unified preset. The runtime maps it to this executor's native flags on every turn.",
  mappedWithChannel: (channel: string) => `A unified preset. The runtime maps it to this executor's native flags on every turn; actions that need a human go to the approval inbox (channel ${channel}).`,
  presets: "Unified presets", native: "This executor's native modes", cannotExpress: " (this executor can't express it)", limited: " (limited)",
});

export function usePermissionPresets(harness: string | null): PermissionPresetsInfo | null {
  const [info, setInfo] = useState<PermissionPresetsInfo | null>(null);
  // 服务端文案是请求时定语言的，界面切语言后手里这份还是旧语言，得重拉。
  const { locale } = useLocale();
  useEffect(() => {
    if (harness === null || harness === "") {
      setInfo(null);
      return;
    }
    let alive = true;
    api.permissionPresets(harness).then(
      (next) => { if (alive) setInfo(next); },
      () => { if (alive) setInfo(null); },
    );
    return () => { alive = false; };
  }, [harness, locale]);
  return info;
}

const FULL_ACCESS = new Set(["full_access", "bypassPermissions", "danger-full-access", "full"]);
export function isFullAccessChoice(value: string | null | undefined): boolean {
  return value !== null && value !== undefined && FULL_ACCESS.has(value);
}

/** 选到完全放行先确认；返回 false = 用户反悔，调用方别改值。 */
export function confirmFullAccess(value: string): boolean {
  if (!isFullAccessChoice(value)) return true;
  return window.confirm(t.fullAccessConfirm);
}

/** 当前选择的一句话说明：预设认服务端声明，原生档交给调用方的旧文案。 */
export function presetNote(info: PermissionPresetsInfo | null, value: string): string | null {
  if (!isPermissionPreset(value)) return null;
  const preset = info?.presets.find((p) => p.preset === value);
  if (preset === undefined) return t.mappingMissing;
  if (preset.unsupported !== null) return preset.unsupported;
  if (preset.degradation !== null) return preset.degradation;
  return info?.approval_channel === "none"
    ? t.mapped
    : t.mappedWithChannel(String(info?.approval_channel));
}

/** <select> 里的预设 + 原生档两组选项。 */
export function PermissionOptions({
  info,
  nativeModes,
}: {
  readonly info: PermissionPresetsInfo | null;
  readonly nativeModes: readonly string[];
}) {
  return (
    <>
      {info !== null && info.presets.length > 0 && (
        <optgroup label={t.presets}>
          {info.presets.map((preset) => (
            <option key={preset.preset} value={preset.preset} disabled={preset.unsupported !== null}>
              {preset.label}{preset.unsupported !== null ? t.cannotExpress : preset.degradation !== null ? t.limited : ""}
            </option>
          ))}
        </optgroup>
      )}
      {nativeModes.length > 0 && (
        <optgroup label={t.native}>
          {nativeModes.map((mode) => (
            <option key={mode} value={mode}>{mode}</option>
          ))}
        </optgroup>
      )}
    </>
  );
}
