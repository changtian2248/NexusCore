import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { fetchUiPreference, saveUiPreference } from "./ui-preferences.js";

/** 主题偏好：默认跟随系统，可手动切换并记住（localStorage）。 */
export type ThemePreference = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";

export const THEME_STORAGE_KEY = "nexuscore.theme";

export function isThemePreference(value: unknown): value is ThemePreference {
  return value === "system" || value === "light" || value === "dark";
}

export function readThemePreference(): ThemePreference {
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    return isThemePreference(raw) ? raw : "system";
  } catch {
    return "system";
  }
}

export function resolveTheme(preference: ThemePreference, systemPrefersDark: boolean): ResolvedTheme {
  if (preference === "system") return systemPrefersDark ? "dark" : "light";
  return preference;
}

/** 主题循环顺序：跟随系统 → 浅色 → 深色 → 跟随系统。 */
export function nextThemePreference(preference: ThemePreference): ThemePreference {
  if (preference === "system") return "light";
  if (preference === "light") return "dark";
  return "system";
}

export function applyTheme(preference: ThemePreference): ResolvedTheme {
  const systemPrefersDark =
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches;
  const resolved = resolveTheme(preference, systemPrefersDark);
  document.documentElement.dataset["theme"] = resolved;
  return resolved;
}

export interface ThemeState {
  readonly preference: ThemePreference;
  readonly resolved: ResolvedTheme;
  readonly cycle: () => void;
  readonly fixed?: boolean;
}

export function useTheme(fixed?: ResolvedTheme): ThemeState {
  const [preference, setPreference] = useState<ThemePreference>(() => readThemePreference());
  const [resolved, setResolved] = useState<ResolvedTheme>(() =>
    typeof window === "undefined" ? "dark" : applyTheme(readThemePreference()),
  );
  const preferenceRef = useRef<ThemePreference>(preference);
  preferenceRef.current = preference;
  const userChangedRef = useRef(false);

  useEffect(() => {
    let alive = true;
    void fetchUiPreference<unknown>("theme")
      .then((value) => {
        if (!alive || userChangedRef.current) return;
        if (isThemePreference(value)) setPreference(value);
      })
      .catch(() => undefined);
    return () => { alive = false; };
  }, []);
  useLayoutEffect(() => {
    const update = (): void => {
      setResolved(applyTheme(fixed ?? preference));
    };
    update();
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (): void => {
      if (preference === "system") update();
    };
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, [preference, fixed]);

  const cycle = useCallback(() => {
    userChangedRef.current = true;
    const next = nextThemePreference(preferenceRef.current);
    preferenceRef.current = next;
    setPreference(next);
    void saveUiPreference("theme", next).catch(() => undefined);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      /* 忽略存储失败（隐私模式等） */
    }
  }, []);

  return { preference, resolved: fixed ?? resolved, cycle, fixed: !!fixed };
}
