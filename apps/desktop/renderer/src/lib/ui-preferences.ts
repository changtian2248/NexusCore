import { fetchWithLocale } from "../i18n/locale.js";

/**
 * 界面偏好以服务端为准（C18）：主题、外观、置顶会话要进备份，
 * 只存 localStorage 的话换机就丢。localStorage 留作首屏缓存，
 * 服务端有值时覆盖它；改动时两边都写，服务端写失败不挡界面。
 */
export async function fetchUiPreference<T>(name: string): Promise<T | undefined> {
  try {
    const response = await fetchWithLocale("/api/v1/ui-preferences");
    if (!response.ok) return undefined;
    const body = (await response.json()) as { preferences?: Record<string, unknown> };
    return body.preferences?.[name] as T | undefined;
  } catch {
    return undefined;
  }
}

export async function saveUiPreference(name: string, value: unknown): Promise<void> {
  try {
    await fetchWithLocale(`/api/v1/ui-preferences/${encodeURIComponent(name)}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ value }),
    }).catch(() => undefined);
  } catch {
    // 没 fetch 的环境（测试）直接跳过
  }
}
