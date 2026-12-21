import type { MouseEvent } from "react";
import type { UiPackSoundKey } from "@nexuscore/contracts";

/** 同一个交互只选一种声音。工作区页签由路由触发，键盘导航与鼠标一致。 */
export function soundFor(event: MouseEvent<HTMLElement>): UiPackSoundKey | null {
  const target = event.target;
  if (!(target instanceof Element)) return null;
  const button = target.closest("button, [role=tab], [role=button], summary");
  if (!button || button.matches(":disabled,[aria-disabled=true]") || button.closest("[data-sound-settings]")) return null;
  if (event.type === "mouseover") {
    if (event.relatedTarget instanceof Node && button.contains(event.relatedTarget)) return null;
    return "hover";
  }
  if (button.matches("[data-ws],[data-desk],.session-item,.team-item")) return null;
  return button.matches("[role=tab], .team-tab, .ct5-tab, .evo-tab") ? "tab-switch" : "click";
}
