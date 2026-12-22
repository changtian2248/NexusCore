import { randomUUID } from "node:crypto";
import {
  BACKUP_CATEGORIES,
  ERROR_CODES,
  loc,
  type LocalizedText,
  type BackupCategory,
  type BackupPresetId,
  type UserBackupPreset,
} from "@nexuscore/contracts";
import type { Store } from "../db.js";
import { HttpError } from "../errors.js";
import { localized } from "../locale.js";

export interface ResolvedPreset {
  preset_id: BackupPresetId;
  label: string;
  categories: BackupCategory[];
  user_preset_id: string | null;
  contains_secrets: boolean;
  requires_password: boolean;
}

export const BUILTIN_PRESETS: Record<
  "settings" | "standard" | "full",
  { label: LocalizedText; categories: BackupCategory[] }
> = {
  settings: { label: loc("轻量备份（仅设置）", "Light backup (settings only)"), categories: ["settings", "prompts"] },
  standard: {
    label: loc("标准备份（设置 + 技能 + 记忆）", "Standard backup (settings + skills + memory)"),
    categories: ["settings", "prompts", "skills", "memory"],
  },
  full: {
    // C18：名字和内容对齐。整库（团队使命记忆账本）+ 各家设置 + 技能记忆
    // + API Key，才配叫无损换机迁移。口径还待青柠最终点头，界面和清单都写了。
    label: loc("无损换机迁移（整库 + 各家设置 + 密钥）", "Lossless machine migration (whole database + every harness's settings + keys)"),
    categories: ["settings", "prompts", "skills", "memory", "plugins", "secrets", "database"],
  },
};

const USER_PRESETS_KEY = "backup.user_presets";
const MAX_USER_PRESETS = 20;
const CATEGORY_SET = new Set<string>(BACKUP_CATEGORIES);

function invalid(message: string): HttpError {
  return new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST, message);
}

export function resolvePreset(
  input: { preset: BackupPresetId; custom_categories?: BackupCategory[]; user_preset_id?: string },
  userPresets: UserBackupPreset[],
): ResolvedPreset {
  let presetId = input.preset;
  let label: string;
  let categories: BackupCategory[];
  let userPresetId: string | null = null;

  if (input.user_preset_id !== undefined) {
    const found = userPresets.find((preset) => preset.id === input.user_preset_id);
    if (found === undefined) throw invalid(localized(loc(`找不到用户预设: ${input.user_preset_id}`, `User preset not found: ${input.user_preset_id}`)));
    presetId = "custom";
    label = found.name;
    categories = [...found.categories];
    userPresetId = found.id;
  } else if (presetId === "custom") {
    if (input.custom_categories === undefined || input.custom_categories.length === 0) {
      throw invalid(localized(loc("自定义预设必须给出非空的 categories", "A custom preset needs non-empty categories")));
    }
    label = localized(loc("自定义备份", "Custom backup"));
    categories = dedupeCategories(input.custom_categories);
  } else {
    const builtin = BUILTIN_PRESETS[presetId];
    label = localized(builtin.label);
    categories = [...builtin.categories];
  }

  const containsSecrets = categories.includes("secrets");
  return {
    preset_id: presetId,
    label,
    categories,
    user_preset_id: userPresetId,
    contains_secrets: containsSecrets,
    requires_password: containsSecrets,
  };
}

export function effectiveCategories(
  resolved: ResolvedPreset,
  harnessId: string,
  _opts: { includeAppSettings: boolean },
): BackupCategory[] {
  const categories = [...resolved.categories];
  if (
    harnessId === "dsh" &&
    resolved.preset_id !== "custom" &&
    !categories.includes("plugins")
  ) {
    categories.push("plugins");
  }
  return categories;
}

export function listUserPresets(store: Store): UserBackupPreset[] {
  const raw = store.getKv(USER_PRESETS_KEY);
  if (raw === undefined) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isUserPreset);
  } catch {
    return [];
  }
}

export function saveUserPreset(
  store: Store,
  input: { id?: string; name: string; categories: BackupCategory[] },
  now: () => string = () => new Date().toISOString(),
): UserBackupPreset {
  const name = input.name.trim();
  if (name.length < 1 || name.length > 40) throw invalid(localized(loc("预设名称必须是 1 到 40 个字符", "Preset names must be 1 to 40 characters")));
  const categories = dedupeCategories(input.categories);
  if (categories.length === 0) throw invalid(localized(loc("预设至少要选一个内容类别", "A preset needs at least one content category")));
  for (const category of categories) {
    if (!CATEGORY_SET.has(category)) throw invalid(localized(loc(`非法的内容类别: ${category}`, `Invalid content category: ${category}`)));
  }

  const presets = listUserPresets(store);
  const existing = input.id === undefined ? undefined : presets.find((preset) => preset.id === input.id);
  if (existing === undefined && presets.length >= MAX_USER_PRESETS) {
    throw invalid(localized(loc(`用户预设最多 ${MAX_USER_PRESETS} 个`, `At most ${MAX_USER_PRESETS} user presets`)));
  }
  const saved: UserBackupPreset = {
    id: existing?.id ?? input.id ?? randomUUID(),
    name,
    categories,
    created_at: existing?.created_at ?? now(),
  };
  const next = existing === undefined ? [...presets, saved] : presets.map((preset) => (preset.id === saved.id ? saved : preset));
  store.setKv(USER_PRESETS_KEY, JSON.stringify(next), now());
  return saved;
}

export function deleteUserPreset(store: Store, id: string): boolean {
  const presets = listUserPresets(store);
  const next = presets.filter((preset) => preset.id !== id);
  if (next.length === presets.length) return false;
  store.setKv(USER_PRESETS_KEY, JSON.stringify(next), new Date().toISOString());
  return true;
}

function dedupeCategories(categories: readonly string[]): BackupCategory[] {
  const seen = new Set<string>();
  const out: BackupCategory[] = [];
  for (const category of categories) {
    if (seen.has(category)) continue;
    seen.add(category);
    out.push(category as BackupCategory);
  }
  return out;
}

function isUserPreset(value: unknown): value is UserBackupPreset {
  if (value === null || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record["id"] === "string" &&
    typeof record["name"] === "string" &&
    typeof record["created_at"] === "string" &&
    Array.isArray(record["categories"]) &&
    record["categories"].length > 0 &&
    record["categories"].every((c) => typeof c === "string" && CATEGORY_SET.has(c))
  );
}
