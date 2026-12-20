/**
 * 可替换 UI 包契约（UI_PACK_SPEC §3.2 / §5 / §6 / §9，D-045）。
 * 覆盖清单文件 schema、宿主管理视图、管理 API 请求/响应与桥协议 HostContext。
 */
import { z } from "zod";

/** 清单格式版本（`nexus-ui-pack.json` 的 `schema_version`）。 */
export const UI_PACK_SCHEMA_VERSION = 1;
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

/** UI 包可声明能力。 */
export const UI_PACK_CAPABILITIES = [
  "api",
  "events",
  "storage",
  "notifications",
  "external-links",
] as const;

export const uiPackCapabilitySchema = z.enum(UI_PACK_CAPABILITIES);
export type UiPackCapability = (typeof UI_PACK_CAPABILITIES)[number];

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

/** 清单文件 `nexus-ui-pack.json`（严格 JSON，不允许未知字段）。 */
export const uiPackManifestSchema = z
  .object({
    schema_version: z.literal(UI_PACK_SCHEMA_VERSION),
    id: uiPackIdSchema,
    name: z.string().min(1).max(80),
    version: uiPackVersionSchema,
    description: z.string().max(300).optional(),
    author: z.string().max(120).optional(),
    entry: uiPackEntrySchema,
    icon: uiPackSafeRelativePathSchema.optional(),
    ui_protocol: z.literal(UI_PACK_PROTOCOL_VERSION),
    min_host_version: uiPackVersionSchema.optional(),
    capabilities: z.array(uiPackCapabilitySchema).max(5).optional(),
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
  .strict()
  .superRefine((value, ctx) => {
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
    entry: z.string(),
    ui_protocol: z.literal(UI_PACK_PROTOCOL_VERSION),
    capabilities: z.array(uiPackCapabilitySchema),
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
  })
  .strict();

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
      })
      .strict(),
    generation: z.number().int().min(1),
    entryUrl: z.string(),
    startPath: z.string().nullable(),
  })
  .strict();

export type UiPackHostContext = z.infer<typeof uiPackHostContextSchema>;
