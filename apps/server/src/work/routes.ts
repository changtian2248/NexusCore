/** 第七阶段线一路由：项目、输入三件套、交接、生命周期、产物。全是 owner 面。 */
import type { FastifyInstance } from "fastify";
import { ERROR_CODES, loc } from "@nexuscore/contracts";
import { HttpError } from "../errors.js";
import type { SessionRuntime } from "../runtime.js";
import type { WorkService } from "./service.js";

type Body = Record<string, never>;
const body = (r: { body?: unknown }): Body => (r.body ?? {}) as Body;
const q = (r: { query?: unknown }): Record<string, string> => (r.query ?? {}) as Record<string, string>;
const confirmedQ = (r: { query?: unknown }): boolean => ["1", "true"].includes(q(r)["confirm"] ?? "");

export function registerWorkRoutes(app: FastifyInstance, work: WorkService, runtime: SessionRuntime): void {
  /* D5 项目 */
  app.get("/api/v1/projects", async (r) => ({ projects: work.listProjects(q(r)["archived"] === "1" || q(r)["archived"] === "true") }));
  app.post("/api/v1/projects", async (r, reply) => reply.status(201).send({ project: work.createProject(body(r)) }));
  app.get<{ Params: { id: string } }>("/api/v1/projects/:id", async (r) => ({ project: work.getProject(r.params.id) }));
  app.patch<{ Params: { id: string } }>("/api/v1/projects/:id", async (r) => ({ project: work.patchProject(r.params.id, body(r)) }));
  app.delete<{ Params: { id: string } }>("/api/v1/projects/:id", async (r) => work.unregisterProject(r.params.id));
  app.get<{ Params: { id: string } }>("/api/v1/projects/:id/files", async (r) =>
    work.projectFiles(r.params.id, q(r)["path"] ?? "", Number(q(r)["depth"] ?? 3)));
  app.get<{ Params: { id: string } }>("/api/v1/projects/:id/git", async (r) => work.projectGit(r.params.id));
  app.get<{ Params: { id: string } }>("/api/v1/projects/:id/terminal", async (r) => work.terminalHint(r.params.id));
  app.get("/api/v1/sessions-last-selection", async () => work.lastSelection());

  /* D3 输入 */
  app.get("/api/v1/input/capabilities", async (r) => work.capabilities(q(r)["harness"]));
  app.post<{ Params: { id: string } }>("/api/v1/sessions/:id/attachments", async (r, reply) => {
    // 两种收法：JSON {name, base64}（桌面粘贴/拖放和 CLI 都方便），
    // 或 octet-stream 原始字节加 x-filename 头（大图不涨三分之一）。
    let name = "attachment"; let data: Buffer; let confirm = confirmedQ(r);
    if (Buffer.isBuffer(r.body)) {
      data = r.body;
      const rawName = String(r.headers["x-filename"] ?? q(r)["name"] ?? "attachment");
      try {
        name = decodeURIComponent(rawName);
      } catch {
        throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST,
          loc("附件文件名编码无效", "Invalid URL encoding in attachment filename"), null);
      }
    } else {
      const b = body(r) as unknown as { name?: string; base64?: string; text?: string; confirm?: boolean };
      confirm = confirm || b.confirm === true;
      name = b.name ?? "attachment";
      if (typeof b.base64 === "string") data = Buffer.from(b.base64, "base64");
      else if (typeof b.text === "string") data = Buffer.from(b.text, "utf8");
      else throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc("附件要有 base64、text，或者直接发原始字节", "An attachment needs base64, text, or raw bytes"), null);
    }
    return reply.status(201).send(work.uploadAttachment(r.params.id, name, data, confirm));
  });
  app.get<{ Params: { id: string } }>("/api/v1/sessions/:id/attachments", async (r) => ({ attachments: work.listAttachments(r.params.id) }));
  app.delete<{ Params: { id: string; aid: string } }>("/api/v1/sessions/:id/attachments/:aid", async (r) => work.deleteAttachment(r.params.id, r.params.aid));
  app.get<{ Params: { id: string } }>("/api/v1/attachments/:id/content", async (r, reply) => {
    const { row, data } = work.attachmentContent(r.params.id, confirmedQ(r));
    return reply.header("content-type", row.media_type)
      .header("content-disposition", `attachment; filename*=UTF-8''${encodeURIComponent(row.name)}`)
      .send(data);
  });
  app.get<{ Params: { id: string } }>("/api/v1/sessions/:id/draft", async (r) => ({ draft: work.getDraft(r.params.id) }));
  app.put<{ Params: { id: string } }>("/api/v1/sessions/:id/draft", async (r) => ({ draft: work.putDraft(r.params.id, body(r)) }));
  app.delete<{ Params: { id: string } }>("/api/v1/sessions/:id/draft", async (r) => work.clearDraft(r.params.id));
  app.get<{ Params: { id: string } }>("/api/v1/sessions/:id/queue", async (r) => work.queue(r.params.id));
  app.post<{ Params: { id: string } }>("/api/v1/sessions/:id/queue", async (r, reply) => reply.status(201).send(work.enqueueExplicit(r.params.id, body(r))));
  app.patch<{ Params: { id: string; item: string } }>("/api/v1/sessions/:id/queue/:item", async (r) => work.patchQueueItem(r.params.id, r.params.item, body(r)));
  app.delete<{ Params: { id: string; item: string } }>("/api/v1/sessions/:id/queue/:item", async (r) => work.deleteQueueItem(r.params.id, r.params.item));
  app.post<{ Params: { id: string } }>("/api/v1/sessions/:id/queue-reorder", async (r) =>
    work.reorder(r.params.id, (body(r) as unknown as { ids?: string[] }).ids ?? []));
  app.post<{ Params: { id: string } }>("/api/v1/sessions/:id/queue-drain", async (r) => ({
    ...(await runtime.drainQueue(r.params.id, { explicit: true })), ...work.queue(r.params.id),
  }));
  app.post<{ Params: { id: string } }>("/api/v1/sessions/:id/retry", async (r, reply) =>
    reply.status(202).send(await work.retry(r.params.id, (body(r) as unknown as { turn_id?: string }).turn_id)));
  app.post<{ Params: { id: string } }>("/api/v1/sessions/:id/continue", async (r, reply) =>
    reply.status(202).send(await work.continueTurn(r.params.id)));

  /* D1 交接 */
  app.get<{ Params: { id: string } }>("/api/v1/sessions/:id/handoff-preview", async (r) => ({
    envelope: work.handoffEnvelope(r.params.id, q(r)["note"]),
  }));
  app.post<{ Params: { id: string } }>("/api/v1/sessions/:id/handoff", async (r, reply) =>
    reply.status(201).send(await work.handoff(r.params.id, body(r))));
  app.get<{ Params: { id: string } }>("/api/v1/sessions/:id/handoffs", async (r) => work.handoffs(r.params.id));

  /* D2 生命周期 */
  app.post<{ Params: { id: string } }>("/api/v1/sessions/:id/archive", async (r) => work.archive(r.params.id, true));
  app.post<{ Params: { id: string } }>("/api/v1/sessions/:id/restore", async (r) => work.archive(r.params.id, false));
  app.get<{ Params: { id: string } }>("/api/v1/sessions/:id/export", async (r, reply) => {
    const out = work.exportSession(r.params.id, q(r)["format"] === "json" ? "json" : "md", confirmedQ(r));
    return reply.header("content-type", out.content_type)
      .header("content-disposition", `attachment; filename*=UTF-8''${encodeURIComponent(out.filename)}`)
      .send(out.body);
  });
  app.get("/api/v1/search", async (r) =>
    work.search(q(r)["q"] ?? "", Math.min(Math.max(Math.trunc(Number(q(r)["limit"] ?? 30)) || 30, 1), 100)));
  app.get("/api/v1/lifecycle", async () => work.lifecycle());
  app.put("/api/v1/lifecycle/retention", async (r) => work.setRetention(body(r)));
  app.get("/api/v1/lifecycle/cleanup-preview", async () => work.cleanupPreview());
  app.post("/api/v1/lifecycle/cleanup", async (r) => {
    const b = body(r) as unknown as { kinds?: string[]; confirm?: boolean };
    if (b.confirm !== true || !b.kinds?.length) {
      throw new HttpError(ERROR_CODES.VALIDATION_INVALID_REQUEST,
        loc("清理要先看预览，再带 confirm 和要清的类别回来", "Cleanup means looking at the preview first, then coming back with confirm and the categories"),
        loc("GET /api/v1/lifecycle/cleanup-preview", "GET /api/v1/lifecycle/cleanup-preview"));
    }
    return work.cleanup(b.kinds, b.confirm === true);
  });
  app.delete<{ Params: { id: string } }>("/api/v1/teams/:id", async (r) => work.deleteTeamOrMission("team", r.params.id, confirmedQ(r)));
  app.delete<{ Params: { id: string } }>("/api/v1/missions/:id", async (r) => work.deleteTeamOrMission("mission", r.params.id, confirmedQ(r)));

  /* D7 产物 */
  app.get("/api/v1/artifacts", async (r) => work.listArtifacts(q(r)));
  app.get<{ Params: { id: string } }>("/api/v1/artifacts/:id", async (r) => work.artifact(r.params.id));
  app.get<{ Params: { id: string } }>("/api/v1/artifacts/:id/preview", async (r) => work.artifactPreview(r.params.id));
  app.get<{ Params: { id: string } }>("/api/v1/artifacts/:id/export", async (r, reply) => {
    const out = work.artifactExport(r.params.id, confirmedQ(r));
    return reply.header("content-type", "application/octet-stream")
      .header("content-disposition", `attachment; filename*=UTF-8''${encodeURIComponent(out.filename)}`)
      .send(out.data);
  });
  app.get<{ Params: { id: string } }>("/api/v1/artifacts/:id/reveal", async (r) => work.artifactReveal(r.params.id));
  app.get<{ Params: { id: string; turn: string } }>("/api/v1/sessions/:id/turns/:turn/baseline", async (r) =>
    work.baseline(r.params.id, r.params.turn));
}
