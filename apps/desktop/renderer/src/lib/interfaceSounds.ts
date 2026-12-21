import { createContext, useContext } from "react";
import type { UiPackSoundKey } from "@nexuscore/contracts";

/** 恢复界面和独立 renderer 没有激活的主题，默认静音。 */
export const InterfaceSounds = createContext<(key: UiPackSoundKey) => void>(() => {});
export const useInterfaceSound = () => useContext(InterfaceSounds);
