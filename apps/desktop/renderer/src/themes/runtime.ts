import type { MotionIntensity, UiPackHostContext } from "@nexuscore/contracts";

export interface Motion {
  reduceMotion: boolean;
  motionIntensity: MotionIntensity;
  powerSaver?: boolean | undefined;
  meteors?: boolean | undefined;
}
interface ThemeSdk {
  ready(): Promise<UiPackHostContext>;
  markReady(): void;
  onMotion(fn: (motion: Motion) => void): () => void;
  onTheme(fn: (theme: "light" | "dark") => void): () => void;
  onDeactivate(fn: () => void): () => void;
}

declare global { interface Window { NexusUI: ThemeSdk } }

/** 所有展示代码在无同源权的包帧里运行，无业务 API 或宿主 DOM 引用。 */
export async function mountTheme(render?: (motion: Motion) => () => void): Promise<void> {
  const sdk = window.NexusUI;
  const { host } = await sdk.ready();
  const theme = (scheme: "light" | "dark") => { document.documentElement.dataset["theme"] = scheme; };
  let cleanup: (() => void) | undefined;
  let active = true;
  const apply = (motion: Motion) => {
    cleanup?.();
    document.documentElement.style.setProperty("--motion-intensity", String(motion.motionIntensity));
    cleanup = render?.(motion);
  };
  theme(host.theme);
  apply(host);
  const removeTheme = sdk.onTheme(theme);
  const removeMotion = sdk.onMotion(apply);
  const stop = () => {
    if (!active) return;
    active = false;
    removeTheme();
    removeMotion();
    cleanup?.();
    window.removeEventListener("pagehide", stop);
  };
  sdk.onDeactivate(stop);
  window.addEventListener("pagehide", stop);
  sdk.markReady();
}
