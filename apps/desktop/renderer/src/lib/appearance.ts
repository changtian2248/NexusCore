import { useEffect, useSyncExternalStore } from "react";
import type { MotionIntensity } from "@nexuscore/contracts";
import { fetchUiPreference, saveUiPreference } from "./ui-preferences.js";

export interface AppearancePreference {
  accent: "cyan" | "violet" | "emerald" | "amber";
  density: "comfortable" | "compact";
  plainDensity: "comfortable" | "compact";
  plainSoundEnabled: boolean;
  reduceMotion: boolean;
  motionIntensity: MotionIntensity;
  powerSaver: boolean;
  meteors: boolean;
  bootMode: "first" | "always" | "off";
  bootSeen: ("abyss" | "ember")[];
  soundEnabled: boolean;
  soundVolume: number;
  hoverSound: boolean;
}
const STORAGE_KEY = "nexuscore.appearance";
export function parseAppearance(raw: unknown): AppearancePreference {
  const v = (raw && typeof raw === "object" ? raw : {}) as Partial<AppearancePreference>;
  return {
    accent: v.accent === "emerald" || v.accent === "amber" || v.accent === "violet" ? v.accent : "cyan",
    density: v.density === "compact" ? "compact" : "comfortable",
    plainDensity: v.plainDensity === "comfortable" ? "comfortable" : "compact",
    plainSoundEnabled: v.plainSoundEnabled === true,
    reduceMotion: v.reduceMotion === true,
    motionIntensity: v.motionIntensity === 0 || v.motionIntensity === 1 || v.motionIntensity === 3 ? v.motionIntensity : 2,
    powerSaver: v.powerSaver === true,
    meteors: v.meteors !== false,
    bootMode: v.bootMode === "always" || v.bootMode === "off" ? v.bootMode : "first",
    bootSeen: Array.isArray(v.bootSeen) ? [...new Set(v.bootSeen.filter(id => id === "abyss" || id === "ember"))] : [],
    soundEnabled: v.soundEnabled !== false,
    soundVolume: typeof v.soundVolume === "number" && v.soundVolume >= 0 && v.soundVolume <= 1 ? v.soundVolume : .8,
    hoverSound: v.hoverSound === true,
  };
}

function readLocal(): AppearancePreference {
  try { return parseAppearance(JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "null")); }
  catch { return parseAppearance(null); }
}

const reduceQuery = "(prefers-reduced-motion: reduce)";
function systemReduced(): boolean {
  return typeof window !== "undefined" && window.matchMedia?.(reduceQuery).matches === true;
}
function listenReduced(change: () => void): () => void {
  const media = window.matchMedia?.(reduceQuery);
  media?.addEventListener("change", change);
  return () => media?.removeEventListener("change", change);
}

// Plain 的选择独立记忆。全局静音仍然优先，切换主题不改动用户的主开关。
export function forSkin<T extends AppearancePreference>(value: T, skin?: string | null): T {
  if (skin !== "plain") return value;
  return { ...value, density: value.plainDensity, soundEnabled: value.soundEnabled && value.plainSoundEnabled };
}

export function applyAppearance(value: AppearancePreference): void {
  const root = document.documentElement;
  const reduced = value.reduceMotion || systemReduced();
  root.dataset["accent"] = value.accent;
  root.dataset["density"] = forSkin(value, root.dataset["skin"]).density;
  root.dataset["reduceMotion"] = String(reduced);
  root.style?.setProperty("--motion-intensity", String(reduced || root.dataset["skin"] === "plain" ? 0 : value.motionIntensity));
}

export function restoreAppearance(): void {
  applyAppearance(readLocal());
}

// 设置页、宿主和主题共享一次读取。恢复界面在同源帧中，用 storage 同步。
// 服务器晚到的旧响应不能覆盖用户刚刚拖过的滑杆。
let snapshot = { value: readLocal(), ready: false };
let requested = false;
const listeners = new Set<() => void>();
const get = () => snapshot;
function publish(value: AppearancePreference, cache = true): void {
  snapshot = { value, ready: true };
  applyAppearance(value);
  if (cache) {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(value)); } catch { /* privacy mode */ }
  }
  for (const listener of listeners) listener();
}
function onStorage(e: StorageEvent): void {
  if (e.key === STORAGE_KEY) publish(readLocal(), false);
}
function subscribe(listener: () => void): () => void {
  if (!listeners.size) window.addEventListener("storage", onStorage);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) window.removeEventListener("storage", onStorage);
  };
}

let saving = false;
let nextSave: AppearancePreference | undefined;
async function flush(): Promise<void> {
  saving = true;
  try {
    while (nextSave) {
      const value = nextSave;
      nextSave = undefined;
      await saveUiPreference("appearance", value);
    }
  } finally { saving = false; }
}
function update(patch: Partial<AppearancePreference>): void {
  const next = parseAppearance({ ...snapshot.value, ...patch });
  publish(next);
  nextSave = next;
  if (!saving) void flush();
}

export function useAppearance(canFetch = true) {
  // 等活动包成功取回再读偏好。网关早于本地服务启动时，502 不能被误判成默认音量。
  useEffect(() => {
    if (canFetch && !requested) {
      requested = true;
      const start = snapshot;
      void fetchUiPreference("appearance")
        .then((value) => {
          if (snapshot === start) publish(value === undefined ? start.value : parseAppearance(value));
        })
        .catch(() => {
          requested = false;
        });
    }
  }, [canFetch]);
  const { value, ready } = useSyncExternalStore(subscribe, get, get);
  const osReduced = useSyncExternalStore(listenReduced, systemReduced, () => false);
  const reduced = value.reduceMotion || osReduced;
  const intensity: MotionIntensity = reduced ? 0 : value.motionIntensity;
  useEffect(() => { applyAppearance(value); }, [value, osReduced]);
  return { ...value, ready, osReduced, reduced, intensity, update };
}
