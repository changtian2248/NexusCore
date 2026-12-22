import { createContext, useContext } from "react";
import { UI_PACK_THEME_IDS, type UiPackActive, type UiThemeName } from "@nexuscore/contracts";

export const ActivePack = createContext<UiPackActive | null>(null);
export function skinOf(active: UiPackActive | null): UiThemeName | "custom" | null {
  if (active?.manifest?.schema_version !== 2 || active.manifest.theme_role !== "theme") return null;
  for (const key of Object.keys(UI_PACK_THEME_IDS) as UiThemeName[]) {
    if (active.builtin && active.id === UI_PACK_THEME_IDS[key]) return key;
  }
  return "custom";
}

export function useSkin() { return skinOf(useContext(ActivePack)); }
export const PACK_CHANGE = "nexuscore:pack-change";
export const OPEN_MANAGER = "nexuscore:open-manager";

/** 只有可信工作台通知宿主重新 GET。事件不附带任何可用于构造入口 URL 的数据。 */
export function refreshHost(): void {
  if (window.parent !== window) {
    window.parent.postMessage({ source: "nexus-workbench", type: PACK_CHANGE }, window.location.origin);
  } else if (document.getElementById("host-root")) {
    window.dispatchEvent(new Event(PACK_CHANGE));
  } else {
    window.location.href = new URL("./host.html#settings", window.location.href).href;
  }
}
