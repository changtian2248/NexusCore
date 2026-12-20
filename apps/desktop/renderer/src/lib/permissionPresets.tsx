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

export function usePermissionPresets(harness: string | null): PermissionPresetsInfo | null {
  const [info, setInfo] = useState<PermissionPresetsInfo | null>(null);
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
  }, [harness]);
  return info;
}

const FULL_ACCESS = new Set(["full_access", "bypassPermissions", "danger-full-access", "full"]);
export function isFullAccessChoice(value: string | null | undefined): boolean {
  return value !== null && value !== undefined && FULL_ACCESS.has(value);
}

/** 选到完全放行先确认；返回 false = 用户反悔，调用方别改值。 */
export function confirmFullAccess(value: string): boolean {
  if (!isFullAccessChoice(value)) return true;
  return window.confirm(
    "完全放行：模型能写任何文件、跑任何命令，NexusCore 不会再逐个问你。确定？",
  );
}

/** 当前选择的一句话说明：预设认服务端声明，原生档交给调用方的旧文案。 */
export function presetNote(info: PermissionPresetsInfo | null, value: string): string | null {
  if (!isPermissionPreset(value)) return null;
  const preset = info?.presets.find((p) => p.preset === value);
  if (preset === undefined) return "统一预设；这家的映射声明没拉到，服务端建会话时还会再验一遍。";
  if (preset.unsupported !== null) return preset.unsupported;
  if (preset.degradation !== null) return preset.degradation;
  return info?.approval_channel === "none"
    ? "统一预设，runtime 每轮映射成这家的原生旗。"
    : `统一预设，runtime 每轮映射成这家的原生旗；要问人的动作进审批收件箱（通道 ${info?.approval_channel}）。`;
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
        <optgroup label="统一预设">
          {info.presets.map((preset) => (
            <option key={preset.preset} value={preset.preset} disabled={preset.unsupported !== null}>
              {preset.label}{preset.unsupported !== null ? "（这家表达不了）" : preset.degradation !== null ? "（有限）" : ""}
            </option>
          ))}
        </optgroup>
      )}
      {nativeModes.length > 0 && (
        <optgroup label="这家的原生档">
          {nativeModes.map((mode) => (
            <option key={mode} value={mode}>{mode}</option>
          ))}
        </optgroup>
      )}
    </>
  );
}
