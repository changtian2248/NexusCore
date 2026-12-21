import { z } from "zod";

export const SESSION_STATUSES = ["draft", "idle", "running", "error"] as const;
export type SessionStatus = (typeof SESSION_STATUSES)[number];

/**
 * C7/S3-11：会话种类是服务端写的事实，不再靠标题前缀猜。
 * 这是 SESSION_KINDS 的唯一来源；契约 v2 草案（contract-v2.ts）从这里
 * import，第二阶段合并时收掉的，不再留两份。公开 HTTP 创建体不含 kind——
 * 用户建的会话永远是 user_chat，内部/成员会话只有服务端内部路径能写。
 * - internal 涵盖记忆自动化（提取/整理）和 Fresh-Eyes 审查员：零记忆作用域，
 *   两者靠 review_runs 归属区分模板，不靠标题。
 * - mission_member 涵盖使命主控和使命成员；是不是 lead 看 agent binding 的角色。
 */
export const SESSION_KINDS = ["user_chat", "team_member", "mission_member", "internal"] as const;
export type SessionKind = (typeof SESSION_KINDS)[number];

export const sessionViewSchema = z.object({
  id: z.string(),
  title: z.string(),
  harness: z.string(),
  harness_locked: z.boolean(),
  harness_session_id: z.string().nullable(),
  harness_slot: z.string().nullable(),
  harness_profile: z.string().nullable(),
  model: z.string().nullable(),
  effort: z.string().nullable(),
  permission_mode: z.string().nullable(),
  workspace_path: z.string().nullable(),
  status: z.enum(SESSION_STATUSES),
  adapter_protocol_version: z.number().int(),
  created_at: z.string(),
  updated_at: z.string(),
  last_seq: z.number().int(),
  // CT0 §3.11：使命上下文可见性；公开 HTTP 接口不可设置，仅服务端写入。
  mission_id: z.string().nullable().optional(),
  // C7：会话种类（服务端写入）。旧服务端/旧夹具缺省，读到缺省按 user_chat 理解。
  kind: z.enum(SESSION_KINDS).optional(),
  // D5/D2（第七阶段）：项目一等引用和归档时刻。旧客户端/夹具缺省，
  // workspace_path 保留为兼容字段，认项目以 project_id 为准。
  project_id: z.string().nullable().optional(),
  archived_at: z.string().nullable().optional(),
});

/** D3 附件引用（事件和队列里带的形状，不含磁盘绝对路径）。 */
export const attachmentViewSchema = z.object({
  id: z.string(),
  session_id: z.string(),
  name: z.string(),
  media_type: z.string(),
  kind: z.enum(["image", "text"]),
  size_bytes: z.number().int(),
  sha256: z.string(),
  created_at: z.string(),
  turn_id: z.string().nullable().optional(),
});
export type AttachmentView = z.infer<typeof attachmentViewSchema>;

export type SessionView = z.infer<typeof sessionViewSchema>;

const optionalNullableString = z.string().nullable().optional();

export const createSessionBodySchema = z
  .object({
    harness: z.string().min(1),
    title: z.string().optional(),
    model: optionalNullableString,
    effort: optionalNullableString,
    permission_mode: optionalNullableString,
    /** A7：选完全放行（预设或原生 bypass/danger）必须显式确认，不许顺手点过去。 */
    confirm_full_access: z.boolean().optional(),
    workspace_path: optionalNullableString,
    /** D5：给了项目就以项目目录为准，workspace_path 只作兼容回填。 */
    project_id: optionalNullableString,
    harness_slot: optionalNullableString,
    harness_profile: optionalNullableString,
  })
  .strict();

export type CreateSessionBody = z.infer<typeof createSessionBodySchema>;

export const patchSessionBodySchema = z
  .object({
    harness: z.string().min(1).optional(),
    title: z.string().optional(),
    model: optionalNullableString,
    effort: optionalNullableString,
    permission_mode: optionalNullableString,
    /** A7：选完全放行（预设或原生 bypass/danger）必须显式确认，不许顺手点过去。 */
    confirm_full_access: z.boolean().optional(),
    workspace_path: optionalNullableString,
    project_id: optionalNullableString,
    harness_slot: optionalNullableString,
    harness_profile: optionalNullableString,
  })
  .strict()
  .refine((body) => Object.keys(body).length > 0, {
    message: "至少提供一个字段",
  });

export type PatchSessionBody = z.infer<typeof patchSessionBodySchema>;

export const postMessageBodySchema = z
  .object({
    text: z.string().refine((text) => text.trim().length > 0, {
      message: "text 不能为空",
    }),
    /**
     * C5：发送前扫描拦下后，用户明确放行的指纹（409 的 details 里给）。
     * remember=true 把指纹记进误报名单，之后同值不再拦；值本身永不落库。
     */
    /** D3：已上传到本会话的附件 id。发送前按这家探针实测的能力拦，不悄悄丢。 */
    attachment_ids: z.array(z.string()).max(10).optional(),
    /** D3：会话正忙时默认进队列（202 带 queued:true）；false 恢复旧的硬拒。 */
    queue: z.boolean().optional(),
    secret_scan: z
      .object({
        allow_fingerprints: z.array(z.string().regex(/^[0-9a-f]{64}$/)).max(20).default([]),
        remember: z.boolean().default(false),
      })
      .strict()
      .optional(),
  })
  .strict();

export type PostMessageBody = z.infer<typeof postMessageBodySchema>;
