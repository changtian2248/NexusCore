/**
 * 可替换 UI 包契约（UI_PACK_SPEC §3.2 / §5 / §6 / §9，D-045）。
 * 覆盖清单文件 schema、宿主管理视图、管理 API 请求/响应与桥协议 HostContext。
 */
import { z } from "zod";
import { loc, type LocalizedText } from "./i18n.js";

/** 清单格式版本（`nexus-ui-pack.json` 的 `schema_version`）。 */
export const UI_PACK_SCHEMA_VERSION = 2;
/** 索引与清单独立演进。不能因清单新增字段丢掉旧安装和用户的激活选择。 */
export const UI_PACK_INDEX_VERSION = 1;
export const UI_PACK_THEME_IDS = {
  ember: "nexus-theme-ember",
  plain: "nexus-theme-plain",
  abyss: "nexus-theme-abyss",
} as const;
export type UiThemeName = keyof typeof UI_PACK_THEME_IDS;
export const UI_PACK_SOUND_KEYS = ["boot", "click", "hover", "notify", "success", "error", "tab-switch"] as const;
export const uiPackSoundKeySchema = z.enum(UI_PACK_SOUND_KEYS);
export type UiPackSoundKey = z.infer<typeof uiPackSoundKeySchema>;
export const UI_PACK_AUDIO_LIMITS = { assets: 10, perFile: 2 * 1024 * 1024, total: 8 * 1024 * 1024 } as const;
export const motionIntensitySchema = z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]);
export type MotionIntensity = z.infer<typeof motionIntensitySchema>;

/** 服务端保留旧外观字段，新增的主控和值域在写入前校验。 */
export const uiAppearanceSchema = z.object({
  soundEnabled: z.boolean().optional(),
  soundVolume: z.number().min(0).max(1).optional(),
  hoverSound: z.boolean().optional(),
  plainSoundEnabled: z.boolean().optional(),
  plainDensity: z.enum(["comfortable", "compact"]).optional(),
  bootSeen: z.array(z.enum(["abyss", "ember"])).max(2).optional(),
  motionIntensity: motionIntensitySchema.optional(),
  reduceMotion: z.boolean().optional(),
  powerSaver: z.boolean().optional(),
  meteors: z.boolean().optional(),
  bootMode: z.enum(["first", "always", "off"]).optional(),
}).passthrough();
/** 宿主↔包桥协议版本（`ui_protocol`）。 */
export const UI_PACK_PROTOCOL_VERSION = 1;
/** 清单文件名。 */
export const UI_PACK_MANIFEST_FILE = "nexus-ui-pack.json";
/** 内置包 id（保留值）。 */
export const BUILTIN_UI_PACK_ID = "nexus-default";
/** 内置包版本。 */
export const BUILTIN_UI_PACK_VERSION = "0.1.0";
/** 内置包入口 URL。 */
export const BUILTIN_UI_PACK_ENTRY_URL = "/index.html";
/** 宿主版本（默认值，供 `min_host_version` 兼容提示使用）。 */
export const UI_PACK_HOST_VERSION = "0.1.0";

/**
 * UI 包可声明能力（C4，2026-12-21 重做）。
 *
 * 旧版只有一枚 "api"，而且声明了也不执行：桥把除 /ui-packs 外的全部
 * /api/v1/*、全部方法都放行，装个主题包等于装个后门。现在能力逐项
 * 定义、全部只读，宿主桥和服务端共用下面这张表双重判定；清单没写
 * capabilities 就是零能力（纯展示，一个 API 都调不了），不再默认全套。
 *
 * 本轮直接禁、没有任何能力能解锁的：建会话/发消息/取消轮次、备份
 * 导出与恢复、记忆正文、凭据与供应商、审批、安装、设置写入、团队/
 * 使命的任何写操作。代价明说：第三方包现在做不了「整套替代界面」，
 * 只能做展示和看板。青柠对 UI 包设想的取舍还挂在早报问题清单上；
 * 在他拍板并单独设计逐项授权之前，硬禁是唯一诚实的默认——不能带着
 * 全 API 的洞交付（任务书 C4）。
 */
export const UI_PACK_CAPABILITIES = [
  "read-sessions",
  "read-teams",
  "read-missions",
  "read-usage",
  "read-harnesses",
  "read-notifications",
  "events",
  "storage",
  "notifications",
  "external-links",
] as const;

export const uiPackCapabilitySchema = z.enum(UI_PACK_CAPABILITIES);
export type UiPackCapability = (typeof UI_PACK_CAPABILITIES)[number];

/**
 * 旧清单里的 "api"：清单还认它（老包导入不直接报错），但它不再对应
 * 任何实际权限，导入时被丢掉并在响应里点名。把 "api" 悄悄翻译成
 * 一组读能力等于替用户做授权决定，不干。
 */
export const UI_PACK_LEGACY_CAPABILITIES = ["api"] as const;

export interface UiPackCapabilityInfo {
  /** 给确认界面用的风险档位，不是装饰：events 能看到对话和工具输出正文。 */
  risk: "low" | "medium" | "high";
  title: LocalizedText;
  /** 一句话讲清「给了它，包能干什么」，确认界面照着显示。 */
  meaning: LocalizedText;
}

export const UI_PACK_CAPABILITY_INFO: Record<UiPackCapability, UiPackCapabilityInfo> = {
  "read-sessions": {
    risk: "medium",
    title: loc("读会话列表", "Read the session list"),
    meaning: loc("看到会话标题、所用执行器/模型和状态；看不到对话正文，不能建会话或发消息", "Sees session titles, which harness/model they use, and their status. It can't see conversation text, create sessions, or send messages"),
  },
  "read-teams": {
    risk: "medium",
    title: loc("读团队", "Read teams"),
    meaning: loc("看到团队、成员和任务的概要状态；不能派单、合并或改任何东西", "Sees summaries of teams, members, and tasks. It can't dispatch work, merge, or change anything"),
  },
  "read-missions": {
    risk: "medium",
    title: loc("读使命", "Read missions"),
    meaning: loc("看到使命列表、详情和洞察概要；不能启动、暂停或改契约", "Sees the mission list, details, and insight summaries. It can't start, pause, or edit contracts"),
  },
  "read-usage": {
    risk: "low",
    title: loc("读用量", "Read usage"),
    meaning: loc("看到预算账本和用量收据（花了多少 token/钱）；看不到凭据和账号", "Sees the budget ledger and usage receipts (tokens and money spent). It can't see credentials or accounts"),
  },
  "read-harnesses": {
    risk: "low",
    title: loc("读执行器与模型", "Read harnesses and models"),
    meaning: loc("看到服务健康状态、已装执行器和模型清单；不能安装或登录", "Sees service health, installed harnesses, and model lists. It can't install anything or log in"),
  },
  "read-notifications": {
    risk: "medium",
    title: loc("读通知", "Read notifications"),
    meaning: loc("看到软件内通知的标题和正文；不能标已读", "Sees in-app notification titles and bodies. It can't mark them read"),
  },
  events: {
    risk: "high",
    title: loc("实时事件与事件历史", "Live events and event history"),
    meaning: loc("订阅会话/团队/使命的实时事件并读事件历史——这里面有对话和工具输出正文，给之前想清楚", "Subscribes to live session/team/mission events and reads event history. That includes conversation and tool-output text, so think before granting it"),
  },
  storage: {
    risk: "low",
    title: loc("自己的存储", "Its own storage"),
    meaning: loc("在宿主里存它自己的小数据（按包隔离）；碰不到别的包和 NexusCore 的数据", "Stores its own small data in the host, isolated per pack. It can't touch other packs or NexusCore's data"),
  },
  notifications: {
    risk: "low",
    title: loc("发桌面通知", "Send desktop notifications"),
    meaning: loc("经宿主弹桌面通知", "Shows desktop notifications through the host"),
  },
  "external-links": {
    risk: "medium",
    title: loc("打开外部链接", "Open external links"),
    meaning: loc("经宿主在浏览器打开 http/https 链接——包能借此把看到的数据拼进 URL 带出去，和读能力一起给要格外小心", "Opens http/https links in your browser through the host. A pack could encode data it saw into a URL, so be extra careful combining this with read capabilities"),
  },
};

/**
 * 能力 → 允许的 REST 调用。桥和服务端都查这张表，别在任何一边另写
 * 一份白名单。全部 GET：本轮没有任何能力能写。路径正则锚定整段，
 * :id 不许含斜杠，子路径（/sessions/:id/messages 之类）天然进不来。
 */
const SEG = "[^/%]+";
export const UI_PACK_CAPABILITY_ROUTES: readonly {
  capability: UiPackCapability;
  method: "GET";
  pattern: RegExp;
}[] = [
  { capability: "read-harnesses", method: "GET", pattern: /^\/api\/v1\/health$/ },
  { capability: "read-harnesses", method: "GET", pattern: /^\/api\/v1\/harnesses$/ },
  { capability: "read-harnesses", method: "GET", pattern: new RegExp(`^/api/v1/harnesses/${SEG}/models$`) },
  { capability: "read-harnesses", method: "GET", pattern: new RegExp(`^/api/v1/harnesses/${SEG}/permission-presets$`) },
  { capability: "read-harnesses", method: "GET", pattern: /^\/api\/v1\/model-support$/ },
  { capability: "read-sessions", method: "GET", pattern: /^\/api\/v1\/sessions$/ },
  { capability: "read-sessions", method: "GET", pattern: new RegExp(`^/api/v1/sessions/${SEG}$`) },
  { capability: "events", method: "GET", pattern: /^\/api\/v1\/events$/ },
  { capability: "read-teams", method: "GET", pattern: /^\/api\/v1\/teams$/ },
  { capability: "read-teams", method: "GET", pattern: new RegExp(`^/api/v1/teams/${SEG}$`) },
  { capability: "read-missions", method: "GET", pattern: /^\/api\/v1\/missions$/ },
  { capability: "read-missions", method: "GET", pattern: new RegExp(`^/api/v1/missions/${SEG}$`) },
  { capability: "read-missions", method: "GET", pattern: new RegExp(`^/api/v1/missions/${SEG}/insights$`) },
  { capability: "read-usage", method: "GET", pattern: /^\/api\/v1\/budget\/ledger$/ },
  { capability: "read-usage", method: "GET", pattern: /^\/api\/v1\/budget\/receipts$/ },
  { capability: "read-usage", method: "GET", pattern: /^\/api\/v1\/memory\/economy$/ },
  { capability: "read-notifications", method: "GET", pattern: /^\/api\/v1\/notifications$/ },
];

/**
 * 这次调用需要哪项能力；表里没有就返回 null，意思是「没有任何能力
 * 能解锁它」，不是「没查到先放行」。编码斜杠/点段/反斜杠一律拒，
 * 免得桥和服务端对同一条路径理解不一致。
 */
export function uiPackCapabilityForRequest(method: string, rawPath: string): UiPackCapability | null {
  const pathname = rawPath.split("?")[0] ?? "";
  if (/%2f|%5c|%2e/i.test(pathname)) return null;
  if (pathname.includes("..") || pathname.includes("\\")) return null;
  for (const route of UI_PACK_CAPABILITY_ROUTES) {
    if (route.method === method && route.pattern.test(pathname)) return route.capability;
  }
  return null;
}

export function uiPackMayCall(
  capabilities: readonly string[],
  method: string,
  rawPath: string,
): boolean {
  const needed = uiPackCapabilityForRequest(method, rawPath);
  return needed !== null && capabilities.includes(needed);
}

/** 桥带给服务端的 ui-pack 凭据头。网关只重建 Authorization，自定义头透传。 */
export const UI_PACK_CREDENTIAL_HEADER = "x-nexus-ui-pack-credential";

/** UI 包来源。 */
export const UI_PACK_SOURCES = ["builtin", "zip", "directory"] as const;

export const uiPackSourceSchema = z.enum(UI_PACK_SOURCES);
export type UiPackSource = (typeof UI_PACK_SOURCES)[number];

/** 包唯一标识：小写字母/数字开头，2–64 字符。 */
export const uiPackIdSchema = z.string().regex(/^[a-z0-9][a-z0-9._-]{1,63}$/);

/** 语义化版本（允许 `-prerelease+build` 组合）。 */
export const uiPackVersionSchema = z
  .string()
  .regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/);

/** 安全相对路径：非空、`/` 分隔，禁止绝对路径、反斜杠、盘符、NUL、`.`/`..` 段。 */
export const uiPackSafeRelativePathSchema = z
  .string()
  .min(1)
  .max(200)
  .refine(
    (value) =>
      !value.startsWith("/") &&
      !value.includes("\\") &&
      !value.includes("\0") &&
      !/^[A-Za-z]:/.test(value) &&
      value.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== ".."),
    { message: "必须是安全的相对路径（/ 分隔，不允许 ..、绝对路径、反斜杠、盘符或 NUL）" },
  );

/** 启动相关配置。 */
export const uiPackBootSchema = z
  .object({
    timeout_ms: z.number().int().min(1000).max(120000).optional(),
    background: z.string().max(100).optional(),
  })
  .strict();

export type UiPackBoot = z.infer<typeof uiPackBootSchema>;

/** 入口 HTML：安全相对路径且以 `.html` 结尾。 */
const uiPackEntrySchema = uiPackSafeRelativePathSchema.refine(
  (value) => value.toLowerCase().endsWith(".html"),
  { message: "入口必须是 .html 文件" },
);

/** 媒体路径会由宿主拼成 URL。除 ZIP 路径检查外，拒绝转义、别名、协议与查询片段。 */
const mediaPath = uiPackSafeRelativePathSchema.refine(
  (path) => !/[\u0000-\u001f\u007f:%?#]/.test(path) && !path.split("/").some((part) => /[. ]$/.test(part)),
  "Unsafe media path",
);
const soundPath = mediaPath.refine((path) => /\.(mp3|ogg|wav)$/i.test(path), "Expected .mp3, .ogg or .wav");
const soundId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/);
const assetMap = z.record(soundId, soundPath).refine(
  (assets) => Object.keys(assets).length <= UI_PACK_AUDIO_LIMITS.assets, "Too many audio assets",
);
export const uiPackAudioSchema = z.object({
  volume: z.number().min(0).max(1).optional(),
  skip_auto_boot: z.boolean().optional(),
  assets: assetMap,
  // 同一声音的备用编码也受单文件和总字节上限约束，不能单独触发。
  fallbacks: assetMap.optional(),
  bindings: z.record(uiPackSoundKeySchema, soundId),
}).strict().superRefine((audio, ctx) => {
  for (const [key, id] of Object.entries(audio.bindings)) {
    if (!Object.hasOwn(audio.assets, id)) {
      ctx.addIssue({ code: "custom", path: ["bindings", key], message: "Unknown audio asset" });
    }
  }
  for (const id of Object.keys(audio.fallbacks ?? {})) {
    if (!Object.hasOwn(audio.assets, id)) {
      ctx.addIssue({ code: "custom", path: ["fallbacks", id], message: "Unknown audio asset" });
    }
  }
});
export type UiPackAudio = z.infer<typeof uiPackAudioSchema>;
const themeRole = z.enum(["fallback", "theme"]);
export const UI_PACK_PREVIEW_TOKENS = ["--bg-app", "--accent", "--accent-end", "--text-primary"] as const;
const bootMedia = {
  asset: mediaPath.refine((path) => /\.(mp4|webm)$/i.test(path)).optional(),
  poster: mediaPath.refine((path) => /\.(webp|png|jpg)$/i.test(path)).optional(),
  short_start_ms: z.number().int().nonnegative().optional(),
  hold_start_ms: z.number().int().nonnegative().optional(),
  end_ms: z.number().int().positive().optional(),
  sound: soundId.optional(),
};

/** 清单文件 `nexus-ui-pack.json`（严格 JSON，不允许未知字段）。 */
const v1Manifest = z
  .object({
    schema_version: z.literal(1),
    id: uiPackIdSchema,
    name: z.string().min(1).max(80),
    version: uiPackVersionSchema,
    description: z.string().max(300).optional(),
    author: z.string().max(120).optional(),
    entry: uiPackEntrySchema,
    icon: uiPackSafeRelativePathSchema.optional(),
    ui_protocol: z.literal(UI_PACK_PROTOCOL_VERSION),
    min_host_version: uiPackVersionSchema.optional(),
    // 旧 "api" 还能解析（老包不直接导入失败），服务端导入时丢掉并点名。
    capabilities: z.array(z.enum([...UI_PACK_CAPABILITIES, ...UI_PACK_LEGACY_CAPABILITIES])).max(11).refine((c) => new Set(c).size === c.length, "capabilities 不能重复").optional(),
    boot: uiPackBootSchema.optional(),
    start_path: z.string().max(300).optional(),
    theme: z
      .object({
        tokens: z.record(z.string(), z.string().max(100)).optional(),
      })
      .strict()
      .optional(),
    meta: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
const v2Manifest = v1Manifest.extend({
  schema_version: z.literal(UI_PACK_SCHEMA_VERSION),
  audio: uiPackAudioSchema.optional(),
  boot: uiPackBootSchema.extend(bootMedia).optional(),
  theme_role: themeRole.optional(),
});
export const uiPackManifestSchema = z.discriminatedUnion("schema_version", [v1Manifest, v2Manifest])
  .superRefine((value, ctx) => {
    if (value.schema_version === 2) {
      if (value.theme_role === "theme") {
        for (const name of UI_PACK_PREVIEW_TOKENS) {
          if (!/^#[0-9a-f]{6}$/i.test(value.theme?.tokens?.[name] ?? "")) {
            ctx.addIssue({ code: "custom", path: ["theme", "tokens", name], message: "Expected #RRGGBB" });
          }
        }
      }
      const boot = value.boot;
      if (boot?.sound && !Object.hasOwn(value.audio?.assets ?? {}, boot.sound)) {
        ctx.addIssue({ code: "custom", path: ["boot", "sound"], message: "Unknown audio asset" });
      }
      if (boot && (boot.short_start_ms !== undefined || boot.hold_start_ms !== undefined || boot.end_ms !== undefined)) {
        const start = boot.short_start_ms ?? 0;
        if (!boot.asset || !boot.end_ms || start > (boot.hold_start_ms ?? start) ||
            (boot.hold_start_ms ?? start) >= boot.end_ms || boot.end_ms > (boot.timeout_ms ?? 15000)) {
          ctx.addIssue({ code: "custom", path: ["boot"], message: "Invalid video timing" });
        }
      }
    }
    const size = JSON.stringify(value.meta ?? {}).length;
    if (size > 32768) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["meta"],
        message: "meta 序列化后不得超过 32768 字符",
      });
    }
  });

export type UiPackManifest = z.infer<typeof uiPackManifestSchema>;

/** 视图中的启动配置（已补全默认值）。 */
export const uiPackBootViewSchema = z
  .object({
    timeout_ms: z.number().int(),
    background: z.string().nullable(),
    ...bootMedia,
  })
  .strict();

export type UiPackBootView = z.infer<typeof uiPackBootViewSchema>;

/** 已安装/内置包的管理视图。 */
export const uiPackViewSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    version: z.string(),
    description: z.string().nullable(),
    author: z.string().nullable(),
    builtin: z.boolean(),
    schema_version: z.union([z.literal(1), z.literal(2)]).optional(),
    theme_role: themeRole.optional(),
    theme: v1Manifest.shape.theme,
    audio: uiPackAudioSchema.optional(),
    entry: z.string(),
    ui_protocol: z.literal(UI_PACK_PROTOCOL_VERSION),
    capabilities: z.array(uiPackCapabilitySchema),
    /** C4：能力没经用户确认就不能激活。零能力包导入即确认（没什么可确认的）。 */
    capabilities_confirmed: z.boolean(),
    capabilities_confirmed_at: z.string().nullable(),
    boot: uiPackBootViewSchema,
    start_path: z.string().nullable(),
    icon: z.string().nullable(),
    source: uiPackSourceSchema,
    size_bytes: z.number().int().min(0),
    generation: z.number().int().min(1),
    installed_at: z.string().nullable(),
    updated_at: z.string(),
    source_path: z.string().nullable(),
  })
  .strict();

export type UiPackView = z.infer<typeof uiPackViewSchema>;

/** 当前激活包描述。 */
export const uiPackActiveSchema = z
  .object({
    id: z.string(),
    builtin: z.boolean(),
    name: z.string(),
    version: z.string(),
    description: z.string().nullable(),
    entry_url: z.string(),
    generation: z.number().int().min(1),
    ui_protocol: z.literal(UI_PACK_PROTOCOL_VERSION),
    capabilities: z.array(uiPackCapabilitySchema),
    capabilities_confirmed: z.boolean(),
    capabilities_confirmed_at: z.string().nullable(),
    boot: uiPackBootViewSchema,
    start_path: z.string().nullable(),
    source: uiPackSourceSchema,
    size_bytes: z.number().int().min(0),
    updated_at: z.string(),
    manifest: uiPackManifestSchema.nullable(),
  })
  .strict();

export type UiPackActive = z.infer<typeof uiPackActiveSchema>;

/** GET /api/v1/ui-packs 响应。 */
export const uiPackListResponseSchema = z
  .object({
    active_id: z.string(),
    packs: z.array(uiPackViewSchema),
  })
  .strict();

export type UiPackListResponse = z.infer<typeof uiPackListResponseSchema>;

/** GET /api/v1/ui-packs/active 响应。 */
export const uiPackActiveResponseSchema = z
  .object({
    active: uiPackActiveSchema,
  })
  .strict();

export type UiPackActiveResponse = z.infer<typeof uiPackActiveResponseSchema>;

/** POST /api/v1/ui-packs/import 的 JSON 目录导入请求体。 */
export const uiPackImportBodySchema = z
  .object({
    source_path: z.string().min(1).max(1000),
  })
  .strict();

export type UiPackImportBody = z.infer<typeof uiPackImportBodySchema>;

/** POST /api/v1/ui-packs/import 响应。 */
export const uiPackImportResponseSchema = z
  .object({
    pack: uiPackViewSchema,
    replaced: z.boolean(),
    /** 清单里声明了、但不再对应任何权限的能力（旧 "api"）。界面要明说，别悄悄吞。 */
    dropped_capabilities: z.array(z.string()),
  })
  .strict();

/** POST /api/v1/ui-packs/:id/confirm-capabilities：用户确认的正是它看到的那组。 */
export const uiPackConfirmCapabilitiesBodySchema = z
  .object({
    capabilities: z.array(uiPackCapabilitySchema).max(10),
  })
  .strict();

export type UiPackConfirmCapabilitiesBody = z.infer<typeof uiPackConfirmCapabilitiesBodySchema>;

export const uiPackConfirmCapabilitiesResponseSchema = z
  .object({ pack: uiPackViewSchema })
  .strict();

/**
 * POST /api/v1/ui-packs/:id/credential（主人面）：服务端签发的短期
 * ui-pack 凭据。宿主桥把它放进 UI_PACK_CREDENTIAL_HEADER，服务端
 * 见到这个头就把身份从 owner 降成这个包，按能力表判——桥被绕过
 * 也没用，凭据本身不带任何额外权限。
 */
export const uiPackCredentialResponseSchema = z
  .object({
    credential: z.string(),
    pack_id: z.string(),
    generation: z.number().int().min(1),
    capabilities: z.array(uiPackCapabilitySchema),
    expires_at: z.string(),
  })
  .strict();

export type UiPackCredentialResponse = z.infer<typeof uiPackCredentialResponseSchema>;

export type UiPackImportResponse = z.infer<typeof uiPackImportResponseSchema>;

/** POST /api/v1/ui-packs/:id/activate 响应。 */
export const uiPackActivateResponseSchema = z
  .object({
    active: uiPackActiveSchema,
  })
  .strict();

export type UiPackActivateResponse = z.infer<typeof uiPackActivateResponseSchema>;

/** POST /api/v1/ui-packs/:id/reload 响应。 */
export const uiPackReloadResponseSchema = z
  .object({
    pack: uiPackViewSchema,
  })
  .strict();

export type UiPackReloadResponse = z.infer<typeof uiPackReloadResponseSchema>;

/** DELETE /api/v1/ui-packs/:id 响应。 */
export const uiPackDeleteResponseSchema = z
  .object({
    deleted: z.literal(true),
    active_id: z.string(),
  })
  .strict();

export type UiPackDeleteResponse = z.infer<typeof uiPackDeleteResponseSchema>;

/** 桥协议事件订阅通道。 */
export const UI_PACK_BRIDGE_CHANNELS = ["session", "team", "mission"] as const;

export const uiPackBridgeChannelSchema = z.enum(UI_PACK_BRIDGE_CHANNELS);
export type UiPackBridgeChannel = (typeof UI_PACK_BRIDGE_CHANNELS)[number];

/** 桥协议 REST 代理允许的方法。 */
export const UI_PACK_RPC_METHODS = ["GET", "POST", "PATCH", "PUT", "DELETE"] as const;

export const uiPackRpcMethodSchema = z.enum(UI_PACK_RPC_METHODS);
export type UiPackRpcMethod = (typeof UI_PACK_RPC_METHODS)[number];

/** 桥协议握手上下文（SDK `NexusUI.ready()` 返回值与 `nexus:init` 的 context）。 */
export const uiPackHostContextSchema = z
  .object({
    protocol: z.literal(UI_PACK_PROTOCOL_VERSION),
    pack: z
      .object({
        id: uiPackIdSchema,
        name: z.string(),
        version: z.string(),
        capabilities: z.array(uiPackCapabilitySchema),
      })
      .strict(),
    host: z
      .object({
        version: z.string(),
        locale: z.string(),
        theme: z.enum(["light", "dark"]),
        themeTokens: z.record(z.string(), z.string()).nullable(),
        reduceMotion: z.boolean().default(false),
        motionIntensity: motionIntensitySchema.default(2),
        soundEnabled: z.boolean().default(true),
        powerSaver: z.boolean().optional(),
        meteors: z.boolean().optional(),
      })
      .strict(),
    generation: z.number().int().min(1),
    entryUrl: z.string(),
    startPath: z.string().nullable(),
  })
  .strict();

export type UiPackHostContext = z.infer<typeof uiPackHostContextSchema>;
