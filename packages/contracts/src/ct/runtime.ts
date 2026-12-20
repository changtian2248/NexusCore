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
  })
  .strict();

export type RuntimeInfo = z.infer<typeof runtimeInfoSchema>;

/** `<dataDir>/runtime/server.json`（新写出的文件）。 */
export const runtimeServerFileSchema = z
  .object({
    host: z.string(),
    port: z.number().int(),
    token: z.string(),
    pid: z.number().int(),
    started_at: z.string(),
    api_version: z.string(),
    server_version: z.string(),
  })
  .strict();

export type RuntimeServerFile = z.infer<typeof runtimeServerFileSchema>;
