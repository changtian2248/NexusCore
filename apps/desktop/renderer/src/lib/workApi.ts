/** 第七阶段线一的渲染层小客户端：项目、输入三件套、交接、生命周期、产物。
 * 界面线的大块页签也该调这一份，别各写一份 fetch。 */
import { fetchWithLocale } from "../i18n/locale.js";
import { ApiError, parseErrorEnvelope } from "./api.js";

export interface Attachment { id: string; name: string; kind: "image" | "text"; size_bytes: number; media_type: string }
export interface QueueItem { id: string; text: string; status: string; position: number; last_error: string | null; attachment_ids: string[] }
export interface InputCapability { harness: string; images: string; note: string; steer: false; steer_note: string; text: string }
export interface Project { id: string; name: string; path: string; is_git: boolean; branch?: string | null; dirty_count?: number; exists: boolean }

async function req<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetchWithLocale(path, {
    method: init.method ?? "GET",
    headers: init.body !== undefined ? { "content-type": "application/json" } : {},
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  const text = await res.text();
  let body: unknown = {};
  if (text) {
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      body = undefined;
    }
  }
  if (!res.ok) {
    const error = new ApiError(parseErrorEnvelope(body, res.status));
    // 执行策略的 confirm 档要有真出口：把服务端的话原样问用户，
    // 点头才带 confirm 重发一次。deny 不重试，那是用户自己关的闸。
    const canConfirm = init.body !== undefined && typeof init.body === "object" && init.body !== null
      && !(init.body as Record<string, unknown>)["confirm"];
    if (error.code === "NXC-POLICY-APPROVAL_REQUIRED" && canConfirm
      && typeof window !== "undefined" && window.confirm(error.message)) {
      return req<T>(path, { ...init, body: { ...(init.body as Record<string, unknown>), confirm: true } });
    }
    throw error;
  }
  if (body === undefined) {
    throw new ApiError({
      code: "NXC-CLIENT-BAD_RESPONSE",
      message: `Invalid JSON response (HTTP ${res.status})`,
      hint: null,
      status: res.status,
    });
  }
  return body as T;
}
const e = encodeURIComponent;

export const workApi = {
  capabilities: (harness: string) => req<{ harnesses: InputCapability[]; limits: Record<string, number> }>(`/api/v1/input/capabilities?harness=${e(harness)}`),
  projects: () => req<{ projects: Project[] }>("/api/v1/projects"),
  addProject: (path: string) => req<{ project: Project }>("/api/v1/projects", { method: "POST", body: { path } }),
  draft: (id: string) => req<{ draft: { text: string; attachment_ids: string[]; version: number } }>(`/api/v1/sessions/${e(id)}/draft`),
  putDraft: (id: string, text: string, attachmentIds: string[], baseVersion?: number) =>
    req<{ draft: { version: number; conflict?: boolean; note?: string } }>(`/api/v1/sessions/${e(id)}/draft`, { method: "PUT", body: { text, attachment_ids: attachmentIds, ...(baseVersion !== undefined ? { base_version: baseVersion } : {}) } }),
  clearDraft: (id: string) => req(`/api/v1/sessions/${e(id)}/draft`, { method: "DELETE" }),
  queue: (id: string) => req<{ items: QueueItem[]; steer_note: string }>(`/api/v1/sessions/${e(id)}/queue`),
  queueRemove: (id: string, item: string) => req(`/api/v1/sessions/${e(id)}/queue/${e(item)}`, { method: "DELETE" }),
  queueDrain: (id: string) => req(`/api/v1/sessions/${e(id)}/queue-drain`, { method: "POST", body: {} }),
  attachments: (id: string) => req<{ attachments: Attachment[] }>(`/api/v1/sessions/${e(id)}/attachments`),
  upload: async (id: string, file: File): Promise<Attachment> => {
    const buf = new Uint8Array(await file.arrayBuffer());
    let bin = ""; for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    const out = await req<{ attachment: Attachment }>(`/api/v1/sessions/${e(id)}/attachments`, { method: "POST", body: { name: file.name, base64: btoa(bin) } });
    return out.attachment;
  },
  archive: (id: string, archived: boolean) => req(`/api/v1/sessions/${e(id)}/${archived ? "archive" : "restore"}`, { method: "POST", body: {} }),
  search: (q: string) => req<{ hits: { session_id: string; title: string; snippet: string; archived: boolean }[] }>(`/api/v1/search?q=${e(q)}`),
  artifacts: (sessionId: string) => req<{ artifacts: Record<string, unknown>[] }>(`/api/v1/artifacts?session_id=${e(sessionId)}`),
  lifecycle: () => req<Record<string, unknown>>("/api/v1/lifecycle"),
};
