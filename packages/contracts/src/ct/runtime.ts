/**
 * CT Runtime 契约（CT0_SPEC §3.10）。
 */
import { z } from "zod";

/** `GET /api/v1/runtime` 响应。 */
export const runtimeInfoSchema = z
  .object({
    name: z.literal("nexuscore-runtime"),
    server_version: z.string(),
    api_version: z.string(),
    adapter_protocol_version: z.number().int(),
    pid: z.number().int(),
    host: z.string(),
    port: z.number().int(),
    started_at: z.string(),
    ws_path: z.literal("/ws"),
    /**
     * D19：打包时写进安装包的构建信息（commit / 时间 / 工具链）。
     * 开发目录直跑没有这份文件，就是 null——如实标开发构建，不编 commit。
     */
    build: z
      .object({
        version: z.string(),
        commit: z.string().nullable(),
        dirty: z.boolean().nullable(),
        built_at: z.string(),
        platform: z.string(),
        toolchain: z.record(z.string(), z.string()),
      })
      .strict()
      .nullable()
      .optional(),
    /**
     * A1：后台功能实际指定的执行器，null 就是没配置。界面靠它显示
     * 「未配置执行器」，不许在没配置时装作使命能自己跑。模拟执行器只有
     * 用户显式指定时才会出现在这里。
     */
    executor_assignments: z
      .object({
        mission_lead: z.string().nullable(),
        memory_automation: z.string().nullable(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type RuntimeInfo = z.infer<typeof runtimeInfoSchema>;

/**
 * `<dataDir>/runtime/server.json`（新写出的文件）。C5：主人令牌不
 * 再躺在这个 JSON 里，单独放在同目录的 owner-token（0600，目录
 * 0700，正常关机就删）。token_file 只写文件名，读者按同目录解析。
 */
export const runtimeServerFileSchema = z
  .object({
    host: z.string(),
    port: z.number().int(),
    token_file: z.string(),
    pid: z.number().int(),
    started_at: z.string(),
    api_version: z.string(),
    server_version: z.string(),
  })
  .strict();

export type RuntimeServerFile = z.infer<typeof runtimeServerFileSchema>;
